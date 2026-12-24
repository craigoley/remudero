/**
 * W1-T18510: on 2026-12-22 and 23 the plan-PR preflight refused 33 approved drafts because a proof "passes at origin/main
 * too". In all 33 the draft had marked that proof `kind: guard`: it protects what is already true, so it must pass there.
 * The draft check and GitHub's gate leave such a proof out. The preflight now does too, and judges every other proof as before.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { planPrPreflight, planPrPreflightAsync, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SHARD = "plan/tasks.d/W1-T900-a-follow-up.yaml";
const NEW = "grep: the new line in src/a.ts";
const KEPT = "grep: the kept line in src/a.ts";
/** check-proof's exit for a proof that already passes at origin/main (CHECK_PROOF_STALE_EXIT). */
const STALE = 5;
const GREEN = { status: 0, output: "" };

interface Criterion { claim?: string; proof: string; kind?: string }
const record = (id: string, criteria: Criterion[]) => `- id: ${id}\n  title: "a follow-up"\n  status: queued\n  acceptance:\n${criteria.map((c) =>
  `    - claim: ${JSON.stringify(c.claim ?? "something holds")}\n${c.kind ? `      kind: ${c.kind}\n` : ""}      proof: ${JSON.stringify(c.proof)}\n`).join("")}`;

/** Both preflight forms over a branch that files `head`, where every proof in `stale` already passes at origin/main. */
async function preflight(t: TestContext, head: string, stale: string[], base?: string, body = ""): Promise<{ result: PlanPrPreflightResult; asked: string[] }[]> {
  const repo = gitRepo({ scope: t, kind: "marked-guard" });
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", path);
  };
  put("plan/tasks.yaml", "[]\n");
  if (base !== undefined) put(SHARD, base);
  repo.git("commit", "-qm", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(SHARD, head);
  repo.git("commit", "-qm", "file a task");
  const stateDir = ownedFixtureDir(t, "marked-guard-state").dir;
  const input = { cwd: repo.dir, title: "chore(plan): file W1-T900", body };
  const run = (asked: string[]) => (_cwd: string, proof: string) => { asked.push(proof); return stale.includes(proof) ? STALE : 0; };
  const sync: string[] = [], awaited: string[] = [];
  return [
    { result: planPrPreflight(input, { lintPlan: () => GREEN, taskIdExistence: () => GREEN, shardCensus: () => GREEN, checkProof: run(sync), destinationStateDir: () => stateDir }), asked: sync },
    { result: await planPrPreflightAsync(input, { lintPlan: async () => GREEN, taskIdExistence: async () => GREEN, shardCensus: async () => GREEN,
      checkProof: async (cwd: string, proof: string) => run(awaited)(cwd, proof), destinationStateDir: () => stateDir }), asked: awaited },
  ];
}
const refused = (result: PlanPrPreflightResult) => result.failures.filter((f) => f.check === "proof-discrimination").flatMap((f) => f.lines ?? [f.firstLine]);
const stale = (proof: string) => `shard proof ${JSON.stringify(proof)} passes at origin/main too`;

test("W1-T18510 criterion 1: a draft whose marked guard already passes on main is filed", async (t) => {
  for (const { result, asked } of await preflight(t, record("W1-T900", [{ proof: NEW }, { proof: KEPT, kind: "guard" }]), [KEPT])) {
    assert.deepEqual([result.ok, result.failures, result.unreadable], [true, [], []]);
    assert.deepEqual(asked, [NEW], "the proof of the change is still asked for");
  }
});

test("W1-T18510 criterion 2: only the explicit mark counts, never the wording", async (t) => {
  const worded: [string, Criterion][] = [
    ["an invariant claim", { claim: "invariant:kept — the line stays", proof: KEPT }],
    ["a claim that calls itself a guard", { claim: "guard: the line stays", proof: KEPT }],
    ["another kind", { proof: KEPT, kind: "regression" }],
    ["another spelling", { proof: KEPT, kind: "Guard" }],
  ];
  for (const [name, criterion] of worded) {
    for (const { result } of await preflight(t, record("W1-T900", [{ proof: NEW }, criterion]), [KEPT])) {
      assert.deepEqual([result.ok, refused(result)], [false, [stale(KEPT)]], name);
    }
  }
  // The same proof under a guard and under a plain criterion is still judged for the plain one.
  for (const { result } of await preflight(t, record("W1-T900", [{ proof: KEPT }, { proof: KEPT, kind: "guard" }]), [KEPT])) {
    assert.deepEqual(refused(result), [stale(KEPT)]);
  }
  // A guard in the pull request's own text names no record here, so it is judged as before.
  const body = `Acceptance:\n- the line stays | ${KEPT}\n  kind: guard\n`;
  for (const { asked } of await preflight(t, record("W1-T900", [{ proof: NEW }]), [], undefined, body)) assert.deepEqual(asked, [KEPT, NEW]);
});

test("W1-T18510 criterion 3: a draft made only of guards is still refused", async (t) => {
  const guards: Criterion[] = [{ proof: KEPT, kind: "guard" }, { proof: "grep: another in src/a.ts", kind: "guard" }];
  for (const { result } of await preflight(t, record("W1-T900", guards), guards.map((c) => c.proof))) {
    assert.deepEqual([result.ok, refused(result)], [false, guards.map((c) => stale(c.proof))]);
  }
  // Counted task by task: a neighbour's proof doesn't speak for a task that has none.
  for (const { result } of await preflight(t, record("W1-T900", [{ proof: NEW }]) + record("W1-T901", guards), guards.map((c) => c.proof))) {
    assert.deepEqual(refused(result), guards.map((c) => stale(c.proof)));
  }
});

test("W1-T18510 criterion 4: a proof already on main under either kind is not judged again", async (t) => {
  // Main holds the proof as a guard and the edit drops the mark, or the other way round: the proof isn't new in either case.
  for (const [before, after] of [["guard", undefined], [undefined, "guard"]]) {
    const at = (kind: string | undefined) => record("W1-T900", [{ proof: NEW }, { proof: KEPT, ...(kind ? { kind } : {}) }]);
    for (const { result, asked } of await preflight(t, at(after), [KEPT], at(before))) assert.deepEqual([result.ok, asked], [true, []]);
  }
});
