# W1-T16831 task record location

The W1-T16831 task record is in the `craigoley/remudero-ops` catalog, not in this repository's plan.

This page restates the `record-location W1-T16831 (W1-T17403)` entry under
[Banked queue in MASTER-PLAN.md](../../MASTER-PLAN.md#banked-queue). Every value below is
copied from that entry, which also holds the search keys and local history results. The ops
shard was not read again for this page.

## Immutable source

| Field | Value |
| --- | --- |
| Repository | `craigoley/remudero-ops` |
| Commit | `598318d5f5878cd8ab28fdc10e8a5bd8d5f98933` |
| Blob | `e23a1337cfed32409fda774e44c6b27f95fc5836` |
| Path | `plan/tasks.d/W1-T16831-trace-review-finding-identity-and-anchor-category-dedup-across-modules.yaml` |
| Shard | [immutable catalog shard](https://github.com/craigoley/remudero-ops/blob/598318d5f5878cd8ab28fdc10e8a5bd8d5f98933/plan/tasks.d/W1-T16831-trace-review-finding-identity-and-anchor-category-dedup-across-modules.yaml) |
| Merged by | [ops PR #4106](https://github.com/craigoley/remudero-ops/pull/4106) on 2026-12-13T13:22:59Z |

The Banked entry records that an authenticated read verified `- id: W1-T16831` in the shard,
and that the GitHub API confirmed the PR merged at the commit above.

## Recovered acceptance criteria

These are W1-T16831's original claims and proofs, as the Banked entry quotes them from the
pinned commit. They are not new criteria for this page.

> The recon report maps capture identity, receipt lineage, and cross-task finding-class dedup to their source modules and functions.
>
> grep: Capture identity: in docs/recon/review-finding-anchor-category-dedup.md
>
> The report names a source-grounded implementation home and test target, and preserves the telemetry-only, gate-neutral boundary.
>
> grep: Candidate implementation home: in docs/recon/review-finding-anchor-category-dedup.md

Both proofs name the
[review finding identity recon report](../recon/review-finding-anchor-category-dedup.md).
