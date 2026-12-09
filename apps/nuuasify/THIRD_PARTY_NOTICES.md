# Third-party notices

## Product logomarks

The inbox uses the official product logomarks to identify connected services. Each mark belongs to its respective owner.

- Jira, Confluence and Bitbucket icons from [Atlassian Design](https://atlassian.design/foundations/logos/).
- GitLab Tanuki logomark from the [GitLab press kit](https://about.gitlab.com/press/press-kit/).
- Full-color Figma icon from the [Figma brand assets](https://www.figma.com/using-the-figma-brand/).

## Atlassify

This independently implemented application was informed by analysis of Atlassify v3.17.0, particularly its Atlassian notification queries and menu-bar interaction model. Original extracted bundles and REA artifacts are not included.

Source: https://github.com/setchy/atlassify/tree/v3.17.0

The upstream license notice is retained below. This notice does not license nuuasify itself.

```text
The MIT License (MIT)

Copyright (c) 2024-2025 Adam Setch

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## RE2JS 2.9.1

The legacy JavaScript comparison tests use [RE2JS](https://github.com/le0pard/re2js), distributed under the MIT license.

```text
MIT License

Copyright (c) 2023 Oleksii Vasyliev

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

```

## Rust runtime dependencies

The shipped application uses Tauri, Tokio, reqwest/rustls, regex, serde/serde_json, chrono, url, unicode-normalization, uuid, RustCrypto AES/CBC/PBKDF2/SHA1, base64, zeroize, security-framework, libc, getrandom and signal-hook. Exact direct and transitive versions are recorded in `src-tauri/Cargo.lock`; these projects retain their respective MIT, Apache-2.0, BSD and Unicode licenses. RE2JS and Node are development tools/test references and are not shipped in the application.


## Emoji Mart data

Figma shortcode lookup includes Unicode emoji and aliases from [Emoji Mart Emoji 14 data](https://github.com/missive/emoji-mart/blob/d442bbe2454a7e0ab70df176c4e751a2969370f6/packages/emoji-mart-data/sets/14/native.json), distributed under the MIT license.

```text
MIT License

Copyright (c) Missive.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
