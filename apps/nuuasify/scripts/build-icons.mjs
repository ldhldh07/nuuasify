import { chromium } from "playwright-core";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const assets = fileURLToPath(new URL("../assets", import.meta.url));
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-icons-"));
const iconset = path.join(directory, "nuuasify.iconset");
await fs.mkdir(iconset);
const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_EXECUTABLE ||
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  // Only local, self-contained SVGs are rendered. No website or saved profile.
  await page.route("**/*", (route) => route.abort());
  async function render(source, size, destination) {
    const svg = await fs.readFile(path.join(assets, source), "utf8");
    await renderSvg(svg, size, size, destination);
  }
  async function renderSvg(svg, width, height, destination) {
    await page.setViewportSize({ width, height });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{width:100vw;height:100vh;display:block}</style>${svg}`,
    );
    await page.screenshot({ path: destination, omitBackground: true });
  }
  await render("nuuasify.svg", 1024, path.join(assets, "nuuasify.png"));
  // Rasterize once: rapid Chromium viewport changes can leave a torn small
  // screenshot. Derive every ICNS representation from the same full-size image.
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const target = path.join(iconset, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`);
      execFileSync("sips", ["-z", pixels, pixels, path.join(assets, "nuuasify.png"), "--out", target], { stdio: "pipe" });
    }
  }
  const traySvg = await fs.readFile(path.join(assets, "trayTemplate.svg"), "utf8");
  await renderSvg(traySvg, 48, 36, path.join(assets, "trayTemplate.png"));
  await fs.mkdir(path.join(assets, "tray-badges"), { recursive: true });
  for (const badge of ["dot", ...Array.from({ length: 9 }, (_, i) => String(i + 1)), "9plus"]) {
    const overlay = badge === "dot"
      ? '<circle cx="25" cy="4" r="4" fill="#F30B35"/>'
      : `<circle cx="26" cy="6" r="6" fill="#F30B35"/><text x="26" y="6" text-anchor="middle" dominant-baseline="central" fill="white" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="${badge === "9plus" ? 8 : 10}" font-weight="750">${badge === "9plus" ? "9+" : badge}</text>`;
    const badgedSvg = traySvg.replace(/<circle cx="23" cy="3"[^>]*\/>/, "");
    await renderSvg(badgedSvg.replace("</svg>", `${overlay}</svg>`), 48, 36,
      path.join(assets, "tray-badges", `${badge}.png`));
  }
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", path.join(assets, "nuuasify.icns")]);
  console.log("Built nuuasify app and menu bar icons.");
} finally {
  await browser.close();
  await fs.rm(directory, { recursive: true, force: true });
}
