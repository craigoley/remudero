// A repair's pre-push type check always started with no saved result. A check with none needs a test slot, so it queued
// behind whole test runs, while the merge check of the same worktree started from the canonical checkout's result.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { mergedHeadTypechecks, typecheckPartialRepair } from "#src/lib/merge-probe.js";
import { acquireTestSlot } from "#src/lib/test-slot.js";
import { TYPECHECK_BUILDINFO_NAME } from "#src/lib/typecheck-buildinfo.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** A canonical checkout holding the saved result of a real merge check, and one repair's worktree of it. */
async function repairLane(t: TestContext) {
  const repo = gitRepo({ kind: "repair-typecheck", scope: t });
  writeFileSync(join(repo.dir, ".gitignore"), "node_modules\nstate/\nslots/\nlane/\n");
  writeFileSync(join(repo.dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { types: [], noEmit: true, strict: true }, include: ["*.ts"] }));
  writeFileSync(join(repo.dir, "a.ts"), "export const a: number = 1;\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "base");
  const lane = repo.addWorktree(join(repo.dir, "lane"), "lane", "main");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  symlinkSync(join(repo.dir, "node_modules"), join(lane.dir, "node_modules"));
  const commit = (body: string) => {
    writeFileSync(join(lane.dir, "b.ts"), body);
    lane.git("add", "b.ts");
    lane.git("commit", "-qm", "repair");
    return lane.git("rev-parse", "HEAD").trim();
  };
  const good = commit("export const b: number = 1;\n");
  writeFileSync(join(repo.dir, "c.ts"), "export const c = 1;\n");
  repo.git("add", "c.ts");
  repo.git("commit", "-qm", "main moved");
  const slots = join(repo.dir, "slots");
  mkdirSync(slots);
  const testSlot = { dir: slots, slots: 1, memoryHeadroom: () => 64 * 1024 ** 3, waitBoundMs: 500, pollMs: 20, log: () => {} };
  const seeded = await mergedHeadTypechecks(lane.dir, { mainRef: "main", testSlot });
  assert.equal(seeded.outcome, "passes", JSON.stringify(seeded));
  const saved = join(repo.dir, ".git", TYPECHECK_BUILDINFO_NAME);
  const warmth = () => readFileSync(ledgerPathFor({ root: repo.dir }), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "typecheck.peak").map((row) => row.warm);
  return { lane: lane.dir, commit, good, saved, testSlot, warmth };
}

test("a repair's type check starts from the saved result, so it runs while a test run holds the only slot", async (t) => {
  const fx = await repairLane(t);
  const suite = acquireTestSlot("suite", fx.testSlot);
  t.after(() => suite.release());
  assert.equal(suite.outcome, "acquired");
  const before = readFileSync(fx.saved, "utf8");
  assert.deepEqual(await typecheckPartialRepair(fx.lane, fx.good, { testSlot: fx.testSlot }), { outcome: "passes" });
  assert.deepEqual(fx.warmth(), [false, true], "the merge check started cold and saved its result; the repair's check started from it");
  assert.equal(readFileSync(fx.saved, "utf8"), before, "one repair's candidate never becomes the result later checks start from");
});

test("a repair's type error is still found when the check starts from the saved result", async (t) => {
  const fx = await repairLane(t);
  const suite = acquireTestSlot("suite", fx.testSlot);
  t.after(() => suite.release());
  const broken = fx.commit("export const b: string = 1;\n");
  const verdict = await typecheckPartialRepair(fx.lane, broken, { testSlot: fx.testSlot });
  assert.equal(verdict.outcome, "fails", JSON.stringify(verdict));
  assert.match(verdict.outcome === "fails" ? verdict.text : "", /b\.ts.*TS2322/);
  assert.deepEqual(fx.warmth(), [false, true]);
});
