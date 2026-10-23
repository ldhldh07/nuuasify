"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeRequestLinks, mergeRequestReference } = require("../work-links.cjs");
const origins = ["https://git.example.com"];
test("MR links accept only connected HTTPS origins, canonicalize anchors, reject credentials and invalid project paths", () => {
  const url = "https://git.example.com/office/front/app/-/merge_requests/42";
  assert.equal(mergeRequestReference(`${url}?x=1#note_2`, origins).url, url);
  for (const bad of [url.replace("git.example.com", "git.example.com.evil.invalid"), url.replace("https:", "http:"), url.replace("https://", "https://user:pass@"), "https://git.example.com/office/%2Fapi/-/merge_requests/1", "https://git.example.com/office/app/-/merge_requests/0", "https://git.example.com/office/app/-/merge_requests/1/changes"]) assert.equal(mergeRequestReference(bad, origins), null);
  const body = { content: [{ text: `See ${url}.`, marks: [{ attrs: { href: url + "#note_2" } }] }, { attrs: { url: url.replace("/42", "/43") } }] };
  assert.deepEqual(mergeRequestLinks(body, origins).map(link => link.iid).sort(), [42, 43]);
  assert.equal(mergeRequestLinks(body, []).length, 0);
});
