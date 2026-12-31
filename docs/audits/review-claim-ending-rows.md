# Review claims that throw before an ending row

A successful GitHub pending post can outlive a rejected claim call: ownership reaches the review callers only after the claim's ledger appends finish.

## Evidence boundary

This is a static control-flow audit of HEAD `1e56aa5f5e1f9a9d69170989d0ed3e42ed4a7d2f`.
All file and line citations below refer to that tree. The inspected `origin/main`,
`b5b0d698de8925d787dcbfd59b35d4bffa3f48a3`, is one commit ahead; its change in
`src/lib/sweep.ts` concerns conflict-repair scope, not these claim paths. This
record is absent there: `git show origin/main:docs/audits/review-claim-ending-rows.md`
exits 128, while the control `git show origin/main:docs/audits/README.md` succeeds.
None of the five text proofs for this record already passes on that main.

No fault-injection tests or live-ledger frequency measurements were run. A
confirmed gap here means an exception has a production source and the inspected
path does not guarantee its ending row, not that an incident was observed.
`review.run_threw` is an ending row without a verdict or a GitHub status update
(`src/cli/commands/review.ts:5807`, `:5827`). Other rows can also settle a claim:
`src/lib/review.ts:15384` and `src/lib/sweep.ts:8461` include `review.stood_down`,
`review.post_refused`, and others. Absence of `review.run_threw` alone does not
establish that a claim remains live forever.

## From GitHub publication to the claim result

The raw poster is `postReviewStatus` (`src/lib/review.ts:13278`): it POSTs a commit
status at `:13292`, with the review context at `:13294`, and awaits the GitHub
process at `:13315`. This is a commit status, not a check run.
`postReviewPending` calls `postReviewStatusGuarded` at `:15868`; that function
awaits `publishReviewStatusLocked` at `:14442`, which awaits `postRenewingOnce` at
`:14947`. The latter awaits the raw poster at `:8916`.

The following inventory includes the nested return path and both claim ledger
appends. For every escaping rejection in this interval, the awaiting caller has
not yet assigned its claim flag. Neither review catch therefore guarantees a
`review.run_threw` row for this post, and the sweep requeue has no such catch.

| Statement and source | Can a production failure escape after publication? | Does `review.run_threw` follow it? |
| --- | --- | --- |
| Raw `await post(status)` (`src/lib/review.ts:8916`), reached through `await postRenewingOnce(...)` (`:14947`) | The GitHub process can fail or be cancelled after GitHub accepted a request. That is ambiguous publication, not an acknowledged successful return. Abort guards in the error path (`:13318`, `:8922`, `:8930`, `:14959`) rethrow cancellation. A non-abort post failure normally becomes `review.post_failed` (`:14965`); that append can itself throw. | No guaranteed ending row. The caller receives either a rejection or `posted: false`, not confirmation of ownership. |
| Post-success publisher calculations (`src/lib/review.ts:14984` through `:15048`) | For this claim producer, no retry-identity append, promise-source append, or escalation runs: `postReviewPending` supplies a review-in-progress description (`:15858` through `:15863`), no verdict, no plan-lint retry, and no escalation callback. Array scans and description checks on the locally produced values add no external operation that can fail here. | No ending-row handler in this publisher. The other pending-status branches are not review-claim failure examples. |
| Status-lock `handle.release()` in the guarded poster's `finally` (`src/lib/review.ts:14446`) | The installed default release catches unlink errors (`:14076` through `:14083`). A throwing replacement is only a test-seam possibility, not a confirmed production gap. | None from this statement; default unlink failure is swallowed and publication returns. |
| `opts.signal?.throwIfAborted()` immediately after guarded publication (`src/lib/review.ts:15906`) | Yes. Lane cancellation can arrive during publication. `currentReviewSignal` reads the lane signal (`src/lib/sweep.ts:25529`); the bounded drain aborts unfinished reviews (`:25770`). Direct review combines that signal at `src/cli/commands/review.ts:2359`; the command reads it at `:4710`. | No for this newly posted claim: rejection occurs before the caller's flag assignment, and before `review.pending_posted`. |
| `sharedReviewHeadHolds.has(reviewHeadHoldPath(...))` (`src/lib/review.ts:15909` through `:15910`) | The synchronous helper hashes the locally supplied PR URL, head and run ID and joins the ledger directory (`:13592` through `:13594`). An exceptional crypto/path failure propagates; normal typed production values supply no malformed-input counterexample. There is no filesystem read here. | No if it throws; ownership has still not returned. This is an exposed call, not a measured production failure. |
| First `appendLedger(...)`, writing `review.pending_posted` (`src/lib/review.ts:15911` through `:15926`; step at `:15914`) | Yes. The kernel can refuse directory creation, opening or writing the ledger, including a permission change or disk exhaustion after the earlier ledger read. `appendLedgerWhole` performs these operations at `src/lib/ledger.ts:378`, `:393`, `:399`; close/reappend/rotation run at `:420`, `:422`, `:429`. A throw after the write can leave the claim row present; a failed open can leave it absent. | No guaranteed ending row, whether the claim append failed before or after its bytes landed. |
| `priorReviewClaimTakeovers(...) + 1` and input-key construction (`src/lib/review.ts:15928`, `:15930`) | The helper scans the already-read ledger array (`:13522` through `:13538`); the key uses production strings. Neither performs another read, write or await. No ordinary production throw source was established for these calculations. | No ending-row handler here if an exceptional failure did escape. |
| Optional `appendLedger(...)` for `review.claim_repeated` (`src/lib/review.ts:15931` through `:15940`; step at `:15934`) | Yes, under the same real ledger I/O failures. It runs when this is a takeover and the pre-claim history counts more than one takeover (`:15928` through `:15929`). Prior pending rows are produced by earlier calls to the first append, not only by fixtures. The new `review.pending_posted` append has already returned. | No guaranteed ending row. A durable claim row can exist even though the pending call rejects and the caller never records ownership. |

