import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  operatorReviewArgs, opsReviewRecordForHead, reviewCommand, runReview, type OpsReviewRecord, type ReviewCommandDeps, type ReviewCommandHost,
} from "#src/cli/commands/review.js";
// The namespace form, so this suite still loads (and reddens on behaviour) against a source without the new answers.
import * as arm from "#src/lib/arm-auto-merge.js";
import { realReviewWorktreeAsync } from "#src/lib/composition-root.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readOpsCatalogSnapshotAsync, type OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { OWN_FILES_REFRESH_BOUND, ownFilesRefreshCounts } from "#src/lib/plan-pr-merge-safety.js";
import { liveReviewHeadHolders } from "#src/lib/review.js";
import { REVIEW_RUN_SETTLED_STEPS, withheldEvaluatorsForInput } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { withGhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { HOLD_OWNER as OWNER, HOLD_PR as PR, HOLD_PR_URL as PR_URL, HOLD_REPO as REPO, holdInstance } from "#test/helpers/review-head-hold-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;

/**
 * Two real repositories stand for GitHub's: the public one (its main, the PR branch and the reviewer's managed clone,
 * whose origin/main is as old as its last fetch) and the private ops one, whose history answers the catalog reads by
 * git's own dates. A gh executable answers the review's and the arm step's REST calls; nothing leaves the machine.
 */
const TASK = "W1-T917037";
const BRANCH = `run-${TASK}-1797384316338`;
const RECORD = `plan/tasks.d/${TASK.toLowerCase()}-a-fixture-record.yaml`;
const API = `repos/${OWNER}/${REPO}`;
const OPS = "fixture/ops";
const A = "src/a.ts", B = "src/b.ts", C = "src/c.ts";
/** The record is filed, the PR is cut from main, and the record is corrected while the PR is open. */
const FILED = "2026-12-15T20:00:00Z", CUT = "2026-12-15T22:00:00Z", CORRECTED = "2026-12-16T00:54:35Z";
const ONE_SECOND_EARLIER = "2026-12-16T00:54:34Z", LATER = "2026-12-16T01:07:46Z";

const record = (files: string[]) => `- id: ${TASK}
  title: "A fixture task whose record is corrected while its pull request is open"
  repo: remudero
  depends_on: [W1-T1]
  type: implement
  priority: 0.2
  verify: auto
  risk: low
  budget_usd: 0.25
  status: queued
  attempts: 0
  origin: "operator-session#fixture"
  files:
${files.map((file) => `    - ${file}`).join("\n")}
  design: fixture design narrative
  acceptance:
    - claim: "the ready marker is present"
      proof: "grep: READY in ${A}"
`;

function commitAt(repo: GitRepo, files: Record<string, string>, subject: string, date: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", path);
  }
  gitAt(repo, date, "commit", "-qm", subject);
  return repo.git("rev-parse", "HEAD");
}
function gitAt(repo: GitRepo, date: string, ...args: string[]): void {
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  execFileSync("git", ["-C", repo.dir, ...args], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } });
}

