import assert from "node:assert/strict";
import test from "node:test";
import { parseFeedURL } from "../release-native.mjs";

test("native releases require a clean HTTPS appcast URL", () => {
  const feed = parseFeedURL("https://updates.example.test/arm64/appcast.xml");
  assert.equal(new URL(".", feed).href, "https://updates.example.test/arm64/");
  for (const url of [
    undefined,
    "http://updates.example.test/appcast.xml",
    "https://user:secret@updates.example.test/appcast.xml",
    "https://updates.example.test/appcast.xml?token=secret",
    "https://updates.example.test/appcast.xml#fragment",
    "https://updates.example.test/",
  ]) assert.throws(() => parseFeedURL(url), /NUUASIFY_APPCAST_URL/);
});
