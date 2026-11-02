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
  controller.changeCommentRuleField(0, "titleTemplate", rules[0].titleTemplate);
  controller.changeCommentRuleSample(sample);
  await controller.previewCommentRules();
  assert.equal(store.getState().commentRuleEditor.preview.title, "Writer의 티켓 언급");
  assert.deepEqual(store.getState().live.settings.notificationRules, defaultNotificationRules());
  await controller.saveCommentRules();
  assert.deepEqual(store.getState().live.settings.notificationRules, rules);
  await controller.loadDefaultCommentRules();
  assert.deepEqual(store.getState().commentRuleEditor.rules, defaultNotificationRules());
  assert.deepEqual(store.getState().live.settings.notificationRules, rules);
  assert.match(store.getState().commentRuleEditor.message, /저장하면/);
});
test("invalid regex preserves saved rules and user draft; in-flight actions cannot double-save", async () => {
  let saves = 0; let finish;
  const { store, controller } = fixture();
  const saved = store.getState().live.settings.notificationRules;
  controller.changeCommentRuleField(0, "pattern", "(");
  await controller.saveCommentRules();
  assert.equal(store.getState().commentRuleEditor.fieldEdits[0].pattern, "(");
  assert.ok(store.getState().commentRuleEditor.error);
  assert.equal(store.getState().live.settings.notificationRules, saved);
  const pending = fixture({ updateSettings: () => { saves++; return new Promise(resolve => { finish = resolve; }); } });
  const saving = pending.controller.saveCommentRules();
  await pending.controller.saveCommentRules();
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
  assert.match(markup, /for="comment-rule-0-mode"/);
  assert.match(markup, /aria-describedby="comment-rule-0-names-help"/);
  assert.match(markup, /aria-disabled="true"/);
  assert.match(markup, /role="alert">&lt;bad&gt;/);
  assert.match(markup, /readonly/);
});


test("actor-filter preview exposes captured subject and escaped hidden reason without saving settings", async () => {
  const { store, controller } = fixture();
  controller.changeCommentRuleField(0, "mode", "blocklist");
  controller.changeCommentRuleField(0, "names", "Writer");
  controller.changeCommentRuleSample(sample);
  await controller.previewCommentRules();
  assert.equal(store.getState().commentRuleEditor.preview.hidden, true);
  assert.equal(store.getState().live.settings.notificationRules[0].actorFilter, undefined);
  const markup = renderSettings({ settings: store.getState().live.settings, cliInstallation: {}, commentRuleEditor: store.getState().commentRuleEditor });
  assert.match(markup, /본문의 이름: Writer/); assert.match(markup, /숨길 이름 목록에 있어요/);
  assert.match(markup, /이 이름만 표시/); assert.match(markup, /내 활동 숨기기’가 먼저/);
});


test("rule add, reorder and removal keep existing filters in the draft until saved", () => {
  const { store, controller } = fixture();
  const rules = defaultNotificationRules(); rules[0].actorFilter = { mode: "blocklist", names: ["Writer"] };
  controller.changeCommentRuleField(0, "mode", "blocklist");
  controller.changeCommentRuleField(0, "names", "Writer");
  assert.equal(controller.addCommentRule(), 2);
  let current = store.getState().commentRuleEditor.rules;
  assert.equal(current[2].enabled, false); assert.equal(current[2].id, "rule-1");
  assert.deepEqual(current[0].actorFilter.names, ["Writer"]);
  assert.equal(controller.moveCommentRule(2, -1), 1);
  assert.equal(store.getState().commentRuleEditor.rules[1].id, "rule-1");
  controller.removeCommentRule(1);
  assert.deepEqual(store.getState().commentRuleEditor.rules, rules);
  assert.deepEqual(store.getState().live.settings.notificationRules, defaultNotificationRules());
  const before = store.getState().commentRuleEditor;
  assert.equal(controller.moveCommentRule(0, -1), null);
  assert.equal(store.getState().commentRuleEditor, before);
});

test("polling preserves unsaved rule, sample and disclosure drafts independently of saved settings", () => {
  const { store, controller } = fixture();
  const rules = defaultNotificationRules();
  rules[1].name = "편집 중인 규칙";
  rules[1].actorFilter = { mode: "blocklist", names: ["Sample Writer"] };
  controller.changeCommentRuleField(1, "name", rules[1].name);
  controller.changeCommentRuleField(1, "mode", "blocklist");
  controller.changeCommentRuleField(1, "names", "Sample Writer");
  controller.changeCommentRuleSample("아직 저장하지 않은 예시");
  controller.changeCommentRuleDisclosure("comment-rule-1-card", true);
  controller.changeCommentRuleDisclosure("comment-rule-1-display", true);
  const draft = store.getState().commentRuleEditor;
  store.applyServerSnapshot({ settings: { notificationRules: defaultNotificationRules(), desktopNotifications: true } });
  assert.equal(store.getState().commentRuleEditor, draft);
  assert.deepEqual(store.getState().live.settings.notificationRules, defaultNotificationRules());
  const markup = renderSettings({ settings: store.getState().live.settings, cliInstallation: {}, commentRuleEditor: draft });
  assert.match(markup, /편집 중인 규칙/);
  assert.match(markup, /아직 저장하지 않은 예시/);
  assert.match(markup, /id="comment-rule-1-display"[^>]* open/);
});

