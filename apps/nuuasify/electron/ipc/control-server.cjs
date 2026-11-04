"use strict";

const net = require("node:net");
const fs = require("node:fs/promises");
const path = require("node:path");

function pick(value, keys) {
  return Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
}
function publicWorkCard(card, details = false) {
  return {
    ...pick(card, ["id", "key", "title", "url", "updatedAt", "unread"]),
    issue: card.issue ? { ...pick(card.issue, ["key", "title", "url", "status", "statusCategory", "deploymentStatus", "assignee", "assignedToMe", "reportedByMe", "referencedByMe", "watching", "referenceKnown", "priority", "updatedAt"]), children: card.issue.children ? { ...pick(card.issue.children, ["truncated", "unavailable"]), items: card.issue.children.items.map(child => pick(child, ["key", "title", "url", "status", "statusCategory", "assignee"])) } : null, parent: card.issue.parent ? pick(card.issue.parent, ["key", "title", "url"]) : null } : null,
    relationships: card.relationships,
    followUp: card.followUp ? pick(card.followUp, ["kind", "label", "url"]) : null,
    links: (card.issue?.links || []).map(link => pick(link, ["kind", "url"])),
    actions: card.actions.map(action => pick(action, ["kind", "label"])),
    mergeRequests: card.mergeRequests.slice(0, 100).map(mr => pick(mr, ["id", "iid", "accountId", "project", "title", "url", "state", "source", "commentUrl", "metadataKnown", "relationship", "authoredByMe", "draft", "reviewerAssigned", "reviewState", "pipelineStatus", "pipelineUrl"])),
    mergeRequestsTruncated: card.mergeRequests.length > 100,
    notificationCount: card.notifications.length,
    ...(details ? { notifications: card.notifications.slice(0, 50).map(item => pick(item, ["id", "accountId", "product", "title", "description", "url", "timestamp", "read", "actorName", "eventType"])), notificationsTruncated: card.notifications.length > 50 } : {}),
  };
}
function createControlHandler({ service, getWork, getFullContext, openExternal, show, hide, version }) {
  function status() {
    const state = service.snapshot();
    return {
      version,
      online: state.online,
      accounts: state.accounts.map(
        ({ id, provider, name, syncing, lastSyncAt, error, nextRetryAt }) => ({
          id,
          provider,
          name,
          syncing,
          lastSyncAt,
          error,
          nextRetryAt,
        }),
      ),
      notifications: state.notifications.length,
      unread: state.notifications.filter((item) => !item.read).length,
    };
  }
  function resolveItem(id, accountId) {
    if (typeof id !== "string" || !id || id.length > 4096)
      throw new Error("알림 ID를 지정해 주세요.");
    const items = service
      .snapshot()
      .notifications.filter(
        (item) =>
          item.id === id && (!accountId || item.accountId === accountId),
      );
    if (items.length !== 1)
      throw new Error(
        "알림을 하나로 찾을 수 없어요. --account로 계정을 지정해 주세요.",
      );
    return items[0];
  }
  return async ({ command, params = {} }) => {
    if (!params || typeof params !== "object" || Array.isArray(params))
      throw new Error("잘못된 명령 인수예요.");
    if (command === "retry" || params.group !== undefined || params.grouped !== undefined)
      throw new Error("활동 묶음과 계정 재연결 명령은 현재 네이티브 앱에서 사용할 수 있어요.");
    switch (command) {
      case "status":
        return status();
      case "work":
      case "context":
      case "brief": {
        if (params.refresh !== undefined && typeof params.refresh !== "boolean") throw new Error("refresh는 boolean이어야 해요.");
        if (params.all !== undefined && typeof params.all !== "boolean") throw new Error("all은 boolean이어야 해요.");
        if (params.reviews !== undefined && typeof params.reviews !== "boolean") throw new Error("reviews는 boolean이어야 해요.");
        for (const key of ["attention","full"]) if (params[key] !== undefined && typeof params[key] !== "boolean") throw new Error(`${key}는 boolean이어야 해요.`);
        if ([params.all,params.reviews,params.attention].filter(Boolean).length>1) throw new Error("all, reviews, attention은 함께 사용할 수 없어요.");
        if (params.full && command!=="context") throw new Error("full은 context에서만 사용할 수 있어요.");
        if (params.accountId!==undefined && (typeof params.accountId!=="string" || !params.accountId || params.accountId.length>200 || !params.full || command!=="context")) throw new Error("account는 context --full에서 지정해 주세요.");
        const limit = params.limit ?? 20;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("limit은 1~200이어야 해요.");
        if (params.query !== undefined && (typeof params.query !== "string" || params.query.length > 500)) throw new Error("검색어는 500자 이내여야 해요.");
        let key, site;
        if (command === "context") {
          key = typeof params.key === "string" ? params.key.toUpperCase() : "";
          if (!/^[A-Z][A-Z0-9_]{0,49}-\d{1,15}$/.test(key)) throw new Error("올바른 티켓 키를 지정해 주세요.");
          if (params.site !== undefined) {
            if (typeof params.site !== "string" || !/^[a-z0-9.-]+$/i.test(params.site) || params.site.length > 253) throw new Error("site에는 Jira 호스트 이름을 지정해 주세요.");
            site = params.site.toLowerCase();
          }
        }
        const { attentionReasons, isUnreadMention } = await import("../../domain/attention-policy.js");
        const encode = (card,details=false) => ({...publicWorkCard(card,details),attention:attentionReasons(card).map(reason=>({kind:reason.kind,label:reason.label,urls:reason.urls.slice(0,100)}))});
        const { buildWorkboard } = await import("../../domain/workboard.js");
        const metadataFor = state => ({readOnly:true,online:state.online!==false,sources:state.accounts.map(account=>pick(account,["accountId","provider","name","loading","lastSyncAt","error","nextRetryAt","truncated","detailLimited","commentsLimited","commentsUnavailable","linksUnavailable"])),partial:state.online===false || state.accounts.some(a=>!a.lastSyncAt || a.error || a.truncated || a.detailLimited || a.commentsLimited || a.commentsUnavailable || a.linksUnavailable)});
        if (command==="context" && params.full) {
          if (!getFullContext) throw new Error("상세 컨텍스트를 지원하는 앱으로 업데이트해 주세요.");
          const full=await getFullContext(key,{site,accountId:params.accountId,refresh:params.refresh===true});
          const issue=full.work.accounts.find(a=>a.provider==="atlassian")?.issues[0];
          const notifications=service.snapshot().notifications.filter(item=>{try{const url=new URL(item.url),target=new URL(issue.url);return item.product==="jira" && url.origin===target.origin && url.pathname===target.pathname;}catch{return false;}});
          const card=buildWorkboard(full.work,notifications,{mode:"tickets"}).cards.find(card=>card.url===issue?.url);
          if (!card) throw new Error("상세 티켓을 구성하지 못했어요.");
          const metadata=metadataFor(full.work);
          const {buildTicketTimeline}=await import("../../domain/ticket-activity.js");
          const timeline=buildTicketTimeline(card,full);
          return {...metadata,full:true,externalContent:true,fetchedAt:full.fetchedAt,stale:full.stale,error:full.error,nextRetryAt:full.nextRetryAt,partial:metadata.partial || Boolean(full.error || full.comments.unavailable || full.comments.truncated || full.description.truncated || full.changes?.unavailable || full.changes?.truncated || timeline.truncated || timeline.undated),timeline,changes:full.changes ? {...pick(full.changes,["total","truncated","unavailable","error"]),items:full.changes.items.map(item=>pick(item,["id","timestamp","authorName","from","to"]))} : null,card:encode(card,true),description:{format:"plain-text",...pick(full.description,["text","truncated"])},comments:{...pick(full.comments,["total","truncated","unavailable","error"]),items:full.comments.items.map(item=>pick(item,["id","url","authorName","createdAt","updatedAt","text","truncated"]))}};
        }
        if (!getWork) throw new Error("업무 조회를 지원하는 앱으로 업데이트해 주세요.");
        const state = await getWork(params.refresh === true);
        const board = buildWorkboard(state, service.snapshot().notifications, { mode: command === "context" || command === "brief" || params.all || params.attention ? "tickets" : params.reviews ? "reviews" : "mine", query: command === "work" ? params.query : "" });
        const metadata = metadataFor(state);
        if (command === "brief") {
          const notifications=service.snapshot().notifications;
          const section=cards=>({total:cards.length,items:cards.slice(0,limit).map(card=>encode(card)),truncated:cards.length>limit});
          const work=buildWorkboard(state,notifications,{mode:"mine"}).cards;
          const reviews=buildWorkboard(state,notifications,{mode:"reviews"}).cards;
          const attention=board.cards.filter(card=>attentionReasons(card).length);
          const mentions=notifications.filter(isUnreadMention).sort((a,b)=>(Date.parse(b.timestamp)||0)-(Date.parse(a.timestamp)||0));
          return {...metadata,generatedAt:new Date().toISOString(),scope:"current",summary:{work:work.length,reviews:reviews.length,unreadMentions:mentions.length,attention:attention.length},sections:{work:section(work),reviews:section(reviews),attention:section(attention),mentions:{total:mentions.length,truncated:mentions.length>limit,items:mentions.slice(0,limit).map(item=>pick(item,["id","accountId","product","title","description","url","timestamp","read","actorName","eventType"]))}}};
        }
        if (command === "context") {
          const matches = board.cards.filter(card => card.key === key && (!site || new URL(card.url).hostname === site));
          if (matches.length > 1) throw new Error("같은 티켓 키가 여러 사이트에 있어요. --site HOST로 지정해 주세요.");
          if (!matches.length) throw new Error("현재 업무 목록에서 티켓을 찾지 못했어요. work --all로 목록과 연결 상태를 확인해 주세요.");
          return { ...metadata, card: encode(matches[0], true) };
        }
        const cards=params.attention?board.cards.filter(card=>attentionReasons(card).length):board.cards;
        return { ...metadata, view: params.attention ? "attention" : params.all ? "tickets" : params.reviews ? "reviews" : "mine", total: cards.length, totalTickets: board.total, totalMine: board.mine, totalReviews: board.reviews, items: cards.slice(0, limit).map(card => encode(card)) };
      }
      case "list": {
        const limit = params.limit ?? 20;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200)
          throw new Error("limit은 1~200이어야 해요.");
        if (
          params.product &&
          !["jira", "confluence", "gitlab", "bitbucket"].includes(
            params.product,
          )
        )
          throw new Error("지원하지 않는 제품이에요.");
        if (
          params.query !== undefined &&
          (typeof params.query !== "string" || params.query.length > 500)
        )
          throw new Error("검색어는 500자 이내여야 해요.");
        const query = (params.query || "").toLocaleLowerCase();
        const items = service
          .snapshot()
          .notifications.filter(
            (item) =>
              (!params.unread || !item.read) &&
              (!params.product || params.product === item.product) &&
              (!params.accountId || params.accountId === item.accountId) &&
              (!query ||
                `${item.title} ${item.description} ${item.url}`
                  .toLocaleLowerCase()
                  .includes(query)),
          );
        return {
          total: items.length,
          items: items
            .slice(0, limit)
            .map(
              ({
                id,
                accountId,
                product,
                title,
                description,
                url,
                timestamp,
                read,
              }) => ({
                id,
                accountId,
                product,
                title,
                description,
                url,
                timestamp,
                read,
              }),
            ),
        };
      }
      case "refresh":
        await service.refresh();
        return status();
      case "open": {
        const item = resolveItem(params.id, params.accountId);
        if (!item.url) throw new Error("이 알림에는 열 수 있는 링크가 없어요.");
        await openExternal(item.url);
        return {
          opened: true,
          id: item.id,
          accountId: item.accountId,
          url: item.url,
        };
      }
      case "read":
      case "unread": {
        if (typeof params.accountId !== "string" || !params.accountId)
          throw new Error("--account로 계정을 지정해 주세요.");
        if (
          !Array.isArray(params.ids) ||
          !params.ids.length ||
          params.ids.length > 100
        )
          throw new Error("알림 ID는 1~100개 지정해 주세요.");
        for (const id of params.ids) resolveItem(id, params.accountId);
        const ids = [...new Set(params.ids)];
        await service.markRead(params.accountId, ids, command === "read");
        return {
          accountId: params.accountId,
          updated: ids.length,
          read: command === "read",
        };
      }
      case "show":
        show();
        return { visible: true };
      case "hide":
        hide();
        return { visible: false };
      default:
        throw new Error("지원하지 않는 명령이에요.");
    }
  };
}

