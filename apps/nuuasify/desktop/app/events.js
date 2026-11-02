import { handleSegmentedKeydown } from "../shared/ui/segmented-control.js";

export function bindAppEvents({ document, api, store, session, notifications, work, preferences, accounts, view }) {
  const $ = selector => document.querySelector(selector);
  const disposers = [];
  function listen(element, event, listener, options) {
    element.addEventListener(event, listener, options);
    disposers.push(() => element.removeEventListener(event, listener, options));
  }
  const focusRule = (index, field = "summary") => {
    const target = index === null ? null : document.getElementById(`comment-rule-${index}-${field}`);
    (target || $("#addCommentRule"))?.focus();
  };
  for (const button of document.querySelectorAll("[data-view]")) listen(button, "click", () => session.navigate(button.dataset.view));
  listen($("#inboxModes"), "click", event => {
    const button = event.target.closest("[data-segment-value]");
    if (button && store.getState().view === "inbox") notifications.selectMode(button.dataset.segmentValue === "unread");
  });
  function handleContentClick(event) {
    const summary = event.target.closest("summary");
    const disclosure = summary?.parentElement;
    if (disclosure?.matches("details[data-rule-disclosure]")) {
      // Native toggle events run in a later task; commit the disclosure choice before a snapshot can render.
      event.preventDefault();
      preferences.changeCommentRuleDisclosure(disclosure.id, !disclosure.open);
      return;
    }
    const button = event.target.closest("button, a[data-work-url], a[data-open]");
    if (!button || button.disabled) return;
    const isOpening = button.getAttribute("aria-expanded") === "false";
    if (button.matches("a")) event.preventDefault();
    const { segmentValue, retryAccount, olderAccount, workChildren, workReferences, workExpand, timelineRetry, workUrl, group, bundle, bundleRead, read, open, remove, account, action } = button.dataset;
    if (segmentValue && button.closest('[data-segmented-control="work"]')) work.selectMode(segmentValue);
    else if (retryAccount) void session.retryAccount(retryAccount);
    else if (olderAccount) void notifications.loadOlder(olderAccount);
    else if (workChildren) work.toggleChildren(workChildren);
    else if (workReferences) work.toggleReferences(workReferences);
    else if (workExpand) work.toggleTimeline(workExpand);
    else if (timelineRetry) void work.loadTimeline(timelineRetry, true);
    else if (workUrl) void work.open(workUrl, { background: event.metaKey === true });
    else if (group) notifications.toggleGroup(group);
    else if (bundle) notifications.toggleBundle(account, bundle);
    else if (bundleRead) void notifications.markBundleRead(account, bundleRead);
    else if (read) void notifications.toggleRead(account, read);
    else if (open) void notifications.open(account, open, { original: button.dataset.openOriginal === "true", background: event.metaKey === true });
    else if (remove) void accounts.remove(remove);
    else if (action === "connect") accounts.open();
    else if (action === "demo") session.enterDemo();
    else if (action === "apply-filter") session.navigate("inbox");
    else if (action === "clear-filter") session.clearProducts();
    else if (action === "test-notification") void preferences.sendTestNotification();
    else if (action === "notification-settings") void preferences.openNotificationSettings();
    else if (action === "add-comment-rule") focusRule(preferences.addCommentRule(), "name");
    else if (action === "remove-comment-rule") focusRule(preferences.removeCommentRule(Number(button.dataset.ruleIndex)));
    else if (action === "move-comment-rule") focusRule(preferences.moveCommentRule(Number(button.dataset.ruleIndex), Number(button.dataset.ruleDirection)));
    else if (action === "toggle-comment-rules") preferences.toggleCommentRuleEditor();
    else if (action === "save-comment-rules") void preferences.saveCommentRules();
    else if (action === "default-comment-rules") void preferences.loadDefaultCommentRules();
    else if (action === "preview-comment-rules") void preferences.previewCommentRules();
    else if (action === "install-cli") void preferences.installCli();
    if (isOpening) view.revealDisclosure(button);
  }
  listen($("#content"), "click", handleContentClick);
  function handleRuleInput(event) {
    const control = event.target;
    if (control.matches("[data-rule-field]")) preferences.changeCommentRuleField(Number(control.dataset.ruleIndex), control.dataset.ruleField, control.type === "checkbox" ? control.checked : control.value);
    else if (control.matches("[data-rule-sample]")) preferences.changeCommentRuleSample(control.value);
  }
  listen($("#content"), "input", handleRuleInput);
  listen($("#content"), "toggle", event => {
    if (event.target.matches("details[data-rule-disclosure]") && event.target.isConnected) preferences.changeCommentRuleDisclosure(event.target.id, event.target.open);
  }, true);
  listen($("#content"), "compositionstart", event => { if (event.target.matches("[data-rule-field], [data-rule-sample]")) view.setDraftComposing(true); });
  listen($("#content"), "compositionend", event => {
    if (event.target.matches("[data-rule-field], [data-rule-sample]")) { view.setDraftComposing(false); handleRuleInput(event); }
  });
  listen($("#content"), "change", event => {
    handleRuleInput(event);
    if (event.target.dataset.product) session.selectProduct(event.target.dataset.product, event.target.checked);
    if (event.target.dataset.setting) void preferences.changeSetting(event.target.dataset.setting, event.target.checked);
  });
  listen($("#refreshButton"), "click", session.refresh);
  listen($("#hideButton"), "click", () => api?.hide());
  listen($("#markAllButton"), "click", notifications.markAllRead);
  listen($("#scrollTopButton"), "click", view.scrollToTop);
  listen($("#content"), "scroll", view.updateScrollAffordance);
  listen(document.defaultView, "resize", view.updateScrollAffordance);
  listen($("#exitDemoButton"), "click", session.exitDemo);
  listen($("#searchButton"), "click", () => { session.toggleSearch(); if (store.getState().searchOpen) view.focusSearch(); });
  listen($("#searchInput"), "input", event => session.setQuery(event.target.value));
  listen($("#clearSearchButton"), "click", () => { session.setQuery(""); view.focusSearch(); });
  function handlePrefetchIntent(event) {
    const trigger = event.target.closest('[data-view="work"], [data-work-expand]');
    if (!trigger || (event.relatedTarget && trigger.contains(event.relatedTarget))) return;
    if (trigger.dataset.workExpand) void work.loadTimeline(trigger.dataset.workExpand);
    else void work.load();
  }
  listen(document, "pointerover", handlePrefetchIntent);
  listen(document, "focusin", handlePrefetchIntent);
  listen(document, "keydown", event => {
    if ($("#accountDialog").open) return;
    if (handleSegmentedKeydown(event)) return;
    if (event.key === "Escape") { api?.hide(); return; }
    if (event.key === "Enter" && event.metaKey && event.target.matches("a[data-open], a[data-work-url]")) {
      event.preventDefault();
      if (!event.repeat) handleContentClick(event);
      return;
    }
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName) || store.getState().view !== "inbox") return;
    const key = event.key.toLowerCase();
    if (key === "e") void notifications.markFocusedRead();
    else if (key === "enter" && !["BUTTON", "A"].includes(document.activeElement.tagName)) notifications.activateFocused();
    else if (key === "j" || key === "k") {
      const item = notifications.moveFocus(key === "j" ? "next" : "previous");
      if (item) view.focusNotification(item);
    }
  });
  const window = document.defaultView;
  listen(window, "online", () => api?.setOnline(true));
  listen(window, "offline", () => api?.setOnline(false));
  return () => { for (const dispose of disposers) dispose(); };
}
