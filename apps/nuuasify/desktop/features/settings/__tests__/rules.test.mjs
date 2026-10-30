import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createPreferencesController } from "../controller.js";
import { renderSettings } from "../view.js";
import { createAppState, createAppStore } from "../../../app/store.js";
const { defaultNotificationRules, previewNotificationRules, validateNotificationRules } = createRequire(import.meta.url)("../../../../electron/services/notification-rules.cjs");
const sample = "Writer mentioned this issue in a merge request of Team / App on branch fix/example:\nDraft: fix(app): Example";
function fixture(apiOverrides = {}) {
  const store = createAppStore(createAppState());
  store.applyServerSnapshot({ settings: { notificationRules: defaultNotificationRules() } });
  const api = {
    previewCommentRules: async input => ({ rules: input.rules ?? defaultNotificationRules(), result: previewNotificationRules(input.rules ?? defaultNotificationRules(), input.text) }),
    updateSettings: async patch => ({ settings: { notificationRules: validateNotificationRules(patch.notificationRules) } }),
    ...apiOverrides,
  };
  return { store, controller: createPreferencesController({ api, store, notify: () => {} }) };
}
test("preview and default load affect the draft, while valid save updates canonical settings", async () => {
  const { store, controller } = fixture();
  const rules = defaultNotificationRules(); rules[0].titleTemplate = "${actor}의 티켓 언급";
  const input = { rulesText: JSON.stringify(rules), sampleText: sample };
  await controller.previewCommentRules(input);
  assert.equal(store.getState().commentRuleEditor.preview.title, "Writer의 티켓 언급");
  assert.deepEqual(store.getState().live.settings.notificationRules, defaultNotificationRules());
  await controller.saveCommentRules(input);
  assert.deepEqual(store.getState().live.settings.notificationRules, rules);
  await controller.loadDefaultCommentRules(input);
  assert.deepEqual(JSON.parse(store.getState().commentRuleEditor.rulesText), defaultNotificationRules());
  assert.deepEqual(store.getState().live.settings.notificationRules, rules);
  assert.match(store.getState().commentRuleEditor.message, /저장하면/);
});
test("invalid JSON or regex preserves saved rules and user draft; in-flight actions cannot double-save", async () => {
  let saves = 0; let finish;
  const { store, controller } = fixture();
  const saved = store.getState().live.settings.notificationRules;
  await controller.saveCommentRules({ rulesText: "[", sampleText: sample });
  assert.equal(store.getState().commentRuleEditor.rulesText, "[");
  assert.ok(store.getState().commentRuleEditor.error);
  const bad = defaultNotificationRules(); bad[0].pattern = "(";
  await controller.saveCommentRules({ rulesText: JSON.stringify(bad), sampleText: sample });
  assert.equal(store.getState().live.settings.notificationRules, saved);
  const pending = fixture({ updateSettings: () => { saves++; return new Promise(resolve => { finish = resolve; }); } });
  const input = { rulesText: "[]", sampleText: "" };
  const saving = pending.controller.saveCommentRules(input);
  await pending.controller.saveCommentRules(input);
  assert.equal(saves, 1);
  finish({ settings: { notificationRules: [] } }); await saving;
  assert.equal(pending.store.getState().commentRuleEditor.busy, false);
});
test("editor escapes sample, patterns, preview and errors and has native labels and busy semantics", () => {
  const { store } = fixture();
  const markup = renderSettings({ settings: store.getState().live.settings, cliInstallation: {}, commentRuleEditor: { ...store.getState().commentRuleEditor,
    isOpen: true, busy: true, sampleText: "</textarea><script>alert(1)</script>", error: "<bad>", previewed: true, preview: { title: "<title>", description: "<body>" } } });
  assert.ok(!markup.includes("<script>"));
  assert.ok(markup.includes("&lt;/textarea&gt;"));
  assert.match(markup, /for="commentRulesDraft"/);
  assert.match(markup, /aria-describedby="commentRulesHelp"/);
  assert.match(markup, /aria-disabled="true"/);
  assert.match(markup, /role="alert">&lt;bad&gt;/);
  assert.match(markup, /readonly/);
});


test("actor-filter preview exposes captured subject and escaped hidden reason without saving settings", async () => {
  const { store, controller } = fixture();
  const rules = defaultNotificationRules(); rules[0].actorFilter = { mode: "blocklist", names: ["Writer"] };
  await controller.previewCommentRules({ rulesText: JSON.stringify(rules), sampleText: sample });
  assert.equal(store.getState().commentRuleEditor.preview.hidden, true);
  assert.equal(store.getState().live.settings.notificationRules[0].actorFilter, undefined);
  const markup = renderSettings({ settings: store.getState().live.settings, cliInstallation: {}, commentRuleEditor: store.getState().commentRuleEditor });
  assert.match(markup, /숨김: Writer/); assert.match(markup, /숨김 명단에 포함/);
  assert.match(markup, /allowlist/); assert.match(markup, /내 활동 숨기기가 우선/);
});
