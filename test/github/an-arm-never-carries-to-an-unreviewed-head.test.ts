/**
 * W1-T17999 — an auto-merge arm stands only over a reviewed head.
 *
 * OBSERVED 2026-12-22 on askthebot #172: the fleet armed 89bda9a at 21:09:04Z, merged main into the PR at 21:10:57Z with
 * the arm still on, and GitHub merged the refreshed head at 21:14:09Z, 20 s after its review failed. That repository did
 * not require remudero-review, so nothing but the arm stood between the new head and main.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ARM_NOT_WITHDRAWN, updateArmedBranch, withdrawUnreviewedArm, type UnreviewedArmWithdrawal } from "#src/lib/arm-auto-merge.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { fleetArmIsForAnotherHead } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { buildSweepEffects } from "#test/helpers/run-task-test.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const ARMED_HEAD = "89bda9a250601e56e9f10749d2209560d88ac3a8";
const NEW_HEAD = "e3bfe6bc7229c80d0f39d7e2220da20ecb57d9be";
const NOT_PROTECTED = Object.assign(new Error("gh: Branch not protected (HTTP 404)"), { stderr: "gh: Branch not protected (HTTP 404)" });
const rules = (...contexts: string[]) => JSON.stringify([{ type: "required_status_checks",
  parameters: { required_status_checks: contexts.map((context) => ({ context })) } }]);

/** A repository whose branch rules require exactly `contexts`, as askthebot's ruleset did. */
function branchRulesOf(contexts: string[]) {
  const reads: string[] = [];
  const disarmed: string[] = [];
  return { reads, disarmed,
    readText: async (args: string[]) => {
      reads.push(args.join(" "));
      if (args.join(" ").includes("/protection/")) throw NOT_PROTECTED;
      return rules(...contexts);
    },
    disarm: (prUrl: string) => { disarmed.push(prUrl); return "disarmed" as const; } };
}

test("W1-T17999: auto-merge is withdrawn only where GitHub does not itself wait for the review", async () => {
  const open = branchRulesOf(["ci", "eslint"]);
  assert.equal(await withdrawUnreviewedArm("https://github.com/acme/t17999-open/pull/1", open), "disarmed");
  assert.deepEqual(open.disarmed, ["https://github.com/acme/t17999-open/pull/1"]);

  const required = branchRulesOf(["ci", "remudero-review"]);
  assert.equal(await withdrawUnreviewedArm("https://github.com/acme/t17999-required/pull/1", required), "review-required");
  assert.deepEqual(required.disarmed, [], "GitHub holds this merge for the new head's verdict");
});

test("W1-T17999: an unreadable requirement withdraws, and only a positive read is remembered", async () => {
  const prUrl = "https://github.com/acme/t17999-reads/pull/1";
  const disarmed: string[] = [];
  const disarm = (url: string) => { disarmed.push(url); return "disarmed" as const; };
  assert.equal(await withdrawUnreviewedArm(prUrl, { disarm, readText: async () => { throw new Error("HTTP 502"); } }), "disarmed");
  let nowMs = 1_000_000;
  const clock = { now: () => nowMs } as never;
  const required = branchRulesOf(["remudero-review"]);
  assert.equal(await withdrawUnreviewedArm(prUrl, { ...required, clock }), "review-required");
  const spent = required.reads.length;
  assert.equal(await withdrawUnreviewedArm(prUrl, { ...required, clock }), "review-required");
  assert.equal(required.reads.length, spent, "a second refresh inside the window reads nothing");
  nowMs += 11 * 60_000;
  const dropped = branchRulesOf(["ci"]);
  assert.equal(await withdrawUnreviewedArm(prUrl, { ...dropped, clock }), "disarmed", "a dropped requirement is seen again");
});

