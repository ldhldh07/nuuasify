"use strict";

const ATLASSIAN_URL = "https://home.atlassian.com";

function validateAccount(input) {
  if (!input || !["atlassian", "gitlab"].includes(input.provider))
    throw new Error("지원하지 않는 서비스예요.");
  if (
    typeof input.token !== "string" ||
    !input.token.trim() ||
    input.token.length > 16384
  )
    throw new Error("API 토큰을 입력해 주세요.");
  if (
    input.provider === "atlassian" &&
    (typeof input.username !== "string" || !input.username.includes("@"))
  ) {
    throw new Error("Atlassian 계정 이메일을 입력해 주세요.");
  }
  let url;
  try {
    url = new URL(
      input.provider === "atlassian" ? ATLASSIAN_URL : input.baseUrl,
    );
  } catch {
    throw new Error("올바른 서버 주소를 입력해 주세요.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/"].includes(url.pathname)
  ) {
    throw new Error("https://로 시작하는 서버 기본 주소를 입력해 주세요.");
  }
  const storage = input.storage ?? "keychain";
  if (!["keychain", "session"].includes(storage)) throw new Error("토큰 저장 방식을 선택해 주세요.");
  return {
    storage,
    provider: input.provider,
    username: (input.username || "").trim(),
    baseUrl: url.origin,
    token: input.token.trim(),
  };
}

module.exports = { validateAccount };
