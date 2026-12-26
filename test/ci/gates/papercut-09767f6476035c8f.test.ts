/**
 * W1-T18896: a worker ran `node scripts/typecheck.mjs` directly (no `--import tsx`) and it died with
 * ERR_MODULE_NOT_FOUND on `clock.js`, since src/lib imports `.js` specifiers that name `.ts` files.
 * That test's checkout is an empty temp dir with no tsc, so a run that loads reaches "could not run tsc" (127).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "scripts", "typecheck.mjs");

/** Runs the script in a new checkout: empty, or with this repository's tsc and `source` as its only file. */
function run(nodeArgs: string[], source?: string): { status: number | null; stdout: string; stderr: string } {
  const cwd = mkdtempSync(join(tmpdir(), "rmd-typecheck-papercut-"));
  try {
    if (source !== undefined) {
      symlinkSync(join(REPO_ROOT, "node_modules"), join(cwd, "node_modules"));
      writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, types: [] }, files: ["source.ts"] }));
      writeFileSync(join(cwd, "source.ts"), source);
    }
    const env = { ...process.env, NODE_V8_COVERAGE: "" };
    const res = spawnSync(process.execPath, [...nodeArgs, SCRIPT], { cwd, env, encoding: "utf8", timeout: 120_000 });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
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
  // What `npm run typecheck` runs, against a checkout that has tsc: a clean file exits 0, and a type error still exits 2.
  const tsx = pathToFileURL(join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
  const clean = run(["--import", tsx], "export const kept: number = 1;\n");
  assert.equal(clean.status, 0, clean.stderr);
  const broken = run(["--import", tsx], 'export const kept: number = "one";\n');
  assert.equal(broken.status, 2, broken.stderr);
  assert.match(broken.stdout, /source\.ts\(1,14\): error TS2322/);
});
