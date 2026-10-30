"use strict";
const { createWorkProvider } = require("./work-providers.cjs");
const { createJiraNotificationDetails } = require("./jira-notification-details.cjs");

const ATLASSIAN_URL = "https://home.atlassian.com";
const COMPANY_HOSTNAME = "nuuainc.atlassian.net";
const ME_QUERY = `query NuuasifyMe { me { user { accountId name picture } }
  tenantContexts(hostNames: ["${COMPANY_HOSTNAME}"]) { cloudId hostName }
}`;
const SITE_QUERY = `query NuuasifySite { tenantContexts(hostNames: ["${COMPANY_HOSTNAME}"]) { cloudId hostName } }`;
const FEED_QUERY = `query NuuasifyNotifications($first: Int, $after: String, $site: String) {
  notifications {
    notificationFeed(flat: true, first: $first, after: $after, collabContextRoutingAri: $site) {
      pageInfo { hasNextPage endCursor }
      nodes { headNotification {
        notificationId timestamp readState category
        content { type message url entity { title url } path { title url } actor { displayName ari } }
      } }
    }
  }
}`;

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

function plainText(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function retryAfterMilliseconds(value, now = Date.now()) {
  if (!value?.trim()) return null;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const delay = Number(value) * 1000;
    return Number.isFinite(delay) ? delay : null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : null;
}

function createProviders(fetcher = globalThis.fetch, { onDiagnostic } = {}) {
  const enrichJiraNotifications = createJiraNotificationDetails(request, plainText);
  async function request(account, pathname, { method = "GET", body, baseUrl = account.baseUrl, timeoutMs = 15000 } = {}) {
    const authorization =
      account.provider === "atlassian"
        ? `Basic ${Buffer.from(`${account.username}:${account.token}`).toString("base64")}`
        : `Bearer ${account.token}`;
    let response;
    try {
      response = await fetcher(new URL(pathname, baseUrl), {
        method,
        headers: {
          Authorization: authorization,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new Error(
        "서버에 연결하지 못했어요. 인터넷 또는 VPN 연결을 확인해 주세요.",
      );
    }
    if (response.status === 429 || response.status >= 500) {
      const error = new Error(
        response.status === 429
          ? "서버가 요청을 제한했어요. 잠시 기다린 뒤 자동으로 다시 확인합니다."
          : `서버가 잠시 응답하지 못했어요. 자동으로 다시 확인합니다. (HTTP ${response.status})`,
      );
      error.status = response.status;
      error.retryAfterMs = retryAfterMilliseconds(
        response.headers.get("retry-after"),
      );
      throw error;
    }
    const failure = message => Object.assign(new Error(message), { status: response.status });
    if (response.status === 401)
      throw failure("인증에 실패했어요. 토큰이 만료되었거나 올바르지 않은지 확인해 주세요. (HTTP 401)");
    if (response.status === 403) {
      const isJson = /\bjson\b/i.test(response.headers.get("content-type") || "");
      throw failure(isJson
        ? "요청 권한이 없어요. 계정 권한과 토큰 범위를 확인해 주세요. (HTTP 403)"
        : "서버가 접근을 거부했어요. 공유 오피스, 게스트 Wi-Fi에서는 사내 서비스가 차단될 수 있어요. 회사 Wi-Fi 또는 VPN에 연결했는지 확인해 주세요. (HTTP 403)");
    }
    if (!response.ok)
      throw failure(
        `서버가 요청을 처리하지 못했어요. (HTTP ${response.status})`,
      );
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new Error("서버 응답을 읽을 수 없어요.");
    }
  }

  async function graphql(account, query, variables) {
    const result = await request(account, "/gateway/api/graphql", {
      method: "POST",
      body: { query, variables },
    });
    if (result?.errors?.length) {
      // 오류 메시지 본문은 서버 내용이 섞일 수 있어 남기지 않고, 원인을 가릴 구조화된 필드만 기록한다.
      onDiagnostic?.("atlassian-graphql-error", {
        operation: query.match(/^\s*(?:query|mutation)\s+(\w+)/)?.[1] || "",
        errors: result.errors.slice(0, 3).map(({ path, extensions = {} }) => ({
          path, statusCode: extensions.statusCode, errorType: extensions.errorType,
          classification: extensions.classification, code: extensions.code,
        })),
      });
      throw new Error(
        "Atlassian 요청이 거부됐어요. 이메일, 토큰 범위와 계정 권한을 확인해 주세요.",
      );
    }
    if (!result?.data) throw new Error("Atlassian 응답 형식이 예상과 달라요.");
    return result.data;
  }

  function companySite(data) {
    const site = data.tenantContexts?.find(
      (entry) =>
        entry.cloudId &&
        (!entry.hostName || entry.hostName === COMPANY_HOSTNAME),
    );
    if (!site)
      throw new Error(
        "누아 Atlassian 사이트에 접근할 수 없어요. 회사 계정과 권한을 확인해 주세요.",
      );
    return site;
  }

  async function routingAri(account) {
    const cloudId =
      account.siteCloudId ||
      companySite(await graphql(account, SITE_QUERY)).cloudId;
    return `ari:cloud:platform::site/${cloudId}`;
  }

  const fetchWork = createWorkProvider(request);
  return {
    async work(account, issueKeys = [], context = {}) {
      if (account.provider === "atlassian" && !account.siteCloudId) {
        account = { ...account, siteCloudId: companySite(await graphql(account, SITE_QUERY)).cloudId };
      }
      return fetchWork({ ...account, siteHostname: account.siteHostname || COMPANY_HOSTNAME }, issueKeys, context);
    },
    async context(account, key, context = {}) {
      if (account.provider === "atlassian" && !account.siteCloudId) account = {...account,siteCloudId:companySite(await graphql(account,SITE_QUERY)).cloudId};
      return fetchWork.context({...account,siteHostname:account.siteHostname || COMPANY_HOSTNAME},key,context);
    },
    async profile(account) {
      if (account.provider === "atlassian") {
        const data = await graphql(account, ME_QUERY);
        const user = data.me?.user;
        if (!user?.accountId)
          throw new Error("Atlassian 계정 정보를 확인하지 못했어요.");
        return {
          userId: user.accountId,
          name: user.name || account.username,
          siteCloudId: companySite(data).cloudId,
          siteHostname: COMPANY_HOSTNAME,
        };
      }
      const user = await request(account, "/api/v4/user");
      if (!user?.id) throw new Error("GitLab 계정 정보를 확인하지 못했어요.");
      return { userId: String(user.id), name: user.name || user.username };
    },

    async notifications(account, { continuation = null } = {}) {
      const items = [];
      let truncated = false;
      const next = {};
      if (account.provider === "atlassian") {
        const site = await routingAri(account);
        let after = continuation?.after || null;
        const pages = continuation ? 1 : 10;
        for (let page = 0; page < pages; page++) {
          const data = await graphql(account, FEED_QUERY, {
            first: 100,
            after,
            site,
          });
          const feed = data.notifications?.notificationFeed;
          if (!Array.isArray(feed?.nodes))
            throw new Error("Atlassian 알림 응답 형식이 예상과 달라요.");
          for (const entry of feed.nodes) {
            const item = entry.headNotification;
            if (!item?.notificationId) continue;
            const content = item.content || {};
            const url = content.entity?.url || content.url || "";
            const product = /confluence|wiki/i.test(`${content.type} ${url}`)
              ? "confluence"
              : /bitbucket/i.test(`${content.type} ${url}`)
                ? "bitbucket"
                : "jira";
            items.push({
              id: String(item.notificationId),
              accountId: account.id,
              product,
              actorName: plainText(content.actor?.displayName),
              actorId: String(content.actor?.ari || "").match(/^ari:cloud:identity::user\/(.+)$/)?.[1] || "",
              eventType: String(content.type || ""),
              category: String(item.category || ""),
              subjectTitle: plainText(content.entity?.title),
              title: plainText(
                content.message || content.entity?.title || "새 알림",
              ),
              description: plainText(
                [
                  content.actor?.displayName,
                  content.path?.title,
                  content.entity?.title,
                ]
                  .filter(Boolean)
                  .join(", "),
              ),
              url,
              timestamp: item.timestamp,
              read: String(item.readState).toLowerCase() === "read",
            });
          }
          if (!feed.pageInfo?.hasNextPage) break;
          const cursor = feed.pageInfo.endCursor;
          if (!cursor || cursor === after)
            throw new Error("Atlassian 알림 페이지를 이어서 읽지 못했어요.");
          after = cursor;
          if (page === pages - 1) { truncated = true; next.after = after; }
        }
      } else {
        for (const state of ["pending", "done"]) {
          const firstPage = continuation ? continuation[state] : 1;
          if (!firstPage) continue;
          const lastPage = continuation ? firstPage : 5;
          for (let page = firstPage; page <= lastPage; page++) {
            const rows = await request(
              account,
              `/api/v4/todos?state=${state}&per_page=100&page=${page}`,
            );
            if (!Array.isArray(rows))
              throw new Error("GitLab 알림 응답 형식이 예상과 달라요.");
            for (const row of rows)
              items.push({
                id: String(row.id),
                accountId: account.id,
                product: "gitlab",
                eventType: String(row.action_name || ""),
                actorName: String(row.author?.name || ""),
                actorId: row.author?.id == null ? "" : String(row.author.id),
                title: plainText(row.target?.title || row.body || "새 할 일"),
                description: plainText(
                  [row.project?.name_with_namespace, row.author?.name]
                    .filter(Boolean)
                    .join(", "),
                ),
                url: row.target_url || "",
                timestamp: row.created_at,
                read: row.state === "done",
              });
            if (rows.length < 100) break;
            if (page === lastPage) { truncated = true; next[state] = page + 1; }
          }
        }
      }
      const notifications = [...new Map(items.map((item) => [item.id, item])).values()];
      return {
        items: account.provider === "atlassian" ? await enrichJiraNotifications(account, notifications) : notifications,
        truncated, continuation: truncated ? next : null,
      };
    },

    async markRead(account, ids, read) {
      if (account.provider === "atlassian") {
        const site = await routingAri(account);
        const mutation = read
          ? "markNotificationsByIdsAsRead"
          : "markNotificationsByIdsAsUnread";
        await graphql(
          account,
          `mutation NuuasifyRead($ids: [String!]!, $site: String) { notifications { ${mutation}(ids: $ids, collabContextRoutingAri: $site) } }`,
          { ids, site },
        );
      } else {
        if (!read)
          throw new Error("GitLab 할 일을 되돌리는 기능은 지원하지 않아요.");
        for (const id of ids)
          await request(
            account,
            `/api/v4/todos/${encodeURIComponent(id)}/mark_as_done`,
            { method: "POST" },
          );
      }
    },
  };
}

module.exports = {
  createProviders,
  validateAccount,
  plainText,
  retryAfterMilliseconds,
};
