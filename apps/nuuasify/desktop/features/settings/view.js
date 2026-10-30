import { escapeHtml as html } from "../../shared/format.js";

function settingRow(key, title, note, checked) {
  return `<label class="setting-row"><span><span class="setting-label">${title}</span><span class="setting-note">${note}</span></span><input class="toggle" data-setting="${key}" type="checkbox" ${checked ? "checked" : ""} aria-label="${title}" /></label>`;
}
export function renderSettings({ settings: options, openAtLogin, cliInstallation }) {
  return `<section class="page-section"><h2 class="section-heading">창과 알림</h2>
    ${settingRow("keepWindowOnBlur", "다른 창을 눌러도 유지", "끄면 다른 곳을 클릭할 때 인박스를 숨깁니다.", options.keepWindowOnBlur)}
    ${settingRow("markAsReadOnOpen", "열 때 읽음으로 표시", "알림 링크를 열면 원래 서비스에도 반영합니다.", options.markAsReadOnOpen)}
    ${settingRow("showUnreadCount", "메뉴바에 읽지 않은 개수 표시", "끄면 숫자 대신 빨간 점으로 새 알림을 표시합니다.", options.showUnreadCount)}
    ${settingRow("hideOwnActivity", "내 활동 숨기기", "내가 작성하거나 수정한 알림을 목록과 새 알림에서 숨깁니다. 끄면 다시 볼 수 있어요.", options.hideOwnActivity !== false)}
    ${settingRow("desktopNotifications", "새 알림을 macOS에 표시", "첫 조회 이후 새로 들어온 알림을 알려줍니다.", options.desktopNotifications)}
    <div class="notification-settings-actions"><button class="text-button" data-action="test-notification">테스트 알림 보내기</button><button class="text-button" data-action="notification-settings">macOS 알림 설정</button></div>
    ${settingRow("openAtLogin", "로그인 시 자동 실행", "로그인하면 메뉴바에서 조용히 시작합니다.", openAtLogin)}
    <p class="settings-footnote">알림은 30초마다, 계정 정보는 1시간마다 갱신합니다.<br>창을 열면 다시 확인하며, 최근 10초 이내 조회는 생략합니다.<br>서버 요청 제한이나 오류가 있으면 잠시 기다린 뒤 재시도합니다.</p>
    <h2 class="section-heading">터미널 명령</h2>
    <p class="section-note">CLI로 업무를 조회하거나 스크립트에서 사용할 수 있습니다. 에이전트와 별도 Node 설치는 필요하지 않습니다.</p>
    <button class="secondary" data-action="install-cli" ${cliInstallation.busy ? "disabled" : ""}>${cliInstallation.busy ? "설치 중…" : cliInstallation.path ? "CLI 설치됨" : "CLI 설치"}</button>
    <p class="field-hint" id="cliInstallResult" role="status">${html(cliInstallation.error || (cliInstallation.path ? `설치됨: ${cliInstallation.path}, 새 터미널에서 nuuasify doctor로 확인하세요.` : ""))}</p></section>`;
}
