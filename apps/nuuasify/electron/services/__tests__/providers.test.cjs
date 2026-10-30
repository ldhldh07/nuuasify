"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createProviders,
  retryAfterMilliseconds,
} = require("../providers.cjs");
const { validateAccount } = require("../account-input.cjs");
const account = {
  id: "a",
  provider: "atlassian",
  baseUrl: "https://home.atlassian.com",
  username: "person@example.com",
  token: "secret",
  siteCloudId: "nuua-cloud",
};

test("account validation rejects insecure hosts and embedded URL credentials", () => {
  assert.throws(
    () =>
      validateAccount({
        provider: "gitlab",
        baseUrl: "http://example.com",
        token: "secret",
      }),
    /https/,
  );
  assert.throws(
    () =>
      validateAccount({
        provider: "gitlab",
        baseUrl: "https://user:pass@example.com",
        token: "secret",
      }),
    /https/,
  );
  assert.throws(() => validateAccount({ ...account, username: "" }), /이메일/);
  assert.equal(validateAccount(account).baseUrl, "https://home.atlassian.com");
});
test("Atlassian follows feed cursors, deduplicates and normalizes read state", async () => {
  const requests = [];
  const providers = createProviders(async (url, options) => {
    requests.push({ url, options });
    const variables = JSON.parse(options.body).variables;
    return new Response(
      JSON.stringify({
        data: {
          notifications: {
            notificationFeed: {
              pageInfo: variables.after
                ? { hasNextPage: false }
                : { hasNextPage: true, endCursor: "next" },
              nodes: [
                {
                  headNotification: {
                    notificationId: variables.after ? "2" : "1",
                    timestamp: "2026-01-01",
                    readState: variables.after ? "READ" : "UNREAD",
                    content: {
                      actor: { displayName: "Author" },
                      type: "jira-comment",
                      entity: { title: "Issue title" },
                      message: "<b>Updated</b>",
                      url: "https://example.atlassian.net/wiki/a",
                    },
                  },
                },
              ],
            },
          },
        },
      }),
    );
  });
  const result = await providers.notifications(account);
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(requests[1].options.body).variables.after, "next");
  assert.equal(result.items[0].product, "confluence");
  assert.equal(result.items[0].title, "Updated");
  assert.equal(result.items[1].read, true);
  assert.equal(result.items[0].actorName, "Author");
  assert.equal(result.items[0].eventType, "jira-comment");
  assert.equal(result.items[0].subjectTitle, "Issue title");
  assert.equal(requests[0].options.redirect, "error");
});
test("HTTP and GraphQL authentication failures do not leak server contents", async () => {
  const http = createProviders(
    async () => new Response("secret-token-from-server", { status: 401 }),
  );
  await assert.rejects(http.profile(account), /토큰이 만료/);
  const graphql = createProviders(
    async () =>
      new Response(
        JSON.stringify({ errors: [{ message: "secret-token-from-server" }] }),
      ),
  );
  await assert.rejects(
    graphql.profile(account),
    (error) => !error.message.includes("secret-token"),
  );
});
test("GitLab pending and done todos use server read state and correct endpoint", async () => {
  const calls = [];
  const providers = createProviders(async (url, options) => {
    calls.push([String(url), options]);
    if (options.method === "POST") return new Response(null, { status: 204 });
    return new Response(
      JSON.stringify([
        {
          id: calls.length,
          state: String(url).includes("state=done") ? "done" : "pending",
          body: "Review",
          action_name: "directly_addressed",
          target_url: "https://gitlab.example.com/item",
          created_at: "2026-01-01",
        },
      ]),
    );
  });
  const gitlab = {
    ...account,
    provider: "gitlab",
    baseUrl: "https://gitlab.example.com",
  };
  const result = await providers.notifications(gitlab);
  assert.deepEqual(
    result.items.map((item) => item.read),
    [false, true],
  );
  assert.equal(result.items[0].eventType,"directly_addressed");
  await providers.markRead(gitlab, ["1"], true);
  assert.match(calls.at(-1)[0], /\/todos\/1\/mark_as_done$/);
});

