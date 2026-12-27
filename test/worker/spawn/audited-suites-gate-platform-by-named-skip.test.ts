// @source-text-subject: the audited suites' host-platform gates are the subject of this ratchet.
// @census-reads: test/worker/spawn/ test/worker-keychain-account.test.ts
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const spawnDirectory = "test/worker/spawn";
const guardName = "audited-suites-gate-platform-by-named-skip.test.ts";
const fleetSuite = `${spawnDirectory}/fleet-claude-transcript-launch.test.ts`;
const keychainSuite = "test/worker-keychain-account.test.ts";

function auditedSuitePlatformReads() {
  const files = readdirSync(join(REPO_ROOT, spawnDirectory))
    .filter(name => name.endsWith(".test.ts") && name !== guardName)
    .map(name => `${spawnDirectory}/${name}`);
  files.push(keychainSuite);
  return files.flatMap(file => readFileSync(join(REPO_ROOT, file), "utf8")
    .split("\n")
    .flatMap((text, index) => text.includes("process.platform") ? [{ file, line: index + 1, text }] : []));
}

test("W1-T17080 criterion 1: the writer-lock gate is a named test-level skip, not an in-body host branch", () => {
  const source = readFileSync(join(REPO_ROOT, fleetSuite), "utf8");
  assert.match(source, /test\("[^"]+", \{\s*skip: process\.platform !== "linux" \? "[^"\n]*GNU stat[^"\n]*lsattr[^"\n]*flock[^"\n]*" : false,\s*\}, async \(t\) => \{/);
  const reads = auditedSuitePlatformReads().filter(read => read.file === fleetSuite);
  assert.equal(reads.length, 1, "the test-level skip must be the writer suite's only host-platform read");
  assert.ok(reads[0]!.text.includes("skip:"), "the writer assertion must not hide behind an in-body host branch");
});

test("W1-T17080 criterion 2: every host-platform read in the audited suites is a named skip or the reviewed carrier lookup", () => {
  const reads = auditedSuitePlatformReads();
  assert.ok(reads.some(read => read.file === fleetSuite), "the audit must see the writer suite's host gate");
  assert.ok(reads.some(read => read.text.includes("@swc/core-${process.platform}-${process.arch}")),
    "the audit must see the reviewed native carrier lookup");
  assert.deepEqual(reads.filter(read => read.file === keychainSuite), [], "the keychain suite must have no host-platform reads");
  const unreviewed = reads.filter(read => !read.text.includes("skip:") &&
    !read.text.includes("@swc/core-${process.platform}-${process.arch}"));
  assert.deepEqual(unreviewed, [], "host-platform reads must be named skips or the reviewed native carrier lookup");
});
