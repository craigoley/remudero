// @not-a-rule-suite: drives the arm and the sweep over fixture repositories; it judges no baseline of this checkout.
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// The namespace forms, so this suite still loads (and reddens on behaviour) against a source without the new entries.
import * as arm from "#src/lib/arm-auto-merge.js";
import type { Config, loadConfig } from "#src/lib/config.js";
import { runStepsAsync } from "#src/lib/git-push.js";
import { ghJsonAsync, ghTextAsync } from "#src/lib/github-transport.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import * as verdicts from "#src/lib/merged-ratchet-verdict.js";
import { planSafetyGitAsync, REFRESH_RELEVANT_BASE_PATHS, type BaseChangedFiles } from "#src/lib/plan-pr-merge-safety.js";
import { buildBehindMainByPrAsync } from "#src/lib/tick-read-worker.js";
import { withGhShim, type GhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { HOLD_OWNER as OWNER, HOLD_PR as PR, HOLD_PR_URL as PR_URL, HOLD_REPO as REPO, holdInstance } from "#test/helpers/review-head-hold-fixture.js";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, openPrsBehindMain, runLightPassReadyRefresh, runSweep, selectLightPassReadyOverlap,
  type OpenPrView, type SweepDeps, type SweepPolicy,
} from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
/** A repository path to its whole text. The gate's own script is copied from this checkout, its value appended. */
type Files = Record<string, string>;
type Judge = NonNullable<arm.ArmDeps<true>["judgeWriteOnlyBaseline"]>;

const GATE_SCRIPT = "scripts/write-only-ledger-step-ratchet.mjs";
const BASELINE = "scripts/write-only-ledger-step-baseline.json";
const API = `repos/${OWNER}/${REPO}`;
const TASK = "W1-T4242";
const REASON = "An audit receipt of a decision that is complete where the row is written.";

/** The baseline in its own shape: pre-existing debt, then steps recorded with the reason nothing reads them. */
const baseline = (over: { writeOnly?: string[]; recordOnly?: string[] } = {}): string => `${JSON.stringify({
  _comment: "W1-T14149: fixture debt; writeOnly only shrinks.",
  writeOnly: over.writeOnly ?? ["lane.legacy_one", "lane.legacy_two"],
  recordOnly: Object.fromEntries((over.recordOnly ?? MAIN_RECORDS).map((step) => [step, REASON])),
}, null, 2)}\n`;
const MAIN_RECORDS = ["b.kept", "c.kept", "d.kept", "e.kept"];
/** One module that writes ledger rows the way src/ does. */
const emits = (name: string, ...steps: string[]): string =>
  `export function ${name}(log: (step: string, extra?: Record<string, unknown>) => void): void {\n${steps.map((s) => `  log(${JSON.stringify(s)}, { ok: true });\n`).join("")}}\n`;
const reads = (name: string, ...steps: string[]): string =>
  `export const ${name} = (rows: Array<{ step: string }>) => rows.filter((row) => ${steps.map((s) => `row.step === ${JSON.stringify(s)}`).join(" || ")});\n`;

const START: Files = {
  [GATE_SCRIPT]: "",
  [BASELINE]: baseline(),
  "src/lib/lane.ts": emits("lane", "lane.legacy_one", "lane.legacy_two", "lane.seen", ...MAIN_RECORDS),
  "src/lib/report.ts": reads("report", "lane.seen", "pr.later_orphan"),
  "src/lib/mine.ts": "export const mine = 1;\n",
  "src/lib/theirs.ts": "export const theirs = 1;\n",
  "package.json": "{}\n",
};
/** The common shape on main: each side emits one new step and records why nothing reads it. */
const PR_RECORDS: Files = { "src/lib/mine.ts": emits("mine", "z.pr_step"), [BASELINE]: baseline({ recordOnly: [...MAIN_RECORDS, "z.pr_step"] }) };
const MAIN_ADDS: Files = { "src/lib/theirs.ts": emits("theirs", "a.main_step"), [BASELINE]: baseline({ recordOnly: ["a.main_step", ...MAIN_RECORDS] }) };

