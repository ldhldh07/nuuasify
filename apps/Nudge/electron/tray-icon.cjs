"use strict";

const fs = require("node:fs");
const path = require("node:path");

function createTrayIconSelector(nativeImage, assetsDirectory) {
  const cache = new Map();
  return (unreadCount, showCount = true) => {
    const badge = unreadCount > 0
      ? (showCount ? (unreadCount > 9 ? "9plus" : String(unreadCount)) : "dot")
      : "none";
    if (!cache.has(badge)) {
      const file = badge === "none" ? "trayTemplate.png" : `tray-badges/${badge}.png`;
      const image = nativeImage.createEmpty();
      image.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(path.join(assetsDirectory, file)) });
      image.setTemplateImage(false);
      cache.set(badge, image);
    }
    return cache.get(badge);
  };
}

module.exports = { createTrayIconSelector };
