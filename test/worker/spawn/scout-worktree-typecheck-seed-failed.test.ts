import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { installedTypescriptVersion, TYPECHECK_BUILDINFO_NAME } from "#src/lib/typecheck-buildinfo.js";
import { worktreeAdd } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T20157: worktree.typecheck_seed_failed no longer recurs", {
  todo: "The selected diagnostic change does not repair recurrence; live donor evidence is still needed.",
});

test("W1-T20157: the symptom is still recorded when its failure occurs", async (t) => {
  const version = installedTypescriptVersion(REPO_ROOT);
  assert.equal(typeof version, "string");
  for (const [text, reason, donorVersion] of [
    [JSON.stringify({ version: "0.0.1" }), "version-mismatch", "0.0.1"],
    ["{", "invalid-json", null],
    ["null", "invalid-object", null],
    ["{}", "missing-version", null],
    [undefined, "unreadable", null],
  ] as const) {
    await t.test(reason, (t) => {
      const install = gitRepo({ scope: t, kind: "seed-diagnostic-install" });
      const managed = gitRepo({ scope: t, cloneFrom: install.dir, kind: "seed-diagnostic-managed" });
      mkdirSync(join(install.dir, "node_modules"));
      symlinkSync(join(REPO_ROOT, "node_modules", "typescript"), join(install.dir, "node_modules", "typescript"));
      symlinkSync(join(install.dir, "node_modules"), join(managed.dir, "node_modules"));
      const donor = join(install.dir, ".git", TYPECHECK_BUILDINFO_NAME);
      const partName = "rmd-typecheck.1of2.tsbuildinfo";
      if (text === undefined) mkdirSync(donor);
      else writeFileSync(donor, text);
      writeFileSync(join(install.dir, ".git", partName), JSON.stringify({ version }));
      const worktreePath = join(managed.dir, "lane");
      const ledger = join(managed.dir, "ledger.ndjson");
      worktreeAdd(managed.dir, worktreePath, "run-seed-diagnostic", "origin/main", {
        warn: () => {},
        log: (step, extra) => appendLedger(ledger, { run_id: "seed-diagnostic", task_id: "W1-T20157", step, ...extra }),
      });
      const rows = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const failures = rows.filter((row) => row.step === "worktree.typecheck_seed_failed");
      assert.equal(failures.length, 1);
      const row = failures[0];
      assert.equal(row.outcome, reason === "unreadable" ? "unwritable" : "mismatch");
      assert.equal(row.worktreePath, worktreePath);
      assert.equal(row.observedAfterRefresh, true);
      assert.equal(row.compilerVersion, version);
      assert.equal(row.donorRoot, install.dir);
      assert.deepEqual(row.donors.map(({ path, donorVersion, reason }: Record<string, unknown>) => ({ path, donorVersion, reason })), [
        { path: donor, donorVersion, reason },
        { path: join(install.dir, ".git", partName), donorVersion: version, reason: "compatible" },
      ]);
      if (reason === "invalid-json") assert.match(row.donors[0].error, /SyntaxError/);
      if (reason === "unreadable") assert.match(row.donors[0].error, /EISDIR/);
      assert.equal(existsSync(join(managed.dir, ".git", TYPECHECK_BUILDINFO_NAME)), false);
      assert.equal(existsSync(join(managed.dir, ".git", partName)), true, "compatible parts still publish despite another donor's mismatch");
    });
  }
});
