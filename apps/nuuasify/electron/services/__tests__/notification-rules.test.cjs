"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { defaultNotificationRules, validateNotificationRules, previewNotificationRules, createNotificationFormatter } = require("../notification-rules.cjs");
const mr = "Writer (https://gitlab.example/writer) mentioned this issue in a merge request (https://gitlab.example/app/-/merge_requests/12) of Team / App (https://gitlab.example/app) on branch fix/example (https://gitlab.example/app/-/tree/fix/example):\nDraft: fix(app): 추가 운전자 1명";
const item = { id: "1", accountId: "a", product: "jira", title: "Writer 님이 댓글을 추가했습니다", description: "Ticket", actorName: "Writer", subjectTitle: "Ticket", commentText: mr, read: false, url: "https://team.example/browse/DEMO-1?focusedCommentId=10" };

test("default MR and commit rules handle linked and copied comments while retaining Draft", () => {
  const rules = defaultNotificationRules();
  const result = previewNotificationRules(rules, mr);
  assert.equal(result.title, "Writer님이 MR에서 이 티켓을 언급했습니다");
  assert.equal(result.description, "Draft: fix(app): 추가 운전자 1명 / Team / App\nfix/example");
  const commit = previewNotificationRules(rules, "Writer mentioned this issue in a commit of Team / App on branch fix/example:\nfix(app): 추가 운전자 1명");
  assert.equal(commit.title, "Writer님이 커밋에서 이 티켓을 언급했습니다");
  assert.equal(previewNotificationRules(rules, "일반적인 사람의 댓글"), null);
});

test("custom templates, order and disabled rules are respected without executing template text", () => {
  const rules = [{ id: "custom", name: "Custom", pattern: "(?<actor>Writer).*", flags: "s", titleTemplate: "${actor}: ${issue}", descriptionTemplate: "${actor}" }, ...defaultNotificationRules()];
  const before = structuredClone(rules);
  const [value] = createNotificationFormatter()([item], rules);
  assert.equal(value.title, "Writer: Ticket");
  assert.deepEqual(rules, before);
  rules[0].enabled = false;
  assert.equal(createNotificationFormatter()([item], rules)[0].title, "Writer님이 MR에서 이 티켓을 언급했습니다");
  assert.throws(() => validateNotificationRules([{ ...rules[0], titleTemplate: "${constructor}" }]), /변수가 패턴에/);
});

test("formatting cache preserves identity and live read state, and settings changes restore originals", () => {
  const format = createNotificationFormatter();
  const before = structuredClone(item);
  assert.equal(format([item])[0].title, "Writer님이 MR에서 이 티켓을 언급했습니다");
  const [read] = format([{ ...item, read: true }]);
  assert.equal(read.read, true); assert.equal(read.url, item.url); assert.equal(read.id, item.id);
  assert.equal(format([item], [])[0], item);
  assert.deepEqual(item, before);
  const rules = defaultNotificationRules(); rules[0].titleTemplate = "MR: ${actor}";
  assert.equal(format([item], rules)[0].title, "MR: Writer");
});

test("invalid patterns, unknown variables, bad flags and oversized settings are rejected", () => {
  const rule = defaultNotificationRules()[0];
  for (const patch of [{ pattern: "(" }, { flags: "g" }, { flags: "ss" }, { titleTemplate: "${missing}" }, { pattern: "a".repeat(1001) }]) {
    assert.throws(() => validateNotificationRules([{ ...rule, ...patch }]));
  }
  assert.throws(() => validateNotificationRules([rule, rule]), /ID/);
  assert.throws(() => validateNotificationRules(Array(21).fill(rule)), /20/);
  assert.throws(() => previewNotificationRules([], "a".repeat(4001)), /4,000/);
  assert.equal(createNotificationFormatter()([item], [{ ...rule, pattern: "(" }])[0], item);
});

