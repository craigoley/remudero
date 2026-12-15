# Daily npm CPU attribution across core, console and ops

Measured on the host ledgers for 2026-12-14 UTC: zero npm installs recorded, 105 reused proof trees, no CPU field.

## Window

- UTC start, inclusive: **2026-12-14T00:00:00Z**.
- UTC end, exclusive: **2026-12-15T00:00:00Z**.
- Duration: **24 hours (86,400 seconds)**.
- Repositories: **core, console and ops**, each read from its own daemon instance's ledger.

Corpus read (2026-12-15 12:31Z, read-only, every form: live `ledger.ndjson`, plain and gzip rotations). A rotation
whose mtime precedes the window start cannot hold a row inside it and was skipped unopened.

| Instance | Files opened | Rotations skipped (older than window) | Unreadable | Rows read | Rows in window | Newest row |
| --- | --- | --- | --- | --- | --- | --- |
| core | 57 | 412 | 0 | 686,355 | 304,491 | 2026-12-15T12:31:56Z |
| console | 32 | 919 | 0 | 319,511 | 188,265 | 2026-12-15T12:32:04Z |
| ops | 37 | 598 | 0 | 236,056 | 145,807 | 2026-12-15T12:32:03Z |

Each ledger's newest row is after the window end, so every ledger covers the whole window. No row was malformed.

Steps extracted: every `deps.*` step (`deps.installed`, `deps.reused`, `deps.install_failed`, ... written by
`provisionDependencyTree` in `src/lib/worker.ts`), `review.proof_install` (written by `recordProofInstall` in
`src/lib/review.ts`), and any step whose name contains `npm`. Positive control: the same pass kept 105 core
`review.proof_install` rows, so the extract sees npm-related rows where they exist. A second, independent control
(`zgrep -c '"step":"deps\.'` over all 59 core ledger files written on or after 2026-12-14) found 0 `deps.*` rows.

## npm invocations

**The ledgers record 0 `npm install` or `npm ci` invocations in the window, in all three repositories.** No
`deps.installed` or `deps.install_failed` row, no `review.proof_install` row with `install` of `fresh` or `npm-ci`,
and no step naming npm exists in the window.

| Repository | npm install/ci invocations recorded | Run or review identifier | Lockfile hash | Reuse outcome |
| --- | --- | --- | --- | --- |
| core | 0 | none recorded | none recorded | none recorded |
| console | 0 | none recorded | none recorded | none recorded |
| ops | 0 | none recorded | none recorded | none recorded |

The 105 core proof-tree primings below each avoided an install. They are listed here with their identifiers because
they are the only npm-related rows in the window.

| Repository | Rows | Identifier (checkout) | Lockfile hash (seed key) | Outcome |
| --- | --- | --- | --- | --- |
| core | 44 | review checkouts `review-PR22189` through `review-PR22262` (run id `review-proof-install`) | `8d2b6064dabda816791e4fec6b39a0200391ac09448e5760af89cf012c76a1c9` | reused |
| core | 61 | proof base trees `rmd-proof-base-*` (run id `review-proof-install`) | `8d2b6064dabda816791e4fec6b39a0200391ac09448e5760af89cf012c76a1c9` | reused |

First row 2026-12-14T03:49:10Z, last 23:53:11Z. Seed store: `state-dir` 101, `account` 4. One seed key served the whole
day. The seed key is `dependencySeedIdentity` in `src/lib/dependency-seeds.ts`: a hash of the manifests, lockfile,
runtime, npm configuration and policy, so one key means one lockfile for every priming that day. The row's `run_id` is
the shared literal `review-proof-install`; the checkout name is what identifies the review.

## CPU attribution

**The ledger carries CPU seconds for 0 npm invocations.** No row in the extract has a `cpu*` or `rusage*` field
(0 of 105). The npm-related producers record only wall time (`duration_ms` on `deps.installed`, `wall_ms` on
`review.proof_install`), and wall time is not CPU time.

| Repository | npm invocations recorded | CPU seconds attributed to a run | CPU seconds attributed to a review |
| --- | --- | --- | --- |
| core | 0 | 0 | 0 |
| console | 0 | 0 | 0 |
| ops | 0 | 0 | 0 |

## Unattributed share

**Unattributed npm CPU: 100%.** The ledger attributes 0 CPU seconds to any npm run or review, so every CPU second npm
spent in the window is unattributed by the ledger. This holds for any positive total; the total itself is not in the
ledger (see Unmeasured fields).

Any npm CPU on 2026-12-14 came from installs the ledger does not record: `npm ci` run inside a builder or fixer session's
own shell, test runs, and CI runners. Those are outside every ledger producer named above.

## Lockfile reuse

Daily counts from the dated rows above, per repository:

| Repository | Reused | Full install | Rows read for this |
| --- | --- | --- | --- |
| core | 105 | 0 | `review.proof_install` 105, `deps.*` 0 |
| console | 0 | 0 | `review.proof_install` 0, `deps.*` 0 |
| ops | 0 | 0 | `review.proof_install` 0, `deps.*` 0 |

Core reused one lockfile-keyed tree for every proof priming in the window (100% reuse, 0 full installs). Console and
ops recorded no dependency provisioning at all in the window, so neither has a reuse rate for the day.

## Unmeasured fields

| Field | Reason |
| --- | --- |
| Total npm CPU seconds per repository | No producer records CPU for an npm process; installs in worker shells, tests and CI write no ledger row. |
| npm installs run inside builder or fixer sessions | The session runs `npm ci` in its own shell; no ledger producer sees it. |
| Worker dependency provisioning (`deps.*`) on 2026-12-14 | Measured, not missing: 0 rows in all 59 core files and in the console and ops extracts. Why the provisioner wrote none that day is not established here. |
| Console and ops reuse rate | Both recorded 0 provisioning rows in the window; a rate over zero events is undefined. |
