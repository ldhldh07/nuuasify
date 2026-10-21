"use strict";

function mergeRequestReference(value, origins) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || !origins.includes(url.origin)) return null;
    const match = url.pathname.match(/^\/(.+)\/-\/merge_requests\/(\d+)\/?$/);
    if (!match || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) < 1) return null;
    const parts = match[1].split("/").map(part => decodeURIComponent(part));
    if (parts.some(part => !part || part === "." || part === "../.." || /[\\/?#\s]/.test(part))) return null;
    return { url: `${url.origin}/${parts.map(encodeURIComponent).join("/")}/-/merge_requests/${match[2]}`, project: parts.join("/"), iid: Number(match[2]) };
  } catch { return null; }
}
function mergeRequestLinks(body, origins) {
  const result = new Map();
  const queue = [body];
  for (let visited = 0; queue.length && visited < 10000; visited++) {
    const node = queue.pop();
    if (!node || typeof node !== "object") continue;
    const values = [node.attrs?.href, node.attrs?.url, ...(String(node.text || "").slice(0, 50000).match(/https:\/\/[^\s<>"\u0000-\u001f]+/g) || []).map(value => value.replace(/[)\]},.;]+$/, ""))];
    for (const value of values) {
      const reference = value && mergeRequestReference(value, origins);
      if (reference && result.size < 30) result.set(reference.url, reference);
    }
    if (Array.isArray(node.content)) queue.push(...node.content);
    if (Array.isArray(node.marks)) queue.push(...node.marks);
  }
  return [...result.values()];
}
module.exports = { mergeRequestReference, mergeRequestLinks };
