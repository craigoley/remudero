# Gate filing failures after the scout regression

Evidence checked on 2026-12-27 at `d551d6d67a46774accb38898b0acb1660d062b52`.
HEAD and cached `origin/main` agree (ahead/behind 0/0); this is not a fresh remote-head
or deployed-runtime verification. The note was absent on cached main.

## Post-fix recurrence

The requested boundary is W1-T9271's integration commit
`7aa7e256231d3e1056ac4641493f5695c7d0195d`, associated with #18838,
whose committer timestamp is `2026-11-16T11:22:13Z`. This timestamp comes from
`git show --format=fuller --stat 7aa7e25623`, not a new GitHub API merge-state read.

**Complete post-boundary count, reason distribution and newest event timestamp: UNREAD.**
The host ledger directory `/home/node/Remudero/state` is explicitly denied to this
worker, and no current authorized row export was supplied. No ledger query was run
through an alternate access path. UNREAD is not zero.

There is nevertheless checked-in evidence of recurrence after that boundary:

| Evidence | Window (UTC, start inclusive/end exclusive) | Gate failures | Reasons | Newest gate event |
| --- | --- | ---: | --- | --- |
| [Forensics recount](forensics/README.md#existing-records-and-current-window-rows) | Nov 15, 18:35:53.349–Dec 15, 18:35:53.349, 2026 | 21 | 19 unopened landing PRs; 2 admission refusals | `2026-12-13T03:30:36.769Z` |
| [Trailing-window census](audits/scout-trailing-window-census.md#reader-and-window) | Dec 9, 14:18:55.935–Dec 16, 14:18:55.935, 2026 | 6 (5 older / 1 newer) | Not reported per row | Not reported per step |

The first window straddles the boundary: its 21 rows cannot all be called post-fix.
The second window is wholly after it, establishing a historical lower bound of six
post-boundary failures, not a complete count. These windows overlap; do not add them.
The December 13 timestamp is the latest gate event explicitly timestamped in these
documents, not the newest event in the full post-boundary ledger.

The forensics recount reports 1 live file, 0 plain rotations, 370 gzip rotations,
0 unread archives and 141 selected rows; newest selected row December 15,
16:45:24.551Z. The census reports 1 live file, 0 plain rotations, 202 gzip rotations,
0 unread archives and 19,105 distinct failure-shaped rows before its exclusions;
newest selected row December 16, 14:16:23.373Z. These are historical export controls
reported by those audits, not controls performed in this pass.

The later scout change `63e87ddf1c112ae0ba77c3695d6e57bde638702b` (#24490),
committed `2026-12-26T20:11:59Z`, changes merge recognition in
`src/lib/scout-gardener.ts`. Both audit windows precede it. They cannot measure
recurrence after that change or its deployment.

### Did the test-only integration change source?

No. `git diff-tree --no-commit-id --name-status -r 7aa7e25623` lists exactly
one added path, `test/scout-gate-garden-filing-failed.test.ts` (21 lines).
`git diff 7aa7e25623^ 7aa7e25623 -- src scripts packages` is empty.
The commit carries the exact `Remudero-Task: W1-T9271` trailer. Its test renders
headroom and comment-compression drafts and checks their refusal fields are undefined;
it does not measure ledger recurrence. The test's title alone cannot establish recovery.

## Admission predicate per refusal reason

The available recount gives two reason groups, not the raw admission diagnostic strings.
Their current production branches are:

| Reported reason group | Admission predicate and current source location |
| --- | --- |
| Admission refusal (2 historical rows) | `spec.landingRefusal?.(ws.root, landing.paths)` returns a truthy diagnostic at [src/lib/gardener.ts:1742](../src/lib/gardener.ts#L1742); line 1744 throws outcome `guard` with `drafted shard failed lint-plan's machine-filing admission (${refused})`. The specific diagnostic inside `${refused}` is unavailable in the checked-in recount. |
| Landing PR did not open (19 historical rows) | After `ws.land` at [src/lib/gardener.ts:1767](../src/lib/gardener.ts#L1767), `prUrl === undefined && waiting === undefined` at [line 1788](../src/lib/gardener.ts#L1788) throws outcome `not_opened`. Its reason points to `plan_pr.preflight_refused` or `_timed_out` for the underlying cause; those rows are unavailable here. |

The gate spec supplies `name: "gate"` at [src/lib/gate-gardener.ts:1313](../src/lib/gate-gardener.ts#L1313)
and wires `machineShardLandingGuard` with production admission violations at line 1314.
Thus the runtime prefix and guard have production producers.
The shared catch at [src/lib/gardener.ts:1820](../src/lib/gardener.ts#L1820) takes
the thrown message as `reason`; line 1827 selects `landing_repeat_skipped` only for
typed outcome `repeat`, otherwise `garden_filing_failed`, and includes the typed
refusal outcome when present. This confirms the dynamic gate emitter on cached main.

The repeat predicates at lines 1739–1741 compare the draft digest with stored refused
digests. Merged-plan lint failures at lines 1753–1764 and attributed preflight refusals
at lines 1781–1785 return separately. These are not additional measured filing-failure
reason groups. Current branch behavior does not prove the exact historical branch taken
by every row; that requires the original diagnostic and runtime revision.

Completion of the full count requires an authorized deduplicated export of live,
plain-rotation and gzip-rotation rows strictly after the boundary, with per-form file
counts, unread-file status, corpus newest timestamp, filing-attempt controls and raw
reason fields. Until supplied, the complete recurrence measurement remains unavailable.
