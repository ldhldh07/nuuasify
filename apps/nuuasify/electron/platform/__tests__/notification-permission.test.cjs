"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {ensureNotificationPermission,SETTINGS_URL}=require("../notification-permission.cjs");
test("notification settings open only for known denied or unrequested permission",async()=>{
 for (const status of ["authorized","provisional","unknown","denied","not-determined"]) {
  const opened=[];
  const result=await ensureNotificationPermission({getPermission:async()=>status,openSettings:async url=>opened.push(url)});
  assert.equal(result.openedSettings,["denied","not-determined"].includes(status));
  assert.deepEqual(opened,result.openedSettings?[SETTINGS_URL]:[]);
 }
 const result=await ensureNotificationPermission({getPermission:async()=>{throw new Error("native unavailable");},openSettings:()=>assert.fail("unknown must not open settings")});
 assert.equal(result.status,"unknown");
});
