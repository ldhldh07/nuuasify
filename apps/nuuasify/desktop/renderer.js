import { icon } from "./icons.js";
import {
  PRODUCTS,
  visibleNotifications,
  groupNotifications,
  orderProducts,
  bundleNotifications,
  isNotificationBundle,
  escapeHtml as html,
  timeAgo,
  syncLabel,
  isInitialInboxLoading,
} from "./inbox-model.js";
import { demoSnapshot } from "./demo.js";
import { renderWorkboard } from "./work-view.js";
import { skeletonList } from "./loading-view.js";

const api = window.nudge;
const $ = (selector) => document.querySelector(selector);
const state = {
  live: {
    accounts: [],
    notifications: [],
    settings: { unreadOnly: true, markAsReadOnOpen: true },
    online: navigator.onLine,
  },
  demo: null,
  hydrated: !api,
  view: "inbox",
  query: "",
  products: [],
  groupExpansion: new Map(),
  expandedBundles: new Set(),
  focusedKey: null,
  work: { accounts: [], loaded: false, online: true },
  workRequested: false,
  workBusy: false,
  workError: "",
  workMode: "mine",
  unreadOnly: true,
  expandedWork: new Set(),
};
const snapshot = () => state.demo || state.live;
const isGroupExpanded = key => state.groupExpansion.get(key) ?? state.unreadOnly;
function selectInboxMode(unreadOnly, reset = false) {
  if (reset || state.unreadOnly !== unreadOnly) {
    state.groupExpansion.clear();
    state.focusedKey = null;
  }
  state.unreadOnly = unreadOnly;
}
const selection = () =>
  visibleNotifications(snapshot().notifications, {
    query: state.query,
    unreadOnly: state.unreadOnly,
    products: state.products,
  });
let toastTimer;
let savingAccount = false;
let pendingRead = false;

