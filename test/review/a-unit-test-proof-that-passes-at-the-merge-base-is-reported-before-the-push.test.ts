import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { CHECK_PROOF_EXIT } from "#src/lib/check-proof.js";
import { CHECK_PROOF_STALE_EXIT, certainStaleUnitTestProofs, type BaseProofRunner, type ProofCriterion, type StaleProofRow } from "#src/lib/proof-base-stale.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const { CHECK_PROOF_STALE, proofResolveVerdict, runCheckProofAtBase, staleProofsAt } = (await import(pathToFileURL(`${REPO_ROOT}/scripts/proof-resolve-precheck.mjs`).href)) as {
  CHECK_PROOF_STALE: number;
  proofResolveVerdict: (input: {
    diff: string; headRef: string; headMessage: string;
    resolveCriteria: () => ProofCriterion[]; refusalsFor: () => unknown[]; staleFor: () => StaleProofRow[];
  }) => { exit: number; lines: string[] };
  runCheckProofAtBase: (proof: string, cwd: string, baseRev: string, spawn?: () => { error?: Error; status: number | null }) => number | null;
  staleProofsAt: (criteria: ProofCriterion[], root: string, base: string, arms: {
    grep: (c: ProofCriterion[], root: string, base: string) => StaleProofRow[]; unit: (c: ProofCriterion[], root: string, base: string) => StaleProofRow[];
  }) => StaleProofRow[];
};
const CHECK_PROOF_NO_MATCH = CHECK_PROOF_EXIT.noMatch;
const atBase: BaseProofRunner = (proof, cwd, baseRev) => runCheckProofAtBase(proof, cwd, baseRev);

// W1-T15763: OBSERVED 2026-12-02 from the Actions API, proof-discrimination failed 54 times across 39 core branches in
// a week, and 36 of them named a stale `unit test:` proof. The pre-push check asked only `grep:` proofs at the base, so
// each one was found a CI round later. It now asks check-proof at the merge base for every `unit test:` proof too.

const proof = (title: string) => `unit test: ${title}`;
const criterion = (title: string, extra: Partial<ProofCriterion> = {}): ProofCriterion => ({ claim: `claim of ${title}`, proof: proof(title), ...extra });
const BASE = "a".repeat(40);

test("W1-T15763 criterion 1: a unit-test proof that also passes at the merge base is reported before the push", () => {
  const asked: string[] = [];
  const rows = certainStaleUnitTestProofs([criterion("stale one"), criterion("discriminating one")], REPO_ROOT, BASE, (p, cwd, base) => {
    asked.push(`${p} @ ${base.slice(0, 4)} in ${cwd === REPO_ROOT ? "root" : cwd}`);
    return p.endsWith("stale one") ? 5 : 1;
  });
  assert.deepEqual(asked, ["unit test: stale one @ aaaa in root", "unit test: discriminating one @ aaaa in root"], "each unit-test proof is asked at the merge base");
  assert.deepEqual(rows.map((row) => [row.proof, row.dialect]), [["unit test: stale one", "unit test"]], "only the stale proof is a row");
  assert.match(rows[0]!.why, /passes at the merge base aaaaaaaaa too/);

  const verdict = proofResolveVerdict({
    diff: "diff --git a/src/x.ts b/src/x.ts\n", headRef: "run-W1-T9-1", headMessage: "",
    resolveCriteria: () => [criterion("stale one")],
    refusalsFor: () => [],
    staleFor: () => staleProofsAt([criterion("stale one")], REPO_ROOT, BASE, {
      grep: () => [{ claim: "g", proof: "grep: x in y", why: "the same grep also matches" }],
      unit: (c, root, base) => certainStaleUnitTestProofs(c, root, base, () => 5),
    }),
  });
  assert.equal(verdict.exit, 0, "a stale proof is reported and never blocks the push");
  const text = verdict.lines.join("\n");
  assert.match(text, /1 of W1-T9's grep proofs ALSO PASS at the merge base/, "the grep block is as before");
  assert.match(text, /1 of W1-T9's unit-test proofs ALSO PASS at the merge base[^\n]*\n  - unit test: stale one/, "the unit-test block names the proof");
  assert.match(text, /make the test assert what this change adds/, "and its remedy");
});

test("W1-T15763 criterion 2: only a stale verdict from check-proof is a finding", () => {
  const outcomes: Record<string, number | null | "throw"> = { pass: 0, fail: 1, refused: 2, nomatch: 3, execerror: 4, signal: null, broken: "throw" };
  const asked: string[] = [];
  const rows = certainStaleUnitTestProofs(Object.keys(outcomes).map((title) => criterion(title)), REPO_ROOT, BASE, (p) => {
    const title = p.slice("unit test: ".length);
    asked.push(title);
    const outcome = outcomes[title]!;
    if (outcome === "throw") throw new Error("spawn failed");
    return outcome;
  });
  assert.deepEqual(rows, [], "no exit but 5 is a finding");
  assert.deepEqual(asked, Object.keys(outcomes), "every unit-test proof was asked");

  const skipped: string[] = [];
  const none = certainStaleUnitTestProofs([
    criterion("guard", { kind: "guard" }),
    criterion("credited", { satisfied_by: "PR-1" }),
    criterion("holdout", { holdout: true }),
    { claim: "grep", proof: "grep: needle in src/x.ts" },
    { claim: "prose", proof: "a sentence that is not a proof" },
    { claim: "no proof" },
  ], REPO_ROOT, BASE, (p) => {
    skipped.push(p);
    return 5;
  });
  assert.deepEqual([none, skipped], [[], []], "a guard, credited, holdout, grep or prose criterion is never run");
});

// A real stale verdict needs a base checkout and run: 113-192 s under this setup's fresh HOME, past the reviewer's proof timeout
// on a loaded host. A proof no test carries answers through the same spawn in seconds; criteria 1 and 2 hold the stale mapping.
test("W1-T15763 criterion 3: the default runner spawns check-proof and returns its exit", { timeout: 120_000 }, () => {
  const head = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.equal(CHECK_PROOF_STALE_EXIT, CHECK_PROOF_STALE, "the predicate's stale exit is check-proof's own");
  const absent = ["W1-T15763", "a title", "no test in this repository carries"].join(" ");
  assert.equal(runCheckProofAtBase(`unit test: ${absent}`, REPO_ROOT, head), CHECK_PROOF_NO_MATCH, "the spawned check-proof answers no-match");
  assert.deepEqual(certainStaleUnitTestProofs([criterion(absent)], REPO_ROOT, head, atBase), [], "and no-match is no finding");
  assert.throws(() => runCheckProofAtBase("unit test: x", REPO_ROOT, head, () => ({ error: new Error("spawn ENOENT"), status: null })), /spawn ENOENT/,
    "a broken spawn throws, which the predicate reads as no finding");
});
