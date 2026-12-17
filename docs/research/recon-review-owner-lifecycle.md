# Cross-process review-owner lifecycle recon

An owner process can outlive the review whose pending claim it published; process liveness alone cannot establish review liveness.

Evidence below is from the dispatched checkout at
`b03bfbff9c38a5c973487e0b12c1c93c3639d47c`. Line references describe that snapshot,
and symbol names identify the evidence when lines move. This document changes no runtime behavior.

## Defect evidence

**Defect: cross-process review ownership confuses the lifetime of the owner process with
the lifetime of its review run.** A daemon may finish a review and remain alive. A child
cannot read the daemon's in-memory run map, so interpreting its live PID as a live review
can preserve an ended pending claim. Conversely, consulting only a child's local map
would incorrectly release a review still running in the daemon.

The production data path and the boundaries of the existing repair are:

1. `src/cli/commands/review.ts:3995` registers the command's run with
   `holdReviewRunLive`. The map and reference-counted release are local to one process
   (`src/lib/review.ts:14268`, `holdReviewRunLive` at line 14272).
   `reviewOwnerOrphaned` at lines 14295–14310 checks that map only for this process's own
   PID. For another PID it checks process survival. It also requires same-host identity
   and 30 minutes of ledger silence. That is an orphan heuristic, not a cross-process
   observation of review completion.
2. The command acquires a durable head hold before publishing its claim
   (`src/cli/commands/review.ts:4466`). `holdReviewOfHead`
   (`src/lib/sweep.ts:8152`) delegates to `holdReviewHead`
   (`src/lib/review.ts:14423`). The shared record identifies the PR, head, run, process
   start ticks and container generation. The outer command releases it on return or
   throw (`src/cli/commands/review.ts:3888–3895`); the inner `runReview` also holds it
   independently at line 1846. Nested ownership therefore matters.
3. `postReviewPending` is the material producer of the durable claim, not a fixture:
   `src/lib/review.ts:16559–16580` appends `review.pending_posted`, the run and head,
   owner PID/start time, and `head_hold: true` when this run has a shared hold. It preserves
   an explicit false marker for a requeue-only announcement. Releasing the final hold
   marks its record ended before unlinking it (lines 14443–14473); the reader skips
   ended records and validates process generation/start identity (lines 14496–14532).
   A kernel-denied unlink can consequently leave a file without leaving a live review.
4. The fix-dispatch reader already consumes this lifecycle evidence:
   `src/lib/sweep.ts:8247–8248` reads shared holders, and `readReviewAtFixDispatch`
   at lines 8256–8286 checks those holders before discarding boolean-marked claim rows
   from the legacy PID fallback. The historical defect is repaired on this path.
5. Pending takeover is a separate reader. `pendingReviewStatusRecord`
   (`src/lib/review.ts:14249–14260`) retains owner identity but drops the `head_hold`
   marker. `assessPendingReviewOwner` at lines 14372–14387 assesses process identity.
   `postReviewPending` uses that assessment, orphan detection and heartbeat/TTL rules
   both for its ledger candidate (lines 16426–16473) and for the writer of GitHub's
   live pending status (lines 16486–16508). Those branches do not read shared head
   holds. Fix-dispatch's lifecycle repair alone therefore does not make pending takeover
   use the same lifecycle definition.

This is not evidence that every ended review is stuck, nor that it is stuck forever.
Settling rows clear ledger candidates (`src/lib/review.ts:16409–16425`), terminal verdicts
prevent pending regression, and heartbeat expiry, TTL expiry or a proven-dead owner can
permit takeover. The gap concerns the ownership evidence used when those other remedies
have not released a candidate. A repair must retain their distinct meanings rather than
equating every pending status with a running reviewer.

The CLI is another admission boundary. `readBoundPendingClaimStatus`
(`src/cli/commands/review.ts:216–228`) verifies the live status ID against the newest
history entry. Its production caller at lines 4477–4502 reads claim/settlement rows and
supplies the verified combined status to `postReviewPending`. A failed binding stops
before the takeover publisher runs. After publication refusal,
`pendingClaimHeldByAnotherRun` at lines 201–213 interprets another reviewer's ownership
and its latest settling row. Lines 4522–4527 then stand down before materialization.
This is the **one-live-review-owner invariant**: a retry must not run over a rival that
won publication, including the interval before that rival's ledger append.

Existing behavioral evidence, read for this recon:

- `test/sweep/a-fix-child-sees-a-review-live-in-any-process-before-it-dispatches.test.ts:104`
  exercises a real child holding a review; line 443 exercises a released hold while its
  process remains alive, a dead holder, PID reuse and generation changes. Line 495
  covers denied removal. These prove the fix-dispatch surface, not CLI takeover.
- `test/a-re-run-review-takes-over-a-dead-owners-pending.test.ts:53` exercises young
  proven-dead takeover. Its remaining cases preserve active/unknown-owner holds,
  unreadable-age holds and default assessment of a process that actually exited.
