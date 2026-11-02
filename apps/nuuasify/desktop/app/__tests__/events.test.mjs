import test from "node:test";
import assert from "node:assert/strict";
import { bindAppEvents } from "../events.js";
import { createAppState, createAppStore } from "../store.js";
import { createPreferencesController } from "../../features/settings/controller.js";

test("summary activation commits disclosure state synchronously before another render and unbind releases listeners", () => {
  const controls = new Map();
  const element = selector => {
    if (!controls.has(selector)) controls.set(selector, { listeners: new Map(),
      addEventListener(type, listener) { this.listeners.set(type, listener); },
      removeEventListener(type, listener) { if (this.listeners.get(type) === listener) this.listeners.delete(type); },
    });
    return controls.get(selector);
  };
  const store = createAppStore(createAppState());
  const preferences = createPreferencesController({ api: {}, store, notify: () => {} });
  const document = { querySelector: element, querySelectorAll: () => [], defaultView: element("window"),
    addEventListener: (...args) => element("document").addEventListener(...args),
    removeEventListener: (...args) => element("document").removeEventListener(...args) };
  const unbind = bindAppEvents({ document, api: {}, store, preferences, session: {}, notifications: {}, work: {}, accounts: {}, view: {} });
  const disclosure = { id: "comment-rule-1-card", open: false, matches: selector => selector === "details[data-rule-disclosure]" };
  const summary = { parentElement: disclosure };
  let prevented = false;
  const event = { target: { closest: selector => selector === "summary" ? summary : null }, preventDefault() { prevented = true; } };
  element("#content").listeners.get("click")(event);
  assert.equal(prevented, true);
  assert.deepEqual(store.getState().commentRuleEditor.openSections, [disclosure.id]);
  store.applyServerSnapshot({ online: true });
  assert.deepEqual(store.getState().commentRuleEditor.openSections, [disclosure.id]);
  disclosure.open = true;
  element("#content").listeners.get("click")(event);
  assert.deepEqual(store.getState().commentRuleEditor.openSections, []);
  unbind();
  assert.ok([...controls.values()].every(control => control.listeners.size === 0));
});


test("external link clicks normalize Cmd into background intent for inbox originals and every work link", () => {
  const controls = new Map();
  const element = selector => {
    if (!controls.has(selector)) controls.set(selector, {
      listeners: new Map(),
      addEventListener(type, listener) { this.listeners.set(type, listener); },
      removeEventListener(type) { this.listeners.delete(type); },
    });
    return controls.get(selector);
  };
  const calls = [], store = createAppStore(createAppState());
  const document = { querySelector: element, querySelectorAll: () => [], defaultView: element("window"),
    addEventListener: (...args) => element("document").addEventListener(...args),
    removeEventListener: (...args) => element("document").removeEventListener(...args) };
  const unbind = bindAppEvents({ document, api: {}, store, preferences: {}, session: {},
    notifications: { open: (...args) => calls.push(args) }, work: { open: (...args) => calls.push(args) }, accounts: {}, view: {} });
  for (const metaKey of [false, true]) {
    for (const dataset of [{ open: "n", account: "a" }, { open: "n", account: "a", openOriginal: "true" }, { workUrl: "https://example.test/work" }]) {
      const anchor = { dataset, matches: selector => selector === "a", getAttribute: () => null };
      let prevented = false;
      element("#content").listeners.get("click")({ metaKey, ctrlKey: true,
        target: { closest: selector => selector === "summary" ? null : anchor },
        preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      assert.deepEqual(calls.at(-1), dataset.workUrl ? [dataset.workUrl, { background: metaKey }]
        : ["a", "n", { original: dataset.openOriginal === "true", background: metaKey }]);
    }
  }
  store.update({ view: "work" });
  const anchor = { dataset: { workUrl: "https://example.test/keyboard" }, tagName: "A",
    getAttribute: () => null, matches: selector => ["a", "a[data-open], a[data-work-url]"].includes(selector),
    closest: selector => selector === "button, a[data-work-url], a[data-open]" ? anchor : null };
  document.activeElement = anchor;
  const before = calls.length;
  let prevented = false;
  for (const repeat of [false, true]) element("document").listeners.get("keydown")({
    key: "Enter", metaKey: true, repeat, target: anchor, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(calls.length, before + 1);
  assert.deepEqual(calls.at(-1), [anchor.dataset.workUrl, { background: true }]);
  unbind();
});
