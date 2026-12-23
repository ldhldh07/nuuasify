# nuuasify 사내 배포

대상은 NUUA 계정을 가진 macOS 사용자입니다. 설치한 사람은 자기 계정으로 연결하며, 개발자의 계정 파일/키체인/토큰을 복사하지 않습니다. 에이전트, Git, Node 없이 앱과 동봉 CLI를 사용할 수 있습니다.

## 현재 빌드와 설치 경로

2026-11-03 PR37 설치 확인 시점의 회사 앱은 **SwiftUI/AppKit + Rust**, 버전 `0.12.24`입니다. 회사 Mac에서 기존 계정·설정을 보존해 설치하고 GitLab/Atlassian 두 계정의 새 동기화를 확인했습니다. 이는 정식 Developer ID 서명·공증 배포를 완료했다는 뜻이 아닙니다. 소스·바이너리 식별과 확인 범위는 [현재 설치 기록](docs/swift-native-migration.md#현재-상태)에 보존합니다.

| 용도 | 명령 (`apps/nuuasify`에서 실행) | 산출물 / 제한 |
| --- | --- | --- |
| 현재 Swift 앱의 개발 검증본 | `npm run pack:native` | `native/build/nuuasify.app`, 현재 Mac 아키텍처, ad-hoc 서명 |
| Swift 합성 GUI/CLI 검증 | `npm run smoke:native` | 격리 프로필·loopback provider, 회사 계정 미사용 |
| Swift 서명·공증 및 업데이트 배포 준비 | `npm run release:native` | 현재 Mac 아키텍처용 DMG와 서명된 `appcast.xml` |
| Swift 개인용 Sparkle 빌드 | `npm run release:native:local` | 현재 Mac에서 사용할 ad-hoc 서명 DMG와 서명된 `appcast.xml` |
| Tauri 비교 검증본 | `npm run pack:local` / `npm run smoke` | `src-tauri/target/release/bundle/macos/nuuasify.app` |
| Tauri 로컬 DMG | `npm run dmg:local` | 공증 배포본 아님 |
| 기존 정식 릴리스 절차 | `npm run release` | 아래 Tauri arm64/x64 서명·공증 경로 |

`release:native`는 Swift 배포 전용입니다. 기존 `release` 명령은 Tauri 배포 절차입니다. 로컬 `pack:native`는 ad-hoc 서명 앱을 만들며 업데이트 피드를 사용하지 않습니다.

## 사용자 설치

정식으로 공유할 때의 절차입니다. 현재 Swift 개발 검증본을 공증된 DMG로 안내하지 않습니다.

1. 해당 호스트와 아키텍처용으로 서명·공증을 확인한 배포본을 받아 Applications에 앱을 복사합니다.
2. 앱을 실행하고 이메일, 서버, 본인 토큰을 입력합니다. 저장 또는 종료할 때까지 사용을 선택합니다.
3. 필요한 경우 설정에서 로그인 자동 실행과 macOS 알림을 선택합니다.
4. 스크립트 사용자는 설정의 CLI 설치를 누르고 새 터미널에서 `nuuasify doctor`로 확인합니다.

```sh
nuuasify start
nuuasify brief --refresh
nuuasify work --attention --refresh
```

`start`는 창을 띄우지 않고 백그라운드 앱과 로컬 소켓을 준비합니다. 최초 계정 연결은 앱에서 합니다. CLI는 실행 중인 앱의 계정을 재사용하고 토큰을 반환하지 않습니다. 같은 macOS 사용자로 실행되는 로컬 도구가 소켓에 접근할 수 있으므로, 사용자가 실행하는 스크립트의 신뢰 경계는 그대로 적용됩니다. 별도 TCP 서버는 없습니다.

## Swift 앱 배포와 업데이트

처음에는 공증된 DMG를 열어 앱을 Applications로 옮깁니다. 그다음부터 앱 설정 상단에서 새 버전을 확인하고 **업데이트**로 설치할 수 있습니다. 확인 결과는 설정에 표시되고, 다운로드와 설치 및 재시작은 Sparkle이 처리합니다.

앱 창을 열면 최대 한 시간에 한 번 새 버전을 확인합니다. 설치 가능한 버전이 있으면 알림 화면 하단에도 **업데이트** 버튼이 표시됩니다.

1. 배포할 Mac에 Developer ID Application 인증서와 개인 키를 설치하고, `notarytool`에 공증용 Keychain 프로필을 등록합니다.
2. [Sparkle 2.11.0](https://github.com/sparkle-project/Sparkle/releases/tag/2.11.0)의 `bin/generate_keys --account nuuasify-updates`로 배포용 업데이트 키를 한 번 생성합니다. 개인 키는 Keychain에 보관하고 후속 배포에서도 같은 키를 사용합니다.
3. `CSC_NAME`에 Developer ID Application 인증서 이름, `APPLE_KEYCHAIN_PROFILE`에 공증용 프로필, `NUUASIFY_APPCAST_URL`에 실제 HTTPS 업데이트 피드 URL을 지정합니다. URL은 `/appcast.xml`로 끝나야 합니다. 다른 Sparkle Keychain 계정을 사용하면 `NUUASIFY_SPARKLE_KEY_ACCOUNT`도 지정합니다.
4. 다음 업데이트를 만들기 전에 앱 버전을 높이고 `npm run release:native`를 실행합니다. `dist/swift-VERSION-arm64/` 또는 `dist/swift-VERSION-x64/`에 공증된 DMG와 서명된 피드가 생성됩니다.
5. DMG를 피드와 같은 HTTPS 디렉터리에 먼저 업로드한 뒤 `appcast.xml`을 게시합니다. Apple Silicon과 Intel 배포본을 함께 운영하면 아키텍처마다 별도의 피드 URL을 사용합니다.

GitHub에 소스를 머지하는 것과 피드에 새 버전을 게시하는 것은 별개입니다. 기존 로컬 앱은 공증 배포본을 처음 한 번 직접 설치해야 합니다.

### 개인용 Sparkle 피드

`npm run release:native:local`은 현재 Mac에서 설치할 DMG와 서명된 피드를 `dist/swift-VERSION-arm64-local/` 또는 `dist/swift-VERSION-x64-local/`에 만듭니다. 이 DMG는 ad-hoc 서명을 사용합니다. 피드와 업데이트 파일은 별도의 Sparkle 키로 서명하고, 이후 배포에도 같은 키체인 계정 `nuuasify-local-updates`의 키를 사용합니다.

기본 주소는 `http://localhost:47631/appcast.xml`입니다. 처음에는 DMG에서 앱을 Applications로 옮기고, 이 Mac에서만 접근할 수 있게 피드 폴더를 제공하세요.

```sh
python3 -m http.server 47631 --bind 127.0.0.1 --directory dist/swift-VERSION-arm64-local
```

다음 버전을 만들 때는 앱 버전을 높이고 같은 키와 피드 주소를 사용합니다. 기존 피드 폴더에 새 DMG를 먼저 복사한 뒤 `appcast.xml`을 교체하면, 창을 열거나 설정에서 확인할 때 새 버전을 보여줍니다. 피드 주소를 변경하면 해당 주소를 포함한 앱을 처음 한 번 다시 설치해야 합니다. 사용 중인 피드 주소에 다른 사람의 자료나 키를 두지 않습니다.

## Tauri 릴리스 담당자

다음은 보존한 Tauri 배포 스크립트의 절차입니다. 저장소 루트에서 `cd apps/nuuasify` 후 실행합니다.

유효한 **Developer ID Application 인증서와 개인 키**를 서명할 Mac의 키체인에 설치합니다. 발급, 회사 계정 선택, 자격 입력은 계정 소유자가 수행합니다. 인증서 파일/개인 키/공증 자격은 저장소에 넣지 않습니다.

공증 자격은 `xcrun notarytool store-credentials`를 통해 키체인 프로필로 보관합니다. 앱의 사용자 토큰 저장용 키체인과는 별개의 배포자 자격입니다.

```sh
export CSC_NAME='Developer ID Application: YOUR ORGANIZATION (TEAMID)'
export APPLE_KEYCHAIN_PROFILE='nuuasify-notary'
npm ci
npm test
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run release
```

`release`는 자격이 없거나 임시 서명으로 설정된 경우 빌드 전에 실패합니다. Tauri가 Rust 실행 파일과 웹 UI 리소스로 구성된 arm64/x64 앱에 hardened runtime + Developer ID 서명을 적용합니다. Node 실행 파일이나 JS 서비스는 동봉하지 않습니다. 스크립트가 `CSC_NAME`을 Tauri의 `APPLE_SIGNING_IDENTITY`와 서명 설정으로 전달하며, 공증은 기존 `APPLE_KEYCHAIN_PROFILE`을 사용해 `notarytool`로 별도 수행합니다. 공증 결과가 `Accepted`인 경우에만 다음 단계로 진행합니다.

먼저 앱의 공증 티켓을 staple하고 서명, Gatekeeper, 동일 실행 파일의 CLI와 Node/Electron 리소스가 없는지 검증합니다. 그 앱으로 DMG와 ZIP을 만들며, DMG도 서명, 공증, staple 검사를 통과해야 합니다. 두 아키텍처가 모두 통과한 뒤 `dist/nuuasify-VERSION-{arm64,x64}.{dmg,zip}`과 SHA256SUMS를 생성합니다. 업로드/공개는 자동으로 하지 않습니다. `npm run pack:local`과 `npm run dist`는 이 릴리스 검증을 대신하지 않습니다.

```sh
npm run release:check -- src-tauri/target/aarch64-apple-darwin/release/bundle/macos/nuuasify.app
npm run release:check -- src-tauri/target/x86_64-apple-darwin/release/bundle/macos/nuuasify.app
```

실제 공유 전에는 개발에 사용하지 않은 Mac에서 다운로드→설치→첫 실행→키체인 동의/임시 사용→CLI→업데이트를 확인합니다. Intel 빌드 생성과 실제 Intel Mac 실행 검증은 다릅니다. 회사의 별도 앱 허용 정책이 있다면 서명, 공증만으로 그 허용을 보장하지는 않습니다.

## 개인 데이터와 업데이트

계정은 `~/Library/Application Support/nuuasify`에 있고 앱 번들 밖에 보관합니다. 이전 계정 파일은 최초 실행 때 암호문 그대로 새 경로에 복사하며 원본은 보존합니다. 기존 암호화 키와 번들 ID를 유지하며, Rust 저장소 어댑터가 기존 Electron 암호화 형식을 읽고 씁니다. 새 서명의 앱이 키체인 접근 동의를 다시 요청할 수 있고, 이 승인과 실제 계정 동기화는 설치한 Mac에서 확인해야 합니다. 키체인을 읽지 못했다고 기존 키나 계정 파일을 초기화하지 않습니다. 업데이트 전 앱을 종료하고 같은 위치에서 앱 번들을 교체합니다. CLI 런처는 그 설치 경로를 재사용합니다. 설치 CLI는 이미 있는 다른 프로그램을 덮어쓰지 않습니다.

배포 빌드에 계정 파일, `.env`, 인증서/개인 키, 캡처, 사내 실제 데이터나 로컬 workflow를 넣지 않습니다. 앱 패키지는 명시된 소스/정적 자원/CLI/설치 스크립트/서드파티 고지만 포함합니다.

## 현재 제한

- 최초 연결은 수동 API 토큰입니다. 사내망/VPN, 개인별 API, 프로젝트 권한과 회사 토큰 정책이 적용됩니다.
- Atlassian 알림은 현재 GraphQL 피드를 사용합니다. OAuth 전환 전에 알림 조회/읽음 API의 지원 범위부터 검증해야 하며, 외부 고객용 제품 배포 준비가 끝났다는 의미가 아닙니다.
- 키체인을 사용하지 않는 계정은 앱 종료 후 다시 연결해야 합니다. 서버 작업/완전 headless 데몬과 OAuth는 별도 단계입니다.
- 코드에 릴리스 절차가 있어도 Developer ID/공증 자격이 없으면 정식 배포본을 만들 수 없습니다. `pack:local`은 개인 개발 검증용입니다.
