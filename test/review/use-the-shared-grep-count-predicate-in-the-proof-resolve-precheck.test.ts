import assert from "node:assert/strict";
import { test } from "node:test";
import { checkProofChildArgv } from "#src/lib/check-proof.js";
import type { ProofCriterion, StaleProofRow } from "#src/lib/proof-base-stale.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error The executable precheck has no declaration file.
import * as precheck from "#scripts/proof-resolve-precheck.mjs";

const proof = "grep: marker in src/example.ts";
const criteria: ProofCriterion[] = [{ claim: "the marker is added", proof }];
const row: StaleProofRow = { claim: criteria[0]!.claim!, proof, why: "also matches at the merge base" };
const base = "merge-base";

function verdict(staleFor: () => StaleProofRow[]) {
  return precheck.proofResolveVerdict({
    diff: "diff --git a/src/example.ts b/src/example.ts\n",
    headRef: "run-W1-T19550-1", headMessage: "",
    resolveCriteria: () => criteria, refusalsFor: () => [], staleFor,
  }) as { exit: number; lines: string[] };
}

test("W1-T19550 criterion 1: a grep that matches more lines at head than at the merge base is not reported stale by the precheck", () => {
  const asked: string[][] = [];
  const result = verdict(() => precheck.staleProofsAt(criteria, REPO_ROOT, base, {
    grep: () => [row], unit: () => [],
    count: (given: string, root: string, rev: string) => {
      asked.push([given, root, rev]);
      return { head: "10", base: "9" };
    },
  }));
  assert.equal(result.exit, 0);
  assert.deepEqual(result.lines, ["proof-resolve-precheck: OK -- 1 W1-T19550 criteria, none the reviewer is certain to refuse"]);
  assert.deepEqual(asked, [[proof, REPO_ROOT, base]], "the count reader receives the classified proof and the same tree and base");
});

test("W1-T19550 criterion 2: a grep matching the same number of lines at head and at the merge base is still reported stale", () => {
  const result = verdict(() => precheck.staleProofsAt(criteria, REPO_ROOT, base, {
    grep: () => [row], unit: () => [], count: () => ({ head: "2", base: "2" }),
  }));
  assert.equal(result.exit, 0, "the stale finding remains report-only");
  const text = result.lines.join("\n");
  assert.match(text, /1 of W1-T19550's grep proofs ALSO PASS at the merge base/);
  assert.ok(text.includes(proof));
  assert.match(text, /name this defect in your report and stop/);
});

test("the precheck retains stale rows without counts and never count-clears a unit-test row", () => {
  const unit: StaleProofRow = { claim: "unit", proof: "unit test: old behavior", why: "passes at base", dialect: "unit test" };
  const arms = { grep: () => [row], unit: () => [unit] };
  assert.deepEqual(precheck.staleProofsAt(criteria, REPO_ROOT, base, arms), [row, unit]);
  for (const counts of [
    { head: "1", base: "2" }, { head: "not reported", base: "1" },
    { head: "2", base: "not reported" }, { head: "bad", base: "1" },
  ]) {
    assert.deepEqual(precheck.staleProofsAt(criteria, REPO_ROOT, base, { ...arms, count: () => counts }), [row, unit]);
  }
  assert.deepEqual(precheck.staleProofsAt(criteria, REPO_ROOT, base, {
    ...arms, count: () => ({ head: "3", base: "1" }),
  }), [unit]);
});

test("the precheck reads count lines from the gate's check-proof child and retains unreadable counts", (t) => {
  const spawn = (file: string, argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
    assert.equal(file, process.execPath);
    assert.deepEqual(argv, checkProofChildArgv(proof, base));
    assert.equal(options.cwd, REPO_ROOT);
    assert.equal(options.env.RMD_SELF_SYNC_DONE, "1");
    return { status: 5, stdout: "  hits: 999\nhits:       10\nverdict: pass\nbase hits:  9\nbase: pass\n" };
  };
  assert.deepEqual(precheck.runCheckProofCountsAtBase(proof, REPO_ROOT, base, spawn), { head: "10", base: "9" });
  for (const stdout of ["", "hits: bad\nbase hits: ?\n", "  hits: 10\n  base hits: 9\n"]) {
    assert.deepEqual(precheck.runCheckProofCountsAtBase(proof, REPO_ROOT, base, () => ({ status: 0, stdout })), {
      head: "not reported", base: "not reported",
    });
  }
  assert.deepEqual(precheck.runCheckProofCountsAtBase(proof, REPO_ROOT, base, () => ({
    status: null, stdout: "hits: 10\nbase hits: 9\n",
  })), { head: "not reported", base: "not reported" }, "a signalled child cannot clear a stale row");

  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));
  const rows = precheck.staleProofsAt(criteria, REPO_ROOT, base, {
    grep: () => [row], unit: () => [],
    count: () => precheck.runCheckProofCountsAtBase(proof, REPO_ROOT, base, () => ({ error: new Error("spawn ENOENT") })),
  });
  assert.deepEqual(rows, [row]);
  assert.match(errors.join("\n"), /spawn ENOENT/);
});

test("the production count reader runs check-proof over a real head and base", { timeout: 120_000 }, () => {
  const keptProof = 'grep: "name": "remudero" in package.json';
  assert.deepEqual(precheck.runCheckProofCountsAtBase(keptProof, REPO_ROOT, "HEAD"), { head: "1", base: "1" });
  const kept = [{ claim: "package name is kept", proof: keptProof }];
  const rows = precheck.staleProofsAt(kept, REPO_ROOT, "HEAD", { count: precheck.runCheckProofCountsAtBase });
  assert.deepEqual(rows.map((found: StaleProofRow) => found.proof), [keptProof]);
});