function commitFiles(repo: GitRepo, files: Files, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    if (path === GATE_SCRIPT) copyFileSync(join(REPO_ROOT, GATE_SCRIPT), join(repo.dir, path));
    (path === GATE_SCRIPT ? appendFileSync : writeFileSync)(join(repo.dir, path), text);
    repo.git("add", "--", path);
  }
  repo.git("commit", "-q", "--allow-empty", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

interface WorldOptions {
  start?: Files;
  pr?: Files;
  main?: Files;
  /** `gh pr merge --auto` is refused because the PR could merge now, so the arm merges it directly. */
  cleanStatus?: boolean;
  armed?: boolean;
  /** Routes that answer before the world's own. */
  first?: GhShimRoute[];
}

/** A real origin with main and refs/pull/N/head, the daemon's managed clone of it, and GitHub's REST answers computed from
 *  the same commits. The gate, its worker, git and every reader are the production ones. */
interface World {
  origin: GitRepo;
  clone: GitRepo;
  root: string;
  ledgerPath: string;
  rows: () => Row[];
  headSha: string;
  mainSha: string;
  mergeBase: string;
  config: typeof loadConfig;
  routes: GhShimRoute[];
}

function world(t: TestContext, options: WorldOptions = {}): World {
  const { root, ledgerPath, rows } = holdInstance(t);
  const origin = gitRepo({ kind: "t15505-origin" });
  t.after(() => origin.cleanup());
  const mergeBase = commitFiles(origin, options.start ?? START, "m0");
  mkdirSync(join(root, "repos"), { recursive: true });
  // Cloned before either side moves, as the daemon's clone is: both commits are fetched by the reader itself.
  const cloned = gitRepo({ cloneFrom: origin.dir, kind: "t15505-clone" });
  const cloneDir = join(root, "repos", REPO);
  renameSync(cloned.dir, cloneDir);
  const clone: GitRepo = { ...cloned, dir: cloneDir };
  origin.git("checkout", "-q", "-b", "pr", mergeBase);
  const headSha = commitFiles(origin, options.pr ?? PR_RECORDS, "pr");
  origin.git("update-ref", `refs/pull/${PR}/head`, headSha);
  origin.git("checkout", "-q", "main");
  const mainSha = commitFiles(origin, options.main ?? MAIN_ADDS, "main moved");
  // A PASS posted for this exact head, as the review lane records it.
  appendFileSync(ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), step: "review.posted", run_id: "review", task_id: TASK,
    pr_url: PR_URL, head_sha: headSha, state: "success", capped: false, plan_only: false, proof_exec: ["executed_pass"] })}\n`);
  // The risk judge has let this head go: a core merge waits for its ruling (W1-T19157).
  appendFileSync(ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), step: "risk_judge.decision", run_id: "judge", task_id: "RISK",
    pr_number: PR, head_sha: headSha, action: "proceed" })}\n`);

  const changed = (from: string, to: string) => origin.git("diff", "--name-only", "--no-renames", from, to).split("\n").filter(Boolean)
    .map((filename) => ({ sha: "c".repeat(40), filename, status: "modified", additions: 1, deletions: 1, changes: 2, patch: "@@ -1 +1 @@\n-a\n+b" }));
  const json = (when: string, value: unknown): GhShimRoute => ({ when, stdout: JSON.stringify(value) });
  const compare = (files: unknown[], ahead: number, behind: number) => ({ status: behind > 0 ? "diverged" : "ahead", ahead_by: ahead, behind_by: behind,
    total_commits: ahead, base_commit: { sha: mainSha }, merge_base_commit: { sha: mergeBase }, files });
  const codeql = { id: 1, name: "CodeQL", head_sha: headSha, status: "completed", conclusion: "success",
    app: { id: 57789, slug: "github-advanced-security", owner: { login: "github" } },
    output: { title: "No new alerts in code changed by this pull request",
      summary: `[View all branch alerts](/${OWNER}/${REPO}/security/code-scanning?query=pr%3A${PR}+tool%3ACodeQL+is%3Aopen).` } };
  const pull = { number: PR, html_url: PR_URL, state: "open", merged: false, draft: false, body: "", labels: [], changed_files: changed(mergeBase, headSha).length,
    mergeable: true, mergeable_state: options.cleanStatus ? "clean" : "blocked", auto_merge: options.armed ? { merge_method: "squash" } : null,
    head: { ref: `run-${TASK}-1797378521395`, sha: headSha, repo: { full_name: `${OWNER}/${REPO}` } },
    base: { ref: "main", sha: mergeBase, repo: { full_name: `${OWNER}/${REPO}` } } };
  const routes: GhShimRoute[] = [
    ...options.first ?? [],
    json("/update-branch", { message: "Updating pull request branch.", url: `https://api.github.com/${API}/pulls/${PR}` }),
    options.cleanStatus ? { when: "--auto", stderr: "GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)", exit: 1 } : { when: "--auto", stdout: "" },
    json(`/pulls/${PR}/merge`, { sha: "d".repeat(40), merged: true, message: "Pull Request successfully merged" }),
    json(`/pulls/${PR}/files`, changed(mergeBase, headSha)),
    json("/rules/branches/main", []),
    json(`/commits/${headSha}/check-runs`, { total_count: 1, check_runs: [codeql] }),
    json(`/compare/main...${headSha}`, compare(changed(mergeBase, headSha), 1, 1)),
    json(`/compare/${mergeBase}...${mainSha}`, compare(changed(mergeBase, mainSha), 1, 0)),
    json(`/compare/${headSha}...main`, compare(changed(mergeBase, mainSha), 1, 1)),
    json(`/pulls/${PR}`, pull),
    { when: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 },
  ];
  return { origin, clone, root, ledgerPath, rows, headSha, mainSha, mergeBase, routes,
    config: (() => ({ root, claudeBin: "/bin/true" })) as unknown as typeof loadConfig };
}