test("403 distinguishes API permission errors from HTML access denial without claiming token expiry", async () => {
  for (const [contentType, expected] of [
    ["application/json", /계정 권한과 토큰 범위/],
    ["application/problem+json", /계정 권한과 토큰 범위/],
    ["text/html", /공유 오피스, 게스트 Wi-Fi.*회사 Wi-Fi 또는 VPN/],
  ]) {
    const providers = createProviders(async () => new Response("secret-server-body", {
      status: 403,
      headers: { "content-type": contentType },
    }));
    await assert.rejects(providers.profile(account), (error) => {
      assert.match(error.message, expected);
      assert.match(error.message, /HTTP 403/);
      assert.doesNotMatch(error.message, /secret|만료|다시 연결/);
      return true;
    });
  }
});

test("Retry-After accepts seconds and HTTP dates without leaking response bodies", async () => {
  const now = Date.parse("2026-10-20T00:00:00Z");
  assert.equal(retryAfterMilliseconds("90", now), 90000);
  assert.equal(
    retryAfterMilliseconds("Tue, 20 Oct 2026 00:02:00 GMT", now),
    120000,
  );
  assert.equal(retryAfterMilliseconds("Tue, 20 Oct 2026 00:00:00 GMT", now), 0);
  assert.equal(retryAfterMilliseconds("invalid", now), null);
  assert.equal(retryAfterMilliseconds(null, now), null);
  for (const status of [429, 503]) {
    const providers = createProviders(
      async () =>
        new Response("secret-server-body", {
          status,
          headers: { "Retry-After": "90" },
        }),
    );
    await assert.rejects(providers.notifications(account), (error) => {
      assert.equal(error.status, status);
      assert.equal(error.retryAfterMs, 90000);
      assert.ok(!error.message.includes("secret-server-body"));
      return true;
    });
  }
});

test("Atlassian profile saves the company site; feed and read mutations use the same routing context", async () => {
  const calls = [];
  const providers = createProviders(async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    let data;
    if (body.query.includes("NuuasifyMe"))
      data = {
        me: { user: { accountId: "person", name: "Person" } },
        tenantContexts: [
          { cloudId: "company-cloud", hostName: "nuuainc.atlassian.net" },
        ],
      };
    else if (body.query.includes("NuuasifyRead"))
      data = { notifications: { markNotificationsByIdsAsRead: true } };
    else
      data = {
        notifications: {
          notificationFeed: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                headNotification: {
                  notificationId: "n1",
                  readState: "unread",
                  timestamp: "2026-10-20",
                  content: {
                    message: "Review",
                    url: "https://home.atlassian.com/notifications",
                    entity: {
                      url: "https://nuuainc.atlassian.net/browse/OBT-1",
                    },
                  },
                },
              },
            ],
          },
        },
      };
    return new Response(JSON.stringify({ data }));
  });
  const profile = await providers.profile(account);
  assert.equal(profile.siteCloudId, "company-cloud");
  assert.equal(profile.siteHostname, "nuuainc.atlassian.net");
  const linked = { ...account, ...profile };
  const feed = await providers.notifications(linked);
  assert.equal(feed.items[0].url, "https://nuuainc.atlassian.net/browse/OBT-1");
  await providers.markRead(linked, ["n1"], true);
  assert.equal(
    calls[1].variables.site,
    "ari:cloud:platform::site/company-cloud",
  );
  assert.equal(calls[2].variables.site, calls[1].variables.site);
  assert.match(calls[1].query, /collabContextRoutingAri: \$site/);
  assert.match(calls[2].query, /collabContextRoutingAri: \$site/);
});

test("legacy Atlassian accounts resolve the company site before fetching instead of returning an empty global feed", async () => {
  const calls = [];
  const providers = createProviders(async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    return new Response(
      JSON.stringify({
        data: body.query.includes("NuuasifySite")
          ? {
              tenantContexts: [
                {
                  cloudId: "resolved-cloud",
                  hostName: "nuuainc.atlassian.net",
                },
              ],
            }
          : {
              notifications: {
                notificationFeed: {
                  nodes: [],
                  pageInfo: { hasNextPage: false },
                },
              },
            },
      }),
    );
  });
  await providers.notifications({ ...account, siteCloudId: undefined });
  assert.equal(calls.length, 2);
  assert.equal(
    calls[1].variables.site,
    "ari:cloud:platform::site/resolved-cloud",
  );
});

