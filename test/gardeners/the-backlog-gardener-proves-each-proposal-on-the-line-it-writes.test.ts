// W1-T16786. The backlog gardener (W1-T4941) writes a band's priority line, or a retirement's status and retirement
// lines, beside a YAML comment marker, and its landing stated each acceptance proof as a grep on that marker. Review
// grades a grep proof whose every match is a comment executed_stale (W1-T11376), and the plan-PR preflight refused every
// such landing: "PR-body proof ... matches only comment lines". These suites drive production-shaped shards (abridged
// copies of queued shards on main) through the real plan inventory, the garden spec's apply and the real plan-PR
// preflight, and judge each stated proof the way the executor's grep and review's comment rule read it.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { applyBacklogActions, backlogGardenSpec, type BacklogAction, type BacklogEvidence } from "#src/lib/backlog-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import type { EscalateDeps } from "#src/lib/escalate.js";
import type { GardenerDeps, GardenLandOpts } from "#src/lib/gardener.js";
import { grepProofHolds } from "#src/lib/plan-gardener.js";
import { planPrPreflightAtCommit, type PlanPrPreflightChecks, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { PrOpenRefusedError, recordRefusedPrOpen } from "#src/lib/pr-open.js";
import { commentOnlyGrepProofRefusal, parseAcceptanceBlock } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-12T18:01:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();

/** W1-T13178 as main files it (prose abridged): queued, files, acceptance, an inline comment, no priority. */
const BAND_ID = "W1-T13178";
const BAND_REL = `plan/tasks.d/${BAND_ID}-the-beat-tells-a-clean-stop-from-a-spent-restart-budget.yaml`;
const BAND = `- id: ${BAND_ID}
  title: "The beat tells a clean stop from a spent restart budget: one inspect also returns the running flag and the exit code, a container that exited 0 reads operator_stopped, and the subject names a spent budget"
  repo: remudero
  type: implement
  verify: auto
  principles:
    tdd: strict
  risk: high # it changes the one inspect the restart verdict is parsed from; a parse that loses a token must not turn an exhausted container into a healthy reading
  band_meaning: span
  origin: "operator-session#workflow-held-tasks-2026-11-16"
  plan_refs:
    - W1-T2874
    - W1-T3411
  files:
    - scripts/fleet-heartbeat.sh
    - test/fleet-heartbeat.test.ts
    - test/a-restart-budget-that-runs-out-says-so.test.ts
  status: queued
  attempts: 0
  acceptance:
    - claim: "invariant:a-clean-stop-is-never-a-crash — a clean exited container is reported as operator_stopped and does not become a crash or exhausted-retry finding"
      proof: "grep: W1-T13178 criterion 1 in test/fleet-heartbeat.test.ts"
    - claim: "one docker inspect supplies state, running flag, exit code, restart count, maximum and policy without a second runtime call or container exec"
      proof: "grep: W1-T13178 criterion 3 in test/fleet-heartbeat.test.ts"
  rationale: |
    This carries the beat half of W1-T2874 ("a fresh heartbeat greenlights an exhausted dead daemon") that is still missing on main.
    The inspect reads no exit code and no running flag, so a container that exited 0 at its cap reads \`STOPPED_RETRY_EXHAUSTED\`;
    \`git grep -n -e 'operator_stopped' -e 'container_state'\` finds no line in scripts/fleet-heartbeat.sh.
    NO PRIORITY IS SET. W1-T2874 had none, and its evidence is one outage on 2026-09-05.
  design: |
    1. Extend the heartbeat's existing single \`docker inspect\` format to return container state, running flag, exit code,
       restart count, retry maximum and policy together.
    INVARIANT a-clean-stop-is-never-a-crash: a container that exited with code 0 reads \`operator_stopped\`.
  falsifier: |
    Read the exit code and still call a 0 exit at the cap \`STOPPED_RETRY_EXHAUSTED\` and criterion 1 must fail.
  note: |
    Id reserved for the filing branch by the operator session. It names no workflow path, so the fleet can dispatch it.
`;

/** W1-T3104 as main files it (prose abridged): flow-style files, a test-only build of it would find nothing to change. */
const RETIRE_ID = "W1-T3104";
const RETIRE_REL = `plan/tasks.d/${RETIRE_ID}-retro-trigger-requeries-github-before-detached-retro.yaml`;
const RETIRE = `- id: ${RETIRE_ID}
  title: "THE RETRO'S ELIGIBILITY CHECK RE-QUERIES GITHUB ACROSS HISTORICAL RUNS BEFORE IT MAY START AN ALREADY-DETACHED RETRO — MEASURED 2026-09-08: 101.5 SECONDS ON THE BUILD-ADMISSION PATH WITH 151 RUNS SINCE THE MARKER"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  principles: {tdd: strict}
  risk: high
  band_meaning: span
  budget_usd: 18.00
  files: [src/run-task.ts, test/retro-trigger-ledger-credit-fast-path.test.ts]
  origin: "operator-session#boot-maintenance-critical-path-2026-09-08"
  plan_refs: ["W1-T150", "W1-T160", "W1-T2288"]
  status: queued
  attempts: 0
  rationale: |
    OBSERVED ON THE LIVE AZURE FLEET, READ-ONLY, OVER THE THREE-FORM LEDGER UNION. Its main-thread headroom row completed at
    01:23:32.775Z; \`retro_triggered\` did not appear until 01:25:14.312Z.
    THE SOURCE EXPLAINS THE MEASUREMENT. \`retroTriggerCheck\` parses the run corpus, calls \`shippedSince\`, then calls
    \`runlessMergesSince\`. W1-T3088 taught \`gatherRuns\` to consume verdict.merged.
  acceptance:
    - claim: "retro eligibility over 151 historical runs performs zero \`findMergedByTrailer\`, \`headRefName\`, and \`mergedCommits\` calls while retaining the single availability check"
      proof: "unit test: test/retro-trigger-ledger-credit-fast-path.test.ts"
    - claim: "a repeated credit row or native verdict for the same PR cannot inflate the merge threshold"
      proof: "unit test: test/retro-trigger-ledger-credit-fast-path.test.ts"
`;

/** W1-T5161 as main carried it on 2026-10-10: a machine record judged \`proceed\` and banded 4 by this gardener. */
const JUDGED_ID = "W1-T5161";
const JUDGED_REL = "plan/tasks.d/w1-t5161-selector-shadow-miss.yaml";
const JUDGED = String.raw`
- id: W1-T5161
  title: "REPAIR THE SELECTOR EDGE INTO test/preflight-progress-streaming.test.ts — a coverage shard failure its retry did not recover was missed"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: low
  priority: 4
  status: queued
  # backlog gardener: band=4 evidence=0140d95b35f086e4
  attempts: 0
  author_class: machine
  origin: "selector-shadow-miss:test/preflight-progress-streaming.test.ts"
  files: [src/lib/affected-suites.ts, test/the-affected-suite-selector-runs-in-shadow.test.ts]
  acceptance:
    - claim: "the narrow selector includes test/preflight-progress-streaming.test.ts when this edge is exercised"
      proof: "grep: test/preflight-progress-streaming\\.test\\.ts in src/lib/affected-suites.ts"
  risk_ruling:
    verdict: "low"
    action: proceed
    confidence: 0.92
    reasons:
      - "The filed plan scopes a selector-edge repair and regression coverage to two matching implementation/test files."
    judged_at: "2026-10-09T23:04:13.055Z"
    pin: "a881634b1191b820b1b5676cb1b5407f619173e6d4e23374e9299a685640f521"
`.trimStart();

/** A checkout holding each shard, committed and recorded as origin/main, as a garden workspace is cut. */
function world(t: TestContext, shards: Record<string, string>) {
  const checkout = gitRepo({ scope: t, kind: "w1-t16786" });
  mkdirSync(join(checkout.dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(checkout.dir, "state"));
  writeFileSync(join(checkout.dir, "plan", "tasks.yaml"), "[]\n");
  for (const [rel, text] of Object.entries(shards)) writeFileSync(join(checkout.dir, rel), text);
  checkout.git("add", "-A");
  checkout.git("commit", "-q", "-m", "file the tasks");
  checkout.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { root: checkout.dir, git: checkout.git, read: (rel: string) => readFileSync(join(checkout.dir, rel), "utf8") };
}

/** The `pr.open_satisfied_by_main` row the PR opener writes for a test-only build whose filed proof passed at its base. */
function satisfiedRow(taskId: string, declaredFiles: string[], changedFiles: string[]): Record<string, unknown> {
  const rows: Record<string, unknown>[] = [];
  const at = { taskId, branch: `run-${taskId}-1797105880373`, headSha: "e".repeat(40), declaredFiles, changedFiles };
  const err = new PrOpenRefusedError("stale-proof", `a filed proof of ${taskId} already passes at the merge base`);
  assert.equal(recordRefusedPrOpen(err, at, (step, extra) => void rows.push({ ts: NOW_ISO, step, ...extra }), {} as EscalateDeps), null);
  assert.deepEqual(rows.map((r) => r.step), ["pr.open_refused", "pr.open_satisfied_by_main"]);
  return rows[1]!;
}

/** The backlog garden spec over the checkout, on the real plan inventory; only the host-wide reads are given. */
function spec(root: string, rows: readonly Record<string, unknown>[]) {
  const deps = { stateDir: join(root, "state"), repoRoot: root, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("no workspace"); } } as unknown as GardenerDeps;
  return backlogGardenSpec(deps, {
    ledger: (steps) => rows.filter((r) => steps.includes(String(r.step))),
    history: () => [],
    mergedLastDay: () => 2,
    proofsHolding: () => new Set(),
  });
}

/** The landing the garden spec's apply drafts for `actions` in `root`. */
function land(root: string, s: ReturnType<typeof spec>, actions: BacklogAction[]): GardenLandOpts | undefined {
  return s.apply({ root, land: () => undefined, dispose: () => {} } as never, { actions, acting: [actions[0]!.class] } as never, {});
}

/** A directory holding `text` at `path`, so a proof is read the way the executor reads it. */
function treeWith(t: TestContext, kind: string, path: string, text: string): string {
  const { dir } = ownedFixtureDir(t, kind);
  mkdirSync(join(dir, dirname(path)), { recursive: true });
  writeFileSync(join(dir, path), text);
  return dir;
}

/** Whether a proof holds on the edited shard and on the shard as read, and whether review calls it comment-only. */
function judge(t: TestContext, proof: string, path: string, edited: string, asRead: string) {
  return {
    holdsEdited: grepProofHolds(treeWith(t, "w1-t16786-edited", path, edited), proof),
    holdsAsRead: grepProofHolds(treeWith(t, "w1-t16786-read", path, asRead), proof),
    commentOnly: commentOnlyGrepProofRefusal(proof, (p) => p === path ? edited : undefined) !== undefined,
  };
}

/** The proof main's landing stated: a grep on the comment marker, as the 2026-12-12T18:01Z refusal quotes it. */
const markerProof = (a: BacklogAction, rel: string) =>
  `grep: # backlog gardener: ${a.disposition.kind === "band" ? `band=${a.disposition.band}` : "retirement"} evidence=${a.evidence.signature} in ${rel}`;

const pathOf = (proof: string) => /^grep: .+ in (\S+)$/.exec(proof)![1]!;

/** The band and the retirement main's inventory proposes for the two production-shaped shards. */
function bandAndRetirement(t: TestContext) {
  const w = world(t, { [BAND_REL]: BAND, [RETIRE_REL]: RETIRE });
  const rows = [satisfiedRow(RETIRE_ID, ["src/run-task.ts", "test/retro-trigger-ledger-credit-fast-path.test.ts"], ["test/retro-trigger-ledger-credit-fast-path.test.ts"])];
  const s = spec(w.root, rows);
  const actions = s.candidates(s.inventory(), () => 0);
  assert.deepEqual(actions.map((a) => [a.class, a.target, a.disposition]), [
    ["retire", RETIRE_ID, { kind: "retire", retirement: "closed" }],
    ["place", BAND_ID, { kind: "band", band: 4 }],
  ], "positive control: one real band and one real retirement are proposed");
  const landing = land(w.root, s, actions);
  assert.ok(landing, "the landing is drafted");
  return { w, s, actions, landing };
}

test("W1-T16786 criterion 1: every proof the landing states greps the priority or retirement line its edit writes, holds on the edited shard, misses the shard as read and is never comment-only", (t) => {
  const { w, actions, landing } = bandAndRetirement(t);
  assert.deepEqual(landing.paths, [BAND_REL, RETIRE_REL]);
  const asRead: Record<string, string> = { [BAND_REL]: BAND, [RETIRE_REL]: RETIRE };
  const criteria = parseAcceptanceBlock(landing.body);
  assert.deepEqual(criteria.map((c) => c.proof), [
    `grep: ^  retirement: closed$ in ${RETIRE_REL}`,
    `grep: ^  priority: 4$ in ${BAND_REL}`,
  ]);
  for (const { proof } of criteria) {
    const path = pathOf(proof);
    assert.deepEqual(judge(t, proof, path, w.read(path), asRead[path]!), { holdsEdited: true, holdsAsRead: false, commentOnly: false }, proof);
    assert.doesNotMatch(proof, /backlog gardener/, "no proof greps the comment marker");
  }
  // The marker proof it replaces held only on a comment: the reason every backlog landing was refused.
  for (const a of actions) {
    const path = a.target === BAND_ID ? BAND_REL : RETIRE_REL;
    assert.equal(judge(t, markerProof(a, path), path, w.read(path), asRead[path]!).commentOnly, true, `${a.target}'s marker proof is comment-only`);
  }
});

const GREEN = () => ({ status: 0, output: "fixture check passed" });
const OTHER_CHECKS: PlanPrPreflightChecks = { lintPlan: GREEN, taskIdExistence: GREEN, shardCensus: GREEN };
const discrimination = (result: PlanPrPreflightResult): string[] =>
  [...new Set([...result.failures, ...result.unreadable].filter((f) => f.check === "proof-discrimination").flatMap((f) => [f.firstLine, ...(f.lines ?? [])]))];

test("W1-T16786 criterion 1: the real plan-PR preflight's proof discrimination, running check-proof against origin/main, passes the landing's proofs and refuses the marker proofs as comment-only", (t) => {
  const { w, actions, landing } = bandAndRetirement(t);
  w.git("add", "-A");
  w.git("commit", "-q", "-m", landing.title);
  const head = w.git("rev-parse", "HEAD");
  const result = planPrPreflightAtCommit(w.root, head, { title: landing.title, body: landing.body, codeRoot: REPO_ROOT, bodyProofRoot: "plan" }, OTHER_CHECKS);
  assert.deepEqual(discrimination(result), [], "the landing's proofs discriminate");
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  // Positive control: the same preflight over the same commit refuses main's marker proofs with the measured refusal.
  const markers = actions.map((a) => markerProof(a, a.target === BAND_ID ? BAND_REL : RETIRE_REL));
  const markerBody = ["## Acceptance", ...markers.map((p, n) => `- claim: ${actions[n]!.target} carries the proposed backlog decision\n  proof: ${p}`)].join("\n");
  const refused = planPrPreflightAtCommit(w.root, head, { title: landing.title, body: markerBody, codeRoot: REPO_ROOT, bodyProofRoot: "plan" }, OTHER_CHECKS);
  assert.deepEqual(discrimination(refused).sort(), markers.map((p) => `PR-body proof ${JSON.stringify(p)} matches only comment lines`).sort());
});

/** W1-T13178 with a declared priority of 3 and no marker: an operator's or the judge's, not this gardener's. */
const DECLARED = BAND.replace("  status: queued\n", "  priority: 3\n  status: queued\n");

test("W1-T16786 criterion 2: a band equal to the declared priority of a task main satisfies edits only comment lines, so it is not proposed and its shard is untouched", (t) => {
  const w = world(t, { [BAND_REL]: DECLARED, [RETIRE_REL]: RETIRE });
  const rows = [satisfiedRow(BAND_ID, ["scripts/fleet-heartbeat.sh", "test/fleet-heartbeat.test.ts", "test/a-restart-budget-that-runs-out-says-so.test.ts"], ["test/fleet-heartbeat.test.ts"])];
  const s = spec(w.root, rows);
  const real = s.candidates(s.inventory(), () => 0);
  assert.deepEqual(real.map((a) => [a.target, a.disposition]), [
    [RETIRE_ID, { kind: "band", band: 4 }],
    [BAND_ID, { kind: "retire", retirement: "closed" }],
  ], "positive control: the declared priority is held back only because main satisfies the task");
  assert.equal(real[1]!.evidence.satisfiedByMain?.branch, `run-${BAND_ID}-1797105880373`);
  // The action the write guard admits on that evidence: a band, at the declared priority.
  const markerOnly: BacklogAction = { ...real[1]!, class: "place", disposition: { kind: "band", band: 3 } };
  const proofAtBase = `grep: ^  priority: 3$ in ${BAND_REL}`;
  assert.equal(grepProofHolds(treeWith(t, "w1-t16786-base", BAND_REL, DECLARED), proofAtBase), true, "its priority proof would already pass at the base");

  const landing = land(w.root, s, [real[0]!, markerOnly]);
  assert.ok(landing);
  assert.deepEqual(landing.paths, [RETIRE_REL], "only the edit that changes a non-comment line lands");
  assert.deepEqual(parseAcceptanceBlock(landing.body).map((c) => c.proof), [`grep: ^  priority: 4$ in ${RETIRE_REL}`]);
  assert.doesNotMatch(landing.body, new RegExp(BAND_ID), "the marker-only action is not proposed");
  assert.equal(w.read(BAND_REL), DECLARED, "its shard is byte-identical");
  assert.equal(land(w.root, s, [markerOnly]), undefined, "alone, it drafts no landing");
  assert.deepEqual(applyBacklogActions(w.root, new Map([[BAND_ID, BAND_REL]]), [markerOnly], new Date(NOW)), []);
  assert.equal(w.read(BAND_REL), DECLARED);

  // Positive control: the write guard does admit a band on that evidence, so the skip is what holds the equal one back.
  const moved: BacklogAction = { ...markerOnly, disposition: { kind: "band", band: 2 } };
  assert.deepEqual(applyBacklogActions(w.root, new Map([[BAND_ID, BAND_REL]]), [moved], new Date(NOW)), [BAND_REL]);
  assert.match(w.read(BAND_REL), /^ {2}priority: 2\n {2}status: queued\n {2}# backlog gardener: band=2 /m);
});

const evidence = (signature: string) => ({ fanout: 0, symptoms: [], missingFiles: [], presentFiles: [], missingSymbols: [], presentSymbols: [], proofsHold: false, signature }) as BacklogEvidence;
const action = (target: string, disposition: BacklogAction["disposition"], signature = "0123456789abcdef"): BacklogAction =>
  ({ class: disposition.kind === "retire" ? "retire" : "place", target, reason: "fixture", disposition, evidence: evidence(signature) });

test("W1-T16786 criterion 3: a real band and a real retirement write exactly the bytes main writes", (t) => {
  const { w, actions } = bandAndRetirement(t);
  const sig = (id: string) => actions.find((a) => a.target === id)!.evidence.signature;
  assert.equal(w.read(BAND_REL), BAND.replace("  status: queued\n",
    `  priority: 4\n  status: queued\n  # backlog gardener: band=4 evidence=${sig(BAND_ID)}\n  # backlog gardener: placed=${NOW_ISO}\n`));
  assert.equal(w.read(RETIRE_REL), RETIRE.replace("  status: queued\n",
    `  status: blocked\n  retirement: closed\n  # backlog gardener: retirement evidence=${sig(RETIRE_ID)}\n`));
});

test("W1-T16786 criterion 3: a re-band and a retirement of an owned band, and the stale-ruling repark, write exactly the bytes main writes", (t) => {
  const OWNED = BAND.replace("  status: queued\n",
    "  priority: 4\n  status: queued\n  # backlog gardener: band=4 evidence=fedcba9876543210\n  # backlog gardener: placed=2026-12-01T00:00:00.000Z\n");
  for (const [name, text, act, expected] of [
    ["owned re-band", OWNED, action(BAND_ID, { kind: "band", band: 2 }),
      BAND.replace("  status: queued\n", `  priority: 2\n  status: queued\n  # backlog gardener: band=2 evidence=0123456789abcdef\n  # backlog gardener: placed=${NOW_ISO}\n`)],
    ["owned retirement", OWNED, action(BAND_ID, { kind: "retire", retirement: "withdrawn" }),
      BAND.replace("  status: queued\n", "  status: blocked\n  retirement: withdrawn\n  # backlog gardener: retirement evidence=0123456789abcdef\n")],
    ["judged re-band", JUDGED, action(JUDGED_ID, { kind: "band", band: 2 }), [
      "- id: W1-T5161",
      '  title: "REPAIR THE SELECTOR EDGE INTO test/preflight-progress-streaming.test.ts — a coverage shard failure its retry did not recover was missed"',
      "  repo: remudero",
      "  depends_on: []",
      "  type: implement",
      "  verify: human",
      "  risk: low",
      "  priority: 2",
      "  status: queued",
      "  # backlog gardener: band=2 evidence=0123456789abcdef",
      `  # backlog gardener: placed=${NOW_ISO}`,
      "  attempts: 0",
      "  author_class: machine",
      '  origin: "selector-shadow-miss:test/preflight-progress-streaming.test.ts"',
      "  files: [src/lib/affected-suites.ts, test/the-affected-suite-selector-runs-in-shadow.test.ts]",
      "  acceptance:",
      '    - claim: "the narrow selector includes test/preflight-progress-streaming.test.ts when this edge is exercised"',
      '      proof: "grep: test/preflight-progress-streaming\\\\.test\\\\.ts in src/lib/affected-suites.ts"',
      "",
    ].join("\n")],
    ["judged retirement", JUDGED, action(JUDGED_ID, { kind: "retire", retirement: "closed" }), [
      "- id: W1-T5161",
      '  title: "REPAIR THE SELECTOR EDGE INTO test/preflight-progress-streaming.test.ts — a coverage shard failure its retry did not recover was missed"',
      "  repo: remudero",
      "  depends_on: []",
      "  type: implement",
      "  verify: human",
      "  risk: low",
      "  status: blocked",
      "  retirement: closed",
      "  # backlog gardener: retirement evidence=0123456789abcdef",
      "  attempts: 0",
      "  author_class: machine",
      '  origin: "selector-shadow-miss:test/preflight-progress-streaming.test.ts"',
      "  files: [src/lib/affected-suites.ts, test/the-affected-suite-selector-runs-in-shadow.test.ts]",
      "  acceptance:",
      '    - claim: "the narrow selector includes test/preflight-progress-streaming.test.ts when this edge is exercised"',
      '      proof: "grep: test/preflight-progress-streaming\\\\.test\\\\.ts in src/lib/affected-suites.ts"',
      "",
    ].join("\n")],
  ] as const) {
    const rel = act.target === BAND_ID ? BAND_REL : JUDGED_REL;
    const w = world(t, { [rel]: text });
    assert.deepEqual(applyBacklogActions(w.root, new Map([[act.target, rel]]), [act], new Date(NOW)), [rel], `${name}: the shard is edited`);
    assert.equal(w.read(rel), expected, `${name}: the edited bytes`);
  }
});