/** The GET answers the ops readers ask for, each from the ops repository as it stands at the call. */
function opsApi(ops: GitRepo, paths: string[], failing: () => ((path: string) => boolean) | undefined): OpsCatalogApi {
  const prefix = `repos/${OPS}`;
  const base64 = (bytes: Buffer) => `${(bytes.toString("base64").match(/.{1,60}/g) ?? []).join("\n")}\n`;
  const blob = (name: string) => execFileSync("git", ["-C", ops.dir, "cat-file", "blob", name]);
  return async (path) => {
    paths.push(path);
    if (failing()?.(path)) throw new Error(`gh: Server Error (HTTP 502) private detail ${path}`);
    if (path === prefix) return { id: 917037, full_name: OPS, default_branch: "main" };
    if (path === `${prefix}/git/ref/heads/main`) return { ref: "refs/heads/main", object: { type: "commit", sha: ops.git("rev-parse", "main") } };
    if (path.startsWith(`${prefix}/commits?`)) {
      // GitHub's history read: newest first, and a commit at exactly `since` or `until` is in the answer.
      const query = new URLSearchParams(path.slice(path.indexOf("?") + 1));
      const bound = (name: "since" | "until") => query.has(name) ? [`--${name}=${query.get(name)}`] : [];
      return ops.git("log", `-${query.get("per_page")}`, "--format=%H %cI", ...bound("since"), ...bound("until"), query.get("sha") ?? "main",
        ...(query.has("path") ? ["--", query.get("path")!] : [])).split("\n").filter(Boolean)
        .map((line) => ({ sha: line.slice(0, 40), commit: { committer: { name: "GitHub", date: line.slice(41) } } }));
    }
    const contents = /\/contents\/([^?]+)\?ref=([a-f0-9]{40})$/.exec(path);
    if (contents) return { type: "file", encoding: "base64", path: contents[1], sha: ops.git("rev-parse", `${contents[2]}:${contents[1]}`), content: base64(blob(`${contents[2]}:${contents[1]}`)) };
    const object = /\/git\/(commits|trees|blobs)\/([a-f0-9]{40})$/.exec(path);
    assert.ok(object, `unexpected ops catalog read: ${path}`);
    const [, kind, sha] = object;
    if (kind === "commits") return { sha, tree: { sha: ops.git("rev-parse", `${sha}^{tree}`) } };
    if (kind === "blobs") return { sha, size: blob(sha!).length, encoding: "base64", content: base64(blob(sha!)) };
    return { sha, truncated: false, tree: ops.git("ls-tree", sha!).split("\n").filter(Boolean).map((line) => {
      const [meta, name] = line.split("\t");
      const [mode, type, entry] = meta!.split(" ");
      return { path: name, mode, type, sha: entry };
    }) };
  };
}

interface Run {
  code: number;
  /** Reviews that reached the function that spawns a reviewer, with one asked for. */
  reviews: number;
  /** Reviewer processes asked for; a review can sample a second one. */
  reviewers: number;
  /** Pending statuses posted. */
  pending: number;
  updates: string[];
  /** The ledger rows this run wrote. */
  rows: Row[];
  said: string[];
  calls: string[];
  opsReads: string[];
  verdict: OpsReviewRecord | undefined;
}
interface World {
  branch?: string;
  draft?: boolean;
  redCheck?: boolean;
  /** The gh call that fails. */
  ghFails?: string;
  /** The ops GET that fails. */
  opsFails?: (path: string) => boolean;
  /** The command's own read of the current record is refused, and the host's last good snapshot answers it. */
  lastGood?: boolean;
  seed?: Row[];
  deps?: Partial<ReviewCommandDeps>;
}

/** An open PR of an ops task: its record declared {@link A} when the PR was cut, and the PR changes `changed`. */
function openPr(t: TestContext, options: { changed?: string[]; publicRecord?: boolean } = {}) {
  const changed = options.changed ?? [A, B];
  const instance = holdInstance(t);
  const { root, ledgerPath } = instance;
  const ops = gitRepo({ scope: t, seedCommit: false, kind: "t17037-ops" });
  commitAt(ops, { "plan/tasks.yaml": "[]\n", [RECORD]: record([A]) }, "plan: file the task", FILED);
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: ["task"] }));

  mkdirSync(join(root, "repos"), { recursive: true });
  const { origin, clone } = originWithClone(join(root, "repos", REPO), { scope: t, seed: { "README.md": "fixture\n" } });
  const author = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "t17037-author" });
  commitAt(author, { "plan/tasks.yaml": options.publicRecord ? record([A]).replace("[W1-T1]", "[]") : "[]\n", [A]: "before\n", [B]: "before\n", [C]: "before\n" },
    "feat: the base", CUT);
  author.git("push", "-q", "origin", "main");
  clone.git("fetch", "-q", "origin", "main");
  author.git("switch", "-qc", BRANCH);
  commitAt(author, Object.fromEntries(changed.map((path) => [path, "READY\n"])), "feat: the fixture change", "2026-12-15T23:00:00Z");
  const pushHead = () => author.git("push", "-qf", "origin", `HEAD:refs/pull/${PR}/head`);
  pushHead();

  const world = {
    root, ledgerPath, ops, author, clone,
    head: () => author.git("rev-parse", BRANCH),
    diff: () => author.git("diff", `main...${BRANCH}`) + "\n",
    /** The record is amended on ops main; the PR's own repository does not change. */
    correct(files: string[], at: string): string { return commitAt(ops, { [RECORD]: record(files) }, "plan: amend the task's files", at); },
    /** Main merges another pull request. The reviewer's clone is not told. */
    mainMoves(at: string, files: Record<string, string> = { "docs/other.md": `${at}\n` }): string {
      author.git("switch", "-q", "main");
      const tip = commitAt(author, files, "feat: another merge", at);
      author.git("push", "-q", "origin", "main");
      author.git("switch", "-q", BRANCH);
      return tip;
    },
    /** What GitHub does with an accepted update-branch: main merged into the PR branch, a new head. */
    githubMergesMain(at: string): string {
      gitAt(author, at, "merge", "-q", "--no-ff", "-m", "Merge branch 'main'", "main");
      pushHead();
      return author.git("rev-parse", "HEAD");
    },
    review: (over: World = {}) => review(t, world, instance.rows, over),
  };
  return world;
}
type Pr = ReturnType<typeof openPr>;

