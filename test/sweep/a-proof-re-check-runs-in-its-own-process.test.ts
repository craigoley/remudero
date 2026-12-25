/**
 * W1-T18279: a discriminate-only review ran inside the daemon, so a due restart waited for it: 8.8 minutes at the median, 62.6 at
 * most. It now starts as a run child where the host places reviews, and the child calls the sweep's own re-check runner.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildSweepEffects, runDetachedProofRecheck, type SweepCommandHost } from "#src/cli/commands/sweep.js";
import type { Config } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview, priorPostedReviewRow, reviewInputDigest, reviewLedgerLegibilityFields, type ReviewVerdict } from "#src/lib/review.js";
import { childIdentity, readStatus, RUN_CHILD_SCHEMA, writeSpec, writeStatus } from "#src/lib/run-child-contract.js";
import { adoptRunChildren, createDetachedWorkHost, spawnRunChild,
  type DetachedWorkHostInput, type DetachedWorkSpec, type SpawnRunChildInput } from "#src/lib/run-child.js";
import type { RunResult } from "#src/lib/run-result.js";
import { readLedgerLines } from "#src/lib/status.js";
import { adoptChildWork, childWorkCount, createPriorReviewArchiveReader, DEFAULT_SWEEP_POLICY, FULL_REVIEW_FALLBACK_PHASE, inFlightFullReviewCount, inFlightReviewCount,
  installDetachedWorkHost, resetChildWork, restartDrainInventory, runSweep, withFullSweepRepairAdmission,
  type OpenPrView, type ReviewDispatchMode, type SweepDeps } from "#src/lib/sweep.js";
import { runChildMain } from "#src/run-child-main.js";
import { withGhShim, type GhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PR = "https://github.com/acme/scratch/pull/42";
const TASK_ID = "W1-T42";
const JUDGED = "a".repeat(40);
const HEAD = "b".repeat(40);
const CODE = "c".repeat(40);
const OLD_BASE = "d".repeat(40);
const NEW_BASE = "e".repeat(40);
const OWN_DIFF = `sha256:${"1".repeat(64)}`;
const CONTRACT = `sha256:${"2".repeat(64)}`;
const DIFF = "diff --git a/src/change.ts b/src/change.ts\n+the change works\n";
const BODY = "The change works";
const WAITED = [{ step: "daemon.freshness_drain.completed", duration_ms: 1_000,
  waited_on: [{ what: "review", kind: "review", settled_after_ms: 1_000 }] }];

/** The view the sweep holds of a pull request whose reviewed head only main's movement replaced. */
function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 42, prUrl: PR, taskId: TASK_ID, headSha: HEAD, headRefName: `run-${TASK_ID}-1`, reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, isPlanFiling: false, body: BODY, reviewInputDigest: reviewInputDigest(HEAD, BODY),
    lastActivityAt: new Date(Date.now() - 60_000).toISOString(), createdAt: new Date(Date.now() - 600_000).toISOString(),
    reviewOrphanedByPush: true, reviewedHeadSha: JUDGED, reviewedOwnDiffDigest: OWN_DIFF, currentOwnDiffDigest: OWN_DIFF,
    reviewedContractDigest: CONTRACT, currentContractDigest: CONTRACT, reviewedMergeBaseSha: OLD_BASE, currentMergeBaseSha: NEW_BASE,
    ...over,
  };
}

