// W1-T15577 — on 2026-12-01 #21353 passed review at 7f24531, then the arm step refreshed it because
// #21419 changed another part of src/run-task.ts, and the pass was void. The narrower rule keeps a
// pass when main's hunks miss the PR's lines. It runs in SHADOW: it is recorded, never obeyed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptArm, logArmAttribution, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { runStepsSync } from "#src/lib/git-push.js";
import { ADJACENT_LINES, judgeOwnFilesHunks, oldSideRanges, ownFilesHunkShadowReport } from "#src/lib/own-files-hunk-shadow.js";
import { readOwnFilesSteps, REFRESH_RELEVANT_BASE_PATHS } from "#src/lib/plan-pr-merge-safety.js";

const PR = "https://github.com/craigoley/remudero/pull/21353";
const HEAD = "7f245316152c2fd08e53f67d38f1c44af7a76aa1";
const relevant = (path: string) => REFRESH_RELEVANT_BASE_PATHS.some((g) => g === path || (g.includes("*") && path.startsWith(g.split("*")[0]!) && path.endsWith(g.split("*")[1]!)));
const hunk = (start: number, count: number) => `@@ -${start},${count} +${start},${count} @@ ctx\n line`;
const file = (filename: string, patch?: string, extra: Record<string, unknown> = {}) => ({ filename, status: "modified", ...(patch !== undefined ? { patch } : {}), ...extra });
const judge = (pr: unknown[], main: unknown[]) => judgeOwnFilesHunks({ files: pr }, { files: main }, 300, relevant);

test("W1-T15577 criterion 1: main's hunks that miss the PR's lines in every shared file would keep the pass", () => {
  // #21353's src/run-task.ts: the PR at 725-730, main (#21419) at 238-244 and 9153-9188.
  assert.deepEqual(judge([file("src/run-task.ts", hunk(725, 6)), file("src/x.ts", hunk(1, 2))],
    [file("src/run-task.ts", `${hunk(238, 7)}\n${hunk(9153, 36)}`), file("src/other.ts", hunk(5, 1))]),
  { verdict: "keep", files: ["src/run-task.ts"] });
  assert.deepEqual(oldSideRanges("@@ -10 +10 @@\n-a\n+b\n@@ -20,0 +21,2 @@\n+c"), [[10, 10], [20, 21]]);
});

