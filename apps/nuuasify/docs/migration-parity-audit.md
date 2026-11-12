# 마이그레이션 기능 보존 감사

2026-11-03. Electron → Tauri/Rust → SwiftUI/AppKit의 **화면, 입력, 상태 수명, 요청 시점**을 함께 대조했다. 기준은 PR35 main `de9b094`까지의 first-parent 83개 커밋과 PR 이력이다. 표의 보존 판정은 소스와 회귀 사례 범위이며 모든 외부 서버 응답이나 macOS 설정까지 검증했다는 의미가 아니다.

복구는 [PR36](https://github.com/ldhldh07/nuuasify/pull/36), main `14c838fcc5808b9d7d7aefdd058382c137e06c41`에 반영했습니다. 이후 [PR37](https://github.com/ldhldh07/nuuasify/pull/37)의 숫자 배지 제거·작은 빨간 점은 사용자가 요청한 변경입니다. 아래 감사 당시의24×18pt 숫자 배지 계약을 다시 적용하지 않습니다. 현재 아이콘은20×18pt이며 미읽음 개수는 정상 tooltip/AX에 남습니다. 최신 회사 설치·동기화 근거와 남은 수동 검사는 [현재 상태](swift-native-migration.md#현재-상태)에 구분합니다.

## 누락 원인

Swift 최초 이관(PR30, `163cd0b`, 최초 View 변경 `2d02e4d`)에서 웹 renderer의 HTML/CSS와 별도로 있던 이벤트 위임, controller 상태, exit animation, host의 지연 재검사를 일부 옮기지 않았다. PR31(`299d37f`)은 보이는 화면과 접힌 기본 상태를 주로 비교했고, PR34(`be1507f`)는 당시 동작을 유지하며 책임을 분리했다. 이 때문에 직접 Store 메서드를 호출하는 테스트는 통과했지만 실제 버튼의 전역 disabled, 페이지 재진입, 아래까지 스크롤한 뒤 읽음 같은 경로의 누락을 잡지 못했다. Rust 서비스 전환(PR23)에서는 GraphQL 거절 진단 callback도 빠졌다.

원본 기능이 삭제돼야 한다는 결정이나 팀장님 동작을 대체하라는 요청은 없었다. 따라서 아래는 기존 계약을 복구한다. Node/Chromium 런타임이나 Electron 압축 도구를 Swift 앱에 다시 넣는 것은 복구 대상이 아니다.

## 복구한 계약

| 사용자 경로 | 원본 근거 | 복구 경계와 회귀 증거 |
| --- | --- | --- |
| 읽음 표시 후 오른쪽으로 사라짐 | 팀장님 PR1 `3a840bb`, `desktop/features/inbox/exit-animation.js` | 읽음 전이로 사라지는 보이는 행만 16px/160ms ease-in fade, 이어 200ms cubic(.2,.8,.2,1) 정렬. 순수 정책과 View 수명 소유자를 분리. 검색/필터/접힘은 제외, ghost는 입력/AX 제외, reduced motion 즉시, rollback/연속 요청/취소/묶음 해체/128개 frame 상한 검증. |
| 다른 읽음 요청이 진행 중이어도 다음 행/묶음/전체 읽음 | PR1/PR5 | 전역 버튼 차단 제거, 전체 읽음 자체 중복만 차단. 서비스 queue/latest intent 유지. 실제 SwiftUI AX 버튼과 j/e 이벤트로 느린 첫 요청 중 후속 입력이 즉시 projection되고 직렬 전송됨을 검증. |
| 알림과 업무의 미읽은 멘션이 함께 바뀜 | PR1, 공유 renderer 상태 | NativeSession이 optimistic read intent를 한 번 소유. Inbox는 파생, Work는 같은 intent를 Rust workboard에 전달. 실패 rollback, 이전 poll/board 응답, ordered ack, 계정 변경 회귀. 서비스 원본 cache는 변경하지 않음. |
| GraphQL HTTP200 거절 진단 | 팀장님 PR5 `6bc8bab` | operation/path/statusCode/errorType/classification/code의 allowlist만 0600 로그, 64KiB×2 회전. 메시지/본문/URL/토큰/임의 extension 제외. 기록 실패는 사용자 요청 결과를 바꾸지 않음. |
| 창을 연 직후 focus가 다른 곳으로 이동 | 마지막 Electron `d6a4d30` host | 250ms grace 중 blur를 버리지 않고 종료 시 실제 focus/keep/dialog/closing 재검사. 재focus/hide/show/종료 취소. 타이머 회귀. |
| 메뉴바 위치가 늦게 확정됨 | Electron window-position/settle | 유효 finite/nonzero anchor와 실제 screen 확인, cursor fallback, gap7/margin8/clamp. 즉시 배치 후 미확정일 때만 최대10×100ms 재확인. 합성 geometry/timer 검증. |
| 창 열기마다 알림 확인 | Electron notifications.refresh() | refresh-on-open의 minAge0 복구. 같은 clock 연속 열기도 재확인하되 429/Retry-After/실패 backoff/inflight 유지. |
| 업무 hover/focus/일반 진입의 빠른 준비 | `desktop/app/events.js`, work/controller.js | 선조회와 일반 진입은 일반 load, 수동 새로고침만 refresh. 성공한 업무/활동 2분, 실패 활동 10초 동안 bridge 재호출 생략. Rust cache/backoff는 유지. 계정 변경 시 UI cache 수명 초기화. |
| 업무 활동/참고 MR/하위 작업 펼침 | 원본 expandedWork/References/Children | WorkStore가 intent를 소유해 페이지/필터/모드 재진입에도 유지. 계정 변경은 정리. 최근 상세 25개 LRU를 필터 변경만으로 버리지 않음. |
| Jira 상세 이전의 활동, 단독 MR 활동 | 원본 buildTicketTimeline/renderActivity | Rust의 동일 timeline 정책을 fallback으로 사용. 초기 loading, cached refresh, 실패 시 이전 활동 유지와 부분/권한/잘린/날짜 없는 이력 안내 복구. |
| 업무 조회 오류/오프라인/권한 안내 | 원본 work/view.js | 업무 오류는 별도 소유, 다른 계정 작업 오류와 분리. cache 없는 실패 개수는 —, provider별 오류/재시도/댓글 권한/오프라인 안내. |
| 여러 활동을 펼친 뒤 수동 새로고침 | 원본 work/controller.js expandedWork.forEach | 업무 busy는 업무 응답/board까지, 펼친 상세는 개별 busy와 FIFO 최대4 병렬. 느린 첫 상세 때문에 다음 카드가 기다리지 않음. 대기 중 계정 변경 시 옛 요청/결과 폐기 회귀. |
| 맨 위로 / 펼친 상세가 화면 아래로 넘칠 때 이동 | 원본 smooth scroll/disclosure-scroll, Swift 기존 driver | 실제 패키지에서도 NSClipView animator가 endpoint를 반영하지 않아1332→1332 회귀 확인. coordinator 소유180ms direct scroll/reflect로 대체, 중간 프레임/최종0/최신 요청/live scroll/페이지 teardown 취소 검증. pixel offset은 비발행, threshold/overflow만 발행. |
| 새로고침 진행 중 시각 피드백 | desktop.css `.spin` | sidebar와 활동 버튼에 원본 1초 회전, reduced motion 정지. 선언적 View 수명으로 애니메이션 정리. |
| 전체/미읽음과 업무 탭의 선택 배경 슬라이딩 | `desktop/shared/ui/segmented-control.js` | 2026-11-12 추가 복구. `299d37f`의 Swift 화면 복원에서 즉시 배경 교체만 이관돼 누락됐다. 공용 컨트롤 배경만 원본과 같은 180ms cubic(.2,.8,.2,1)로 이동하며 목록과 개수는 애니메이션하지 않는다. 실제 SwiftUI 픽셀 관측 7개로 2개/3개 탭의 중간 위치, 역방향, 빠른 재선택, 컨트롤 간 독립성을 검증. 시스템 모션 감소 시 애니메이션을 생략하며 해당 시스템 설정 전환은 수동 미확인. [시작](images/segment-slide-inbox-before.png), [이동 중](images/segment-slide-inbox-mid.png), [완료](images/segment-slide-inbox-after.png)는 합성 데이터이며 촬영 이름은 정밀 시간 측정이 아니다. |
| 버튼에 focus한 뒤 j/k/e | 원본 events.js | text 입력은 차단하되 button/link는 Enter만 자체 동작에 양보. 실제 NSButton firstResponder에서 NSEvent j/e 검증. |
| 검색 변경 후 키보드 선택 | 원본 session-controller.setQuery | 검색 변경 시 기존 focusedNotificationID 정리. 같은 값은 no-op. |
| 계정 없는 화면의 새로고침 | 원본 session.refresh | provider 호출 대신 기존 계정 연결 dialog intent. demo에서는 실제 연결 열지 않음. |
| 설정 펼침과 규칙 추가/이동/삭제 focus | PR18 `235f63e`, 원본 rules controller | stable UUID별 card/display/advanced 및 help/defaults state를 store에 유지. 추가는 name, 이동은 같은 summary, 삭제는 다음/이전 summary 또는 추가 버튼. UI는 FocusState로 실행. 초안/IME identity를 editable ruleID에 묶지 않음. |
| 새 규칙의 안전한 초기값 | PR18 | disabled, `(?<actor>.+)`, flags `s`, `${actor}`, 빈 설명, 첫 빈 rule-N. 저장 UUID와 editor identity 분리. |
| 이전 알림 실패 및 GitLab 완료 항목 | 원본 inbox view | 이전 알림 재시도 문구와 비활성 GitLab 완료 항목의 AX 설명 복구. |
| 계정 없는 메뉴바 tooltip | 원본 Electron tray | `계정을 연결해 주세요` 복구. 빨간 숫자/점/9+ 원본 PNG와 24×18pt 렌더는 PR35에서 복구, 이번 패키지에서 다시 검사. |

## 서비스와 기존 기능 대조

서비스 38개 변경 커밋의 계약을 현재 Rust와 연결했다. 주요 원본과 현재 책임은 다음과 같다.

| 영역 | 이력 | 현재 책임/검증 |
| --- | --- | --- |
| 계정 identity/암호화/저장 | 초기 구현, PR23/30 | nuuasify dataDirectory, Nudge 암호화 identity, com.doohyun.nudge bundle 유지. native cipher fixture와 계정 세대/원자 저장 검사. 회사 Keychain을 집에서 열지 않음. |
| poll/네트워크/개별 다시 연결/429 | PR20 `d5f5835`, PR23–25 | native_service poll30초, provider retry 공유, 명시 Retry-After와 일반 backoff 구분, 개별 retry/inflight. |
| 읽음 queue/거절 재확인 | PR1/5 | optimistic intent와 rollback, 이미 읽음/삭제 재확인, 429 추가 조회 금지, older 페이지 보존. |
| 본인 활동/본문 actor filter | PR9/16/17 | ID 기반 본인 숨김, 본문 actor trim/NFC 정확 이름, block/allow와 첫 일치 규칙. 숨겨도 raw cache 삭제/읽음 처리 안 함. |
| Jira changelog | PR8/10/19 | actor+timestamp 1초 unique일 때 필드 before→after, 일반 updated 포함/댓글 수정 제외. bounded 조회/캐시/오류 보존. |
| 댓글 본문/template | PR14/18/21/27/30/32 | linked/branchless/Draft, max8/3초/256LRU/15분과 negative cache, backlog/fresh 배분. 최초 도착 전에 actor/rule 필터 확정, 늦은 detail과 읽음/규칙 변경/계정 해제 경합 검사. |
| 제한된 정규식/미리보기 | PR13/15/17/18/32 | Rust rules의 검증/동일 preview engine/RE2 adapter/owner compiled cache. JS oracle 범위 동등성, 임의 RE2 전문법의 완전 동치 주장은 하지 않음. |
| Jira 역할/부모자식/MR 연결 | 초기 업무 커밋, PR7 | work_provider의 공개 summary, 권한 partial/429, configured origin/상한/부모 검증, Rust workboard JS oracle. |
| 리뷰 요청/상태 그룹/배포와 후속 절차 | 업무 관련 커밋, PR7/11/12/33 | reviewer state/account state 구분, unknown 보존, merged와 배포 완료 구분, 역할/참고 MR provenance, 상태 그룹과 native disclosure. |
| 업무/context cache | 초기 업무/CLI, PR23–25 | Rust 업무2분/context25/동시4/수동10초/backoff/계정 세대, Swift는 사용자 진입 시 불필요한 bridge 호출을 생략하는 UI freshness와 표시 수명만 소유. |
| CLI/로컬 소켓 | 초기 CLI, PR23/30 | 동일 service/domain 사용, user0700/0600/동일 사용자/128KiB 요청/4MiB 응답, live socket/일반 파일/symlink 보호, 공개 필드와 외부 콘텐츠 분리. |
| Confluence/링크/알림 클릭 | 초기 구현, PR28 | 최근 변경/원문 분리, HTTPS/Command background와 창 유지, OS targets→inbox reveal 경로. 회사 OS 클릭/배너 권한은 별도 검증 대상. |
| demo/검색/필터/초안/설정/계정 | PR18/30/31/34 | 실제 서비스와 demo 분리, 입력 초안 수명, 화면별 presentation과 store 분리. 원본 웹 UI 실행과 native 실제 control 검증을 구분. |
| 종료/구독/세대 정리 | PR23–25/30/35 | stopped service 변경 금지, CoreBridge bounded request executor/독립 native reply/비동기 close, host lifecycle 취소. |

## 실행 증거를 읽는 방법

- 원본 실행: 보관한 Tauri 앱의 실제 WKWebView/bridge/Rust와 격리된 loopback provider로 retry 실패/성공, 읽음, 규칙 추가/이동/삭제/검증/입력 identity, 업무/context, CLI 및 경계를 실행했다. 12개 flow, renderer 오류0, 예상 외 네트워크0. 보관 binary SHA256은 `3e873b91393463835b46f42ef1737b4bb92d07b9ddacd3bfca15b3e08c61eb5b`이다. 이 보관본의 정확한 빌드 commit은 입증하지 않았으므로 역사적 ground truth는 함께 대조한 소스/JS oracle이다.
- 먼저 사용한 오래된 benchmark Tauri 보관본은 notification plugin ACL 오류로 smoke에 실패했다. 실패를 동등성 통과로 계산하지 않고, 정상 ACL이 있는 위 reference로 재검증했다.
- Swift 실제 화면: 합성 NSHostingView에서 AX 실제 버튼, 실제 NSEvent j/e, 느린 읽음 요청, 전체 읽음, 묶음, bottom scroll, AX 제거와 viewport 복구를 검사한다. Store 호출만으로 실제 버튼 검증을 대체하지 않는다.
- 패키지 검증: 실제 Swift 실행 파일과 Rust 서비스에 합성 계정을 연결해 retry/read/activity/맨 위로 버튼 AX press, 실제 app event loop에서 scroll endpoint, 페이지 teardown 후 펼침, native 화면/트레이 PNG, CLI, 저장 암호화 fixture를 확인한다. 테스트용 동작은 기존 절대 profile/script/fixture gate 안에만 있다.
- 타이머/geometry/임의 서버 오류 조합은 deterministic 회귀를 병행한다. 이는 실제 다중 monitor, Spaces, 시스템 알림 클릭, VoiceOver/IME 전수 확인과 같지 않다.
- 최종 실행은 JS270, Rust lib125/bin139 및 native-core125(공유 테스트 중복), Swift 모델/정책371개와 bridge, 실제 Inbox22/Settings24/Scroll34개를 통과했다. 최초 GUI 통합 실행은 scroll 실패였고, 수정 후 scroll lane34개와 실제 패키지 endpoint1332→0으로 재확인했다. production Swift warnings-as-errors typecheck, 두 Rust 경로 fmt/clippy, strict codesign도 통과했다. 실제 패키지27개 캡처(트레이8개 포함), 예상 외 네트워크0과 소유 프로세스/socket/profile 정리를 확인했다. CI와 설치 receipt는 PR 검증란에 실제 결과만 기록한다. 회사 실계정 읽음/규칙을 합성 테스트 목적으로 변경하지 않는다. GitLab의 새 review_submitted 알림에 결과를 추가하는 요청은 과거 누락과 구분되는 후속 기능이다.

## 합성 실제 화면

아래는 새 NSHostingView에서 실제 읽음 버튼을 실행한 캡처다. 애니메이션 시각은 runtime scheduling/capture 비용의 영향을 받으므로, 정확한160/200ms 경계는 clock 회귀가 검증한다. 아래80/360ms는 목표 촬영 시점이며 실제 촬영 시각을 정밀 실측한 수치가 아니다. 특히 전체 읽음의 여러 bitmap 캡처는 메인 스레드에 부하를 주므로 그 PNG 이름을 정밀 성능 측정으로 사용하지 않는다.

| 읽기 전 | 읽음 후 약80ms | 약360ms |
| --- | --- | --- |
| ![합성 읽음 전](images/parity-read-before.png) | ![합성 읽음 이동 중](images/parity-read-80ms.png) | ![합성 읽음 정착](images/parity-read-360ms.png) |

원본 Tauri와 복구한 Swift의 동일 합성 업무/펼친 활동도 함께 확인했다. Swift bitmap은 Retina 2배 해상도이며, 그룹 접기 chevron은 이후 요청으로 추가한 기능이다.

| 원본 Tauri | 복구 Swift |
| --- | --- |
| ![원본 합성 업무](images/parity-legacy-work.png) | ![복구 합성 업무](images/parity-restored-work.png) |

## 조사한 main 커밋 전체 인덱스

기능 복구의 출처를 재추적하기 위한 인덱스다. 각 커밋의 모든 분기를 실제 GUI로 실행했다는 주장은 아니다. CI/문서/런타임 대체 커밋도 누락하지 않고 포함했다.

| 날짜 | 커밋 | 목적 |
| --- | --- | --- |
| 2026-10-06 | [6a2ca06](https://github.com/ldhldh07/nuuasify/commit/6a2ca06cb73e868452b7263a645f2833b9e3ef8a) | Initial commit |
| 2026-10-20 | [6076e76](https://github.com/ldhldh07/nuuasify/commit/6076e76354c8f70dd9d0f1f87fef6458320cf2f4) | Back up nuuasify desktop app with source-only ignore rules |
| 2026-10-20 | [f16923e](https://github.com/ldhldh07/nuuasify/commit/f16923e5a8287ddafe0fff21675c103293f882d1) | Apply NDS charcoal theme to the desktop inbox |
| 2026-10-20 | [158155d](https://github.com/ldhldh07/nuuasify/commit/158155d7d31bb81608f4931dc74bf333adf8921c) | Add ticket workboard, my turn and read-only agent CLI |
| 2026-10-20 | [82f72eb](https://github.com/ldhldh07/nuuasify/commit/82f72eb547236da19a5535ab7cfc5726b7a7696b) | Refine activity bundles, Jira roles and charcoal app icon |
| 2026-10-20 | [f3bd953](https://github.com/ldhldh07/nuuasify/commit/f3bd95325961a8389374264045e30c861a046e4a) | Clarify inbox view modes and simplify workboard header |
| 2026-10-20 | [7e766ce](https://github.com/ldhldh07/nuuasify/commit/7e766ce03736e9f80f159c386a20d773aeb8287e) | Add breathing room below inbox view modes |
| 2026-10-20 | [4607678](https://github.com/ldhldh07/nuuasify/commit/4607678931c83043133e519724deeb656137760c) | Connect Jira comment and matching ticket MRs to work cards |
| 2026-10-20 | [de961ad](https://github.com/ldhldh07/nuuasify/commit/de961ad1251728bdfffe50e8648a10574e1550c6) | Emphasize ticket roles and separate work from review requests |
| 2026-10-20 | [08f7ab0](https://github.com/ldhldh07/nuuasify/commit/08f7ab0348ef9e248231ac552de5a7555f3fc8c4) | Remove redundant MR provenance text and comment button |
| 2026-10-20 | [9a5934a](https://github.com/ldhldh07/nuuasify/commit/9a5934adaeab160d2fa9e90f61f47c3b9f52b863) | Show pulsing skeletons during initial inbox and work loading |
| 2026-10-20 | [fd1ec66](https://github.com/ldhldh07/nuuasify/commit/fd1ec669982bc2cf5f95733b19654ad89f25c01f) | feat: expand agent CLI context and brief with usage docs |
| 2026-10-20 | [dd2baf7](https://github.com/ldhldh07/nuuasify/commit/dd2baf775c3824cae5040f906f7c49203755377f) | style: use text and chevrons for ticket disclosure |
| 2026-10-20 | [6d13910](https://github.com/ldhldh07/nuuasify/commit/6d13910db51a43e994cdc51ba3fd182a01b91cd0) | style: organize inbox by service and clarify disclosure actions |
| 2026-10-20 | [ff9985f](https://github.com/ldhldh07/nuuasify/commit/ff9985f13f71b216ffabcf1491fe5f9194c3b683) | feat: add Jira parent breadcrumbs and inbox expansion defaults |
| 2026-10-21 | [121d5bb](https://github.com/ldhldh07/nuuasify/commit/121d5bbd8aad2ae83f9186bc866437f0635e9c3d) | fix: vertically align ticket breadcrumbs and heading badges |
| 2026-10-21 | [30f3bb1](https://github.com/ldhldh07/nuuasify/commit/30f3bb1a8828963712ca20b014f968b8eb9b86ec) | chore: rename desktop project directory to nuuasify |
| 2026-10-21 | [8e25e7b](https://github.com/ldhldh07/nuuasify/commit/8e25e7b40093c5a862944715f41808144741f677) | refactor: separate desktop features, domain policies and native services |
| 2026-10-21 | [84da585](https://github.com/ldhldh07/nuuasify/commit/84da58578a720b5484ef87dac38de4461ca0ba76) | docs: explain feature boundaries, cache ownership and distribution |
| 2026-10-21 | [2e0f132](https://github.com/ldhldh07/nuuasify/commit/2e0f13290396470704c4c4e502952d4203087151) | fix: preserve MR path validation after moving service modules |
| 2026-10-21 | [e418d11](https://github.com/ldhldh07/nuuasify/commit/e418d1170c31285a581a039593bf59986fac9a73) | refactor: express work and notification policies as immutable transformations |
| 2026-10-21 | [f256943](https://github.com/ldhldh07/nuuasify/commit/f256943e59fdc2011a21b66a7a7fec9fc01214a9) | refactor: isolate renderer effects and inject presentation time |
| 2026-10-22 | [a3a0785](https://github.com/ldhldh07/nuuasify/commit/a3a07856f09c507fbfbd3f99598f497643d761c2) | fix: generate intact small app icons from one raster source |
| 2026-10-22 | [cd0b047](https://github.com/ldhldh07/nuuasify/commit/cd0b047ef1b3d6912be874f5cdf52bdfc2e0ecc5) | fix: reveal the clicked desktop notification in the inbox |
| 2026-10-22 | [b733d61](https://github.com/ldhldh07/nuuasify/commit/b733d61a2950060aa6ccdbe44a7509e001d8c880) | build: use content-addressed app icon resources before signing |
| 2026-10-22 | [a52f0c3](https://github.com/ldhldh07/nuuasify/commit/a52f0c365f193960b9a5d32eb9adc76decbc5f87) | docs: record verified macOS notification icon cache recovery |
| 2026-10-22 | [211303b](https://github.com/ldhldh07/nuuasify/commit/211303b34c6f309cda573bcec643ce6995b837f7) | feat: open unread inbox only for unobserved new arrivals |
| 2026-10-22 | [4a37657](https://github.com/ldhldh07/nuuasify/commit/4a376576ef25b504f31abe7395cc7d894e741b65) | feat: expose all-notification read action with explicit scope |
| 2026-10-22 | [f7f02e6](https://github.com/ldhldh07/nuuasify/commit/f7f02e6f8993dac99a0bffd777ba39f01e786c3c) | fix: distinguish completed work merge requests from references |
| 2026-10-22 | [b56db44](https://github.com/ldhldh07/nuuasify/commit/b56db444c557ef4a20905b82675c810b71cdddc7) | fix: keep work merge requests visible and distinguish closed state |
| 2026-10-22 | [eca5d5a](https://github.com/ldhldh07/nuuasify/commit/eca5d5a4c4b1aa4f1f40c9966b2e56d764d403c3) | fix: move only closed work MRs into reference disclosure |
| 2026-10-22 | [7aeb3de](https://github.com/ldhldh07/nuuasify/commit/7aeb3de55a529287062e35e02b0b8aa358a44eff) | fix: restore post-merge Jira guidance below main work MR |
| 2026-10-22 | [0bf5fa7](https://github.com/ldhldh07/nuuasify/commit/0bf5fa7493036764ad3f91fa6dc6649fa6f42c03) | style: distinguish Jira follow-up guidance from MR cards |
| 2026-10-22 | [58de653](https://github.com/ldhldh07/nuuasify/commit/58de653cf184d4bfbb27a62032585a11fcaeb791) | fix: quietly disable links for unavailable merge requests |
| 2026-10-22 | [48d71d5](https://github.com/ldhldh07/nuuasify/commit/48d71d585290bd583842945748bf67e856e2e699) | feat: group my work by follow-up and Jira status |
| 2026-10-23 | [afe96db](https://github.com/ldhldh07/nuuasify/commit/afe96dbd71f10c4d5bcc42a8427d75ecb6d3cefb) | refactor: group tests by owning feature and layer |
| 2026-10-26 | [7c99b84](https://github.com/ldhldh07/nuuasify/commit/7c99b841f930f6b16b0a533f7db4450b57265e77) | feat: refresh notifications and work whenever window opens |
| 2026-10-27 | [7db2745](https://github.com/ldhldh07/nuuasify/commit/7db2745563835dae29885cdb7dd3d27fee414ace) | feat: separate release-ready tickets from active work |
| 2026-10-27 | [839cc47](https://github.com/ldhldh07/nuuasify/commit/839cc47881d7d47743a689075094c63a480da882) | fix: remove routine work fetch-limit banners |
| 2026-10-27 | [182047e](https://github.com/ldhldh07/nuuasify/commit/182047e57701fd58f05dda35d867433af75fe0c3) | docs: consolidate work status and refresh behavior in README |
| 2026-10-27 | [ad2ffac](https://github.com/ldhldh07/nuuasify/commit/ad2ffac7338ade01626a20ac553d61141b7ab13a) | feat: show direct child tickets within work cards |
| 2026-10-27 | [7a99338](https://github.com/ldhldh07/nuuasify/commit/7a9933869ffe18ae9c0d4bac24862ab0f2855287) | refactor: distinguish child work progress from reference disclosures |
| 2026-10-27 | [56a7391](https://github.com/ldhldh07/nuuasify/commit/56a7391e798f1a88c918b69012c475f7674b1f13) | feat: load older notifications from inbox footer |
| 2026-10-27 | [58331ad](https://github.com/ldhldh07/nuuasify/commit/58331add97ea846938ef5861953a20b2ea625f12) | refactor: move inbox bulk action and add floating scroll-to-top |
| 2026-10-27 | [56fa5de](https://github.com/ldhldh07/nuuasify/commit/56fa5dee435919037059875bcb0ed34a72a55c11) | fix: reveal expanded card content within scroll viewport |
| 2026-10-27 | [439b620](https://github.com/ldhldh07/nuuasify/commit/439b62071a33051be7341d1236c0c59fb565f4f7) | feat: label GitLab notification events and simplify nested rows |
| 2026-10-28 | [7aaf721](https://github.com/ldhldh07/nuuasify/commit/7aaf7215d6f112cd5e8ea125c164ab3241ecdce4) | feat: group assigned parent and child work within matching statuses |
| 2026-10-28 | [724a3e2](https://github.com/ldhldh07/nuuasify/commit/724a3e2f2b960a1e9b07abab6e0c9ca682e5dfd7) | feat: distinguish pending handoff from deployment verification |
| 2026-10-28 | [2a5d42b](https://github.com/ldhldh07/nuuasify/commit/2a5d42b2f8c5aa9481493731dd8e46d9ca2c8d4c) | feat: show Jira deployment status and remove middle-dot copy |
| 2026-10-28 | [3a840bb](https://github.com/ldhldh07/nuuasify/commit/3a840bb6d4a8333dd3608884a40d3fc5fc40d66b) | feat: 읽음 처리를 화면에 먼저 반영하고 퇴장 애니메이션 추가 (#1) |
| 2026-10-28 | [a0fd65d](https://github.com/ldhldh07/nuuasify/commit/a0fd65dccc69b17158a637138e3791ce200391d0) | ci: PR 테스트와 macOS 앱 빌드 자동 검사 (#3) |
| 2026-10-28 | [1b16943](https://github.com/ldhldh07/nuuasify/commit/1b169437166ff69c2c770d9497a7353e764a999d) | fix: 배포 상태 배지 정리와 읽음 연속 전환 수정 (#4) |
| 2026-10-28 | [3ebed78](https://github.com/ldhldh07/nuuasify/commit/3ebed784eda449471367df9c3ec2debf5cf836f2) | build: 사내 공유용 로컬 DMG 용량을 100MB 아래로 축소 (#6) |
| 2026-10-28 | [6bc8bab](https://github.com/ldhldh07/nuuasify/commit/6bc8babe07fc12553f0ba5a4aa4042fab2767cf5) | fix: 거부된 읽음 요청을 목록을 다시 받아 확인 (#5) |
| 2026-10-30 | [7330dbe](https://github.com/ldhldh07/nuuasify/commit/7330dbe69198905b48f56913af233cf6da70057e) | ui: 업무 카드 배지 정렬과 상태 영역 구분 개선 (#7) |
| 2026-10-30 | [397377d](https://github.com/ldhldh07/nuuasify/commit/397377d966b3f8f229adc959d1bee51a5a19989a) | feat: Jira 업데이트 알림에 변경 항목 표시 (#8) |
| 2026-10-30 | [0f00acb](https://github.com/ldhldh07/nuuasify/commit/0f00acb51df85095211aabd1f34dcbf24d8450da) | 내가 작성한 활동 알림 기본 숨김과 표시 설정 추가 (#9) |
| 2026-10-30 | [28e84be](https://github.com/ldhldh07/nuuasify/commit/28e84becbdd939d2a09e184123e80958878aa3c6) | 알림 이력 로직 분리와 캐시 재조회 최적화 (#10) |
| 2026-10-30 | [cb5d94a](https://github.com/ldhldh07/nuuasify/commit/cb5d94a27779a144a345fcbec1ca00e38a96da50) | refactor(notifications): 알림 수신과 정규화 책임 분리 (#11) |
| 2026-10-30 | [957ecef](https://github.com/ldhldh07/nuuasify/commit/957ecefae4a815d28cfab58cdc28cd2e9a1b9c06) | chore(repo): 브랜치와 PR 작성 규칙 통일 (#12) |
| 2026-10-30 | [bc261a2](https://github.com/ldhldh07/nuuasify/commit/bc261a2284485dccd8b51cbc3bb9232e7be65795) | feat(notifications): 자동 댓글 표시 규칙 엔진 추가 (#13) |
| 2026-10-30 | [70c05cf](https://github.com/ldhldh07/nuuasify/commit/70c05cf5cf1e69327cf83c48d4ef09dabf55ce1f) | feat(notifications): Jira 댓글 본문과 규칙 미리보기 연결 (#14) |
| 2026-10-30 | [e4ee5a1](https://github.com/ldhldh07/nuuasify/commit/e4ee5a1b7563d426faade87a53371889d5f5a566) | feat(settings): 자동 댓글 패턴과 표시 문구 편집기 추가 (#15) |
| 2026-10-30 | [bbbd959](https://github.com/ldhldh07/nuuasify/commit/bbbd959b5205ca9033303bee3011d83944e52207) | fix(notifications): 자동 댓글의 이름과 님을 붙여 표시 (#16) |
| 2026-10-30 | [0e688d2](https://github.com/ldhldh07/nuuasify/commit/0e688d2a1ae137fe3d2d495fbac5da6cbbeba828) | feat(notifications): 템플릿 주체 이름 필터와 브랜치 없는 댓글 지원 (#17) |
| 2026-10-30 | [235f63e](https://github.com/ldhldh07/nuuasify/commit/235f63eb7e82b16635d6988b4da47aa0db305947) | feat(settings): 댓글 규칙 폼과 사용 안내를 개선하고 이름 표기 통일 (#18) |
| 2026-10-30 | [bb3ba96](https://github.com/ldhldh07/nuuasify/commit/bb3ba960fe47b7ec04f2ef7f0e13afe152f31d23) | fix(notifications): 스토리와 사용자 정의 업무 유형의 변경 내역 표시 (#19) |
| 2026-11-02 | [d5f5835](https://github.com/ldhldh07/nuuasify/commit/d5f5835117a24ec93d8953a488b61945f20af9cc) | feat(accounts): 연결 오류에서 계정 동기화를 다시 시도한다 (#20) |
| 2026-11-02 | [d6a4d30](https://github.com/ldhldh07/nuuasify/commit/d6a4d30215410fd978452b5724dcdbbd7c7355fe) | fix(notifications): 이전 알림의 댓글 규칙 누락을 방지한다 (#21) |
| 2026-11-02 | [b339219](https://github.com/ldhldh07/nuuasify/commit/b339219e8ca6f3cf33f010a25791c05e4d3968fd) | refactor(desktop): 계정과 업무 흐름을 유지하며 Tauri로 전환한다 |
| 2026-11-02 | [fd11f18](https://github.com/ldhldh07/nuuasify/commit/fd11f18916b90916329b37d7f8c0d9e5dcd465cd) | refactor(runtime): Node 없이 실행하도록 서비스와 CLI를 Rust로 전환 (#23) |
| 2026-11-02 | [e4f4202](https://github.com/ldhldh07/nuuasify/commit/e4f420235100e106895b53917c159d16a3a0f543) | refactor(runtime): 상세 조회와 캐시 정책의 책임을 명확히 나눈다 (#24) |
| 2026-11-02 | [c2d0748](https://github.com/ldhldh07/nuuasify/commit/c2d0748adbdc2433302f5694dc75fe40793df0cb) | refactor(runtime): 편집 초안과 서비스 타입 및 알림 전송 결과의 책임을 명확히 한다 (#25) |
| 2026-11-02 | [c7a7c19](https://github.com/ldhldh07/nuuasify/commit/c7a7c198f210134b47670542a9e6c369e74b3b59) | fix(window): 둥근 모서리 뒤로 흰 창 배경이 드러나지 않게 한다 (#26) |
| 2026-11-02 | [f299479](https://github.com/ldhldh07/nuuasify/commit/f29947962c4f1399861ecb9e1fdf095e0cb32978) | fix(notifications): 오래된 댓글도 본문 조회와 주체 필터에 도달하게 한다 (#27) |
| 2026-11-02 | [5dfb057](https://github.com/ldhldh07/nuuasify/commit/5dfb05791a7b5bd186d5b7765a0a1cf8d096abe2) | fix(window): 메뉴바 위치와 모서리를 바로잡고 커맨드 클릭 시 창을 유지한다 (#28) |
| 2026-11-02 | [37792b2](https://github.com/ldhldh07/nuuasify/commit/37792b218c5badf2f4fd2cf5d4838b4ddf46f806) | docs(runtime): Tauri 전환 경위와 실측 메모리를 기록한다 (#29) |
| 2026-11-02 | [163cd0b](https://github.com/ldhldh07/nuuasify/commit/163cd0b6bdc1966e8047b5e49d3aaef2c20e0a54) | feat(native): Rust 코어와 SwiftUI로 메뉴바 앱의 자원 비용을 줄인다 (#30) |
| 2026-11-02 | [299d37f](https://github.com/ldhldh07/nuuasify/commit/299d37f92610b5aeb129e7f812e1169b138f702e) | fix(native): 기존 앱의 화면과 조작을 Swift 네이티브 UI에 복원한다 |
| 2026-11-02 | [8d55b36](https://github.com/ldhldh07/nuuasify/commit/8d55b36b2658000ad83dd3bbf7b06df08705ea8d) | perf(runtime): 반복 규칙 컴파일을 줄이고 세 호스트의 자원 비용을 검증한다 (#32) |
| 2026-11-03 | [8ad9f6e](https://github.com/ldhldh07/nuuasify/commit/8ad9f6e6ef619cabc3322aa68cf4fba0e5f36276) | feat(work): 필요한 티켓 분류만 펼쳐서 볼 수 있게 한다 |
| 2026-11-03 | [be1507f](https://github.com/ldhldh07/nuuasify/commit/be1507f9f6363396198d5f130c968427d819273e) | refactor(native): 화면이 기능 실행 절차를 알지 않도록 책임을 나눈다 (#34) |
| 2026-11-03 | [de9b094](https://github.com/ldhldh07/nuuasify/commit/de9b09422b39ddf4f5abd94d3d95a82343d76d7e) | fix(native): 미읽음 수를 기존 빨간 메뉴바 배지로 식별하게 한다 (#35) |
