"use strict";

const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_ACTIVE_REQUESTS = 64;

function isRequest(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && ((Number.isSafeInteger(value.id) && value.id >= 0) || (typeof value.id === "string" && value.id.length > 0 && value.id.length <= 128))
    && typeof value.method === "string" && value.method.length <= 100
    && (value.args === undefined || Array.isArray(value.args));
}

function attachProtocol({ input, output, dispatch, onClose = () => {} }) {
  let pending = Buffer.alloc(0), dropping = false, closed = false;
  const active = new Set();
  function send(message) {
    if (!closed) output.write(`${JSON.stringify(message)}\n`);
  }
  async function request(line) {
    let value;
    try { value = JSON.parse(line.toString("utf8")); } catch {
      send({ id: null, ok: false, error: "올바른 JSON 요청이 필요해요." });
      return;
    }
    if (!isRequest(value)) {
      send({ id: null, ok: false, error: "잘못된 서비스 요청이에요." });
      return;
    }
    if (active.has(value.id) || active.size >= MAX_ACTIVE_REQUESTS) {
      send({ id: value.id, ok: false, error: "진행 중인 서비스 요청을 확인해 주세요." });
      return;
    }
    active.add(value.id);
    try {
      const result = await dispatch(value.method, value.args || []);
      send({ id: value.id, ok: true, value: result ?? null });
    } catch (cause) {
      send({ id: value.id, ok: false, error: cause instanceof Error ? cause.message : "서비스 요청을 처리하지 못했어요." });
    } finally { active.delete(value.id); }
  }
  function data(chunk) {
    let remaining = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    while (remaining.length) {
      const newline = remaining.indexOf(10);
      const part = newline === -1 ? remaining : remaining.subarray(0, newline);
      if (!dropping) {
        if (pending.length + part.length > MAX_REQUEST_BYTES) {
          pending = Buffer.alloc(0);
          dropping = true;
          send({ id: null, ok: false, error: "서비스 요청이 너무 길어요." });
        } else pending = Buffer.concat([pending, part]);
      }
      if (newline === -1) return;
      if (!dropping && pending.length) void request(pending);
      pending = Buffer.alloc(0);
      dropping = false;
      remaining = remaining.subarray(newline + 1);
    }
  }
  function close() {
    if (closed) return;
    closed = true;
    input.off("data", data);
    input.off("end", close);
    input.off("error", close);
    output.off("error", close);
    pending = Buffer.alloc(0);
    void onClose();
  }
  input.on("data", data);
  input.once("end", close);
  input.once("error", close);
  output.once("error", close);
  return { send, close };
}

module.exports = { attachProtocol, MAX_REQUEST_BYTES };