function toast(message) {
  $("#toast").textContent = message;
  $("#toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $("#toast").hidden = true;
  }, 3500);
}
function productIcon(product) {
  const item = PRODUCTS[product] || { color: "#6b778c", glyph: "N" };
  return `<span class="product-icon" style="background:${item.color}" aria-hidden="true">${item.glyph}</span>`;
}
function applyState(next) {
  state.live = { ...state.live, ...next };
  state.hydrated = true;
  render();
}
async function loadWork(manual = false) {
  if (state.workBusy || state.demo) return;
  state.workRequested = true;
  state.workBusy = true;
  state.workError = "";
  render();
  try { state.work = await api.getWork(manual); }
  catch (cause) { state.workError = cause.message; }
  finally { state.workBusy = false; render(); }
}
function work() {
  return renderWorkboard(state.demo?.work || state.work, snapshot().notifications, {
    mode: state.workMode, query: state.query, busy: state.workBusy,
    error: state.workError, expanded: state.expandedWork,
  });
}
function emptyState(title, description) {
  return `<div class="empty"><div>${icon("check")}<strong>${html(title)}</strong><p>${html(description)}</p></div></div>`;
}
function welcome() {
  return `<section class="welcome"><div class="welcome-symbol">${icon("logo")}</div><h2>업무 알림, 한곳에서.</h2><p>Jira와 Confluence, GitLab의 새 소식을<br>작은 메뉴바 인박스에 모아보세요.</p><button class="primary" data-action="connect">계정 연결하기</button><button class="text-button" data-action="demo">샘플 알림으로 둘러보기 ${icon("arrow")}</button><div class="welcome-products"><span>Jira</span><span>Confluence</span><span>GitLab</span></div></section>`;
}
function notificationRow(item) {
  const canReopen = state.demo || item.product !== "gitlab" || !item.read;
  return `<article class="notification ${item.read ? "read" : ""} ${state.focusedKey === `${item.accountId}:${item.id}` ? "keyboard-focus" : ""}" data-item-id="${html(item.id)}" data-account-id="${html(item.accountId)}">
    ${productIcon(item.product)}<button class="open-notification" data-open="${html(item.id)}" data-account="${html(item.accountId)}"><span class="notification-title">${html(item.title)}</span><span class="notification-description">${html(item.description)}</span></button>
    <div class="notification-right"><time datetime="${html(item.timestamp)}">${timeAgo(item.timestamp)}</time><button class="read-button" data-read="${html(item.id)}" data-account="${html(item.accountId)}" ${canReopen ? "" : "disabled"} aria-label="${canReopen ? (item.read ? "읽지 않음으로 표시" : "읽음으로 표시") : "GitLab 완료 항목"}" title="${canReopen ? (item.read ? "읽지 않음으로 표시" : "읽음으로 표시") : "GitLab에서 완료한 항목이에요"}">${item.read ? icon("check") : '<span class="unread-dot"></span>'}</button></div></article>`;
}
function bundleKey(bundle) {
  return `${bundle.accountId}:${bundle.id}`;
}
function selectedBundle(accountId, id) {
  return bundleNotifications(selection()).find(item =>
    isNotificationBundle(item) && item.accountId === accountId && item.id === id);
}
function bundleRow(bundle) {
  const key = bundleKey(bundle);
  const expanded = state.expandedBundles.has(key);
  const confluence = bundle.kind === "confluence-bundle";
  const title = confluence ? `${bundle.actorName} · 페이지 업데이트 ${bundle.items.length}개` : `${bundle.issueKey} · 댓글 ${bundle.items.length}개`;
  const pages = [...new Set(bundle.items.map(item => item.subjectTitle).filter(Boolean))];
  const description = confluence ? `${bundle.spaceKey} · ${pages.join(" · ") || "각 페이지를 펼쳐서 확인하세요"}` : `${bundle.actorName} · ${bundle.subjectTitle || "연속된 댓글 알림"}`;
  const windowLabel = confluence ? "2분 이내" : "30초 이내";
  const tooltip = confluence ? "같은 스페이스·발신자의 페이지 업데이트를 첫 알림부터 2분 이내로 묶었어요" : "같은 이슈·발신자의 댓글을 첫 알림부터 30초 이내로 묶었어요";
  return `<section class="comment-bundle"><article class="notification bundle-summary ${bundle.read ? "read" : ""} ${state.focusedKey === key ? "keyboard-focus" : ""}" data-item-id="${html(bundle.id)}" data-account-id="${html(bundle.accountId)}">
    ${productIcon(bundle.product)}<button class="open-notification" data-bundle="${html(bundle.id)}" data-account="${html(bundle.accountId)}" aria-expanded="${expanded}" title="${html(tooltip)}"><span class="notification-title bundle-title">${html(title)}${icon("chevron")}</span><span class="notification-description" title="${html(description)}">${html(description)}</span><span class="bundle-note">${windowLabel}${bundle.unreadCount ? ` · 읽지 않음 ${bundle.unreadCount}개` : " · 모두 읽음"}</span></button>
    <div class="notification-right"><time datetime="${html(bundle.timestamp)}">${timeAgo(bundle.timestamp)}</time><button class="read-button" data-bundle-read="${html(bundle.id)}" data-account="${html(bundle.accountId)}" aria-label="묶음 ${bundle.items.length}개 모두 ${bundle.read ? "읽지 않음" : "읽음"}으로 표시" title="묶음 전체 ${bundle.read ? "읽지 않음" : "읽음"}으로 표시">${bundle.read ? icon("check") : '<span class="unread-dot"></span>'}</button></div></article>
    <div class="bundle-children" ${expanded ? "" : "hidden"}>${bundle.items.map(notificationRow).join("")}</div></section>`;
}
function visibleRows(group) {
  if (!isGroupExpanded(group.key)) return [];
  return group.accounts.flatMap(account => bundleNotifications(account.items).flatMap(item => isNotificationBundle(item)
    ? [item, ...(state.expandedBundles.has(bundleKey(item)) ? item.items : [])]
    : [item]));
}
function inboxLoading() {
  return isInitialInboxLoading(snapshot(), { hydrated: state.hydrated, demo: Boolean(state.demo) });
}
function inbox() {
  const current = snapshot();
  if (!current.accounts.length) return inboxLoading() ? skeletonList("inbox", "알림을 가져오고 있어요") : welcome();
  const items = selection();
  const groups = groupNotifications(current.accounts, items);
  let result = state.demo
    ? '<div class="demo-notice">샘플 알림이에요. 실제 서비스에 연결되어 있지 않습니다.</div>'
    : "";
  result += current.accounts.map(account => `${account.error ? `<p class="error-message">${account.provider === "gitlab" ? "GitLab" : "Atlassian"} · ${html(account.name)} · ${html(account.error)}</p>` : ""}${account.truncated ? `<div class="demo-notice">${html(account.name)} · 최근 알림만 표시하고 있어요. 더 오래된 항목은 서비스에서 확인해 주세요.</div>` : ""}`).join("");
  result += groups.map(group => {
    const collapsed = !isGroupExpanded(group.key);
    const multipleAccounts = current.accounts.filter(account => account.provider === (group.product === "gitlab" ? "gitlab" : "atlassian")).length > 1;
    const accountRows = group.accounts.map(account => {
      const host = account.baseUrl ? new URL(account.baseUrl).host : "";
      return `<section class="account-group">${multipleAccounts ? `<div class="account-header"><span class="account-name">${html(account.name)}</span>${host ? `<span class="account-host">${html(host)}</span>` : ""}</div>` : ""}${bundleNotifications(account.items).map(item => isNotificationBundle(item) ? bundleRow(item) : notificationRow(item)).join("")}</section>`;
    }).join("");
    return `<section class="product-group"><button class="product-header ${collapsed ? "collapsed" : ""}" data-group="${html(group.key)}" aria-expanded="${!collapsed}">${productIcon(group.product)}<span>${PRODUCTS[group.product]?.name || html(group.product)}</span><span class="group-count">${group.items.length}</span>${icon("chevron")}</button><div ${collapsed ? "hidden" : ""}>${accountRows}</div></section>`;
  }).join("");
  if (!items.length && !current.accounts.some((account) => account.error)) {
    result += inboxLoading()
      ? skeletonList("inbox", "알림을 가져오고 있어요")
      : emptyState(
          state.query || state.products.length
            ? "일치하는 알림이 없어요"
            : "모두 확인했어요",
          state.query || state.products.length
            ? "검색어나 제품 필터를 바꿔보세요."
            : "새 알림이 오면 여기에 모아둘게요.",
        );
  }
  return result;
}
function settingRow(key, title, note, checked) {
  return `<label class="setting-row"><span><span class="setting-label">${title}</span><span class="setting-note">${note}</span></span><input class="toggle" data-setting="${key}" type="checkbox" ${checked ? "checked" : ""} aria-label="${title}" /></label>`;
}
function settings() {
  const options = state.live.settings;
  return `<section class="page-section"><h2 class="section-heading">창과 알림</h2>
    ${settingRow("keepWindowOnBlur", "다른 창을 눌러도 유지", "끄면 다른 곳을 클릭할 때 인박스를 숨깁니다.", options.keepWindowOnBlur)}
    ${settingRow("markAsReadOnOpen", "열 때 읽음으로 표시", "알림 링크를 열면 원래 서비스에도 반영합니다.", options.markAsReadOnOpen)}
    ${settingRow("showUnreadCount", "메뉴바에 읽지 않은 개수 표시", "끄면 숫자 대신 빨간 점으로 새 알림을 표시합니다.", options.showUnreadCount)}
    ${settingRow("desktopNotifications", "새 알림을 macOS에 표시", "첫 조회 이후 새로 들어온 알림을 알려줍니다.", options.desktopNotifications)}
    ${settingRow("openAtLogin", "로그인 시 자동 실행", "로그인하면 메뉴바에서 조용히 시작합니다.", state.live.openAtLogin)}
    <p class="settings-footnote">알림은 30초마다, 계정 정보는 1시간마다 갱신합니다.<br>창을 열면 다시 확인하며, 최근 10초 이내 조회는 생략합니다.<br>서버 요청 제한이나 오류가 있으면 잠시 기다린 뒤 재시도합니다.</p></section>`;
}
function accounts() {
  return `<section class="page-section"><h2 class="section-heading">연결한 계정</h2><p class="section-note">토큰은 이 Mac에 암호화해 보관합니다.</p>
    ${state.live.accounts.length ? state.live.accounts.map((account) => `<div class="account-card"><div class="account-card-header"><span class="avatar">${html(account.name?.slice(0, 1).toUpperCase() || "N")}</span><strong>${html(account.name)}</strong><button class="text-button" data-remove="${html(account.id)}">연결 해제</button></div><p>${account.provider === "atlassian" ? "Atlassian · Jira / Confluence" : "GitLab"} · ${html(new URL(account.baseUrl).host)}</p>${account.error ? `<p class="error-message">${html(account.error)}</p>` : `<p>${account.lastSyncAt ? `${timeAgo(account.lastSyncAt)} 동기화` : "첫 동기화 대기 중"}</p>`}</div>`).join("") : '<p class="section-note">아직 연결한 계정이 없어요.</p>'}
    <button class="primary" data-action="connect" style="margin-top:14px">+ 계정 추가</button></section>`;
}
function filters() {
  const available = orderProducts(snapshot().notifications.map((item) => item.product));
  const products = available.length
    ? available
    : ["jira", "gitlab", "confluence"];
  return `<section class="page-section"><h2 class="section-heading">제품 필터</h2><p class="section-note">선택하지 않으면 모든 제품을 표시합니다.</p>${products.map((key) => `<label class="filter-option"><input type="checkbox" data-product="${key}" ${state.products.includes(key) ? "checked" : ""} />${productIcon(key)}${PRODUCTS[key]?.name || key}</label>`).join("")}<button class="secondary" data-action="apply-filter">목록 보기</button><button class="text-button" data-action="clear-filter">초기화</button></section>`;
}
function render() {
  const current = snapshot();
  $("#viewTitle").textContent = {
    inbox: "알림",
    work: "업무",
    settings: "설정",
    accounts: "계정",
    filters: "필터",
  }[state.view];
  const loadingCount = inboxLoading();
  const totalUnread = current.notifications.filter(item => !item.read).length;
  $("#totalCount").textContent = loadingCount ? "" : totalUnread;
  $("#totalCount").classList.toggle("skeleton", loadingCount);
  $("#totalCount").classList.toggle("skeleton-count", loadingCount);
  $("#totalCount").setAttribute("aria-label", loadingCount ? "알림 개수 불러오는 중" : `읽지 않은 알림 ${totalUnread}개`);
  $("#totalCount").hidden = (!current.accounts.length && !loadingCount) || state.view !== "inbox";
  $("#demoBadge").hidden = !state.demo;
  $("#exitDemoButton").hidden = !state.demo;
  $("#inboxModes").hidden = state.view !== "inbox" || !current.accounts.length;
  for (const [id, unreadOnly] of [["allNotificationsButton", false], ["unreadButton", true]]) {
    $(`#${id}`).setAttribute("aria-pressed", String(state.view === "inbox" && state.unreadOnly === unreadOnly));
    $(`#${id}`).disabled = state.view !== "inbox";
  }
  $("#refreshButton").classList.toggle(
    "spin",
    state.live.accounts.some((account) => account.syncing) || (state.view === "work" && state.workBusy),
  );
  $("#refreshButton").setAttribute("aria-busy",
    String(state.live.accounts.some(account => account.syncing) || (state.view === "work" && state.workBusy)));
  $("#syncStatus").textContent = syncLabel(current, Boolean(state.demo));
  $("#statusDot").className =
    `status-dot ${!state.demo && current.accounts.length && current.accounts.every((account) => account.lastSyncAt && !account.error) && current.online ? "connected" : current.accounts.some((account) => account.error) || !current.online ? "error" : ""}`;
  $("#searchButton").hidden = !["inbox", "work"].includes(state.view);
  $("#markAllButton").hidden =
    state.view !== "inbox" || !selection().some((item) => !item.read);
  $("#searchRow").hidden =
    !["inbox", "work"].includes(state.view) || !$("#searchButton").classList.contains("active");
  $("#searchInput").placeholder = state.view === "work" ? "티켓, 담당자, MR 검색" : "알림, 문서, 프로젝트 검색";
  document
    .querySelectorAll("[data-view]")
    .forEach((button) =>
      button.classList.toggle("active", button.dataset.view === state.view),
    );
  const scrollTop = $("#content").scrollTop;
  $("#content").innerHTML = { inbox, work, settings, accounts, filters }[
    state.view
  ]();
  $("#content").scrollTop = scrollTop;
}
function openAccountDialog() {
  if (!api) return toast("계정 연결은 nuuasify 데스크톱 앱에서 할 수 있어요.");
  $("#accountError").hidden = true;
  $("#accountDialog").showModal();
  api.setDialogOpen(true);
}
function closeAccountDialog() {
  if (savingAccount) return;
  $("#accountDialog").close();
  $("#tokenInput").value = "";
  api?.setDialogOpen(false);
}
async function setRead(accountId, ids, read) {
  if (pendingRead) return;
  if (state.demo) {
    state.demo.notifications = state.demo.notifications.map((item) =>
      item.accountId === accountId && ids.includes(item.id)
        ? { ...item, read }
        : item,
    );
    render();
    return;
  }
  pendingRead = true;
  try {
    applyState(await api.markRead(accountId, ids, read));
  } catch (cause) {
    toast(cause.message);
  } finally {
    pendingRead = false;
  }
}
async function openNotification(accountId, id) {
  const item = snapshot().notifications.find(
    (entry) => entry.accountId === accountId && entry.id === id,
  );
  if (!item) return;
  if (state.demo)
    toast("샘플 알림이에요. 계정을 연결하면 원래 문서나 이슈를 열 수 있어요.");
  else if (item.url) {
    try {
      await api.openExternal(item.url);
    } catch (cause) {
      toast(cause.message);
      return;
    }
  } else toast("이 알림에는 열 수 있는 링크가 없어요.");
  if (snapshot().settings.markAsReadOnOpen && !item.read)
    await setRead(accountId, [id], true);
}

