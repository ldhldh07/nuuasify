"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { AccountStore } = require("./account-store.cjs");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nudge-store-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  const encryption = {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([
        cipher.update(value, "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decryptString(value) {
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        key,
        value.subarray(0, 12),
      );
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([
        decipher.update(value.subarray(28)),
        decipher.final(),
      ]).toString();
    },
  };
  return {
    directory,
    encryption,
    store: new AccountStore(directory, encryption),
  };
}
const input = {
  provider: "gitlab",
  baseUrl: "https://gitlab.example.com",
  username: "",
  token: "private-token-canary",
};

test("tokens persist encrypted and never appear in renderer snapshots", (t) => {
  const { directory, encryption, store } = fixture(t);
  const id = store.add(input, { userId: "1", name: "Person" });
  assert.ok(!fs.readFileSync(store.file, "utf8").includes(input.token));
  assert.ok(!JSON.stringify(store.accounts()).includes("encryptedToken"));
  assert.ok(!JSON.stringify(store.accounts()).includes(input.token));
  const reopened = new AccountStore(directory, encryption);
  assert.equal(reopened.credentials(id).token, input.token);
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
});
test("settings persist, unknown settings are ignored, removing account removes its token", (t) => {
  const { directory, encryption, store } = fixture(t);
  const id = store.add(input, { userId: "1", name: "Person" });
  store.updateSettings({ keepWindowOnBlur: true, token: "do-not-save" });
  const reopened = new AccountStore(directory, encryption);
  assert.equal(reopened.settings().keepWindowOnBlur, true);
  assert.equal(reopened.settings().token, undefined);
  reopened.remove(id);
  assert.deepEqual(reopened.accounts(), []);
  assert.throws(() => reopened.credentials(id), /계정을/);
});
test("unavailable encryption and duplicate accounts are rejected", (t) => {
  const { store } = fixture(t);
  store.add(input, { userId: "1", name: "Person" });
  assert.throws(
    () => store.add(input, { userId: "1", name: "Person" }),
    /이미/,
  );
  store.encryption.isEncryptionAvailable = () => false;
  assert.throws(
    () => store.add(input, { userId: "2", name: "Other" }),
    /안전한/,
  );
});
module.exports = { fixture };
