# nuuasify

Jira, Confluence, GitLab, Figma 알림을 한곳에 모아 보는 개인용 macOS 메뉴바 앱입니다. 새 알림을 확인하고 내 업무나 리뷰 요청으로 바로 이동할 수 있습니다.

<img src="apps/nuuasify/docs/images/inbox-service-logos-after.png" alt="Jira, GitLab, Confluence, Figma 알림을 서비스별로 모아 보는 nuuasify 데모 화면" width="600">

## 이 앱으로 할 수 있는 일

- **알림 훑어보기.** 서비스별로 접고 펼치거나 미읽음만 봅니다. 같은 Jira 티켓의 댓글, 상태 변경, 첨부처럼 가까운 활동은 묶어서 봅니다.
- **업무 이어가기.** 내 담당 티켓과 GitLab 리뷰 요청을 확인합니다. 티켓에서 연결된 MR을 보고, Confluence 알림에서 최근 수정이나 원문을 엽니다.
- **필요한 소식만 받기.** GitLab 자동 댓글은 알아보기 쉬운 문구로 바꾸고 이름별로 숨길 수 있습니다. Figma에서는 내 이름이 들어간 댓글, 참여한 스레드의 새 답글, 내 댓글에 달린 이모지 반응을 봅니다.

## 시작하기

1. 앱을 설치하고 메뉴바에서 nuuasify를 엽니다. 소스에서 빌드하려면 아래 명령을 사용하세요.
2. **계정**에서 필요한 서비스를 연결합니다. Jira와 Confluence는 Atlassian 연결을 공유합니다. Figma는 알림을 받을 파일 링크도 등록합니다.
3. macOS 배너를 받으려면 **설정 → 새 알림을 macOS에 표시**를 켜고 **배너 알림 종류**에서 받을 종류를 고릅니다. 같은 화면에서 내 활동을 숨기거나 자동 댓글 규칙의 표시 문구와 숨김 결과를 미리 볼 수 있습니다.

```sh
cd apps/nuuasify
npm ci
npm run pack:native
open native/build/nuuasify.app
```

소스 빌드에는 Node.js 22, Rust stable, Swift SDK와 Xcode Command Line Tools가 필요합니다. 이렇게 만든 앱은 현재 Mac 아키텍처용 ad-hoc 서명 검증본입니다. [설치와 업데이트](apps/nuuasify/README.md#설치와-업데이트)

## 더 알아보기

- [계정 연결](apps/nuuasify/README.md#계정-연결), [토큰 변경](apps/nuuasify/README.md#토큰-변경), [Figma 파일 관리](apps/nuuasify/README.md#figma-파일과-알림)
- [자동 댓글과 이름 필터](apps/nuuasify/README.md#자동-댓글-규칙-설정), [미읽음과 읽음 동기화 복구](apps/nuuasify/docs/unread-loading-recovery.md#현재-복구-방법)
- **에이전트에게 설치나 설정을 맡기려면** [에이전트 설정 가이드](apps/nuuasify/docs/agent-setup.md)를 첫 문서로 지정하세요.

터미널에서 실행 중인 앱의 업무와 알림을 조회하려면 [CLI](apps/nuuasify/README.md#cli)를 사용하세요. 에이전트도 [MCP](apps/nuuasify/docs/mcp-tools.md)를 통해 같은 앱에 연결할 수 있습니다. Jira 할당이나 GitLab 리뷰 요청에서 워크트리를 준비하려면 [Orca 업무 연동](apps/nuuasify/docs/orca-workflows.md)을 설정하세요.

## 개발과 배포

현재 앱은 SwiftUI/AppKit 화면과 Rust 코어·CLI를 사용합니다. 빌드와 검증은 [개발 가이드](apps/nuuasify/README.md#개발과-검증), 브랜치와 PR 기준은 [기여 규칙](CONTRIBUTING.md)을 참고하세요. GitHub Actions는 PR 이름, JavaScript, Rust·Swift 회귀 검사와 네이티브 패키징을 확인합니다.

- [Swift 설치 검증과 전환 기록](apps/nuuasify/docs/swift-native-migration.md#현재-상태), [UI 복원 기록](apps/nuuasify/docs/native-ui-parity.md), [이전 기능 감사](apps/nuuasify/docs/migration-parity-audit.md)
- [Electron·Tauri·Swift 용량과 메모리 비교](apps/nuuasify/docs/runtime-comparison.md)
- [개발 검증본과 정식 배포 경로](apps/nuuasify/DISTRIBUTION.md), [서드파티 고지](apps/nuuasify/THIRD_PARTY_NOTICES.md)

개인용 프라이빗 저장소입니다. 계정 파일, 인증 토큰, 실제 업무 캡처와 설치 빌드는 저장소에 올리지 않습니다.
