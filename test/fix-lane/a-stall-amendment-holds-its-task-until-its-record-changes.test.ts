import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { terminalPreDispatchRefusalRevisions, preDispatchContractRevision } from "#src/lib/dispatch-repair.js";
import { nextRunnable } from "#src/lib/drain.js";
import { taskContractRevision } from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { mergePlanBlobs, type Plan } from "#src/lib/plan.js";
import { activeCategorizedRefusal, noPrVerdictRowsFromLedger, type NoPrVerdictRow } from "#src/lib/refusal-amendment.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildFixturePlanPrBody } from "#test/helpers/plan-pr-body-fixture.js";

const ID = "W1-T918626", SHARD = `plan/tasks.d/${ID}-fixture.yaml`, PR = 18626, PR_URL = `https://github.com/fixture/remudero/pull/${PR}`;
const CLAIM = "the next fix round is offered the preserved patch", NOW = Date.now(), HEAD = "head-4";

const yaml = (claim: string, extra = "") =>
  `- id: ${ID}\n  title: fixture\n  repo: remudero\n  depends_on: []\n  type: implement\n  risk: high\n  verify: auto\n` +
  `  status: queued\n  attempts: 0\n  files:\n    - src/x.ts\n  design: first wording\n  acceptance:\n    - claim: ${claim}\n` +
  `      proof: "unit test: patch"\n${extra}`;
const planOf = (text: string): Plan => mergePlanBlobs([{ label: SHARD, text }]);

/** Four rounds on one criterion that left it unmet, after the stronger worker was tried: the next remedy is the amendment. */
const stalled = (): Record<string, unknown>[] => [
  ...[0, 1, 2, 3].flatMap(i => [
    { task_id: ID, pr_number: PR, step: "fix.dispatch", round_id: `r${i}`, head_sha: `head-${i}`, unmet_claims: [CLAIM],
      diff_stat: { files: 1, insertions: i + 1, deletions: 0 } },
    { task_id: ID, pr_number: PR, step: "fix.done", round_id: `r${i}`, head_sha: `head-${i}`, pushed_head_sha: `head-${i + 1}`,
      subtype: "success", fix_outcome: "FIXED" },
  ]),
  { task_id: ID, step: "fix.stall_remedy", pr_number: PR, criterion: `review:${CLAIM}`, remedy: "stronger-worker", outcome: "taken", rounds: 3,
    mount: "step_up" },
  { task_id: ID, step: "review.posted", pr_url: PR_URL, pr_number: PR, head_sha: HEAD, decision_verdict: { criteria: [{ claim: CLAIM }] } },
];
const pr = { prNumber: PR, prUrl: PR_URL, taskId: ID, headSha: HEAD, autoMergeArmed: false, priorStrikes: 1, checksState: "green",
  reviewState: "failure", lastActivityAt: new Date(NOW).toISOString(), body: `Remudero-Task: ${ID}`,
  unmetCriteria: [{ claim: CLAIM, proof: "unit test: patch", met: false, reason: "not offered", proof_exec: "executed_fail" }] } as OpenPrView;