const changedFile = (filename: string) => ({ sha: "c".repeat(40), filename, status: "modified", additions: 1, deletions: 1, changes: 2, patch: "@@ -1 +1 @@\n-before\n+after" });

/** GitHub's answers for the PR as the public repository stands now. */
function routes(pr: Pr, w: World): { routes: GhShimRoute[]; pull: Row } {
  const { author } = pr;
  const head = pr.head(), tip = author.git("rev-parse", "main"), mergeBase = author.git("merge-base", "main", BRANCH);
  const names = (from: string, to: string) => author.git("diff", "--name-only", from, to).split("\n").filter(Boolean).map(changedFile);
  const count = (range: string) => Number(author.git("rev-list", "--count", range));
  const json = (when: string, value: unknown): GhShimRoute => ({ when, stdout: JSON.stringify(value) });
  const check = (name: string, conclusion: string) => ({ id: name.length, name, head_sha: head, status: "completed", conclusion,
    started_at: "2026-12-16T00:00:00Z", completed_at: "2026-12-16T00:40:00Z", app: { id: 15368, slug: "github-actions" } });
  const compare = (from: string, to: string, behindBy: number) => ({ status: "diverged", ahead_by: 1, behind_by: behindBy, total_commits: 1,
    base_commit: { sha: tip }, merge_base_commit: { sha: mergeBase }, files: names(from, to) });
  const pull = { number: PR, html_url: PR_URL, state: "open", merged: false, draft: w.draft === true, body: `Remudero-Task: ${TASK}`,
    created_at: "2026-12-15T23:00:00Z", updated_at: "2026-12-16T00:55:00Z", mergeable: true, mergeable_state: "blocked", auto_merge: null, labels: [],
    head: { ref: w.branch ?? BRANCH, sha: head, repo: { full_name: `${OWNER}/${REPO}` } },
    base: { ref: "main", sha: mergeBase, repo: { full_name: `${OWNER}/${REPO}` } } };
  return { pull, routes: [
    ...(w.ghFails === undefined ? [] : [{ when: w.ghFails, stderr: "gh: Server Error (HTTP 502)", exit: 1 }]),
    json("/update-branch", { message: "Updating pull request branch.", url: `https://api.github.com/${API}/pulls/${PR}` }),
    { when: "pr diff", stdout: pr.diff() },
    json(`/pulls/${PR}/files`, names(mergeBase, head)),
    json("/rules/branches/main", [{ type: "required_status_checks", ruleset_id: 1, parameters: { strict_required_status_checks_policy: false } }]),
    json(`/commits/${head}/check-runs`, { total_count: 2, check_runs: [check("ci-gate", w.redCheck ? "failure" : "success"), check("security-merge-policy", "success")] }),
    json(`/commits/${head}/statuses`, []),
    json(`/commits/${head}/status`, { state: "pending", sha: head, total_count: 0, statuses: [] }),
    json(`/compare/main...${head}`, compare(mergeBase, head, count(`${BRANCH}..main`))),
    json(`/compare/${mergeBase}...${tip}`, compare(mergeBase, tip, 0)),
    json(`/pulls/${PR}`, pull),
    { when: "api", stdout: "{}" },
  ] };
}

