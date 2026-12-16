# Recon the saved open-prs-rest producer and cache delta before any scope amendment is drafted

The sweep uses GitHub's changed-file list to decide whether a filing can enter the plan review lane.

## Head

The pinned head is `886b76aae5fd2bc0b36758c07377e3a12d39980e` (2026-12-01), a merge of main into `run-W1-T15331-1796054425533`. The fetched `refs/pull/21372/head` points to `f492fea741bb379963f94bff692e4429381a6081`, a descendant of the pinned head. GitHub reports that PR #21372 merged on 2026-12-02 as `485008d2391788b3f024648ac09c87d671a361dd`. [Pinned commit](https://github.com/craigoley/remudero/commit/886b76aae5fd2bc0b36758c07377e3a12d39980e), [PR #21372](https://github.com/craigoley/remudero/pull/21372)

The fetched `origin/main` was `a22d02476360aacd204a0a6e642c1e3bd8744de9`, one commit ahead of the worker checkout. The direct tree diff from fetched main to the pinned head has ten hunks, 14 insertions and 68 deletions. The file blobs are `340c0696083f5e2f90da4aacfd5db68ede3f1453` on fetched main and `35af404268a11ffe2f3f6cd02bdba559a7f4cf7b` at the pinned head. The pinned head, its first parent and its main-side parent (`a0366d420e480c7400c91637179c35a73fe5eb12`) all have the latter blob. The main-side parent is also the merge base with fetched main, so the branch-only diff of this file has zero hunks. The direct diff shows what taking the older file today would undo.

```sh
git diff a22d02476360aacd204a0a6e642c1e3bd8744de9 886b76aae5fd2bc0b36758c07377e3a12d39980e -- src/lib/open-prs-rest.ts
git diff a22d02476360aacd204a0a6e642c1e3bd8744de9...886b76aae5fd2bc0b36758c07377e3a12d39980e -- src/lib/open-prs-rest.ts
```

<details>
<summary>Direct diff against fetched main</summary>

```diff
diff --git a/src/lib/open-prs-rest.ts b/src/lib/open-prs-rest.ts
index 340c069608..35af404268 100644
--- a/src/lib/open-prs-rest.ts
+++ b/src/lib/open-prs-rest.ts
@@ -15,7 +15,6 @@ import type { WorkflowRunJobObservation, WorkflowRunObservation } from "./workfl
 // W1-T2384: import from the leaf; even a type import from sweep.js closes a cycle. See supersession.ts.
 import type { SupersessionVerdict } from "./supersession.js";
 import { withGhBudgetReading, type GhBudgetReading } from "./github-transport.js";
-import { INLINE_NOTE_MARKER_PREFIX } from "./review-inline-notes.js";
 export {
   createGhCallPacer,
   DEFAULT_GH_PACE_FLOOR_FRACTION,
@@ -92,40 +91,9 @@ export function runGhReadSteps<R>(steps: GhReadSteps<R>): R {
 }

 /** Check-runs for a head SHA. GitHub can return multiple same-name runs on this endpoint,
- *  including runs whose start timestamps are identical. Consumers must select the latest id.
- *  With no filter GitHub lists only each check's newest run; `allAttempts` asks for every attempt
- *  (W1-T14053), and `page` names a later page of that listing. */
-export function checkRunsRestArgs(owner: string, repo: string, sha: string,
-  opts: { allAttempts?: boolean; page?: number } = {}): string[] {
-  const filter = opts.allAttempts === true ? "&filter=all" : "";
-  const page = opts.page !== undefined && opts.page > 1 ? `&page=${opts.page}` : "";
-  return ["api", `repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100${filter}${page}`];
-}
-
-/**
- * W1-T14053 — `read` with this head's default check-runs request answered from EVERY attempt, page by page; every
- * other request passes through unchanged. A rollup reader driven by it keeps every older attempt of a check that
- * a later run superseded, which the default newest-only listing drops. A listing shorter than its `total_count`
- * throws: a partial set of attempts is unreadable, never a rollup.
- */
-export function readingEveryCheckRunAttempt<O>(owner: string, repo: string, sha: string,
-  read: (args: string[], readOpts?: O) => unknown): (args: string[], readOpts?: O) => Promise<unknown> {
-  const newestOnly = checkRunsRestArgs(owner, repo, sha)[1];
-  return async (args, readOpts) => {
-    if (args.length !== 2 || args[1] !== newestOnly) return read(args, readOpts);
-    const runs: RestCheckRun[] = [];
-    // GitHub's own total_count ends the listing; an empty page before it means a short listing, never a rollup.
-    for (let page = 1; ; page += 1) {
-      const listing = await read(checkRunsRestArgs(owner, repo, sha, { allAttempts: true, page }), readOpts) as
-        { total_count?: number; check_runs?: RestCheckRun[] } | undefined;
-      const batch = listing?.check_runs ?? [];
-      runs.push(...batch);
-      const total = listing?.total_count;
-      if (typeof total !== "number" || runs.length >= total) return { total_count: total ?? runs.length, check_runs: runs };
-      if (batch.length === 0) break;
-    }
-    throw new Error(`check-run attempts for ${sha}: read ${runs.length}, fewer than GitHub's total_count`);
-  };
+ *  including runs whose start timestamps are identical. Consumers must select the latest id. */
+export function checkRunsRestArgs(owner: string, repo: string, sha: string): string[] {
+  return ["api", `repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`];
 }

 /** The COMBINED commit status for a head SHA — where `remudero-review` (a commit status, not a
@@ -395,8 +363,6 @@ export interface ChangedHeadEntry {
 export interface HeadReadCounts {
   head_reads_made: number;
   head_reads_skipped: number;
-  /** W1-T15494: open PR heads in the newest list read (never summed); absent when no list was read. */
-  heads_in_view?: number;
   /** Why this sweep's skips were off, when they were: a failed ls-remote, or no recent delivery. */
   head_reads_unguarded?: string;
 }
