import { escapeHtml as html } from "../../shared/format.js";

function settingRow(key, title, note, checked) {
  return `<label class="setting-row"><span><span class="setting-label">${title}</span><span class="setting-note">${note}</span></span><input class="toggle" data-setting="${key}" type="checkbox" ${checked ? "checked" : ""} aria-label="${title}" /></label>`;
}
export function renderSettings({ settings: options, openAtLogin, cliInstallation, commentRuleEditor }) {
  return `<section class="page-section"><h2 class="section-heading">창과 알림</h2>
    ${settingRow("keepWindowOnBlur", "다른 창을 눌러도 유지", "끄면 다른 곳을 클릭할 때 인박스를 숨깁니다.", options.keepWindowOnBlur)}
    ${settingRow("markAsReadOnOpen", "열 때 읽음으로 표시", "알림 링크를 열면 원래 서비스에도 반영합니다.", options.markAsReadOnOpen)}
    ${settingRow("showUnreadCount", "메뉴바에 읽지 않은 개수 표시", "끄면 숫자 대신 빨간 점으로 새 알림을 표시합니다.", options.showUnreadCount)}
    ${settingRow("hideOwnActivity", "내 활동 숨기기", "내가 작성하거나 수정한 알림을 목록과 새 알림에서 숨깁니다. 끄면 다시 볼 수 있어요.", options.hideOwnActivity !== false)}
    ${settingRow("desktopNotifications", "새 알림을 macOS에 표시", "첫 조회 이후 새로 들어온 알림을 알려줍니다.", options.desktopNotifications)}
    <div class="notification-settings-actions"><button class="text-button" data-action="test-notification">테스트 알림 보내기</button><button class="text-button" data-action="notification-settings">macOS 알림 설정</button></div>
    ${settingRow("openAtLogin", "로그인 시 자동 실행", "로그인하면 메뉴바에서 조용히 시작합니다.", openAtLogin)}
    <p class="settings-footnote">알림은 30초마다, 계정 정보는 1시간마다 갱신합니다.<br>창을 열면 다시 확인하며, 최근 10초 이내 조회는 생략합니다.<br>서버 요청 제한이나 오류가 있으면 잠시 기다린 뒤 재시도합니다.</p>
    ${renderCommentRules(options.notificationRules ?? [], commentRuleEditor)}
    <h2 class="section-heading">터미널 명령</h2>
    <p class="section-note">CLI로 업무를 조회하거나 스크립트에서 사용할 수 있습니다. 에이전트와 별도 Node 설치는 필요하지 않습니다.</p>
    <button class="secondary" data-action="install-cli" ${cliInstallation.busy ? "disabled" : ""}>${cliInstallation.busy ? "설치 중…" : cliInstallation.path ? "CLI 설치됨" : "CLI 설치"}</button>
    <p class="field-hint" id="cliInstallResult" role="status">${html(cliInstallation.error || (cliInstallation.path ? `설치됨: ${cliInstallation.path}, 새 터미널에서 nuuasify doctor로 확인하세요.` : ""))}</p></section>`;
}

const SAMPLE_COMMENT = "작성자 mentioned this issue in a merge request of Team / App on branch fix/example:\nDraft: fix(app): 예시 오류를 수정한다";

function renderCommentRules(rules, editor) {
  if (!editor) return "";
  const busy = editor.busy ? 'aria-disabled="true"' : '';
  const readonly = editor.busy ? 'readonly' : '';
  return `<section class="comment-rules"><h2 class="section-heading">자동 댓글 표시</h2>
    <p class="section-note">패턴에 맞는 댓글을 원하는 문구로 표시합니다. 사용 중인 규칙 ${rules.filter(rule => rule.enabled !== false).length}개. 일치하는 첫 규칙을 적용하며, 나머지는 원문으로 표시합니다.</p>
    <button class="secondary" data-action="toggle-comment-rules" aria-expanded="${editor.isOpen}" aria-controls="commentRulePanel" ${busy}>${editor.isOpen ? "편집기 접기" : "규칙 편집"}</button>
    <div id="commentRulePanel" ${editor.isOpen ? "" : "hidden"} aria-busy="${editor.busy}">
      <label class="field-label" for="commentRulesDraft">댓글 규칙 (JSON)</label>
      <p id="commentRulesHelp" class="field-hint">규칙마다 name, enabled, pattern, flags, titleTemplate, descriptionTemplate을 지정하세요. flags는 i, m, s를 지원합니다. 정규식의 이름 있는 그룹 (?&lt;name&gt;...)을 &#36;{name}으로 표시할 수 있어요. actor는 작성자, issue는 티켓 제목입니다. JSON에서는 역슬래시를 두 번 입력하세요. []를 저장하면 규칙이 꺼집니다. 이름 필터는 규칙에 actorFilter: {"mode": "blocklist", "names": ["작성자"]}를 추가하세요. mode는 all(필터 없음), blocklist(명단 숨김), allowlist(명단만 표시)이며 actor 캡처를 사용합니다. 앞뒤 공백을 제외한 이름이 정확히 같을 때 적용합니다. 빈 allowlist는 모두 숨기며 기존 내 활동 숨기기가 우선합니다. 미리보기에는 실제 알림의 작성자와 티켓 제목 대신 예시에서 캡처한 값을 사용하세요.</p>
      <textarea id="commentRulesDraft" data-preserve-draft data-draft-key="${editor.revision}" aria-describedby="commentRulesHelp" spellcheck="false" maxlength="80000" rows="12" ${readonly}>${html(editor.rulesText ?? JSON.stringify(rules, null, 2))}</textarea>
      <div class="comment-rule-actions"><button class="primary" data-action="save-comment-rules" ${busy}>규칙 저장</button><button class="secondary" data-action="default-comment-rules" ${busy}>기본 규칙 불러오기</button></div>
      <label class="field-label" for="commentRulesSample">예시 댓글</label>
      <textarea id="commentRulesSample" data-preserve-draft data-draft-key="sample" spellcheck="false" maxlength="4000" rows="4" ${readonly}>${html(editor.sampleText ?? SAMPLE_COMMENT)}</textarea>
      <button class="secondary" data-action="preview-comment-rules" ${busy}>미리보기</button>
      ${editor.error ? `<p class="field-hint comment-rule-error" role="alert">${html(editor.error)}</p>` : ""}
      <p class="field-hint" role="status">${html(editor.busy ? "처리 중…" : editor.message)}</p>
      ${editor.previewed ? `<div class="comment-rule-preview"><h3>마지막 미리보기 결과</h3>${editor.preview?.hidden ? `<p role="status">숨김: ${html(editor.preview.matchedActor || "(주체 없음)")} / ${editor.preview.hiddenReason === "blocklist" ? "숨김 명단에 포함된 주체입니다." : "표시 명단에 없는 주체입니다."}</p>` : ""}${editor.preview ? `<strong>${html(editor.preview.title)}</strong><p>${html(editor.preview.description)}</p>` : `<p>일치하는 규칙이 없어요. 알림에는 원문을 표시합니다.</p>`}</div>` : ""}
    </div></section>`;
}