/** One `rmd review` of the PR. The production readers, judge and writers run; only the model reviewer's process is a stand-in. */
async function review(t: TestContext, pr: Pr, allRows: () => Row[], w: World): Promise<Run> {
  const { root, ledgerPath, clone } = pr;
  const head = pr.head(), opsReads: string[] = [];
  for (const row of w.seed ?? []) appendFileSync(ledgerPath, `${JSON.stringify({ ts: "2026-12-15T23:30:00.000Z", ...row })}\n`);
  const before = allRows().length;
  const { routes: answers, pull } = routes(pr, w);
  let failing: World["opsFails"], reviews = 0, reviewers = 0, pending = 0;
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    reviewWorktreeAsync: realReviewWorktreeAsync(), acceptedReviewAttemptId: () => undefined, liveWorkerRunIds: new Set<string>(),
    reviewWorkerLockId: (runId: string) => runId,
    reviewSubjectGit: (_dir: string, args: string[]) => args[0] === "config" ? `https://github.com/${OWNER}/${REPO}.git` : clone.git(...args),
    readHeadShaRest: () => head, reviewPostedDescription: () => "fixture status description", reviewerClockBoundMs: () => 60_000,
  } as unknown as ReviewCommandHost;
  const snapshot = w.lastGood ? await readOpsCatalogSnapshotAsync({ repository: OPS }, opsApi(pr.ops, [], () => undefined)) : undefined;
  const lastGood = snapshot === undefined ? undefined : { outcome: "ok" as const, plan: snapshot.plan!, binding: snapshot.binding!, ageMs: 60_000 } as never;
  if (w.lastGood) failing = () => true;
  const said: string[] = [];
  const oldLog = console.log, oldError = console.error, oldCache = process.env.RMD_GH_CACHE_HOME;
  console.log = (...parts: unknown[]) => { said.push(parts.map(String).join(" ")); };
  console.error = console.log;
  process.env.RMD_GH_CACHE_HOME = root;
  try {
    return await withGhShim(answers, async (shim) => {
      const code = await withLiveWritesAllowed(() => reviewCommand(host, String(PR), operatorReviewArgs(["--repo", `${OWNER}/${REPO}`]), {
        loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
        resolveOwnerRepo: () => ({ owner: "fixture", repo: "controller" }), fetchView: () => pull,
        // The failure starts after the command has read the current record, which is this command's first ops read.
        taskLookup: { api: opsApi(pr.ops, opsReads, () => failing), ...(lastGood === undefined ? {} : { readLastGood: async () => lastGood }) },
        postReviewPending: async () => { pending++; return { posted: true }; },
        materialize: () => { clone.git("checkout", "-q", "--detach", head); return { worktreePath: clone.dir } as never; },
        withMaterialized: async (_path, _repo, body) => body(), buildBaseProof: async () => undefined as never,
        reviewerCodeFreshness: () => ({ status: "unreadable", reason: "fixture has no deployment identity" }),
        readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
        refreshBeforeReview: (ctx, ...rest) => {
          failing = w.opsFails;
          return arm.refreshHeadBeforeReview(ctx, ...rest).finally(() => { failing = undefined; });
        },
        runReview: async (args) => {
          if (args.spawnReviewer === true) reviews++;
          return runReview(host, { ...args, reviewerCodeFreshness: undefined, reviewerSpawnWorker: async () => {
            reviewers++;
            return { sessionId: "t17037-reviewer", text: "REVIEW_VERDICT 1: PASS", blocks: [], stderr: "", exit: { kind: "exit", code: 0 }, costUsd: 0,
              numTurns: 1, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", provider: "claude",
              tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
              subtype: "success", isError: false, apiError: false } as WorkerResult;
          },
          readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused" });
        },
        ...w.deps,
      })) as number;
      const written = allRows();
      const found = opsReviewRecordForHead(written, PR_URL, head);
      const calls = shim.calls();
      return { code, reviews, reviewers, pending, said, calls, opsReads, rows: written.slice(before),
        updates: calls.filter((call) => call.includes("/update-branch")),
        verdict: found.status === "found" ? (found as { record: OpsReviewRecord }).record : undefined };
    });
  } finally {
    console.log = oldLog;
    console.error = oldError;
    if (oldCache === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = oldCache;
  }
}

const steps = (run: Run, step: string) => run.rows.filter((row) => row.step === step);
const scopeRefusals = (run: Run) => (run.verdict?.criteria ?? []).filter((criterion) => /canonical-task-scope-exceeded/.test(criterion.reason));

/** The head is judged as on origin/main: one claim, one review, one verdict, and nothing replaced the head. */
function assertReviewed(run: Run, label: string, refused: string[] = [B]): void {
  const last = run.said.slice(-6).join(" | ");
  assert.deepEqual(run.updates, [], `${label}: no branch update`);
  assert.deepEqual(steps(run, "automerge.direct_merge_updated"), [], `${label}: no refresh row`);
  assert.deepEqual(steps(run, "review.stood_down"), [], `${label}: no stand-down`);
  assert.deepEqual([run.pending, run.reviews], [1, 1], `${label}: one claim and one review; said: ${last}`);
  assert.ok(run.reviewers >= 1, `${label}: its reviewer is asked for`);
  assert.equal(run.verdict?.state, refused.length > 0 ? "failure" : "success", `${label}: ${last}`);
  const [refusal, ...more] = scopeRefusals(run);
  assert.deepEqual(more, []);
  for (const path of [A, B, C]) assert.equal(refusal?.reason.includes(`"${path}"`) ?? false, refused.includes(path), `${label}: ${path} in ${refusal?.reason}`);
}

/** The run ends with no reviewer, no verdict, no status and no claim left behind. */
function assertNotReviewed(run: Run, pr: Pr): Row {
  assert.equal(run.code, 2, run.said.slice(-6).join(" | "));
  assert.deepEqual([run.reviews, run.reviewers, run.pending], [0, 0, 0], `no reviewer and no pending status; said: ${run.said.slice(-6).join(" | ")}`);
  assert.deepEqual(steps(run, "review.posted"), [], "no verdict");
  assert.equal(run.verdict, undefined);
  assert.ok(!run.calls.some((call) => call.includes(`/statuses/${pr.head()}`)), "no status is written");
  assert.deepEqual(liveReviewHeadHolders(pr.ledgerPath, pr.head()), [], "the review's hold on its head is released");
  const locks = join(pr.root, "state", "inflight", "reviews");
  assert.deepEqual(existsSync(locks) ? readdirSync(locks) : [], [], "and its in-flight lock");
  const [stood, ...more] = steps(run, "review.stood_down");
  assert.deepEqual(more, []);
  assert.ok(stood, "one row names the stand-down");
  assert.ok(REVIEW_RUN_SETTLED_STEPS.has(String(stood.step)), "a row that ends the run for the sweep");
  const input = { prUrl: PR_URL, headSha: pr.head(), reviewInputDigest: String(stood.review_input_digest) };
  assert.deepEqual(withheldEvaluatorsForInput(input, run.rows), withheldEvaluatorsForInput(input, []), "and no evaluator is counted as having failed");
  return stood;
}

test("W1-T17037 criterion 1: a head whose corrected record main has moved past is updated once, with no reviewer and no verdict", async (t) => {
  const pr = openPr(t);
  pr.correct([A, B], CORRECTED);
  pr.mainMoves(LATER);
  const run = await pr.review();
  const stood = assertNotReviewed(run, pr);
  assert.deepEqual(run.updates, [`api --method PUT ${API}/pulls/${PR}/update-branch -f expected_head_sha=${pr.head()}`], "one update, bound to the head it read");
  assert.equal(stood.reason, "refreshed-before-review");
  assert.equal(stood.cause, "task_record_corrected");
  assert.equal(stood.branch_updated, true);
  assert.deepEqual(stood.corrected_files, [B]);
  const [update, ...more] = steps(run, "automerge.direct_merge_updated");
  assert.deepEqual(more, []);
  assert.deepEqual([update?.reason, update?.prior_head_sha, update?.pr_url, update?.lane], ["task_record_corrected", pr.head(), PR_URL, "review"]);
  assert.equal(ownFilesRefreshCounts(run.rows).get(PR_URL), undefined, "an update for the record spends none of the own-files bound");
  assert.equal(run.said.filter((line) => line.startsWith(`rmd review: PR #${PR} not reviewed`) && line.includes(B)).length, 1);
});

test("W1-T17037 criterion 1: a main tip of exactly the correction's second is past it, as the merge-base read counts it", async (t) => {
  const pr = openPr(t);
  pr.correct([A, B], CORRECTED);
  pr.mainMoves(CORRECTED);
  const run = await pr.review();
  assert.equal(assertNotReviewed(run, pr).reason, "refreshed-before-review");
  assert.equal(run.updates.length, 1);
  // The update did help: the head it makes is judged by the corrected record.
  pr.githubMergesMain(LATER);
  assertReviewed(await pr.review(), "the new head", []);
});

test("W1-T17037 criterion 1: main changing the PR's own file as well still makes one update, counted by the own-files rule", async (t) => {
  const pr = openPr(t);
  pr.correct([A, B], CORRECTED);
  pr.mainMoves(LATER, { [A]: "main changed it\n" });
  const run = await pr.review();
  const stood = assertNotReviewed(run, pr);
  assert.equal(run.updates.length, 1, "one update for both causes");
  assert.equal(steps(run, "automerge.direct_merge_updated").length, 1);
  assert.deepEqual([stood.cause, stood.main_changed_files, stood.corrected_files], ["overlap", [A], [B]]);
  assert.equal(ownFilesRefreshCounts(run.rows).get(PR_URL), 1);

  // Past the own-files bound main's change no longer refreshes the PR; the corrected record still does.
  const past = openPr(t);
  past.correct([A, B], CORRECTED);
  past.mainMoves(LATER, { [A]: "main changed it\n" });
  const seed = Array.from({ length: OWN_FILES_REFRESH_BOUND }, (_, i) => ({ run_id: "review-PR4242-1", task_id: TASK, step: "automerge.direct_merge_updated", lane: "review",
    pr_number: PR, pr_url: PR_URL, prior_head_sha: String(i + 3).repeat(40), own_files_cause: "overlap", main_changed_own_files: [A], reason: "main_changed_own_files" }));
  const bounded = await past.review({ seed });
  assert.equal(assertNotReviewed(bounded, past).cause, "task_record_corrected");
  assert.equal(bounded.updates.length, 1);
});

test("W1-T17037 criterion 2: after the update the same diff is judged against the corrected record", async (t) => {
  const pr = openPr(t);
  pr.correct([A, B], CORRECTED);
  pr.mainMoves(LATER);
  const diff = pr.diff(), old = pr.head();
  assert.equal((await pr.review()).updates.length, 1);
  assert.notEqual(pr.githubMergesMain("2026-12-16T01:08:00Z"), old);
  assert.equal(pr.diff(), diff, "the PR's diff is unchanged");
  const run = await pr.review();
  assertReviewed(run, "the new head", []);
  assert.ok(run.verdict!.criteria.every((criterion) => criterion.met), JSON.stringify(run.verdict!.criteria));

  // The control: at the old head the same diff takes the refusal.
  const control = openPr(t);
  control.correct([A, B], CORRECTED);
  control.mainMoves(LATER);
  assert.equal(control.diff(), diff);
  assertReviewed(await control.review({ deps: { refreshBeforeReview: async () => ({ outcome: "not-due", why: "the control asks nothing" }) } }), "never updated");
});

test("W1-T17037 criterion 3: a correction newer than main's tip is waited for, with no update, and named", async (t) => {
  const pr = openPr(t);
  // The branch already holds main's tip, one second older than the correction: nothing to merge, and the old record still rules.
  const tip = pr.mainMoves(ONE_SECOND_EARLIER);
  pr.githubMergesMain(ONE_SECOND_EARLIER);
  pr.correct([A, B], CORRECTED);
  const first = pr.ops.git("rev-parse", "main");
  // A later amendment that keeps every path is not the correction the PR waits for.
  pr.correct([A, B, C], "2026-12-16T00:58:00Z");
  const run = await pr.review();
  const stood = assertNotReviewed(run, pr);
  assert.deepEqual(run.updates, []);
  assert.deepEqual(steps(run, "automerge.direct_merge_updated"), []);
  assert.equal(stood.reason, "record-correction-waits-for-main");
  assert.deepEqual([stood.correction_commit, Date.parse(String(stood.correction_committed_at)), stood.main_tip_sha, stood.corrected_files],
    [first, Date.parse(CORRECTED), tip, [B]]);
  const named = run.said.filter((line) => line.startsWith(`rmd review: PR #${PR} not reviewed`));
  assert.equal(named.length, 1);
  for (const part of [first.slice(0, 12), tip.slice(0, 12), B]) assert.ok(named[0]!.includes(part), `${part} in ${named[0]}`);

  // The next pass asks again: still waiting on the same tip, and updated once main has moved past the correction.
  assert.equal(assertNotReviewed(await pr.review(), pr).reason, "record-correction-waits-for-main");
  pr.mainMoves(LATER);
  const moved = await pr.review();
  assert.equal(assertNotReviewed(moved, pr).reason, "refreshed-before-review");
  assert.equal(moved.updates.length, 1);
});

test("W1-T17037 criterion 3: main changing the PR's own file does not bring an update the correction would need again", async (t) => {
  const pr = openPr(t);
  pr.mainMoves(ONE_SECOND_EARLIER, { [A]: "main changed it\n" });
  pr.correct([A, B], CORRECTED);
  const run = await pr.review();
  assert.equal(assertNotReviewed(run, pr).reason, "record-correction-waits-for-main");
  assert.deepEqual(run.updates, []);
});

test("W1-T17037 criterion 4: a record that does not declare every refused path never updates the branch, and the merge base still judges", async (t) => {
  const partial = openPr(t, { changed: [A, B, C] });
  partial.correct([A, B], CORRECTED);
  partial.mainMoves(LATER);
  assertReviewed(await partial.review(), "one of two refused paths declared", [B, C]);

  // A path the merge-base record declares and the current one dropped is refused after an update, so none is made.
  const traded = openPr(t);
  traded.correct([B], CORRECTED);
  traded.mainMoves(LATER);
  assertReviewed(await traded.review(), "a declared path traded for the refused one");

  // Never corrected: one read of the record's history answers, and nothing else is asked.
  const standing = openPr(t);
  standing.mainMoves(LATER);
  const run = await standing.review();
  assertReviewed(run, "the record is as it was filed");
  assert.equal(run.opsReads.filter((path) => path.includes("path=")).length, 1, "positive control: the history was read");
  assert.deepEqual(run.opsReads.filter((path) => path.includes("/contents/")), []);

  // A correction the diff never needed changes nothing.
  const inScope = openPr(t, { changed: [A] });
  inScope.correct([A, B], CORRECTED);
  inScope.mainMoves(LATER);
  assertReviewed(await inScope.review(), "a diff the merge-base record already declares", []);
});

test("W1-T17037 criterion 4: an unread record, history, diff or main reviews the head as before and says which read failed", async (t) => {
  const readsCommit = (sha: string) => (path: string) => path.endsWith(`/git/commits/${sha}`);
  const worlds: Array<[string, string, (pr: Pr) => World]> = [
    ["the history", "the record's history", () => ({ opsFails: (path) => path.includes("path=") })],
    ["the merge-base record", "the record at the merge base", (pr) => ({ opsFails: readsCommit(pr.ops.git("rev-parse", "main~1")) })],
    ["the record at main's tip", "the record at main's tip", (pr) => ({ opsFails: readsCommit(pr.ops.git("rev-parse", "main")) })],
  ];
  const corrected = () => { const pr = openPr(t); pr.correct([A, B], CORRECTED); pr.mainMoves(LATER); return pr; };
  for (const [label, named, world] of worlds) {
    const pr = corrected(), run = await pr.review(world(pr));
    assertReviewed(run, label);
    const lines = run.said.filter((line) => line.includes("record correction unread"));
    assert.equal(lines.length, 1, label);
    assert.ok(lines[0]!.includes(`(${named})`), `${label}: ${lines[0]}`);
    assert.ok(!lines[0]!.includes("private detail"), "no catalog error text is printed");
  }
  const kept = corrected();
  const stale = await kept.review({ lastGood: true });
  assertReviewed(stale, "a current record from the last good snapshot");
  assert.ok(stale.said.some((line) => line.includes("record correction unread (the current record)")), stale.said.join("\n"));

  // An unread diff reaches the review itself, which withholds its verdict as before.
  const noDiff = await corrected().review({ ghFails: "pr diff" });
  assert.ok(noDiff.said.some((line) => line.includes("record correction unread (the pull request's diff)")));
  assert.deepEqual([noDiff.updates, noDiff.pending, noDiff.reviews, noDiff.reviewers], [[], 1, 1, 0]);
  assert.equal(steps(noDiff, "review.diff_unreadable").length, 1);

  const waiting = openPr(t);
  waiting.mainMoves(ONE_SECOND_EARLIER);
  waiting.correct([A, B], CORRECTED);
  const unnamed = await waiting.review({ opsFails: (path) => path.includes("/contents/") });
  assertReviewed(unnamed, "the corrected version");
  assert.ok(unnamed.said.some((line) => line.includes("record correction unread (the corrected version of the record)")));

  // Main cannot be fetched: its tip is unknown, so the ref this clone happens to hold decides nothing.
  const offline = corrected();
  offline.clone.git("fetch", "-q", "origin", `refs/pull/${PR}/head`);
  offline.clone.git("remote", "set-url", "origin", join(offline.root, "no-such-repository"));
  const unfetched = await offline.review({ deps: { fetchHead: () => {} } });
  assertReviewed(unfetched, "main is not fetched");
  assert.ok(unfetched.said.some((line) => line.includes("record correction unread (main)")), unfetched.said.join("\n"));
});

test("W1-T17037 criterion 4: a public task and a head already updated once are reviewed as before", async (t) => {
  const shared = openPr(t, { publicRecord: true });
  shared.correct([A, B], CORRECTED);
  shared.mainMoves(LATER);
  const run = await shared.review();
  assert.deepEqual([run.updates, run.pending, run.reviews], [[], 1, 1], run.said.slice(-6).join(" | "));
  assert.deepEqual(steps(run, "review.stood_down"), []);
  assert.deepEqual(run.opsReads.filter((path) => path.includes("/commits?")), [], "no ops history is read for it");

  const spent = openPr(t);
  spent.correct([A, B], CORRECTED);
  spent.mainMoves(LATER);
  assert.equal((await spent.review()).updates.length, 1, "positive control: the first review updates it");
  assertReviewed(await spent.review(), "the same head again");
});

test("W1-T17037 criterion 4: a head the review arm never arms, or that another writer is about to replace, is reviewed as before", async (t) => {
  const worlds: Array<[string, World]> = [
    ["a draft", { draft: true }],
    ["a Dependabot branch", { branch: "dependabot/npm_and_yarn/yaml-2.9.0" }],
    ["a branch only its owner merges", { branch: "field-trials/daily-field-note" }],
    ["a red required check", { redCheck: true }],
  ];
  for (const tip of [LATER, ONE_SECOND_EARLIER]) {
    for (const [label, world] of worlds) {
      const pr = openPr(t);
      pr.mainMoves(tip);
      pr.correct([A, B], CORRECTED);
      assertReviewed(await pr.review(world), `${label}, main's tip at ${tip}`);
    }
  }
});