const navIcons = {
  inbox: "bell",
  work: "work",
  filters: "filter",
  accounts: "accounts",
  settings: "settings",
};
$(".brand").innerHTML = icon("logo");
document.querySelectorAll(".nav-button[data-view]").forEach((button) => {
  button.innerHTML = icon(navIcons[button.dataset.view]);
});
$("#refreshButton").innerHTML = icon("refresh");
$("#searchButton").innerHTML = icon("search");
$("#markAllButton").innerHTML = icon("check");
$("#hideButton").innerHTML = icon("close");

for (const button of document.querySelectorAll("[data-view]"))
  button.addEventListener("click", () => {
    state.view = button.dataset.view;
    state.focusedKey = null;
    render();
    if (state.view === "work" && !state.demo) void loadWork();
  });
$("#content").addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.workMode) {
    state.workMode = button.dataset.workMode;
    render();
    return;
  }
  if (button.dataset.workExpand) {
    const key = button.dataset.workExpand;
    state.expandedWork.has(key) ? state.expandedWork.delete(key) : state.expandedWork.add(key);
    render();
    return;
  }
  if (button.dataset.workUrl) {
    if (state.demo) return toast("샘플 업무예요. 연결한 계정에서는 원본을 열 수 있어요.");
    try { await api.openExternal(button.dataset.workUrl); }
    catch (cause) { toast(cause.message); }
    return;
  }
  if (button.dataset.group) {
    state.groupExpansion.set(button.dataset.group, !isGroupExpanded(button.dataset.group));
    render();
  } else if (button.dataset.bundle) {
    const bundle = selectedBundle(button.dataset.account, button.dataset.bundle);
    if (bundle) {
      const key = bundleKey(bundle);
      state.expandedBundles.has(key) ? state.expandedBundles.delete(key) : state.expandedBundles.add(key);
      render();
    }
  } else if (button.dataset.bundleRead) {
    const bundle = selectedBundle(button.dataset.account, button.dataset.bundleRead);
    if (bundle) await setRead(bundle.accountId, bundle.items.map(item => item.id), !bundle.read);
  } else if (button.dataset.read) {
    const item = snapshot().notifications.find(
      (entry) =>
        entry.accountId === button.dataset.account &&
        entry.id === button.dataset.read,
    );
    if (item) await setRead(item.accountId, [item.id], !item.read);
  } else if (button.dataset.open)
    await openNotification(button.dataset.account, button.dataset.open);
  else if (button.dataset.remove) {
    if (!confirm("이 계정의 연결을 해제할까요? 저장된 토큰도 삭제됩니다."))
      return;
    try {
      applyState(await api.removeAccount(button.dataset.remove));
    } catch (cause) {
      toast(cause.message);
    }
  } else {
    const action = button.dataset.action;
    if (action === "connect") openAccountDialog();
    if (action === "demo") {
      selectInboxMode(true, true);
      state.demo = demoSnapshot(state.live.settings);
      state.view = "inbox";
      render();
    }
    if (action === "apply-filter") {
      state.view = "inbox";
      render();
    }
    if (action === "clear-filter") {
      state.products = [];
      render();
    }
  }
});
$("#content").addEventListener("change", async (event) => {
  if (event.target.dataset.product) {
    const key = event.target.dataset.product;
    state.products = event.target.checked
      ? [...state.products, key]
      : state.products.filter((product) => product !== key);
  }
  if (event.target.dataset.setting) {
    const key = event.target.dataset.setting;
    try {
      if (key === "openAtLogin")
        state.live.openAtLogin = await api.setLaunchAtLogin(
          event.target.checked,
        );
      else
        applyState(await api.updateSettings({ [key]: event.target.checked }));
    } catch (cause) {
      toast(cause.message);
    }
    render();
  }
});
for (const [id, unreadOnly] of [["allNotificationsButton", false], ["unreadButton", true]])
  $(`#${id}`).addEventListener("click", () => {
    if (state.view !== "inbox") return;
    selectInboxMode(unreadOnly);
    render();
  });