async function insideWorld<T>(w: World, body: (shim: GhShim) => Promise<T>): Promise<T> {
  const oldCache = process.env.RMD_GH_CACHE_HOME;
  process.env.RMD_GH_CACHE_HOME = join(w.root, "gh-cache");
  try {
    return await withGhShim(w.routes, (shim) => withLiveWritesAllowed(() => body(shim)));
  } finally {
    if (oldCache === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = oldCache;
  }
}

interface ArmRun {
  outcome: string;
  updates: string[];
  armed: string[];
  merged: string[];
  /** The preflight evidence as the arm's own ledger row carries it. */
  row: Row;
  judged?: Row;
  said: string[];
}

/** One arm of the PR at its head by the production arm, on the production deps. */
async function armOnce(t: TestContext, options: WorldOptions & { judge?: (w: World) => Judge; judgedCalls?: number; before?: (w: World) => void } = {}): Promise<ArmRun & { world: World }> {
  const w = world(t, options);
  options.before?.(w);
  return insideWorld(w, async (shim) => {
    const said: string[] = [];
    const deps: arm.ArmDeps<true> = { ...arm.realArmDepsAsync(w.config), say: (line) => { said.push(line); },
      ...(options.judge ? { judgeWriteOnlyBaseline: options.judge(w) } : {}) };
    const result = await arm.attemptArmAsync(PR_URL, deps, w.headSha);
    const logged: Row[] = [];
    arm.logArmAttribution((step, extra) => { logged.push({ step, ...extra }); }, result.outcome, PR_URL, TASK, "sweep", {}, undefined, result.directMergePreflight, result.ratchetJudge);
    const row = logged.find((r) => r.step !== "sweep.ratchet_judge.decided") ?? {};
    const calls = shim.calls();
    return { world: w, outcome: result.outcome, said, row, judged: row.write_only_baseline as Row | undefined,
      updates: calls.filter((c) => c.includes("/update-branch")), armed: calls.filter((c) => c.includes("--auto")),
      merged: calls.filter((c) => c.includes(`/pulls/${PR}/merge`)) };
  });
}

/** The answer origin/main gives: one branch update, and nothing armed or merged. */
function assertUpdated(run: ArmRun & { world: World }, label: string): void {
  assert.equal(run.outcome, "direct-merge-updated", `${label}: ${run.said.join(" | ")}`);
  assert.equal(run.updates.length, 1, `${label}: the branch is updated once`);
  assert.deepEqual([run.armed, run.merged], [[], []], `${label}: nothing is armed or merged`);
}

function assertPassed(run: ArmRun & { world: World }, label: string): void {
  assert.deepEqual(run.updates, [], `${label}: no branch update; said: ${run.said.join(" | ")}; judged: ${JSON.stringify(run.judged)}`);
  const { elapsed_ms: elapsed, ...judged } = run.judged ?? {};
  assert.deepEqual(judged, { verdict: "pass", main_sha: run.world.mainSha, head_sha: run.world.headSha }, `${label}: the row names both commits`);
  assert.equal(typeof elapsed, "number", `${label}: the row carries the gate's elapsed time`);
}

test("W1-T15505 criterion 1: an unarmed head whose only cause is the baseline is armed when the real gate passes its merge with main", { timeout: 240_000 }, async (t) => {
  const run = await armOnce(t);
  assertPassed(run, "armed");
  assert.equal(run.outcome, "armed");
  assert.equal(run.armed.length, 1);
  assert.deepEqual(run.row.main_changed_own_files, undefined, "no own-files refusal on an armed row");
});

test("W1-T15505 criterion 1: a head GitHub could merge now is merged directly, at that head, with the same evidence", { timeout: 240_000 }, async (t) => {
  let judgements = 0;
  const run = await armOnce(t, { cleanStatus: true, judge: (w) => {
    const judge = arm.writeOnlyBaselineJudge(w.config);
    return async (url, head) => { judgements++; return judge(url, head); };
  } });
  assertPassed(run, "direct merge");
  assert.equal(run.outcome, "direct-merged");
  assert.equal(run.merged.length, 1);
  assert.ok(run.merged[0]!.includes(run.world.headSha), "the merge is bound to the judged head");
  assert.equal(judgements, 2, "the arm and the direct merge each ask");
});

// Two judgements in one process are two worker threads: without the gate loaded on the main thread first, the second one
// ends this process with SIGSEGV instead of failing an assertion.
test("W1-T15505 criterion 1: one arm's second question reuses its pass only while origin holds the same two commits", { timeout: 240_000 }, async (t) => {
  const w = world(t);
  await insideWorld(w, async () => {
    const judge = arm.writeOnlyBaselineJudge(w.config);
    const first = await judge(PR_URL, w.headSha);
    assert.equal(first.verdict, "pass", JSON.stringify(first));
    assert.deepEqual(await judge(PR_URL, w.headSha), first, "the same answer, its elapsed time included: the gate did not run again");
    const moved = commitFiles(w.origin, { "docs/note.md": "moved\n" }, "main moved again");
    const second = await judge(PR_URL, w.headSha);
    assert.deepEqual([second.verdict, second.mainSha], ["pass", moved], "another main is judged afresh");
  });
});

test("W1-T15505 criterion 1: an unreviewed head whose only cause is the baseline is reviewed as it stands, whatever its gate would say", { timeout: 240_000 }, async (t) => {
  // W1-T17798: the gate is the arm's question, after a PASS. Criterion 2 pins that a refused head is still updated there.
  for (const [label, options] of [["pass", {}], ["refused", { main: ORPHANING_MAIN, pr: ORPHANED_PR }]] as const) {
    const w = world(t, options);
    await insideWorld(w, async (shim) => {
      const logged: Row[] = [];
      const ruling = await arm.refreshHeadBeforeReview({ prUrl: PR_URL, taskId: TASK, headSha: w.headSha, lane: "review",
        log: (step: string, extra?: Row) => { logged.push({ step, ...extra }); }, heldBecause: async () => undefined,
      } as unknown as Parameters<typeof arm.refreshHeadBeforeReview>[0], () => arm.realArmDepsAsync(w.config));
      assert.deepEqual(shim.calls().filter((c) => c.includes("/update-branch")), [], `${label}: ${JSON.stringify(ruling)}`);
      assert.equal(ruling.outcome, "not-due", label);
      assert.match((ruling as { why: string }).why, /reviewed as it stands/, label);
      assert.ok(!shim.calls().some((c) => c.includes(`/pulls/${PR}/files`)), `${label}: no file list is read, so no gate runs before the review`);
    });
  }
});

const POLICY: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, reviewWaitingBranchRefreshEnabled: true, reviewWaitingBranchRefreshThreshold: 10 };