async function refresh(t: TestContext, repo: string, routes: GhShimRoute[]) {
  const shim = ghShim([...routes, { when: "/protection/", stderr: "gh: Branch not protected (HTTP 404)", exit: 1 },
    { when: "/rules/branches/", stdout: rules("ci") }, { when: "update-branch", stdout: "{}" }], { kind: "t17999" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const priorPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${priorPath ?? ""}`;
  try {
    const result = await withLiveWritesAllowed(() => updateArmedBranch(`https://github.com/acme/${repo}/pull/172`));
    return { result, calls: shim.calls() };
  } finally {
    process.env.PATH = priorPath;
  }
}

test("W1-T17999: an armed pull request loses auto-merge before the fleet gives it a new head", async (t) => {
  const { result, calls } = await refresh(t, "t17999-refresh", []);
  assert.equal(result.ok, true);
  const withdrawn = calls.findIndex((call) => call.includes("--disable-auto"));
  assert.ok(withdrawn >= 0 && withdrawn < calls.findIndex((call) => call.includes("update-branch")), calls.join("\n"));
});

test("W1-T17999: a head is not refreshed while its auto-merge cannot be taken off", async (t) => {
  const { result, calls } = await refresh(t, "t17999-stuck", [{ when: "--disable-auto", stderr: "gh: HTTP 502", exit: 1 }]);
  assert.deepEqual(result, { ok: false, error: ARM_NOT_WITHDRAWN });
  assert.equal(calls.some((call) => call.includes("update-branch")), false);
  assert.equal((await updateArmedBranch("not a pull request")).ok, false);
});

const PR_URL = "https://github.com/craigoley/askthebot/pull/172";
const armRow = (over: Record<string, unknown> = {}) => ({ ts: "2026-12-22T21:09:05.230Z", run_id: "review-PR172", task_id: "ASKTHEBOT-T12",
  step: "automerge.armed", pr_number: 172, pr_url: PR_URL, head_sha: ARMED_HEAD, ...over });
const armedPr = (over: Partial<OpenPrView> = {}): OpenPrView => ({ prNumber: 172, prUrl: PR_URL, taskId: "ASKTHEBOT-T12", reviewState: "none",
  checksState: "pending", checksPendingSince: "2026-12-22T21:11:08.000Z", unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: "2026-12-22T21:10:57Z", headSha: NEW_HEAD, autoMergeArmed: true, ...over });

async function sweepOnce(t: TestContext, pr: OpenPrView, rows: Array<Record<string, unknown>>,
  withdraw: () => UnreviewedArmWithdrawal = () => "disarmed", over: Partial<SweepDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17999-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const withdrawn: string[] = [];
  const steps: Array<{ step: string; fields: Record<string, unknown> }> = [];
  await runSweep([pr], { arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath: join(root, "ledger.ndjson"),
    runId: "SWEEP-T17999", now: () => Date.parse("2026-12-22T21:11:20Z"), readLedger: () => rows,
    log: (step, fields) => { steps.push({ step, fields: fields ?? {} }); },
    withdrawUnreviewedAutoMerge: (seen) => { withdrawn.push(seen.headSha); return withdraw(); }, ...over });
  return { withdrawn, rows: steps.filter(({ step }) => step.startsWith("automerge.disarm")) };
}

test("W1-T17999: the sweep withdraws the fleet's own arm from a head no review passed", async (t) => {
  for (const reviewState of ["none", "pending", "failure"] as const) {
    const out = await sweepOnce(t, armedPr({ reviewState }), [armRow()]);
    assert.deepEqual(out.withdrawn, [NEW_HEAD], reviewState);
    assert.equal(out.rows[0]?.step, "automerge.disarmed", reviewState);
    assert.equal(out.rows[0]?.fields.head_sha, NEW_HEAD, reviewState);
  }
});

test("W1-T17999: a withdrawal that did not happen has its own row, and GitHub's own wait has none", async (t) => {
  const failed = await sweepOnce(t, armedPr(), [armRow()], () => "failed");
  assert.deepEqual(failed.rows.map(({ step, fields }) => [step, fields.outcome]), [["automerge.disarm_skipped", "failed"]]);
  const threw = await sweepOnce(t, armedPr(), [armRow()], () => { throw new Error("the rules read hung"); });
  assert.deepEqual(threw.rows.map(({ step }) => step), ["automerge.disarm_skipped"]);
  assert.match(String(threw.rows[0]?.fields.error), /the rules read hung/);
  const required = await sweepOnce(t, armedPr(), [armRow()], () => "review-required");
  assert.deepEqual(required.rows, []);
});

test("W1-T17999: a reviewed head, an arm at this head and an arm the fleet did not make all stand", async (t) => {
  const hold = { ts: "2026-12-22T21:10:00Z", run_id: "OPERATOR", step: "automerge.hold_engaged", by: "operator", reason: "hold", authority: "interactive-cli", pr_number: 172 };
  for (const [name, pr, rows, over] of [
    ["review passed this head", armedPr({ reviewState: "success" }), [armRow()], {}],
    ["armed at this head", armedPr(), [armRow(), armRow({ head_sha: NEW_HEAD })], {}],
    ["an operator's or Dependabot's arm", armedPr(), [], {}],
    ["another PR's arm", armedPr(), [armRow({ pr_url: PR_URL.replace("172", "171"), pr_number: 171 })], {}],
    ["not armed", armedPr({ autoMergeArmed: false }), [armRow()], {}],
    ["an operator hold owns its withdrawal", armedPr(), [armRow(), hold], {}],
    ["a dry run", armedPr(), [armRow()], { dryRun: true }],
  ] as const) {
    assert.deepEqual((await sweepOnce(t, pr, [...rows], undefined, over)).withdrawn, [], name);
  }
  assert.equal(fleetArmIsForAnotherHead(armedPr(), [armRow({ head_sha: undefined })]), false, "a row naming no head proves nothing");
});

test("W1-T17999: the daemon's own refresh and its armed-idle completion both ask for the withdrawal", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17999-wired-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let refreshAsks: unknown;
  let idleUpdate: unknown;
  const effects = buildSweepEffects({ owner: "acme", repo: "remudero", localRepoName: "not-remudero", config: { root } as never,
    ledgerPath: join(root, "ledger.ndjson"), runId: "t17999", plan: { tasks: [], byId: new Map() } as never, repoMode: "live", log: () => {},
    updateBranchImpl: async (_pr, _onFailure, withdrawArm) => { refreshAsks = withdrawArm; return "updated"; },
    armImpl: (_prUrl, _taskId, deps) => { idleUpdate = deps?.updateBranch; return "armed"; } });
  await effects.updateBranch!({ prNumber: 172, prUrl: PR_URL, headSha: ARMED_HEAD });
  assert.equal(typeof refreshAsks, "function");
  await effects.arm(armedPr({ reviewState: "success", checksState: "green" }), "armed-idle");
  assert.equal(idleUpdate, updateArmedBranch);
  assert.equal(typeof effects.withdrawUnreviewedAutoMerge, "function");
});
