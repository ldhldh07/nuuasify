import test from "node:test";
import assert from "node:assert/strict";
import { releaseRequirements } from "../release.mjs";
import { validateIdentity } from "../release-check.mjs";
test("release refuses unsigned builds or missing notarization credentials before packaging", () => {
  assert.equal(releaseRequirements({ env: {}, identities: "0 valid identities found", platform: "darwin" }).length, 2);
  const env = { CSC_NAME: "Developer ID Application: Example (TEAM)", APPLE_KEYCHAIN_PROFILE: "example-notary" };
  assert.deepEqual(releaseRequirements({ env, identities: `1) hash "${env.CSC_NAME}"`, platform: "darwin" }), []);
  assert.equal(releaseRequirements({ env: { ...env, CSC_NAME: "-" }, identities: "", platform: "darwin" }).length, 1);
  assert.equal(validateIdentity("Signature=adhoc\nTeamIdentifier=not set\nflags=0x10002(adhoc,runtime)"), false);
  assert.equal(validateIdentity("Authority=Developer ID Application: Example (TEAM)\nTeamIdentifier=TEAM\nflags=0x10000(runtime)"), true);
});
