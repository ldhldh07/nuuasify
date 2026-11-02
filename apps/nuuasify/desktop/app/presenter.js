import { currentSnapshot } from "./store.js";
import { PRODUCTS, orderProducts } from "../shared/products.js";
import { syncLabel, isInitialInboxLoading } from "../features/inbox/model.js";
import { timeAgo } from "../shared/format.js";
import { selectInboxView } from "../features/inbox/presenter.js";
import { selectWorkView } from "../features/work/presenter.js";

const PAGE_LABELS = { inbox: "알림", work: "업무", settings: "설정", accounts: "계정", filters: "필터" };

function pageModel(state, snapshot, now) {
  switch (state.view) {
    case "inbox": return selectInboxView(state, now);
    case "work": return selectWorkView(state.demo?.work || (state.hydrated && !state.live.accounts.length ? { ...state.work, loaded: true } : state.work), snapshot.notifications, {
      mode: state.workMode, query: state.query, busy: state.workBusy, error: state.workError,
      expanded: state.expandedWork, timelines: state.demo ? new Map() : state.timelines, expandedReferences: state.expandedReferences, expandedChildren: state.expandedChildren,
    });
    case "settings": return { settings: state.live.settings, openAtLogin: state.live.openAtLogin, cliInstallation: state.cliInstallation, commentRuleEditor: state.commentRuleEditor };
    case "accounts": return state.live.accounts.map(account => ({
      id: account.id, name: account.name, initial: account.name?.slice(0, 1).toUpperCase() || "N",
      serviceName: account.provider === "atlassian" ? "Atlassian, Jira / Confluence" : "GitLab",
      host: new URL(account.baseUrl).host, error: account.error, syncing: account.syncing,
      label: `${account.provider === "gitlab" ? "GitLab" : "Atlassian"}, ${account.name}`,
      storageLabel: account.storage === "session" ? "종료 시 연결 해제" : "이 Mac에 안전하게 저장됨",
      syncLabel: account.lastSyncAt ? `${timeAgo(account.lastSyncAt, now)} 동기화` : "첫 동기화 대기 중",
    }));
    case "filters": {
      const available = orderProducts(snapshot.notifications.map(item => item.product));
      return (available.length ? available : ["jira", "gitlab", "confluence"]).map(key => ({ key, name: PRODUCTS[key]?.name || key, isSelected: state.products.includes(key) }));
    }
    default: throw new Error(`알 수 없는 화면: ${state.view}`);
  }
}

/** AppViewModel contains display values and client choices, never credentials or service entities. */
export function selectAppView(state, now = 0) {
  const snapshot = currentSnapshot(state);
  const isInbox = state.view === "inbox";
  const isLoading = isInitialInboxLoading(snapshot, { hydrated: state.hydrated, demo: Boolean(state.demo) });
  const unreadCount = snapshot.notifications.filter(item => !item.read).length;
  return {
    view: state.view, title: PAGE_LABELS[state.view], isDemo: Boolean(state.demo),
    unread: { count: unreadCount, isLoading, isHidden: (!snapshot.accounts.length && !isLoading) || !isInbox,
      label: isLoading ? "알림 개수 불러오는 중" : `읽지 않은 알림 ${unreadCount}개` },
    inboxMode: { isVisible: isInbox && Boolean(snapshot.accounts.length), selected: isInbox ? state.unreadOnly ? "unread" : "all" : null },
    isRefreshing: state.live.accounts.some(account => account.syncing) || (state.view === "work" && state.workBusy),
    syncLabel: syncLabel(snapshot, Boolean(state.demo), now),
    connectionStatus: !state.demo && snapshot.accounts.length && snapshot.accounts.every(account => account.lastSyncAt && !account.error) && snapshot.online ? "connected"
      : snapshot.accounts.some(account => account.error) || !snapshot.online ? "error" : "",
    search: { canSearch: ["inbox", "work"].includes(state.view), isOpen: state.searchOpen, query: state.query,
      placeholder: state.view === "work" ? "티켓, 담당자, MR 검색" : "알림, 문서, 프로젝트 검색" },
    canMarkAllRead: isInbox && Boolean(snapshot.accounts.length),
    markAllRead: { busy: state.markAllBusy, disabled: isLoading || state.markAllBusy || unreadCount === 0, count: unreadCount },
    page: { kind: state.view, model: pageModel(state, snapshot, now) },
  };
}
