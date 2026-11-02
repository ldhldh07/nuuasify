"use strict";

const { execFileSync } = require("node:child_process");

function createNativeEncryption(executable, run = execFileSync) {
  let cachedKey;
  const accessError = "안전한 저장소에 접근하지 못했어요. macOS 키체인 승인을 확인해 주세요.";

  function invoke(operation, input = {}) {
    if (typeof executable !== "string" || !executable) throw new Error("안전한 저장소 실행 파일을 찾지 못했어요.");
    try {
      const output = run(executable, ["--storage", operation], {
        input: JSON.stringify(input), encoding: "utf8", maxBuffer: 128 * 1024,
        stdio: ["pipe", "pipe", "pipe"], env: {
          PATH: process.env.PATH, HOME: process.env.HOME,
        },
      });
      const result = JSON.parse(output);
      if (!Object.hasOwn(result, "value")) throw new Error();
      return result.value;
    } catch {
      // Child-process errors include stdin/stdout; neither may escape to the UI or logs.
      throw new Error(accessError);
    }
  }

  function key(create) {
    if (cachedKey !== undefined) return cachedKey;
    const result = invoke(create ? "key-create" : "key-existing");
    if (typeof result !== "string" || Buffer.from(result, "base64").length !== 16
      || Buffer.from(result, "base64").toString("base64") !== result) throw new Error(accessError);
    // The service already owns decrypted tokens. Keep its derived key private in
    // the same process so a one-time Keychain approval survives subsequent polls.
    cachedKey = result;
    return cachedKey;
  }

  return {
    isEncryptionAvailable() {
      try { key(true); return true; } catch { return false; }
    },
    encryptString(value) {
      const result = invoke("encrypt", { value, key: key(true) });
      if (typeof result !== "string") throw new Error("토큰을 암호화하지 못했어요.");
      return Buffer.from(result, "base64");
    },
    decryptString(value) {
      const result = invoke("decrypt", { value: value.toString("base64"), key: key(false) });
      if (typeof result !== "string") throw new Error("토큰을 복호화하지 못했어요.");
      return result;
    },
  };
}

module.exports = { createNativeEncryption };
