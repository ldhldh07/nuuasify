import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { packNative } from "./pack-native.mjs";
import { checkRelease } from "./release-check.mjs";
import { releaseRequirements } from "./release.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const sparkleVersion = "2.11.0";
const sparkleDigest = "34940e60a4f8a0b1c3bcbb8a6ecc15a0708b55d0b667e9a3bfc732df354bb89e";

export function parseFeedURL(value, { local = false } = {}) {
  const expected = local ? "the HTTP localhost URL of appcast.xml, with an explicit port" : "the HTTPS URL of appcast.xml";
  const invalid = () => new Error(`Set NUUASIFY_APPCAST_URL to ${expected} without credentials, query or fragment.`);
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  const validOrigin = local ? url.protocol === "http:" && url.hostname === "localhost" && url.port : url.protocol === "https:";
  if (!validOrigin || url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith("/appcast.xml")) throw invalid();
  return url;
}

export async function releaseNative(env = process.env, { local = false } = {}) {
  if (!local) {
    const identities = await run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"])
      .then(result => result.stdout).catch(() => "");
    const problems = releaseRequirements({ env, identities });
    if (problems.length) throw new Error(problems.join("\n"));
  }
  const feed = parseFeedURL(env.NUUASIFY_APPCAST_URL ?? (local ? "http://localhost:47631/appcast.xml" : undefined), { local });
  const { version } = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const dist = path.join(root, "dist");
  await fs.mkdir(dist, { recursive: true });
  const work = await fs.mkdtemp(path.join(dist, ".swift-release-"));
  const notarize = async (file, stapled = file) => {
    const { stdout } = await run("/usr/bin/xcrun", ["notarytool", "submit", file,
      "--keychain-profile", env.APPLE_KEYCHAIN_PROFILE, "--wait", "--output-format", "json"]);
    if (JSON.parse(stdout).status !== "Accepted") throw new Error("Apple did not accept the notarization request.");
    await run("/usr/bin/xcrun", ["stapler", "staple", stapled]);
    await run("/usr/bin/xcrun", ["stapler", "validate", stapled]);
  };

  try {
    const archive = path.join(work, "sparkle.tar.xz");
    const sparkleAsset = `https://github.com/sparkle-project/Sparkle/releases/download/${sparkleVersion}/Sparkle-${sparkleVersion}.tar.xz`;
    await run("/usr/bin/curl", ["--fail", "--silent", "--show-error", "--location", "--proto", "=https",
      "--max-time", "120", "--output", archive, sparkleAsset]);
    if (createHash("sha256").update(await fs.readFile(archive)).digest("hex") !== sparkleDigest)
      throw new Error("The Sparkle distribution does not match its pinned SHA-256.");
    const distribution = path.join(work, "sparkle");
    await fs.mkdir(distribution);
    await run("/usr/bin/tar", ["-xf", archive, "-C", distribution]);

    const account = env.NUUASIFY_SPARKLE_KEY_ACCOUNT?.trim() || (local ? "nuuasify-local-updates" : "nuuasify-updates");
    const tool = name => path.join(distribution, "bin", name);
    if (local) await run(tool("generate_keys"), ["--account", account]);
    const { stdout } = await run(tool("generate_keys"), ["--account", account, "-p"]);
    const publicKey = stdout.trim();
    if (!/^[A-Za-z0-9+/]{43}=$/.test(publicKey))
      throw new Error("The selected Sparkle Keychain account has no usable public key.");

    const volume = path.join(work, "volume");
    const artifacts = path.join(work, "artifacts");
    await fs.mkdir(volume);
    await fs.mkdir(artifacts);
    const app = await packNative({ appPath: path.join(volume, "nuuasify.app"), updates: {
      distribution, publicKey, feedURL: feed.href, signingIdentity: local ? undefined : env.CSC_NAME,
    } });
    if (!local) {
      const notarizationZip = path.join(work, "nuuasify-notarization.zip");
      await run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, notarizationZip]);
      await notarize(notarizationZip, app);
      await checkRelease(app);
    }

    await fs.symlink("/Applications", path.join(volume, "Applications"));
    const dmg = path.join(artifacts, `nuuasify-${version}-swift-${process.arch}${local ? "-local" : ""}.dmg`);
    await run("/usr/bin/hdiutil", ["create", "-volname", "nuuasify", "-srcfolder", volume, "-format", "UDZO", dmg]);
    if (!local) {
      await run("/usr/bin/codesign", ["--force", "--sign", env.CSC_NAME, "--timestamp", dmg]);
      await notarize(dmg);
      await run("/usr/bin/codesign", ["--verify", "--strict", dmg]);
    }
    await run("/usr/bin/hdiutil", ["verify", dmg]);
    const key = path.join(work, "local-signing-key");
    if (local) {
      await run(tool("generate_keys"), ["--account", account, "-x", key]);
      await fs.chmod(key, 0o600);
    }
    await run(tool("generate_appcast"), [...(local ? ["--ed-key-file", key] : ["--account", account]), "--maximum-deltas", "0",
      "--download-url-prefix", new URL(".", feed).href, artifacts]);
    const appcast = await fs.readFile(path.join(artifacts, "appcast.xml"), "utf8");
    if (!appcast.includes("<!-- sparkle-signatures:") || !appcast.includes("sparkle:edSignature=") ||
        !appcast.includes("sparkle:bundleIdentifier") ||
        !appcast.includes(path.basename(dmg))) {
      throw new Error("The generated appcast is missing the feed signature, signed update, or bundle identifier.");
    }

    const destination = path.join(dist, `swift-${version}-${process.arch}${local ? "-local" : ""}`);
    await fs.rename(artifacts, destination);
    return destination;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await releaseNative(process.env, { local: process.argv.includes("--local") })
    .then(directory => console.log(`Verified Swift release files: ${directory}`))
    .catch(error => {
      console.error(error.code === undefined ? error.message : "Swift release command failed. Check the signing, Keychain, and build prerequisites.");
      process.exitCode = 1;
    });
