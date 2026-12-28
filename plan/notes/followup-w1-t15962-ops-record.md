# W1-T15962 ops catalog and core lint

**ops-catalog lookup outcome:** The authenticated GitHub connection found W1-T15962 in the private `craigoley/remudero-ops` catalog. At catalog commit `ecaa9b5ca8cad7277737c81e4afdcacdab53b360`, the file is `plan/tasks.d/W1-T15962-hold-ops-records-with-core-lint-violations-already-present-at-the-pinned.yaml` (blob `64336ecff050531244a7412377a20982f05fcba8`, status `merged`). [Pinned catalog record][merged]

**core-lint comparison against base 638e94f916:** The `sizing` warning was present on the earliest queued version checked. The amendment increased the reported span from two concerns to three. The transition to `merged` added a `dispatch-priority` warning because the record retained priority 1. Each version produced zero blocking violations at [core base 638e94f916][base] and at [implementation commit cdde408c34][implementation].

| Catalog record or replay input | Status | Warnings at both core revisions | Blocks after promotion |
| --- | --- | --- | ---: |
| [Pre-amendment record at `8a268111eafab973f6be393c76cafc972d48718d`][original] (blob `d807923bc1c3ed045a3b32892afcf1e7b5d4212f`) | `queued` | `sizing`, two concerns | 0 |
| [Amended record at `5f85118d7801f145a1b19964340402470bdf738f`][amended] (blob `40050d93b43697b5c0fc473add1db73b4f75933d`) | `queued` | `sizing`, three concerns | 0 |
| [Pinned merged record][merged] | `merged` | `sizing`, three concerns, and `dispatch-priority` | 0 |
| Amended record with only `status` set to `merged` | `merged` | `sizing`, three concerns, and `dispatch-priority` | 0 |

For each core revision, I loaded the source from `git archive`, parsed the pinned YAML blobs with `parseTasksFromYaml`, and ran `lintTask` with `proofResolvability: "warn"`. I also applied `promoteIntroducedPlanOnlyDiagnostics` as an edit, comparing the amended version with the pre-amendment version and each merged form with the amended queued version. The status-only replay reproduced both warnings from the stored merged record and isolates the trigger for the new warning.

The implementation's persistent-block regression uses a separate ops fixture with a `provenance` block before and after the status update. The comparison here covers the individual catalog shard and core lint functions. The full ops CI gate and the exact catalog snapshot used by the original worker run remain unverified. [Implementation PR #24414][pr]

[original]: https://github.com/craigoley/remudero-ops/blob/8a268111eafab973f6be393c76cafc972d48718d/plan/tasks.d/W1-T15962-hold-ops-records-with-core-lint-violations-already-present-at-the-pinned.yaml
[amended]: https://github.com/craigoley/remudero-ops/blob/5f85118d7801f145a1b19964340402470bdf738f/plan/tasks.d/W1-T15962-hold-ops-records-with-core-lint-violations-already-present-at-the-pinned.yaml
[merged]: https://github.com/craigoley/remudero-ops/blob/ecaa9b5ca8cad7277737c81e4afdcacdab53b360/plan/tasks.d/W1-T15962-hold-ops-records-with-core-lint-violations-already-present-at-the-pinned.yaml
[base]: https://github.com/craigoley/remudero/commit/638e94f916dd46c54ed9e978438262e4f605dd1a
[implementation]: https://github.com/craigoley/remudero/commit/cdde408c34e4c69fe9f52227facf10de517c1ca3
[pr]: https://github.com/craigoley/remudero/pull/24414
