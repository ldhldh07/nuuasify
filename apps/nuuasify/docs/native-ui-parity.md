# 기존 화면을 유지하는 Swift 네이티브 UI

SwiftUI 기본 스타일로 다시 만든 화면은 기존 Tauri 앱과 레이아웃과 정보 밀도가 달랐습니다. 네이티브 전환의 목표는 메모리와 번들 비용을 낮추는 것이므로, 기존 화면을 유지하도록 SwiftUI와 AppKit의 표현을 직접 구현했습니다. WebView를 넣거나 Tauri 화면을 감싸는 방식은 사용하지 않습니다. 최초 UI 복원 당시에는 회사 앱을 교체하지 않았으며, 이후 전환과 설치 이력은 [마이그레이션 기록](swift-native-migration.md)에 구분해 남깁니다.

## 디자인 계약

원본은 `desktop.css`, `desktop/shared/theme.css`, `desktop/shared/ui/icons.js`와 각 feature의 표시 모델입니다. 새 디자인을 정하지 않고 아래 값을 옮겼습니다.

| 영역 | 유지하는 계약 |
| --- | --- |
| 창 | 500×400, 반지름 9, 메뉴바 기준 배치 |
| 공통 프레임 | 너비 46 사이드바, 높이 46 헤더, 높이 28 푸터 |
| 표현 | 기존 밝은 팔레트, SVG 좌표 기반 아이콘, 작은 글꼴, 버튼과 입력 외형 |
| 인박스 | 전체/미읽음, 검색, 제품 필터, 계정 그룹, 제품별 접기, 읽음 버튼과 링크 |
| 묶음 알림 | 작성자/대상 요약과 최신 시각, 자식 왼쪽 28/오른쪽 12/아래 12 여백, 반지름 6 |
| 업무 | 상태 그룹, 티켓 계층, MR 관계, 활동, 펼침과 최소 스크롤 이동 |
| 계정 | 작은 아바타와 계정 행, 370 너비 대화상자, 기존 필드 간격 |
| 설정 | 작은 스위치, 접힌 규칙 폼, 초안과 미리보기 |
| 로딩 | 기존 크기의 skeleton과 reduced-motion 대안 |
| 메뉴바 | 사용자 요청으로 20×18pt 고정 아이콘과 작은 빨간 점, 실제 개수는 툴팁/접근성 안내 |

레이아웃과 의미를 맞추는 작업이며 브라우저와 네이티브의 글꼴 안티앨리어싱까지 PNG 바이트가 같다는 주장은 아닙니다. 필드 높이와 스크롤 여백은 CSS 값만 옮겼을 때 실제 출력이 달라, 실제 패키지 캡처를 보고 다시 맞췄습니다.

## 책임과 상태 수명