test("Atlassian connections without access to the company site fail clearly", async () => {
  const providers = createProviders(
    async () =>
      new Response(
        JSON.stringify({
          data: {
            me: { user: { accountId: "person", name: "Person" } },
            tenantContexts: [],
          },
        }),
      ),
  );
  await assert.rejects(providers.profile(account), /누아 Atlassian 사이트/);
});

test("credential storage must be an explicit supported mode and defaults to keychain", () => {
  assert.equal(validateAccount(account).storage, "keychain");
  assert.equal(validateAccount({ ...account, storage: "session" }).storage, "session");
  assert.throws(() => validateAccount({ ...account, storage: "plaintext" }), /저장 방식/);
});

test('Atlassian continuation resumes at saved cursor and reads one page', async () => {
  const cursors = [];
  const providers = createProviders(async (_url, options) => {
    const {variables} = JSON.parse(options.body); cursors.push(variables.after);
    return Response.json({data:{notifications:{notificationFeed:{nodes:[],pageInfo:{hasNextPage:true,endCursor:`cursor-${cursors.length}`}}}}});
  });
  const first = await providers.notifications(account);
  assert.equal(cursors.length,10); assert.equal(first.continuation.after,'cursor-10');
  const older = await providers.notifications(account,{continuation:first.continuation});
  assert.equal(cursors.length,11); assert.equal(cursors[10],'cursor-10');
  assert.equal(older.continuation.after,'cursor-11');
});
test('GitLab continuation advances pending/done separately and stops exhausted lists',async()=>{
  const calls=[];
  const providers=createProviders(async url=>{
    calls.push(url); const page=Number(url.searchParams.get('page'));
    return Response.json(page===6 ? [] : Array.from({length:100},(_,i)=>({id:`${url.searchParams.get('state')}-${page}-${i}`})));
  });
  const gitlab={...account,provider:'gitlab',baseUrl:'https://gitlab.example.com'};
  const first=await providers.notifications(gitlab);
  assert.deepEqual(first.continuation,{pending:6,done:6});
  const older=await providers.notifications(gitlab,{continuation:first.continuation});
  assert.equal(calls.length,12); assert.equal(older.continuation,null);assert.equal(older.truncated,false);
});

test("GraphQL errors record only structured fields for diagnostics", async () => {
  const records = [];
  const providers = createProviders(async () => new Response(JSON.stringify({ errors: [{
    message: "secret-token-from-server", path: ["notifications", "markNotificationsByIdsAsRead"],
    extensions: { statusCode: 403, errorType: "FORBIDDEN", classification: "ExecutionError" },
  }] })), { onDiagnostic: (message, details) => records.push([message, details]) });
  await assert.rejects(providers.markRead({ ...account, siteCloudId: "cloud" }, ["1"], true), /Atlassian 요청이 거부됐어요/);
  assert.deepEqual(records, [["atlassian-graphql-error", { operation: "NuuasifyRead", errors: [{
    path: ["notifications", "markNotificationsByIdsAsRead"], statusCode: 403, errorType: "FORBIDDEN", classification: "ExecutionError", code: undefined,
  }] }]]);
  assert.ok(!JSON.stringify(records).includes("secret-token"));
});

test("Atlassian actor ARI and GitLab author ID normalize to stable actor IDs", async () => {
  const atlassian = createProviders(async (_url, options) => {
    assert.match(JSON.parse(options.body).query, /actor \{ displayName ari \}/);
    return new Response(JSON.stringify({ data: { notifications: { notificationFeed: { pageInfo: {}, nodes: [
      { headNotification: { notificationId: "1", content: { actor: { displayName: "Writer", ari: "ari:cloud:identity::user/712020:self" } } } },
      { headNotification: { notificationId: "2", content: { actor: { displayName: "Writer", ari: "ari:cloud:automation::rule/not-a-user" } } } },
    ] } } } }));
  });
  assert.deepEqual((await atlassian.notifications(account)).items.map(item => item.actorId), ["712020:self", ""]);
  const gitlab = createProviders(async url => new Response(JSON.stringify(String(url).includes("state=pending") ? [
    { id: 1, author: { id: 42, name: "Writer" } }, { id: 2, author: { name: "Writer" } },
  ] : [])));
  assert.deepEqual((await gitlab.notifications({ id: "g", provider: "gitlab", baseUrl: "https://gitlab.example.com", token: "secret" })).items.map(item => item.actorId), ["42", ""]);
});
