import { renderAccountError } from "../../shared/ui/account-error.js";
import { escapeHtml as html } from "../../shared/format.js";

export function renderAccounts(accounts) {
  return `<section class="page-section"><h2 class="section-heading">연결한 계정</h2><p class="section-note">계정마다 토큰 보관 방식을 선택할 수 있습니다.</p>
    ${accounts.length ? accounts.map(account => `<article class="account-card"><div class="account-card-header"><span class="avatar">${html(account.initial)}</span><strong>${html(account.name)}</strong><button class="text-button" data-remove="${html(account.id)}">연결 해제</button></div><p>${html(account.serviceName)}, ${html(account.host)}</p><p class="field-hint">${html(account.storageLabel)}</p>${account.error ? renderAccountError(account) : `<p>${html(account.syncLabel)}</p>`}</article>`).join("") : '<p class="section-note">아직 연결한 계정이 없어요.</p>'}
    <button class="primary" data-action="connect" style="margin-top:14px">+ 계정 추가</button></section>`;
}
