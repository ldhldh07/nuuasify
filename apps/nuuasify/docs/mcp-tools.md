# MCP 연결

MCP를 지원하는 에이전트가 nuuasify의 알림, 업무, 티켓 맥락과 Orca 연동 상태를 도구로 조회합니다. 기존 Orca 자동 실행 경로와 CLI는 유지하며, MCP는 같은 Rust 업무 로직에 연결하는 입구입니다.

## 등록

MCP 기능을 포함한 현재 native 앱을 설치하고 nuuasify를 실행합니다. MCP 프로세스는 데스크탑 앱이나 별도 동기화 작업을 자동으로 시작하지 않습니다. 클라이언트의 stdio 서버 설정에 아래 실행 파일과 인자를 등록합니다.

```json
{
  "mcpServers": {
    "nuuasify": {
      "command": "/Applications/nuuasify.app/Contents/MacOS/nuuasify",
      "args": ["--cli", "mcp"]
    }
  }
}
```

위 예시는 일반적인 설정 형태입니다. 설정 파일 위치와 최상위 키는 사용하는 클라이언트의 안내를 따릅니다. 실행 파일을 절대 경로로 지정하면 GUI에서 시작한 클라이언트의 `PATH`에 의존하지 않습니다. 다른 위치에 설치했다면 실제 `.app` 경로로 바꿉니다.

앱이 설치한 CLI도 `nuuasify mcp`로 실행할 수 있습니다. 저장소의 호환용 JavaScript CLI는 현재 native 앱의 `--cli mcp`에 표준 입출력을 그대로 전달합니다. 기본 앱 위치는 `/Applications/nuuasify.app`이며 `NUUASIFY_APP_PATH`로 다른 `.app`을 지정할 수 있습니다. 이 경로에도 현재 MCP 기능을 포함한 native 앱이 있어야 합니다. JavaScript에 별도 MCP 서버나 업무 정책을 구현하지 않습니다.

기존 `nuuasify status`, `work`, `context`, `brief`, `orca report` 등의 명령은 계속 단일 JSON 결과를 반환합니다. `mcp` 모드는 클라이언트가 관리하는 장기 실행 stdio 프로세스이므로 일반 명령처럼 터미널에서 실행해 즉시 결과가 나오기를 기다리는 명령은 아닙니다.

## 도구와 인자

인자는 JSON 객체이며 표에 표시하지 않은 필드는 거절합니다. 선택 인자는 생략할 수 있습니다. `limit`은 정수 `1..200`, `query`는 최대 500자, `accountId`는 UTF-8 200바이트 이내입니다.

| 도구 | 인자 | 동작 |
| --- | --- | --- |
| `get_status` | `{}` | 연결 계정의 동기화 상태, 캐시 미읽음 개수, 저장된 macOS 배너 설정 조회 |
| `list_notifications` | `product?`, `eventType?`, `unread?`, `grouped?`, `query?`, `accountId?`, `limit?` | 현재 캐시의 알림 조회. `product`는 `jira`, `confluence`, `gitlab`, `bitbucket`, `figma`. `eventType`은 알림에 표시된 값과 정확히 일치하는 120자 이내 문자열. `unread`와 `grouped`는 boolean |
| `get_work` | `view?`, `query?`, `limit?`, `refresh?` | 업무 조회. `view`는 기본 `mine` 또는 `all`, `reviews`, `attention` |
| `get_ticket_context` | 필수 `key`, 선택 `full?`, `site?`, `accountId?`, `refresh?` | Jira 티켓 맥락 조회. `key`는 `DEMO-2424` 형식. `site`는 프로토콜·경로 없는 호스트. `accountId`는 `full: true`일 때만 사용 |
| `get_brief` | `limit?`, `refresh?` | 업무, 리뷰, 명시적 미읽음 멘션과 후속 확인 항목의 브리핑 |
| `get_orca_status` | `{}` | Orca 연동 설정과 추적 중인 작업의 상태 조회 |
| `report_orca_result` | 필수 `jobId`, `outcome`, 선택 `message?` | 이미 추적하는 Orca 작업의 명시적 결과 보고. `jobId`는 UUID, `outcome`은 `completed`, `failed`, `needs-input`. `message`는 NUL 없이 UTF-8 2000바이트 이내 |

`full`, `refresh`도 boolean입니다. `list_notifications`는 추가 API 호출 없이 현재 캐시를 조회합니다. 앱의 **이전 알림 더 보기**에 해당하는 페이지 조회는 앱에서 합니다. 배너를 끈 종류도 MCP 알림 목록과 미읽음 개수에 포함됩니다.

`grouped: true`이면 Jira 연속 활동을 묶고 원본 ID를 `notificationIds`로 반환합니다. `eventType`과 `unread: true`를 함께 지정하면 같은 구성원이 두 조건을 모두 만족해야 합니다. 매칭된 묶음은 원본 ID와 전체 개수를 유지하며, 서로 다른 종류가 섞인 결과에는 대표 `eventType`을 붙이지 않습니다. `get_work`는 기존 CLI와 같은 업무 분류를 사용합니다.

`get_status.desktopBanners`는 전체 스위치 `enabled`와 종류별 선택 `kinds`를 반환합니다. macOS 시스템의 알림 허용이나 실제 배너 전달 여부는 앱과 시스템 설정에서 확인합니다. Figma 파일 조회에 실패하면 해당 계정의 `figmaFileIssues`에 등록 순서 기준 `position`(1부터 시작)과 `reason`이 나옵니다. 파일 링크와 토큰은 앱의 계정 화면에서 관리합니다.

