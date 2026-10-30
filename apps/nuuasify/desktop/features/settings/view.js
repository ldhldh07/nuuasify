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
    <p class="settings-footnote">알림은 30초마다, 계정 정보는 1시간마다 갱신합니다.<br>창을 열면 알림과 업무를 다시 확인합니다.<br>서버 요청 제한이나 오류가 있으면 잠시 기다린 뒤 재시도합니다.</p>
    ${renderCommentRules(options.notificationRules ?? [], commentRuleEditor)}
    <h2 class="section-heading">터미널 명령</h2>
    <p class="section-note">CLI로 업무를 조회하거나 스크립트에서 사용할 수 있습니다. 에이전트와 별도 Node 설치는 필요하지 않습니다.</p>
    <button class="secondary" data-action="install-cli" ${cliInstallation.busy ? "disabled" : ""}>${cliInstallation.busy ? "설치 중…" : cliInstallation.path ? "CLI 설치됨" : "CLI 설치"}</button>
    <p class="field-hint" id="cliInstallResult" role="status">${html(cliInstallation.error || (cliInstallation.path ? `설치됨: ${cliInstallation.path}, 새 터미널에서 nuuasify doctor로 확인하세요.` : ""))}</p></section>`;
}

const SAMPLE_COMMENT = "작성자 mentioned this issue in a merge request of Team / App on branch fix/example:\nDraft: fix(app): 예시 오류를 수정한다";

function renderRule(rule, index, total, editor) {
  const prefix = `comment-rule-${index}`;
  const busy = editor.busy ? 'aria-disabled="true"' : '';
  const readonly = editor.busy ? 'readonly' : '';
  const disabled = editor.busy ? 'disabled' : '';
  const preserve = field => `id="${prefix}-${field}" data-rule-field="${field}" data-preserve-draft data-draft-key="${editor.revision}:${index}:${field}"`;
  const filter = rule.actorFilter ?? { mode: "all", names: [] };
  const filterLabel = filter.mode === "all" ? "이름 필터 없음" : `${filter.names.length}개 이름 ${filter.mode === "blocklist" ? "숨김" : "만 표시"}`;
  return `<details class="comment-rule-card" id="${prefix}-card" data-preserve-draft data-draft-key="${editor.revision}:${index}:card" ${(editor.focusRuleId === rule.id || editor.openSections?.includes(`${prefix}-card`)) ? "open" : ""}>
    <summary id="${prefix}-summary"><span>${index + 1}. ${html(rule.name)}</span><small>${rule.enabled === false ? "사용 안 함" : "사용 중"} / ${html(filterLabel)}</small></summary>
    <fieldset data-comment-rule><legend class="sr-only">${html(rule.name)} 수정</legend>
      <label class="rule-enable"><input type="checkbox" ${preserve("enabled")} ${rule.enabled === false ? "" : "checked"} ${disabled}> 이 규칙 사용</label>
      <label class="field-label" for="${prefix}-name">규칙 이름</label><input type="text" ${preserve("name")} value="${html(rule.name)}" maxlength="80" ${readonly}>
      <label class="field-label" for="${prefix}-mode">어떤 이름의 알림을 볼까요?</label>
      <select ${preserve("mode")} aria-describedby="${prefix}-names-help" ${disabled}>
        ${[["all", "모두 표시"], ["blocklist", "이 이름은 숨기기"], ["allowlist", "이 이름만 표시"]].map(([value, label]) => `<option value="${value}" ${filter.mode === value ? "selected" : ""}>${label}</option>`).join("")}
      </select>
      <label class="field-label" for="${prefix}-names">커밋/MR을 만든 사람의 이름</label>
      <textarea ${preserve("names")} aria-describedby="${prefix}-names-help" rows="2" maxlength="4050" placeholder="이름을 한 줄에 하나씩 입력하세요" ${readonly}>${html(filter.names.join("\n"))}</textarea>
      <p class="field-hint" id="${prefix}-names-help">댓글 본문에 적힌 이름을 정확히 입력하세요. 댓글을 올린 연동 계정의 이름과 다를 수 있어요. 최대 50개, 이름마다 80자이며 앞뒤 공백은 제외합니다. ‘이 이름만 표시’에서 목록을 비우면 이 규칙에 맞는 알림을 모두 숨겨요.</p>
      <details class="rule-help" id="${prefix}-display" data-preserve-draft data-draft-key="${editor.revision}:${index}:display" ${editor.openSections?.includes(`${prefix}-display`) ? "open" : ""}><summary>알림에 표시할 문구 수정</summary>
        <label class="field-label" for="${prefix}-titleTemplate">알림 제목</label><textarea ${preserve("titleTemplate")} rows="2" maxlength="1000" ${readonly}>${html(rule.titleTemplate)}</textarea>
        <label class="field-label" for="${prefix}-descriptionTemplate">알림 설명</label><textarea ${preserve("descriptionTemplate")} rows="3" maxlength="2000" ${readonly}>${html(rule.descriptionTemplate ?? "")}</textarea>
        <p class="field-hint">&#36;{actor}는 본문의 사람 이름, &#36;{title}은 MR/커밋 제목, &#36;{project}는 프로젝트, &#36;{branch}는 브랜치입니다. 브랜치가 없으면 해당 값은 비어 있어요.</p>
      </details>
      <details class="rule-help" id="${prefix}-advanced" data-preserve-draft data-draft-key="${editor.revision}:${index}:advanced" ${editor.openSections?.includes(`${prefix}-advanced`) ? "open" : ""}><summary>고급: 댓글 인식 패턴 수정</summary>
        <p class="field-hint">기본 GitLab 규칙은 그대로 써도 됩니다. 다른 댓글 형식을 추가할 때 정규식으로 이름과 제목을 추출하세요. 예: (?&lt;actor&gt;...)를 &#36;{actor}로 표시합니다. 이름 필터에는 actor 그룹이 필요해요.</p>
        <label class="field-label" for="${prefix}-pattern">댓글을 찾는 정규식</label><textarea spellcheck="false" class="rule-pattern" ${preserve("pattern")} rows="4" maxlength="1000" ${readonly}>${html(rule.pattern)}</textarea>
        <label class="field-label" for="${prefix}-flags">정규식 옵션</label><input type="text" ${preserve("flags")} value="${html(rule.flags ?? "")}" maxlength="3" aria-describedby="${prefix}-flags-help" ${readonly}>
        <p class="field-hint" id="${prefix}-flags-help">i: 대소문자 무시 / m: 줄마다 시작과 끝 비교 / s: 여러 줄을 하나의 본문으로 비교. 필요한 글자만 입력하세요.</p>
        <label class="field-label" for="${prefix}-id">규칙 식별자</label><input type="text" ${preserve("id")} value="${html(rule.id)}" maxlength="80" ${readonly}>
        <p class="field-hint">다른 규칙과 겹치지 않는 식별자를 사용하세요. &#36;{issue}는 실제 알림의 티켓 제목이며, 예시 미리보기에서는 비어 있을 수 있습니다. JavaScript 코드는 실행하지 않습니다.</p>
      </details>
      <div class="comment-rule-actions rule-order"><button type="button" class="secondary" data-action="move-comment-rule" data-rule-index="${index}" data-rule-direction="-1" aria-label="${html(rule.name)} 규칙 위로" ${index === 0 ? "disabled" : busy}>위로</button><button type="button" class="secondary" data-action="move-comment-rule" data-rule-index="${index}" data-rule-direction="1" aria-label="${html(rule.name)} 규칙 아래로" ${index === total - 1 ? "disabled" : busy}>아래로</button><button type="button" class="text-button" data-action="remove-comment-rule" data-rule-index="${index}" aria-label="${html(rule.name)} 규칙 삭제" ${busy}>규칙 삭제</button></div>
    </fieldset></details>`;
}

function renderCommentRules(rules, editor) {
  if (!editor) return "";
  let draft = rules;
  try { if (editor.rulesText !== null) draft = JSON.parse(editor.rulesText); } catch { /* Keep saved rules visible after an invalid legacy draft. */ }
  const busy = editor.busy ? 'aria-disabled="true"' : '';
  const readonly = editor.busy ? 'readonly' : '';
  return `<section class="comment-rules"><h2 class="section-heading">자동 댓글 표시</h2>
    <p class="section-note">GitLab이 Jira에 남긴 긴 자동 댓글을 읽기 쉽게 줄이고, 특정 사람이 만든 MR/커밋 알림을 숨길 수 있어요.</p>
    <div class="rule-example"><span>원래 댓글</span><p>작성자 mentioned this issue in a commit of Team / App: …</p><span>알림에 표시</span><p>작성자님이 커밋에서 이 티켓을 언급했습니다</p></div>
    <p class="field-hint">저장된 규칙 ${rules.length}개 중 ${rules.filter(rule => rule.enabled !== false).length}개 사용 중. 일반 댓글은 원래대로 표시합니다.</p>
    <button type="button" class="secondary" data-action="toggle-comment-rules" aria-expanded="${editor.isOpen}" aria-controls="commentRulePanel" ${busy}>${editor.isOpen ? "편집기 접기" : "규칙 편집"}</button>
    <div id="commentRulePanel" ${editor.isOpen ? "" : "hidden"} aria-busy="${editor.busy}">
      <ol class="rule-steps"><li>규칙을 열고 숨기거나 표시할 이름을 입력하세요.</li><li>예시 댓글로 실제 표시 결과를 확인하세요.</li><li><strong>규칙 저장</strong>을 눌러야 알림에 적용됩니다.</li></ol>
      <p class="field-hint">위에서부터 처음 맞는 규칙 하나만 적용합니다. 순서를 바꾸려면 규칙 안의 ‘위로/아래로’를 누르세요.</p>
      ${draft.map((rule, index) => renderRule(rule, index, draft.length, editor)).join("")}
      ${draft.length ? "" : `<p class="section-note">규칙이 없어서 모든 댓글을 원문으로 표시해요. 기본 규칙을 불러오거나 새 규칙을 추가하세요.</p>`}
      <div class="comment-rule-actions"><button type="button" class="secondary" id="addCommentRule" data-action="add-comment-rule" ${draft.length >= 20 ? "disabled" : busy}>규칙 추가</button><button type="button" class="primary" data-action="save-comment-rules" ${busy}>규칙 저장</button></div>
      <label class="field-label" for="commentRulesSample">결과를 확인할 예시 댓글</label>
      <p id="commentRulesSampleHelp" class="field-hint">Jira 댓글 본문을 붙여 넣으세요. 저장하지 않은 편집 내용으로 확인하며 실제 알림이나 읽음 상태는 바꾸지 않습니다.</p>
      <textarea id="commentRulesSample" data-preserve-draft data-draft-key="sample" aria-describedby="commentRulesSampleHelp" spellcheck="false" maxlength="4000" rows="4" ${readonly}>${html(editor.sampleText ?? SAMPLE_COMMENT)}</textarea>
      <button type="button" class="secondary" data-action="preview-comment-rules" ${busy}>미리보기</button>
      ${editor.error ? `<p class="field-hint comment-rule-error" role="alert">${html(editor.error)}</p>` : ""}
      <p class="field-hint" role="status">${html(editor.busy ? "처리 중…" : editor.message)}</p>
      ${editor.previewed ? `<div class="comment-rule-preview" role="status"><h3>마지막 미리보기 결과</h3>${editor.preview?.hidden ? `<p><strong>알림에서 숨깁니다</strong><br>본문의 이름: ${html(editor.preview.matchedActor || "(이름 없음)")}<br>${editor.preview.hiddenReason === "blocklist" ? "숨길 이름 목록에 있어요." : "표시할 이름 목록에 없어요."}</p>` : editor.preview ? `<p><strong>알림에 표시합니다</strong></p>` : ""}${editor.preview ? `<strong>${html(editor.preview.title)}</strong><p>${html(editor.preview.description)}</p>` : `<p>맞는 규칙이 없어서 원래 알림을 표시해요. 예시가 댓글 본문 전체인지 확인해 주세요.</p>`}</div>` : ""}
      <details class="rule-help" id="commentRuleHelp" data-preserve-draft data-draft-key="help" ${editor.openSections?.includes("commentRuleHelp") ? "open" : ""}><summary>이름을 넣었는데 알림이 남아 있나요?</summary><p>예를 들어 ‘연동 사용자’가 올린 댓글의 본문이 ‘작성자 mentioned this issue …’라면 이름 목록에는 ‘작성자’를 넣어야 해요. 이름은 전체가 같아야 하며 대소문자도 구분합니다.</p><p>‘내 활동 숨기기’는 서비스의 계정 ID로 판단하고, 이 이름 목록은 댓글 본문의 주체로 판단합니다. ‘내 활동 숨기기’가 먼저 적용되므로 ‘이 이름만 표시’가 그 설정을 해제하지는 않아요.</p><p>아직 본문을 읽지 못한 예전 알림은 동기화하면서 순차 적용됩니다. 규칙에 맞지 않는 일반 댓글은 이름 목록에 있어도 그대로 표시합니다.</p></details>
      <details class="rule-help" id="commentRuleDefaults" data-preserve-draft data-draft-key="defaults" ${editor.openSections?.includes("commentRuleDefaults") ? "open" : ""}><summary>기본 규칙으로 돌아가기</summary><p>이름 목록과 추가한 규칙을 포함해 <strong>편집 초안 전체를 초기화</strong>합니다. 저장하기 전까지 실제 설정은 유지됩니다.</p><button type="button" class="secondary" data-action="default-comment-rules" ${busy}>기본 규칙 불러오기</button></details>
    </div></section>`;
}