function fixture(t: TestContext) {
  resetChildWork();
  const root = ownedFixtureDir(t, "t18279").dir;
  const stateRoot = join(root, "state");
  mkdirSync(stateRoot, { recursive: true });
  const config = { root } as Config;
  const ledgerPath = ledgerPathFor(config);
  const judged = judgeReview([{ claim: BODY, proof: "grep: the change works in src/change.ts" }],
    { diff: DIFF, report: BODY, headCheckoutDir: "/head", execProof: () => "pass" });
  const verdict: ReviewVerdict = { ...judged, ownDiffDigest: OWN_DIFF, mergeBaseSha: OLD_BASE, reviewContractDigest: CONTRACT };
  const deliver = (headSha: string, extra: Record<string, unknown> = {}) => appendLedger(ledgerPath, { run_id: "earlier", task_id: TASK_ID,
    step: "review.posted", pr_url: PR, head_sha: headSha, state: "success", context: "remudero-review", reviewer_code_sha: CODE,
    reviewer_outcome: "success", decision_verdict: verdict, ...reviewLedgerLegibilityFields(verdict), ...extra });
  deliver(JUDGED);
  const log = (step: string, extra: Record<string, unknown> = {}) => appendLedger(ledgerPath, { run_id: "sweep", task_id: "SWEEP", step, ...extra });
  const seen = { armed: 0, fullReviews: 0, baseUnavailable: false };
  const unexpected = (): never => assert.fail("an unexpected host call");
  const host = {
    freshTreeGit: unexpected, realDeps: () => ({ reviewWorktree: { addWorktree: unexpected } }), buildFreshTreeReviewRunner: () => unexpected,
    buildReviewerCodeFreshnessGate: () => ({ call: unexpected, staleThisPass: () => undefined }), buildBaseReproductionProbe: () => unexpected,
    buildImportClosureRead: () => unexpected, buildRequiredFixReviewRunner: () => unexpected, readyDraftViaGh: () => unexpected,
    reviewPostedDescription: (posted: { summary: string }) => posted.summary,
  } as unknown as SweepCommandHost & Required<Pick<SweepCommandHost, "freshTreeGit">>;
  /** The real sweep effects, with only the checkouts, the proof run, the full reviewer and the arm's transport replaced. */
  const buildEffects: SweepCommandHost["buildSweepEffects"] = (deps) => buildSweepEffects(host, {
    ...deps, localRepoName: "not-scratch", contributorAdmissionImpl: async () => {}, instanceRegistryTextImpl: () => undefined,
    reviewerCodeFreshnessImpl: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
    reviewRunner: async (_pr, _plan, _attempt, onPhase) => { seen.fullReviews++; onPhase?.("judge"); return 0; },
    armImpl: () => { seen.armed++; return "armed"; },
    materializeReviewWorktreeImpl: () => ({ worktreePath: "/head" }),
    buildBaseProofDirImpl: () => seen.baseUnavailable ? { baseUnreadablePaths: new Set<string>(), baseIsCheckout: true, addedTestFiles: new Set<string>() }
      : { baseCheckoutDir: "/base", baseUnreadablePaths: new Set<string>(), baseIsCheckout: true, addedTestFiles: new Set<string>() },
    reviewReuseExecProofImpl: (_proof, cwd) => cwd === "/head" ? "pass" : "fail",
    worktreeRemoveImpl: () => {}, reviewWorktreeRemoveImpl: async () => {},
  });
  const plan = { tasks: [], byId: new Map() };
  const effects = buildEffects({ owner: "acme", repo: "scratch", config, ledgerPath, runId: "sweep", plan, log });
  /** A started child: its spec is on disk as the daemon writes it, and it runs until `end`. */
  const children: Array<{ dir: string; runId: string; work: DetachedWorkSpec; phase: (phase: string) => void; end: () => void }> = [];
  const spawn = (async (input: SpawnRunChildInput) => {
    const runId = `work-review-${TASK_ID}-${children.length}`;
    const dir = join(stateRoot, "runs", runId);
    writeSpec(dir, { schema: RUN_CHILD_SCHEMA, runId, taskId: input.taskId, instance: "fixture", engine: { sha: "abc", sourceHash: "hash" },
      planSnapshotPath: join(stateRoot, "plan.json"), reservationId: "", options: {}, work: input.work } as Parameters<typeof writeSpec>[1]);
    const phase = (next: string) => writeStatus(dir, { schema: RUN_CHILD_SCHEMA, runId, identity: childIdentity(process.pid)!, engineSha: "abc",
      entryKind: "bundle", phase: next, heartbeatAt: Date.now(), state: "running" });
    phase("review");
    let end!: () => void;
    const settled = new Promise<RunResult>((resolve) => { end = () => resolve({ taskId: TASK_ID, runId, merged: false, verdict: "no_pr", costUsd: 0 }); });
    children.push({ dir, runId, work: input.work!, phase, end });
    return { started: true, runId, dir, pid: process.pid, settled, abort: async () => ({}) };
  }) as unknown as typeof spawnRunChild;
  const install = (over: Partial<DetachedWorkHostInput> = {}) => installDetachedWorkHost(createDetachedWorkHost({
    stateRoot, repoDir: root, root, repo: "scratch", log, readLedger: () => WAITED, readMode: () => "on", spawn, ...over }));
  t.after(() => { for (const child of children) child.end(); installDetachedWorkHost(undefined); resetChildWork(); });
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step && row.run_id !== "earlier");
  const deps: SweepDeps = withFullSweepRepairAdmission({
    ledgerPath, runId: "sweep", log, postReview: effects.postReview, arm: unexpected, close: unexpected, dispatchFix: unexpected, escalate: unexpected,
  });
  return {
    root, stateRoot, log, seen, children, install, rows, deliver,
    sweep: (pr: OpenPrView) => runSweep([pr], deps, { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 }),
    post: (pr: OpenPrView, mode: ReviewDispatchMode) => effects.postReview!(pr, mode, "review-PR42-attempt"),
    /** The child's own entry over a spec on disk, hosting the work as the run path does. */
    runChild: (dir: string) => runChildMain(["--run-dir", dir], { env: {}, stderr: () => {}, signals: { on() {}, off() {} },
      loadRunPath: async () => ({ runDetachedWork: (work: DetachedWorkSpec, ctx: { runId: string; taskId: string; onPhase?: (phase: string) => void }) =>
        runDetachedProofRecheck({ ...work, recheck: work.recheck! }, ctx, { config, log, buildEffects, syncPlan: async () => ({ plan }) }) }) }),
  };
}