The remaining return at `src/lib/review.ts:15943` performs no further external
operation. There is no catch around the post-success abort check or these two
appends inside `postReviewPending`. Also, `appendLedger` discards the boolean from
`appendLedgerWhole` (`src/lib/ledger.ts:344`): a short write can log and return
false without throwing (`:400` through `:406`). A returned result is therefore
not proof that a whole claim row was durably written.

## Review and implementation-run callers

`src/run-task.ts` no longer directly calls `postReviewPending`. It imports
`runReview` from the command module at `:57`, and its wrapper delegates to
`runReviewFromModule(reviewCommandHost(), args)` at `:7280`. The ownership flag
for that run path lives in `claimedReviewSpan`, not in the wrapper.

| Production caller | When ownership becomes visible | Rejection and ending-row behavior |
| --- | --- | --- |
| Direct `runReview` / `claimedReviewSpan` (`src/cli/commands/review.ts:2341`), also reached through `src/run-task.ts:7280` | `ownClaimPosted` starts false at `:2399`. It becomes `pending.posted === true` only at `:2449`, after the awaited pending call at `:2432` returns. Production uses `postReviewPending`; the optional override is a test seam. | A rejected pending call goes to the inner catch at `:2470`, which logs `review.pending_post.error` at `:2472` and continues. A post-success rejection can leave GitHub pending, with or without its claim row, and `ownClaimPosted` remains false. A later escaping throw reaches `endClaimOnThrow` at `:3942` with that false flag. It writes no ending row for this claim. A later successful review may still settle it normally. |
| `reviewCommand` (`src/cli/commands/review.ts:4687`) | `claimPosted` starts false at `:5313`; `postReviewPendingDep` defaults to the real implementation (`:4732`, `:4749`). The await is at `:5372`; only its returned result sets `claimPosted = claim?.posted === true` at `:5393`. | The inner catch (`:5405`) logs lane abortion and rethrows an aborted signal (`:5413`), otherwise logs `review.pending_post.error` (`:5414`) and continues. A rejected call leaves the flag false even if GitHub pending or `review.pending_posted` already exists. The outer catch calls `endClaimOnThrow` at `:5795`, but false suppresses its append. |
| Proof recheck, an additional direct caller (`src/cli/commands/review.ts:354`) | The await is at `:368`; `claimed = claim.posted` is assigned only at `:378`. | The catch at `:387` logs `review.pending_post.error`. With no returned ownership it returns no-op beat/release functions at `:390`, leaving any post-success claim behind. After a returned claim, normal release writes `review.stood_down` at `:400`. This function has no `endClaimOnThrow` call. |

