# Inbox recommendation dedup root cause

An unrelated edit in the plan monolith can reset a refused recommendation's dedup key.

## Root cause

Read against origin/main snapshot `a0f84cfb97a341d3ea9b6d12fa9e0e94316bdead`
and the readable PR head commit `ea6125caa2e6f290eb4e46ce501ba94781cb9a8d`.
The source snapshots were read through GitHub's file API at these immutable revisions.
The line ranges below refer to the origin/main snapshot unless stated otherwise.

The defect lives in `gitRecommendationEvidence`, specifically the pinned `records`
closure in `src/lib/inbox-recommendation.ts:269–283`. It parses individual tasks from
`plan.planMonolith`, but assigns every task without a separate shard the same
whole-file Git blob (`match[1]`, line 283). That blob identifies the entire monolith,
not the individual task. The PR head has the same assignment at lines 250–264.
`recommendationFingerprint` at lines 117–120 includes that blob verbatim, and
`backfillRecommendations` at lines 639–648 suppresses a refusal only while its
stored fingerprint equals the newly computed fingerprint. At the PR head those
consumers are at lines 98–101 and 555–558, respectively.

Concrete reproducer: a selected repository has tasks A (`W1-T5418`) and B
(`W1-T6088`) in `plan/tasks.yaml`, with neither task in `plan/tasks.d/`. Its registry
contains an operator-owned `verify-human:W1-T5418` proposal in the `notReady` lane.
Keep A's record, proposal summary, lane and repository unchanged. On the first
backfill tick, two invalid model answers record A's fingerprint in
`inbox-recommendation-refusals.json`. Merge an edit to B's title into main and
refresh the selected checkout's origin/main. On the next tick, the monolith's Git
blob changes, so A gets a different fingerprint. The pre-fix code asks twice again
and records another refusal for A, although A's own record and proposal did not move.

This input has a production producer: a human editing B's record through a plan PR
changes the monolith blob. The daemon supplies the selected checkout and resolved
plan paths to `gitRecommendationEvidence` in `src/cli/commands/daemon.ts:3259–3266`.
Its pinned `shards()` and `qualification()` publish the shared blob; the backfill
reads those at lines 606–610 and passes A's blob to the fingerprint at line 624.
No injected fingerprint or hand-written recommendation store is needed. The
timer started through `src/lib/daemon.ts:6376` repeats this path. This establishes
a reproducible cause of repeat asks, not a diagnosis of every refusal event.

The existing `test/an-inbox-item-carries-a-recommended-decision.test.ts` cannot fail
when this cause is present. Its refused-item assertion at line 174 repeats an
unchanged proposal against an empty, unpinned shard map (helper at lines 70–82),
so its fingerprint never changes and the existing refusal filter already passes.
Its changed task blob case at lines 227–244 supplies `old-blob` and `new-blob`
for that same task and expects a rewrite. It never distinguishes an edit to A
from an unrelated edit to B in their shared physical file. The PR head's added
timer test likewise returns an empty shard map and repeats one unchanged proposal;
it does not exercise the production monolith-to-task identity mapping.

The single proposed discriminating test title is:
`an unrelated monolith task edit does not re-ask a refused recommendation`.
Use real pinned `gitRecommendationEvidence` over a temporary repository containing
A and B, and call `backfillRecommendations` before and after committing only B's
title change and advancing origin/main. Count writer calls returning invalid
answers: assert two calls total and zero refusals on the second tick. The pre-fix
behavior makes four calls and returns one refusal on that tick; a fix giving each
monolith task its own content identity makes no additional ask. Retain invalidation
when A itself changes; removing blob invalidation altogether is not the remedy.
The `rmd test-place` placement algorithm, evaluated with imports of
`backfillRecommendations` and `gitRecommendationEvidence` from
`#src/lib/inbox-recommendation.js`, computes `test/inbox/` (high confidence).
This note names the test for subsequent implementation; no source or test is edited here.