test("W1-T15577 criterion 2: an overlap, an adjacent hunk or anything unread would still refresh", () => {
  const shared = (prPatch: string | undefined, mainPatch: string | undefined, pr: Record<string, unknown> = {}, main: Record<string, unknown> = {}) =>
    judge([file("src/run-task.ts", prPatch, pr)], [file("src/run-task.ts", mainPatch, main)]);
  assert.equal(shared(hunk(100, 10), hunk(105, 2)).verdict, "refresh", "overlap");
  assert.match((shared(hunk(100, 10), hunk(109 + ADJACENT_LINES, 2)) as { why: string }).why, /touch the PR's lines/, "adjacent");
  assert.equal(shared(hunk(100, 10), hunk(110 + ADJACENT_LINES, 2)).verdict, "keep", "one line past adjacency");
  assert.match((shared(hunk(1, 1), undefined) as { why: string }).why, /no readable patch/);
  assert.match((shared("@@ nonsense", hunk(1, 1)) as { why: string }).why, /no readable patch/);
  assert.match((shared(hunk(1, 1), hunk(90, 1), {}, { status: "removed" }) as { why: string }).why, /removed rather than modified/);
  assert.match((shared(hunk(1, 1), hunk(90, 1), { status: "added" }) as { why: string }).why, /added rather than modified/);
  assert.match((judge([file("src/new.ts", hunk(1, 1), { status: "renamed", previous_filename: "src/run-task.ts" })],
    [file("src/run-task.ts", hunk(90, 1))]) as { why: string }).why, /renamed/);
  assert.match((judge([file("src/a.ts", hunk(1, 1))], [file("package.json", hunk(1, 1))]) as { why: string }).why, /refresh-relevant/);
  assert.match((judgeOwnFilesHunks(undefined, { files: [] }, 300, relevant) as { why: string }).why, /unread/);
  const many = Array.from({ length: 300 }, (_, i) => file(`m${i}`, hunk(1, 1)));
  assert.match((judgeOwnFilesHunks({ files: [] }, { files: many }, 300, relevant) as { why: string }).why, /truncated/);
});

test("W1-T15577 criterion 3: the shadow decides nothing — the refresh still runs and its row carries the verdict", () => {
  const reads = (args: string[]): unknown => {
    const path = args[1] ?? "";
    if (path.endsWith("/pulls/21353")) return { base: { ref: "main" }, head: { sha: HEAD } };
    if (path.includes(`/compare/main...${HEAD}`)) return { files: [file("src/run-task.ts", hunk(725, 6))], merge_base_commit: { sha: "mb" }, base_commit: { sha: "tip" } };
    if (path.includes("/compare/mb...tip")) return { files: [file("src/run-task.ts", hunk(238, 7))] };
    throw new Error(`unexpected read ${args.join(" ")}`);
  };
  const readings = runStepsSync(readOwnFilesSteps({ owner: "craigoley", repo: "remudero", prNumber: 21353 }, reads) as never) as Record<string, unknown>;
  assert.deepEqual(readings.hunkShadow, { verdict: "keep", files: ["src/run-task.ts"] });
  const calls: string[] = [];
  const deps = {
    headSha: () => HEAD, ledgerLines: () => [], armAuto: () => { throw Object.assign(new Error("boom"), { stderr: "Pull request is in clean status" }); },
    mergeDirect: () => void calls.push("mergeDirect"), disableAuto: () => {}, isMerged: () => false,
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 9, mergeableState: "clean" }),
    updateBranch: () => { calls.push("updateBranch"); return { ok: true }; },
    readPlanTouch: () => "untouched", readOwnFiles: () => readings, say: () => {},
  } as unknown as ArmDeps;
  const result = attemptArm(PR, deps, HEAD);
  assert.equal(result.outcome, "direct-merge-updated");
  assert.deepEqual(calls, ["updateBranch"], "a keep verdict never merges as-is while the rule is in shadow");
  assert.deepEqual(result.directMergePreflight?.ownFilesHunkShadow, { verdict: "keep", files: ["src/run-task.ts"] });
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  logArmAttribution((step, extra) => void rows.push({ step, extra }), "direct-merge-updated", PR, "W1-T15408", "review", {}, undefined, result.directMergePreflight);
  assert.deepEqual(rows.find((r) => r.step === "automerge.direct_merge_updated")?.extra?.own_files_hunk_shadow, { verdict: "keep", files: ["src/run-task.ts"] });
});

test("W1-T15577 criterion 4: the report pairs each shadow verdict with the review its refresh forced", () => {
  const refresh = (pr: string, head: string, verdict: string) =>
    ({ step: "automerge.direct_merge_updated", reason: "main_changed_own_files", pr_url: pr, prior_head_sha: head, own_files_hunk_shadow: { verdict } });
  const posted = (pr: string, head: string, state: string) => ({ step: "review.posted", pr_url: pr, head_sha: head, state });
  const report = ownFilesHunkShadowReport([
    posted("p1", "a", "failure"), refresh("p1", "a", "keep"), posted("p1", "a", "success"), { step: "review.posted", pr_url: "p1", head_sha: "b", state: "pending" },
    posted("p1", "b", "success"),
    refresh("p2", "c", "keep"), posted("p2", "d", "failure"),
    refresh("p3", "e", "refresh"), posted("p3", "f", "failure"),
    refresh("p4", "g", "keep"),
    { step: "automerge.direct_merge_updated", reason: "plan_pr_behind", pr_url: "p5", prior_head_sha: "h", own_files_hunk_shadow: { verdict: "keep" } },
    { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", pr_url: "p6", prior_head_sha: "i" },
    { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", pr_url: "p7", own_files_hunk_shadow: { verdict: "keep" } },
  ]);
  assert.deepEqual(report.pairs, [
    { prUrl: "p1", priorHead: "a", verdict: "keep", reReview: "success", reviewedHead: "b" },
    { prUrl: "p2", priorHead: "c", verdict: "keep", reReview: "failure", reviewedHead: "d" },
    { prUrl: "p3", priorHead: "e", verdict: "refresh", reReview: "failure", reviewedHead: "f" },
    { prUrl: "p4", priorHead: "g", verdict: "keep", reReview: "pending" },
  ]);
  assert.equal(report.keptThenFailed, 1, "only a keep whose forced re-review failed counts against enforcing");
});