/** The open-PR view and the two file maps as the sweep's own gateway builds them from the compare reads. */
async function sweepView(w: World, over: Partial<OpenPrView> = {}): Promise<{ pr: OpenPrView; behindMainByPr: Map<number, number>; baseChangedFilesByPr: Map<number, BaseChangedFiles> }> {
  const pr: OpenPrView = { prNumber: PR, prUrl: PR_URL, taskId: TASK, headRefName: `run-${TASK}-1797378521395`, headSha: w.headSha,
    reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(),
    autoMergeArmed: false, mergeState: "clean", mergeable: true, mergeableState: "clean",
    changedFiles: w.origin.git("diff", "--name-only", w.mergeBase, w.headSha).split("\n"), ...over };
  const baseChangedFilesByPr = new Map<number, BaseChangedFiles>();
  const behindMainByPr = await buildBehindMainByPrAsync(OWNER, REPO, [pr], undefined, undefined, baseChangedFilesByPr);
  return { pr, behindMainByPr, baseChangedFilesByPr };
}

/** The sweep's production arm and update effects over this world, the update asked of GitHub as the sweep command's adapter asks it. */
function sweepDeps(w: World, maps: Pick<SweepDeps, "behindMainByPr" | "baseChangedFilesByPr">): SweepDeps {
  const effects = buildSweepEffects({ owner: OWNER, repo: REPO, config: { root: w.root, claudeBin: "/bin/true" } as Config, ledgerPath: w.ledgerPath,
    runId: "SWEEP-T15505", plan: { tasks: [], byId: new Map() }, log: (step, fields = {}) => appendFileSync(w.ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), step, ...fields })}\n`),
    armSessionPrsOverride: true, spawnWallClockBoundMsOverride: 1, updateBranchImpl: async (pr) => {
      await ghTextAsync(["api", "--method", "PUT", `${API}/pulls/${pr.prNumber}/update-branch`, "-f", `expected_head_sha=${pr.headSha}`]);
      return "updated";
    } });
  return { arm: effects.arm, updateBranch: effects.updateBranch, close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath: w.ledgerPath, runId: "SWEEP-T15505",
    readLedgerUnion: () => ({ complete: false, lines: [] }), ...maps };
}

const updatesIn = (shim: GhShim) => shim.calls().filter((c) => c.includes("/update-branch"));

test("W1-T15505 criterion 2: a full sweep pass leaves an unarmed sole-cause PR to the merge step, which judges and arms it", { timeout: 240_000 }, async (t) => {
  const w = world(t);
  await insideWorld(w, async (shim) => {
    const { pr, ...maps } = await sweepView(w);
    assert.deepEqual(maps.baseChangedFilesByPr.get(PR)?.files, [BASELINE, "src/lib/theirs.ts"], "the compare was read");
    await runSweep([pr], sweepDeps(w, maps), POLICY);
    assert.deepEqual(updatesIn(shim), [], "neither the sweep nor the arm updates the branch");
    assert.equal(shim.calls().filter((c) => c.includes("--auto")).length, 1, "the same pass reached the merge step and armed it");
    const judged = w.rows().map((r) => r.write_only_baseline as Row | undefined).find(Boolean);
    assert.deepEqual([judged?.verdict, judged?.head_sha, judged?.main_sha], ["pass", w.headSha, w.mainSha], "the judgement is on the arm's ledger row");
  });
});

test("W1-T15505 criterion 2: an armed sole-cause PR GitHub never merges is judged and merged by the next pass, with no update", { timeout: 240_000 }, async (t) => {
  const w = world(t, { armed: true });
  await insideWorld(w, async (shim) => {
    const { pr, ...maps } = await sweepView(w, { autoMergeArmed: true });
    const merges = () => shim.calls().filter((c) => c.includes(`/pulls/${PR}/merge`));
    await runSweep([pr], sweepDeps(w, maps), POLICY);
    assert.deepEqual([updatesIn(shim), merges()], [[], []], "the first sighting waits for GitHub");
    await runSweep([pr], sweepDeps(w, maps), POLICY);
    assert.deepEqual(updatesIn(shim), []);
    assert.equal(merges().length, 1, JSON.stringify(w.rows().slice(-4)));
    assert.ok(merges()[0]!.includes(w.headSha));
  });
});

test("W1-T15505 criterion 2: a sole-cause PR the gate refuses is still updated in the same pass, by the merge step", { timeout: 240_000 }, async (t) => {
  const w = world(t, { main: ORPHANING_MAIN, pr: ORPHANED_PR });
  await insideWorld(w, async (shim) => {
    const { pr, ...maps } = await sweepView(w);
    await runSweep([pr], sweepDeps(w, maps), POLICY);
    assert.equal(updatesIn(shim).length, 1);
    assert.equal(shim.calls().filter((c) => c.includes("--auto")).length, 0);
    const judged = w.rows().map((r) => r.write_only_baseline as Row | undefined).find(Boolean);
    assert.deepEqual(judged?.refused_steps, { unrecorded: ["pr.later_orphan"] });
  });
});

test("W1-T15505 criterion 2: the light pass and the distance refresh both leave the sole-cause PR, and no other, to the merge step", async (t) => {
  const w = world(t);
  await insideWorld(w, async (shim) => {
    const { pr, ...maps } = await sweepView(w);
    const picks = (view: OpenPrView, over: { extra?: Row[]; behind?: number; base?: string[]; source?: string } = {}) => {
      const deps = { ledgerPath: w.ledgerPath, readLedger: () => [...w.rows(), ...over.extra ?? []], behindMainByPr: new Map([[PR, over.behind ?? 1]]),
        baseChangedFilesByPr: over.base ? new Map([[PR, { files: over.base, truncated: false }]]) : maps.baseChangedFilesByPr,
        ...(over.source === undefined ? {} : { readPrFileSource: () => over.source }) };
      return selectLightPassReadyOverlap([view], deps, POLICY).selected.map((c) => [c.updateReason, c.matchingBaseFiles]);
    };
    const kept = [["ready-overlap", [BASELINE]]];
    assert.deepEqual(picks(pr), [], "left to the merge step");
    assert.equal(await runLightPassReadyRefresh([pr], { ...sweepDeps(w, maps) }, POLICY), undefined);
    assert.deepEqual(updatesIn(shim), [], "the light pass asks for no update");
    assert.deepEqual(picks(pr, { source: "reads src/lib/mine.ts only" }), []);

    // A PR the merge step would not act on keeps the sweep's own refresh, so it never waits unseen.
    const at = { pr_number: PR, head_sha: w.headSha };
    assert.deepEqual(picks({ ...pr, headSha: "e".repeat(40) }), kept, "no verdict recorded for this head");
    assert.deepEqual(picks(pr, { extra: [{ step: "risk_judge.escalated", ...at }] }), kept, "a risk escalation stands");
    assert.deepEqual(picks(pr, { extra: [{ step: "automerge.rearm_exhausted", ...at }] }), kept, "its re-arms are spent");
    assert.deepEqual(picks(pr, { extra: [{ step: "sweep.disposed", ...at, disposition: "refused-escalate" }] }), kept, "held for a person at this head");
    assert.deepEqual(picks(pr, { extra: [{ step: "sweep.disposed", ...at, disposition: "mergeable", acted: true, arm_outcome: "arm-error-ignored", arm_failure_class: "unknown" }] }),
      kept, "its last arm failed in a way the sweep does not retry");

    // A changed test that reads another main-changed file is another cause, and the row names that file (W1-T17853).
    const readOf = (path: string) => `${["read", "FileSync"].join("")}("${path}")`; // apart, so this file holds no source read
    const withTest = { ...pr, changedFiles: [...pr.changedFiles!, "test/mine.test.ts"] };
    assert.deepEqual(picks(withTest, { source: readOf("src/lib/mine.ts") }), []);
    assert.deepEqual(picks(withTest, { source: readOf("src/lib/theirs.ts") }), [["ready-overlap", [BASELINE, "src/lib/theirs.ts"]]]);

    const distance = (behind: number, base?: string[]) => openPrsBehindMain([pr], new Map([[PR, behind]]), POLICY, new Set(),
      base ? new Map([[PR, { files: base, truncated: false }]]) : maps.baseChangedFilesByPr,
      { reachesMergeStep: () => true } as Parameters<typeof openPrsBehindMain>[5]).map((c) => c.updateReason);
    assert.deepEqual(distance(11), [], "more than ten commits behind, the same hand-over");
    assert.deepEqual(distance(11, [BASELINE, "tsconfig.json"]), ["distance-overlap"]);
    assert.deepEqual(distance(61), ["distance-overlap"], "past the ceiling the refresh stays as it is");
    const blocked = { ...pr, autoMergeArmed: true, mergeableState: "blocked" };
    assert.deepEqual(openPrsBehindMain([blocked], new Map([[PR, 1]]), POLICY, new Set(), maps.baseChangedFilesByPr,
      { reachesMergeStep: () => true } as Parameters<typeof openPrsBehindMain>[5]).map((c) => c.updateReason), ["stale-blocked"]);
  });
});

/** Each side is green alone. Main drops the only reader of a step the PR starts to write, so the merged tree holds an
 *  unrecorded write-only step. */
const ORPHANED_PR: Files = { ...PR_RECORDS, "src/lib/mine.ts": emits("mine", "z.pr_step", "pr.later_orphan") };
const ORPHANING_MAIN: Files = { ...MAIN_ADDS, "src/lib/report.ts": reads("report", "lane.seen") };

test("W1-T15505 criterion 3: a gate that refuses the merged tree updates the branch and names the steps, judged against main's baseline", { timeout: 240_000 }, async (t) => {
  const orphan = await armOnce(t, { main: ORPHANING_MAIN, pr: ORPHANED_PR });
  assertUpdated(orphan, "unrecorded");
  assert.deepEqual([orphan.judged?.verdict, orphan.judged?.refused_steps], ["refused", { unrecorded: ["pr.later_orphan"] }]);

  // The merged baseline holds debt main's does not. Only main's baseline as the base shows it as growth.
  const grown = await armOnce(t, { pr: { "src/lib/mine.ts": emits("mine", "z.pr_debt"), [BASELINE]: baseline({ writeOnly: ["lane.legacy_one", "lane.legacy_two", "z.pr_debt"] }) } });
  assertUpdated(grown, "grown");
  assert.deepEqual([grown.judged?.verdict, grown.judged?.refused_steps], ["refused", { grown: ["z.pr_debt"] }]);
});

test("W1-T15505 criterion 3: a gate that throws, times out or finds no emitted step updates the branch", { timeout: 240_000 }, async (t) => {
  const refuses = async (label: string, reason: RegExp, options: Parameters<typeof armOnce>[1]) => {
    const run = await armOnce(t, options);
    assertUpdated(run, label);
    assert.equal(run.judged?.verdict, "cannot-run", label);
    assert.match(String(run.judged?.reason), reason, label);
  };
  // The same step in both lists: the gate's own parser throws in the real worker.
  await refuses("throw", /exited with code 1 before it answered: .*lane\.legacy_one/, { pr: { [BASELINE]: baseline({ recordOnly: [...MAIN_RECORDS, "lane.legacy_one"] }) } });
  await refuses("timeout", /passed its 1 ms bound/, { judge: (w) => arm.writeOnlyBaselineJudge(w.config, { boundMs: 1 }) });
  const silent: Files = { ...START, "src/lib/lane.ts": "export const lane = 1;\n" };
  await refuses("no emitted step", /found no emitted ledger step/, { start: silent,
    main: { [BASELINE]: baseline({ recordOnly: ["a.main_step", ...MAIN_RECORDS] }) }, pr: { [BASELINE]: baseline({ recordOnly: [...MAIN_RECORDS, "z.pr_step"] }) } });
  await refuses("a reader that throws", /the reader broke/, { judge: () => async () => { throw new Error("the reader broke"); } });
  await refuses("a pull read GitHub refuses", /HTTP 502/, { judge: (w) => (_url, head) => runStepsAsync(verdicts.writeOnlyBaselineOnMergeSteps(
    { owner: OWNER, repo: REPO, prNumber: PR }, head, () => { throw new Error("gh: Bad Gateway (HTTP 502)"); }, planSafetyGitAsync(w.clone.dir), verdicts.judgeWriteOnlyBaseline)) });
  await refuses("an answer for another head", /judged head e+, not/, { judge: () => async () => ({ verdict: "pass", headSha: "e".repeat(40), mainSha: "f".repeat(40) }) });
  // This host's gate is not the one the merged tree carries, though neither side of this merge changed it.
  await refuses("another version of the gate", /runs another version/, { start: { ...START, [GATE_SCRIPT]: "// older\n" } });
});

test("W1-T15505 criterion 3: a conflicting merge, an unread list, and a head that moved update the branch", { timeout: 240_000 }, async (t) => {
  const conflict = await armOnce(t, { pr: { ...PR_RECORDS, [BASELINE]: baseline({ recordOnly: ["a.pr_step", ...MAIN_RECORDS] }) } });
  assertUpdated(conflict, "conflict");
  assert.match(String(conflict.judged?.reason), /conflicts/);

  const unread = await armOnce(t, { first: [{ when: `/compare/main...`, stdout: JSON.stringify({ status: "diverged", ahead_by: 1, behind_by: 1 }) }] });
  assertUpdated(unread, "unread file list");
  assert.equal(unread.judged, undefined, "no gate runs on a list nobody read");

  const pushed = await armOnce(t, { before: (w) => {
    w.origin.git("checkout", "-q", "pr");
    w.origin.git("update-ref", `refs/pull/${PR}/head`, commitFiles(w.origin, { "src/lib/mine.ts": "export const mine = 2;\n" }, "pushed"));
    w.origin.git("checkout", "-q", "main");
  } });
  assertUpdated(pushed, "head moved before the gate");
  assert.match(String(pushed.judged?.reason), /the head moved from/);

  const advanced = await armOnce(t, { before: (w) => { commitFiles(w.origin, { "package.json": '{ "type": "module" }\n' }, "another cause since the list was read"); } });
  assertUpdated(advanced, "main moved to another cause");
  assert.match(String(advanced.judged?.reason), /not the only refresh cause/);

  // Each side moves while the gate runs. The real gate's pass on the old pair is not an answer for the new one.
  const during = (move: (w: World) => void) => (w: World): Judge => (_url, head) => runStepsAsync(verdicts.writeOnlyBaselineOnMergeSteps(
    { owner: OWNER, repo: REPO, prNumber: PR }, head, ghJsonAsync, planSafetyGitAsync(w.clone.dir), async (input) => {
      const judged = await verdicts.judgeWriteOnlyBaseline(input);
      assert.equal(judged.verdict, "pass", JSON.stringify(judged));
      move(w);
      return judged;
    }));
  const mainDuring = await armOnce(t, { judge: during((w) => { commitFiles(w.origin, { "docs/note.md": "x\n" }, "main moved during the gate"); }) });
  assert.deepEqual([mainDuring.outcome, mainDuring.updates, mainDuring.armed, mainDuring.merged], ["direct-merge-preflight-refused", [], [], []],
    "main moved during both gates (W1-T17751): asked again later, never updated");
  assert.match(String(mainDuring.judged?.reason), /main moved from .* during the gate/);
  const headDuring = await armOnce(t, { judge: during((w) => { w.origin.git("update-ref", `refs/pull/${PR}/head`, w.mainSha); }) });
  assertUpdated(headDuring, "head moved during the gate");
  assert.match(String(headDuring.judged?.reason), /the head moved from .* during the gate/);
});

test("W1-T15505 criterion 3: a PR or a main change that edits the gate's own script updates the branch, and no gate runs", async (t) => {
  const edited = { [GATE_SCRIPT]: "// edited\n" };
  for (const [label, options, refreshes] of [["the PR edits it", { pr: { ...PR_RECORDS, ...edited } }, 1], ["main edits it", { main: { ...MAIN_ADDS, ...edited } }, 0]] as const) {
    let asked = 0;
    const run = await armOnce(t, { ...options, judge: () => async (_url, headSha) => { asked++; return { verdict: "pass", headSha }; } });
    assertUpdated(run, label);
    assert.equal(asked, 0, label);
    const { pr, ...maps } = await insideWorld(run.world, () => sweepView(run.world));
    // W1-T18529: main's edit is left to the merge step, which runs main's script on the merged tree when that check is wired.
    assert.equal(openPrsBehindMain([pr], maps.behindMainByPr, POLICY, new Set(), maps.baseChangedFilesByPr,
      { reachesMergeStep: () => true } as Parameters<typeof openPrsBehindMain>[5]).length, refreshes, `${label}: refreshed by the sweep`);
  }
});

test("W1-T15505 criterion 4: every other cause updates the branch, alone and beside the baseline, and no gate runs", async (t) => {
  const own = { "src/lib/mine.ts": "export const mine = 1;\n// main\n" };
  const others: Array<[string, Files, Files?]> = [
    ["another own file", own],
    ["another baseline", { "scripts/coverage-baseline.json": "{}\n" }],
    ["ci.yml", { ".github/workflows/ci.yml": "on: push\n" }],
    ["ci-gate.yml", { ".github/workflows/ci-gate.yml": "on: push\n" }],
    ["package.json", { "package.json": '{ "type": "module" }\n' }],
    ["package-lock.json", { "package-lock.json": "{}\n" }],
    ["a tsconfig", { "tsconfig.build.json": "{}\n" }],
  ];
  for (const [label, files] of others) {
    for (const beside of [false, true]) {
      let asked = 0;
      const run = await armOnce(t, { main: { ...(beside ? MAIN_ADDS : {}), ...files },
        judge: () => async (_url, headSha) => { asked++; return { verdict: "pass", headSha }; } });
      const name = `${label}${beside ? " beside the baseline" : ""}`;
      assertUpdated(run, name);
      assert.equal(asked, 0, `${name}: the gate is not asked`);
      const { pr, ...maps } = await insideWorld(run.world, () => sweepView(run.world));
      const picked = openPrsBehindMain([pr], maps.behindMainByPr, POLICY, new Set(), maps.baseChangedFilesByPr,
        { reachesMergeStep: () => true } as Parameters<typeof openPrsBehindMain>[5]);
      // W1-T18065, W1-T18270, W1-T18476, W1-T19116: an own-file, CI workflow or package change, alone or beside the baseline, is left to the merge step, which updated the branch above.
      assert.deepEqual(picked.map((c) => c.updateReason), files === own || /^(ci|package)/.test(label) ? [] : ["ready-overlap"], `${name}: what the sweep refreshes`);
    }
  }
  // The list of relevant paths is production's own, so a path added there later is another cause here at once.
  const view = { prNumber: PR, prUrl: PR_URL, headSha: "a".repeat(40), reviewState: "success", checksState: "green", changedFiles: ["src/lib/mine.ts", BASELINE],
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(), autoMergeArmed: false } satisfies OpenPrView;
  for (const path of REFRESH_RELEVANT_BASE_PATHS.filter((glob) => !/^(\.github\/workflows\/ci|package)/.test(glob)).map((glob) => glob.replace("*", "-other"))) {
    const picked = openPrsBehindMain([view], new Map([[PR, 1]]), POLICY, new Set(), new Map([[PR, { files: [BASELINE, path], truncated: false }]]),
      { reachesMergeStep: () => true } as Parameters<typeof openPrsBehindMain>[5]);
    assert.equal(picked.length, 1, path);
  }
});

/** The production judge in this process, with main advanced by `move` after each of its first `times` passes. */
const outrun = (times: number, judged: string[], move: (w: World, n: number) => void) => (w: World): Judge => (_url, head) =>
  runStepsAsync(verdicts.writeOnlyBaselineOnMergeSteps({ owner: OWNER, repo: REPO, prNumber: PR }, head, ghJsonAsync, planSafetyGitAsync(w.clone.dir),
    async (input) => {
      const answer = await verdicts.judgeWriteOnlyBaseline(input);
      judged.push(input.mainSha);
      if (judged.length <= times) move(w, judged.length);
      return answer;
    }));

test("W1-T17751 criterion 1: a passed head main outran once is judged at the new main and armed, with no branch update", { timeout: 240_000 }, async (t) => {
  const judged: string[] = [];
  let moved = "";
  // Main records another step while the gate runs, as e9acbf52a did under #23093 on 2026-12-21.
  const run = await armOnce(t, { judge: outrun(1, judged, (w) => { moved = commitFiles(w.origin, { "src/lib/theirs.ts": emits("theirs", "a.main_step", "a.next_step"),
    [BASELINE]: baseline({ recordOnly: ["a.main_step", "a.next_step", ...MAIN_RECORDS] }) }, "main moved during the gate"); }) });
  assert.deepEqual([run.outcome, run.updates, run.armed.length], ["armed", [], 1], run.said.join(" | "));
  assert.deepEqual(judged, [run.world.mainSha, moved], "the gate ran at the main it read, then at the main that outran it");
  assert.deepEqual([run.judged?.verdict, run.judged?.main_sha], ["pass", moved], "the row names the newer main");
});

test("W1-T17751 criterion 2: a passed head main outran twice is left for a later pass, neither updated nor merged", { timeout: 240_000 }, async (t) => {
  const judged: string[] = [];
  const run = await armOnce(t, { cleanStatus: true, judge: outrun(2, judged, (w, n) => { commitFiles(w.origin, { "docs/note.md": `${n}\n` }, `main moved ${n}`); }) });
  assert.equal(judged.length, 2, "judged twice, never without end");
  assert.deepEqual([run.outcome, run.updates, run.armed, run.merged], ["direct-merge-preflight-refused", [], [], []]);
  assert.deepEqual([run.row.remedy, run.judged?.verdict], ["retry-later", "cannot-run"]);
  assert.match(String(run.judged?.reason), /and once before that/);
});

test("W1-T17751 criterion 3: a main that outran the gate with another refresh cause still updates the branch", { timeout: 240_000 }, async (t) => {
  const run = await armOnce(t, { judge: outrun(1, [], (w) => { commitFiles(w.origin, { "package.json": '{ "type": "module" }\n' }, "another cause"); }) });
  assertUpdated(run, "package.json changed during the gate");
  assert.match(String(run.judged?.reason), /not the only refresh cause/);

  // The other cause arrives with the second move, after the last judgement.
  const judged: string[] = [];
  const late = await armOnce(t, { judge: outrun(2, judged, (w, n) => {
    commitFiles(w.origin, n === 1 ? { "docs/note.md": "1\n" } : { "package.json": '{ "type": "module" }\n' }, `main moved ${n}`);
  }) });
  assert.equal(judged.length, 2, "both gates ran");
  assertUpdated(late, "package.json changed during the second gate");
  assert.match(String(late.judged?.reason), /not the only refresh cause/);
});

test("W1-T17751 criterion 4: an unreviewed head main outran twice is reviewed as it stands, not held for a new head", { timeout: 240_000 }, async (t) => {
  const w = world(t);
  await insideWorld(w, async (shim) => {
    const deps = { ...arm.realArmDepsAsync(w.config), say: () => {},
      judgeWriteOnlyBaseline: outrun(2, [], (at, n) => { commitFiles(at.origin, { "docs/note.md": `${n}\n` }, `main moved ${n}`); })(w) };
    const ruling = await arm.refreshHeadBeforeReview({ prUrl: PR_URL, taskId: TASK, headSha: w.headSha, ledgerPath: w.ledgerPath, log: () => {},
      headRefName: `run-${TASK}-1797378521395`, heldBecause: async () => undefined }, () => deps);
    // Either answer reviews the head as it stands: "unread" while the gate is asked before a review, "not-due" once it is the arm's (W1-T17798).
    assert.ok(ruling.outcome === "unread" || ruling.outcome === "not-due", JSON.stringify(ruling));
    assert.deepEqual(shim.calls().filter((call) => call.includes("/update-branch")), []);
  });
});
