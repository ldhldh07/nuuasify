use crate::{notification_banners, rules, storage::Cipher};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub struct AccountStore {
    pub directory: PathBuf,
    data: Value,
    session: BTreeMap<String, Value>,
    cipher: std::sync::Arc<std::sync::Mutex<Cipher>>,
}
pub fn default_settings() -> Value {
    json!({"keepWindowOnBlur":false,"markAsReadOnOpen":true,"showUnreadCount":true,"desktopNotifications":false,"unreadOnly":true,"hideOwnActivity":true,"figmaAllComments":false,"figmaCommentAliases":"","notificationRules":rules::default_rules()})
}
fn private_directory(path: &Path) -> Result<(), String> {
    if !path.exists() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
            .map_err(|_| "계정 저장 폴더를 만들지 못했어요.")?;
    }
    let meta = fs::symlink_metadata(path).map_err(|_| "계정 저장 폴더를 확인하지 못했어요.")?;
    if !meta.is_dir() || meta.uid() != unsafe { libc::getuid() } || meta.mode() & 0o077 != 0 {
        return Err("계정 저장 폴더는 현재 사용자만 접근할 수 있어야 해요.".into());
    }
    Ok(())
}
use std::os::unix::fs::DirBuilderExt;
pub fn resolve_directory() -> Result<PathBuf, String> {
    if let Ok(directory) = crate::test_directory() {
        return Ok(directory);
    }
    resolve_production_directory()
}
pub fn resolve_production_directory() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("사용자 폴더를 찾지 못했어요.")?;
    let app_data = PathBuf::from(home).join("Library/Application Support");
    let directory = app_data.join("nuuasify");
    let destination = directory.join("accounts.json");
    let source = app_data.join("Nudge/accounts.json");
    if destination.exists() || !source.exists() {
        return Ok(directory);
    }
    let meta = fs::symlink_metadata(&source).map_err(|_| "이전 계정 파일을 확인하지 못했어요.")?;
    if !meta.is_file() || meta.uid() != unsafe { libc::getuid() } {
        return Err("이전 계정 파일의 소유자와 형식을 확인해 주세요.".into());
    }
    let bytes = fs::read(source).map_err(|_| "이전 계정 파일을 읽지 못했어요.")?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "이전 계정 파일을 확인하지 못했어요. 원본은 보존되어 있습니다.")?;
    if !value["accounts"].is_array() {
        return Err("이전 계정 파일을 확인하지 못했어요. 원본은 보존되어 있습니다.".into());
    }
    private_directory(&directory)?;
    let temp = directory.join(format!(".account-migration-{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)
            .map_err(|_| "이전 계정을 복사하지 못했어요.")?;
        file.write_all(&bytes)
            .map_err(|_| "이전 계정을 복사하지 못했어요.")?;
        file.sync_all()
            .map_err(|_| "이전 계정을 저장하지 못했어요.")?;
        match fs::hard_link(&temp, &destination) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            Err(_) => Err("이전 계정을 저장하지 못했어요."),
        }
    })();
    let _ = fs::remove_file(temp);
    result?;
    Ok(directory)
}
impl AccountStore {
    pub fn new(directory: PathBuf) -> Result<Self, String> {
        Self::with_cipher(directory, Cipher::new())
    }
    pub fn with_cipher(directory: PathBuf, cipher: Cipher) -> Result<Self, String> {
        let file = directory.join("accounts.json");
        let existing = match fs::symlink_metadata(&file) {
            Ok(meta) => Some(meta),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("계정 파일을 확인하지 못했어요.".into()),
        };
        let mut data = if let Some(meta) = existing {
            if !meta.is_file() || meta.uid() != unsafe { libc::getuid() } {
                return Err("계정 파일의 소유자와 형식을 확인해 주세요.".into());
            }
            serde_json::from_slice::<Value>(
                &fs::read(file).map_err(|_| "계정 파일을 읽지 못했어요.")?,
            )
            .map_err(|_| "계정 파일을 읽지 못했어요. 기존 데이터는 보존했어요.")?
        } else {
            json!({"accounts":[],"settings":{}})
        };
        if !data["accounts"].is_array() || !data["settings"].is_object() {
            return Err("계정 파일 형식을 확인해 주세요. 기존 데이터는 보존했어요.".into());
        }
        let mut settings = default_settings();
        for (k, v) in data["settings"].as_object().unwrap() {
            settings[k] = v.clone();
        }
        settings["notificationRules"] = rules::upgrade_rules(&settings["notificationRules"]);
        let kinds = &settings[notification_banners::SETTING];
        let legacy_enabled = kinds.is_null() && settings["desktopNotifications"] == true;
        settings[notification_banners::SETTING] =
            notification_banners::settings(kinds, legacy_enabled);
        data["settings"] = settings;
        Ok(Self {
            directory,
            data,
            session: BTreeMap::new(),
            cipher: std::sync::Arc::new(std::sync::Mutex::new(cipher)),
        })
    }
    pub fn accounts(&self) -> Vec<Value> {
        let public = |a: &Value, storage: &str| {
            let mut public = serde_json::Map::new();
            if let Some(fields) = a.as_object() {
                public.extend(
                    fields
                        .iter()
                        .filter(|(key, _)| {
                            !matches!(
                                key.as_str(),
                                "encryptedToken" | "token" | "figmaReadIds" | "jiraStatusInbox"
                            )
                        })
                        .map(|(key, value)| (key.clone(), value.clone())),
                );
            }
            public.insert("storage".into(), json!(storage));
            Value::Object(public)
        };
        self.data["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| public(a, "keychain"))
            .chain(self.session.values().map(|a| public(a, "session")))
            .collect()
    }
    fn credential_record(&self, id: &str) -> Result<Value, String> {
        let mut account = self.account(id).cloned().ok_or("계정을 찾을 수 없어요.")?;
        let fields = account
            .as_object_mut()
            .ok_or("계정 파일 형식을 확인해 주세요.")?;
        fields.remove("jiraStatusInbox");
        if !self.session.contains_key(id) {
            fields.remove("token");
        }
        Ok(account)
    }
    fn account(&self, id: &str) -> Option<&Value> {
        self.session.get(id).or_else(|| {
            self.data["accounts"]
                .as_array()?
                .iter()
                .find(|account| account["id"] == id)
        })
    }
    pub(crate) fn jira_status_inbox(&self, id: &str) -> Option<crate::jira_status::StatusInbox> {
        let value = self.account(id)?.get("jiraStatusInbox")?;
        serde_json::from_value(value.clone()).ok()
    }
    fn add_encrypted(
        &mut self,
        input: &Value,
        profile: &Value,
        encrypted: Option<String>,
    ) -> Result<String, String> {
        let storage = input["storage"].as_str().unwrap_or("keychain");
        if !["keychain", "session"].contains(&storage) {
            return Err("토큰 저장 방식을 선택해 주세요.".into());
        }
        if self.accounts().iter().any(|a| {
            a["provider"] == input["provider"]
                && a["baseUrl"] == input["baseUrl"]
                && a["userId"] == profile["userId"]
        }) {
            return Err("이미 연결한 계정이에요.".into());
        }
        let id = Uuid::new_v4().to_string();
        let mut a = json!({"id":id,"provider":input["provider"],"baseUrl":input["baseUrl"],"username":input["username"]});
        if let Some(p) = profile.as_object() {
            for (k, v) in p {
                a[k] = v.clone();
            }
        }
        let token = input["token"].as_str().ok_or("토큰을 입력해 주세요.")?;
        if storage == "session" {
            a["token"] = json!(token);
            self.session.insert(id.clone(), a);
            return Ok(id);
        }
        a["encryptedToken"] = json!(encrypted.ok_or("안전한 저장소를 사용할 수 없어요.")?);
        self.data["accounts"].as_array_mut().unwrap().push(a);
        if let Err(e) = self.save() {
            self.data["accounts"].as_array_mut().unwrap().pop();
            return Err(e);
        }
        Ok(id)
    }
    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        let session = self.session.remove(id);
        let old = self.data.clone();
        self.data["accounts"]
            .as_array_mut()
            .unwrap()
            .retain(|a| a["id"] != id);
        if let Some(entries) = self
            .data
            .get_mut("readOutbox")
            .and_then(Value::as_array_mut)
        {
            entries.retain(|entry| entry["accountId"] != id);
        }
        if session.is_some() && old == self.data {
            return Ok(());
        }
        if let Err(e) = self.save() {
            self.data = old;
            if let Some(session) = session {
                self.session.insert(id.into(), session);
            }
            return Err(e);
        }
        Ok(())
    }
    pub fn update_profile(&mut self, id: &str, profile: &Value) -> Result<(), String> {
        if let Some(a) = self.session.get_mut(id) {
            if let Some(p) = profile.as_object() {
                for (k, v) in p {
                    a[k] = v.clone();
                }
            }
            return Ok(());
        }
        let old = self.data["accounts"].clone();
        if let Some(a) = self.data["accounts"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|a| a["id"] == id)
        {
            if let Some(p) = profile.as_object() {
                for (k, v) in p {
                    a[k] = v.clone();
                }
            }
            if let Err(e) = self.save() {
                self.data["accounts"] = old;
                return Err(e);
            }
        }
        Ok(())
    }
    fn figma_account(&self, id: &str) -> Option<&Value> {
        self.account(id)
            .filter(|account| account["provider"] == "figma")
    }
    pub(crate) fn update_token(&mut self, id: &str, patch: &Value) -> Result<(), String> {
        self.credential_record(id)?;
        self.update_profile(id, patch)
    }
    pub(crate) fn overlay_figma_reads(&self, id: &str, items: &mut [Value]) {
        let Some(read_ids) = self
            .figma_account(id)
            .and_then(|account| account["figmaReadIds"].as_object())
        else {
            return;
        };
        for item in items {
            if item["id"]
                .as_str()
                .is_some_and(|id| read_ids.contains_key(id))
            {
                item["read"] = json!(true);
            }
        }
    }
    pub(crate) fn set_figma_reads(
        &mut self,
        id: &str,
        items: Vec<(String, i64)>,
        read: bool,
        oldest: i64,
    ) -> Result<(), String> {
        let account = self
            .figma_account(id)
            .ok_or("Figma 계정을 찾을 수 없어요.")?;
        let mut read_ids = account["figmaReadIds"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        read_ids.retain(|_, timestamp| timestamp.as_i64().is_some_and(|at| at >= oldest));
        for (item_id, timestamp) in items {
            if read {
                read_ids.insert(item_id, json!(timestamp));
            } else {
                read_ids.remove(&item_id);
            }
        }
        if read_ids.len() > 20_000 {
            return Err("저장할 수 있는 Figma 읽음 기록 수를 초과했어요.".into());
        }
        self.update_profile(id, &json!({"figmaReadIds": read_ids}))
    }
    pub fn settings(&self) -> Value {
        self.data["settings"].clone()
    }
    pub fn update_settings(&mut self, patch: &Value) -> Result<Value, String> {
        let old = self.settings();
        let mut settings = old.clone();
        for key in [
            "keepWindowOnBlur",
            "markAsReadOnOpen",
            "showUnreadCount",
            "desktopNotifications",
            "unreadOnly",
            "hideOwnActivity",
            "figmaAllComments",
        ] {
            if patch[key].is_boolean() {
                settings[key] = patch[key].clone();
            }
        }
        if let Some(aliases) = patch.get("figmaCommentAliases") {
            let aliases = aliases
                .as_str()
                .filter(|value| value.chars().count() <= 300)
                .ok_or("Figma 추가 이름은 300자 이하로 입력해 주세요.")?;
            settings["figmaCommentAliases"] = json!(aliases.trim());
        }
        if let Some(kinds) = patch.get(notification_banners::SETTING) {
            notification_banners::apply_settings(
                &mut settings[notification_banners::SETTING],
                kinds,
            )?;
        }
        if let Some(r) = patch.get("notificationRules") {
            settings["notificationRules"] = rules::validate_rules(r)?;
        }
        self.data["settings"] = settings;
        if let Err(e) = self.save() {
            self.data["settings"] = old;
            return Err(e);
        }
        Ok(self.settings())
    }
    pub(crate) fn read_outbox(&self) -> Value {
        self.data
            .get("readOutbox")
            .cloned()
            .unwrap_or_else(|| json!([]))
    }
    pub(crate) fn save_notification_reads(
        &mut self,
        id: &str,
        local_ids: &[Value],
        read: bool,
        outbox: Option<Value>,
    ) -> Result<(), String> {
        if local_ids.is_empty() {
            return outbox.map_or(Ok(()), |value| self.save_read_outbox(value));
        }
        let mut inbox = self
            .jira_status_inbox(id)
            .ok_or("Jira 상태 알림을 찾을 수 없어요.")?;
        inbox.mark(local_ids, read)?;
        let patch = json!({"jiraStatusInbox":inbox});
        if self.session.contains_key(id) {
            if let Some(outbox) = outbox {
                self.save_read_outbox(outbox)?;
            }
            return self.update_profile(id, &patch);
        }
        let previous = self.data.get("readOutbox").cloned();
        if let Some(outbox) = outbox {
            self.data["readOutbox"] = outbox;
        }
        if let Err(error) = self.update_profile(id, &patch) {
            if let Some(previous) = previous {
                self.data["readOutbox"] = previous;
            } else {
                self.data.as_object_mut().unwrap().remove("readOutbox");
            }
            return Err(error);
        }
        Ok(())
    }
    pub(crate) fn save_read_outbox(&mut self, value: Value) -> Result<(), String> {
        let previous = self.data.get("readOutbox").cloned();
        self.data["readOutbox"] = value;
        if let Err(error) = self.save() {
            match previous {
                Some(value) => self.data["readOutbox"] = value,
                None => {
                    self.data.as_object_mut().unwrap().remove("readOutbox");
                }
            }
            return Err(error);
        }
        Ok(())
    }
    fn save(&self) -> Result<(), String> {
        private_directory(&self.directory)?;
        let temporary = self
            .directory
            .join(format!(".accounts-{}.tmp", Uuid::new_v4()));
        let result = (|| {
            let mut f = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&temporary)
                .map_err(|_| "계정을 저장하지 못했어요.")?;
            serde_json::to_writer(&mut f, &self.data).map_err(|_| "계정을 저장하지 못했어요.")?;
            f.sync_all().map_err(|_| "계정을 저장하지 못했어요.")?;
            fs::rename(&temporary, self.directory.join("accounts.json"))
                .map_err(|_| "계정을 저장하지 못했어요.")
        })();
        let _ = fs::remove_file(temporary);
        result.map_err(String::from)
    }
}
// Clone the encrypted record/key handle under the store lock, then release it
// before an OS authorization dialog can block. Public state remains responsive.
pub fn credentials(
    store: &std::sync::Arc<std::sync::Mutex<AccountStore>>,
    id: &str,
) -> Result<Value, String> {
    let (mut account, cipher) = {
        let s = store.lock().unwrap();
        (s.credential_record(id)?, s.cipher.clone())
    };
    if account.get("token").is_none() {
        account["token"] = json!(cipher.lock().unwrap().decrypt(
            account["encryptedToken"]
                .as_str()
                .ok_or("저장된 토큰 형식이 올바르지 않아요.")?
        )?);
    }
    Ok(account)
}
pub fn add(
    store: &std::sync::Arc<std::sync::Mutex<AccountStore>>,
    input: &Value,
    profile: &Value,
) -> Result<String, String> {
    let cipher = store.lock().unwrap().cipher.clone();
    let encrypted = if input["storage"] == "session" {
        None
    } else {
        Some(
            cipher
                .lock()
                .unwrap()
                .encrypt(input["token"].as_str().ok_or("토큰을 입력해 주세요.")?)?,
        )
    };
    store
        .lock()
        .unwrap()
        .add_encrypted(input, profile, encrypted)
}

