/**
 * W1-T18896: a worker ran `node scripts/typecheck.mjs` directly (no `--import tsx`) and it died with
 * ERR_MODULE_NOT_FOUND on `clock.js`, since src/lib imports `.js` specifiers that name `.ts` files.
 * The checkout under test is an empty temp dir with no tsc, so a run that loads reaches "could not run tsc" (127).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "scripts", "typecheck.mjs");

function run(nodeArgs: string[]): { status: number | null; stderr: string } {
  const cwd = mkdtempSync(join(tmpdir(), "rmd-typecheck-papercut-"));
  try {
    const env = { ...process.env, NODE_V8_COVERAGE: "" };
    const res = spawnSync(process.execPath, [...nodeArgs, SCRIPT], { cwd, env, encoding: "utf8", timeout: 120_000 });
    return { status: res.status, stderr: res.stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("W1-T18896: reproduces and resolves the recurring scripts/typecheck.mjs failure", () => {
  const res = run([]);
  assert.doesNotMatch(res.stderr, /ERR_MODULE_NOT_FOUND/);
  assert.match(res.stderr, /could not run tsc/);
  assert.equal(res.status, 127);
});

test("W1-T18896: existing successful use of scripts/typecheck.mjs is preserved", () => {
  const res = run(["--import", pathToFileURL(join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href]);
  assert.match(res.stderr, /could not run tsc/);
  assert.equal(res.status, 127);
});