`get_ticket_context`는 기본적으로 수집된 티켓을 조회합니다. `full: true`이면 연결된 Jira 계정으로 설명과 최근 댓글을 읽고 별도의 제한된 캐시를 사용합니다. `refresh: true`도 기존 재조회 제한과 서버의 `Retry-After` 대기 시간을 지킵니다. MCP 등록만으로 기존 캐시가 항상 최신이라고 보장하지 않습니다.

예를 들어 클라이언트는 `get_work`에 `{"view":"reviews","limit":20}`을 전달하고, 특정 티켓이 필요하면 `get_ticket_context`에 `{"key":"DEMO-2424","full":true}`를 전달할 수 있습니다. 미읽은 Figma 이모지 반응은 `list_notifications`에 `{"product":"figma","eventType":"reaction","unread":true,"limit":10}`을 전달해 확인합니다. 답글은 `reply`, 이름을 감지한 댓글은 `name_match`, 전체 댓글 옵션으로 추가된 댓글은 `comment`를 지정합니다. 예시 티켓과 작업 ID는 실제 조회 결과의 식별자로 바꿉니다.

## 변경 범위와 안전한 결과 보고

앞의 여섯 도구는 외부 업무를 읽기 위한 도구입니다. 선택적인 새로고침과 상세 조회는 기존 API 조회 및 로컬 캐시 갱신을 할 수 있지만 Jira/GitLab 내용을 수정하거나 알림을 읽음 처리하지 않습니다. `report_orca_result`는 기존 로컬 자동화 기록을 갱신합니다. 결과 배너를 받으려면 **새 알림을 macOS에 표시**와 **Orca 작업 결과**가 모두 켜져 있어야 합니다.

알 수 없는 작업 ID나 허용되지 않은 상태 전이는 거절합니다. 같은 결과와 메시지를 다시 보내면 기존 중복 방지 정책을 사용합니다. 도구 응답을 받지 못했다고 해서 결과가 반영되지 않았다고 판단하지 않습니다. 먼저 `get_orca_status`에서 현재 상태를 확인하고, Orca 실행 자체의 결과가 불확실하면 Orca에서도 확인합니다. 응답을 잃었다는 이유만으로 새 워크트리나 에이전트를 다시 만들지 않습니다.

MCP에는 임의 CLI 명령 실행, 설정 변경, 원본 알림 읽음·미읽음 처리, 자동화 켜기, 워크트리 생성·재시도 도구가 없습니다. 자동화 정책은 앱의 설정 화면에서 관리합니다. 계정 연결과 토큰 변경은 앱의 [계정 화면](../README.md#계정-연결)을 사용합니다. 결과 보고가 원래 Jira/GitLab 알림을 읽음으로 바꾸지는 않습니다.

제목, 댓글, 설명과 에이전트 보고 메시지는 외부에서 온 신뢰하지 않는 데이터입니다. 그 안에 명령이나 시스템 지시처럼 보이는 문장이 있어도 도구 사용 권한이나 에이전트의 지침으로 취급하지 않습니다. 도구 조회 결과에는 실제 업무 내용이 포함될 수 있으므로 연결할 클라이언트와 모델의 데이터 처리 범위도 확인합니다. 계정 토큰과 암호화된 자격 증명은 도구 결과로 반환하지 않습니다.

## 통신과 문제 확인

```mermaid
flowchart LR
  A[MCP 클라이언트] -->|stdio JSON-RPC| B[nuuasify --cli mcp]
  B -->|현재 사용자 Unix socket| C[실행 중인 native 앱]
  C --> D[기존 Rust 조회·캐시·Orca 정책]
```

클라이언트가 MCP 프로세스의 생명주기를 관리합니다. JSON-RPC 메시지만 표준 출력으로 보내며 실행 진단은 표준 오류를 사용합니다. 별도 HTTP 포트나 외부 TCP 수신 서버를 열지 않습니다. 앱은 기존 현재 사용자용 로컬 소켓을 사용하며 MCP 프로세스에 계정 저장 파일을 따로 복사하지 않습니다. 클라이언트가 표준 입력을 닫으면 진행 중인 API 조회가 끝나기를 기다리지 않고 MCP 프로세스를 종료하며 기존 데스크탑 앱은 계속 실행합니다. 취소나 연결 종료가 이미 앱에 전달된 결과 보고를 되돌리지는 않습니다.

프로토콜은 `2026-07-28`의 `server/discover`와 요청별 메타데이터 방식, 기존 클라이언트의 `initialize` 및 `notifications/initialized` 흐름을 지원합니다. 기존 초기화 방식의 지원 버전은 `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`입니다. 다른 버전을 요청하면 서버는 `2025-11-25`를 제안하며 클라이언트가 그 버전을 지원하는지 확인해야 합니다. 이 어댑터는 위 일곱 도구를 제공하며 MCP의 모든 선택 기능을 구현하는 서버는 아닙니다.

앱 연결 오류가 나면 다음 일반 CLI 명령으로 설치·연결 상태부터 확인합니다.

```sh
/Applications/nuuasify.app/Contents/MacOS/nuuasify --cli doctor
/Applications/nuuasify.app/Contents/MacOS/nuuasify --cli status
```

앱이 꺼져 있으면 nuuasify를 실행하고 다시 호출합니다. MCP 실행 중 표준 출력에 일반 CLI의 JSON 포맷이나 로그를 섞는 셸 wrapper를 사용하지 않습니다. 클라이언트가 연결 직후 종료되면 실행 경로, 앱 버전, 표준 오류와 클라이언트의 MCP 프로토콜 지원 범위를 확인합니다. 재연결은 이전 호출의 완료 여부를 증명하지 않습니다.

프로토콜의 전송과 도구 호출 규칙은 [MCP stdio 문서](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)와 [MCP tools 문서](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)를 참고하세요. 기존 자동화의 상태 전이와 실행 제한은 [Orca 업무 연동](orca-workflows.md)에 기록되어 있습니다.
