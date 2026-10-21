"use strict";

const SETTINGS_URL=`x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${require("../../identity.json").bundleId}`;
async function ensureNotificationPermission({getPermission,openSettings}) {
  let status;
  try { status=await getPermission(true); } catch { status="unknown"; }
  const needsSettings=["denied","not-determined"].includes(status);
  if (needsSettings) await openSettings(SETTINGS_URL);
  return {status,openedSettings:needsSettings};
}
function nativePermission() {
  if (process.platform !== "darwin") return Promise.resolve("unknown");
  return require("../../native/notification-permission.node").getPermission(true);
}
module.exports={ensureNotificationPermission,nativePermission,SETTINGS_URL};
