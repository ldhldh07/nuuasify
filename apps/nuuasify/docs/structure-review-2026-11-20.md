# 2026-11-20 구조 검토와 개선

현재 출하 경로인 SwiftUI/AppKit 화면과 Rust native-core를 기준으로 관심사, 단일 책임, 데이터 흐름과 상태 수명, 선언적 표현, 추상화, 이름, 불변성, 성능과 캐시를 검토했다. 비교를 위해 보존한 Electron/Tauri/JS 경로도 역할과 회귀 계약을 대조했다. 모든 파일을 줄 수 기준으로 분리하거나 프레임워크를 바꾸는 작업은 하지 않았다.

## 책임과 데이터 흐름

```mermaid
flowchart TD
  V[SwiftUI View: 표현과 입력] --> S[기능 Store: 화면 시나리오와 선택 상태]
  S --> P[순수 Presentation / Policy]
  S --> O[NativeOperations / CoreBridge: 요청과 수명]
  O --> R[Rust Runtime: 명령과 이벤트 경계]
  R --> NS[NativeService: 상태 조정과 동시성]
  NS --> H[Providers / Storage: 외부 I/O]
  NS --> RC[순수 Reconciliation: 병합 규칙]
  NS --> E[순서 있는 snapshot 이벤트]
  E --> A[AppStore: 조합과 이벤트 라우팅]
  A --> N[NativeSession: 서버 원본과 읽음 의도]
  N --> S
  R --> OR[Orca: 순수 정책 / journal / 프로세스 실행]
```

| 경계 | 소유하는 책임 | 유지한 계약 |
|---|---|---|
| View / Presentation | 화면 표현과 표시용 파생 값 | 모양, 모션, 접힘 상태, 키보드 의도 |
| 기능 Store | 사용자 시나리오, 선택과 비동기 화면 상태 | 초안 보존, 계정 세대, 오래된 응답 차단 |
| NativeSession | 서버 snapshot, demo, optimistic 읽음 의도 | 서버 원본과 임시 표시 분리 |
| NativeOperations / CoreBridge | 요청 실행, 피드백과 요청 수명, FFI 소유권 | 업무 판단을 재해석하지 않음 |
| NativeService / Providers | 동기화·읽음 조정 / HTTP·응답 정규화 | 네트워크를 상태 락 밖에서 실행 |
| 순수 정책 / Reconciliation | 연결·필터·정렬·병합 결정 | I/O와 잠금을 소유하지 않음 |
| Orca policy / client / journal | 후보 판단 / 외부 실행 / 실행 기록 | 최종 실행 직전 최신 근거 재검사 |

## 확인한 문제와 변경

### 업무 provider 캐시와 화면 projection 수명 구분

provider 응답의 120초 재사용과 알림을 포함한 보드 파생 결과의 유효성은 다른 문제다. 업무 탭 밖에서 알림이 바뀌면 provider가 아직 신선해도 업무 보드는 다시 계산해야 한다. 동일 입력의 진행 중 projection은 공유하고, 입력 또는 선택이 바뀐 요청은 최신 결과만 반영한다. 계정과 연결 상태 조회는 읽음 override가 적용된 전체 알림 사본을 만들 필요가 없어 원본에서 직접 읽는다.

### 서버 대기 정책을 읽음 요청에도 적용

429뿐 아니라 명시적 Retry-After가 있는 실패도 서버가 지정한 대기다. 읽음 실패는 화면을 되돌리면서 대기 정보를 보존하고, 대기 중 즉시 재조회하거나 재쓰기하지 않는다. 일반 backoff를 수동 재시도로 넘기는 기존 정책과 구분한다.

### 병합 정책의 단일 책임과 임시 인덱스

알림 목록 병합과 댓글 본문 보존은 순수 reconciliation으로 분리한다. 서비스는 잠금·상태 갱신·요청 수명을 계속 소유한다. 호출마다 임시 ID 인덱스를 만들어 반복 선형 검색을 줄인다. 첫 일치와 중복 ID의 우선순위, 같은 ID의 댓글 reference 변경, 네트워크 대기 중 읽음·본문 변경을 보존한다. 영구 캐시를 추가하지 않는다.

### 고정 정규식과 Orca 연결 분석 재사용

고정 정규식은 패턴별 OnceLock으로 재사용한다. 서로 다른 길이와 Unicode 경계를 가진 검증기를 한 가지 패턴으로 합치지 않는다. Orca의 신뢰 가능한 MR 분석은 candidates 호출 안에서 한 번 준비하고 issue별로 조회한다. 지속 TTL 캐시가 없어 다음 ingest와 최종 permit은 새 snapshot을 다시 검증한다.

## 검토 기준별 판단