- `Theme.swift`, `LoadingViews.swift`, `NotificationTitle.swift`는 표현을 소유합니다. GitLab 종류 배지는 네이티브 그리기를 인라인 텍스트에 넣어 줄바꿈과 접근성 이름을 유지합니다.
- `NativeSession`이 순서 있는 이벤트로 받는 Rust snapshot이 서버 원본입니다. 필터, 선택, 펼침, 데모, 폼 초안은 화면 상태이며 표시 목록과 로딩/빈 결과/오류/연결 상태는 파생 값입니다.
- `NativeSession`이 공유 읽음 intent를 소유하고 `InboxStore`가 순서대로 요청합니다. 요청 순서와 계정 generation으로 보호한 intent를 인박스와 업무에 함께 투영합니다. 이전 요청이 실패해도 뒤의 선택을 덮지 않습니다. 코어가 요청을 받아들이면 순서 있는 snapshot으로 표시를 이어가고 화면의 임시 intent를 제거합니다. 이후 서버 반영 실패는 [Rust의 읽음 동기화 대기열](unread-loading-recovery.md#현재-복구-방법)이 처리합니다.
- 인박스는 평평한 행 투영과 `LazyVStack`을 유지합니다. 묶음 자식의 장식 정보만 계산해 같은 행 ID와 키보드 순서를 보존합니다.
- `WorkPresentation.swift`는 기존 업무 순서와 계층의 순수 표시 정책입니다. provider 조회나 Rust 서비스 상태를 다시 구현하지 않습니다.
- 내 업무 분류의 접힘 상태는 `WorkStore.collapsedGroupIDs`가 세션 동안 소유합니다. 제목 행은 건수와 펼침 상태를 안내하는 네이티브 버튼이며, 접힌 분류의 카드 트리는 렌더링하지 않습니다. 화면/보기/검색 전환과 새로고침에도 선택을 보존하고 앱 재시작 시 펼침으로 돌아갑니다. 토글은 서비스 요청이나 영구 설정 저장을 하지 않습니다.
- `NativeScrollPosition`은 페이지 전환 위에서 수명을 유지합니다. AppKit observer는 외부 스크롤 위젯만 구독하며 해제하고, 픽셀마다 목록 전체를 갱신하지 않습니다.
- 데모는 기존 JS 샘플을 패키징할 때 JSON으로 만드는 경로입니다. 실행 시 JS 엔진을 쓰지 않으며 실제 계정, 읽음, 상세 조회와 외부 링크를 호출하지 않습니다. 데모에서도 계정/설정 화면은 실제 연결 설정을 다룹니다.
- 계정 대화상자의 비밀이 아닌 초안은 창 재열기 동안 유지하고 토큰은 닫거나 제출을 마친 뒤 비웁니다. 네이티브 popup의 메뉴/키보드/접근성 의미를 유지하면서 닫힌 필드 외형을 맞췄습니다.

AppStore에서 기능별 소유자로 옮긴 상세 경계와 정책/실행 분리는 [UI 책임 정리](swift-native-migration.md#ui-책임-정리-2026-11-03)에 기록합니다. 설정/규칙/계정/업무 View는 요청 문자열이나 credentials/권한 실행 절차를 소유하지 않습니다.

## 이전 단계: 메뉴바 배지 복원 (PR35, 2026-11-03)

다음은 PR35 당시 복구 내용입니다. 현재 정책은 아래 PR37의 작은 빨간 점입니다.

Swift 호스트가 미읽음 숫자를 `NSStatusBarButton.title`에 넣어 아이콘 옆의 작은 일반 텍스트로 표시하던 차이를 수정했습니다. Electron/Tauri의 `assets/tray-badges` 원본 PNG를 그대로 패키징하며 48×36px 이미지를 24×18pt로 표시합니다. 색이 지워지는 template 처리를 끄고, 읽지 않은 알림이 없으면 기본 아이콘, 1–9개면 빨간 원 안 숫자, 10개 이상이면 `9+`, 개수 표시를 끄면 빨간 점을 선택합니다. 연결 오류의 `!` 표시와 오프라인 우선 툴팁은 유지하고 정상 연결 상태의 툴팁·접근성 이름에는 실제 전체 개수를 사용합니다.

`NativeTrayPresentation`이 snapshot에서 표시를 도출하며 `NativeTrayImages`가 AppKit 이미지와 버튼 적용을 담당합니다. 최대 12개 이미지를 호스트 수명 동안 재사용하므로 polling 때마다 파일을 읽지 않습니다. 격리된 실제 패키지 합성 검사에서는 위 상태들과 오류/오프라인을 렌더링하고 선택된 이미지의 원본 일치, 빨간 픽셀 유지, non-template/크기/텍스트를 확인합니다. 계정·설정과 서비스 로직은 변경하지 않습니다.

아래 이미지는 실제 패키지의 메뉴바 버튼만 캡처한 합성 예시이며 회사 화면을 포함하지 않습니다.

| 이전 12개 표시 | 복원된 9+ 배지 | 숫자 숨김 |
| --- | --- | --- |
| ![기존 일반 숫자](images/swift-tray-before.png) | ![빨간 배지](images/swift-tray-badge.png) | ![빨간 점](images/swift-tray-dot.png) |

## 현재 메뉴바: 숫자 대신 작은 빨간 점 (PR37, 2026-11-03)

위 배지 복원 이후 사용자가 숫자를 빼고 메뉴바 폭을 줄이도록 요청했습니다. 현재 Swift 호스트는 미읽음이 하나라도 있으면 빨간 점만 표시합니다. 원본 48×36px 그림의 투명한 좌우4px씩만 자르며 실제 심볼·점 크기와 높이는 유지합니다. 40×36px를20×18pt로 표시하므로 이전24pt보다 이미지 폭이16.7% 작고 알림 유무/개수가 바뀌어도 같은 폭을 씁니다. macOS가 붙이는 버튼 여백까지16.7% 줄어든다는 뜻은 아닙니다.

숫자 표시 설정 행은 Swift 화면에서 제거했습니다. 기존 `showUnreadCount` 저장값을 다시 쓰거나 삭제하지 않으며 이전 Electron/Tauri 비교 호스트는 기존 정책을 유지합니다. 정상 연결 상태의 실제 개수는 툴팁과 접근성 이름에 남고, 오류의 `!`와 오프라인 안내를 유지합니다. `NativeTrayPresentation`이 dot/기본 선택과 문구를 도출하며 `NativeTrayImages`는 최대2개 AppKit 이미지만 재사용합니다.

실제 패키지 smoke는 미읽음0/1/9/12개, 예전 숫자 설정의 켬/끔, 계정없음/오류/오프라인을 검사합니다. 투명 여백 밖 원본 픽셀이 하나도 잘리지 않고 그림 픽셀과 빨간색이 보존되는지, 이미지20×18pt와 일반 상태 버튼 폭이 일정한지 확인합니다.

집 Mac 합성 프로필에서 측정한 실제 메뉴바 버튼은40→36pt로10% 줄었습니다. 이미지의 원본 그림 픽셀은 동일하며0/1/9/12개와 예전 설정 켬/끔의 일반 상태 버튼은 모두36pt입니다. 오류 `!`가 있을 때만 기존처럼 경고 텍스트 폭이 추가됩니다. 첫 검사에서는 새 이미지가 CGImage 기반인 것을 bitmap 전용 조회로 읽지 못해 실패했고, 실제 CGImage를 bitmap으로 읽도록 검증을 고친 뒤 전체 packaged smoke가 통과했습니다.

| 이전 숫자 배지 | 작은 빨간 점 | 미읽음 없음 |
| --- | --- | --- |
| ![이전 합성 숫자 배지](images/tray-count-before.png) | ![합성 작은 빨간 점](images/tray-dot-compact.png) | ![합성 기본 아이콘](images/tray-clear-compact.png) |

## 최근 인박스와 계정 화면

- 전체에서 미읽음으로 바꾸면 해당 보기의 제품 그룹 펼침을 적용합니다. 전체에서 접어 둔 그룹 때문에 새 미읽음이 가려지는 사례를 회귀 검사에 포함합니다. [PR71](https://github.com/ldhldh07/nuuasify/pull/71)
- Jira, GitLab, Confluence, Figma 헤더에 공식 로고를 표시하고 스크롤 중 현재 제품과 앞선 제품의 헤더를 위에 유지합니다. 표시 그룹이 모두 접힌 전체 보기에서는 더 보기 버튼을 숨깁니다. [PR72](https://github.com/ldhldh07/nuuasify/pull/72), [PR73](https://github.com/ldhldh07/nuuasify/pull/73), [PR79](https://github.com/ldhldh07/nuuasify/pull/79), [PR81](https://github.com/ldhldh07/nuuasify/pull/81)
- 토큰 변경은 세 제공자가 같은 입력 화면을 사용합니다. Figma 파일 편집은 해당 계정 카드에서 열고 링크의 제목과 조회 오류를 행마다 표시합니다. [계정 사용법](../README.md#토큰-변경)

| 스크롤 중 고정된 헤더 (합성) | 접힌 그룹의 전체 보기 (합성) |
| --- | --- |
| ![스크롤 중 고정된 제품 헤더](images/inbox-sticky-product-header.png) | ![접힌 제품 그룹과 공식 로고](images/inbox-history-collapsed-after.png) |

## 검증 경계

PR37 검증 소스에서 JavaScript270개, Swift 상태·정책371개와 bridge 검사를 통과했습니다. PR36에서 실제 SwiftUI Inbox22/Settings24/Scroll34개도 확인했습니다. 테스트 집합과 실행 시점을 합산하지 않습니다. Rust release 정적 링크와 Swift 최적화 패키징, 엄격한 ad-hoc 서명 검사도 통과했습니다. PR37 실제 Swift 패키지 합성 스모크에서 예상 밖 네트워크 요청은 없었고, 만든 앱/소켓/프로필 정리를 확인했습니다. 독립 소스 리뷰는 기능, 선언적 설계, 책임/상태/수명, 네이밍, 아키텍처, 일관성과 접근성의 확인 범위를 나누어 검토했습니다.

실제 패키지의 격리된 합성 프로필과 provider로 알림, 업무, 계정, 설정, 규칙 편집/미리보기, 검색/필터, 계정 대화상자, 데모와 펼친 묶음을 캡처합니다. PR31 UI 복원 당시에는 원본 Tauri도 같은 합성 계정과 창 크기로 캡처했습니다. 상태 명령과 일부 실제 AX 버튼 press로 검증하며, 물리 키보드나 VoiceOver 조작을 수행했다는 의미가 아닙니다.

상태 회귀 검사는 검색/필터/묶음/키보드 투영, 낙관적 읽음의 순서와 실패/계정 교체, 데모 격리, 초기 동기화와 오류를 포함합니다. 업무 계층은 별도 순수 검사로, 스크롤은 숨겨진 실제 NSWindow/NSScrollView에서 오프셋과 observer 수명을 검사합니다. 합성 패키지 검사에서 만든 프로세스와 소켓/프로필은 종료 시 정리합니다. 사용자 기존 앱과 상시 서버는 유지합니다.

렌더링 증거와 UI 보정 뒤의 자원 재측정은 [네이티브 마이그레이션 기록](swift-native-migration.md)에 연결합니다. 최초 전환 측정과 이번 UI 보정 측정은 별도로 보존합니다. 2026-11-03 PR37 회사 설치에서 기존 계정·설정 보존과 GitLab/Atlassian 두 계정의 새 동기화 완료를 확인했습니다. 회사 메뉴바 GUI 재촬영, 알림 권한/배너/소리 수동 확인, IME/물리 키보드/VoiceOver와 다중 모니터 전수 검사는 별도입니다. 소스·바이너리와 CI 근거는 [현재 설치 기록](swift-native-migration.md#현재-상태)을 봅니다.

UI 복원 후 각 호스트 3회 비교에서 네이티브 번들은 Tauri보다 30.2%, 커널 청구 메모리 중앙값은 숨김 52.4%/표시 54.6% 작았습니다. [재측정 조건과 한계](swift-native-migration.md#기존-ui-복원-후-재측정)를 함께 봅니다.

## 같은 크기의 실제 패키지 화면

분류별 접기 기능은 실제 Swift 패키지의 합성 데이터로 확인했습니다. 접기 전후에 제목과 건수는 유지되고, 계정 화면에 갔다 업무로 돌아와도 접힘을 유지하며 다시 펼치면 카드가 돌아옵니다. 아래 캡처는 물리 버튼 클릭이나 VoiceOver 조작의 검증을 뜻하지 않습니다.

| 변경 전 | 펼침 | 접힘 |
| --- | --- | --- |
| ![접기 기능 추가 전의 합성 업무](images/swift-work-groups-before.png) | ![분류를 펼친 합성 업무](images/swift-work-groups-expanded.png) | ![분류를 접은 합성 업무](images/swift-work-groups-collapsed.png) |

모두 합성 계정이며 500×400 논리 크기입니다. 원본 2배율 캡처는 같은 크기로 축소했습니다. 시각의 경과와 네이티브 포커스 링, 글꼴 rasterization 차이가 있어 픽셀 동일성 검사를 통과했다는 뜻은 아닙니다. 업무는 양쪽 모두 활동을 접은 상태로 맞췄습니다. Tauri 참조 패키지는 기존 UI에 macOS 알림 플러그인 초기화 수정이 들어간 보존본이며, 아래 자원 비교에는 별도로 보존한 동일 Rust 서비스의 기준 패키지를 사용합니다.

| 화면 | Tauri 기준 | Swift 네이티브 |
| --- | --- | --- |
| 알림 | ![Tauri 합성 알림](images/tauri-parity-inbox.png) | ![Swift 합성 알림](images/swift-native-parity-inbox.png) |
| 업무 | ![Tauri 합성 업무](images/tauri-parity-work.png) | ![Swift 합성 업무](images/swift-native-parity-work.png) |
| 계정 | ![Tauri 합성 계정](images/tauri-parity-accounts.png) | ![Swift 합성 계정](images/swift-native-parity-accounts.png) |
| 설정 | ![Tauri 합성 설정](images/tauri-parity-settings.png) | ![Swift 합성 설정](images/swift-native-parity-settings.png) |
| 계정 연결 | ![Tauri 합성 계정 연결](images/tauri-parity-account-dialog.png) | ![Swift 합성 계정 연결](images/swift-native-parity-account-dialog.png) |

펼친 묶음과 입력 화면도 보존합니다.

![Swift 합성 묶음 알림](images/swift-native-parity-bundle.png)
![Swift 합성 규칙 폼](images/swift-native-parity-rule-form.png)
![Swift 합성 검색](images/swift-native-parity-search.png)
![Swift 합성 제품 필터](images/swift-native-parity-filters.png)


## 상호작용과 수명 추가 감사 (2026-11-03)

정적인 화면 비교만으로 확인하지 못했던 읽음 퇴장, 키보드, 펼침/focus, host timer, 요청 freshness의 누락과 원인을 [기능 보존 감사](migration-parity-audit.md)에 별도로 기록했습니다. 원본 앱 실행, 실제 SwiftUI AX control, 순수 clock/service 회귀의 검증 범위를 구분합니다.
