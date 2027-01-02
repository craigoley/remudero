import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { AUTHOR_CENSUS_ANSWERED_ENV, listRuleSuites, runPreflightFast } from "#src/lib/ci-parity.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function ruleSuiteCli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/list-rule-suites.mjs", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

test("W1-T20471 criterion 1: author preflight and the listing work without the read record", (t) => {
  const listing = ruleSuiteCli("--list");
  assert.equal(listing.status, 0, listing.stderr);
  assert.match(listing.stdout, /^test\/.*\.test\.ts$/m);

  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const saved = process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  process.env[AUTHOR_CENSUS_ANSWERED_ENV] = `${head}:ok`;
  t.after(() => {
    if (saved === undefined) delete process.env[AUTHOR_CENSUS_ANSWERED_ENV];
    else process.env[AUTHOR_CENSUS_ANSWERED_ENV] = saved;
  });

  const log = t.mock.method(console, "log", () => {});
  const result = runPreflightFast(REPO_ROOT, {
    now: () => 0,
    spawn: (_file, args) => {
      assert.ok(!args.includes("scripts/list-rule-suites.mjs"), "hosted CI owns rule-checks on this route");
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(result.ok, true, result.steps.map(({ detail }) => detail).join("\n"));
  assert.ok(result.steps.length > 0);
  assert.doesNotMatch(log.mock.calls.map(({ arguments: args }) => args.join(" ")).join("\n"), /^rule-checks: shadow/m);
  assert.equal(existsSync(join(REPO_ROOT, "scripts/record-rule-suite-reads.mjs")), false);
});

test("W1-T20471 criterion 2: the listing returns the full tracked population with scope selection removed", () => {
  const unknown = ruleSuiteCli("--unknown");
  const scoped = ruleSuiteCli("--list", "--scope", "HEAD");
  assert.equal(unknown.status, 2, unknown.stderr);
  assert.equal(scoped.status, 2, "--scope must be rejected");
  assert.equal(scoped.stderr, unknown.stderr);
  assert.equal(scoped.stdout, "");

  const listing = ruleSuiteCli("--list");
  assert.equal(listing.status, 0, listing.stderr);
  assert.deepEqual(listing.stdout.trim().split(/\r?\n/), listRuleSuites(REPO_ROOT));
});
