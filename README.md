# nuuasify

Jira, Confluence, GitLab의 알림과 업무를 한곳에 모으는 개인용 macOS 메뉴바 앱입니다. NUUA 업무 흐름에 맞춰 티켓과 MR 연결과 내 역할 표시를 제공하며, 로컬 CLI로 에이전트에서도 같은 정보를 조회할 수 있습니다.

## 주요 기능

- Jira, Confluence, GitLab 알림, 검색·제품 필터·미읽음 보기와 읽음 처리
- 내 업무 / 리뷰 요청 / 전체 티켓, 담당자·보고자·참조자 배지
- 댓글의 MR 링크와 티켓 키 연결, MR·파이프라인 상태와 Jira 상태 확인 안내
- Jira 변경 필드/이전·이후 값 표시, Confluence 최신 수정 비교와 원문 열기
- 본인 활동 숨김, MR/커밋 자동 댓글 요약과 본문 주체별 이름 필터
- JSON 없이 규칙/이름/표시 문구 편집, 저장 전 표시·숨김 미리보기
- 상태별 업무 그룹, 배포 상태, 메인/참고 MR과 상하위 업무 구분
- Jira 댓글 30초 / Confluence 페이지 업데이트 2분 묶음
- Jira QA 상태, 상태, 댓글 멘션과 첨부 변경의 연속 활동 요약, 원본 펼침과 일괄 읽음
- 초기 로딩 스켈레톤, 현재 데스크탑에서 열리는 메뉴바 창
- 에이전트용 읽기 전용 업무 조회·상세 컨텍스트·브리핑 CLI
- MCP 클라이언트의 알림·업무 조회와 명시적인 Orca 작업 결과 보고
- Orca에 리뷰·할당 업무를 연결하는 설정, 워크트리 준비·에이전트 실행과 결과 수신

## 시작하기

현재 앱은 SwiftUI/AppKit 화면과 Rust 서비스·CLI로 실행합니다. WebView, Node.js, Chromium/Electron을 동봉하지 않습니다. 빌드 대상은 macOS 12 이상이며 해당 구형 OS 실기기 검증은 별도입니다. 개발에는 Node.js 22, Rust stable, 호환되는 Swift SDK와 Xcode Command Line Tools가 필요합니다.

```sh
cd apps/nuuasify
npm ci
npm run pack:native
open native/build/nuuasify.app
```

이 명령은 현재 Mac 아키텍처의 개발 검증용 ad-hoc 서명 앱을 만듭니다. `npm start`, `pack:local`, `smoke`, `release`는 여전히 비교·호환성 확인용 Tauri 경로이며 Swift 앱으로 전환된 명령이 아닙니다. 빌드만으로 설치·실계정 확인까지 완료되지는 않습니다.

앱에서 계정을 연결합니다. 알림은 최근 변경과 자동 댓글을 읽기 쉬운 문구로 표시하며, 업무 화면은 담당 티켓과 리뷰 요청을 나눕니다. 자동 댓글을 숨기려면 **설정 → 자동 댓글 표시 → 규칙 편집**에서 MR/커밋 규칙의 ‘이 이름은 숨기기’를 선택하고 이름을 한 줄씩 입력한 뒤 저장하세요. 댓글을 올린 연동 계정이 아닌 본문에 적힌 사람 이름을 사용합니다.

Jira에서 같은 사람이 같은 티켓의 QA 상태, 상태, 댓글이나 멘션, 첨부파일을 첫 활동부터 5초 안에 변경하면 **연속 활동**으로 묶습니다. 계정, 사이트, 티켓과 작성자 ID가 모두 같아야 하며, 시간이 연쇄적으로 늘어나지 않습니다. 접힌 상태에서도 확인된 변경 전후와 멘션 여부를 보고, 제목을 눌러 댓글을 한 번 열면서 기존 설정에 따라 원본 알림을 함께 읽음 처리할 수 있습니다. 펼치면 원본 제목과 링크를 각각 확인할 수 있습니다.

기존 댓글과 첨부 추가의 2초 동시 활동 판정도 유지합니다. 추가 API 호출이나 새 대기 시간을 넣지 않으며, 확인 중인 댓글은 기존 템플릿 필터를 통과한 뒤 합쳐집니다. 서로 다른 동기화에서 이미 보낸 macOS 배너는 소급하여 묶지 않습니다.