test("near-matching repeated input stays bounded and other products are untouched", () => {
  const rule = { id: "repeat", name: "Repeat", pattern: "^(a+)+$", titleTemplate: "match" };
  assert.equal(previewNotificationRules([rule], "a".repeat(3900) + "!"), null);
  const gitlab = { ...item, product: "gitlab" };
  assert.equal(createNotificationFormatter()([gitlab])[0], gitlab);
});

test("MR and commit comments without branch match linked authors even when Jira's actor differs", () => {
  for (const kind of ["a commit", "a merge request"]) {
    const result = previewNotificationRules(defaultNotificationRules(), `Writer (https://gitlab.example/writer) mentioned this issue in ${kind} (https://gitlab.example/commit/123) of Team / App (https://gitlab.example/app):\n\ntest: Sample`);
    assert.match(result.title, /^Writer님이 /);
    assert.equal(result.description, "test: Sample / Team / App");
  }
  const value = createNotificationFormatter()([{ ...item, actorName: "Integration user", actorId: "bot", commentText: "Writer mentioned this issue in a commit of Team / App:\ntest: Sample" }])[0];
  assert.match(value.title, /^Writer님이 커밋/);
  assert.equal(value.actorId, "bot");
});

test("per-rule actor lists use captured names and first-match hiding with cache-safe restoration", () => {
  const rules = defaultNotificationRules();
  rules[0].actorFilter = { mode: "blocklist", names: [" Writer ", "Writer"] };
  const format = createNotificationFormatter();
  const input = { ...item, actorName: "Integration user" };
  assert.deepEqual(format([input], rules), []);
  assert.equal(previewNotificationRules(rules, mr).hiddenReason, "blocklist");
  assert.equal(previewNotificationRules(rules, mr).matchedActor, "Writer");
  assert.equal(validateNotificationRules(rules)[0].actorFilter.names.length, 1);
  rules[0].actorFilter.names = ["Other"];
  assert.equal(format([{ ...input, read: true }], rules)[0].read, true);
  assert.equal(input.read, false);
  rules[0].actorFilter.mode = "allowlist";
  assert.deepEqual(format([input], rules), []);
  rules[0].actorFilter.names = ["Writer"];
  assert.equal(format([input], rules)[0].url, item.url);
  rules[0].actorFilter.names = [];
  assert.deepEqual(format([input], rules), []);
  rules[0].actorFilter.mode = "all";
  assert.equal(format([input], rules).length, 1);
  assert.equal(format([{ ...input, commentText: "ordinary comment" }], rules).length, 1);
  assert.equal(format([{ ...input, product: "gitlab" }], rules).length, 1);
});

test("name matching is full, case-sensitive and NFC-normalized and invalid filters are rejected", () => {
  const rule = { ...defaultNotificationRules()[0], actorFilter: { mode: "blocklist", names: ["가"] } };
  const text = mr.replace("Writer", "가".normalize("NFD"));
  assert.equal(previewNotificationRules([rule], text).hidden, true);
  rule.actorFilter.names = ["Writ", "writer"];
  assert.equal(previewNotificationRules([rule], mr).hidden, undefined);
  for (const filter of [null, {}, { mode: "bad", names: [] }, { mode: "blocklist", names: "Writer" }, { mode: "blocklist", names: [""] }, { mode: "blocklist", names: ["x".repeat(81)] }, { mode: "blocklist", names: Array(51).fill("x") }])
    assert.throws(() => validateNotificationRules([{ ...rule, actorFilter: filter }]), /actorFilter/);
  assert.throws(() => validateNotificationRules([{ ...rule, pattern: "plain" }]), /actor 캡처/);
  assert.equal(previewNotificationRules([{ ...rule, pattern: "^(?<actor>Writer)?x$", titleTemplate: "${actor}", descriptionTemplate: "", actorFilter: { mode: "allowlist", names: ["Writer"] } }], "x").hidden, true);
});
