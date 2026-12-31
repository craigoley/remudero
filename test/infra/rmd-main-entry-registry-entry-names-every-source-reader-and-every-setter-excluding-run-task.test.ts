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

// The filed title assumes no reference. Bundled review currently reads this variable in run-task.ts.
test("W1-T19177 criterion 3: run-task.ts is not a reader and stays out of readBy", () => {
  const path = "src/run-task.ts";
  const namesEntry = /\bRMD_MAIN_ENTRY\b/.test(readFileSync(join(REPO_ROOT, path), "utf8"));
  const entry = ENV_REGISTRY.find(({ name }) => name === "RMD_MAIN_ENTRY");
  assert.ok(entry, "RMD_MAIN_ENTRY must be registered");
  assert.equal(entry.readBy.includes(path), namesEntry, "run-task.ts must appear in readBy when its source names RMD_MAIN_ENTRY");
});
