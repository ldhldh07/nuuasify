# Electron, Tauri, Rust + Swift 비교

2026년 11월 2일 HOME Mac에서 보존한 세 앱을 동일 합성 데이터로 비교합니다. 기존 회사 Mac의 실계정 측정은 장비, 입력과 측정 도구가 달라 별도의 역사 기록으로 유지합니다. 이 측정 단계에는 설치 앱을 교체하지 않았습니다. 이후 회사 Swift 설치와 최신 변경은 [현재 상태](swift-native-migration.md#현재-상태)에 기록합니다. 이 문서의 수치는 아래 보존 패키지에 한정하며 PR37 설치본을 새로 측정한 결과가 아닙니다.

## 비교 대상과 크기

| 구현 | 기준 | 번들 논리 바이트 | MB |
| --- | --- | ---: | ---: |
| Electron 44.9 / Node 서비스 | PR21 보존 패키지 | 273,921,923 | 273.92 |
| Tauri / WKWebView / Rust | 동일 Rust 비교 기준 패키지 | 14,548,498 | 14.55 |
| SwiftUI / AppKit / Rust | PR31 기존 UI 복원 패키지 | 10,154,823 | 10.15 |

MB는 1,000,000 bytes입니다. 크기는 symlink를 중복 합산하지 않은 일반 파일 크기 합계이며 ZIP/DMG 압축 크기, 파일 시스템 할당 블록이나 메모리가 아닙니다. Tauri는 Electron보다 94.7%, Swift는 Electron보다 96.3% 작습니다. Swift는 Tauri보다 30.2% 작습니다. Swift 번들은 Electron의 약 3.7% 크기입니다.

Electron은 PR20 이후 댓글 추가 조회 수정이 포함된 PR21 보존본입니다. 실행 파일만으로는 JS 소스를 식별할 수 없으므로 `app.asar` 해시도 기록합니다. main/service/Jira 댓글 상세/인박스 view의 패키지 소스가 해당 소스와 일치함을 대조했으며, 전체 ASAR 파일의 소스 일치 감사를 했다는 뜻은 아닙니다.

Tauri와 Swift는 동일 production Rust 서비스의 비교본입니다. Swift는 기본 스타일의 최초 시제품이 아니라 기존 500×400 UI를 복원한 PR31 패키지입니다. 이번 규칙 캐시 최적화 전의 바이너리를 별도로 보존해 측정하므로, 서로 다른 호스트 비교에 새 캐시 효과를 섞지 않습니다. Electron은 역사적 JS 서비스이므로 세 버전 비교는 언어 하나의 효과를 분리한 실험이 아닙니다.

## 메모리 측정 조건

- HOME Mac17,8, arm64, macOS 27.0.1, RAM 24GiB.
- 합성 계정 2개, Jira 댓글 500개와 GitLab 알림 1개, 업무 티켓 1개. 회사 계정, 토큰과 키체인은 사용하지 않습니다.
- 기존 사용자 앱과 상시 서비스를 유지하고 측정 앱 하나만 새 격리 프로필로 실행합니다.
- Electron → Tauri → Swift → Swift → Electron → Tauri → Tauri → Swift → Electron 순서로 각 3회 실행합니다.
- 시작 후 40초 예열, hide/show 각각 5초 안정 후 10회 측정합니다. 각 호스트 상태별 30표본입니다. 표본 사이 1초 대기 외에 조회 도구 실행 시간도 들어갑니다.
- 알림 수, 두 계정의 동기화/오류/대기 상태, 실제 업무 조회를 확인합니다. 데스크탑 알림은 꺼 중복 배너를 방지합니다.
- 메모리는 `proc_pid_rusage(RUSAGE_INFO_V0).ri_phys_footprint`의 소유 프로세스별 커널 청구량 합계입니다. RSS, 공유 페이지를 중복 제거한 고유 RAM이나 회사에서 사용한 `footprint` 도구의 집합 계산과 같다고 가정하지 않습니다.
- LaunchServices가 만든 별도 coalition과 정확한 앱 경로로 프로세스를 확인합니다. Electron main/renderer/GPU/network와 Tauri WebKit helper를 포함하고, unrelated WebKit/Electron 프로세스는 제외합니다. 표본 전후 프로세스 집합과 시작 시각을 확인합니다.
- PID별 순차 조회이므로 원자적인 동시 snapshot은 아닙니다. 중앙값뿐 아니라 범위와 모든 표본을 보존하며 표시 직후 일시적인 큰 값도 버리지 않습니다.

Electron에는 현재 앱의 fixture hook이 없습니다. 원본 패키지를 변경하지 않고 loopback Node inspector로 빈 격리 프로필을 확인한 뒤 원래 AccountStore에 합성 세션 계정을 넣고, 기존 서비스가 공유하는 provider만 같은 HTTP fixture로 연결합니다. 실제 JS 서비스, 캐시, 30초 poll, IPC와 renderer는 유지합니다. 주입을 끝내면 inspector 연결과 리스너가 모두 종료됐는지 확인한 후 측정합니다. Tauri/Swift는 패키지의 기존 보호된 fixture hook을 사용합니다. 이 주입 방식 차이는 비교 한계입니다.

Electron 측정용 연결의 초기화 경쟁 때문에 표본을 얻기 전 실패한 시도가 두 번 있었습니다. `whenReady` 이전 프로필 확인과 `process.mainModule` 초기화 가정을 제거했습니다. 실패한 앱/소켓/프로필 정리를 확인하고, 정상 완료한 앞 4회와 이어서 완료한 5회를 합칩니다. 합계 9회의 원래 순서와 모든 유효 표본을 유지하며 실패 원인과 두 수집 구간도 원본 JSON에 남깁니다. 메모리가 큰 표본을 제거한 것이 아닙니다.

```sh
node apps/nuuasify/scripts/benchmark-native.mjs \
  --electron /absolute/path/to/preserved-electron.app \
  --tauri /absolute/path/to/preserved-tauri.app \
  --native /absolute/path/to/preserved-swift.app \
  --order electron,tauri,native,native,electron,tauri,tauri,native,electron \
  --output /absolute/path/to/isolated-results
```

## 메모리 결과

| 구현 | 숨김 중앙값 | 표시 중앙값 | 숨김 전체 범위 | 표시 전체 범위 |
| --- | ---: | ---: | ---: | ---: |
| Electron | 167.75MiB | 187.82MiB | 165.19–188.30MiB | 172.47–389.62MiB |
| Tauri / Rust | 112.78MiB | 128.52MiB | 109.41–118.13MiB | 121.96–247.41MiB |
| Swift / Rust | 44.22MiB | 46.11MiB | 42.63–55.31MiB | 41.45–59.97MiB |

각 셀의 중앙값은 해당 호스트 3회에서 모은 상태별 30표본 전체의 중앙값입니다. 실행별 중앙값의 중앙값과는 다릅니다. 원본 JSON에는 실행별 중앙값도 함께 보존합니다.

이번 조건에서 Electron 대비 Tauri는 숨김 32.8%/표시 31.6%, Swift는 숨김 73.6%/표시 75.4% 적었습니다. Swift는 Tauri 대비 숨김 약 60.8%/표시 약 64.1% 적었습니다. 이는 이번 실행 조건의 커널 청구량 비교이며 모든 Mac과 장시간 사용에서 같은 비율을 보장하지 않습니다.

Swift 표시 표본은 실행에 따라 41.45–59.97MiB로 달랐습니다. 이전 UI 복원 직후의 58.95MiB와 이번 46.11MiB는 같은 바이너리를 서로 다른 시점에 실행한 결과입니다. 새 코드의 추가 RAM 절감으로 해석하지 않습니다. Electron/Tauri의 표시 직후 큰 값도 범위와 원본에 남겼습니다.

[세 런타임 측정 원본](measurements/three-runtimes-2026-11-02.json)에 바이너리/ASAR 해시, 구간별 수집 시각, 모든 프로세스 표본, 실행별 중앙값, 실패 시도와 정리 결과를 기록합니다. 호스트 로컬 경로만 `$WORKTREE`/`$HOME`으로 치환했습니다.

## 내부 규칙 캐시

기존 Rust 서비스는 snapshot과 새 알림의 사전 필터링에서 같은 규칙의 정규식을 반복 컴파일했습니다. 서비스별 `RuleFormatter`가 현재 정상 규칙 한 세트만 보관하도록 바꿉니다. 전체 설정을 비교하므로 규칙 순서, 패턴, flags, 제목/설명, 사용 여부와 주체 필터가 바뀌면 다시 컴파일합니다. 본문과 매칭 결과를 캐시하지 않아 새 본문은 매번 현재 입력으로 분류합니다.

실제 매칭은 짧은 전용 캐시 잠금을 놓은 뒤 immutable 규칙 참조로 수행합니다. 설정이 동시에 바뀌어도 각 호출은 자신이 요청한 규칙을 사용합니다. 이전 세트는 진행 중 호출이 끝나면 해제되고, 편집 미리보기는 운영 캐시를 변경하지 않습니다. 잘못된 규칙 입력은 기존 passthrough 정책을 유지하며 이전 정상 규칙을 잘못 적용하지 않습니다. 알림 발송 전 필터링 순서와 본문 사전 조회 정책은 유지합니다.

같은 합성 입력과 optimized Rust 빌드에서 10회 예열 후 200회 반복을 7번 측정했습니다. 값은 반복당 wall-clock 시간의 중앙값입니다.

| 입력 | 이전 | 캐시 적용 후 | 해석 |
| --- | ---: | ---: | --- |
| 댓글 1개 반복 | 0.08193ms | 0.00246ms | 재컴파일 비중이 큰 작은 입력에서 약 97% 단축 |
| 댓글 501개 | 1.17846ms | 1.17593ms | 범위가 겹쳐 전체 처리 개선 입증 못함 |

순수 포맷 함수의 측정이며 앱 CPU, 네트워크 지연이나 RAM 감소율이 아닙니다. 컴파일 결과를 유지하므로 RAM은 소폭 늘 수 있습니다. 비교 실행은 순차 before/after이며 일부 검증 작업과 겹쳤을 수 있어 작은 차이를 성능 향상으로 해석하지 않습니다. 패키지 메모리 비교에는 이 변경 전 보존본을 사용합니다.

[규칙 캐시 측정 원본](measurements/rule-cache-2026-11-02.json)에 전후 각각 14개 반복 구간의 총 시간, 입력 수, 전후 소스와 범위를 보존합니다. 합성 입력은 기본 규칙 2개와 `Alice mentioned this issue in a commit of Team / App on branch fix/example:\nfix: synthetic benchmark` 본문이며, 각 호출의 반환값을 Rust `black_box`로 소비해 제거되지 않게 했습니다.

## 검증과 한계

규칙 변경/초기화/활성 상태/주체 필터/본문 변경, 같은 규칙 재사용과 교체 해제, 서비스별 격리와 동시 설정 변경을 회귀 검사합니다. 측정용 앱, helper, control socket과 임시 프로필은 종료 확인 후 정리하며 사용자 기존 앱과 상시 서비스는 종료하지 않습니다.

변경 후 JavaScript 270개, Rust 기본 빌드 lib 118개/bin 132개와 native-core 118개, Swift store/model 110개와 업무 26개/스크롤 GUI 28개, bridge/종료 검사를 통과했습니다. 양 Rust 구성의 Clippy와 format 검사를 통과했습니다. 캐시를 적용한 실제 Swift 패키지의 합성 스모크에서 재시도/규칙·주체 필터/읽음/업무/상세/CLI를 검사하고 예상 밖 네트워크 0회와 앱·소켓·프로필 정리를 확인했습니다. 엄격한 ad-hoc 서명 검사도 통과했습니다.

별도 검증한 캐시 적용 Swift 패키지는 10,155,479B이며 실행 파일 SHA256은 `efb1b54e5645acd96a06573bd1bef70e5f893e4a66c8d64ec863831e10531b48`입니다. 위 세 호스트 비교에 쓴 보존본보다 656B 크며 이 패키지의 RAM을 다시 측정한 것은 아닙니다. 이 캐시/측정 단계에는 기본 npm 패키징이 Tauri였고 회사 설치를 진행하지 않았습니다. 현재도 명령 경로는 구분해 보존하지만 회사 설치 앱은 후속 Swift 버전으로 교체됐습니다. 여기의 RAM 수치를 최신 바이너리에 승계하지 않습니다.

CPU/전력/전체 화면 peak, 장시간 실계정 사용과 회사 설치 앱을 이번 비교로 검증했다고 주장하지 않습니다. [기존 회사 Electron/Tauri 기록](tauri-migration.md#8-성능과-측정-방법), [Swift 전환 기록](swift-native-migration.md), [UI 복원 기록](native-ui-parity.md)은 각각의 당시 조건과 한계를 보존합니다.