$("#refreshButton").addEventListener("click", async () => {
  if (state.demo) return toast("데모에서는 자동으로 샘플을 갱신하지 않아요.");
  if (state.view === "work") return loadWork(true);
  if (!state.live.accounts.length) return openAccountDialog();
  try {
    applyState(await api.refresh());
  } catch (cause) {
    toast(cause.message);
  }
});
$("#hideButton").addEventListener("click", () => api?.hide());
$("#markAllButton").addEventListener("click", async () => {
  const items = selection().filter((item) => !item.read);
  for (const accountId of new Set(items.map((item) => item.accountId))) {
    await setRead(
      accountId,
      items
        .filter((item) => item.accountId === accountId)
        .map((item) => item.id),
      true,
    );
  }
});
$("#exitDemoButton").addEventListener("click", () => {
  state.demo = null;
  selectInboxMode(true, true);
  state.query = "";
  state.products = [];
  $("#searchInput").value = "";
  render();
});
$("#searchButton").addEventListener("click", () => {
  $("#searchButton").classList.toggle("active");
  render();
  if (!$("#searchRow").hidden) $("#searchInput").focus();
});
$("#searchInput").addEventListener("input", (event) => {
  state.query = event.target.value;
  state.focusedKey = null;
  render();
});
$("#closeDialogButton").addEventListener("click", closeAccountDialog);
$("#cancelDialogButton").addEventListener("click", closeAccountDialog);
$("#tokenHelpButton").addEventListener("click", async () => {
  try {
    const url =
      $("#providerInput").value === "atlassian"
        ? "https://id.atlassian.com/manage-profile/security/api-tokens"
        : new URL(
            "/-/user_settings/personal_access_tokens",
            $("#serverInput").value,
          ).href;
    await api.openExternal(url);
  } catch (cause) {
    toast(cause.message);
  }
});
$("#accountDialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  closeAccountDialog();
});
$("#providerInput").addEventListener("change", (event) => {
  const atlassian = event.target.value === "atlassian";
  $("#serverField").hidden = atlassian;
  $("#serverInput").required = !atlassian;
  $("#emailField").hidden = !atlassian;
  $("#emailInput").required = atlassian;
  $("#tokenHint").textContent = atlassian
    ? "Atlassian 계정의 API 토큰을 입력해 주세요."
    : "GitLab API 접근 권한이 있는 개인 액세스 토큰을 입력해 주세요.";
});
$("#accountForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (savingAccount) return;
  const input = Object.fromEntries(new FormData(event.target));
  savingAccount = true;
  $("#connectButton").disabled = true;
  $("#connectButton").textContent = "계정 확인 중…";
  $("#accountError").hidden = true;
  try {
    const next = await api.addAccount(input);
    state.demo = null;
    selectInboxMode(true, true);
    state.view = "inbox";
    state.products = [];
    state.query = "";
    $("#searchInput").value = "";
    applyState(next);
    savingAccount = false;
    closeAccountDialog();
    toast(
      next.accounts.some((account) => account.error)
        ? "계정을 저장했어요. 연결 상태를 확인해 주세요."
        : "계정을 연결했어요.",
    );
  } catch (cause) {
    $("#accountError").textContent = cause.message;
    $("#accountError").hidden = false;
  } finally {
    input.token = "";
    $("#tokenInput").value = "";
    savingAccount = false;
    $("#connectButton").disabled = false;
    $("#connectButton").textContent = "연결하기";
  }
});
document.addEventListener("keydown", (event) => {
  if ($("#accountDialog").open) return;
  if (event.key === "Escape") {
    api?.hide();
    return;
  }
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName))
    return;
  if (state.view !== "inbox") return;
  const items = groupNotifications(snapshot().accounts, selection()).flatMap(visibleRows);
  const index = items.findIndex(
    (item) => state.focusedKey === `${item.accountId}:${item.id}`,
  );
  const key = event.key.toLowerCase();
  let next;
  if (key === "j") next = Math.min(index + 1, items.length - 1);
  else if (key === "k") next = Math.max(0, index - 1);
  else if (key === "e" && index >= 0) {
    const item = items[index];
    if (item) void setRead(item.accountId, isNotificationBundle(item)
      ? item.items.map(member => member.id) : [item.id], true);
    return;
  } else if (key === "enter" && index >= 0 && isNotificationBundle(items[index])) {
    const key = bundleKey(items[index]);
    state.expandedBundles.has(key) ? state.expandedBundles.delete(key) : state.expandedBundles.add(key);
    render();
    return;
  } else return;
  const item = items[next];
  state.focusedKey = item ? `${item.accountId}:${item.id}` : null;
  render();
  if (item) {
    const row = [...document.querySelectorAll(".notification")].find(
      (entry) =>
        entry.dataset.itemId === item.id &&
        entry.dataset.accountId === item.accountId,
    );
    row?.classList.add("keyboard-focus");
    row?.scrollIntoView({ block: "nearest" });
  }
});
window.addEventListener("online", () => api?.setOnline(true));
window.addEventListener("offline", () => api?.setOnline(false));
render();
if (api) {
  api.onShow(() => { selectInboxMode(true, true); render(); });
  api.onChange(applyState);
  api.onWorkChange(next => {
    if (!state.workRequested) return;
    state.work = next;
    if (state.view === "work") render();
  });
  api
    .getState()
    .then(applyState)
    .catch((cause) => { state.hydrated = true; toast(cause.message); render(); });
  api.setOnline(navigator.onLine);
  requestAnimationFrame(() => requestAnimationFrame(() => api.ready()));
}
