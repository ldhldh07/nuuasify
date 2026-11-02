import { escapeHtml as html } from "../format.js";

export function renderAccountError(account) {
  if (!account.error) return "";
  return `<div class="error-message account-error" aria-busy="${Boolean(account.syncing)}"><p role="alert">${account.label ? `${html(account.label)}, ` : ""}${html(account.error)}</p><button type="button" data-retry-account="${html(account.id)}" aria-label="${html(account.label || account.name)} 다시 연결" ${account.syncing ? "disabled" : ""}>${account.syncing ? "연결 중…" : "다시 연결"}</button></div>`;
}
