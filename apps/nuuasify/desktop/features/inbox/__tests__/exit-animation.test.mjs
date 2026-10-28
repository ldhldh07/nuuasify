import test from "node:test";
import assert from "node:assert/strict";
import { bundleMemberKey, isMarkedRead } from "../exit-animation.js";

test("방금 읽음 처리된 미읽음 행만 퇴장 대상이다", () => {
  const readKeys = new Set(["acc:1"]);
  assert.equal(isMarkedRead({ kind: "row", key: "acc:1", wasUnread: true }, readKeys), true);
  assert.equal(isMarkedRead({ kind: "row", key: "acc:1", wasUnread: false }, readKeys), false);
  assert.equal(isMarkedRead({ kind: "row", key: "acc:2", wasUnread: true }, readKeys), false);
});

test("묶음은 첫 번째 멤버의 읽음 여부로 판단한다", () => {
  assert.equal(bundleMemberKey("acc:bundle:10001"), "acc:10001");
  assert.equal(isMarkedRead({ kind: "bundle", key: "acc:bundle:10001", wasUnread: true }, new Set(["acc:10001"])), true);
});
