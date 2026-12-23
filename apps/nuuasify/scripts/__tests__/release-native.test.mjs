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

test("the personal release only accepts a localhost HTTP feed with a port", () => {
  const options = { local: true };
  const url = "http://localhost:47631/appcast.xml";
  assert.equal(parseFeedURL(url, options).href, url);
  for (const value of [
    "http://localhost/appcast.xml",
    "http://localhost.example.test:47631/appcast.xml",
    "https://localhost:47631/appcast.xml",
    "http://localhost:47631/appcast.xml?query=1",
    "http://user@localhost:47631/appcast.xml",
  ]) assert.throws(() => parseFeedURL(value, options), /NUUASIFY_APPCAST_URL/);
  assert.throws(() => parseFeedURL(url), /NUUASIFY_APPCAST_URL/);
});
