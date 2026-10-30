"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { AccountStore } = require("../account-store.cjs");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nuuasify-store-test-"));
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

test("session accounts avoid keychain entirely and vanish when the store reopens", (t) => {
  const { directory, store } = fixture(t);
  store.encryption = new Proxy({}, { get() { throw new Error("Keychain must not be touched"); } });
  const sessionInput = { ...input, storage: "session" };
  const id = store.add(sessionInput, { userId: "temporary", name: "Temporary" });
  assert.equal(store.credentials(id).token, input.token);
  assert.equal(store.accounts()[0].storage, "session");
  assert.doesNotMatch(JSON.stringify(store.accounts()), /private-token-canary|encryptedToken/);
  assert.equal(fs.existsSync(store.file), false);
  store.updateProfile(id, { name: "Updated" });
  store.updateSettings({ keepWindowOnBlur: true });
  assert.equal(store.accounts()[0].name, "Updated");
  assert.doesNotMatch(fs.readFileSync(store.file, "utf8"), /private-token-canary|Temporary|temporary|Updated/);
  assert.deepEqual(new AccountStore(directory, store.encryption).accounts(), []);
  assert.throws(() => store.add(sessionInput, { userId: "temporary" }), /이미/);
  store.remove(id);
  assert.throws(() => store.credentials(id), /계정을/);
});

test("persistent and session accounts coexist without persisting session data", (t) => {
  const { directory, store, encryption } = fixture(t);
  const saved = store.add(input, { userId: "saved", name: "Saved" });
  const temporary = store.add({ ...input, token: "session-only-canary", storage: "session" }, { userId: "temporary" });
  assert.equal(store.accounts().length, 2);
  store.updateProfile(saved, { name: "Saved updated" });
  assert.doesNotMatch(fs.readFileSync(store.file, "utf8"), /session-only-canary|temporary/);
  const reopened = new AccountStore(directory, encryption);
  assert.deepEqual(reopened.accounts().map(a => a.id), [saved]);
  assert.equal(reopened.accounts()[0].storage, "keychain");
  assert.equal(reopened.credentials(saved).token, input.token);
  store.remove(saved);
  assert.equal(store.credentials(temporary).token, "session-only-canary");
  assert.deepEqual(JSON.parse(fs.readFileSync(store.file)).accounts, []);
});

test("own activity is hidden by default for existing settings and opt-out persists", async (t) => {
  const { directory, encryption, store } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(store.file, JSON.stringify({ accounts: [], settings: { unreadOnly: false } }));
  const existing = new AccountStore(directory, encryption);
  assert.equal(existing.settings().hideOwnActivity, true);
  assert.equal(existing.settings().unreadOnly, false);
  existing.updateSettings({ hideOwnActivity: false });
  assert.equal(new AccountStore(directory, encryption).settings().hideOwnActivity, false);
  const { renderSettings } = await import("../../../desktop/features/settings/view.js");
  const render = settings => renderSettings({ settings, cliInstallation: {} });
  assert.match(render({}), /data-setting="hideOwnActivity"[^>]*checked/);
  assert.doesNotMatch(render({ hideOwnActivity: false }), /data-setting="hideOwnActivity"[^>]*checked/);
  assert.match(render({}), /aria-label="내 활동 숨기기"/);
});

test("comment rules persist, reject invalid updates atomically, and are detached from returned settings", (t) => {
  const { directory, encryption, store } = fixture(t);
  const defaults = store.settings().notificationRules;
  assert.equal(defaults.length, 2);
  defaults[0].titleTemplate = "changed externally";
  assert.notEqual(store.settings().notificationRules[0].titleTemplate, defaults[0].titleTemplate);
  store.updateSettings({ notificationRules: [], hideOwnActivity: false });
  assert.deepEqual(new AccountStore(directory, encryption).settings().notificationRules, []);
  assert.throws(() => store.updateSettings({ notificationRules: [{ pattern: "(" }], hideOwnActivity: true }));
  assert.equal(store.settings().hideOwnActivity, false);
  assert.deepEqual(new AccountStore(directory, encryption).settings().notificationRules, []);
});


test("old default author spacing upgrades without rewriting custom rules or disabled choices", t => {
  const { directory, encryption, store } = fixture(t);
  const defaults = store.settings().notificationRules;
  const previous = defaults.map(rule => ({ ...rule, titleTemplate: rule.titleTemplate.replace("${actor}님이", "${actor} 님이") }));
  fs.writeFileSync(store.file, JSON.stringify({ accounts: [], settings: { notificationRules: previous } }));
  const migrated = new AccountStore(directory, encryption);
  assert.deepEqual(migrated.settings().notificationRules, defaults);
  migrated.updateSettings({ unreadOnly: false });
  assert.deepEqual(new AccountStore(directory, encryption).settings().notificationRules, defaults);
  const custom = [{ ...previous[0], descriptionTemplate: "custom" }, { ...previous[1], enabled: false }];
  fs.writeFileSync(store.file, JSON.stringify({ accounts: [], settings: { notificationRules: custom } }));
  assert.deepEqual(new AccountStore(directory, encryption).settings().notificationRules, custom);
});

test("legacy branch-required defaults upgrade while customized patterns and actor lists persist independently", t => {
  const { store, directory, encryption } = fixture(t);
  const defaults = store.settings().notificationRules;
  const legacy = { ...defaults[0], pattern: "^(?<actor>.+?) mentioned this issue in a merge request of (?<project>.+?) on branch (?<branch>[^\\r\\n]+):\\s*\\n(?<title>[\\s\\S]+)$", descriptionTemplate: "${title} / ${project} / ${branch}" };
  fs.writeFileSync(store.file, JSON.stringify({ accounts: [], settings: { notificationRules: [legacy] } }));
  assert.deepEqual(new AccountStore(directory, encryption).settings().notificationRules, [defaults[0]]);
  const custom = { ...legacy, actorFilter: { mode: "blocklist", names: ["Writer"] } };
  store.updateSettings({ notificationRules: [custom] });
  custom.actorFilter.names.push("not saved");
  const returned = store.settings(); returned.notificationRules[0].actorFilter.names.push("not saved either");
  const reopened = new AccountStore(directory, encryption);
  assert.deepEqual(reopened.settings().notificationRules[0].actorFilter.names, ["Writer"]);
  assert.equal(reopened.settings().notificationRules[0].pattern, legacy.pattern);
  assert.throws(() => reopened.updateSettings({ notificationRules: [{ ...legacy, actorFilter: { mode: "unknown", names: [] } }] }));
  assert.deepEqual(reopened.settings().notificationRules[0].actorFilter.names, ["Writer"]);
});