설치용 앱 만들기와 다른 Mac에서 사용하는 방법은 [설치 가이드](apps/nuuasify/README.md#설치와-업데이트)를 참고하세요.

설치된 앱과 CLI가 있다면:

```sh
nuuasify brief --refresh
nuuasify work --attention
nuuasify context DEMO-2424 --full
```

`DEMO-2424`는 실제 티켓 키로 바꿉니다. CLI는 실행 중인 앱의 계정을 사용하며 일반 명령 결과는 JSON입니다.

MCP를 지원하는 에이전트에는 설치된 앱을 `--cli mcp` 인자로 등록할 수 있습니다. 기존 CLI와 같은 Rust 조회·캐시 정책을 사용하며 별도 HTTP 서버를 열지 않습니다. 등록 예시와 도구별 범위는 [MCP 연결 가이드](apps/nuuasify/docs/mcp-tools.md)를 참고하세요.

Orca 연동은 기본으로 꺼져 있습니다. **설정 → Orca 연동**에서 저장소를 불러오고, 리뷰 요청과 Jira 할당 각각을 끄기·워크트리 준비·에이전트 실행 중에서 선택합니다. Jira는 사이트, 프로젝트와 제목 접두어별 저장소를 지정하거나 연결된 작업 MR로 저장소를 확인하며, GitLab은 등록된 저장소의 원격 주소와 정확히 일치해야 합니다. 처음 조회한 기존 업무는 기준으로만 기록하고 새 자동 작업을 만들지 않습니다. 설정 방법과 실행·결과 수신 범위는 [Orca 업무 연동](apps/nuuasify/docs/orca-workflows.md)을 참고하세요.

## 문서

- [설치·계정 연결·화면 사용](apps/nuuasify/README.md)
- [자동 댓글 규칙 설정과 이름 필터](apps/nuuasify/README.md#자동-댓글-규칙-설정)
- [설정별 동작과 기본값](apps/nuuasify/README.md#설정-한눈에-보기)
- [CLI 명령과 에이전트 사용 사례](apps/nuuasify/README.md#cli)
- [MCP 등록과 도구별 조회·결과 보고 범위](apps/nuuasify/docs/mcp-tools.md)
- [Orca 업무 연동 설정과 에이전트 결과 수신](apps/nuuasify/docs/orca-workflows.md)
- [조회 범위·캐시·재시도 정책](apps/nuuasify/README.md#조회-범위와-캐시)
- [문제 해결](apps/nuuasify/README.md#문제-해결)
- [현재 설치·검증 상태와 Swift 전환 이력](apps/nuuasify/docs/swift-native-migration.md#현재-상태)
- [화면 보존과 작은 빨간 점 메뉴바](apps/nuuasify/docs/native-ui-parity.md)
- [이전 기능 복구와 검증 경계](apps/nuuasify/docs/migration-parity-audit.md)
- [Electron·Tauri·Swift의 조건별 용량·메모리 비교](apps/nuuasify/docs/runtime-comparison.md)
- [배포 경로와 정식 릴리스의 제한](apps/nuuasify/DISTRIBUTION.md)
- [서드파티 고지](apps/nuuasify/THIRD_PARTY_NOTICES.md)

## 저장소 범위

이 프라이빗 저장소는 nuuasify 앱 소스만 보관합니다. 다른 워크스페이스 프로젝트, 실제 업무 캡처·기록, REA 원본 추출물, 계정 저장 파일, 인증 토큰, 환경 변수와 설치용 빌드는 포함하지 않습니다.

다른 Mac에서는 빌드 후 계정을 다시 연결합니다. NUUA용 기본 서버 주소와 브랜드를 참고한 개인 설정은 소스에 남아 있으며, 회사 공식 배포물은 아닙니다.

## 팀 작업과 자동 검사

브랜치, 커밋, PR 제목과 본문은 [기여 규칙](CONTRIBUTING.md)을 따릅니다. PR 템플릿과 이름 형식 자동 검사도 같은 기준을 사용합니다.

최신 main에서 기능 브랜치를 만들고 PR을 올립니다. 필수 리뷰 승인은 없으며 작성자가 직접 Squash merge할 수 있습니다. main 직접 푸시와 강제 푸시는 제한되며 병합한 브랜치는 자동 삭제됩니다. 충돌은 PR 작성자가 최신 main을 반영한 뒤 해결합니다.

PR마다 GitHub Actions가 main과 합쳐진 코드에서 다음을 검사합니다.

- PR 브랜치와 제목 형식 및 type 일치 검사
- Node.js 22에서 JavaScript 문법 검사와 `npm test`
- macOS에서 Rust `native-core` 테스트·포맷·clippy, Swift 회귀 검사와 앱 패키징·임시 서명·번들 경계·CLI 검증

Tauri 패키징을 위한 UI 준비 단계와 Tauri 앱 빌드는 CI에서 실행하지 않습니다. CI 결과는 PR의 Checks에서 확인합니다. 현재 필수 통과 조건으로 강제하지는 않습니다. 충돌이 있는 PR은 GitHub에서 먼저 해결해야 하며, CI 성공이 동작이나 요구사항 전체를 보장하지는 않습니다.

실제 계정 연결, macOS 알림 권한, 키체인과 창 포커스는 설치한 Mac에서 확인합니다. `npm run pack:native` 후 `npm run smoke:native`로 실제 Swift 패키지와 CLI를 합성 계정으로 검사합니다. Tauri의 WKWebView 비교는 `pack:local`과 `smoke`를 사용합니다. 이 GUI 스모크는 로컬 검증이며 CI에서 실행하지 않습니다. CI에서는 앱 설치, 공증, 릴리스 게시도 하지 않습니다. 버전 변경과 DMG 배포는 기능 PR과 별도로 처리합니다.
