//! Electron's macOS synchronous safeStorage format, retained for rollback.
//!
//! Format and known-answer tests are documented in Electron 44.9.0's
//! patches/chromium/revert_oscrypt_remove_sync_backend.patch. Its Keychain
//! account suffix comes from feat_ensure_mas_builds_of_the_same_application_can_use_safestorage.patch.
//! Never replace an inaccessible or missing decryption key with a new key.

use aes::Aes128;
use base64::{engine::general_purpose::STANDARD, Engine};
use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use pbkdf2::pbkdf2_hmac;
use serde::Deserialize;
use serde_json::{json, Value};
use sha1::Sha1;
use std::io::{Read, Write};
use zeroize::Zeroizing;

const SERVICE: &str = "Nudge Safe Storage";
const ACCOUNT: &str = "Nudge Key";
const LEGACY_ACCOUNT: &str = "Nudge";
const PREFIX: &[u8] = b"v10";
const IV: [u8; 16] = [b' '; 16];
const MAX_INPUT_BYTES: u64 = 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StorageRequest {
    value: Option<String>,
    key: Option<String>,
}

/// A dedicated subprocess entry point. Secrets travel through pipes, never argv.
pub fn run_storage(operation: &str) -> Result<(), String> {
    if !matches!(
        operation,
        "encrypt" | "decrypt" | "available" | "key-existing" | "key-create"
    ) {
        return Err("지원하지 않는 저장소 작업이에요.".into());
    }
    let mut input = Zeroizing::new(String::new());
    std::io::stdin()
        .take(MAX_INPUT_BYTES + 1)
        .read_to_string(&mut input)
        .map_err(|_| "저장소 요청을 읽을 수 없어요.".to_string())?;
    if input.len() as u64 > MAX_INPUT_BYTES {
        return Err("저장소 요청이 너무 커요.".into());
    }
    let result = process_request(operation, &input, keychain_password)?;
    let output = Zeroizing::new(
        serde_json::to_string(&result).map_err(|_| "저장소 응답을 만들 수 없어요.".to_string())?,
    );
    std::io::stdout()
        .lock()
        .write_all(output.as_bytes())
        .map_err(|_| "저장소 응답을 전송할 수 없어요.".to_string())
}

fn process_request(
    operation: &str,
    input: &str,
    mut password: impl FnMut(bool) -> Result<Zeroizing<Vec<u8>>, String>,
) -> Result<Value, String> {
    let request: StorageRequest = serde_json::from_str(input)
        .map_err(|_| "저장소 요청 형식이 올바르지 않아요.".to_string())?;
    let key = request.key.map(Zeroizing::new);
    if key.is_some() && !matches!(operation, "encrypt" | "decrypt") {
        return Err("이 저장소 작업에는 키를 전달할 수 없어요.".into());
    }
    if operation == "available" {
        return Ok(json!({ "value": password(true).is_ok() }));
    }
    if matches!(operation, "key-existing" | "key-create") {
        let secret = password(operation == "key-create")?;
        return Ok(json!({ "value": STANDARD.encode(*derive_key(&secret)) }));
    }
    let value = Zeroizing::new(
        request
            .value
            .ok_or_else(|| "저장소 요청에 값이 없어요.".to_string())?,
    );
    match operation {
        "encrypt" => {
            let key = request_key(key, true, password)?;
            let encrypted = encrypt_with_key(value.as_bytes(), &key);
            Ok(json!({ "value": STANDARD.encode(encrypted) }))
        }
        "decrypt" => {
            let encrypted = STANDARD
                .decode(value.as_bytes())
                .map_err(|_| "저장된 토큰 형식이 올바르지 않아요.".to_string())?;
            validate_ciphertext(&encrypted)?;
            let key = request_key(key, false, password)?;
            let plaintext = Zeroizing::new(decrypt_with_key(&encrypted, &key)?);
            let text = std::str::from_utf8(&plaintext)
                .map_err(|_| "저장된 토큰을 복호화할 수 없어요.".to_string())?;
            Ok(json!({ "value": text }))
        }
        _ => Err("지원하지 않는 저장소 작업이에요.".into()),
    }
}

