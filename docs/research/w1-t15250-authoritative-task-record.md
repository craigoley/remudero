# W1-T15250 task record and acceptance reconciliation

Authoritative record: W1-T15250 was filed in the `craigoley/remudero-ops` catalog
by [ops PR #1422](https://github.com/craigoley/remudero-ops/pull/1422). GitHub's
PR API reports that it merged on November 28, 2026 at
`dab0a9d82e0aaff47d2a93c5c0d1757c6f87f3de`. The filing commit, the
[pinned catalog snapshot](https://github.com/craigoley/remudero-ops/blob/4812af0f0c5374d7a823075ade5b6bc4b85c8ff4/plan/tasks.d/W1-T15250-regenerate-docs-docs-index-json-so-the-scout-rewrite-gap-audit-is-discov.yaml#L19-L21),
and GitHub's read of the shard on ops `main` all resolve to blob
`4f7abdee832ccd92dc8250da9d519107725c37ae`. The shard identifies itself as
W1-T15250 and is titled “Regenerate docs/docs-index.json so the scout rewrite-gap
audit is discoverable through the generated documentation index.”

## Committed plan comparison

Acceptance comparison: The ops shard has one criterion with a two-part claim
and one proof. The implementation repository's
[committed plan](https://github.com/craigoley/remudero/blob/0a88b4726b99b923ec7a659a11d27c4e7ee921c4/plan/tasks.yaml)
at checkout HEAD `0a88b4726b99b923ec7a659a11d27c4e7ee921c4` has no W1-T15250
record. Parsing `plan/tasks.yaml` found 269
entries, including the positive control W1-T279. Searching the 5,350 tracked
files under `plan/tasks.d/` for the task ID in an `id:` field also found no
record. A control read returned the ID of the first shard, NEW-1A. The remote
`main` tip inspected, `d9aa7d46d1405cc53840d773beb3a8c9a6e4eb23`, was one
commit ahead and had the same `plan/` tree, as confirmed by the
[GitHub comparison](https://github.com/craigoley/remudero/compare/0a88b4726b99b923ec7a659a11d27c4e7ee921c4...d9aa7d46d1405cc53840d773beb3a8c9a6e4eb23)
and local Git.

| Source acceptance field | Filed text | Committed public plan |
| --- | --- | --- |
| Claim | the committed docs/docs-index.json is the fresh output of scripts/generate-docs-index.mjs and lists the scout rewrite-gap audit | Missing with the task record. Both freshness and discoverability are absent. |
| Proof | `grep: scout-test-only-rewrite-gap\.md in docs/docs-index.json` | Missing with the task record. |

The public plan contains no changed or extra W1-T15250 criteria. The ops
record's claim and proof are identical at filing, at the pinned snapshot, and
on the inspected ops `main`. The filed grep establishes discoverability.
Freshness requires the generator's byte-for-byte check, which is independent
of the grep.

## Implementation evidence

[Implementation PR #22162](https://github.com/craigoley/remudero/pull/22162)
merged under W1-T15249 at `d780bc9d1db75c22654ef57468402ae0fa7ff18c`. That
commit added the audit and its index entry together. The parent index lacked
the entry. GitHub's PR API confirms the merge and the W1-T15249 task trailer.

| Tree checked | `grep -arn -- 'scout-test-only-rewrite-gap\.md' docs/docs-index.json` | `npm run --silent docs-index:check` |
| --- | --- | --- |
| December 16 follow-up head `e7cd08cf6ebd866ed7aaf467c84030ddc893109d` | Exit 0, line 173 | OK, exit 0 |
| December 19 checkout `0a88b4726b99b923ec7a659a11d27c4e7ee921c4` | Exit 0, line 215 | OK, exit 0 |

The December 16 check used the docs, generator, and its dependencies exported
from that commit. The original worker transcript remains unverified. The
[earlier forensics report](../forensics/generated-entry-followup.md) traces the
follow-up and independently records the December 16 result.

Disposition: Retain the filed criterion and proof in the ops catalog. Treat the
index work as already satisfied by the W1-T15249 merge and reconcile W1-T15250
against [PR #22162](https://github.com/craigoley/remudero/pull/22162) without
dispatching another index change. Separate GitHub merge credit for W1-T15250
remains unverified. The recommendation concerns the delivered index, whose
entry and freshness both pass at the follow-up head and the inspected checkout.
