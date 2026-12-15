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

## Scope verdict

**Yes: `src/cli/commands/review.ts` must join the owning repair's declared files when
that repair claims cross-process pending-owner lifecycle correctness through `rmd review`.**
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

This list is a proposed minimum for the pending-owner repair, not a reconstruction of
an unavailable task declaration. Neither the originating record nor a proposal declaring
its complete files list is present under `plan/` in this checkout. The W1-T15111 labels
in source/tests establish the neighboring fix-dispatch repair, not the missing task's
identity or declared scope. An exact files-list amendment requires that declaration;
this recon neither invents it nor authorizes source changes.