const withRoutes = (run: (shim: GhShim) => Promise<void>) => withGhShim([
  { when: `commits/${HEAD}/statuses`, stdout: "[[]]" },
  { when: `commits/${HEAD}/status`, stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  { when: "pulls/42", stdout: JSON.stringify({ state: "open", merged: false, head: { sha: HEAD }, body: BODY }) },
  { when: "pr diff", stdout: DIFF },
], (shim) => withLiveWritesAllowed(() => run(shim)));
const posts = (shim: GhShim): string[] => shim.calls().filter((call) => call.includes(`statuses/${HEAD}`) && call.includes("state="))
  .map((call) => /state=(\w+)/.exec(call)![1]!);

test("W1-T18279 criterion 1: a proof re-check starts as a run child and the restart drain does not wait for it", async (t) => {
  const f = fixture(t);
  f.install();
  await f.sweep(view());
  assert.equal(f.children.length, 1);
  assert.equal(f.rows("sweep.post_review.attempt")[0]?.review_mode, "discriminate-only", "the sweep itself chose a re-check");
  assert.deepEqual(f.rows("sweep.post_review.child").map((row) => [row.review_mode, row.child_run_id]), [["discriminate-only", f.children[0]!.runId]]);
  assert.equal(f.rows("sweep.post_review.done").length, 0, "nothing ran in the daemon");
  assert.equal(childWorkCount("review"), 1, "it still holds its review slot");
  assert.deepEqual([restartDrainInventory(), inFlightReviewCount()], [[], 0], "the restart waits for nothing");
  assert.deepEqual(restartDrainInventory({ children: true }).map((entry) => entry.run_id), [f.children[0]!.runId]);
});

test("W1-T18279 criterion 2: the child re-checks the judged head through the sweep's own runner", async (t) => {
  const f = fixture(t);
  f.install();
  await f.sweep(view());
  const { dir, work } = f.children[0]!;
  await withRoutes(async (shim) => {
    assert.equal(await f.runChild(dir), 0);
    assert.deepEqual(posts(shim), ["pending", "success"], "it claims the head, then posts the verdict");
  });
  const [posted, ...more] = f.rows("review.posted");
  assert.equal(more.length, 0);
  assert.deepEqual([posted?.state, posted?.head_sha, posted?.discriminated_from_head_sha, posted?.requested_review_mode, posted?.effective_review_mode],
    ["success", HEAD, JUDGED, "discriminate-only", "proof-only-discrimination"]);
  assert.equal(posted?.review_attempt_id, f.rows("sweep.post_review.attempt")[0]?.review_attempt_id, "the verdict answers the sweep's attempt");
  assert.deepEqual([f.seen.armed, f.seen.fullReviews], [1, 0], "the kept pass is armed and no full review ran");
  const status = readStatus(dir);
  assert.ok(status.ok && status.value.state === "done");

  // A spec whose pull request belongs to another repository is refused before the runner is built.
  const other = JSON.parse(readFileSync(join(dir, "spec.json"), "utf8"));
  other.work = { ...work, inputs: { ...work.inputs, repo: "another" } };
  writeFileSync(join(dir, "spec.json"), JSON.stringify(other));
  await withRoutes(async (shim) => {
    assert.equal(await f.runChild(dir), 1);
    assert.deepEqual(shim.calls(), []);
  });
});

test("W1-T15806: a proof re-check in its own process reads no archived ledger again", async (t) => {
  const f = fixture(t);
  f.install();
  await f.sweep(view());
  // The judged row has rotated out of the live ledger since.
  const live = join(f.stateRoot, "ledger.ndjson");
  const archive = join(f.stateRoot, `ledger.${new Date().toISOString().replace(/[:.]/g, "-")}.ndjson`);
  renameSync(live, archive);
  const cutAt = new Date(); // a whole millisecond, so the time can be set back exactly
  utimesSync(archive, cutAt, cutAt);
  f.log("sweep.note");
  const found = await priorPostedReviewRow(live, TASK_ID, PR, { prCreatedAt: view().createdAt!, archiveReader: createPriorReviewArchiveReader() });
  assert.equal(found?.head_sha, JUDGED, "an earlier lookup read the archive and kept its rows on disk");
  // Same size and time, no readable row: only a reader that opens the archive again can tell.
  writeFileSync(archive, "x".repeat(statSync(archive).size));
  utimesSync(archive, cutAt, cutAt);
  await withRoutes(async (shim) => {
    assert.equal(await f.runChild(f.children[0]!.dir), 0);
    assert.equal(posts(shim).at(-1), "success");
  });
  assert.equal(f.rows("review.posted").at(-1)?.discriminated_from_head_sha, JUDGED);
  assert.equal(f.seen.fullReviews, 0, "the judged row was found, so no full review replaced the re-check");
});

test("W1-T18279 criterion 3: a child spec with an unreadable mode or judged head is refused", async (t) => {
  const f = fixture(t);
  f.install();
  await f.sweep(view());
  const { dir } = f.children[0]!;
  const path = join(dir, "spec.json");
  const written = readFileSync(path, "utf8");
  type Recheck = { mode: Record<string, unknown> | null; pr: Record<string, unknown> };
  const broken: Record<string, (recheck: Recheck, work: Record<string, unknown>) => void> = {
    "no mode": (recheck) => { delete (recheck as Partial<Recheck>).mode; },
    "null mode": (recheck) => { recheck.mode = null; },
    "another mode": (recheck) => { recheck.mode!.kind = "reuse"; },
    "no judged head": (recheck) => { delete recheck.mode!.judgedHeadSha; },
    "a judged head that is no commit": (recheck) => { recheck.mode!.judgedHeadSha = "unknown"; },
    "another head": (recheck) => { recheck.pr.headSha = JUDGED; },
    "no re-check facts": (_recheck, work) => { work.recheck = null; },
  };
  await withRoutes(async (shim) => {
    for (const [name, breakIt] of Object.entries(broken)) {
      const spec = JSON.parse(written) as { work: Record<string, unknown> };
      breakIt(spec.work.recheck as Recheck, spec.work);
      writeFileSync(path, JSON.stringify(spec));
      assert.equal(await f.runChild(dir), 1, name);
      const status = readStatus(dir);
      assert.ok(status.ok);
      assert.deepEqual([status.value.state, status.value.phase, status.value.failure?.class], ["failed", "spec", "contract_mismatch"], name);
    }
    writeFileSync(path, written.slice(0, written.indexOf("judgedHeadSha") + 20));
    assert.equal(await f.runChild(dir), 1, "a torn file");
    assert.deepEqual(shim.calls(), [], "GitHub was never asked or told anything");
    assert.deepEqual([f.rows("review.posted"), f.seen.fullReviews], [[], 0], "and no full review ran in its place");

    writeFileSync(path, written);
    assert.equal(await f.runChild(dir), 0, "control: the spec as the daemon wrote it is accepted");
    assert.equal(posts(shim).at(-1), "success");
  });
});

test("W1-T18279 criterion 4: invariant:host-refusal-runs-in-process — when the host starts no child, the re-check runs in the daemon", async (t) => {
  /** An engine tree as the store records it, whose entry hosts reviews, with this run-child module or an older one. */
  const engineHost = (root: string, stateRoot: string, engineAge: "current" | "older"): Partial<DetachedWorkHostInput> => {
    const sourceHash = "a".repeat(64);
    const engine = join(stateRoot, "engines", sourceHash);
    mkdirSync(join(engine, "src/lib"), { recursive: true });
    writeFileSync(join(engine, "engine.json"), JSON.stringify({ sourceHash, sha: "a".repeat(40), builtAt: 1 }));
    const module = join(engine, "src/lib/run-child.ts");
    if (engineAge === "current") copyFileSync(join(REPO_ROOT, "src/lib/run-child.ts"), module);
    else writeFileSync(module, "export const DETACHED_WORK_CAPABILITY = 'detached-work-v1';");
    writeFileSync(join(engine, "entry.mjs"), "console.log('detached-work-v1:review');");
    return { spawn: (input) => spawnRunChild(input, {
      mainSha: async () => "a".repeat(40), engine: { isCurrent: () => true, git: async () => "" },
      launch: (tree, args) => ({ argv: [join(tree.root, "entry.mjs"), ...args], kind: "tsx", reason: "fixture", cwd: root, engineRoot: tree.root }),
      reserve: async () => { throw new Error("no memory for it"); },
    }) };
  };
  const refusals: Array<[string, (f: ReturnType<typeof fixture>) => Partial<DetachedWorkHostInput>, RegExp?]> = [
    ["the mode is off", () => ({ readMode: () => "off" })],
    ["the mode is shadow", () => ({ readMode: () => "shadow", probe: async () => assert.fail("a re-check starts no probe") })],
    ["reviews never held a drain", () => ({ readLedger: () => [] })],
    ["the engine predates re-check children", (f) => engineHost(f.root, f.stateRoot, "older"), /predates proof re-checks/],
    ["no memory reservation", (f) => engineHost(f.root, f.stateRoot, "current"), /no memory for it/],
  ];
  for (const [name, refuse, reason] of refusals) {
    const f = fixture(t);
    f.install(refuse(f));
    await withRoutes(async (shim) => {
      await f.sweep(view());
      assert.deepEqual(posts(shim), ["pending", "success"], name);
    });
    assert.equal(f.children.length, 0, name);
    if (reason) assert.match(String(f.rows("run_child.fallback")[0]?.reason), reason);
    assert.deepEqual(f.rows("sweep.post_review.done").map((row) => [row.review_mode, row.exit]), [["discriminate-only", 0]], name);
    assert.deepEqual(f.rows("review.posted").map((row) => row.discriminated_from_head_sha), [JUDGED], name);
    assert.equal(f.seen.armed, 1, name);
  }
});

test("W1-T18279 criterion 5: invariant:same-verdict-path — reuse and restore reviews and plan-only filings stay in the daemon", async (t) => {
  const cases: Array<[string, OpenPrView, ReviewDispatchMode]> = [
    ["reuse", view({ currentMergeBaseSha: OLD_BASE }), { kind: "reuse", judgedHeadSha: JUDGED }],
    ["restore", view({ reviewState: "pending" }), { kind: "restore", judgedHeadSha: HEAD, regressionKey: "gone|1" }],
    ["plan-only filing", view({ isPlanFiling: true }), { kind: "discriminate-only", judgedHeadSha: JUDGED }],
  ];
  for (const [name, pr, mode] of cases) {
    const f = fixture(t);
    f.install();
    await withRoutes(async () => { await f.post(pr, mode); });
    assert.equal(f.children.length, 0, name);
    assert.deepEqual(f.rows("sweep.post_review.done").map((row) => row.review_mode), [mode.kind], `${name}: it ran in the daemon`);
  }
  // Control: the same host takes the same pull request's re-check when it is no plan filing.
  const f = fixture(t);
  f.install();
  await f.post(view(), { kind: "discriminate-only", judgedHeadSha: JUDGED });
  assert.equal(f.children.length, 1);
});

test("W1-T18279: a re-check child is charged as a full review only once it falls back to one, across a restart too", async (t) => {
  const f = fixture(t);
  f.seen.baseUnavailable = true;
  f.install();
  await f.sweep(view());
  const child = f.children[0]!;
  assert.equal(inFlightFullReviewCount(), 0, "a re-check holds no full review's memory");
  // The restarted daemon reads what the child is from its spec.
  resetChildWork();
  const adopt = () => { for (const adopted of adoptRunChildren({ stateRoot: f.stateRoot, instance: "fixture", log: f.log, settledRunIds: new Set() }, { watch: false })) {
    void adoptChildWork({ ...adopted, work: adopted.work!, settled: new Promise(() => {}) }, f.log);
  } };
  adopt();
  assert.deepEqual([childWorkCount("review"), inFlightFullReviewCount()], [1, 0]);
  await withRoutes(async () => { assert.equal(await f.runChild(child.dir), 0); });
  assert.equal(f.seen.fullReviews, 1, "with no merge base the runner falls back to a full review");
  for (const phase of [FULL_REVIEW_FALLBACK_PHASE, "judge"]) {
    resetChildWork();
    child.phase("review");
    adopt();
    assert.equal(inFlightFullReviewCount(), 0);
    child.phase(`review:${phase}`);
    assert.deepEqual([childWorkCount("review"), inFlightFullReviewCount()], [1, 1], `${phase}: a full review runs`);
  }
  resetChildWork();
  child.phase("review:posted");
  adopt();
  assert.equal(inFlightFullReviewCount(), 0, "a re-check that posted never became a full review");
});