async function startControlServer(socketPath, handle) {
  const directory = path.dirname(socketPath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStat = await fs.lstat(directory);
  if (
    !directoryStat.isDirectory() ||
    directoryStat.mode & 0o077 ||
    directoryStat.uid !== process.getuid()
  )
    throw new Error("CLI 소켓 폴더는 현재 사용자만 접근할 수 있어야 해요.");
  let existing;
  try {
    existing = await fs.lstat(socketPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    if (!existing.isSocket() || existing.uid !== process.getuid())
      throw new Error("기존 파일을 CLI 소켓으로 덮어쓰지 않아요.");
    const active = await new Promise((resolve, reject) => {
      const probe = net.createConnection(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", (error) =>
        ["ECONNREFUSED", "ENOENT"].includes(error.code)
          ? resolve(false)
          : reject(error),
      );
      probe.setTimeout(500, () => {
        probe.destroy();
        reject(new Error("기존 CLI 연결 상태를 확인하지 못했어요."));
      });
    });
    if (active) throw new Error("CLI 서버가 이미 실행 중이에요.");
    await fs.unlink(socketPath);
  }
  const clients = new Set();
  const server = net.createServer((socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", () => {});
    socket.setTimeout(180000, () => socket.destroy());
    let pending = Buffer.alloc(0),
      consumed = false;
    socket.on("data", async (chunk) => {
      if (consumed) return;
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > 128 * 1024) {
        consumed = true;
        socket.end(
          JSON.stringify({ ok: false, error: "명령이 너무 길어요." }) + "\n",
        );
        return;
      }
      if (!pending.includes(10)) return;
      consumed = true;
      try {
        const request = JSON.parse(
          pending.subarray(0, pending.indexOf(10)).toString("utf8"),
        );
        if (!request || typeof request !== "object" || Array.isArray(request))
          throw new Error("잘못된 명령이에요.");
        socket.end(
          JSON.stringify({ ok: true, result: await handle(request) }) + "\n",
        );
      } catch (error) {
        socket.end(
          JSON.stringify({
            ok: false,
            error:
              error instanceof SyntaxError
                ? "올바른 JSON 명령이 필요해요."
                : error.message,
          }) + "\n",
        );
      }
    });
  });
  // The parent is private before listen(), including the brief chmod interval.
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await fs.chmod(socketPath, 0o600);
  server.on("error", () => {});
  return {
    async close() {
      for (const client of clients) client.destroy();
      await new Promise((resolve) => server.close(resolve));
      await fs.unlink(socketPath).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };
}

module.exports = { createControlHandler, startControlServer };