/** The real sweep pass and amendment writer over real git; only GitHub is faked. */
async function stallPass(t: TestContext) {
  const root = ownedFixtureDir(t, "stall-hold").dir, state = join(root, "state"), dir = join(root, "remudero"), live = yaml(CLAIM);
  const { clone } = originWithClone(dir, { scope: t });
  mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(dir, SHARD), live);
  clone.git("add", "-A"); clone.git("commit", "--quiet", "-m", "seed the plan"); clone.git("push", "--quiet", "origin", "main");
  const ledgerPath = join(state, "ledger.ndjson"), dispatched: number[] = [];
  writeFileSync(ledgerPath, stalled().map(row => `${JSON.stringify({ ts: new Date(NOW).toISOString(), ...row })}\n`).join(""));
  const effects = buildSweepEffects({
    owner: "fixture", repo: "remudero", repoRoot: dir, config: { root, claudeBin: "/bin/true" } as Config, ledgerPath,
    runId: "stall-sweep", plan: planOf(live), reloadPlanForFixImpl: () => planOf(live), nowMsImpl: () => NOW, log: () => {},
    ghJsonImpl: args => args[1] === "create" ? "https://github.com/fixture/remudero/pull/1" : [],
    buildPlanPrBodyImpl: buildFixturePlanPrBody, planPrPreflightImpl: () => ({ ok: true, failures: [], unreadable: [] }),
  });
  const deps: SweepDeps = { ledgerPath, runId: "stall-sweep", now: () => NOW, arm: () => {}, close: () => {}, escalate: () => {},
    fixProgressJudge: async () => ({ verdict: "continue", reason: "the judge permits another round" }),
    dispatchFix: view => { dispatched.push(view.prNumber); }, log: () => {},
    draftRefusalAmendments: effects.draftRefusalAmendments, readTaskContractRevision: effects.readTaskContractRevision };
  await withLiveWritesAllowed(() => runSweep([pr], deps, DEFAULT_SWEEP_POLICY));
  const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  const remedy = rows.findLast(row => row.step === "fix.stall_remedy");
  assert.deepEqual([remedy?.remedy, remedy?.outcome, dispatched], ["amend-criterion", "taken", []], JSON.stringify(remedy));
  const staged = join(state, "task-files-landing-pending", SHARD);
  assert.ok(existsSync(staged), "the amendment proposal waits to land");
  /** The daemon's own selection, given the hold files this pass wrote and the plan main has by then. */
  const offered = (text: string): string | undefined => {
    const held = terminalPreDispatchRefusalRevisions(state);
    return nextRunnable(planOf(text), () => false, { isTerminalPreDispatchRefusalHeld: task => held.get(task.id) === preDispatchContractRevision(task) })?.id;
  };
  return { state, live, offered, amended: readFileSync(staged, "utf8"), held: () => terminalPreDispatchRefusalRevisions(state).get(ID) };
}

test("a stall amendment holds its task from dispatch until its record changes", async t => {
  const w = await stallPass(t), task = planOf(w.live).byId.get(ID)!;
  assert.equal(w.held(), preDispatchContractRevision(task), "the hold carries the revision the daemon compares");
  assert.equal(w.offered(w.live), undefined, "the same record is not built again");
  assert.match(w.amended, /this task is held from dispatch until its record changes/);
  assert.equal(w.offered(w.amended), undefined, "the proposal is a comment, so landing it releases nothing");
  assert.equal(w.offered(yaml("the next fix round names the preserved patch")), ID, "a changed criterion is offered at once");
});

test("only a dispatch revision reaches a hold, whatever the caller or the ledger row recorded", () => {
  const task = planOf(yaml(CLAIM)).byId.get(ID)!, bare = taskContractRevision(task), dispatch = preDispatchContractRevision(task);
  // @ts-expect-error A fix round's bare hash in the build's field would write a hold that nothing matches.
  const misnamed: NoPrVerdictRow = { taskId: ID, runId: "stall-1", reportExcerpt: "", contractRevision: bare };
  const read = (recorded: unknown) => {
    const row = { ts: new Date(NOW).toISOString(), run_id: "BUILD-1", task_id: ID };
    const rows = [{ ...row, step: "run.start" }, { ...row, step: "verdict", verdict: "no_pr", pre_dispatch_contract_revision: recorded,
      report_excerpt: "REFUSED:\n1. [needs-operator-input] the criterion and its test ask for opposite things" }];
    return [noPrVerdictRowsFromLedger(rows, NOW)[0]!, activeCategorizedRefusal(ID, rows)!].map(source => source.contractRevision);
  };
  assert.deepEqual(read(dispatch), [dispatch, dispatch]);
  for (const other of [misnamed.contractRevision, `pre-dispatch-v1:${bare.slice(1)}`, "", 7, null]) assert.deepEqual(read(other), [undefined, undefined], String(other));
});
