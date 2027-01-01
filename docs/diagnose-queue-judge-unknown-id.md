# Queue judge unknown-ID refusals after the prompt rule landed

The 30-day ledger extract contains nine unknown-ID refusals before the prompt rule landed and one afterward.

On the first-parent history of `origin/main`, `git log --first-parent origin/main -S 'A move id must be copied from the top-level id' -- src/lib/queue-judge-gardener.ts` found the merge of PR #25750. Its commit timestamp, `2026-12-31T05:07:33Z`, is the cutoff.

landing commit: 96c6ab6efd849b54c498642306a71f42a5c86cc5

The daemon's ledger extract covers the 30 days from `2026-12-02T13:53:56.210Z` inclusive to `2027-01-01T13:53:56.210Z` exclusive. It read one live ledger, zero plain archives, and 460 gzip archives, with zero unread archives. The newest row is at `2027-01-01T13:39:10.470Z`.

I parsed all 311 `queue_judge.row_refused` rows and counted each row whose `reason` begins with `unknown id`. There were 156 refusal rows before the cutoff and 155 at or after it.

unknown id rows before landing: 9

unknown id rows after landing: 1

The post-landing refusal names `W1-T14600` at `2026-12-31T08:06:58.592Z`. The ledger records the refusal but leaves the deployed revision and the prompt used for that reply unverified. Both the initial reply and the duplicate-only retry can log this reason. In either case, [`checkMoves`](../src/lib/queue-judge-gardener.ts#L542) refuses IDs absent from the packs shown to the judge before they can enter the accepted moves that drive shard writes.

Follow-up implement task — Record the deployed revision and whether an unknown-ID refusal came from the initial reply or the retry, so a recurrence can be attributed to the prompt that produced it.

Verdict: follow-up implement task named (one or more unknown-id rows after landing; before: 9, after: 1)