@@ -503,11 +469,6 @@ export function createHeadReadGate(): HeadReadGate {
   };
 }

-/** One read's counts with the heads its open-PR list named; a list that was not read (`undefined`) is not zero heads. */
-export function withHeadsInView(counts: HeadReadCounts, prs: readonly Pick<OpenPrRest, "headRefOid">[] | undefined): HeadReadCounts {
-  return prs === undefined ? counts : { ...counts, heads_in_view: new Set(prs.map((pr) => pr.headRefOid)).size };
-}
-
 /** `state/github-head-reads.json`: the head-read counts since `sweep.summary` last took them. */
 export function headReadCountsPath(stateDir: string): string {
   return join(stateDir, "github-head-reads.json");
@@ -527,11 +488,9 @@ function readHeadReadCounts(path: string): HeadReadCounts | undefined {
 /** Adds one sweep's counts to the kept total. Observe-only: a failed write loses only these counts. */
 export function recordHeadReadCounts(stateDir: string, add: HeadReadCounts): void {
   const prior = readHeadReadCounts(headReadCountsPath(stateDir));
-  const inView = add.heads_in_view ?? prior?.heads_in_view;
   const next: HeadReadCounts = {
     head_reads_made: (prior?.head_reads_made ?? 0) + add.head_reads_made,
     head_reads_skipped: (prior?.head_reads_skipped ?? 0) + add.head_reads_skipped,
-    ...(inView === undefined ? {} : { heads_in_view: inView }),
     // The newest reason, else the one already kept: a later guarded tick never erases an ls-remote failure before it is reported.
     ...((add.head_reads_unguarded ?? prior?.head_reads_unguarded) !== undefined
       ? { head_reads_unguarded: add.head_reads_unguarded ?? prior?.head_reads_unguarded } : {}),
@@ -1175,10 +1134,7 @@ export function classifyScannerBlocker(
     return ambiguousScanner("unreadable", "review comment listing was not a complete page");
   }
   const threads = comments as RestReviewComment[];
-  // W1-T15992: a bot's inline review note (it opens with the note marker) is advice on the diff, never a scanner thread.
-  const reviewNote = (c: RestReviewComment) => (c.user ? c.user.type : undefined) === "Bot" &&
-    typeof c.body === "string" && c.body.startsWith(INLINE_NOTE_MARKER_PREFIX);
-  const foreign = threads.filter((c) => (c.user ? c.user.login : undefined) !== CODE_SCANNING_BOT_LOGIN && !reviewNote(c));
+  const foreign = threads.filter((c) => (c.user ? c.user.login : undefined) !== CODE_SCANNING_BOT_LOGIN);
   const humans = foreign.filter((c) => (c.user ? c.user.type : undefined) !== "Bot");
   if (humans.length > 0) {
     return ambiguousScanner("human-thread", `${humans.length} review comment(s) not authored by a bot`);
@@ -1223,9 +1179,7 @@ export function classifyScannerBlocker(
     return ambiguousScanner("stale", `the PR head moved between the listing and the merge-fact read`);
   }
   const alertNumber = alert.number;
-  // Only the code-scanning bot's own unmarked thread is evidence: a review note may quote the alert URL.
-  const scannerThreads = threads.filter((c) => (c.user ? c.user.login : undefined) === CODE_SCANNING_BOT_LOGIN && !reviewNote(c));
-  if (!scannerThreads.some((c) => threadCitesAlert(c, alertNumber))) {
+  if (!threads.some((c) => threadCitesAlert(c, alertNumber))) {
     return ambiguousScanner("unthreaded", `no code-scanning review thread cites alert #${alertNumber}`);
   }
   return {
@@ -1880,9 +1834,6 @@ export function prFilesRestArgs(owner: string, repo: string, prNumber: number):
  *  service's payload and a missing key must degrade rather than throw. */
 interface RestPrFile {
   filename?: string;
-  /** A renamed file's source path (W1-T15331 C4). */
-  previous_filename?: unknown;
-  status?: unknown;
   additions?: number;
   deletions?: number;
   patch?: string;
@@ -2128,22 +2079,18 @@ export function* hydratePlanFilingFilesSteps(
     }
     const paths: string[] = [];
     let malformed = false;
-    const wellFormed = (path: unknown): path is string =>
-      typeof path === "string" && path.length > 0 && path.length <= 1_024 && !/[\0\r\n]/.test(path);
     for (const value of raw) {
-      const file = value && typeof value === "object" ? (value as RestPrFile) : undefined;
-      // Both sides of a rename belong to the review scope. A reported rename without its source is unreadable.
-      if (file === undefined || !wellFormed(file.filename)) {
-        malformed = true;
-        break;
-      }
-      const previous = file.previous_filename;
-      if ((file.status === "renamed" || previous !== undefined) && !wellFormed(previous)) {
+      const filename = value && typeof value === "object" ? (value as RestPrFile).filename : undefined;
+      if (
+        typeof filename !== "string" ||
+        filename.length === 0 ||
+        filename.length > 1_024 ||
+        /[\0\r\n]/.test(filename)
+      ) {
         malformed = true;
         break;
       }
-      paths.push(file.filename);
-      if (previous !== undefined && !paths.includes(previous)) paths.push(previous);
+      paths.push(filename);
     }
     if (malformed) {
       out.set(candidate.number, { state: "unreadable", reason: "malformed" });
@@ -2482,8 +2429,7 @@ export function fetchReviewReuseReachFacts(
   return runGhReadSteps(reviewReuseReachFactsSteps(owner, repo, reviewedMergeBaseSha, currentMergeBaseSha, headSha, fetch));
 }

-/** The reads behind {@link fetchReviewReuseReachFacts}, for a caller that drives them with an async reader. */
-export function* reviewReuseReachFactsSteps(
+function* reviewReuseReachFactsSteps(
   owner: string,
   repo: string,
   reviewedMergeBaseSha: string,
```

</details>

## Hunks

| Direct diff hunk (main → pinned) | Exported symbol | Difference at the pinned head |
| --- | --- | --- |
| `-15,7 +15,6` | `classifyScannerBlocker` | Its inline review note marker import is absent. |
| `-92,40 +91,9` | `checkRunsRestArgs`, `readingEveryCheckRunAttempt` | The request supports the default listing only. The helper that pages through all attempts is absent. |
| `-395,8 +363,6` | `HeadReadCounts` | The shape lacks `heads_in_view`. |
| `-503,11 +469,6` | `withHeadsInView` | The helper that counts distinct heads in the latest successful list is absent. |
| `-527,11 +488,9` | `recordHeadReadCounts` | The persisted counters omit the latest heads-in-view value. This is the head-read telemetry store. |
| `-1175,10 +1134,7` | `classifyScannerBlocker` | The foreign-thread filter includes marked inline review notes. |
| `-1223,9 +1179,7` | `classifyScannerBlocker` | Alert citation lookup checks all threads. Main limits it to the scanner bot's unmarked threads. |
| `-1880,9 +1834,6` | `hydratePlanFilingFilesSteps` | Its internal REST row type lacks `status` and `previous_filename`. |
| `-2128,22 +2079,18` | `hydratePlanFilingFilesSteps` | The producer validates and caches only `filename`. Main also validates and adds the source path and rejects a rename missing that path. |
| `-2482,8 +2429,7` | `reviewReuseReachFactsSteps` | The generator is private. Main exports it for the async reader. |

The two filing-path hunks reached the PR later, starting at `7a08d7df35` and with explicit malformed-path handling in `56fc62b60a`. The other hunks come from later main changes in #21654 (scanner threads), #21905 (heads in view), #22135 (all check attempts), and #22265 (async review reuse). The durable filing cache exports `createPlanFilingFileCache` and `loadPlanFilingFileCache`, as well as its schema and exact-head key, are unchanged in the direct diff. Persistence was already present at the pinned head via W1-T12236. [Cache landing](https://github.com/craigoley/remudero/pull/18312), [Rename producer change](https://github.com/craigoley/remudero/commit/7a08d7df35)

## Overlap with landed criteria

| W1-T15331 criterion | Landed behavior | Relationship to the pinned file |
| --- | --- | --- |
| C1 | In `src/lib/review.ts`, `judgeReview` classifies the filing diff using decoded Git-quoted paths and judges the filing record when its own build proofs are still to be built. | Same plan-only decision downstream. The Git diff parser and proof exemption are outside the REST file. |
| C2 | In `src/lib/review.ts`, `judgeReview` reports the plan lint refusal even when a separate structural refusal also applies. | No REST hunk supplies or formats these reasons. |
| C3 | In `src/lib/sweep.ts`, the exact-head admission path deduplicates a pending review and uses the plan review budget. An unread head diff has its own reading and emits `sweep.plan_lane_diff_unread`. The emitter receipt still matters to lane choice. | The lane consumes file classification evidence. The deduplication, review charge and unread head-diff path live in sweep. |
| C4 | In `src/lib/open-prs-rest.ts`, `hydratePlanFilingFilesSteps` includes both sides of a GitHub rename for the mixed-diff invariant. A code-to-plan rename still changes a non-plan path. | Direct overlap with the two filing-path hunks. They are present in the landed commit and absent from the pinned head. |

The cache still has an upgrade edge after C4. The production tick worker loads the kept store, passes it to `openPrViewSteps`, then retains open PR entries and saves. Schema 1 accepts the warm path list produced before C4. `hydratePlanFilingFilesSteps` returns an exact-head hit before asking GitHub for files, so an old destination-only list can reach classification for a still-open PR whose head has held steady.

A local replay loaded the historical module at the pinned head and fed its hydrator a GitHub REST-shaped rename from `src/lib/moved.ts` to `plan/notes/moved.ts`. Its real store wrote the destination-only list. The current loader and hydrator returned that list as a complete hit without a REST call. A cold read of the same REST row returned both paths. The replay establishes the upgrade behavior. It does not measure how many such entries survive on a running host.

## Declaration cost

The committed public plan at the fetched main SHA loaded through `loadPlanAtRef` with 5,621 tasks. Counting exact members of parsed `files` arrays gave 42 declarations of `src/lib/open-prs-rest.ts` (40 marked merged, one blocked, one queued). The same query found 668 declarations of `src/lib/sweep.ts` as a control. The cache-restart suite named below had four declarations, one shared with the REST file, so adding the source to a scope that already declares just that suite would add 41 distinct historical overlap peers in this public snapshot. These are potential file-overlap pairs before eligibility, observed scopes and lane packing. The sole queued REST declarer, W1-T2268, has a merged implementation with an exact task trailer and matching branch on #2895. The count therefore supplies zero outstanding auto-dispatch peers from this public-plan path census. It excludes other catalogs and live observed scopes. [W1-T2268 implementation](https://github.com/craigoley/remudero/pull/2895)

Declaring the source costs one additional `files` entry. With the recommended task's title slug, the installed Rule 19 counter increases from one file-derived concern to two when the source is added to the existing cache-restart suite: `a-restart-reads-each-open-pull-request-once-before-the-first-review` and `open-prs-rest`. That span blocks below high risk. The full Rule 19 check also reads acceptance text. The scope guard needs an explicit source declaration for a source change. A filing can declare it in the new implementation record while keeping the filing diff itself within plan scope.

## Recommendation

File **Invalidate pre-rename plan-filing file cache entries on upgrade** as a new implementation task declaring `src/lib/open-prs-rest.ts` and `test/sweep/a-restart-reads-each-open-pull-request-once-before-the-first-review.test.ts`. Prove that a store written before C4 forces a bounded REST reread and that a store written after the fix still serves a complete exact-head hit across restart. Preserve the landed rename parser and the existing review-lane behavior.
