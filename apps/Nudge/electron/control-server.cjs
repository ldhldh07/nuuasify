"use strict";

const net = require("node:net");
const fs = require("node:fs/promises");
const path = require("node:path");

function createControlHandler({ service, openExternal, show, hide, version }) {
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
    switch (command) {
      case "status":
        return status();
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