Once a review flag is true, ordinary escaping throws inside the protected bodies
do reach the ending-row helper (`src/cli/commands/review.ts:3940`, `:5793`).
`endClaimOnThrow` keys deduplication by run and head (`:5822`), marks that key
ended **before** attempting its append (`:5824`, `:5827`), catches append errors
at `:5834`, logs the failed write, and rethrows the original error at `:5838`.
Thus the ending row is attempted, not guaranteed. If a real ledger failure
prevents the append, another call for that retained key in the same process
does not retry it. A failure after the bytes landed is a different case: the row
may already exist despite the exception.

The implementation-run producer calls `runReviewFn` at
`src/cli/commands/run-task-verb.ts:7839`, passing the implementation's ledger and
`runId` at `:7866` through `:7867`; the default runner selection is at `:4522`.
Its outer error path writes `run.error` (`:8447`), calls `endThrownRun` (`:8450`),
and rethrows (`:8462`). `endThrownRun` records a failed implementation verdict
through `endRunOnce` (`:3343`), not `review.run_threw`. Sharing a run ID does not
make that verdict a review ending row in either settling-step set cited above.
This wrapper does not repair a claim whose ownership never returned.

### Cleanup boundaries

The direct review's `releaseHeadClaim?.()` (`src/cli/commands/review.ts:3945`)
executes in the `finally` after its ending-row catch. The top-level command's
`releaseReview?.()` (`:4706`) likewise runs outside the inner command catch.
Both release the production head hold: `holdReviewOfHead` delegates at
`src/lib/sweep.ts:8486` to `holdReviewHead`. Its release calls
`endReviewHeadHoldRecord` (`src/lib/review.ts:13628`), which first writes an ended
marker (`:13645`), then removes the file (`:13651`). If both filesystem operations
fail, it throws (`:13653`). That exception escapes these review ending-row
catches. The kernel can produce this input by denying both operations after
acquisition; no injected throwing release is needed. A previous terminal row
may already have settled the claim, so this is an uncovered exception boundary,
not proof that every cleanup failure strands a live claim.

Other finalizers require narrower claims. `decisionClaim.release()` at
`src/cli/commands/review.ts:3938` is inside the outer direct-review catch, so an
escaping throw there reaches it. The command's finalizer at `:5798` through
`:5802` is outside its catch, but the default renewal stop only clears a timer
(`src/lib/review.ts:14535`), worktree removal errors are caught
(`src/cli/commands/review.ts:4585`), and the default in-flight-lock release
swallows unlink errors (`src/lib/inflight-lock.ts:160`). Merely substituting a
throwing test dependency for those defaults would not confirm a production gap.
The outer direct-review liveness release (`src/cli/commands/review.ts:2339`)
only updates an in-memory map (`src/lib/review.ts:13446`).

## Sweep: requeue publication versus a running review

The separate sweep claim site is `postPending` in `reviewerCodeAdvanceFor`
(`src/cli/commands/sweep.ts:933`). The production effects builder supplies it at
`:817`, including the sweep's `deps.runId` and ledger path. The closure forwards
that run ID, the PR view's exact head, PR URL and input digest, and
`requeueOnly: true` (`:934` through `:936`) to the real `postReviewPending`.
There is no signal argument here, so the shared function's abort-check gap is
not a sweep-requeue example; the ledger-append gaps still apply.

`postReviewerCodeRequeuePending` awaits `advance.postPending(pr)` at
`src/lib/sweep.ts:19576`. Its catch at `:19577` converts rejection to
`{ posted: false, reason: ... }`, then returns `admit: false` at `:19582`.
It writes **no ending row**, neither `review.run_threw` nor `review.post_refused`.
The decision can say pending was not posted even after GitHub accepted the post
and possibly after the first claim row landed. The queued callback is carried
on the job at `:37024`; refusal stops requeue admission at `:37340` through
`:37344`, so starting a later reviewer is not guaranteed to settle this claim.

