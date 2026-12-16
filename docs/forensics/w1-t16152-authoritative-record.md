# W1-T16152 follow-up: authoritative task record and resolution

This checkout holds no plan record for W1-T16152; its authoritative record is held in the configured ops catalog.

## Scope and duplicate reference

Inspected for W1-T16245 on 2026-12-16 at
`b4472e285f58037202717d25d86a374dbd0d924b`. The locally stored `origin/main` resolves to
the same commit. This note was absent from that tree, so none of its six acceptance grep
proofs already passed. This is a local tracking-ref observation, not a fresh remote read.

The public plan monolith and 5,350 YAML shards were read: none declares W1-T16152. Other
task declarations provided a positive control for that scan. A separate local ops catalog
shard was found and its W1-T16152 declaration verified without reproducing its record body.
The catalog is named here by role only; no private repository identity or local path is published.
Live host configuration and an authenticated production catalog lookup were not inspected.

W1-T2631 owns the worker-facing empty-pointer defect. An absent public record path does
not establish a missing task contract, and this finding does not file a duplicate of W1-T2631.

## Resolve the held record

Use `findTaskInCatalogs()` in [src/lib/task-lookup.ts](../../src/lib/task-lookup.ts),
lines 198–220 at the inspected revision. The caller supplies the public plan's `byId` map
and host lookup options, including `stateDir`. A public hit returns immediately; a proven
public miss reads the configured destination through `planDestinationRepository()` and
then the ops snapshot through `readOpsCatalogSnapshotAsync()` unless a snapshot was supplied.
The task is selected from that snapshot's `plan.byId`, and a hit returns `catalog: "ops"`
with the snapshot's commit when available.

This path requires the host's configuration and catalog access. An omitted `stateDir`
turns the destination off; an unreadable destination returns `unreadable`. On a refused
fresh snapshot read, `lastGoodLookup()` (lines 228–237) can return a retained hit with its
refusal and age. Without a retained hit, the answer stays `unreadable`, not proven absence.
Use the configured host resolver rather than inventing another public task-file pointer.

## Shipped implementation and test evidence

The supplied source line numbers have drifted. At the inspected revision,
[src/lib/arm-auto-merge.ts](../../src/lib/arm-auto-merge.ts) carries W1-T16152 at:

- Line 1709: the head-read failure diagnostic in `ownFilesRefreshSteps()`.
- Line 1743: `behindOwnFilesSteps()`, sharing the behind-only own-files rule.
- Line 1757: `PreArmReading`, retaining the head and merge facts for reuse.
- Line 1760: `ownFilesBeforeArmSteps()`, checking main's changes before arming.
- Lines 1774, 1784 and 1793: diagnostics for an unavailable head or unreadable merge facts.
- Line 2227: reuse of the pre-arm head and facts in the exhausted-quota fallback.

The shipped test is
[test/github/a-pr-is-not-armed-on-ci-that-missed-mains-change-to-its-own-files.test.ts](../../test/github/a-pr-is-not-armed-on-ci-that-missed-mains-change-to-its-own-files.test.ts).
Its second criterion at line 92 is titled exactly:

> W1-T16152 criterion 2: an unread list or a spent head is never armed

It checks that unread own-file lists trigger a branch update and that a head already
refreshed for `main_changed_own_files` is refused with `retry-later`, in both synchronous
and asynchronous drivers. A different prior head permits another update. The spent-head
guard is at lines 1634–1640 of the implementation.

## Existence is not record readability

[scripts/task-id-existence-check.mjs](../../scripts/task-id-existence-check.mjs),
lines 211–234, reads remote `refs/rmd-id/W1-T*` reservation refs. Its `evaluateIds()`
at lines 877–883 accepts either a declared public plan id or a reserved id. Thus a remote
`refs/rmd-id/W1-T16152` reservation can satisfy the existence gate without a readable
task record. The gate does not resolve or certify readability of the ops record; it also
accepts public declarations, so reservation refs are not its only accepted evidence.

## Privacy boundary

The `OpsCatalogState()` schema component in
[openapi/daemon.yaml](../../openapi/daemon.yaml), lines 2649–2661, states:
“No private repository identity is exposed.” It reports an `ok` task count or an explicit
`unreadable` reason. This note follows that boundary by naming only the configured ops
catalog's role and public resolution code, without quoting the private task record.