- `test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts:374`
  checks that the command returns another reviewer's claim refusal. Lines 555 and 577
  drive the real pending publisher through the CLI: a completed foreign hold can allow
  review, while a changed or unreadable status-history binding prevents publication.
- `test/review/a-review-that-fails-to-start-is-retried-and-does-not-stay-pending.test.ts:27`
  records the production start-failure shape in which the daemon survived its review.
  Its tests distinguish retrying a failed start from trampling a newer claim.

## Authoritative records

Retrieved on 2026-12-17 through the authenticated GitHub connection. The authoritative
filing source is `craigoley/remudero-ops`, pinned to main commit
`c06e9c9d69852e60c5d5b3bf9f98e4a137c3ce67`; the recursive tree read was complete
(`truncated: false`). Both task records below were read at that same pin.

- Recon: **W1-T15675**, [authoritative recon record](https://github.com/craigoley/remudero-ops/blob/c06e9c9d69852e60c5d5b3bf9f98e4a137c3ce67/plan/tasks.d/W1-T15675-recon-name-the-cross-process-review-owner-lifecycle-defect-and-rule-whet.yaml).
  Its originating follow-up explicitly identifies **W1-T15005** and core PR #21047.
  This establishes the owning task directly, rather than inferring it from nearby
  W1-T15111 source labels. The recon itself landed in
  [core PR #22363](https://github.com/craigoley/remudero/pull/22363), merge commit
  `6ebc77eef17dcdde8d10bfbd80b0b82207dde78b`; GitHub reports it merged on 2026-12-15.
- Owning repair: **W1-T15005**, [authoritative owning task record](https://github.com/craigoley/remudero-ops/blob/c06e9c9d69852e60c5d5b3bf9f98e4a137c3ce67/plan/tasks.d/W1-T15005-the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.yaml).
  Its complete declared `files:` list, in record order, is:

```text
src/lib/sweep.ts
src/lib/board.ts
test/console-api/board/the-console-shows-a-fix-waiting-on-a-review.test.ts
test/sweep/the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.test.ts
src/cli/commands/review.ts
src/lib/run-child.ts
src/lib/ledger.ts
```

## Final scope ruling

**Yes: `src/cli/commands/review.ts` is already in W1-T15005's declared files.**
The declaration above settles membership. The
[scope amendment in ops PR #1225](https://github.com/craigoley/remudero-ops/commit/c63cf3f2f343094a90fd957fb2cdf5f0a8bcd9b7)
added that exact path on 2026-11-27, explaining that the command must hold the
review-worker lock before publishing its pending claim. The commit's patch adds
the path to `files:`; it is not merely a mention in explanatory prose.
Consequently, the originating request to add this path needs no further scope
amendment. [Core PR #21047](https://github.com/craigoley/remudero/pull/21047)
names W1-T15005 in its task trailer; GitHub reports it merged on 2026-11-29 as
`bf0099b7f7d29792b5db98425148a8837e7d2d37`.

This rules on declared scope, not completion of a separate pending-takeover repair.
In particular, W1-T15005's full declaration does not list `src/lib/review.ts` or
the CLI regression suite proposed below. That proposal cannot authorize edits to
those files. The earlier absence of an owning record from this core checkout
was a lookup limitation, not evidence that the authoritative declaration omitted
the CLI command.

## Scope verdict (technical recommendation from the original recon)

The original technical recommendation was to include `src/cli/commands/review.ts`
in a repair claiming cross-process pending-owner lifecycle correctness through `rmd review`.
That file owns acquisition/release around setup, the bound-status prerequisite and the
refusal-to-stand-down decision. A library-only or fix-dispatch-only change cannot establish
that all three command boundaries obey the repaired lifecycle. The existing CLI tests
also demonstrate why a symbol-only caller sweep is insufficient: publication can be
skipped before the library executes, and a refusal can be interpreted after it returns.

The minimal proposed source-and-regression scope for that pending-owner repair is:

```text
src/lib/review.ts
src/cli/commands/review.ts
test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts
```

Use the existing CLI suite to exercise both the ledger and GitHub-status ownership
branches with a real other-process hold that ends while its process survives. Preserve
the live-holder, nested-hold, dead-owner, unknown-owner and status-history-race controls.
The shared hold primitives already exist; `src/lib/sweep.ts` need not join solely to
reimplement them. Existing fix-dispatch tests remain preservation checks.

This list remains a proposed minimum for a pending-owner repair, not W1-T15005's
declared files. The authoritative records and final ruling above supersede the
original recon's unresolved task identity and scope-membership question. The defect
evidence retains its explicitly named historical snapshot; this retrieval does not
claim to remeasure current runtime behavior or authorize source changes.

## Recovered declaration and amendment

Original declaration files: W1-T15005, “The fix lane waits while a review of the PR's current head is in flight, so a review is never superseded mid-run”, originally declared exactly:

```text
src/lib/sweep.ts
test/sweep/the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.test.ts
```

Source: the `files:` block in the [original ops declaration, lines 13–15](https://github.com/craigoley/remudero-ops/blob/81b4b009a65a9a61476d75b06e13b7c8c2390891/plan/tasks.d/W1-T15005-the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.yaml#L13-L15),
filed November 26, 2026 in ops PR #1027. This is a historical declaration read,
not an inference from the implementation's changed files.

The provenance chain identifies W1-T15005 rather than guessing from test labels:
the [W1-T15675 recon record](https://github.com/craigoley/remudero-ops/blob/db6075159d4066b8cc545bfb08789edf5dd1d049/plan/tasks.d/W1-T15675-recon-name-the-cross-process-review-owner-lifecycle-defect-and-rule-whet.yaml)
traces the CLI scope request to [public PR #21047](https://github.com/craigoley/remudero/pull/21047)
at `198c86322327b6ef867cf121956eea7d1e0ff333`. Reading that commit locally
confirms the parent-side `decideReviewInFlight` / `detachFixDispatch` change in
`src/lib/sweep.ts` and its fix-lane regression. The PR API confirms #21047 merged
on November 29 at `bf0099b7f7d29792b5db98425148a8837e7d2d37`; its body carries
`Remudero-Task: W1-T15005`. The later recon landed in public commit
`6ebc77eef17dcdde8d10bfbd80b0b82207dde78b` (#22363).

Scope amendment comparison: the November 27 CLI addition is confirmed by the declaration history; the three-file pending-takeover minimum above remains a recommendation.

The same ops shard's history establishes these successive scope changes:

| Date / pinned ops commit | Declared addition | Relation to the proposed minimum |
| --- | --- | --- |
| November 26, [e6707e3da3ad12d1335dcbfd0d82b47bb0ecf394](https://github.com/craigoley/remudero-ops/commit/e6707e3da3ad12d1335dcbfd0d82b47bb0ecf394) (#1033) | `src/lib/board.ts`; `test/console-api/board/the-console-shows-a-fix-waiting-on-a-review.test.ts` | Board visibility scope, outside the proposed takeover minimum. |
| November 27, [c63cf3f2f343094a90fd957fb2cdf5f0a8bcd9b7](https://github.com/craigoley/remudero-ops/commit/c63cf3f2f343094a90fd957fb2cdf5f0a8bcd9b7) (#1225) | `src/cli/commands/review.ts` | Confirms the CLI path already joined the originating task. |
| November 28, [f3ba37dde0931c198e947d0d9d31c04111752d93](https://github.com/craigoley/remudero-ops/commit/f3ba37dde0931c198e947d0d9d31c04111752d93) (#1385) | `src/lib/run-child.ts` | Re-check after child admission, outside the proposed takeover minimum. |
| November 29, [67cbeeb72908e6cf0081d37dfb356095c89847e8](https://github.com/craigoley/remudero-ops/commit/67cbeeb72908e6cf0081d37dfb356095c89847e8) (#1582) | `src/lib/ledger.ts` | Preserve the deferral step across rotation; outside the proposed takeover minimum. |

The November 27 amendment's `note:` specifically addresses daemon on-demand reviews
posting under the daemon PID before taking their review-worker lock. It authorizes
the CLI to take that lock before posting the pending claim. That confirms an actual
scope amendment for the originating fix-dispatch behavior, rather than merely a request
to amend it. It does not authorize every later change to pending ownership.

The [recovered current declaration](https://github.com/craigoley/remudero-ops/blob/db6075159d4066b8cc545bfb08789edf5dd1d049/plan/tasks.d/W1-T15005-the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.yaml)
(blob `3dd3c21b8b7a9e97552e515f7361657d1d9b547f`) declares exactly these seven
paths, in this order:

```text
src/lib/sweep.ts
src/lib/board.ts
test/console-api/board/the-console-shows-a-fix-waiting-on-a-review.test.ts
test/sweep/the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.test.ts
src/cli/commands/review.ts
src/lib/run-child.ts
src/lib/ledger.ts
```

Only `src/cli/commands/review.ts` overlaps the proposed three-file takeover minimum.
Neither `src/lib/review.ts` nor
`test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts`
is declared by W1-T15005. Its original sweep source and regression remain part of
that task's scope even though the proposed takeover minimum omits them.
The [W1-T15111 declaration](https://github.com/craigoley/remudero-ops/blob/db6075159d4066b8cc545bfb08789edf5dd1d049/plan/tasks.d/W1-T15111-a-fix-child-sees-a-review-live-in-any-process-before-it-dispatches.yaml)
separately declares `src/lib/sweep.ts`, `src/run-task.ts`, `src/lib/review.ts` and
the cross-process fix-child suite. That neighboring task supplies no authorization
for the recommended pending-takeover regression either.

These catalog reads are pinned to ops commit
`db6075159d4066b8cc545bfb08789edf5dd1d049` and its path history, inspected on
December 17, 2026. The original defect evidence above remains tied to its stated
public snapshot; this recovery changes the scope finding, not that snapshot's line
references or runtime behavior. The earlier absence finding concerned public `plan/`,
whereas the recovered authoritative declaration is in the ops catalog. No task scope
is amended by this document.