The local sweep `runReview` at `src/lib/sweep.ts:37221` also takes an in-process
review-key claim (`:37228`); that mutex acquisition is not itself a GitHub
pending post. The normal full-review runner routes through `reviewCommand`
(`src/cli/commands/sweep.ts:315`, `:381`, `:392`) and uses the review-command
catch described above. A rejected `postReview` inside the sweep's inner catch
(`src/lib/sweep.ts:37397`) normally attempts `sweep.action_failed` (`:37410`) and
`review.post_refused` (`:37421`), then releases claims in `finally` (`:37438`).
The latter row is a settling step if written with the matching identity; it is
not `review.run_threw`. Provider-floor stand-down takes a separate arm at
`:37402`, and either append can fail. In particular, the requeue catch that
returns `admit: false` is not this throwing-`postReview` arm and receives no
ending row from it.

## `serve-slots.ts` does not own review claims

The exact read-only search was:

```sh
git grep -n -E 'postReviewPending|postPending|review\.run_threw|review\.pending_posted|holdReviewOfHead' HEAD -- src/lib/serve-slots.ts
```

It returned no lines (exit 1). The positive control on the same file was:

```sh
git grep -n -F 'reclaimStaleGitLocks' HEAD -- src/lib/serve-slots.ts
```

That returned the import at line 28 and invocation at line 284. Inspection of
`src/lib/serve-slots.ts:279` through `:286` confirms that `createSlotPreparer`
resolves the Git common directory, reclaims stale **Git maintenance locks**, and
logs `serve.slot_git_lock_reclaimed` or `serve.slot_git_lock_reclaim_refused`.
It does not publish review pending, own a review claim, or append its ending row.
Its stale-reclaim code is not the review-claim path.

## Existing tests and what they establish

These are inspected test definitions, not test passes from this audit:

- `test/review/a-review-that-throws-after-posting-its-claim-writes-an-ending-row-under.test.ts:122`
  injects a successful claim result and then throws in history; `:140` throws
  during materialization after a returned command claim. They establish the
  intended protected interval, not publication followed by rejection inside
  the real claim function. The no-claim case at `:151` expressly expects no
  ending row; `:169` checks preserving the original error on append failure.
- `test/review-pending-post-degrades.test.ts:101` uses an unreadable ledger and
  checks `review.pending_post.error` at `:112`. It does not establish an
  acknowledged successful GitHub post followed by a failed claim append.
- `test/review/a-second-review-of-a-head-whose-claiming-run-ended-with-a-throw-takes-th.test.ts:92`
  checks immediate takeover when the ending row exists. `:110` preserves a live
  young claim without that row, and `:121` checks head scoping.
- `test/sweep/a-review-run-threw-row-ends-the-wait-naming-its-attempt-by-run-id.test.ts:20`
  and `:28` check ending-row settlement by run ID. They do not supply a missing
  producer of that row. `test/sweep.test.ts:3886` checks containment of a throwing
  `postReview`, not the requeue's rejected `postPending`.

## One bounded correction

The single follow-up is to make one claim-owning exception boundary retain confirmed publication before post-success bookkeeping and cover settlement through cleanup, for both review and sweep-requeue callers. It must attempt a matching `review.run_threw` on an escaping post-publication failure, preserve the original error, and deduplicate successful durable ending writes rather than suppressing a retry after a failed write. Preserve no-ending-before-publication, normal settlement, live-owner protection, head scoping, and the distinction between review endings and implementation verdicts; a permanently unwritable ledger must remain an explicit failed settlement, not a claimed durable success.

The observation that would make this fix unnecessary is an existing production
boundary demonstrably recording exactly one durable ending row under the
published claim's run and head for every post-success abort, claim-append,
repeated-claim-append and head-hold-release failure above, including the requeue
path, whenever the ledger can accept the ending write. Exercise the real pending
implementation and production release defaults with controlled cancellation and
filesystem failure, and observe a retry after an initially failed ending append.
That would falsify the gaps identified here. Returned `posted: true` fixtures,
unrelated `run.error` rows, or zero live incidents without a controlled corpus
would not establish that boundary.