test("failed preview keeps the draft and last result and releases the busy guard", async () => {
  let rejectPreview;
  const { store, controller } = fixture({ previewCommentRules: () => new Promise((resolve, reject) => { rejectPreview = reject; }) });
  controller.changeCommentRuleSample(sample);
  store.update(state => ({ commentRuleEditor: { ...state.commentRuleEditor, preview: { title: "이전 결과" }, previewed: true } }));
  const pending = controller.previewCommentRules();
  assert.equal(store.getState().commentRuleEditor.busy, true);
  assert.equal(controller.addCommentRule(), null);
  rejectPreview(new Error("합성 미리보기 오류"));
  await pending;
  const editor = store.getState().commentRuleEditor;
  assert.equal(editor.busy, false);
  assert.deepEqual(editor.rules, defaultNotificationRules());
  assert.equal(editor.sampleText, sample);
  assert.equal(editor.preview.title, "이전 결과");
  assert.equal(editor.error, "합성 미리보기 오류");
});

test("raw field edits survive polls and preview, while service inputs normalize names and flags only at submission", async () => {
  const requests = [];
  const { store, controller } = fixture({ previewCommentRules: async input => { requests.push(input); return { result: null }; } });
  controller.toggleCommentRuleEditor();
  const original = store.getState().commentRuleEditor;
  controller.changeCommentRuleField(1, "names", "  Sample Writer  \n\n");
  controller.changeCommentRuleField(1, "mode", "blocklist");
  controller.changeCommentRuleField(1, "flags", " s ");
  controller.changeCommentRuleField(1, "enabled", false);
  controller.changeCommentRuleSample("");
  controller.changeCommentRuleDisclosure("comment-rule-1-card", true);
  assert.deepEqual(original.fieldEdits, {});
  const draft = store.getState().commentRuleEditor;
  store.applyServerSnapshot({ settings: { notificationRules: [] } });
  assert.equal(store.getState().commentRuleEditor, draft);
  await controller.previewCommentRules();
  assert.deepEqual(requests[0].rules[1].actorFilter, { mode: "blocklist", names: ["Sample Writer"] });
  assert.equal(requests[0].rules[1].flags, "s");
  assert.equal(requests[0].rules[1].enabled, false);
  assert.equal(requests[0].text, "");
  const editor = store.getState().commentRuleEditor;
  assert.equal(editor.fieldEdits[1].names, "  Sample Writer  \n\n");
  assert.equal(editor.fieldEdits[1].flags, " s ");
  const markup = renderSettings({ settings: store.getState().live.settings, cliInstallation: {}, commentRuleEditor: editor });
  assert.match(markup, />  Sample Writer  \n\n<\/textarea>/);
  assert.match(markup, /value=" s "/);
  assert.deepEqual(editor.openSections, ["comment-rule-1-card"]);
});

test("reordering, adding and deleting carry raw edits with their rule without saving them", () => {
  const { store, controller } = fixture();
  controller.changeCommentRuleField(1, "names", "Sample Writer\n");
  controller.changeCommentRuleField(1, "flags", " s ");
  controller.moveCommentRule(1, -1);
  assert.equal(store.getState().commentRuleEditor.fieldEdits[0].names, "Sample Writer\n");
  assert.equal(store.getState().commentRuleEditor.rules[0].id, "gitlab-commit");
  controller.addCommentRule();
  assert.equal(store.getState().commentRuleEditor.fieldEdits[0].flags, " s ");
  controller.removeCommentRule(1);
  assert.equal(store.getState().commentRuleEditor.fieldEdits[0].names, "Sample Writer\n");
  controller.removeCommentRule(0);
  assert.deepEqual(store.getState().commentRuleEditor.fieldEdits, {});
  assert.deepEqual(store.getState().live.settings.notificationRules, defaultNotificationRules());
});

test("opening pins the editable rule baseline until the user explicitly loads defaults or saves", async () => {
  const requests = [];
  const { store, controller } = fixture({ previewCommentRules: async input => { requests.push(input); return { rules: defaultNotificationRules(), result: null }; } });
  controller.toggleCommentRuleEditor();
  store.applyServerSnapshot({ settings: { notificationRules: [] } });
  await controller.previewCommentRules();
  assert.deepEqual(requests[0].rules, defaultNotificationRules());
  controller.changeCommentRuleField(1, "names", "Sample Writer\n");
  await controller.loadDefaultCommentRules();
  assert.deepEqual(store.getState().commentRuleEditor.fieldEdits, {});
  assert.deepEqual(store.getState().commentRuleEditor.rules, defaultNotificationRules());
  assert.deepEqual(store.getState().live.settings.notificationRules, []);
});