| 기준 | 판단과 근거 |
|---|---|
| 단일 책임·관심사 | 기존 Store/정책/화면/I/O 경계는 유지하고 순수 병합만 분리. 책임은 파일 크기 대신 변경 이유로 판단 |
| 선언적 UI | View는 표시 상태를 소비하고 입력을 Store로 위임. 이번에 View/레이아웃/애니메이션을 변경하지 않음 |
| 데이터 흐름·상태 수명 | 원본/읽음 의도/파생 보드/provider TTL을 구분하고 source 변경 무효화·요청 병합을 보강 |
| 추상화·일관성 | 기존 RequestState/OnceLock/feature Store 패턴 재사용. 새 의존성·범용 캐시 계층 없음 |
| 이름·함수형 | 상태의 의미와 수명이 드러나는 이름 사용. Swift/Rust let은 불변이며 JS const에 가까움. 소유된 상태와 지역 누적의 var/mut는 허용 |
| 캐시·성능 | 기존 상한/TTL/실패 재시도 유지. 중복 계산은 호출 수명 인덱스와 진행 중 요청 공유로 감소 |
| 접근성 | native Button/Toggle/TextField, 라벨/포커스/reduced motion 코드와 합성 렌더 검사를 대조. 실제 VoiceOver/물리 IME 사용은 별도 검증 |
| 웹 전용 기준 | React hooks/RHF/HTML/SSR/웹 디자인 시스템 규칙을 SwiftUI에 강제하지 않음 |

## 검증과 한계

회귀를 먼저 추가해 원본에서 업무 보드 신선도와 서버 대기 문제를 재현한 뒤 수정했다. 병합 순서와 MR 신뢰 계약은 원본에서 통과하는 회귀로 고정했다. 기대값은 테스트 코드가 소유하며 결과에 맞춰 바꾸지 않았다.

| 검사 | 결과 |
|---|---|
| JavaScript syntax / tests | 통과 / 277개 통과 |
| Rust native-core format / tests / Clippy `-D warnings` | 통과 / 266개 통과 / 통과 |
| Swift 전체 모델·정책·플랫폼·합성 렌더 suite | 통과. Store 213, WorkFlow 90 포함 |
| Swift 실제 key window가 필요한 입력 | 한국어 조합 중 clear, pending 업무 키보드 이동 2개 환경 제약으로 SKIP |
| 결정적 QA 계약 | 고정 baseline에 연결한 Rust 회귀 6개 통과. 합성 fixture 범위 |
| Native release package / 서명 | 통과. 버전 0.12.24 유지 |

기존 AXEnhancedUserInterface 테스트 코드의 deprecated 경고는 남아 있으며 컴파일 실패는 아니다.

동일 합성 snapshot에서 primary MR 1개를 공유하는 Jira issue를 바꾼 비교다. elapsed time이나 RSS 대신 실제 MR 검증 함수 진입 횟수를 계수했다.

| 입력 | 이전 | 이후 |
|---|---:|---:|
| issue 1개, MR 1개 | 2회 | 1회 |
| issue 100개, MR 1개 | 200회 | 1회 |
| 동일 입력의 동시 Swift 보드 요청 2개 | 각자 요청하던 경로 | 1회로 공유 |

패키징한 Swift/Rust 앱의 합성 smoke도 통과했다. 실제 preload를 쓰는 Electron 테스트와 혼동하지 않고 현재 native binary의 Rust 서비스·재연결·규칙·읽음·업무/활동·화면·독립 CLI 경로를 검사했다. Orca smoke는 실제 Unix socket/packaged CLI와 합성 provider/실행기를 사용했고 실제 회사 worktree나 agent를 생성하지 않았다. 두 smoke에서 소유한 앱·서버·프로필 정리를 확인했다.

회귀 원본은 [Swift WorkFlowTests](../native/tests/features/work/WorkFlowTests.swift), [서비스 테스트](../src-tauri/src/native_service.rs), [Orca 정책 테스트](../src-tauri/src/orca/policy.rs)에 있다. MR 검증 계수는 `candidate_mr_validation_is_measured_for_small_and_large_snapshots`에서 관측하며 production 계수 코드는 포함하지 않는다. 단위 fixture·패키지 합성 UI·회사 실계정 동기화는 각각 다른 증거다. 합성 검사를 실제 서버 계약이나 회사 화면 전체의 수동 검증으로 해석하지 않는다.

앱 전체 RSS나 실행 시간 개선율은 이번 변경에서 측정하지 않는다. 정규식 재컴파일 제거와 요청·분석 횟수 감소가 실제 메모리 사용량 감소율을 바로 의미하지는 않는다.

NativeHost의 production lifecycle과 synthetic smoke driver는 같은 private 상태를 공유한다. 분리할 이유는 있지만 종료·캡처·입력 수명 계약 변경이 커 이번에는 참고로 남겼다. 보존한 Electron/Tauri 호스트 삭제나 CLI 파서의 전면 통합도 하지 않았다.
