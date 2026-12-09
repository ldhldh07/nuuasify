# Rust 코어와 Swift 네이티브 UI 전환 기록

기존 화면을 유지하기 위한 후속 보정은 [Swift UI 동등성 기록](native-ui-parity.md)에 별도로 정리합니다. 아래 최초 전환 수치와 당시 화면을 후속 수정의 현재 결과로 해석하지 않습니다.

Electron 시절부터 세 패키지를 같은 HOME 합성 입력으로 새로 비교한 결과와 후속 규칙 캐시는 [세 런타임 비교](runtime-comparison.md)에 기록합니다. 아래 각 시점의 측정은 당시 조건을 그대로 보존합니다.

## 현재 상태

2026-12-09 회사 Mac에 [PR87](https://github.com/ldhldh07/nuuasify/pull/87)의 main `cd52dd7`로 만든 SwiftUI/AppKit + Rust 앱 `0.12.24`를 설치했습니다. 기존 Atlassian·GitLab·Figma 계정과 Figma 파일 설정을 유지했고, 새 프로세스에서 세 계정의 동기화 완료와 오류 없음을 확인했습니다.

- 토큰 변경은 합성 계정의 패키지 앱에서 열기·취소와 암호화 저장을 확인했습니다. 실계정 토큰 변경은 미확인입니다. [PR87 검사 결과](https://github.com/ldhldh07/nuuasify/pull/87/checks)
- 현재 기능과 설정은 [앱 사용법](../README.md), 최근 화면 변경은 [인박스와 계정 화면 기록](native-ui-parity.md#최근-인박스와-계정-화면)에서 확인합니다. 아래 자원 측정은 해당 시점의 패키지 기준입니다.

### PR37 설치 기록 (2026-11-03)

당시 회사에서 확인한 앱은 SwiftUI/AppKit + Rust 버전 `0.12.24`입니다. 설치 후 GitLab과 Atlassian 두 계정의 새 동기화 완료·오류 없음·온라인 상태와 기존 계정/설정 보존을 확인했습니다. 이전 앱 백업도 해당 회사 Mac 안에 유지했습니다. 회사 계정/키체인 데이터를 집 Mac으로 옮기지 않았습니다.

| 식별 / 경계 | 확인 내용 |
| --- | --- |
| 설치 소스 | [PR37](https://github.com/ldhldh07/nuuasify/pull/37), source `145c0f732b51975eca3d5988c38738dee0846268`, squash main `2e161df24bd09300bceb3627005856bd274a8c0e` |
| 바이너리 식별 | SHA256 `02fc5139aebc74fc44615ca7010bb76d1c9de0512dd5cadbd7af4c8ed5196be4`. 빌드 입력 97개와 source hash, squash tree 일치 확인 |
| 현재 실행/빌드 | `pack:native` → `native/build/nuuasify.app`. SwiftUI/AppKit + Rust staticlib, WebView/Node/Electron 동봉 없음 |
| 보존한 비교 경로 | `start`, `pack:local`, `smoke`, `release`는 Tauri 명령. Swift용 명령으로 변경하지 않음 |
| 현재 메뉴바 | 미읽음 0은 기본, 1개 이상은 작은 빨간 점. 20×18pt, 정상 tooltip/AX에 실제 개수 유지 |
| 로컬 회귀 / 패키지 | JavaScript 270, Swift 상태·정책 371개와 bridge, warnings-as-errors typecheck, native pack/strict codesign pass |
| 실제 합성 smoke | 27캡처/트레이 8상태/실제 AX press 6개/CLI·cipher·provider pass, 예상 외 네트워크 0, 소유 앱·소켓·프로필 정리 |
| 회사 설치 확인 | 전송/실행 파일 hash·strict codesign 확인, 기존 프로세스 종료 후 교체. 새 앱의 두 계정 sync와 계정·설정 객체 일치 |
| 배포 | 현재 Swift 검증본은 ad-hoc 서명. 버전 0.12.24 유지, DMG/Developer ID/공증 릴리스 아님 |

PR37의 [명명 검사](https://github.com/ldhldh07/nuuasify/actions/runs/41571987604/job/125706783878), [구문·JS 테스트](https://github.com/ldhldh07/nuuasify/actions/runs/41571987588/job/125706784344), [macOS 양 호스트 빌드·Rust/Swift 검사](https://github.com/ldhldh07/nuuasify/actions/runs/41571987588/job/125706783993)는 모두 통과했습니다. CI 통과, 합성 GUI 검사와 회사 실계정 동기화는 각각의 확인 범위입니다.

### UI 복원 이후의 변경

| 단계 | 근거 | 결과 |
| --- | --- | --- |
| 기존 UI 복원 | [PR31](https://github.com/ldhldh07/nuuasify/pull/31) | 기본 SwiftUI 외형 대신 기존 500×400 화면과 정보 밀도 복원 |
| 규칙 캐시 / 세 런타임 비교 | [PR32](https://github.com/ldhldh07/nuuasify/pull/32) | 컴파일 규칙 한 세트 cache, 보존한 세 패키지의 동일 조건 측정 |
| 업무 분류별 접기 | [PR33](https://github.com/ldhldh07/nuuasify/pull/33) | 제목/건수 유지, 세션 내 접힘 보존 |
| UI 책임 정리 | [PR34](https://github.com/ldhldh07/nuuasify/pull/34) | 기능 상태·순수 정책·실행·View 수명 분리 |
| 빨간 배지 복구 | [PR35](https://github.com/ldhldh07/nuuasify/pull/35) | 일반 숫자 대신 원본 빨간 숫자/9+ 이미지 복원. 이후 PR37 사용자 요청으로 숫자는 제거 |
| 기능 보존 감사와 복구 | [PR36](https://github.com/ldhldh07/nuuasify/pull/36) / `14c838f` | PR35까지 83개 이력 대조, 읽음 퇴장/공유 intent/키보드/스크롤/창/요청 freshness 등 복구 |
| 작은 빨간 점과 폭 축소 | [PR37](https://github.com/ldhldh07/nuuasify/pull/37) | 원본 심볼·점 픽셀 유지, 투명 여백 제거. 집 Mac 실제 버튼 40→36pt(10%) |

이 숫자와 과거 RAM/번들 수치는 서로 다른 검증입니다. PR37의 변경 뒤 세 호스트 메모리를 재측정하지 않았습니다. [세 런타임 비교](runtime-comparison.md)의 PR31 보존본 결과를 현재 설치 바이너리의 메모리 측정으로 표현하지 않습니다.

회사 메뉴바 GUI 재촬영, 물리 키보드/IME/VoiceOver 전수 탐색, 실제 다중 모니터, macOS 12 실기기, Swift 정식 공증 배포와 실계정 장시간 안정성은 이번 설치로 완료됐다고 주장하지 않습니다. OS 알림 권한·배너·소리의 수동 확인도 별도입니다. `review_submitted`는 이벤트 종류만 표시하며 과거 리뷰의 승인/수정 요청 결과 추가는 아직 구현하지 않았습니다.

## 최초 전환의 범위

2026년 11월 2일, 버전 `0.12.24`의 SwiftUI/AppKit 병렬 실행 경로를 기록합니다. 출발점은 Tauri 마이그레이션 문서를 정리한 main [`37792b2`](https://github.com/ldhldh07/nuuasify/commit/37792b218c5badf2f4fd2cf5d4838b4ddf46f806)입니다. Electron에서 Tauri로 전환한 이력과 당시 회사 Mac 검증은 [이전 기록](tauri-migration.md)에 보존합니다.

이번 변경은 기존 Rust 서비스에 SwiftUI 화면과 AppKit 메뉴바 호스트를 연결합니다. 네이티브 패키지는 웹 화면, Tauri/Wry, WKWebView, Node, Electron을 동봉하거나 실행하지 않습니다. OS가 제공하는 SwiftUI/AppKit과 기존 Rust 코어를 사용합니다. 기본 `start`, `pack`, `pack:local`, `dist` 경로는 Tauri로 유지하며 네이티브 패키지는 별도 명령으로 검증합니다. 이 최초 전환 단계에는 회사 앱을 교체하지 않았습니다. 이후 설치 확인은 위 현재 상태에 별도로 기록합니다.

## 목적과 진행 순서

메뉴바 앱이 대기 중이거나 작은 목록을 표시할 때의 메모리 비용과 앱 용량을 줄이는 것이 목적입니다. 이미 Rust로 옮긴 계정, provider, 규칙, 업무, CLI를 다시 작성하지 않고 화면과 OS 연결만 교체했습니다. 프레임워크 이름만으로 성능 개선을 단정하지 않으며, 같은 Mac과 합성 입력에서 패키지 전체를 비교합니다.

계획과 구현 순서는 다음과 같습니다.

1. 설치된 Tauri 앱을 별도로 보존하고 바이너리 해시와 번들 바이트를 기록합니다.
2. 기존 Rust 소스를 호스트와 분리해 `staticlib`로 빌드하고 C ABI를 만듭니다.
3. AppKit 창/메뉴바와 SwiftUI 인박스를 연결한 뒤 업무, 계정, 설정과 규칙 편집을 옮깁니다.
4. CLI, 저장/암호화 identity, OS 이벤트와 종료 시점을 검증합니다.
5. 독립 구조 리뷰와 회귀 검사를 거쳐 실제 패키지 합성 스모크와 자원 측정을 수행합니다.
6. 회사 실계정, 권한과 입력/접근성 확인을 별도로 수행한 뒤 기본 실행 경로와 설치 전환을 판단합니다.

계획 당시 메모리 20%, 번들 10% 감소는 목표였으며 보장값이 아닙니다. 기존 웹 UI와 Tauri 빌드는 회사 검증 전에 제거하지 않습니다. 버전 증가와 DMG 릴리스도 이번 작업에 포함하지 않습니다.

## 책임과 데이터 흐름

```mermaid
flowchart TD
  Input[사용자 입력] --> View[SwiftUI 선언적 View]
  View --> Features[Inbox / Work / Settings / Rules 기능 상태와 동작]
  Store[AppStore 앱 조합과 탐색] --> Features
  Features --> Operations[NativeOperations 요청 실행과 피드백]
  Operations --> Bridge[CoreBridge 비동기 C ABI]
  Bridge --> Runtime[Rust Runtime]
  Runtime --> Service[NativeService]
  Service --> Policy[순수 정규화와 규칙 및 업무 정책]
  Service --> Provider[기존 HTTP provider와 상세 캐시]
  Provider --> Remote[Jira / Confluence / GitLab]
  Service --> Storage[AccountStore와 Cipher]
  Storage --> Disk[계정 JSON과 macOS Keychain]
  Service --> Events[순서 있는 snapshot 이벤트]
  Events --> Bridge
  Bridge --> Store
  Store --> Session[NativeSession 서버 snapshot과 데모]
  Session --> Features
  Features --> Derived[순수 정책과 표시 모델]
  Derived --> View
  Host[AppKit 호스트와 NativeSystem] --> Bridge
  Host --> OS[메뉴바 / 창 / 외부 링크 / OS 알림]
  CLI[동일 실행 파일의 Rust CLI] --> Socket[사용자 전용 Unix 소켓]
  Socket --> Runtime
```

| 위치 | 소유하는 책임 |
| --- | --- |
| [`native/sources/app/App.swift`](../native/sources/app/App.swift) | 프로세스 진입점, CLI/storage/install-cli 분기와 앱 delegate 연결 |
| [`native/sources/platform/NativeHost.swift`](../native/sources/platform/NativeHost.swift) | AppKit 패널/메뉴바, 표시와 포커스, 창 위치, 종료와 합성 실행 경계 |
| [`native/sources/platform/NativeSystem.swift`](../native/sources/platform/NativeSystem.swift) | HTTPS 외부 링크, OS 알림, 절전/잠금 해제, 로그인 항목 |
| [`native/sources/runtime/CoreBridge.swift`](../native/sources/runtime/CoreBridge.swift) | Rust handle, 문자열 소유권, 작업 실행기, 이벤트 수신과 종료 |
| [`native/sources/app/AppStore.swift`](../native/sources/app/AppStore.swift) | 기능 조합, 공유 검색/페이지 탐색, 초기 hydration과 순서 있는 이벤트 배분 |
| [`native/sources/app/NativeSession.swift`](../native/sources/app/NativeSession.swift) | 실제 서버 snapshot, 공유 읽음 intent, 독립된 데모 데이터와 계정 generation |
| [`native/sources/features/inbox/InboxStore.swift`](../native/sources/features/inbox/InboxStore.swift) | 알림 필터/펼침/포커스, 공유 읽음 intent를 적용하는 직렬 요청 큐 |
| [`native/sources/features/work/WorkStore.swift`](../native/sources/features/work/WorkStore.swift) | 업무 조회/보기/접힘, 최신 board 보호, 상세 조회와 최근 25개 캐시 |
| [`native/sources/features/settings/SettingsStore.swift`](../native/sources/features/settings/SettingsStore.swift), [`CommentRulesStore.swift`](../native/sources/features/settings/CommentRulesStore.swift) | 설정 실행 절차, 규칙 편집 세션과 저장/미리보기 |
| [`native/sources/features/accounts/AccountConnectionStore.swift`](../native/sources/features/accounts/AccountConnectionStore.swift) | 대화상자 수명의 연결 제출/비밀 입력, 토큰 발급 URL과 credentials 변환 |
| [`native/sources/app/NativeOperations.swift`](../native/sources/app/NativeOperations.swift) | 요청 중복 방지, 진행/오류/메시지와 타이머 수명. 허용 정책은 실행하지 않음 |
| [`AppPage`](../native/sources/app/AppPage.swift), [`공유 계정 모델`](../native/sources/shared/models/ConnectedAccount.swift), [`인박스 모델`](../native/sources/features/inbox/InboxModels.swift), [`업무 카드`](../native/sources/features/work/WorkCard.swift), [`규칙 초안`](../native/sources/features/settings/CommentRuleDraft.swift), [`JSONValue`](../native/sources/runtime/JSONValue.swift) | 각 소유권에 둔 표시 모델과 Rust JSON 전송 경계 |
| [`native/sources/features/inbox/InboxPolicy.swift`](../native/sources/features/inbox/InboxPolicy.swift), [`InboxPresentation.swift`](../native/sources/features/inbox/InboxPresentation.swift), [`WorkPresentation.swift`](../native/sources/features/work/WorkPresentation.swift), [`SettingsPolicy.swift`](../native/sources/features/settings/SettingsPolicy.swift) | I/O 없는 열기/묶음/키보드/읽음 배치/업무 표시/설정 선행 조건 판단 |
| [`RootView`](../native/sources/app/RootView.swift), [`InboxViews`](../native/sources/features/inbox/InboxViews.swift), [`공유 피드백`](../native/sources/shared/ui/FeedbackViews.swift), [`WorkViews.swift`](../native/sources/features/work/WorkViews.swift), [`SettingsViews.swift`](../native/sources/features/settings/SettingsViews.swift), [`AccountViews.swift`](../native/sources/features/accounts/AccountViews.swift) | 네이티브 컨트롤 조합과 이벤트 전달. provider 조회나 규칙 실행을 소유하지 않음 |
| [`src-tauri/src/lib.rs`](../src-tauri/src/lib.rs), [`ffi.rs`](../src-tauri/src/ffi.rs) | 호스트 독립 Rust 모듈과 C ABI 진입점 |
| [`runtime/mod.rs`](../src-tauri/src/runtime/mod.rs), [`native_service.rs`](../src-tauri/src/native_service.rs) | 기존 UI/CLI 명령 조합, 서버 상태와 서비스 수명 |
| [`control.rs`](../src-tauri/src/control.rs) | CLI 소켓, 프로필 독점 lease와 종료 중 소유권 |

Tauri 호스트도 동일한 Rust 서비스 소스와 정책을 계속 사용합니다. Tauri가 새 C ABI를 통해 실행하도록 다시 작성한 것은 아닙니다. `native-core` 빌드는 `--no-default-features --features native-core`를 사용하고, Tauri 호스트와 플러그인은 선택적인 `tauri-host` feature에 남겨 둡니다. Rust 코어의 HTTP/암호화 의존성은 유지하며 별도 Node sidecar는 없습니다.

### 소스 디렉터리 소유권 (2026-11-03)

`native/sources/app`은 앱 조립과 공유 세션, `features/{inbox,work,settings,accounts}`는 각 기능의 모델·정책·상태·화면을 소유합니다. `shared`에는 실제 여러 기능에서 쓰는 모델·날짜 표현·컨트롤만 두고, macOS 연동은 `platform`, Rust C ABI와 JSON 전송은 `runtime`에 둡니다. 기존 `Models.swift`와 `Views.swift`의 선언 본문은 그대로 각 소유권으로 분리했습니다. 알림 화면에서 쓰는 `FiltersView`는 인박스 기능에, 두 화면이 쓰는 `AccountErrorView`는 계정 기능에 둡니다. 공용 스크롤 컨트롤은 실제 타입명에 맞춰 `NativeScrollView.swift`로 이름을 맞췄습니다.

테스트도 `native/tests` 아래 같은 소유권으로 묶습니다. 프로덕션 패키징은 `native/sources`만 재귀 수집하고 테스트별 독립 컴파일 대상은 테스트 스크립트에서 명시합니다. 단일 Swift 모듈과 기존 C ABI는 유지하므로 폴더만으로 접근 제어를 강제하거나 새 프레임워크를 도입한 것은 아닙니다. 폴더 정리로 메모리나 실행 속도가 줄었다고 주장하지 않습니다. 전체 구조는 [README](../README.md#아키텍처와-코드-위치)에 있습니다.

Rust는 기존 `providers::{diagnostics, work}`와 `runtime::tests`의 부모·자식을 각각 `providers/`, `runtime/`에 모아 `#[path]` 우회를 없앴습니다. 다른 Rust 파일을 임의의 새 계층으로 감싸지 않았으며 Swift·Tauri가 쓰는 crate 경계와 명령은 동일합니다.

현재 CI는 Node 계약 테스트와 Rust `native-core` test/clippy, Swift 테스트·패키징·서명·번들 경계·CLI를 검증합니다. Tauri 패키징을 위한 UI 준비 단계, 기본 `tauri-host` 구성의 중복 검사와 Tauri 앱 빌드는 CI에서 제거했습니다. 과거 PR의 양 호스트 CI 기록은 당시 증거로 유지하며, 보존된 Tauri 비교 경로는 필요할 때 로컬에서 명시적으로 실행합니다.

### 서버 상태, 화면 상태와 순수 계산

서버 snapshot의 소유자는 Rust입니다. Swift의 초기 `state` 조회는 `snapshotRevision`이 바뀌지 않았을 때만 적용합니다. 조회 중 새 이벤트가 먼저 도착하면 오래된 초기 결과는 버립니다. 초기화 이후에는 순서 있는 `changed`/`work-changed` 이벤트가 서버 상태를 갱신합니다. 명령의 늦은 반환값으로 snapshot을 다시 덮어쓰지 않습니다.

Swift가 소유하는 것은 현재 화면, 검색/필터, 펼친 항목, 포커스, 진행/오류와 입력 초안입니다. 알림 필터, 미읽음 수와 표시용 카드 등은 현재 상태에서 계산합니다. 별도 effect로 같은 값을 다시 저장하지 않습니다. `ConnectedAccount`, `InboxNotification`, `WorkCard`, `CommentRuleDraft`처럼 의미 있는 이름을 사용하고 원격 상세와 기존 명령 경계에는 `JSONValue`를 유지합니다. 전체 원격 JSON을 정적 타입으로 바꿨다는 뜻은 아닙니다.

읽음 intent는 `NativeSession`이 인박스와 업무에 공유하며 `InboxStore`가 원격 요청을 큐로 직렬화합니다. 계정/업무 조회에는 generation을 두어 계정 변경이나 새 요청 이후의 오래된 결과를 무시합니다. 규칙 초안은 store가 소유하며 수정 가능한 규칙 ID와 별도의 안정된 UUID를 사용합니다. 갱신과 화면 이동이 초안을 다시 만들지 않게 했습니다. 계정 토큰 입력은 대화상자 안에서만 유지하고 제출/닫기 시 비웁니다.

상세 context는 Swift에서도 최근 25개로 제한합니다. 성공한 업무/상세는 UI에서도 2분간 재사용하고 상세 실패는 10초간 자동 재시도를 쉽니다. 수동 새로고침은 UI TTL을 건너뛰어 기존 Rust 캐시/서버 backoff를 따르며 펼친 상세는 최대 4병렬 FIFO로 재확인합니다. 계정 집합이 바뀌면 관련 상세와 오류/펼침 상태를 비웁니다. UI와 Rust 캐시의 목적과 수명을 분리했습니다.

### UI 책임 정리 (2026-11-03)

Swift 전환 당시 하나였던 AppStore의 상태/동작을 기능별로 나눴습니다. View는 컨트롤 구성과 Binding, 의미 있는 동작 전달을 담당합니다. 포커스, hover, 확인창과 스크롤은 표현 수명에 남깁니다. 권한 요청/설정 저장 순서, 규칙 편집 절차, credentials 구성과 제출, 데모 링크 차단, 업무 상세 요청 절차는 View에서 실행하지 않습니다. 이 변경은 레이아웃, 글꼴, 문구나 서버 필터 정책을 변경하기 위한 작업이 아닙니다.

정책은 입력을 받아 판단/표시 모델을 반환하고, 기능 소유자가 결과에 따라 상태와 I/O를 수행합니다. 예를 들어 `SettingUpdatePlan`은 알림 권한 선행 여부를 결정하고 `SettingsStore`가 권한 성공 후 저장합니다. `notificationOpenDecision`은 샘플/열기/링크 없음으로 구분하며, `InboxStore`는 실제 링크 열기 성공 후 최신 설정의 읽음 정책을 적용합니다. 읽음 배치의 계정/1000개 제한은 순수 계산이고, 직렬 큐/실패 복구/ordered snapshot 확인은 실행 책임입니다. Rust의 provider/템플릿/주체 필터 정책을 Swift에 복제하지 않습니다.

검색어는 `NativeNavigation` 하나를 인박스와 업무가 공유합니다. 규칙 초안은 `CommentRulesStore` 수명이므로 화면 이동/폴링에도 유지되고 최초 편집 때만 원본에서 만듭니다. 연결 토큰은 `AccountConnectionStore`를 대화상자가 소유하여 제출 성공/실패와 닫기 시 비웁니다. `AppStore`는 앱 chrome에 필요한 세션/진행/알림/업무 변경을 전달하고, 설정 화면은 설정과 규칙 소유자를 직접 관찰합니다. 구독은 약한 참조와 소유자 수명에 묶으며 파생 목록을 동기화용 상태로 다시 저장하지 않습니다.

검증은 기존 118개 상태/모델 회귀를 새 소유자에 연결해 유지하고, 원본에서 설정/규칙 요청 16개를 먼저 확인한 뒤 기능별 권한·초안·비밀 입력·동시 요청 회귀를 추가했습니다. 수치상 메모리 감소나 성능 향상은 이 구조 정리만으로 주장하지 않습니다. 패키지 합성 실행과 캡처는 실제 회사 계정, 물리 키보드/VoiceOver 검증을 대신하지 않습니다.

### 목록 수명과 지연 생성

첫 501개 알림 예비 측정에서는 SwiftUI 쪽 메모리가 더 크게 나왔습니다. 바깥에 `LazyVStack`이 있어도 내부 `DisclosureGroup`에서 모든 알림 행을 구성하면 개별 행은 지연 생성되지 않았습니다. 날짜 정렬의 비교 함수도 반복해서 formatter를 만들었습니다.

이를 순수 `inboxRows` 표시 모델과 하나의 `LazyVStack` 직속 행으로 바꿨습니다. 제품/계정/묶음 헤더와 알림 행을 평탄화하며, 접힌 자식은 표시 모델에서 제외합니다. 펼침 상태는 기존 Store가 소유하고 서버 snapshot이나 표시 행을 새 mutable state로 복제하지 않습니다. 날짜는 항목당 한 번 파싱하고 값 형태의 Foundation format style로 표시합니다. 별도 전역 캐시는 추가하지 않았습니다.

독립 리뷰에서는 키보드 탐색이 원래 알림 배열을 순회해 접힌 행을 열 수 있는 불일치도 찾았습니다. 렌더링과 키보드가 같은 `inboxRows` 투영을 사용하도록 맞췄습니다. 접힘/펼침, 계정 분리, 안정 ID, 500행, 시간대와 숨은 행의 Enter/E/J 동작을 회귀 검사합니다. 이 변경 뒤의 최종 패키지로만 아래 반복 비교를 수행합니다.

## C ABI, 스레드와 수명

공개 계약은 [`nuuasify_core.h`](../native/include/nuuasify_core.h)에 있습니다.

| 함수 | 계약 |
| --- | --- |
| `nuuasify_core_open(config_json)` | Runtime을 열고 양의 handle을 JSON 응답으로 반환 |
| `nuuasify_core_request(handle, method, args_json)` | 기존 Runtime 명령 호출. 인수는 0개 또는 1개의 JSON 배열 |
| `nuuasify_core_poll(handle)` | 대기 이벤트 배열을 비우며 반환 |
| `nuuasify_core_close(handle)` | handle 무효화, 서비스 종료와 대기 native 작업 실패 처리 |
| `nuuasify_core_string_free(pointer)` | Rust가 반환한 문자열을 정확히 한 번 해제 |
| `nuuasify_core_cli(argc, argv)` | 기존 CLI/storage/install-cli의 출력과 종료 코드 계약 실행 |

입력은 호출 동안 빌린 NUL 종료 UTF-8 문자열입니다. 반환 문자열은 Rust 소유이며 Swift가 `defer`에서 해제합니다. Swift가 만든 메모리를 Rust 해제 함수에 전달하지 않습니다. 응답은 `{ok:true,result:...}` 또는 `{ok:false,error:...}`입니다. Rust panic은 경계에서 잡지만 잘못된 C 포인터까지 안전하게 만들어 주지는 않습니다. 입력은 최대 4MiB, 열린 handle은 최대 16개로 제한합니다.

`open`/`request`는 네트워크나 키체인에서 기다릴 수 있어 UI 스레드에서 실행하지 않습니다. 일반 요청은 최대 8개가 독립적으로 진행합니다. 느린 상세 조회 하나가 읽음/상태 조회를 모두 막는 전역 직렬 큐를 없앴습니다. 반면 `show`, `window-active`, `inbox-selected`, `ready`는 별도 직렬 실행기로 표시 의도 순서를 보존합니다.

이벤트 polling은 별도 큐에서 150ms마다 수행합니다. 외부 링크처럼 Rust가 호스트의 응답을 기다리는 `native-request`는 `native-result`로 완료합니다. 이 응답은 일반 8개 슬롯을 거치지 않아 모든 슬롯이 호스트 응답을 기다리는 교착을 방지합니다. 이벤트 큐는 256개 상한을 두고 전체 snapshot을 합치되 진행 중인 native 요청 프레임은 보존합니다.

close는 Swift handle을 먼저 무효화하고 이벤트 timer를 취소한 뒤 Rust 종료를 백그라운드에서 수행합니다. 이미 시작한 Rust 호출은 `Arc` 소유권으로 메모리를 유지하며 완료할 수 있습니다. Swift는 close 이후 그 결과를 화면에 전달하지 않습니다. 앱 종료 시에는 MainActor를 막지 않고 종료 완료를 기다립니다. 실제 패키지 검사에서 AppKit의 `.terminateLater` 모달 루프가 Swift `Task`와 main dispatch queue를 처리하지 않아 종료가 멈추는 문제를 재현했습니다. Rust 종료는 백그라운드에서 수행하고, 완료 응답은 AppKit 모달 루프를 포함한 main run-loop mode에 예약하도록 고쳤습니다. Rust가 없는 최소 재현과 동일 scheduler를 사용하는 종료 회귀를 함께 확인합니다.

### 종료, 저장과 프로필 독점

종료 직전 시작된 계정 추가/프로필 갱신이나 백그라운드 polling이 새 프로세스의 설정을 덮어쓸 수 있는 경쟁을 별도로 재현했습니다. handle 제거만으로 이미 실행 중인 서비스의 파일 쓰기를 막을 수 없었습니다.

수정 후 저장 mutator와 `stop`은 같은 `persistence` gate를 사용합니다. 중지된 서비스는 다시 시작하거나 파일을 저장할 수 없습니다. 프로필의 `control.lock`에는 nonblocking `flock`을 유지하고, 실행 중 Runtime 호출이 남아 있는 동안 server/lease 소유권을 보존합니다. 파일 owner/mode/link/inode와 symlink 경계를 검사합니다. 같은 프로필의 새 Runtime은 기존 실행 중 호출이 끝나기 전에는 열리지 않을 수 있습니다. 백그라운드 작업만 남아 있는 경우에도 중지 후 파일 저장은 차단합니다.

회귀 검사는 계정 추가 요청을 지연시킨 경우와 polling만 지연시킨 경우를 각각 재현하여 이전 서비스가 새 설정을 덮어쓰지 않는지 확인합니다. 이는 새로운 프로세스를 강제로 종료하거나 다른 앱의 프로필을 정리하는 방식으로 해결하지 않았습니다.

## 템플릿과 주체 필터를 알림 전송 전에 적용

기존 댓글 보강은 조회 예산과 백오프 때문에 본문 없는 Jira 알림을 반환할 수 있었습니다. 서비스가 알림 ID만으로 새 항목을 판단해 원문을 먼저 표시하고 OS 알림을 보낸 뒤, 다음 조회에서 본문의 실제 주체가 확인되면 필터링되어 사라졌습니다. 단순히 첫 발송을 생략하면 ID가 이미 처리된 것으로 남아 나중에 허용된 알림도 보내지 못하는 문제가 있습니다.

본문 조회가 가능한 Jira 댓글이고 자동 댓글 규칙이 활성화된 경우, 본문이 확정될 때까지 목록과 OS 후보 모두 보류합니다. 새 미읽음 항목의 대기 identity는 알림 ID와 댓글 참조를 함께 사용하며 현재 feed 범위에서만 보관합니다. 본문 확정 후 현재 설정과 읽음 상태로 템플릿/주체 필터를 계산하고, 허용된 새 알림만 한 번 보냅니다. 초기 동기화와 과거 페이지를 새 알림으로 재생하지 않으며, 읽음·제거·계정 세대 변경으로 무효화된 후보는 전송하지 않습니다. 원본 알림을 숨기기 위해 원격 읽음이나 삭제를 수행하지 않습니다.

권한 오류의 2분 negative cache는 실제 빈 본문과 구분하는 `commentTextUnavailable` 메타데이터를 유지합니다. 조회 실패를 빈 본문으로 확정하여 알림을 보내지 않습니다. 이후 조회 성공은 이 표시를 해제하며, 실제로 조회한 빈 본문은 정상적인 최종 결과로 취급합니다. 서버 대기와 오류 백오프를 우회하지 않습니다.

### 분류를 기다리는 시간을 줄이는 방식

전체 피드 수신과 댓글 본문 보강을 분리합니다. 피드를 먼저 commit/publish하고 알림 flight를 해제한 뒤, 기존 계정 작업자가 본문을 순차 조회합니다. 한 건이 성공할 때마다 현재 알림 identity에 본문 필드만 병합하여 표시합니다. 첫 댓글이 뒤의 느린 7건을 기다리지 않으며, 본문 HTTP가 진행 중이어도 읽음/context 요청이 알림 flight에 막히지 않습니다.

전체 피드의 30초 주기는 유지합니다. 기본 댓글 pass는 최대 8요청이고, 현재 미확정 댓글이 남으면 전체 피드/변경 이력을 다시 요청하지 않는 후속 pass를 한 번만 수행합니다. 후속도 최대 8요청이며 한 주기 총합은 최대 16요청입니다. 새 미읽음 대기 항목을 우선하되 순환 커서에도 자리를 남겨 기존 기록을 굶기지 않습니다. 계정별 댓글 소유권을 공유하여 폴링·수동 갱신·이전 알림 조회가 댓글 HTTP를 중복 실행하지 않게 합니다. 새 상시 scheduler나 요청 병렬화는 추가하지 않았습니다.

본문의 개별 확정은 UI에 바로 반영하고 OS는 한 주기 최대 두 묶음으로 제한합니다. 일반 알림이 없으면 첫 허용 댓글을 빠르게 알리고 나머지를 마지막 digest로 합칩니다. 일반 알림이 첫 묶음으로 이미 나간 경우 댓글은 마지막 digest에 합칩니다. 마지막 전송 직전에도 현재 읽음, 계정 세대, 온라인/종료 상태와 규칙을 다시 확인합니다. 이 묶음 정책 때문에 모든 댓글이 각각 즉시 배너가 되는 것은 아닙니다.

요청당 제한은 3초이며 16건이 모두 느리면 수동 갱신 응답은 본문 작업에만 최대 약 48초를 쓸 수 있습니다. UI 이벤트와 읽음 처리는 먼저 진행합니다. `Retry-After`, 최소 60초 오류 대기와 120초 권한 실패 캐시를 그대로 지키므로 전체 지연을 3초 이하로 보장하지 않습니다. 큰 초기 대기열은 이후 주기에 계속 처리합니다. 실계정 API 지연 분포를 이번 합성 회귀로 측정했다고 주장하지 않습니다.

## 호환성과 네이티브 동작

| 계약 | 네이티브 경로 |
| --- | --- |
| 앱 identity | `nuuasify`, bundle ID `com.doohyun.nudge` 유지 |
| 데이터/암호화 | 데이터 디렉터리 `nuuasify`, `encryptionAppName: Nudge`, 기존 safeStorage 호환 암호문과 키체인 identity 유지 |
| 서비스 정책 | 기존 provider, 정규화, 본문 보강/공정성, 자동 댓글/주체 필터, 읽음/재시도/서버 대기와 업무 모델 재사용 |
| CLI | 같은 앱 실행 파일에서 Rust CLI 실행, 기존 사용자 전용 소켓과 동봉 설치 스크립트 유지 |
| 창 | AppKit 패널에 SwiftUI를 호스팅하고 메뉴바 기준 좌표와 화면 visible frame으로 배치 |
| 링크 | HTTPS URL 검증 후 OS opener 결과를 기다림. Cmd 열기는 창을 유지하며 백그라운드 열기 의도 전달 |
| OS 연결 | UserNotifications, 절전/잠금 해제 이벤트, macOS 13 이상 로그인 항목과 macOS 12 fallback |
| 최소 OS | 빌드 deployment target macOS 12.0. 해당 OS 실기기 실행 검증과는 구분 |

Swift의 프로세스 종료는 Rust 표준 출력의 자동 정리를 거치지 않습니다. 특히 줄바꿈 없는 storage JSON이 빈 출력으로 사라지는 문제를 실제 CLI 경계에서 확인하여 반환 전에 Rust stdout/stderr를 명시적으로 flush했습니다. UI가 실행된다는 사실만으로 CLI 호환성을 판단하지 않았습니다.

네이티브 컨트롤은 `Button`, `Picker`, `Toggle`, `SecureField`, `TextEditor`, `DisclosureGroup`, sheet와 alert를 사용합니다. 키보드 모니터는 텍스트 편집 중 입력을 가로채지 않고 수명 종료 시 해제합니다. 명시적인 접근성 레이블을 제공합니다. 이 구조 확인은 실제 VoiceOver 탐색이나 한국어 IME 입력 검증을 대체하지 않습니다.

## 리뷰에서 찾은 계약 차이와 수정

| 발견한 문제 | 수정과 확인 범위 |
| --- | --- |
| Swift 업무 상세가 기대한 timeline/partial과 Rust 원본 context 응답의 모양이 다름 | Runtime `full-context`를 기존 순수 presenter로 연결. raw JSON을 View에서 임의 재해석하지 않음 |
| OS 알림을 눌렀을 때 대상을 읽음 처리하여 미읽음 목록에서 사라짐 | 이동은 읽음 변경 없이 원래 행을 찾고 필터/접힘을 해제해 포커스. 호스트 재표시도 대상 이동 유지 |
| 같은 Jira host를 쓰는 여러 계정에서 context 요청에 accountId 누락 | 알림/티켓의 정확한 accountId 전달 |
| 상세가 다시 펼쳐져도 갱신되지 않고 Swift 캐시가 무제한 증가 | 재조회/수동 갱신, 계정 세대 무효화와 최근 25개 상한 추가 |
| OS 링크 열기 성공 전에 읽음 변경 | opener 성공 후 generation을 확인하고 읽음 의도 전달 |
| 후속 절차/파이프라인 링크의 Cmd 동작이 다른 링크와 다름 | 같은 modifier 의도를 모든 업무 링크에 전달 |
| 새 알림이 묶음에 들어오면 묶음 ID 변경 | 가장 오래된 구성원에 기반한 안정된 ID 사용, 증가 회귀 검사 |
| 오래된 명령 응답이 새 이벤트 snapshot을 되돌릴 수 있음 | 초기 hydration revision guard와 이벤트 중심 상태 갱신 |
| 느린 상세 요청이 모든 작업을 차단 | 일반 8개 요청, 순서 있는 표시 요청, polling/native 응답 실행기 분리 |
| 종료 후 이전 서비스가 새 프로필 설정을 덮어씀 | 저장/종료 gate와 retained lease/flock, active-call/polling 두 경쟁 회귀 검사 |
| Swift 종료 전 Rust CLI 버퍼가 출력되지 않음 | stdout/stderr 명시적 flush, 실제 패키지 CLI 출력 검사 |
| AppKit 종료 대기 중 MainActor 작업이 시작되지 않음 | 백그라운드 종료 완료를 모달 run-loop에서 전달, 실제 패키지의 정상 종료와 소켓 정리 확인 |
| lib target 추출 후 기존 Tauri binary가 macOS 어댑터를 링크하지 못함 | 기존 archive/framework의 bin 전용 연결을 명시, 양쪽 패키지 빌드와 서명 검사 |

선언적 설계뿐 아니라 동작 계약, 상태/초안 수명, 명명, 네이티브 의미/접근성, 캐시/변경 연결과 기존 앱 일관성을 검토했습니다. 테스트 개수만으로 전체 리뷰 완료나 실계정 기능 동등성을 주장하지 않습니다.

## 빌드와 검증 재현

아래 명령은 `apps/nuuasify`에서 실행합니다. Node는 개발/검증 스크립트를 위해 필요하며 네이티브 배포 앱에는 들어가지 않습니다. 현재 아키텍처의 Swift/CLT와 고정 Cargo 의존성을 사용합니다.

```sh
npm ci
npm test
npm run test:rust
npm run check:rust
npm run test:native
# 로그인한 그래픽 세션에서 종료 모달 루프 회귀까지 실행
npm run test:native -- --gui-session
npm run pack:native
npm run smoke:native
# 같은 흐름을 합성 Jira 알림 500개로 검사
npm run smoke:native -- --items 500
```

`pack:native`는 Rust release staticlib와 Swift whole-module 최적화 빌드를 연결하고 사용하지 않는 심벌을 제거합니다. 앱은 `native/build/nuuasify.app`에 생성하며 아이콘, CLI 설치 스크립트와 라이선스 고지를 포함합니다. ad-hoc hardened 서명과 검사를 수행하지만 Developer ID 서명/공증 배포본은 아닙니다. SDK 선택 helper는 `SDKROOT`를 존중하며 CLT에 필요한 SwiftUI macro plugin이 없는 SDK 조합에서는 설치된 호환 SDK를 선택합니다. SwiftUI 상태 의미를 바꾸는 임시 alias로 우회하지 않습니다.

`test:native`는 Swift 표시 모델/AppStore 회귀와 C stub을 사용하는 bridge 수명/동시성 검사를 수행합니다. `smoke:native`는 실제 패키지, 분리한 임시 프로필, 합성 암호화 키와 loopback provider를 사용합니다. 재시도 실패/복구, 본문 주체 규칙/필터, 읽음, 업무/context, 화면 렌더링과 CLI/storage 경계를 검사하고 보고서/PNG/정리 결과를 로컬 `.workflow/swift-rust-native/smoke`에 남깁니다. 자동 실행은 명령과 렌더링을 확인하며 실제 키보드/VoiceOver 동작을 수행했다는 의미는 아닙니다.

현재 구성은 실제 계정 프로필을 테스트 프로필로 자동 선택하지 않습니다. C ABI production 설정은 `{}`이고 합성 설정은 명시적인 `testProfile`입니다. 소유자와 mode0700을 검사한 별도 디렉터리와 합성 키가 필요합니다. HOME 테스트에 회사 계정이나 키체인 데이터를 복사하지 않습니다.

### 최초 전환 당시 검증

PR30 알림 분류/지연 수정 후 JavaScript 270개, Swift 모델/store 46개와 bridge/모달 종료 계약, Rust 기본 library 115개/호스트 binary 129개, `native-core` 115개 테스트를 통과했습니다. 두 feature 경로의 Clippy와 Rust fmt 검사도 수행했습니다. 각 수치는 해당 실행의 별도 테스트 집합이며 합산하지 않습니다. Rust 115개에는 이번 댓글 게이트와 지연/경합에 대한 신규 회귀 13개가 포함됩니다.

최종 통합 소스의 Tauri/Swift 양 패키징과 deep/strict 서명 검사를 통과했습니다. 실제 Tauri 패키지 합성 스모크와 Swift 패키지의 500개 Jira 알림 스모크도 통과했습니다. Swift 스모크는 GitLab 재시도 3회, 읽음 변경 1회, 상세 조회 1회와 예기치 않은 네트워크 0회를 기록했고, 앱 종료·소켓 제거·임시 프로필 제거를 각각 확인했습니다. 합성 cipher 4개를 실제 네이티브 바이너리에 적용했으며 실계정 키체인은 접근하지 않았습니다.

CI에서는 기존 시작 지연 테스트의 40ms sleep이 100ms 시작 지연보다 먼저 깨어난다는 가정이 깨졌습니다. 제품의 잘못된 조기 시작이라는 근거는 없었고, 테스트 전용 [`6d90c26`](https://github.com/ldhldh07/nuuasify/commit/6d90c26)에서 lifecycle 잠금과 worker Arc 수명으로 순서를 제어했습니다. 실제 100ms 하한, 중복 ready와 이미 종료된 worker의 시작 차단 검사는 유지합니다. 측정 중인 제품 소스/바이너리는 바꾸지 않았습니다. 해당 통합 소스의 CI는 [JavaScript/구문 검사](https://github.com/ldhldh07/nuuasify/actions/runs/41423654300/job/125204934763), [macOS 양 호스트 빌드/검사](https://github.com/ldhldh07/nuuasify/actions/runs/41423654300/job/125204934469), [브랜치/PR 규칙](https://github.com/ldhldh07/nuuasify/actions/runs/41423654301/job/125204934245) 모두 통과했습니다. 문서와 측정 원본을 추가한 최종 head의 CI는 PR30에도 별도로 기록합니다.

## 성능과 용량 측정

보존한 전환 전 Tauri 앱은 **14,499,154B**, 실행 파일 SHA256 `37cffea79162c95cb6437a5ee5d49a866e794e0ac7bc926aa2276056f22c4d97`입니다. 이 원본은 복구/이력용으로 보관합니다. 최종 직접 비교에서는 댓글 사전 분류와 지연 수정까지 포함한 동일 Rust 소스 [`60e1624`](https://github.com/ldhldh07/nuuasify/commit/60e16246aca717395e44c91e6bb455a7729dd900)로 Tauri와 Swift를 모두 다시 빌드했습니다. 원래 Tauri와 새 Swift의 차이에 공통 서비스 수정이 섞이지 않게 하기 위해서입니다.

최종 Tauri 번들은 **14,548,498B**, native는 **8,403,095B**입니다. 번들 논리 바이트는 일반 파일 크기의 합계로, `du`의 할당 블록, DMG/ZIP 압축 크기나 실행 메모리와 다릅니다. 실행 파일 SHA256은 Tauri `f13fc78277c5d9d7339bb56a2d5feaa188d706b6e227c2111d060cab7666f595`, native `c7dcdd690ce6d8a8f963322ea7b3a12d0d4c1d67ad386661680a5e469a673b17`입니다.

같은 Mac, 같은 두 합성 계정, 본문이 포함된 알림 501개와 업무 1개를 사용합니다. 인박스 화면의 숨김/표시를 비교하며, 실제 회사 네트워크의 본문 조회 지연이나 모든 화면의 메모리 peak를 비교한 것은 아닙니다. 기존 사용자 앱과 원격 서비스는 유지하고 측정용 앱은 한 번에 하나만 실행합니다. 시작 순서는 Tauri → native → native → Tauri → Tauri → native로 각 3회 균형을 맞춥니다. 양쪽 모두 업무 1개를 실제 조회해 확인하고 40초 예열과 상태 안정 확인 후 각 숨김/표시 단계에서 5초 안정 시간을 두고 10회 측정합니다. 측정 사이 1초 대기 외에 도구 실행 시간도 들어가므로 고정 1초 간격이라고 해석하지 않습니다.

메모리는 main PID RSS 대신 `proc_pid_rusage(RUSAGE_INFO_V0)`의 `ri_phys_footprint`를 읽어 **해당 앱에 귀속된 모든 프로세스의 커널 청구 물리 메모리 합계**를 바이트 단위로 기록합니다. 이 Mac에서 `/usr/bin/footprint`와 `sample` 진단이 응답하지 않아, 권한을 변경하지 않고 읽을 수 있는 커널 통계를 양쪽에 똑같이 적용했습니다. 이 값은 공유 페이지를 별도로 중복 제거한 고유 물리 RAM이나 이전 회사 측정의 `footprint` 도구 집합 합계와 같다고 가정하지 않습니다. Apple XNU의 [통계 채움 구현](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/bsd_kern.c)과 [구조체 정의](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/resource.h)를 확인했습니다. PID별 순차 조회이므로 원자적인 동시 snapshot은 아니며, 시작 시각과 sweep 소요 시간 및 프로세스 시작 시각을 보존합니다. 측정 helper는 앱 coalition과 검증된 WebKit/Metal/AudioToolbox 경로와 macOS 27의 Apple 서명을 확인한 CascadeSets/SafariPlatformSupport XPC 경로로 대상 프로세스를 확인하며 소유권이 모호하면 실패합니다. Tauri의 별도 WebKit 프로세스를 빠뜨리거나 다른 앱의 WebKit을 포함하지 않게 합니다. 이 helper는 macOS 진단 SPI를 사용하므로 다른 OS 버전에서는 다시 확인해야 합니다.

```sh
npm run benchmark:native -- \
  --tauri /absolute/path/to/preserved-tauri.app \
  --native /absolute/path/to/native/build/nuuasify.app \
  --output /absolute/path/to/local-benchmark

# 선택: 위 비교 후 native만 추가 장시간 관찰
npm run benchmark:native -- \
  --tauri /absolute/path/to/preserved-tauri.app \
  --native /absolute/path/to/native/build/nuuasify.app \
  --output /absolute/path/to/local-benchmark \
  --soak-seconds 1800
```

보고서는 OS/아키텍처/하드웨어, 각 실행 파일 SHA256과 번들 바이트, 샘플별 경과 시간/대상 PID와 시작 시각/커널 footprint, 서비스 정상 상태와 프로세스 종료/프로필 삭제 전 소켓 정리를 기록합니다. 장시간 관찰은 native에서 표시/숨김과 work/full-context 조회를 반복합니다. Tauri도 같은 장시간 관찰을 했다는 비교 주장이 아닙니다.

### 최종 결과

각 3회 실행, 상태별 총 30표본의 결과입니다. 연속 표본 30개를 독립 실행 30회로 세지 않습니다. 메모리 단위는 MiB이며 아래 범위에는 전환 직후의 일시적인 최대치도 포함합니다.

| 지표 | Tauri | Rust + SwiftUI/AppKit | 감소율 |
| --- | ---: | ---: | ---: |
| 앱 번들 논리 바이트 | 14,548,498B | 8,403,095B | 42.2% |
| 숨김 footprint 중앙값 | 95.16MiB | 42.66MiB | 55.2% |
| 표시 footprint 중앙값 | 102.63MiB | 56.80MiB | 44.7% |
| 숨김 표본 전체 범위 | 94.69–112.50MiB | 42.64–48.89MiB | — |
| 표시 표본 전체 범위 | 97.94–207.63MiB | 54.78–61.92MiB | — |

감소율은 `(Tauri − native) / Tauri × 100`입니다. Tauri 표시 전환 직후에는 약 197–208MiB의 일시적인 표본이 포함됐고 이후 내려갔습니다. 이 표본을 버리지 않고 범위와 원본에 보존했습니다. 중앙값의 감소를 모든 순간의 동일한 비율로 일반화하지 않습니다. 이전 회사 Mac에서 측정한 Electron/Tauri 결과는 장비와 입력이 달라 이번 HOME native 비교에 섞지 않습니다. CPU, 전력과 실제 회사 API 지연은 측정하지 않았습니다. HOME 측정 장비는 Mac17,8, 24GiB 메모리, arm64, macOS 27.0.1입니다.

추가로 native 한 실행에서 40초 예열 뒤 1,800초 관찰을 완료했습니다. 표시/숨김과 업무/full-context 요청을 반복하며 59개 표본을 기록했습니다. 첫 표본은 실행 45.34초, 마지막은 1,821.01초 시점입니다. 숨김 29표본은 첫 67.64 → 마지막 61.74MiB, 전체 범위 56.56–72.30MiB였고, 표시 30표본은 첫 71.63 → 마지막 61.77MiB, 범위 56.56–77.10MiB였습니다. 모든 표본의 두 계정은 오류 없이 동기화 상태였고 알림 501개가 유지됐습니다.

전체 7회 실행은 강제 종료 없이 끝났고, 앱/보조 프로세스 종료와 프로필 삭제 전 소켓 제거를 확인했습니다. 기존 사용자 앱은 유지했습니다. 이 추가 관찰은 native만 수행했고 위 인박스 단기 비교와 달리 상세 요청을 반복합니다. Tauri와 같은 30분 비교나 실계정 장기 안정성, 메모리 누수 부재를 증명하지 않습니다. 실행별 중앙값, 표본별 메모리/프로세스/상태와 정리 결과는 [공개 측정 원본](measurements/swift-native-2026-11-02.json)에 보존합니다.

## 최초 전환 당시 실제 패키지의 합성 화면

다음은 `smoke:native`가 실제 SwiftUI 패키지의 content view에서 캡처한 화면입니다. 실제 업무·사용자 계정·토큰은 포함하지 않습니다. 명령 실행과 렌더링 증거이며 물리 클릭/입력 검증을 대신하지 않습니다.

이 화면은 최초 전환의 기록입니다. 이후 기존 Tauri 디자인을 복원한 화면과 같은 크기의 비교는 [UI 동등성 기록](native-ui-parity.md#같은-크기의-실제-패키지-화면)을 봅니다.

![합성 알림 목록](images/swift-native-inbox.png)
![합성 업무](images/swift-native-work.png)
![합성 연결 계정](images/swift-native-accounts.png)
![합성 설정](images/swift-native-settings.png)

### HOME GUI 자동화의 한계

HOME에 `agent-desktop@1.0.1`을 별도로 설치하고 해당 호스트의 내장 desktop/platform 문서를 읽었습니다. HOME에서도 accessibility와 screen recording은 granted, automation은 unknown이었으며 권한 설정은 변경하지 않았습니다. 기존 사용자 앱을 건드리지 않도록 표시 이름과 bundle ID만 구분한 합성 QA 복사본을 사용했습니다. 회사 Mac의 설치나 권한을 HOME 증거로 사용하지 않았습니다.

앱 목록에는 QA PID가 나타났지만 창 목록은 비었고 window/focused/menubar snapshot과 명시적 window ID 조회는 `WINDOW_NOT_FOUND`를 반환했습니다. 직접 CoreGraphics 조회에는 실제 500×400 패널이 onscreen으로 나타났습니다. AXWindows 조회는 성공했지만 반환 요소의 역할이 AXApplication이고 앱 요소와 같아 정상 창 접근성 트리라고 확인할 수 없었습니다. 도구의 탐지 한계인지 현재 OS/세션 또는 호스트 접근성 문제인지는 확정하지 않았습니다. 따라서 렌더링 캡처와 프로그램 방식 스모크를 실제 ref 클릭·IME·VoiceOver 검증으로 표현하지 않습니다. QA 앱과 provider를 종료하고 임시 프로필을 제거한 뒤 자원 측정을 시작했습니다.

## 최초 HOME 검증의 경계

다음은 최초 전환 때 HOME에서 확인하지 못한 범위입니다. 이후 회사 설치·두 계정 동기화는 위 [현재 상태](#현재-상태)에서 확인 기록을 추가했습니다. 최초 합성 검증 자체가 다음을 입증한 것은 아닙니다.

- 회사 실계정의 실제 API 동기화, 기존 토큰의 실제 회사 키체인 승인과 설치 교체
- macOS 알림 권한/배너/소리의 사용자 확인과 실제 알림 클릭 경로
- 한국어 IME 조합, 물리 키보드 포커스와 VoiceOver 전체 탐색. HOME의 UI 자동화 도구가 테스트 패널을 찾지 못해 실제 클릭 검사를 완료하지 못함
- 혼합 배율 다중 모니터의 실제 메뉴바/팝오버 배치
- macOS 12 실기기 실행, 정식 Developer ID 서명과 공증 배포
- 장시간 실계정 데이터에서의 모든 기능 동등성과 메모리 안정성

현재는 회사 설치 앱을 Swift로 교체했지만 기본 npm 명령과 Tauri 비교 호스트는 보존합니다. 기존 Tauri의 키체인/알림 권한 확인을 Swift 검증으로 승계하지 않으며, 새 바이너리의 회사 설치·동기화 결과만 현재 상태에 기록합니다.

## 기존 UI 복원 후 재측정

기존 Tauri 디자인을 SwiftUI/AppKit에서 직접 구현한 소스 [`c1bc105`](https://github.com/ldhldh07/nuuasify/commit/c1bc10514ca25eb0d96dd6e16a45699d1bfddd41)를 다시 패키징했습니다. [화면과 책임 경계](native-ui-parity.md), 원본과 나란히 놓은 합성 캡처를 함께 보존합니다. WebView나 JS 엔진을 네이티브 패키지에 추가하지 않았습니다. 이 재측정 당시 설치와 기본 Tauri 실행 경로는 그대로 두었습니다. 이후 설치 확인은 현재 상태에 기록합니다.

이 네이티브 실행 파일 SHA256은 `edff71ac5bb431298e1c38e6d862b82bfbd2e94da6a32e544e99dc840dc23614`, 번들 논리 바이트는 **10,154,823B**입니다. 최초 네이티브 시제품의 8,403,095B보다 UI 구현이 늘었지만 동일 Rust 서비스의 Tauri 기준 14,548,498B보다는 **30.2% 작습니다**. 화면을 단순화한 시제품의 용량을 기존 UI 복원 후 결과처럼 사용하지 않습니다.

비교용 Tauri는 앞서 보존한 실행 파일 SHA256 `f13fc78277c5d9d7339bb56a2d5feaa188d706b6e227c2111d060cab7666f595`의 동일 기준 패키지입니다. `60e1624`와 이번 소스 사이 Rust 차이는 `runtime_tests.rs`의 테스트 추가뿐이며 production Rust와 Cargo 의존성은 같습니다. 화면 비교에 사용한 별도 Tauri 참조 패키지와 성능 기준 패키지를 혼용하지 않습니다.

같은 HOME Mac17,8, arm64, macOS 27.0.1, 24GiB에서 합성 계정 2개, 알림 501개, 업무 1개를 사용했습니다. 기존과 같은 40초 예열, 단계별 5초 안정, 숨김/표시 각 10표본으로 Tauri → native → native → Tauri → Tauri → native를 실행했습니다. 각 호스트 3회, 상태별 총 30표본입니다. 위와 같은 커널 `ri_phys_footprint`의 소유 프로세스 합계이며 RSS나 공유 페이지를 중복 제거한 고유 RAM은 아닙니다.

| 지표 | Tauri | UI 복원 후 Rust + Swift | 감소율 |
| --- | ---: | ---: | ---: |
| 번들 논리 바이트 | 14,548,498B | 10,154,823B | 30.2% |
| 숨김 footprint 중앙값 | 119.50MiB | 56.91MiB | 52.4% |
| 표시 footprint 중앙값 | 129.82MiB | 58.95MiB | 54.6% |
| 숨김 전체 범위 | 113.75–132.60MiB | 54.33–57.03MiB | — |
| 표시 전체 범위 | 117.83–244.60MiB | 55.72–61.24MiB | — |

모든 실행에서 두 계정의 정상 동기화와 알림 개수를 확인했고, 강제 종료 없이 앱/소유 보조 프로세스와 소켓/프로필을 정리했습니다. 기존 사용자 앱과 상시 서비스는 유지했습니다. 이전 시제품 측정과 실행 시각/시스템 상태가 다르므로 이전 수치와 섞어 UI 구현만의 메모리 증감을 계산하지 않습니다. Tauri 표시 전환의 일시적인 큰 값도 버리지 않고 범위와 표본 원본에 보존했습니다.

이번 UI 보정 후에는 단기 비교를 다시 수행했으며 30분 관찰을 반복하지 않았습니다. 앞선 시제품의 장시간 결과를 새 바이너리의 장시간 안정성 증거로 승계하지 않습니다. 실제 회사 네트워크 지연, 전체 화면의 peak, CPU/전력, 실계정 장기 안정성도 측정하지 않았습니다. 수치와 프로세스별 표본, 실행별 중앙값, 바이너리 해시, 검사와 정리 결과는 [UI 복원 후 측정 원본](measurements/swift-native-ui-parity-2026-11-02.json)에 보존합니다. 공개 JSON에서 호스트의 로컬 경로만 `$WORKTREE`/`$HOME`으로 치환했습니다.
