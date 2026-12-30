import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { ENV_REGISTRY } from "#src/lib/config-schema.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: Registry reader paths must cover references in the source tree.
// @census-reads: src/
test("test/infra/rmd-main-entry-registry-entry-names-every-source-reader-and-every-setter-excluding-run-task.test.ts: readBy lists every source reader", () => {
  const sourceReaders: string[] = [];
  for (const file of readdirSync(join(REPO_ROOT, "src"), { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const fullPath = join(file.parentPath, file.name);
    const sourcePath = relative(REPO_ROOT, fullPath).split(sep).join("/");
    if (sourcePath !== "src/lib/config-schema.ts" && /\bRMD_MAIN_ENTRY\b/.test(readFileSync(fullPath, "utf8"))) {
      sourceReaders.push(sourcePath);
    }
  }

  assert.ok(sourceReaders.includes("src/lib/main-entry.ts"), "the census must find the daemon's reader");
  const entry = ENV_REGISTRY.find(({ name }) => name === "RMD_MAIN_ENTRY");
  assert.ok(entry, "RMD_MAIN_ENTRY must be registered");
  assert.deepEqual([...entry.readBy].sort(), sourceReaders.sort());
});