pub(crate) fn token_patch(
    store: &std::sync::Arc<std::sync::Mutex<AccountStore>>,
    account: &Value,
    token: &str,
) -> Result<Value, String> {
    if account["storage"] == "session" {
        return Ok(json!({"token":token}));
    }
    let cipher = store.lock().unwrap().cipher.clone();
    let encrypted = cipher.lock().unwrap().encrypt(token)?;
    Ok(json!({"encryptedToken":encrypted}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Arc, Mutex};
    fn directory() -> PathBuf {
        std::env::temp_dir().join(format!("nuuasify-store-{}", Uuid::new_v4()))
    }
    fn cipher() -> Cipher {
        Cipher::with_key("MDEyMzQ1Njc4OWFiY2RlZg==").unwrap()
    }
    #[test]
    fn figma_comment_aliases_persist_independently_of_all_comments() {
        let d = directory();
        let mut store = AccountStore::with_cipher(d.clone(), cipher()).unwrap();
        assert_eq!(store.settings()["figmaCommentAliases"], "");
        store
            .update_settings(&json!({"figmaCommentAliases":" Example, 예시 "}))
            .unwrap();
        assert!(store
            .update_settings(&json!({"figmaCommentAliases":"가".repeat(301)}))
            .is_err());
        let mut reloaded = AccountStore::with_cipher(d.clone(), cipher()).unwrap();
        assert_eq!(reloaded.settings()["figmaCommentAliases"], "Example, 예시");
        assert_eq!(reloaded.settings()["figmaAllComments"], false);
        reloaded
            .update_settings(&json!({"figmaCommentAliases":""}))
            .unwrap();
        assert_eq!(reloaded.settings()["figmaCommentAliases"], "");
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn banner_defaults_preserve_existing_enabled_profiles() {
        let d = directory();
        let mut store = AccountStore::with_cipher(d.clone(), cipher()).unwrap();
        let fresh = store.settings();
        let kinds = fresh[notification_banners::SETTING].as_object().unwrap();
        assert_eq!(kinds.len(), 12);
        for key in ["mentions", "jiraAssignments", "gitlabReviewRequests"] {
            assert_eq!(kinds[key], true);
        }
        store
            .update_settings(&json!({"desktopNotifications":true}))
            .unwrap();
        let path = d.join("accounts.json");
        let mut legacy = store.data.clone();
        legacy["settings"]
            .as_object_mut()
            .unwrap()
            .remove(notification_banners::SETTING);
        fs::write(path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let legacy = AccountStore::with_cipher(d.clone(), cipher())
            .unwrap()
            .settings();
        let actual = json!({
            "freshMaster":fresh["desktopNotifications"],
            "priorityKinds":kinds.values().filter(|value| **value == true).count(),
            "legacyAllEnabled":legacy[notification_banners::SETTING].as_object().unwrap().values().all(|value| value == true),
        });
        assert_eq!(
            actual,
            json!({"freshMaster":false,"priorityKinds":3,"legacyAllEnabled":true})
        );
        println!("BANNER_QA defaults {actual}");
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn banner_settings_merge_one_kind_independently_of_master_and_other_settings() {
        let d = directory();
        let mut store = AccountStore::with_cipher(d.clone(), cipher()).unwrap();
        store
            .update_settings(&json!({"hideOwnActivity":false,"desktopNotifications":true}))
            .unwrap();
        store
            .update_settings(&json!({notification_banners::SETTING:{"figmaReplies":true}}))
            .unwrap();
        store
            .update_settings(&json!({"desktopNotifications":false}))
            .unwrap();
        let mut store = AccountStore::with_cipher(d.clone(), cipher()).unwrap();
        let item = json!([{"product":"figma","eventType":"reply"}]);
        let master_off =
            notification_banners::frame("new-notifications", &item, &store.settings()).is_none();
        assert!(store.update_settings(&json!({"hideOwnActivity":true,notification_banners::SETTING:{"figmaReplies":false,"invalid":true}})).is_err());
        let restored = store
            .update_settings(&json!({"desktopNotifications":true}))
            .unwrap();
        let actual = json!({
            "kindKept":notification_banners::frame("new-notifications", &item, &restored).is_some(),
            "otherSettingsKept":restored["hideOwnActivity"] == false
                && restored[notification_banners::SETTING]["figmaReactions"] == false
                && restored[notification_banners::SETTING]["mentions"] == true,
            "masterOffSuppresses":master_off,
        });
        assert_eq!(
            actual,
            json!({"kindKept":true,"otherSettingsKept":true,"masterOffSuppresses":true})
        );
        println!("BANNER_QA settings {actual}");
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn persisted_and_session_accounts_preserve_public_contract() {
        let d = directory();
        let store = Arc::new(Mutex::new(
            AccountStore::with_cipher(d.clone(), cipher()).unwrap(),
        ));
        let input = json!({"provider":"gitlab","baseUrl":"https://git.test","token":"synthetic-private-token"});
        let id = add(&store, &input, &json!({"userId":"1","name":"테스트"})).unwrap();
        assert!(!store.lock().unwrap().accounts()[0]
            .to_string()
            .contains("synthetic-private-token"));
        assert_eq!(
            credentials(&store, &id).unwrap()["token"],
            "synthetic-private-token"
        );
        assert_eq!(
            fs::metadata(d.join("accounts.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        let reopened = Arc::new(Mutex::new(
            AccountStore::with_cipher(d.clone(), cipher()).unwrap(),
        ));
        assert_eq!(
            credentials(&reopened, &id).unwrap()["token"],
            "synthetic-private-token"
        );
        assert!(add(&reopened, &input, &json!({"userId":"1"})).is_err());
        let mut session = input.clone();
        session["storage"] = json!("session");
        let sid = add(&reopened, &session, &json!({"userId":"2"})).unwrap();
        assert_eq!(reopened.lock().unwrap().accounts().len(), 2);
        assert_eq!(
            credentials(&reopened, &sid).unwrap()["token"],
            input["token"]
        );
        assert_eq!(
            AccountStore::with_cipher(d.clone(), cipher())
                .unwrap()
                .accounts()
                .len(),
            1
        );
        reopened.lock().unwrap().remove(&sid).unwrap();
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn figma_read_ids_are_private_and_restore_after_reopening_the_store() {
        let d = directory();
        let store = Arc::new(Mutex::new(
            AccountStore::with_cipher(d.clone(), cipher()).unwrap(),
        ));
        let id = add(
            &store,
            &json!({"provider":"figma","baseUrl":"https://api.figma.com","token":"synthetic-private-token"}),
            &json!({"userId":"1"}),
        )
        .unwrap();
        store
            .lock()
            .unwrap()
            .set_figma_reads(&id, vec![("comment-1".into(), 1000)], true, 0)
            .unwrap();
        let mut reopened = AccountStore::with_cipher(d.clone(), cipher()).unwrap();
        let unread = json!({"id":"comment-1","read":false});
        let mut feed = [unread.clone()];
        reopened.overlay_figma_reads(&id, &mut feed);
        assert_eq!(feed[0]["read"], true);
        assert!(reopened.accounts()[0].get("figmaReadIds").is_none());
        reopened
            .set_figma_reads(&id, vec![("comment-1".into(), 1000)], false, 0)
            .unwrap();
        let mut feed = [unread];
        reopened.overlay_figma_reads(&id, &mut feed);
        assert_eq!(feed[0]["read"], false);
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn failed_save_rolls_back_in_memory_state() {
        let d = directory();
        let store = Arc::new(Mutex::new(
            AccountStore::with_cipher(d.clone(), cipher()).unwrap(),
        ));
        fs::write(&d, b"occupied").unwrap();
        assert!(add(
            &store,
            &json!({"provider":"gitlab","token":"secret"}),
            &json!({"userId":"1"})
        )
        .is_err());
        assert!(store.lock().unwrap().accounts().is_empty());
        let before = store.lock().unwrap().settings();
        assert!(store
            .lock()
            .unwrap()
            .update_settings(&json!({"unreadOnly":false}))
            .is_err());
        assert_eq!(store.lock().unwrap().settings(), before);
        fs::remove_file(d).unwrap();
    }
    #[test]
    fn corrupt_store_is_preserved() {
        let d = directory();
        private_directory(&d).unwrap();
        fs::write(d.join("accounts.json"), b"private malformed content").unwrap();
        assert!(AccountStore::new(d.clone()).is_err());
        assert_eq!(
            fs::read(d.join("accounts.json")).unwrap(),
            b"private malformed content"
        );
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn broken_account_symlink_is_preserved_and_rejected() {
        let d = directory();
        private_directory(&d).unwrap();
        let destination = d.join("accounts.json");
        std::os::unix::fs::symlink(d.join("missing-original"), &destination).unwrap();
        assert!(AccountStore::new(d.clone()).is_err());
        assert!(fs::symlink_metadata(destination)
            .unwrap()
            .file_type()
            .is_symlink());
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn key_authorization_wait_does_not_lock_public_account_state() {
        use std::sync::mpsc;
        let d = directory();
        let store = Arc::new(Mutex::new(
            AccountStore::with_cipher(d.clone(), cipher()).unwrap(),
        ));
        let id = add(
            &store,
            &json!({"provider":"gitlab","token":"synthetic-token"}),
            &json!({"userId":"1"}),
        )
        .unwrap();
        let key = store.lock().unwrap().cipher.clone();
        let held = key.lock().unwrap();
        let worker_store = store.clone();
        let task = std::thread::spawn(move || credentials(&worker_store, &id));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while Arc::strong_count(&key) < 3 && std::time::Instant::now() < deadline {
            std::thread::yield_now();
        }
        let (tx, rx) = mpsc::channel();
        let read_store = store.clone();
        let reader = std::thread::spawn(move || {
            let _ = tx.send(read_store.lock().unwrap().accounts());
        });
        let result = rx.recv_timeout(std::time::Duration::from_millis(500));
        drop(held);
        task.join().unwrap().unwrap();
        reader.join().unwrap();
        assert_eq!(result.unwrap().len(), 1);
        fs::remove_dir_all(d).unwrap();
    }
}
