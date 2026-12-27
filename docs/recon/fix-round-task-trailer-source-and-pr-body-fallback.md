# Trace fix-round task-trailer sourcing and the PR-body fallback point

Fix-round task attribution belongs in harness commit-message construction.
The round knows its PR URL and can read that PR's body before committing saved
worker edits. The run-branch push leaf transports the resulting commit.

## Evidence snapshot

Source inspected at `5e930c10f1105c41f78c6b01bc71aa09f480df32` on December 27,
2026. HEAD and the local `origin/main` ref were equal (ahead/behind `0/0`);
this does not establish live remote freshness. The report path was absent from
`origin/main`, so none of its three marker proofs already passed. This report
changes no source code or runtime behavior.

## Worker report to harness commit

report-source: Provider output reaches WorkerResult.text and WorkerResult.blocks; workerTranscript in src/lib/worker.ts joins those fields, runFixRung in src/cli/commands/fix.ts passes the resulting report to harnessCommitForShellLessWorker in src/run-task.ts, and that helper resolves prTaskId before fixRoundCommitMessage constructs the message for commitWorkerEdits; git-push receives the resulting head, not the worker report.

The relevant stages at this snapshot are:

1. `WorkerResult` declares `text` and `blocks` in
   [worker.ts](../../src/lib/worker.ts#L372). The Claude stream handler collects
   assistant text blocks at line 5106 and handles the SDK result at line 5149;
   the returned result carries retained `text` and `blocks` at lines 5278–5279.
   The Codex adapter similarly returns parsed output at
   [worker-provider.ts:7964](../../src/lib/worker-provider.ts#L7964).
   `workerTranscript` at line 748 of `worker.ts`
   returns the text followed by the blocks, removing the final block only when it
   exactly duplicates the result text. It does not extract task IDs or read a PR.
2. `runFixRung` receives the bounded spawn result, accounts it as `fixResult`
   ([fix.ts](../../src/cli/commands/fix.ts#L6929)), and obtains `fixReport` with
   `workerTranscript(fixResult)` at line 7116. Its `harnessCommit` wrapper at line
   7080 forwards that report and the lazy `readPrTaskId` callback; the ordinary
   call is at line 7316. The additional direct harness-commit calls at lines
   7638, 7867 and 8585 also forward that same callback.
3. [harnessCommitForShellLessWorker](../../src/run-task.ts#L31159) first honors
   Git ownership and existing-round-commit guards. It reads the requested subject
   from `parseReport(input.report)?.commitMessage` and can use the supplied
   `derivedCommit` when no subject was reported. `anchoredCommitMessage` in
   [worker.ts](../../src/lib/worker.ts#L5684) reads only the subject, with the last
   anchored marker winning; it does not carry following trailer lines with it.
4. At `src/run-task.ts:31196`, the helper awaits `input.prTaskId` when it is a
   function, then calls `fixRoundCommitMessage` and adds assignment provenance.
   It refreshes the docs index when needed and passes the completed message to
   the scoped `commitWorkerEdits` implementation (or its injected commit seam).
   Task attribution is therefore decided before a new commit is written.
5. [fixRoundCommitMessage](../../src/run-task.ts#L6278) independently scans the
   report for anchored `Remudero-Task:` lines. With a resolved PR ID it emits that
   ID alone, overriding a different worker-reported ID and avoiding a duplicate
   exact trailer already in the subject. With no PR ID it retains report
   trailers; the separate build path can also supply `buildTaskId`. An absent PR
   ID therefore does **not** guarantee a trailer-free commit.

## Push boundary

push-boundary: gitPushRunBranch and gitPushRunBranchAsync in src/lib/git-push.ts enforce the live-write guard, expected local head, review holds and transport safeguards, then push Git refs through the hardened worktree execution path; their options contain no PR URL, PR body or body reader, so the run-branch leaf cannot currently read a PR body or choose its task trailer.

The shared `pushRunBranchSteps` implementation at
[git-push.ts:233](../../src/lib/git-push.ts#L233) checks `expectedHeadSha` against
local HEAD, rejects a forced destination push, and checks live review holds.
Ordinary pushes send HEAD to origin, optionally to an explicit destination and
with upstream setup. The separate force path derives a lease, checks for foreign
work and verifies the resulting remote ref. The default worktree executors run
the harness pre-push gate when configured; the asynchronous executor also handles
authentication retry. These are publication responsibilities, not report parsing.

The normal round calls `deps.push` after committing
([fix.ts:8638](../../src/cli/commands/fix.ts#L8638)). Production wiring routes
through `pushFixRound`/`pushFixRoundPrechecked`; `pushFixRound` invokes
`gitPushRunBranchAsync` at
[run-task.ts:10612](../../src/run-task.ts#L10612), preserving its own round lease
when a prior SHA is supplied. Moving trailer selection into that leaf would
require new PR-context inputs and would be too late for the existing commit
message. This finding concerns run-branch publication; the module also has an
empty-commit helper that accepts a caller-supplied message, without reading a PR.

## PR-body fallback and safeguards

pr-body-fallback: The existing fallback for a report that omits Remudero-Task is readPrTaskId in src/cli/commands/fix.ts, passed as prTaskId to the harness before commit-message construction; it prefers one distinct anchored body ID, consults pre-round branch history only when the body has no matching trailer, and returns undefined for conflicts or read failure; the optional-reader default belongs here, not in git-push, because this closure has opts.prUrl and host.fetchPrBodyViaGh.

The lazy reader at [fix.ts:7062](../../src/cli/commands/fix.ts#L7062) caches one
promise per round. It currently selects **only** `deps.fetchPrBody`; if omitted,
it returns `undefined` without trying either the host reader or Git history.
Otherwise it reads `opts.prUrl`. If the body contains no syntactically matching
trailer and `roundStartSha` exists, it reads
`git log --format=%B%x00 origin/main..<roundStartSha>` through the async worktree
Git helper. The upper bound excludes later worker commits and foreign HEAD
movement. Body or history read failure logs `fix.pr_task_id_unreadable` and
returns `undefined`; it does not assert that the body had no trailer.

The real body producer is
[fetchPrBodyViaGh](../../src/run-task.ts#L5579), which reads
`gh pr view <prUrl> --json body` and returns `view.body ?? ""`. Both inspected
production callers explicitly supply it: sweep wiring at
[sweep.ts:6730](../../src/lib/sweep.ts#L6730) and run-loop wiring at
[run-task-verb.ts:7955](../../src/cli/commands/run-task-verb.ts#L7955). Thus the
current body-precedence behavior has a production producer; the missing default
is an optional-dependency boundary, not evidence that these callers always miss
the body. The dependency is optional at `run-task-verb.ts:460`.

The later review-body read at
[fix.ts:8880](../../src/cli/commands/fix.ts#L8880) already selects
`deps.fetchPrBody ?? host.fetchPrBodyViaGh`. That is the available pattern for
providing a host default to the lazy task reader if such a behavior change is
authorized separately. The later review read itself cannot retroactively supply
the earlier commit message. No default is changed here.

`prOwnTaskId` at [fix.ts:2856](../../src/cli/commands/fix.ts#L2856) uses
`^Remudero-Task:[ \t]*(\S+)[ \t]*$` with multiline matching and distinct-ID sets:

| Input | Current result | Safeguard to preserve or establish before changing behavior |
| --- | --- | --- |
| Report omits a trailer; body has one distinct matching ID | Body ID becomes the new commit's trailer. Repeated identical body IDs count once. | Read the current round's PR URL and pass the result before message construction. |
| Report names another ID; body has one distinct ID | Body wins; the report ID is removed from the constructed message. | Keep PR attribution authoritative rather than treating a worker report as stronger evidence. |
| Body has no matching trailer | Consult only the branch history ending at round start, when available; exactly one distinct history ID wins. | Never infer an ID from a title, a synthetic repair task or a later worker commit. If neither source resolves, invent nothing and retain the existing report-trailer behavior. |
| Body has two distinct matching IDs | Return undefined; do not consult history to break the tie. | Preserve ambiguity; do not pick the first or last ID or describe this outcome as a verified absence. A conflicting report remains possible when no PR ID resolves. |
| History has conflicting IDs | Return undefined. | Do not select a convenient older commit or collapse conflicts into a claimed attribution. |
| Empty, indented, inline or multi-token trailer-like text | These forms do not match the anchored single-token parser and may permit history lookup. | Distinguish syntactic nonmatches from valid IDs when diagnosing malformed input; do not silently repair text into a different task ID. |
| A matching single token names no real task | The parser still accepts it; it does not validate catalog membership or canonical ID shape. | Resolve attribution against the appropriate task source before claiming that syntax alone establishes valid merge credit; avoid imposing a new ID-format whitelist. |
| Reader omitted or read throws | Omission returns undefined immediately; a throw logs an unreadable reason and returns undefined. | Keep unavailable evidence distinct from confirmed absence in diagnostics; a new host default needs coverage for omission, success and failure through the actual round. |

Review uses a related but different policy:
[acceptanceAuthorTimeCheck](../../src/lib/review.ts#L10585) reads
`extractTaskTrailerId`, re-exported from `untasked-review.ts`, whose parser is
last-wins. [resolvePlanCriteriaAtHead](../../src/lib/review.ts#L10748) uses that
ID to load acceptance from the named task at the reviewed head. These checks do
not make `prOwnTaskId` validate task existence or resolve its conflicts. A future
fallback change must not silently replace the commit resolver's distinct-ID
policy with the review parser's last-wins policy.

## Existing test evidence and its limits

[fix-rounds-carry-the-prs-own-remudero-task-trailer.test.ts](../../test/worker/run-task/fix-rounds-carry-the-prs-own-remudero-task-trailer.test.ts)
tests missing report trailers, body/history precedence, conflicting IDs,
worker/PR disagreement, deduplication and creation of a new commit without
amending the prior tip. Its commit fixture supplies `prTaskId` directly, while
parser cases call `prOwnTaskId` directly. Passing this file establishes those
behaviors, not execution of the lazy body reader or the omitted-dependency host
fallback. Evidence for any future default change must drive the actual round
with the dependency omitted and the host reader producing the value, exercise
read failure, and observe the resulting commit message and preserved push head.