fn request_key(
    key: Option<Zeroizing<String>>,
    create_if_missing: bool,
    mut password: impl FnMut(bool) -> Result<Zeroizing<Vec<u8>>, String>,
) -> Result<Zeroizing<[u8; 16]>, String> {
    if let Some(key) = key {
        let decoded = Zeroizing::new(
            STANDARD
                .decode(key.as_bytes())
                .map_err(|_| "저장소 키 형식이 올바르지 않아요.".to_string())?,
        );
        let mut result = Zeroizing::new([0u8; 16]);
        if decoded.len() != result.len() {
            return Err("저장소 키 형식이 올바르지 않아요.".into());
        }
        result.copy_from_slice(&decoded);
        return Ok(result);
    }
    Ok(derive_key(&password(create_if_missing)?))
}

fn derive_key(password: &[u8]) -> Zeroizing<[u8; 16]> {
    let mut key = Zeroizing::new([0; 16]);
    pbkdf2_hmac::<Sha1>(password, b"saltysalt", 1003, key.as_mut());
    key
}

fn encrypt_with_key(plaintext: &[u8], key: &[u8; 16]) -> Vec<u8> {
    if plaintext.is_empty() {
        return Vec::new();
    }
    let encrypted = cbc::Encryptor::<Aes128>::new(key.into(), (&IV).into())
        .encrypt_padded_vec_mut::<Pkcs7>(plaintext);
    let mut result = Vec::with_capacity(PREFIX.len() + encrypted.len());
    result.extend_from_slice(PREFIX);
    result.extend_from_slice(&encrypted);
    result
}

fn validate_ciphertext(ciphertext: &[u8]) -> Result<(), String> {
    if ciphertext.is_empty() {
        return Ok(());
    }
    if !ciphertext.starts_with(PREFIX) {
        return Err("지원하지 않는 토큰 암호화 형식이에요. 기존 데이터는 보존했어요.".into());
    }
    let len = ciphertext.len() - PREFIX.len();
    if len == 0 || len % 16 != 0 {
        return Err("저장된 토큰 형식이 올바르지 않아요.".into());
    }
    Ok(())
}

fn decrypt_with_key(ciphertext: &[u8], key: &[u8; 16]) -> Result<Vec<u8>, String> {
    validate_ciphertext(ciphertext)?;
    if ciphertext.is_empty() {
        return Ok(Vec::new());
    }
    cbc::Decryptor::<Aes128>::new(key.into(), (&IV).into())
        .decrypt_padded_vec_mut::<Pkcs7>(&ciphertext[PREFIX.len()..])
        .map_err(|_| "저장된 토큰을 복호화할 수 없어요. 기존 데이터는 보존했어요.".into())
}

#[cfg(test)]
fn encrypt(plaintext: &[u8], password: &[u8]) -> Vec<u8> {
    encrypt_with_key(plaintext, &derive_key(password))
}

#[cfg(test)]
fn decrypt(ciphertext: &[u8], password: &[u8]) -> Result<Vec<u8>, String> {
    decrypt_with_key(ciphertext, &derive_key(password))
}

#[cfg(target_os = "macos")]
fn keychain_password(create_if_missing: bool) -> Result<Zeroizing<Vec<u8>>, String> {
    use security_framework::os::macos::keychain::SecKeychain;
    use security_framework::passwords::get_generic_password;
    const ITEM_NOT_FOUND: i32 = -25300;
    const DUPLICATE_ITEM: i32 = -25299;

    // Electron now uses the suffixed account; old installations may still use
    // the unsuffixed account. Read both without deleting or migrating either.
    for account in [ACCOUNT, LEGACY_ACCOUNT] {
        match get_generic_password(SERVICE, account) {
            Ok(password) if !password.is_empty() => return Ok(Zeroizing::new(password)),
            Ok(_) => return Err("키체인 암호화 키가 비어 있어요. 기존 키를 보존했어요.".into()),
            Err(error) if error.code() == ITEM_NOT_FOUND => {}
            Err(_) => return Err("키체인 접근이 승인되지 않았거나 사용할 수 없어요.".into()),
        }
    }
    if !create_if_missing {
        return Err("기존 토큰의 암호화 키를 찾을 수 없어요. 기존 데이터는 보존했어요.".into());
    }
    let mut random = Zeroizing::new([0u8; 16]);
    getrandom::getrandom(random.as_mut())
        .map_err(|_| "암호화 키를 생성할 수 없어요.".to_string())?;
    let password = Zeroizing::new(STANDARD.encode(*random).into_bytes());
    // Add only: an existing key must never be replaced, including when another
    // process creates the same item between lookup and creation.
    let keychain =
        SecKeychain::default().map_err(|_| "기본 키체인을 사용할 수 없어요.".to_string())?;
    match keychain.add_generic_password(SERVICE, ACCOUNT, &password) {
        Ok(()) => Ok(password),
        Err(error) if error.code() == DUPLICATE_ITEM => keychain_password(false),
        Err(_) => Err("키체인에 암호화 키를 저장할 수 없어요.".into()),
    }
}

