"use strict";

const { createHash } = require("node:crypto");
const { readFile, rename } = require("node:fs/promises");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// Run before signing. A changed icon gets a new resource URL so macOS icon
// consumers don't keep reusing an older representation of Resources/icon.icns.
module.exports = async ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== "darwin") return;
  const contents = path.join(appOutDir, `${packager.appInfo.productFilename}.app`, "Contents");
  const source = path.join(contents, "Resources", "icon.icns");
  const digest = createHash("sha256").update(await readFile(source)).digest("hex").slice(0, 16);
  const filename = `nuuasify-${digest}.icns`;
  await rename(source, path.join(contents, "Resources", filename));
  execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleIconFile ${filename}`, path.join(contents, "Info.plist")]);
};
