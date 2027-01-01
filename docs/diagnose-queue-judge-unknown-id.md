# Queue judge unknown-ID refusals after the prompt rule landed

The 30-day ledger extract contains nine unknown-ID refusals before the prompt rule landed and one afterward.

`git log --all --format='%H %cI %s' -S 'A move id must be copied from the top-level id' -- src/lib/queue-judge-gardener.ts` identifies `46f4b454ebdf347ceb1f499bcdc54eb7812d91b8` as the commit that first added the sentence. Its commit timestamp, `2026-12-31T04:43:57Z`, is the cutoff.

landing commit: 46f4b454ebdf347ceb1f499bcdc54eb7812d91b8

The daemon's ledger extract covers the 30 days from `2026-12-02T14:37:26.301Z` inclusive to `2027-01-01T14:37:26.301Z` exclusive. It read one live ledger, zero plain archives, and 469 gzip archives, with zero unread archives. The newest row is at `2027-01-01T13:39:10.470Z`.

I parsed all 311 `queue_judge.row_refused` rows and counted each row whose `reason` begins with `unknown id`. There were 156 refusal rows before the cutoff and 155 at or after it.

unknown id rows before landing: 9

unknown id rows after landing: 1

The post-landing refusal names `W1-T14600` at `2026-12-31T08:06:58.592Z`. The ledger records the refusal but leaves the deployed revision and the prompt used for that reply unverified. Both the initial reply and the duplicate-only retry can log this reason. In either case, [`checkMoves`](../src/lib/queue-judge-gardener.ts#L550) refuses IDs absent from the packs shown to the judge before they can enter the accepted moves that drive shard writes.

Finding class: this diagnosis must measure real judge refusals after the prompt rule landed, rather than infer real-judge behavior from a stub. Existing test `test/gardeners/scout-queue-judge-row-refused-unknown-id-not-a-queued-task-in-this-w1-t20216.test.ts` covers the neighboring prompt and deterministic-refusal class: it checks the prompt sentence, a valid listed ID, and refusal of an unknown ID. It cannot replace this report's 30-day ledger measurement of the real judge. The review asks for a new test, but the task design explicitly makes the report the only write and identifies the stub-judge test as insufficient; adding a test would not establish the empirical claim and would violate that design.

## Follow-ups

task: Record deployed revision and initial-versus-retry source for each refusal; the remaining row cannot be attributed to a prompt.
action: Remove the report's `docs/docs-index.json` index entry in a scope-authorized change; the preceding commit added it despite the report-only design.

FINDING_DISPOSITION: criterion=1 | DISPUTED | evidence=src/lib/queue-judge-gardener.ts:857 and test/gardeners/scout-queue-judge-row-refused-unknown-id-not-a-queued-task-in-this-w1-t20216.test.ts:64

Verdict: follow-up implement task named (one or more unknown-id rows after landing; before: 9, after: 1)

FIX_OUTCOME: FIXED — the saved edits fix this head; name COMMIT_MESSAGE if you can.
COMMIT_MESSAGE: docs(queue-judge): clarify unknown-id diagnosis (W1-T20586)
PR_URL: <url>
