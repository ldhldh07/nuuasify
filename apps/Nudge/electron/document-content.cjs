"use strict";

function documentText(body, maxLength = 20000) {
  const stack = [body];
  let text = "", visited = 0;
  const append = value => { text += String(value || "").slice(0, maxLength + 1 - text.length); };
  while (stack.length && text.length <= maxLength && visited++ < 10000) {
    const node = stack.pop();
    if (typeof node === "string") { append(node); continue; }
    if (!node || typeof node !== "object") continue;
    if (node.text) append(node.text);
    if (node.type === "hardBreak") append("\n");
    if (node.type === "mention") append(node.attrs?.text || "@사용자");
    if (node.type === "inlineCard" || node.type === "blockCard") append(node.attrs?.url);
    for (const mark of Array.isArray(node.marks) ? node.marks : []) if (mark.type === "link" && mark.attrs?.href) append(` (${mark.attrs.href})`);
    if (["paragraph","heading","listItem","codeBlock","blockquote"].includes(node.type)) stack.push("\n");
    if (Array.isArray(node.content)) for (let i=node.content.length-1;i>=0;i--) stack.push(node.content[i]);
  }
  return { text: text.slice(0,maxLength).trim(), truncated: text.length > maxLength || stack.length > 0 };
}
module.exports = { documentText };
