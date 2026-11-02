import { disclosureScrollDelta } from "../shared/ui/disclosure-scroll.js";
import { icon } from "../shared/ui/icons.js";
import { renderInbox } from "../features/inbox/view.js";
import { captureInboxLayout, animateInboxExits, clearInboxExits } from "../features/inbox/exit-animation.js";
import { renderWorkboard } from "../features/work/view.js";
import { renderSettings } from "../features/settings/view.js";
import { renderAccounts } from "../features/accounts/view.js";
import { renderFilters } from "../features/filters/view.js";
import { renderSegmentedControl, captureSelectionPositions, animateSelectionChanges } from "../shared/ui/segmented-control.js";

const NAV_ICONS = { inbox: "bell", work: "work", filters: "filter", accounts: "accounts", settings: "settings" };
const PAGE_VIEWS = { inbox: renderInbox, work: renderWorkboard, settings: renderSettings, accounts: renderAccounts, filters: renderFilters };

const focusKey = element => element.id || `${element.tagName}:${JSON.stringify(Object.entries(element.dataset).toSorted())}`;
class AppView {
  #document;
  #toastTimer;
  #pageMarkup;
  #inboxMarkup;
  #pageKind;
  #draftComposing = false;
  setDraftComposing(value) { this.#draftComposing = value; }
  constructor(document) {
    this.#document = document;
    const $ = selector => document.querySelector(selector);
    $(".brand").innerHTML = icon("logo");
    $("#scrollTopButton").innerHTML = `${icon("chevron")}<span>맨 위로</span>`;
    for (const button of document.querySelectorAll(".nav-button[data-view]")) button.innerHTML = icon(NAV_ICONS[button.dataset.view]);
    for (const [id, name] of [["refreshButton", "refresh"], ["searchButton", "search"], ["clearSearchButton", "close"], ["hideButton", "close"]]) $("#" + id).innerHTML = icon(name);
  }
  render(model) {
    const document = this.#document;
    const $ = selector => document.querySelector(selector);
    const previousPositions = captureSelectionPositions(document);
    const activeElement = document.activeElement;
    const shouldRestoreFocus = $("#content").contains(activeElement) || $("#inboxModes").contains(activeElement);
    const focusedKey = shouldRestoreFocus ? focusKey(activeElement) : null;
    const focusPeers = focusedKey ? [...document.querySelectorAll("#content button, #content a, #content input, #content select, #content textarea, #content summary, #inboxModes button")].filter(element => focusKey(element) === focusedKey) : [];
    const focusedIndex = focusPeers.indexOf(activeElement);
    const selection = typeof activeElement.selectionStart === "number" ? [activeElement.selectionStart, activeElement.selectionEnd, activeElement.selectionDirection] : null;
    this.#renderHeader(model);
    this.#renderInboxMode(model);
    this.#renderSyncStatus(model);
    this.#renderSearch(model);
    this.#renderNavigation(model);
    this.#renderPage(model);
    if (focusedKey && !activeElement.isConnected) {
      const candidates = [...document.querySelectorAll("#content button, #content a, #content input, #content select, #content textarea, #content summary, #inboxModes button")]
        .filter(element => focusKey(element) === focusedKey && !element.disabled && element.getClientRects().length);
      const target = candidates[Math.min(focusedIndex, candidates.length - 1)];
      target?.focus({ preventScroll: true });
      if (target && selection && typeof target.setSelectionRange === "function") target.setSelectionRange(...selection);
    }
    this.updateScrollAffordance();
    animateSelectionChanges(document, previousPositions);
  }
  #renderHeader(model) {
    const document = this.#document;
    const $ = selector => document.querySelector(selector);
    $("#viewTitle").textContent = model.title;
    $("#totalCount").textContent = model.unread.isLoading ? "" : model.unread.count;
    $("#totalCount").classList.toggle("skeleton", model.unread.isLoading);
    $("#totalCount").classList.toggle("skeleton-count", model.unread.isLoading);
    $("#totalCount").setAttribute("aria-label", model.unread.label);
    $("#totalCount").hidden = model.unread.isHidden;
    $("#demoBadge").hidden = !model.isDemo;
    $("#exitDemoButton").hidden = !model.isDemo;
  }
  #renderInboxMode(model) {
    const document = this.#document;
    const $ = selector => document.querySelector(selector);
    $("#inboxToolbar").hidden = !model.inboxMode.isVisible;
    $("#inboxModes").hidden = !model.inboxMode.isVisible;
    const nextInboxMarkup = renderSegmentedControl({ name: "inbox", label: "알림 보기", className: "inbox-modes", value: model.inboxMode.selected, isDisabled: !model.inboxMode.isVisible,
      options: [{ value: "all", label: "전체", id: "allNotificationsButton" }, { value: "unread", label: "미읽음", id: "unreadButton" }],
    });
    if (nextInboxMarkup !== this.#inboxMarkup) { $("#inboxModes").innerHTML = nextInboxMarkup; this.#inboxMarkup = nextInboxMarkup; }
  }
  #renderSyncStatus(model) {
    const document = this.#document;
    const $ = selector => document.querySelector(selector);
    $("#refreshButton").classList.toggle("spin", model.isRefreshing);
    $("#refreshButton").setAttribute("aria-busy", String(model.isRefreshing));
    $("#syncStatus").textContent = model.syncLabel;
    $("#statusDot").className = `status-dot ${model.connectionStatus}`;
  }
  #renderSearch(model) {
    const document = this.#document;
    const $ = selector => document.querySelector(selector);
    $("#searchButton").hidden = !model.search.canSearch;
    $("#searchButton").classList.toggle("active", model.search.isOpen);
    $("#searchButton").setAttribute("aria-expanded", String(model.search.isOpen));
    $("#searchRow").hidden = !model.search.canSearch || !model.search.isOpen;
    $("#searchInput").placeholder = model.search.placeholder;
    if ($("#searchInput").value !== model.search.query) $("#searchInput").value = model.search.query;
    $("#clearSearchButton").hidden = !model.search.query;
  }
  #renderNavigation(model) {
    const document = this.#document;
    const $ = selector => document.querySelector(selector);
    const markAll = $("#markAllButton");
    markAll.hidden = !model.canMarkAllRead;
    markAll.disabled = model.markAllRead.disabled;
    markAll.setAttribute("aria-busy", String(model.markAllRead.busy));
    markAll.innerHTML = `${icon("mark-read")}<span>전체 읽음</span>`;
    markAll.title = `검색, 필터와 관계없이 불러온 미읽음 알림 ${model.markAllRead.count}개를 읽음 처리`;
    markAll.setAttribute("aria-label", markAll.title);
    for (const button of document.querySelectorAll("[data-view]")) {
      const isCurrent = button.dataset.view === model.view;
      button.classList.toggle("active", isCurrent);
      if (isCurrent) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  }
  #renderPage(model) {
    const document = this.#document;
    const $ = selector => document.querySelector(selector);
    if (this.#draftComposing && model.page.kind === this.#pageKind) return;
    this.#draftComposing = false;
    const drafts = [...$("#content").querySelectorAll("input[data-preserve-draft], select[data-preserve-draft], textarea[data-preserve-draft], details[data-preserve-draft]")].map(element => ({ id: element.id, key: element.dataset.draftKey, value: element.value, checked: element.checked, open: element.open, height: element.style.height }));
    const scrollTop = $("#content").scrollTop;
    const nextPageMarkup = PAGE_VIEWS[model.page.kind](model.page.model);
    if (model.page.kind !== this.#pageKind) clearInboxExits($("#content"));
    const isInboxUpdate = model.page.kind === "inbox" && this.#pageKind === "inbox" && nextPageMarkup !== this.#pageMarkup;
    const previousLayout = isInboxUpdate ? captureInboxLayout($("#content")) : null;
    if (nextPageMarkup !== this.#pageMarkup || model.page.kind === "settings") { $("#content").innerHTML = nextPageMarkup; this.#pageMarkup = nextPageMarkup; }
    for (const draft of drafts) {
      const target = document.getElementById(draft.id);
      if (target?.dataset.draftKey === draft.key) {
        if (draft.value !== undefined) target.value = draft.value;
        if (draft.checked !== undefined) target.checked = draft.checked;
        if (draft.open !== undefined) target.open = draft.open;
        target.style.height = draft.height;
      }
    }
    this.#pageKind = model.page.kind;
    $("#content").scrollTop = scrollTop;
    if (previousLayout) animateInboxExits($("#content"), previousLayout, model.page.model.readKeys);
  }
  revealDisclosure = previousTrigger => {
    const document = this.#document;
    const content = document.querySelector("#content");
    const trigger = [...content.querySelectorAll('button[aria-expanded="true"]')]
      .find(button => focusKey(button) === focusKey(previousTrigger));
    if (!trigger) return;
    const panel = trigger.hasAttribute("aria-controls")
      ? document.getElementById(trigger.getAttribute("aria-controls"))
      : trigger.closest(".work-card")?.querySelector(".work-timeline");
    if (!panel || panel.hidden) return;
    const viewport = content.getBoundingClientRect();
    const delta = disclosureScrollDelta({ viewportTop: viewport.top, viewportBottom: viewport.bottom,
      triggerTop: trigger.getBoundingClientRect().top, panelBottom: panel.getBoundingClientRect().bottom,
      loading: panel.getAttribute("aria-busy") === "true" });
    if (delta <= 0) return;
    const reduceMotion = document.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches;
    content.scrollBy({ top: delta, behavior: reduceMotion ? "instant" : "smooth" });
  };
  updateScrollAffordance = () => {
    const content = this.#document.querySelector("#content");
    this.#document.querySelector("#scrollTopButton").hidden = content.scrollTop < 160;
  };
  scrollToTop = () => {
    const content = this.#document.querySelector("#content");
    content.focus({ preventScroll: true });
    const reduceMotion = this.#document.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches;
    content.scrollTo({ top: 0, behavior: reduceMotion ? "instant" : "smooth" });
  };
  notify = message => {
    const $ = selector => this.#document.querySelector(selector);
    $("#toast").textContent = message;
    $("#toast").hidden = false;
    clearTimeout(this.#toastTimer);
    this.#toastTimer = setTimeout(() => { $("#toast").hidden = true; }, 3500);
  };
  focusSearch = () => { this.#document.querySelector("#searchInput").focus(); };
  focusNotification = item => {
    const document = this.#document;
    const row = [...document.querySelectorAll(".notification")].find(row => row.dataset.itemId === item.id && row.dataset.accountId === item.accountId);
    row?.querySelector(".open-notification")?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  };
  dispose() { clearTimeout(this.#toastTimer); clearInboxExits(this.#document.querySelector("#content")); }
}
export const createAppView = document => new AppView(document);
