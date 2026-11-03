# Electron에서 Tauri와 Rust로 전환한 기록

2026년 11월 2일, `0.12.24` / main [`5dfb057`](https://github.com/ldhldh07/nuuasify/commit/5dfb05791a7b5bd186d5b7765a0a1cf8d096abe2) 기준입니다. 이 문서는 당시 Tauri 전환과 측정의 이력이며 기준 커밋을 유지합니다. 현재 설치 앱은 후속 SwiftUI/AppKit + Rust입니다. 최신 설치·검증과 빌드 명령은 [Swift 전환 기록의 현재 상태](swift-native-migration.md#현재-상태)를 참고하세요.

nuuasify는 Electron의 웹 화면과 Node 서비스를 **Tauri 2 + macOS WKWebView + Rust 서비스/CLI**로 전환했습니다. 화면은 vanilla JavaScript를 유지합니다. 배포 앱에는 Node 실행 파일, Chromium, Electron Framework와 기존 JS 서비스가 포함되지 않습니다. 개발 준비와 JavaScript 테스트에는 Node가 계속 필요합니다.

이 기록은 전환 이유, 중간 단계, 최종 책임 경계와 실제 검증 범위를 설명합니다. PR 당시의 미확인 사항과 이후 설치에서 확인한 사실을 구분합니다. 로컬 개발 검증본은 ad-hoc 서명이며 정식 공증 배포본은 아닙니다. 버전 증가와 DMG 릴리스는 이번 전환에서 하지 않았습니다.

## 1. 목적과 유지해야 했던 계약

목표는 메뉴바 앱의 실행 환경을 작게 만들면서 기존 알림, 업무, 계정, 규칙과 CLI를 이어서 사용하는 것이었습니다. OS WebView를 사용하는 구조는 기본 메모리 비용을 줄일 가능성이 있지만, 프레임워크 선택만으로 실제 RAM, CPU나 응답 속도 개선이 증명되지는 않습니다. 측정 결과는 [성능과 측정 방법](#8-성능과-측정-방법)에서 별도로 다룹니다.

전환 중 다음을 호환성 계약으로 유지했습니다.

| 계약 | 유지한 내용 |
| --- | --- |
| 제품 identity | 앱 이름 `nuuasify`, bundle ID `com.doohyun.nudge`, 데이터 디렉터리 `nuuasify` |
| 기존 암호화 identity | `encryptionAppName: Nudge`, 기존 Electron macOS safeStorage 암호문과 키체인 항목 |
| 저장 데이터 | 기존 계정 JSON, 암호화된 토큰, 설정과 사용자 정의 댓글 규칙 |
| 알림 동작 | 정규화, 표시/이름 필터, 읽음/미읽음, 이전 알림, 네트워크 재시도와 서버 대기 |
| 업무와 CLI | 같은 업무 모델과 상세 조회, 기존 사용자 전용 Unix 소켓 계약 |
| 데스크탑 동작 | 메뉴바 배지, 창 표시/숨김, 새 도착 안내, 로그인 항목, 알림과 절전/잠금 해제 갱신 |
| 코드 원칙 | 순수 정책과 I/O 분리, 상태 소유권과 수명 명시, 선언적 표시 모델, 의미 있는 이름, 접근성과 회귀 검증 |

이 Tauri 전환 단계에는 Swift 네이티브 UI로 다시 작성하지 않았습니다. 이후 PR30부터의 Swift 이관은 별도 기록합니다. Tauri를 사용해도 화면 상태와 서비스 정책을 적절히 나누는 책임은 그대로 남습니다.

## 2. 단계별 변경 이력

각 링크는 병합된 PR 또는 고정 커밋을 가리킵니다. 아래 테스트 개수는 **해당 단계 당시의 결과**이며 서로 합산하는 수치가 아닙니다.

| 단계 | PR / main 커밋 | 결과와 당시 검증 |
| --- | --- | --- |
| 선행 댓글 수정 | [PR21](https://github.com/ldhldh07/nuuasify/pull/21) / [`d6a4d30`](https://github.com/ldhldh07/nuuasify/commit/d6a4d30215410fd978452b5724dcdbbd7c7355fe) | 전환 전에 이전 알림의 댓글 규칙 누락 경로를 보완했습니다. 이후 발견된 대기열 공정성 문제까지 해결한 단계는 아닙니다. |
| Tauri 호스트 도입 | [PR22](https://github.com/ldhldh07/nuuasify/pull/22) / [`b339219`](https://github.com/ldhldh07/nuuasify/commit/b339219e8ca6f3cf33f010a25791c05e4d3968fd) | Electron 호스트를 Rust/Tauri와 WKWebView로 바꾸고 기존 서비스는 동봉 Node 22.23.1에서 실행했습니다. JS 260개, Rust 23개와 패키지 WKWebView 10항목을 검증했습니다. |
| 서비스와 CLI의 Rust 전환 | [PR23](https://github.com/ldhldh07/nuuasify/pull/23) / [`fd11f18`](https://github.com/ldhldh07/nuuasify/commit/fd11f18916b90916329b37d7f8c0d9e5dcd465cd) | 계정 저장, HTTP provider, 알림, 규칙, 업무와 CLI를 Rust 실행 파일에 넣고 Node와 JS 서비스 리소스를 배포에서 제거했습니다. Rust 90개, JS 259개, 실제 패키지 10항목을 통과했습니다. |
| Rust 책임 정리 | [PR24](https://github.com/ldhldh07/nuuasify/pull/24) / [`e4f4202`](https://github.com/ldhldh07/nuuasify/commit/e4f420235100e106895b53917c159d16a3a0f543) | UI가 CLI 상세 구현에 의존하던 연결을 공유 Runtime과 순수 presenter로 바꿨습니다. 재시도와 캐시 상한의 중복, 테스트 전용 계정 저장 구현도 정리했습니다. Rust 96개, JS 259개와 패키지 10항목을 통과했습니다. |
| UI 초안과 native 결과 계약 | [PR25](https://github.com/ldhldh07/nuuasify/pull/25) / [`c2d0748`](https://github.com/ldhldh07/nuuasify/commit/c2d0748adbdc2433302f5694dc75fe40793df0cb) | 편집 초안을 store로 옮기고 안정된 입력 노드로 커서/IME를 보존했습니다. 정규화 캐시와 상세 요청을 타입으로 드러내고 OS 알림 수락/실패/응답 대기를 구분했습니다. JS 266개, Rust 103개, native adapter 8계약과 패키지 13항목을 통과했습니다. |
| 창 모서리 1차 수정 | [PR26](https://github.com/ldhldh07/nuuasify/pull/26) / [`c7a7c19`](https://github.com/ldhldh07/nuuasify/commit/c7a7c198f210134b47670542a9e6c369e74b3b59) | native 창과 WebView/root를 투명하게 만들어 모서리 바깥의 흰 사각 배경을 제거했습니다. 전후 패키지 12항목과 PNG 네 모서리의 alpha를 확인했습니다. |
| 오래된 댓글 본문 조회 | [PR27](https://github.com/ldhldh07/nuuasify/pull/27) / [`f299479`](https://github.com/ldhldh07/nuuasify/commit/f29947962c4f1399861ecb9e1fdf095e0cb32978) | 본문 보완 대기열의 공정성과 같은 댓글의 본문 보존/무효화를 수정했습니다. Rust 108개와 합성 500개 대기열 회귀, 패키지 12항목을 통과했습니다. |
| 배치, 남은 경계와 Cmd 열기 | [PR28](https://github.com/ldhldh07/nuuasify/pull/28) / [`5dfb057`](https://github.com/ldhldh07/nuuasify/commit/5dfb05791a7b5bd186d5b7765a0a1cf8d096abe2) | 혼합 배율 화면에서 실제 메뉴바 아이콘 아래에 창을 배치하고 남은 밝은 경계를 없앴습니다. Cmd 링크 열기를 추가했습니다. JS 270개, Rust 114개와 최종 통합 패키지 15항목을 통과했습니다. |

PR22~28은 각각 CI를 통과한 뒤 병합됐습니다. 로컬 합성 검증, CI 빌드, 설치된 앱과 실계정 검증은 서로 다른 증거로 취급했습니다. 예를 들어 PR22/23 당시 회사 설치가 미확인이었다는 기록은 당시에는 맞았고, PR26/28의 후속 회사 설치와 동기화 확인으로 범위가 넓어졌습니다.

### 중간 Node 단계와 최종 Rust 단계

| 구분 | PR22 중간 단계 | PR23 이후 최종 구조 |
| --- | --- | --- |
| 창과 화면 | Tauri Rust 호스트 + WKWebView | 동일 |
| 서비스 | 동봉 Node에서 기존 JS 서비스 실행 | 같은 앱 프로세스의 Rust Runtime/NativeService |
| 통신 | 호스트와 서비스 사이 private stdio | 호스트와 Rust 서비스 사이 내부 호출/이벤트 |
| CLI | 동봉 Node에 의존하는 CLI | 같은 Rust 바이너리의 `--cli` 진입점 |
| 배포 리소스 | Node 실행 파일과 JS 서비스 포함 | 웹 화면과 고정 리소스만 포함, Node/Electron/JS 서비스 제외 |
| 저장 호환 | Rust 암호화 helper와 기존 JS AccountStore 연결 | Rust AccountStore/Cipher가 같은 형식과 identity 사용 |

따라서 “Tauri로 전환했다”는 PR22의 설명과 “Node 없이 실행한다”는 PR23 이후 설명은 서로 다른 단계의 사실입니다. 현재 저장소에 남은 기존 `electron/` JS 정책 코드는 회귀 비교 기준이며 앱의 실행 경로가 아닙니다.

## 3. 최종 아키텍처와 데이터 흐름

```mermaid
flowchart TD
  Input[사용자 입력] --> Event[UI 이벤트와 controller]
  Event --> Bridge[허용된 Tauri 명령]
  Bridge --> Host[desktop Rust 경계]
  Host --> Runtime[Runtime 요청과 수명 관리]
  CLI[동일 Rust 바이너리 CLI] --> Socket[사용자 전용 Unix 소켓]
  Socket --> Runtime
  Runtime --> Service[NativeService 알림과 업무 상태]
  Service --> Provider[HTTP provider와 상세 캐시]
  Provider --> Remote[Jira / Confluence / GitLab]
  Service --> Store[AccountStore와 Cipher]
  Store --> Persist[계정 JSON / macOS Keychain]
  Service --> Policy[순수 정규화 / 규칙 / 업무 정책]
  Policy --> Snapshot[공개 snapshot과 이벤트]
  Snapshot --> UiStore[UI store]
  UiStore --> Presenter[순수 표시 모델]
  Presenter --> View[DOM view]
  Host --> Native[창 / 트레이 / OS 알림 / 로그인 항목]
```

### Rust 쪽 소유권

| 파일 | 책임 |
| --- | --- |
| [`desktop.rs`](../src-tauri/src/desktop.rs) | WebView 명령 승인, 창 상태/배치, 트레이, 외부 링크와 native 기능 연결 |
| [`runtime/mod.rs`](../src-tauri/src/runtime/mod.rs) | 서비스 시작/ready/종료, 요청 상한, 이벤트 발행, UI/CLI가 공유하는 상세 조회 조합 |
| [`native_service.rs`](../src-tauri/src/native_service.rs) | 계정별 알림과 별도 업무 polling, 읽음/이전 페이지/재시도 조합, snapshot과 세대 경계 |
| [`providers/mod.rs`](../src-tauri/src/providers/mod.rs), [`providers/work.rs`](../src-tauri/src/providers/work.rs) | HTTP 요청, 페이지 처리, 응답 제한, 상세 조회와 캐시/서버 backoff |
| [`notification_model.rs`](../src-tauri/src/notification_model.rs), [`rules.rs`](../src-tauri/src/rules.rs), [`workboard.rs`](../src-tauri/src/workboard.rs) | 입력 데이터의 정규화, 제한된 정규식과 표시 규칙, 업무 분류 정책 |
| [`context_presenter.rs`](../src-tauri/src/context_presenter.rs) | 전달받은 상세 데이터를 공개 응답으로 변환. Runtime/소켓/캐시를 직접 조회하지 않는 순수 경계 |
| [`service_models.rs`](../src-tauri/src/service_models.rs) | 정규화 feed/업무 snapshot과 검증된 상세 요청의 타입 계약 |
| [`account_store.rs`](../src-tauri/src/account_store.rs), [`storage.rs`](../src-tauri/src/storage.rs) | 영구/세션 계정, 설정과 암호문 호환 |
| [`control.rs`](../src-tauri/src/control.rs), [`cli.rs`](../src-tauri/src/cli.rs) | Unix 소켓 프로토콜과 사용자 CLI 표현/설치 |
| [`desktop_notifications.rs`](../src-tauri/src/desktop_notifications.rs) | OS 알림 요청과 completion, 제한된 진단과 callback 수명 |

네트워크와 키체인처럼 기다릴 수 있는 작업은 WebView thread나 async executor에서 직접 실행하지 않습니다. blocking worker 경계를 사용하고 네트워크/키체인을 기다리는 동안 서비스 상태 lock을 보유하지 않도록 분리했습니다. 계정 삭제 또는 새 요청 뒤 늦게 도착한 응답은 generation/예약 상태를 검사해 현재 snapshot을 덮어쓰지 않게 합니다.

UI와 CLI는 같은 Runtime/서비스의 모델을 소비합니다. CLI가 별도 공급자 조회나 UI 전용 정책 복제를 소유하지 않습니다. 전체 원격 JSON을 정적 타입으로 바꾼 것은 아닙니다. 정규화 컬렉션과 검증된 상세 요청은 타입을 갖고, 공급자 개별 원본과 상세 본문 일부는 JSON을 유지합니다. 잘못된 정규화 컬렉션은 마지막 정상 캐시를 빈 목록으로 덮어쓰는 대신 오류로 처리합니다.

## 4. vanilla UI의 선언적 상태와 효과 경계

프레임워크 전환과 화면 재작성은 분리했습니다. React 같은 새 렌더러를 도입하지 않고 다음 단방향 흐름을 유지합니다.

```text
입력 이벤트 → controller의 상태 전이/외부 요청
           → store → 순수 presenter → 표시 모델 → view의 DOM 반영
native snapshot/event → session controller → store
```

- [`store.js`](../desktop/app/store.js)는 상태 변경과 구독의 경계입니다. 일반 화면 상태는 불변 patch로 바꾸고 서버 snapshot 반영도 한곳을 통합니다. 계정 구성이 달라지면 generation을 증가시키고 계정에 종속된 임시 상태를 정리합니다.
- [`presenter.js`](../desktop/app/presenter.js)와 feature presenter는 상태에서 표시할 값을 파생합니다. 상태에서 계산할 수 있는 값을 별도 비동기 효과로 복제하지 않습니다.
- [`view.js`](../desktop/app/view.js)는 표시 모델을 DOM에 반영합니다. 선언적 모델을 사용하지만 모든 DOM을 매번 폐기하는 구현은 아닙니다. focus, selection, 스크롤 측정, 애니메이션처럼 DOM을 다뤄야 하는 효과는 view가 소유합니다.
- [`events.js`](../desktop/app/events.js)는 입력 의도를 controller에 전달합니다. 이벤트 listener, session 구독, timer와 view 자원은 종료 시 해제합니다. 알림/업무 요청과 읽음 mutation은 controller가 맡습니다.
- 일반 규칙 초안은 store의 규칙 배열과 raw field edits가 원본입니다. 공백, 빈 줄과 한글 조합 중 값을 그대로 두고 [`editor-model.js`](../desktop/features/settings/editor-model.js)에서 저장/미리보기 경계에만 정규화합니다. JSON 문자열을 내부 상태로 왕복하거나 DOM 전체를 다시 읽어 초안을 복원하지 않습니다.
- 관련 없는 snapshot은 입력 노드를 유지합니다. 추가/삭제/순서 변경처럼 구조가 달라질 때는 revision으로 갱신합니다. 실제 WKWebView에서 노드 identity, 커서, selection과 합성 composition 이벤트 회귀를 확인했습니다. 실제 macOS 입력기로 타이핑하는 수동 검증과는 구분합니다.
- 계정 토큰 입력은 dialog 로컬에 남깁니다. 일반 UI store나 표시 모델로 옮기지 않으며 dialog 종료 시 입력을 정리합니다.

순수 함수형 정책과 명시적인 상태/효과 경계를 적용한 구조이지, 프로그램 전체가 순수 함수인 것은 아닙니다. AppStore, Runtime, 캐시와 native 자원은 상태를 가지며 각각의 소유권과 종료 수명을 드러냅니다. 네이티브 `<a>`, `<button>`, `<dialog>`와 오류 안내를 유지하고, 새 Cmd+Enter 동작에는 기본 합성 클릭과 반복 keydown의 중복 방지를 적용했습니다.

## 5. 계정 암호화와 IPC 보안

### 기존 계정을 이어 쓰는 방식

[`identity.json`](../identity.json)의 `nuuasify` 데이터 디렉터리, `com.doohyun.nudge` bundle ID, `Nudge` 암호화 앱 이름을 보존했습니다. 표시 이름을 바꾸는 작업과 이 값들을 바꾸는 작업은 다릅니다. identity를 임의로 바꾸면 기존 키체인 항목/암호문에 접근하지 못할 수 있습니다.

Rust Cipher는 Electron 44.9 macOS safeStorage의 기존 `v10` 형식과 키 도출/암호화 규약을 구현합니다. 이 전환은 새 암호 형식으로 데이터를 일괄 재암호화하는 작업이 아닙니다. 키를 읽지 못했다고 기존 키를 새 키로 대체하거나 계정 저장소를 초기화하지 않습니다. 사용자가 macOS 승인을 해야 하는 상황은 그대로 권한 요청으로 다룹니다.

호환성은 실제 Electron 44.9의 mock-keychain으로 만든 암호문 4개를 Rust 실행 파일로 처리하고, 합성 암호화 계정의 저장/재실행으로 검증했습니다. 이 자동 검사는 실제 키체인이나 회사 계정에 접근하지 않습니다. 이후 회사 설치에서는 기존 설정과 `encryptedToken` 값이 그대로인 상태에서 실제 계정 두 개의 동기화를 확인했습니다. 인증과 API 접근은 회사 환경 안에서만 수행했습니다.

“종료할 때까지 사용” 계정은 메모리에만 보관하고 다른 설정/계정 저장 시에도 영구 파일에 쓰지 않습니다. 창 숨기기와 앱 종료는 다른 수명입니다. 실제 키체인 데이터나 인증 설정을 다른 Mac으로 복사하는 절차는 이 문서의 범위가 아닙니다.

### 화면과 native 사이

- [`tauri-bridge.js`](../desktop/app/tauri-bridge.js)는 허용된 명령과 이벤트만 노출합니다. native가 반환한 문자열 오류는 화면의 `Error.message` 계약으로 정규화합니다.
- `desktop_request`는 `main` window와 명령별 인수를 검증하며 인수는 최대 4개, 직렬화 크기는 128KiB로 제한합니다. Runtime에도 동시 요청 상한이 있습니다.
- WebView에 일반 셸/파일 시스템 권한을 주지 않습니다. CSP와 capability는 [`tauri.conf.json`](../src-tauri/tauri.conf.json)에 제한돼 있고 공급자 HTTP 요청과 자격 증명은 Rust 쪽에서 처리합니다.
- 외부 콘텐츠 링크는 HTTPS만 허용하고 URL 내 username/password를 거부합니다. 옵션의 필드와 타입도 검사합니다. OS 명령은 shell 문자열 대신 `/usr/bin/open`의 분리된 argv를 사용합니다.
- CLI는 사용자 전용 Unix 소켓을 사용합니다. 디렉터리 0700/소켓 0600, 프레임·요청 제한, 종료 정리와 관계없는 기존 파일/symlink 보존을 검증했습니다. localhost HTTP 서버를 열지 않습니다.
- native 알림 진단은 단계와 숫자 오류 코드만 남기고 본문, 계정, 대상 ID나 토큰을 기록하지 않습니다. 파일은 64KiB와 이전 파일 하나로 제한합니다.

패키지 smoke의 명령 기록 opener는 별도 테스트 모드입니다. 기존 private profile/script의 두 절대경로 gate를 통과한 경우에만 고정 파일명으로 기록하며, 이번 검증은 합성 URL만 사용했습니다. 기록 내용의 URL을 자동으로 가리는 기능은 아니므로 실제 계정 프로필에 사용하지 않습니다.

## 6. 전환 뒤 발견한 문제와 수정

### 댓글 템플릿: 패턴 이전에 본문 도착 경로

제보 형태가 기본 규칙에 맞아도 `commentText`를 아직 얻지 못했다면 본문 capture와 이름 필터를 적용할 수 없습니다. Jira에 표시된 작성자와 자동 댓글 본문 속 실제 주체가 다른 경우도 있으므로 필터 기준은 본문의 named capture입니다. 정규식을 임의로 넓히는 것으로 조회 누락을 해결하지 않았습니다.

PR27에서 두 경로를 재현했습니다.

1. 매번 최신순 cache miss부터 8개를 보완하면 30초 poll과 15분 TTL에서 약 240개를 채울 무렵 앞쪽 캐시가 만료됩니다. 앞쪽 재조회가 예산을 계속 사용해 오래된 댓글이 영구히 대기할 수 있었습니다. 실제 provider와 가상 clock의 합성 500개/100poll에서 조회된 항목이 240개에 머무는 실패를 확인했습니다.
2. 일반 poll에서 캐시 256개 밖으로 퇴출된 본문이 기존 알림에도 보존되지 않아, 이미 적용됐던 템플릿/필터가 다시 일반 댓글 표시로 돌아갈 수 있었습니다.

수정 후 최신 cache miss 1개를 우선하고 나머지 최대 7개는 계정별 cursor 다음부터 공정하게 순회합니다. cursor metadata도 256계정으로 제한하고 계정 삭제 시 정리합니다. 동일 notification ID와 동일 댓글 reference일 때만 기존 본문을 fallback으로 보존합니다. 새 ID, 다른 댓글 주소, 새 공급자 본문과 명시적인 빈 본문/권한 제한 응답은 이전 본문보다 우선합니다.

요청 상한 8개, 상세 timeout 3초, 캐시 256개/15분 TTL, 30초 poll과 429/Retry-After는 유지했습니다. 고정 합성 500개는 72poll 이내 모두 도달했고, 매 poll 새 댓글 한 개와 앞쪽 8개 영구 실패 조건도 통과했습니다. **실제 환경에서 36분 안에 완료된다는 보장은 아닙니다.** 서버 대기, 네트워크 실패와 무제한 유입은 조건이 다릅니다.

회사 환경에서는 실제 저장 규칙과 제보 댓글의 일치/본문 주체 숨김을 대조했습니다. PR28 앱의 첫 cold sync에서 알림 550건 중 실제 제보 4개는 아직 일반 댓글로 보였습니다. 제어된 수동 새로고침으로 본문 조회를 진행하자 최근 제보 3개는 3/5번째 단계까지, 오래된 제보 1개는 38번째 단계에서 숨겨졌습니다. 이후 40번째 단계까지 두 번 더 새로고침하고 연속 snapshot 3회에서 네 항목이 모두 없는 상태를 확인했습니다. 캐시 256개 범위를 넘겨 조회가 진행된 뒤에도 최근 대상이 다시 나타나지 않았고, 두 계정의 오류는 없으며 기존 설정과 암호화된 토큰 값도 유지됐습니다.

이 실계정 검증은 본문 조회의 진전과 이후 보존을 확인한 것입니다. **cold startup에서 본문이 아직 도착하지 않은 항목은 일반 댓글로 잠시 표시될 수 있으며 즉시 필터 완료를 보장하지 않습니다.** 일반 poll 30초와 한 번에 최대 8개 본문 요청 제한도 유지했습니다. 수동 새로고침 단계는 실제 경과시간이나 일반 poll 횟수로 환산하지 않습니다. 특정 과거 댓글이 수정 전 대기열의 어느 순번에 있었는지는 확인하지 않았습니다.

### 창의 흰 모서리와 혼합 배율 배치

PR26은 native 창과 WebView/root의 흰 배경을 투명하게 만들었습니다. 실제 PNG 네 꼭짓점은 불투명 흰색에서 alpha 0으로 바뀌었지만, 둥근 sidebar의 일부 alpha 경계에는 shell의 흰 배경이 한 번 더 합성돼 미세한 밝은 선이 남았습니다. PR28에서 shell은 clipping만 맡고 sidebar/workspace가 각 배경을 소유하도록 고쳤습니다. 실제 PNG의 왼쪽 partial-alpha 경계 RGB 최댓값이 150에서 59로 바뀌는 것을 확인했습니다.

창 배치에는 tray의 physical 좌표와 이전 창의 scale을 섞는 문제가 있었습니다. 실제 `NSStatusItem → button.window → screen`의 frame/visibleFrame을 같은 global logical 좌표로 읽고, logical 창 크기를 사용해 아이콘 중앙 아래 4pt에 배치합니다. 해당 화면 작업영역의 네 방향을 제한하며, 좌표를 얻지 못하면 기존 위치를 유지합니다.

native 객체는 main thread의 유효한 수명 안에서만 읽고 숫자 8개를 동기 복사합니다. pointer를 비동기 경계로 넘기지 않습니다. 클릭 시 anchor는 ready 전에도 보존하고 실제 표시에서 소비하며 숨길 때 지웁니다. 음수 원점, 작은 작업영역, 2x/1x 상하 배치를 회귀 검사했고 집 Mac 실제 패키지 4캡처에서 계산 위치와 ±1px 이내로 일치했습니다. 이 결과가 모든 모니터 조합의 수동 관측을 대신하지는 않습니다.

### Cmd 링크 열기와 알림 결과

Cmd+클릭/Cmd+Enter는 UI 이벤트에서 `background` 의도로 정규화하고 같은 controller/bridge/native 경로를 거쳐 `open -g -- URL`을 요청합니다. 일반 클릭, URL 단독 legacy 호출과 계정 연결 도움말은 foreground 기본값입니다. 기존 blur, 창 유지 설정과 계정 dialog 정책을 강제로 바꾸지 않습니다.

macOS 알림은 PR25에서 권한 조회와 전송을 `UNUserNotificationCenter`로 통일하고 completion 수락/실패/응답 대기를 구분했습니다. **OS 요청 수락과 실제 배너 노출은 다른 결과**입니다. 집중 모드, 시스템 권한과 배너/소리 설정은 별도로 영향을 줍니다. 배너가 보이지 않았다는 제보를 전송 실패로 곧바로 단정하지 않습니다.

## 7. 검증 범위와 실제 설치

| 범위 | 확인한 것 | 이 결과로 주장하지 않는 것 |
| --- | --- | --- |
| 정책 회귀 | 기존 JS와 합성 입력 비교, 업무 36조합, 정규화/규칙/읽음/서버 backoff | 원격 서비스의 모든 실제 응답과 미래 API 호환 |
| provider/서비스 | loopback HTTP/GraphQL, 페이지 상한, 실패 응답, 캐시, 공정 순회, 계정 세대/예약/발행 경합 | 회사 특정 댓글의 과거 대기열 순번 |
| 암호문 | Electron mock-keychain 4 vectors, 실제 Rust 암복호화, 합성 계정 저장/재실행 | 합성 검사에서 실제 키체인 승인을 완료했다는 주장 |
| 최종 패키지 | 실제 WKWebView/native Rust/CLI 15항목, renderer 오류 0, 예상 밖 통신 0, 읽음 mutation 1회, 종료 정리 4/4 | injected opener로 실제 브라우저 탭/포커스까지 검증했다는 주장 |
| 창 | native PNG와 geometry 4캡처, 혼합 배율 순수 회귀 | 모든 실제 디스플레이/전체 화면/공간 전환 조합의 수동 확인 |
| 집 설치 | 전체 bundle 교체, 이전 앱 종료/새 앱 실행, 서명과 바이너리 SHA256, 설치 경로 smoke 재통과 | 집의 계정 0개 결과를 실제 회사 계정 결과로 취급 |
| 회사 설치 | 같은 검증 패키지, 기존 설정/암호화된 토큰/계정 수 보존, 실제 두 계정의 GitLab/Atlassian 동기화 정상, 제보 4개 숨김과 추가 동기화 후 유지 | cold startup 즉시 필터 완료 또는 회사 인증/키체인 데이터를 집으로 복사했다는 주장 |
| OS 알림 | adapter 계약, 실제 OS scheduling 수락, 개인정보 없는 제한된 진단 | 권한/배너/소리/클릭의 모든 수동 관측 완료 |

최종 PR28 기준 JS 270개, Rust 114개, fmt, Clippy all-targets `-D warnings`, 패키징과 `codesign --verify --deep --strict`를 통과했습니다. 실제 패키지 검사는 재연결 실패→성공과 다른 계정 보존, 규칙 초안/합성 composition 이벤트/오류 복구/저장, 읽음, 업무와 상세, CLI 설치, 명령/URL 경계와 창 배치를 포함합니다.

초기 smoke에서는 미읽음 목록에서 제거된 inert 퇴장 애니메이션 복제 링크를 테스트가 선택해 클릭이 위임 영역에 도달하지 않는 실패가 있었습니다. 실제 content 안의 링크를 선택하도록 runner를 고쳤습니다. 명령 기록 파일의 부분 JSON을 읽는 테스트 경쟁 상태도 완료된 newline record만 읽도록 보완했습니다. 이 실패를 성공으로 덮어 적거나 제품 정책을 약하게 바꿔 통과시키지 않았습니다.

새로 테스트를 실행하려면 앱 디렉터리에서 기존 검증 명령을 사용합니다.

```sh
npm test
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run pack:local
npm run smoke
```

패키지 smoke는 별도 임시 프로필과 합성 provider를 사용하고 소유한 앱/소켓/프로필을 종료 시 정리합니다. 일반 앱의 계정과 프로세스를 테스트 정리 대상으로 삼지 않습니다. PR28의 15항목 결과에는 작업별로 확장한 runner의 Cmd/geometry 검사도 포함됩니다. 저장소의 기본 `npm run smoke`만 실행하면 그 확장 검사까지 모두 재실행되는 것은 아니며, Cmd/geometry 정책의 버전 관리된 회귀는 JS/Rust 테스트에 있습니다. 최신 명령과 배포 전제는 [README](../README.md#개발과-검증)와 [DISTRIBUTION.md](../DISTRIBUTION.md)를 확인합니다. 문서만 변경한 경우 앱 재빌드/재설치를 하지 않습니다.

## 8. 성능과 측정 방법

### 확인된 번들 크기

회사 Mac에 보존된 Electron 앱과 최종 Tauri/Rust 앱의 전체 bundle **logical file bytes 합계**를 같은 기준으로 비교했습니다. 이는 압축 ZIP 크기나 파일 시스템 할당 블록, RAM이 아닙니다.

| 항목 | Electron | Tauri/Rust | 판정 |
| --- | ---: | ---: | --- |
| 전체 앱 logical bytes | 273,921,065 | 14,499,154 | 94.71% 감소 |
| 같은 값을 MiB로 환산 | 약 261.23MiB | 약 13.83MiB | 1MiB = 1,048,576 bytes |

감소율은 `(Electron bytes - Tauri bytes) / Electron bytes × 100`입니다. PR22 당시의 약 118MiB는 Node를 동봉한 **중간 앱**의 별도 디스크 사용량 관측이므로 최종 Rust 앱 수치와 섞지 않습니다. 앱 크기 감소만으로 RAM도 같은 비율로 감소하거나 네트워크 동기화가 빨라졌다고 해석하지 않습니다.

### 회사 Mac에서 이전 앱을 다시 실행한 RAM 비교

2026년 11월 2일 같은 회사 Mac에서 보존한 PR20 Electron 앱과 설치된 PR28 Tauri/Rust 앱을 순차 실행했습니다. **본체와 그 앱에 귀속되는 보조 프로세스를 포함한 physical footprint**를 비교했습니다. 다음 값은 각 런타임을 두 번 실행해 상태별로 모은 20개 표본의 중앙값이며, MiB는 1,048,576 bytes입니다.

| 창 상태 | Electron 중앙값 | Tauri/Rust 중앙값 | 감소율 |
| --- | ---: | ---: | ---: |
| 숨김 | 145.96MiB | 97.34MiB | 33.31% |
| 표시 | 160.12MiB | 126.16MiB | 21.21% |

숨김 표본 범위는 Electron 140.36~151.49MiB / Tauri 88.55~101.35MiB, 표시 표본 범위는 Electron 148.22~184.90MiB / Tauri 114.03~152.93MiB였습니다. 이번 조건에서는 두 상태 모두 Tauri가 적었지만, 모든 앱이나 장기 실행에서 같은 비율이 유지된다는 결론은 아닙니다. CPU와 시작 시간은 측정하지 않았습니다.

계산 가능한 [측정 원시 수치 JSON](measurements/runtime-memory-2026-11-02.json)에 80개 표본의 bytes, 실행 후 경과시간, 실행 순서, 프로세스 이름/개수, 알림 수와 계산 결과를 보존했습니다. 업무 본문, 계정 식별자, 인증 정보와 실제 프로필은 포함하지 않습니다.

#### 환경과 절차

1. **환경:** Apple M2 / Mac14,7 / RAM 16GiB / arm64 / macOS 26.7.2. 두 앱의 표시 버전은 같지만 코드가 다르므로 이전 Electron은 PR20 `d5f5835`, Tauri는 PR28 source `c5f6380`로 구분하고 실행 바이너리 SHA256도 원시 수치에 기록했습니다.
2. **프로필:** 정상 Tauri를 잠시 종료하고, 같은 계정 2개와 설정의 기준 JSON을 회사 Mac 안의 private 임시 경로에 각 실행별로 복사했습니다. 복사본의 `desktopNotifications=false`만 바꿔 중복 알림을 막았습니다. 토큰 복호화와 실제 Jira/GitLab 요청은 회사 안에서 수행했으며 회사 프로필/키체인을 다른 Mac으로 옮기지 않았습니다. 합성 fixture는 사용하지 않았습니다.
3. **격리:** Electron은 `NUUASIFY_TEST_USER_DATA`, Tauri는 그 값과 절대경로의 `NUUASIFY_TEST_SCRIPT`를 함께 지정했습니다. 스크립트는 UI를 바꾸지 않는 noop이며 `NUUASIFY_TEST_FIXTURE`는 지정하지 않았습니다. 이 경로는 자동 실행 등록 변경도 막습니다. 단독 환경변수만으로 Tauri 프로필이 분리된다고 가정하지 않습니다.
4. **순서:** `Electron → Tauri → Tauri → Electron`으로 한 번에 하나씩 새 프로필로 실행했습니다. 각 실행에서 40초 대기 후 두 계정의 동기화 정상/오류 없음/서버 대기 없음을 확인했습니다. 명시적으로 hide/show를 요청하고 각각 5초 안정화 뒤 10개 표본을 수집했습니다. 표본마다 수집 후 1초를 기다렸으며 프로세스 조회와 도구 실행 시간은 추가됩니다. 따라서 정확히 1초 주기의 타이머 측정은 아닙니다.
5. **작업량:** 같은 계정/설정, 미읽음 알림 화면, 30초 자동 poll을 유지하고 측정 중 수동 refresh나 읽음 변경은 하지 않았습니다. 실제 feed는 고정 fixture가 아니어서 단계별 표시 알림 544~554개, 미읽음 35~45개였습니다. 첫 Electron/Tauri 쌍은 각 단계의 알림 수와 미읽음 수가 같았습니다. 이는 완전히 고정한 입력의 microbenchmark가 아닙니다.
6. **집계:** LaunchServices로 실행한 앱의 resource/jetsam coalition ID가 모두 일치하고 실행 경로가 해당 bundle 또는 그 집합의 확인된 Apple helper인 프로세스를 선택했습니다. 진단 launcher와 같은 집합이거나 관계없는 프로세스가 섞이면 중단합니다. 표본 전후 PID/경로 집합도 일치해야 수치를 채택했습니다. Electron의 main/renderer/GPU/network helper, Tauri의 host/WebContent/GPU/Networking과 해당 집합의 Metal/Audio helper를 포함했습니다. 모든 시스템 WebKit 프로세스를 합산하거나 PPID=1인 WebKit을 누락하지 않았습니다.
7. **도구:** `footprint -p <main> -p <helper> ... --noCategories -f bytes -j sample.json`의 multi-process `total footprint`를 사용했습니다. RSS 합계와 섞지 않았습니다. coalition 조회는 Apple XNU의 private diagnostic SPI인 `PROC_PIDCOALITIONINFO`를 사용했고 실제 반환 크기 40bytes/두 ID의 nonzero를 확인했습니다. 이는 제품의 의존성이나 안정된 공개 SDK 계약이 아닙니다. [Apple 구조체 정의](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/sys/proc_info_private.h#L63-L68), [부모 coalition 상속 동작](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/osfmk/kern/task.c#L1937-L1945), [WebKit 메모리 도구 안내](https://docs.webkit.org/Infrastructure/MemoryInspection.html)를 근거로 귀속과 한계를 확인했습니다.
8. **복귀:** 각 임시 앱의 전체 종료를 확인한 뒤 프로필을 지우고 설치된 정상 Tauri로 복귀했습니다. 원본 JSON은 측정 앱이 사용하지 않았고 복귀 전 파일 내용이 같았습니다. 복귀 후 기존 설정/암호화된 토큰 보존과 두 계정의 정상 동기화를 확인했습니다.

첫 시도에서는 측정 도구의 helper 허용 경로가 Metal compiler를 빠뜨려 중단됐습니다. 이때 이전 Electron이 완전히 종료되기 전에 임시 로그 폴더를 지워 오류 창이 나타났습니다. 해당 임시 프로세스를 종료하고, 확인된 helper 경로와 종료 확인/정리 순서를 보완한 후 위 네 실행을 완료했습니다. 실패 시도는 집계에서 제외했습니다. 정상 앱이나 원본 계정 파일은 이 오류로 교체하지 않았습니다.

두 실행의 연속 표본은 독립된 20회 실험이 아닙니다. 다른 사용자 앱, 시스템 메모리 압박과 OS 캐시를 통제하거나 초기화하지 않았고, 시작 직후의 서비스 cold cache만 비교했습니다. 장기 cache growth, 스크롤/상세/업무 화면을 계속 사용하는 비용은 별도입니다. 이번 결과는 **당시 Tauri/Electron 패키지의 해당 회사 Mac/조건에서 관측한 RAM 감소**로 해석합니다.

### 추가 RAM/CPU/시작 시간 측정 시 유지할 조건

1. 같은 Mac, OS/Safari 버전, 아키텍처, 앱 버전과 계정 수/설정/가져온 알림 규모를 기록합니다. 앱 식별은 실행 경로와 바이너리 SHA256으로 확인합니다. 서로 다른 소스의 앱을 단순히 같은 `0.12.24`라고 묶지 않습니다.
2. 한 번에 비교 대상 앱 하나만 실행하고 cold start, 첫 동기화, 동기화가 끝난 idle, 창 열기와 수동 refresh를 구분합니다. 일반 프로필의 동시 사용을 피하고 필요한 임시 계정 복사본은 해당 Mac 안에서만 사용합니다. 프로필/키체인을 외부 환경으로 전송하지 않습니다. 외부 API 시간은 네트워크/서버 대기의 영향을 따로 명시합니다.
3. Electron은 main/renderer/GPU/helper 전체를 포함합니다. Tauri도 host만 세지 말고 해당 앱의 WKWebView WebContent/네트워크/GPU 등 보조 프로세스를 식별해 포함합니다. WebKit helper를 단순 PPID만으로 찾지 말고 앱과의 연결을 확인합니다. 식별이 불완전하면 부분 합계라고 표시합니다.
4. RAM의 RSS, physical footprint 등 측정 지표와 단위, 샘플 간격과 횟수를 고정합니다. 공유 페이지가 있는 RSS 합산의 중복 가능성을 기록하고 Activity Monitor 단일 행과 전체 프로세스 합계를 섞지 않습니다.
5. CPU는 같은 시나리오/관측 구간의 전체 프로세스 CPU time 또는 동일 간격 표본을 사용합니다. 시작 시간은 프로세스 생성→native ready와 사용자에게 실제로 보이는 창→상호작용 가능 시점을 구분하고 반복 횟수/중앙값/범위를 남깁니다.
6. 관측 자체가 사용자의 창/포커스/계정 상태를 바꿨는지 기록하고 테스트로 띄운 대상만 정리합니다. 측정되지 않은 빈칸을 프레임워크의 일반적 특성으로 채우지 않습니다.

새 조건의 비교도 이 기준을 기록한 뒤 추가합니다. 이 Tauri 전환 단계에서 확정한 수치는 위 번들 크기와 회사 Mac의 RAM 비교이며 CPU/시작 시간은 미측정입니다. 이후 세 런타임 비교는 [별도 기록](runtime-comparison.md)에 보존합니다.

## 9. 되돌리기와 이후 변경 시 주의점

이번 설치는 교체 전 앱 bundle을 백업하고 기존 앱을 정확히 종료한 뒤 전체 bundle을 교체하는 방식으로 진행했습니다. 설정/계정 경로와 암호문 호환을 유지했으므로 앱 복구를 위해 데이터를 초기화하는 것을 기본 절차로 삼지 않습니다.

되돌리기가 필요하면 다음을 확인합니다.

1. 현재 실행 경로/버전/SHA256과 복구 대상 bundle을 확인하고 해당 앱 프로세스만 종료합니다. 다른 앱이나 이름이 비슷한 프로세스를 일괄 종료하지 않습니다.
2. 같은 identity를 쓰는 검증된 이전 bundle로 전체 앱을 복원합니다. 같은 사용자 프로필을 두 앱이 동시에 쓰지 않도록 합니다.
3. 기존 계정/설정 파일과 키체인은 유지합니다. 키체인 오류를 우회하려고 새 키를 만들거나 ACL/비밀번호를 임의 변경하지 않습니다.
4. 서명, 실제 실행 경로, CLI 연결과 기존 설정을 확인한 뒤 해당 환경 안에서 실계정 동기화를 확인합니다. 이전 앱이 이후에 추가된 설정을 어떻게 처리하는지도 확인합니다.

암호문 fixture 호환과 현재 데이터 보존은 검증했지만, 모든 과거 앱 버전으로의 자동 다운그레이드를 시험한 것은 아닙니다. 예전 Electron 앱이 이후의 모든 설정/규칙 schema를 이해한다고 보장하지 않습니다. 복구 결과는 실제 대상 버전과 환경에서 별도로 확인해야 합니다.

## 10. 남은 한계와 문서 갱신 기준

- RAM은 위 회사 Mac의 두 실행/상태별 20표본 조건에서 측정했습니다. 장기 실행과 다른 작업량, CPU/시작 시간은 미측정이며 번들 크기와 구분합니다.
- 실제 macOS 입력기로 타이핑하는 IME 검증, 브라우저의 Cmd 링크 포커스 전환, 모든 디스플레이/Spaces/전체 화면 조합, VoiceOver와 OS 알림 배너/소리/클릭의 전체 수동 검증은 패키지 합성 검사와 구분합니다.
- 최소 macOS 설정은 12.0이지만 화면에는 Safari 16.4 이상에 해당하는 WebKit 업데이트가 필요합니다. 구형 macOS와 Intel 실기기, 비 macOS 실행은 이 전환의 검증 대상이 아닙니다.
- macOS private API 설정을 유지하고 있습니다. 현재 결과는 ad-hoc 로컬 앱이며 Developer ID 서명/공증이나 스토어 배포를 완료했다는 뜻이 아닙니다. 정식 배포는 별도 절차와 검증이 필요합니다.
- 원격 API의 응답 형식/권한/호출 제한, 본문 조회의 bounded budget과 캐시 때문에 표시가 지연되거나 일부 상세를 얻지 못할 수 있습니다. 기존 본문 보존은 새 본문/권한 제한을 무시하는 정책이 아닙니다.
- 실제 제보 4개의 본문 보완/숨김/추가 동기화 유지 확인은 [댓글 템플릿 기록](#댓글-템플릿-패턴-이전에-본문-도착-경로)에 조건과 함께 남겼습니다. 이후 cold cache나 더 큰 대기열에서 검증 범위가 넓어지면 조건과 결과를 추가합니다. 업무 본문/계정/인증 정보는 공개 문서나 캡처에 추가하지 않습니다.

확인된 동작은 PR/커밋과 검증 조건을 함께 남기고, 추정은 원인 후보로 표현하며, 실행하지 않은 항목은 미검증으로 유지합니다. 앞으로도 프레임워크 이름이나 테스트 통과만으로 전체 설계/실행 검증이 끝났다고 보고하지 않습니다.