#[cfg(not(target_os = "macos"))]
fn keychain_password(_: bool) -> Result<Zeroizing<Vec<u8>>, String> {
    Err("이 저장소는 macOS 키체인에서만 사용할 수 있어요.".into())
}

/// The account store owns this key cache. Startup and public account listings do
/// not touch Keychain; decryption must never create a missing legacy key.
pub struct Cipher {
    key: Option<Zeroizing<[u8; 16]>>,
}
impl Cipher {
    pub fn new() -> Self {
        Self { key: None }
    }
    pub fn with_key(value: &str) -> Result<Self, String> {
        let key = request_key(
            Some(Zeroizing::new(value.to_owned())),
            false,
            keychain_password,
        )?;
        Ok(Self { key: Some(key) })
    }
    fn key(&mut self, create: bool) -> Result<&[u8; 16], String> {
        if self.key.is_none() {
            self.key = Some(derive_key(&keychain_password(create)?));
        }
        Ok(self.key.as_deref().expect("key initialized"))
    }
    pub fn encrypt(&mut self, value: &str) -> Result<String, String> {
        Ok(STANDARD.encode(encrypt_with_key(value.as_bytes(), self.key(true)?)))
    }
    pub fn decrypt(&mut self, value: &str) -> Result<String, String> {
        let bytes = STANDARD
            .decode(value)
            .map_err(|_| "저장된 토큰 형식이 올바르지 않아요.")?;
        validate_ciphertext(&bytes)?;
        let text = Zeroizing::new(decrypt_with_key(&bytes, self.key(false)?)?);
        String::from_utf8(text.to_vec()).map_err(|_| "저장된 토큰을 복호화할 수 없어요.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_chromium_macos_known_answer() {
        // Public upstream test vector, independent of our implementation.
        let expected = [
            0x76, 0x31, 0x30, 0xbf, 0x08, 0x6d, 0x20, 0x56, 0x86, 0x1a, 0x80, 0xde, 0x82, 0x5f,
            0xc9, 0x35, 0x86, 0x86, 0x30, 0x64, 0x4f, 0x2c, 0xa1, 0x87, 0x45, 0x02, 0x13, 0xae,
            0x66, 0x81, 0xb4, 0xd6, 0x43, 0xd1, 0x9b, 0x25, 0x81, 0xc8, 0x5c, 0x88, 0x78, 0xc1,
            0xbc, 0x97, 0xe7, 0x26, 0xa1, 0x0e, 0x51, 0xea, 0x77,
        ];
        let plaintext: Vec<u8> = (0..32).collect();
        assert_eq!(encrypt(&plaintext, b"mock_password"), expected);
        assert_eq!(decrypt(&expected, b"mock_password").unwrap(), plaintext);
    }

    #[test]
    fn empty_and_unicode_tokens_round_trip() {
        for value in [
            "",
            "synthetic-token",
            "합성 토큰🔐\nsecond line",
            "1234567890123456",
        ] {
            assert_eq!(
                decrypt(&encrypt(value.as_bytes(), b"fixture"), b"fixture").unwrap(),
                value.as_bytes()
            );
        }
    }

    #[test]
    fn interoperates_with_real_electron44_using_its_fake_keychain() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/electron44-safe-storage.json"
        ))
        .unwrap();
        assert_eq!(fixture["electron"], "44.9.0");
        let password = fixture["keychainPassword"].as_str().unwrap().as_bytes();
        for entry in fixture["fixtures"].as_array().unwrap() {
            let plaintext = entry["plaintext"].as_str().unwrap();
            let ciphertext = STANDARD
                .decode(entry["ciphertext"].as_str().unwrap())
                .unwrap();
            assert_eq!(encrypt(plaintext.as_bytes(), password), ciphertext);
            assert_eq!(
                decrypt(&ciphertext, password).unwrap(),
                plaintext.as_bytes()
            );
        }
    }

    #[test]
    fn rejects_malformed_ciphertext_before_accessing_keychain() {
        for value in [
            "invalid base64!",
            "djExdW5zdXBwb3J0ZWQ=",
            "djEw",
            "djEwYQ==",
        ] {
            let result = process_request("decrypt", &json!({ "value": value }).to_string(), |_| {
                panic!("malformed ciphertext must not query Keychain")
            });
            assert!(result.is_err());
        }
    }

    #[test]
    fn decryption_never_creates_a_missing_key() {
        let ciphertext = STANDARD.encode(encrypt(b"synthetic-token", b"fixture"));
        let result = process_request(
            "decrypt",
            &json!({ "value": ciphertext }).to_string(),
            |create| {
                assert!(!create);
                Err("missing key".into())
            },
        );
        assert_eq!(result.unwrap_err(), "missing key");
    }

    #[test]
    fn derived_key_requests_preserve_creation_policy_and_skip_repeated_keychain_access() {
        for (operation, create) in [("key-existing", false), ("key-create", true)] {
            let result = process_request(operation, "{}", |requested_create| {
                assert_eq!(requested_create, create);
                Ok(Zeroizing::new(b"fixture".to_vec()))
            })
            .unwrap();
            let key = result["value"].as_str().unwrap();
            assert_eq!(STANDARD.decode(key).unwrap().len(), 16);
            let encrypted = process_request(
                "encrypt",
                &json!({"value":"synthetic-token", "key":key}).to_string(),
                |_| panic!("provided key must not query Keychain"),
            )
            .unwrap();
            assert_eq!(
                encrypted["value"],
                STANDARD.encode(encrypt(b"synthetic-token", b"fixture"))
            );
            let decrypted = process_request(
                "decrypt",
                &json!({"value":encrypted["value"], "key":key}).to_string(),
                |_| panic!("provided key must not query Keychain"),
            )
            .unwrap();
            assert_eq!(decrypted, json!({"value":"synthetic-token"}));
        }
        assert!(process_request("key-existing", "{}", |create| {
            assert!(!create);
            Err("missing key".into())
        })
        .is_err());
    }

    #[test]
    fn malformed_or_misplaced_derived_keys_fail_before_keychain_access() {
        for key in [
            "synthetic-secret!".to_string(),
            STANDARD.encode([0u8; 15]),
            STANDARD.encode([0u8; 17]),
        ] {
            for operation in ["encrypt", "decrypt"] {
                let value = if operation == "encrypt" {
                    "synthetic-token".to_string()
                } else {
                    STANDARD.encode(encrypt(b"synthetic-token", b"fixture"))
                };
                let error = process_request(
                    operation,
                    &json!({"value":value,"key":key}).to_string(),
                    |_| panic!("invalid key must not query Keychain"),
                )
                .unwrap_err();
                assert!(!error.contains(&key));
                assert!(!error.contains("synthetic-token"));
            }
        }
        for operation in ["available", "key-create", "key-existing"] {
            assert!(process_request(
                operation,
                &json!({"key":STANDARD.encode([0u8;16])}).to_string(),
                |_| panic!("misplaced key must not query Keychain")
            )
            .is_err());
        }
    }

    #[test]
    fn wrong_key_and_invalid_padding_fail_without_returning_partial_plaintext() {
        let mut ciphertext = encrypt(b"synthetic-token", b"fixture");
        assert!(decrypt(&ciphertext, b"wrong-key").is_err());
        let last = ciphertext.len() - 1;
        ciphertext[last] ^= 0xff;
        assert!(decrypt(&ciphertext, b"fixture").is_err());
    }

    #[test]
    fn request_contract_does_not_echo_secrets_in_errors() {
        for input in [
            "not-json",
            "{}",
            r#"{"value":123}"#,
            r#"{"value":"synthetic-secret","extra":true}"#,
        ] {
            let result = process_request("encrypt", input, |_| panic!("invalid request"));
            let error = result.unwrap_err();
            assert!(!error.contains("synthetic-secret"));
        }
        assert_eq!(
            process_request("available", "{}", |_| Err("denied".into())).unwrap(),
            json!({"value": false})
        );
    }
}
