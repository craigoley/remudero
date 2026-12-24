import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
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
  /** The ops GET keeps failing while the review itself runs. */
  failsThroughReview?: boolean;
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
    created_at: "2026-12-15T23:00:00Z", updated_at: new Date().toISOString(), mergeable: true, mergeable_state: "blocked", auto_merge: null, labels: [],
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
          return arm.refreshHeadBeforeReview(ctx, ...rest).finally(() => { if (!w.failsThroughReview) failing = undefined; });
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

/** The head is judged at once by the corrected record: no update, one claim, one review and a pass that names the paths. */
function assertPassedByCorrection(run: Run, label: string, corrected = [B]): void {
  assertReviewed(run, label, []);
  assert.ok(run.verdict!.criteria.every((criterion) => criterion.met), JSON.stringify(run.verdict!.criteria));
  assert.deepEqual(steps(run, "review.posted").map((row) => row.scope_corrected_files), [corrected], `${label}: the verdict's row names the corrected paths`);
  assert.equal(run.said.filter((line) => line.includes("bounded by the corrected record on ops main") && line.includes(corrected.join(", "))).length, 1, label);
}

test("W1-T18401 criterion 1: a corrected record that declares every changed path is used at once, with no branch update", async (t) => {
  const pr = openPr(t);
  pr.correct([A, B], CORRECTED);
  pr.mainMoves(LATER);
  const head = pr.head();
  assertPassedByCorrection(await pr.review(), "main has moved past the correction");
  assert.equal(pr.head(), head, "the same head");

  // The control: before the correction the same diff takes the refusal, by name.
  const control = openPr(t);
  control.mainMoves(LATER);
  assertReviewed(await control.review(), "never corrected");
});

test("W1-T18401 criterion 2: a correction newer than main's tip is not waited for", async (t) => {
  const pr = openPr(t);
  pr.mainMoves(ONE_SECOND_EARLIER);
  pr.githubMergesMain(ONE_SECOND_EARLIER);
  pr.correct([A, B], CORRECTED);
  assertPassedByCorrection(await pr.review(), "main's tip is older than the correction");
});

test("W1-T18401 criterion 3: invariant:a-partial-correction-changes-nothing — a record that misses one changed path leaves the merge base's record to judge", async (t) => {
  const partial = openPr(t, { changed: [A, B, C] });
  partial.correct([A, B], CORRECTED);
  partial.mainMoves(LATER);
  assertReviewed(await partial.review(), "one of two refused paths declared", [B, C]);

  // A path the merge-base record declares and the current one dropped: the current record misses it, so it cannot judge.
  const traded = openPr(t);
  traded.correct([B], CORRECTED);
  traded.mainMoves(LATER);
  assertReviewed(await traded.review(), "a declared path traded for the refused one");

  // A correction the diff never needed changes nothing, and no row claims one.
  const inScope = openPr(t, { changed: [A] });
  inScope.correct([A, B], CORRECTED);
  const run = await inScope.review();
  assertReviewed(run, "a diff the merge-base record already declares", []);
  assert.deepEqual(steps(run, "review.posted").map((row) => row.scope_corrected_files), [undefined]);
});

test("W1-T18401 criterion 4: invariant:only-ops-main-supplies-the-record — a record the branch carries, or one kept from an earlier read, widens nothing", async (t) => {
  // The branch adds its own copy of the record, declaring everything it changes. The ops repository still says [A].
  const own = openPr(t);
  commitAt(own.author, { [RECORD]: record([A, B, RECORD]) }, "plan: declare it myself", "2026-12-15T23:30:00Z");
  own.author.git("push", "-qf", "origin", `HEAD:refs/pull/${PR}/head`);
  own.mainMoves(LATER);
  const run = await own.review();
  assert.deepEqual(run.updates, []);
  assert.notEqual(run.verdict?.state, "success", "THE CLAIM: a branch's own copy of its record passes nothing");
  assert.deepEqual(steps(run, "review.posted"), [], "and no verdict is posted from it");

  const kept = openPr(t);
  kept.correct([A, B], CORRECTED);
  kept.mainMoves(LATER);
  assertReviewed(await kept.review({ lastGood: true }), "a current record from the last good snapshot");
});

test("W1-T18401 criterion 4: an unread merge-base record stays unenforced, and is no correction", async (t) => {
  const pr = openPr(t);
  pr.correct([A, B], CORRECTED);
  pr.mainMoves(LATER);
  const base = pr.ops.git("rev-parse", "main~1");
  const run = await pr.review({ opsFails: (path) => path.endsWith(`/git/commits/${base}`), failsThroughReview: true });
  assert.deepEqual(run.updates, []);
  assert.ok(run.said.some((line) => line.includes("scope unenforced: ops record unreadable")), run.said.join("\n"));
  assert.deepEqual(steps(run, "review.posted").map((row) => row.scope_corrected_files), [undefined]);
});

test("W1-T18401 criterion 5: invariant:other-refreshes-unchanged — main changing the PR's own file is decided as before beside a correction", async (t) => {
  const pr = openPr(t);
  pr.correct([A, B], CORRECTED);
  pr.mainMoves(LATER, { [A]: "main changed it\n" });
  assertPassedByCorrection(await pr.review(), "the head is reviewed as it stands, and the arm refreshes it after a pass");
});
