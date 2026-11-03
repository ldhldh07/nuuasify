import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { nativeSwiftSources } from "../pack-native.mjs";

test("native packaging discovers nested production sources without test or build entry points", async () => {
  const native = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-source-discovery-"));
  try {
    const files = ["sources/app/App.swift", "sources/features/inbox/InboxView.swift", "sources/shared/README.md", "tests/Tests.swift", "build/Generated.swift"];
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(native, file)), { recursive: true });
      await fs.writeFile(path.join(native, file), "");
    }
    assert.deepEqual(await nativeSwiftSources(path.join(native, "sources")), [
      path.join(native, "sources/app/App.swift"),
      path.join(native, "sources/features/inbox/InboxView.swift"),
    ]);
  } finally {
    await fs.rm(native, { recursive: true, force: true });
  }
});
