import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { checkProofCommand, CHECK_PROOF_EXIT } from "#src/lib/check-proof.js";
import { certainStaleProofs } from "#src/lib/proof-base-stale.js";
import { setProofSandboxForTests } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
// @ts-expect-error Executable gate has no declaration file.
import { evaluateProofDiscrimination, evaluateProofDiscriminationConcurrently, sharedStaleGreps } from "#scripts/proof-discrimination-gate.mjs";

before(() => setProofSandboxForTests({ mode: "unsandboxed", reason: "compare grep verdicts over fixture trees" }));
after(() => setProofSandboxForTests());

function checkProof(t: TestContext, dir: string, proof: string, base: string) {
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (...args: unknown[]) => { lines.push(args.join(" ")); });
  const cwd = t.mock.method(process, "cwd", () => dir);
  let status: number;
  try {
    status = checkProofCommand([proof, "--base", base]);
  } finally {
    cwd.mock.restore();
    log.mock.restore();
  }
  return { status, stdout: lines.join("\n") };
}

function compare(t: TestContext, linked: boolean, baseMatches: boolean) {
  const repo = gitRepo({ scope: t, kind: "w1-t19552" });
  mkdirSync(join(repo.dir, "src"));
  const target = linked ? "src/link.txt" : "src/target.txt";
  writeFileSync(join(repo.dir, "src/target.txt"), baseMatches ? "needle\n" : "other\n");
  if (linked) symlinkSync("target.txt", join(repo.dir, target));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "base");
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "src/target.txt"), "needle\nchanged\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "head");
  const proof = `grep: needle in ${target}`;
  const criteria = [{ claim: "matches", proof }];
  const result = checkProof(t, repo.dir, proof, base);
  const classifyGreps = sharedStaleGreps(repo.dir);
  return {
    proof, result, dir: repo.dir, base, classifyGreps,
    rows: classifyGreps(criteria, base),
    certain: certainStaleProofs(criteria, repo.dir, base),
    gate: evaluateProofDiscrimination(criteria, base, () => result, { classifyGreps }),
  };
}

test("W1-T19552 criterion 1: a grep whose base target is a symlink keeps check-proof's stale verdict", (t) => {
  const observed = compare(t, true, true);
  assert.equal(observed.result.status, CHECK_PROOF_EXIT.executedStale, observed.result.stdout);
  assert.deepEqual(observed.gate.stale.map((row: { proof: string }) => row.proof), [observed.proof]);
  assert.equal(observed.rows[0]?.unknown, true);
  assert.deepEqual(observed.certain, [], "existing callers still receive only certain findings");

  const discriminating = compare(t, true, false);
  assert.equal(discriminating.result.status, CHECK_PROOF_EXIT.pass, discriminating.result.stdout);
  assert.equal(discriminating.rows[0]?.unknown, true);
  assert.deepEqual(discriminating.gate.stale, [], "an unknown row also preserves check-proof's passing verdict");
});

test("W1-T19552 criterion 1: a grep whose base target is a symlink keeps check-proof's stale verdict in a mixed concurrent batch", async (t) => {
  const observed = compare(t, true, true);
  const readableStale = "grep: needle in src/target.txt";
  const readableClear = "grep: changed in src/target.txt";
  const criteria = [observed.proof, readableStale, readableClear].map((proof) => ({ proof }));
  const results = new Map([
    [observed.proof, observed.result],
    [readableStale, checkProof(t, observed.dir, readableStale, observed.base)],
    [readableClear, checkProof(t, observed.dir, readableClear, observed.base)],
  ]);
  assert.deepEqual([...results.values()].map(({ status }) => status),
    [CHECK_PROOF_EXIT.executedStale, CHECK_PROOF_EXIT.executedStale, CHECK_PROOF_EXIT.pass]);
  assert.deepEqual(observed.classifyGreps(criteria, observed.base).map((row: { proof: string; unknown?: true }) =>
    ({ proof: row.proof, unknown: row.unknown === true })), [
    { proof: readableStale, unknown: false },
    { proof: observed.proof, unknown: true },
  ]);
  const asked: string[] = [];
  const gate = await evaluateProofDiscriminationConcurrently(criteria, observed.base, async (proof: string, base: string) => {
    assert.equal(base, observed.base);
    asked.push(proof);
    assert.ok(results.has(proof));
    return results.get(proof)!;
  }, { classifyGreps: observed.classifyGreps, poolSize: () => 2 });
  assert.deepEqual(asked, criteria.map(({ proof }) => proof));
  assert.deepEqual(gate.stale.map((row: { proof: string }) => row.proof), [observed.proof, readableStale]);
  assert.deepEqual(gate.unreadable, []);
  assert.equal(gate.executed, 3);
});

test("W1-T19552 criterion 2: a grep the shared rule names at a readable base is still stale", (t) => {
  const observed = compare(t, false, true);
  assert.equal(observed.result.status, CHECK_PROOF_EXIT.executedStale, observed.result.stdout);
  assert.deepEqual(observed.rows, observed.certain);
  assert.deepEqual(observed.certain.map((row) => row.proof), [observed.proof]);
  assert.deepEqual(observed.gate.stale.map((row: { proof: string }) => row.proof), [observed.proof]);
});

test("W1-T19552 criterion 3: a grep the shared rule clears at a readable base still passes the gate", (t) => {
  const observed = compare(t, false, false);
  assert.equal(observed.result.status, CHECK_PROOF_EXIT.pass, observed.result.stdout);
  assert.deepEqual(observed.rows, []);
  assert.deepEqual(observed.gate.stale, []);
  assert.deepEqual(observed.gate.unreadable, []);
  assert.equal(observed.gate.executed, 1);
});
