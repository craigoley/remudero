import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";

/**
 * W1-T15936: the proof-discrimination gate judges a dialect `grep:` proof by the shared stale-proof rule
 * (`certainStaleProofs`, the one the pre-push precheck uses), not by check-proof's exit alone.
 */
type Criterion = { claim?: string; proof?: string; kind?: string; satisfied_by?: string };
type ProofResult = { status: number | null; stdout: string; stderr?: string };
type Evaluation = {
  stale: Array<{ proof: string }>;
  unreadable: unknown[];
  executed: number;
  credited: number;
  guarded: number;
  countDiscriminated: Array<{ proof: string }>;
  sharedUnavailable?: string;
};
type Classify = (criteria: Criterion[], mergeBase: string) => Array<{ proof: string }>;

// @ts-expect-error The gate script is an executable .mjs with no declaration file.
const gateModule = await import("#scripts/proof-discrimination-gate.mjs");
const gate = gateModule as unknown as {
  evaluateProofDiscrimination: (criteria: Criterion[], base: string, run: (proof: string, base: string) => ProofResult,
    opts?: { classifyGreps?: Classify }) => Evaluation;
  sharedStaleGreps: (root: string) => Classify;
};

const PARITY: ProofResult = { status: 5, stdout: "hits: 2\nverdict: pass\nbase hits: 2\nbase: pass\n" };
const PASSING: ProofResult = { status: 0, stdout: "hits: 1\nverdict: pass\nbase hits: 0\nbase: no-match\n" };
/** check-proof's own words for a proof that passes at head and matches no more lines there than at the base. */
const EVEN: ProofResult = { status: 0, stdout: "hits: 1\nverdict: pass\nbase hits: 1\nbase: pass\n" };
const GREP = "grep: marker-one in src/a.ts";
const UNIT = "unit test: a unit proof title";

test("W1-T15936 criterion 1: proof discrimination gate uses the shared stale classifier for dialect grep proofs", () => {
  const criteria: Criterion[] = [{ claim: "grep", proof: GREP }, { claim: "unit", proof: UNIT }];
  const asked: string[][] = [];
  // check-proof says parity (exit 5) for the grep, yet the shared rule does not name it: it is not stale.
  const clear = gate.evaluateProofDiscrimination(criteria, "base", () => PARITY, {
    classifyGreps: (given, base) => {
      asked.push([...given.map((c) => c.proof ?? ""), base]);
      return [];
    },
  });
  assert.deepEqual(asked, [[GREP, "base"]], "only the dialect grep goes to the shared rule, with the merge base");
  assert.deepEqual(clear.stale.map((row) => row.proof), [UNIT], "the unit proof keeps check-proof's verdict; the grep is cleared");

  // check-proof reports a pass, yet the shared rule names the grep: it is stale.
  const named = gate.evaluateProofDiscrimination(criteria, "base", () => EVEN, { classifyGreps: () => [{ proof: GREP }] });
  assert.deepEqual(named.stale.map((row) => row.proof), [GREP]);
  assert.equal(named.executed, 2);

  // Without the shared rule the verdict is check-proof's, as before.
  const legacy = gate.evaluateProofDiscrimination(criteria, "base", () => PARITY);
  assert.deepEqual(legacy.stale.map((row) => row.proof), [GREP, UNIT]);
});

test("W1-T15936 criterion 1: a grep the shared rule names still counts as discriminating when it matches more lines at head", () => {
  const grown: ProofResult = { status: 5, stdout: "hits: 3\nverdict: pass\nbase hits: 1\nbase: pass\n" };
  const result = gate.evaluateProofDiscrimination([{ proof: GREP }], "base", () => grown, { classifyGreps: () => [{ proof: GREP }] });
  assert.deepEqual(result.stale, []);
  assert.deepEqual(result.countDiscriminated.map((row) => row.proof), [GREP]);
});

test("W1-T15936 criterion 1: a shared rule that throws leaves the grep with check-proof's verdict and says so", () => {
  const result = gate.evaluateProofDiscrimination([{ proof: GREP }], "base", () => PARITY, {
    classifyGreps: () => {
      throw new Error("no temp dir");
    },
  });
  assert.deepEqual(result.stale.map((row) => row.proof), [GREP]);
  assert.match(String(result.sharedUnavailable), /no temp dir/);
});

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

test("W1-T15936 criterion 1: the real shared rule, over a real base and head, names a grep that also matches at the base", (t: TestContext) => {
  const repo = gitRepo({ scope: t, kind: "w1-t15936" });
  put(repo.dir, "src/old.ts", "const kept = 1; // marker-kept\n");
  put(repo.dir, "src/new.ts", "const other = 1;\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "base");
  const base = repo.git("rev-parse", "HEAD");
  put(repo.dir, 'src/new.ts', 'const markerAdded = "marker-added"; // marker-added\n');
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "head");

  const criteria: Criterion[] = [
    { claim: "kept", proof: "grep: marker-kept in src/old.ts" },
    { claim: "added", proof: "grep: marker-added in src/new.ts" },
  ];
  // Both pass in check-proof's fake exit; the shared rule alone tells them apart, by the real base blob.
  const result = gate.evaluateProofDiscrimination(criteria, base, () => EVEN, { classifyGreps: gate.sharedStaleGreps(repo.dir) });
  assert.deepEqual(result.stale.map((row) => row.proof), ["grep: marker-kept in src/old.ts"]);
});

test("W1-T15936 criterion 2: proof discrimination gate keeps credited and guard criteria out of discrimination", () => {
  const criteria: Criterion[] = [
    { claim: "credited", proof: "grep: credited-marker in src/a.ts", satisfied_by: "#100" },
    { claim: "guard", proof: "grep: guard-marker in src/a.ts", kind: "guard" },
    { claim: "live", proof: GREP },
  ];
  const asked: string[] = [];
  const result = gate.evaluateProofDiscrimination(criteria, "base", () => EVEN, {
    classifyGreps: (given) => {
      asked.push(...given.map((c) => c.proof ?? ""));
      // A rule that named every grep it was handed would still not reach the credited or guard criterion.
      return given.map((c) => ({ proof: c.proof ?? "" }));
    },
  });
  assert.deepEqual(asked, [GREP], "neither the credited nor the guard criterion reaches the shared rule");
  assert.equal(result.credited, 1);
  assert.equal(result.guarded, 1);
  assert.deepEqual(result.stale.map((row) => row.proof), [GREP]);
});

test("W1-T15936 criterion 3: proof discrimination gate keeps non-grep proofs on the reviewer execution path", () => {
  const ran: string[] = [];
  const asked: string[] = [];
  const result = gate.evaluateProofDiscrimination([{ proof: GREP }, { proof: UNIT }], "base", (proof) => {
    ran.push(proof);
    return PARITY;
  }, { classifyGreps: (given) => {
    asked.push(...given.map((c) => c.proof ?? ""));
    return [];
  } });
  assert.deepEqual(asked, [GREP], "the unit proof is never put to the shared grep rule");
  assert.ok(ran.includes(UNIT), "the unit proof is still run through check-proof");
  assert.deepEqual(result.stale.map((row) => row.proof), [UNIT], "and its exit 5 still makes it stale, whatever the shared rule says");
});
