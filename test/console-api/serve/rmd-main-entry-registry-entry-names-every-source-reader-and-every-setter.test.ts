// @source-text-subject: the reader list is checked against RMD_MAIN_ENTRY references in src/.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { ENV_REGISTRY } from "#src/lib/config-schema.js";
import { supervisorEntry } from "#src/lib/serve-supervisor-main.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const mainEntry = ENV_REGISTRY.find(({ name }) => name === "RMD_MAIN_ENTRY");
assert.ok(mainEntry, "RMD_MAIN_ENTRY must be registered");

test("W1-T19177 criterion 1: readBy names the serve supervisor module that reads RMD_MAIN_ENTRY", () => {
  const env = { RMD_MAIN_ENTRY: "tsx:registry-proof" };
  assert.equal(supervisorEntry(env, { bundled: () => false }).entry_reason, "registry-proof");
  assert.equal(Object.hasOwn(env, "RMD_MAIN_ENTRY"), false);
  assert.ok(mainEntry.readBy.includes("src/lib/serve-supervisor-main.ts"));
});

test("W1-T19177 criterion 2: every src module that names RMD_MAIN_ENTRY is in its readBy, found from the source text", () => {
  const readers: string[] = [];
  for (const entry of readdirSync(join(REPO_ROOT, "src"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const sourcePath = relative(REPO_ROOT, path).split(sep).join("/");
    if (sourcePath === "src/lib/config-schema.ts") continue;
    if (/\bRMD_MAIN_ENTRY\b/.test(readFileSync(path, "utf8"))) readers.push(sourcePath);
  }
  assert.ok(readers.includes("src/lib/main-entry.ts"), "the scan must find the existing daemon reader");
  assert.deepEqual([...mainEntry.readBy].sort(), readers.sort());
});

test("W1-T19177 criterion 3: run-task.ts is not a reader and stays out of readBy", {
  todo: "Bundled review reads RMD_MAIN_ENTRY in src/run-task.ts, so criterion 2 requires it in readBy.",
}, () => {
  const runTaskPath = "src/run-task.ts";
  const source = readFileSync(join(REPO_ROOT, runTaskPath), "utf8");
  assert.deepEqual({
    namesMainEntry: /\bRMD_MAIN_ENTRY\b/.test(source),
    listedInReadBy: mainEntry.readBy.includes(runTaskPath),
  }, { namesMainEntry: false, listedInReadBy: false });
});

test("W1-T19177 criterion 4: the purpose names bin/rmd, the review verb and deploy/serve-container.sh as setters", () => {
  assert.match(mainEntry.purpose, /\bbin\/rmd\b[^.]*\bdaemon\b[^.]*\breview\b/);
  for (const verb of ["approve", "reframe", "host-alert", "live-edits", "progress-watchdog", "deploy-run"]) {
    assert.match(mainEntry.purpose, new RegExp(`\\b${verb}\\b`));
  }
  assert.match(mainEntry.purpose, /\bdeploy\/serve-container\.sh\b[^.]*\bserve supervisor\b/);
});

test("W1-T19177 criterion 5: every registry entry is still unique, with a purpose and at least one reader", () => {
  const names = ENV_REGISTRY.map(({ name }) => name);
  assert.equal(new Set(names).size, names.length, "registry names must be unique");
  for (const { name, purpose, readBy } of ENV_REGISTRY) {
    assert.ok(purpose.trim(), `${name} must describe its purpose`);
    assert.ok(readBy.length > 0, `${name} must name at least one reader`);
  }
});
