# Refresh arm: decision point and evidence

Measured on 2026-12-21 at `83cd539d80b9dffdf007d159c780adca8386958b`.
HEAD and the local `origin/main` ref match (ahead/behind 0/0); this is not a
measurement of live remote freshness. Line references below belong to this tree.

## Decision and production call chain

The sweep's refresh-clearance decision point is `assessRefresh` in
`src/lib/sweep.ts:29716`. Its call at line 29741 reaches
`assessRefreshClearance` (`src/lib/base-reproduction.ts:292`), which delegates to
`decideRefreshClearance` (line 306). This decides whether a merge with main can
clear the red; admission and the refresh value decision still govern the press.

The evidence reaches that decision through production wiring:

- `src/cli/commands/sweep.ts:690` supplies `buildImportClosureRead`; line 691
  supplies `buildBaseReproductionProbe` with `merge: true`. The sweep dependency
  builder forwards them at `src/lib/sweep.ts:6943` and line 6954, and supplies
  `redBaseRefreshFactsFromRest` at line 6941. Thus the inputs are GitHub compare
  facts, import closures read from git trees, and test results from a trial merge.
- `assessRefresh` reads refresh history, memoized refusals, main's changed paths
  since the head's merge base, failing test files and their import closures. For
  arms other than base-red it also counts the PR's own paths reaching the red.
  An unreadable compare or closure stays unknown rather than becoming an empty set.
- `refreshRecordsFromLedger` (`src/lib/base-reproduction.ts:363`) builds history
  by PR, across heads. `refreshedOnSameRed` (line 383) compares checks and failing
  files. Sweep history starts at `src/lib/sweep.ts:29639`; `readRefreshHistory`
  at line 29686 uses the retained union when the live span cannot cover the PR's
  lifetime, and preserves an unreadable history as unknown.
- `admissionClearance` (`src/lib/sweep.ts:29773`) reuses a recorded positive
  clearance for a held or skipped head, otherwise calls `assessRefresh`.
  The base-fixed/reproduction arm calls it at line 34764 after its main probe.
  The recovered base-red arm calls it at line 34332 when history is unreadable;
  complete-history recovery retains its existing `decideBaseRed` route. It is
  therefore incorrect to say every refresh always re-runs this clearance.
- `pressRefresh` (`src/lib/sweep.ts:29777`) checks `repairRefreshAllowed` before
  `updateBranch`. `buildRefreshValueGate` (line 17687) uses `decideRefresh` in
  `src/lib/refresh-value.ts:84`; clearance is not a completed refresh receipt.

The fix lane also participates: `src/cli/commands/fix.ts:4653` calls
`assessRefreshClearance` for the changed-path trigger from `decideRedBaseRefresh`
(`src/lib/sweep.ts:9556`). `refreshWhenMainAlreadyFixes`
(`src/cli/commands/fix.ts:3863`) instead checks prior refresh history at line 3870
and requires a trial merge whose suites actually ran and passed. These are
distinct producers of `fix.base_refreshed`.

The shared clearance refuses a repeat with no new counted main path, a complete
prefilter with no path reaching the red, and a trial merge that reproduces it.
A clear trial merge permits refresh. Fileless, partial or unrunnable evidence
preserves the existing fallback only when readable history and own-diff evidence
do not require proof from a clear trial merge. No refresh count or timer replaces
those decisions. The sweep records the evidence and reason in `refresh.clearance`.

## Observation is not the refresh policy

`observeCiRefreshDeferrals` (`src/lib/ci-refresh-prevention.ts:8`) only observes
retained `sweep.update_branch.pending_guard` deferrals. It validates and deduplicates
observations and reports `efficacyClaim: "none"` and `savedCiRuns: null` at line 37.
It decides no refresh and proves neither current CI state nor saved runs, CPU or
cash. A refresh-policy change does not belong in this observer.

## Existing refresh-arm work to preserve

These implementations and their regression evidence are already in this tree;
later work must build on them rather than re-derive their rules. The commit/PR
references below identify repository provenance, not a fresh API merge-state audit.

| Task | Existing mechanism | Regression evidence |
| --- | --- | --- |
| W1-T8396 | Main-path/import reach, trial-merge clearance, and same-red history across heads; the PR's own red goes to repair. `97e3f9136d`, #11085. | `test/a-red-the-pr-caused-is-fixed-not-refreshed.test.ts` |
| W1-T8533 | Refresh history and refusal memos survive rotation; unreadable history is explicit and cannot authorize an unproven refresh. `e7ca96a486`, #11167. | `test/a-refresh-decision-reads-history-that-survives-ledger-rotation.test.ts` |
| W1-T10065 | A code-scanning alert names its source file, so an unrelated harness change cannot treat it as fileless. `5ebc934c58`, #12651. | `test/a-code-scanning-fix-round-is-not-traded-for-a-base-refresh.test.ts` |
| W1-T13156 | Light-pass fixed-on-main and no-commit-fix hand-offs enter one whole-snapshot refresh admission; fan-out presses nothing and value still gates the press. `c19d794f59`, #20247. | `test/sweep/a-light-pass-head-whose-red-main-already-fixed-enters-the-refresh-admission.test.ts` |

## Available ledger evidence and the cited run

I parsed the supplied, uncommitted `.rmd-evidence/W1-T16643.ledger.ndjson` and its
summary. The window is `[2026-12-07T08:34:54.820Z, 2026-12-21T08:34:54.820Z)`.
All 76 rows fall inside it, spanning 57 PRs; the earliest selected timestamp is
`2026-12-07T20:39:57.279Z` and the newest is `2026-12-21T00:37:41.119Z`.

| Step | Rows | Recorded disposition |
| --- | ---: | --- |
| `fix.base_refreshed` | 36 | Refresh recorded by the fix lane |
| `sweep.base_fixed.refresh` | 22 | 10 updated, 9 value-skip, 3 head-moved |
| `sweep.base_red.refresh` | 18 | 13 updated, 5 value-skip |

Thus 59 rows record refreshes, 14 record value skips and 3 record a moved head.
Those counts establish activity, not wasted CI or a defect. The supplied summary
reports 1 live source, 0 plain archives, 163 gzip archives and no unread archives;
I did not independently inspect host archives. The host state directory is denied
to this worker. The extract contains only these three steps, so it cannot join
clearance/decision evidence to later head and CI outcomes.

QUESTION: What defect do the cited W1-T16237 run's ledger rows establish?
CURRENT_ASSUMPTION: UNKNOWN; no such run evidence is available in the permitted corpus.
IMPACT_IF_WRONG: low

The same parser that counted all 76 rows found none containing `W1-T16237` or
`57e63850f847c6a4d5fe5fc26ae0d314937b0b8a`. That is an absence in this selected
corpus, not proof of absence from host history. I read that commit from this
checkout: its subject and changed files concern W1-T16242's introduced-advisory
Dependabot hold (#21955), not evidence diagnosing the cited run. Its sweep still
contains `assessRefresh` at line 27982 and the clearance call at line 28007.
Current W1-T16237 source/tests describe a held Dependabot head whose failing spec
main changed; those fixtures establish implemented behavior, not a live incident's
cause. Neither the commit identity nor those fixtures supplies the missing ledger.

## Where a later change belongs

No corrective refresh-policy change is justified by the available run evidence.
For a subsequently demonstrated clearance defect, start at
`src/lib/sweep.ts:29741` (`assessRefresh` input assembly); a defect in the shared
clearance rule belongs at `src/lib/base-reproduction.ts:306`
(`decideRefreshClearance`), with the fix-lane caller checked too. These are
conditional ownership pointers, not a finding that either function is defective.
Until decision, clearance and later CI outcomes can be joined for the cited run,
the evidence points to no specific corrective edit.

## Refresh rows joined to decision, clearance and later outcome

Recon only; no source or policy change. This section supersedes the earlier
statement above that the extract could not join clearance and decision evidence to
later outcomes: the W1-T18198 extract carries all eleven steps and does join.

**The window of the joined ledger rows** is `[2026-12-10T11:23:30.422Z,
2026-12-24T11:23:30.422Z)`; the newest row read is `2026-12-24T11:23:09.269Z`. The
extract holds 6098 rows (1 live source, 248 gzip archives, none unread). Steps
joined: `fix.base_refreshed` 43, `sweep.base_fixed.refresh` 23,
`sweep.base_red.refresh` 15, `sweep.update_branch.updated` 138 (the 219 selected
rows, over 168 PRs, 2026-12-10T13:44:50Z to 2026-12-24T09:21:17Z), joined to
`sweep.refresh.decided` 409, `sweep.refresh.outcome` 408, `refresh.clearance` 284,
`review.posted` 2841, `sweep.ci_gate_reaggregated` 94 and `pr.terminal` 1843.
`pr.merged` has 0 rows in the window; `pr.terminal` (`state` merged or closed)
supplies the terminal outcome instead. Re-derive the counts from those rows by the
rules below.

### Join rules

- Key: PR number (from `pr_number`, else the `pr_url` tail) and `head_sha`.
- Decision: the latest `sweep.refresh.decided` row for the same PR and head at or
  before the refresh row. Clearance: the same, from `refresh.clearance`. A side
  with no such row is printed `MISSING`, never assumed.
- Later head: the first distinct `head_sha` for the PR on any non-terminal row
  after the refresh row. Its verdict is the last `review.posted` `state` for that
  head (`remudero-review` context preferred); its CI outcome is the count and last
  `sibling_name` of `sweep.ci_gate_reaggregated` rows for that head, or `none`
  when no such row exists. Terminal: the first `pr.terminal` after the refresh.
- Rows with outcome `value-skip` or `head-moved` did not refresh a head; they are
  `NO-REFRESH`, neither useful nor wasted.
- Same red: a later refresh on a different head of the same PR whose checks and
  failing test files overlap this row's, following `refreshedOnSameRed`
  (`src/lib/base-reproduction.ts:388`). Checks come from `red_checks`,
  `check_names`, `check_name`, else the clearance row; an unknown check set matches.
- A joined row whose decision, later head or terminal outcome cannot be read is
  classed UNKNOWN and is never counted as wasted.

### Counts

| Class | Rows |
| --- | ---: |
| USEFUL (merged after the refresh, nothing refreshed again on the same red) | 171 |
| WASTED, refreshed again on the same red | 30 |
| WASTED, PR closed unmerged after the refresh | 2 |
| UNKNOWN (no later head readable) | 2 |
| NO-REFRESH (value-skip 11, head-moved 3) | 14 |
| Total selected rows | 219 |

The wasted refresh count is **32 of 205 refreshes** (30 same-red + 2 closed
unmerged), reported with UNKNOWN = 2 and the window above. A wasted refresh count
is a lower bound on cost, not a measure of CI minutes: it says a head was
refreshed again or the PR was abandoned, not that the refresh caused either.

Missing sides across the 219 rows: decision MISSING 0; clearance MISSING 143
(this extract does not establish whether those arms, chiefly
`sweep.update_branch.updated`, never write `refresh.clearance`, or whether its
rows fell outside the window); later head none 5 (3 are NO-REFRESH); no
`review.posted` for the later head 13; no `sweep.ci_gate_reaggregated` row for the
later head 207 (that step has only 94 rows, so "no such row" is the common case and
not a CI failure); no `pr.terminal` after the refresh 0.

### Join table

Columns: PR, refreshed head, row step/outcome, decision (`decision/path` of
`sweep.refresh.decided`), clearance (`refresh/evidence`), later head, later head's
`review.posted` verdict, `sweep.ci_gate_reaggregated` rows for the later head
(`none` = no such row), terminal state, class.

| PR | Head | Step | Decision | Clearance | Later head | review.posted | CI reaggregated | Terminal | Class |
| ---: | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 21983 | ed965a73 | fix:base_refreshed | refresh/fix-base-refresh | yes/unrunnable | 795fc27b | success | none | merged | USEFUL |
| 21980 | 0138d63e | update_branch.updated | refresh/ready-light | MISSING | 51213584 | success | none | merged | WASTED (same-red) |
| 21986 | f3e9295f | update_branch.updated | refresh/general | MISSING | b78e6ee9 | success | none | merged | USEFUL |
| 21980 | 51213584 | update_branch.updated | refresh/ready-light | MISSING | d473d0f1 | success | none | merged | USEFUL |
| 21985 | e8885b37 | update_branch.updated | refresh/ready-light | MISSING | b7e7bbc3 | success | none | merged | USEFUL |
| 21982 | 3e97a5b0 | update_branch.updated | refresh/ready-light | MISSING | c532729c | success | none | merged | USEFUL |
| 21993 | 4fde61cb | update_branch.updated | refresh/ready-light | MISSING | 932b7541 | success | none | merged | USEFUL |
| 22005 | c0360942 | update_branch.updated | refresh/ready-light | MISSING | 6d239ae7 | success | none | merged | USEFUL |
| 22013 | 0e0d5e44 | update_branch.updated | refresh/general | no/merged-probe | 66e50f4b | none | none | merged | USEFUL |
| 22010 | 961ae817 | update_branch.updated | refresh/general | MISSING | d1fb40e8 | failure | none | merged | USEFUL |
| 22048 | aaaf04a5 | update_branch.updated | refresh/general | MISSING | d737ca8f | success | none | merged | USEFUL |
| 22047 | b15feaa8 | update_branch.updated | refresh/general | MISSING | 3f5f3674 | success | none | merged | USEFUL |
| 22018 | 7497e3f2 | update_branch.updated | refresh/general | MISSING | d4449ee7 | success | none | merged | USEFUL |
| 22088 | f919e278 | update_branch.updated | refresh/general | no/merged-probe | 550d2a87 | success | none | merged | USEFUL |
| 22093 | cbbec9f2 | update_branch.updated | refresh/general | MISSING | 2e4cea98 | success | none | merged | USEFUL |
| 22139 | 81836c0e | base_red.refresh/updated | refresh/base-red | MISSING | 48247a61 | none | none | merged | USEFUL |
| 22139 | 48247a61 | base_red.refresh/value-skip | skip/base-red | MISSING | d8ef241b | success | none | merged | NO-REFRESH |
| 22114 | 00c41b51 | update_branch.updated | refresh/general | MISSING | b1ac25a4 | failure | none | merged | USEFUL |
| 22135 | 0c0fe654 | update_branch.updated | refresh/general | MISSING | 15ec85d7 | failure | none | merged | WASTED (same-red) |
| 22137 | 140d2591 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | b1ef0c03 | none | none | merged | USEFUL |
| 22137 | b1ef0c03 | base_fixed.refresh/value-skip | skip/base-red | yes/merged-probe | f33e3114 | success | none | merged | NO-REFRESH |
| 22145 | 7982b75b | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | 66c6c99a | success | none | merged | USEFUL |
| 22135 | 15ec85d7 | update_branch.updated | refresh/general | MISSING | 2790d300 | failure | none | merged | USEFUL |
| 22185 | 4ec9aa8a | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 3c956d83 | success | none | merged | USEFUL |
| 22202 | 397304f8 | update_branch.updated | refresh/ready-light | MISSING | 99fd24a7 | success | none | merged | WASTED (same-red) |
| 22215 | 1351f0ff | base_red.refresh/updated | refresh/base-red | MISSING | dc505be9 | none | 1 (remudero/ci-judge) | merged | USEFUL |
| 22198 | d11bc42b | update_branch.updated | refresh/ready-light | MISSING | ba8a806c | success | none | merged | USEFUL |
| 22197 | dd26b079 | update_branch.updated | refresh/general | MISSING | b41c8559 | none | none | merged | WASTED (same-red) |
| 22235 | f27e0831 | base_red.refresh/updated | refresh/base-red | yes/merged-probe | 3bb489f7 | success | none | merged | USEFUL |
| 22210 | 725b55a5 | update_branch.updated | refresh/ready-light | MISSING | d34015fe | success | none | merged | USEFUL |
| 22202 | 1f08f286 | base_red.refresh/updated | refresh/base-fixed-admission | yes/merged-probe | 57ca116b | success | none | merged | USEFUL |
| 22208 | 759c24e2 | base_red.refresh/updated | refresh/base-fixed-admission | yes/merged-probe | 9ecea9fd | success | none | merged | USEFUL |
| 22213 | dbbaf431 | base_red.refresh/updated | refresh/base-red | yes/merged-probe | dbebbb48 | success | none | merged | USEFUL |
| 22215 | dc505be9 | base_red.refresh/updated | refresh/base-red | yes/merged-probe | adcc1a9c | success | none | merged | USEFUL |
| 22197 | b41c8559 | update_branch.updated | refresh/general | MISSING | 442b04a8 | success | none | merged | USEFUL |
| 22194 | bff86ee5 | update_branch.updated | refresh/ready-light | MISSING | 2e27ee2b | success | none | merged | USEFUL |
| 22215 | 75d37998 | update_branch.updated | refresh/general | MISSING | 3fb6b9d8 | success | none | merged | WASTED (same-red) |
| 22214 | 68f393bb | update_branch.updated | refresh/ready-light | MISSING | 7ca761a1 | success | none | merged | USEFUL |
| 22193 | 672ea70e | update_branch.updated | refresh/ready-light | MISSING | 25bbaf57 | success | none | merged | WASTED (same-red) |
| 22199 | ea404e17 | update_branch.updated | refresh/ready-light | MISSING | 4e61f586 | success | none | merged | USEFUL |
| 22203 | 2e42a35f | update_branch.updated | refresh/ready-light | MISSING | 9c25bca6 | success | none | merged | WASTED (same-red) |
| 22215 | 3fb6b9d8 | update_branch.updated | refresh/ready-light | MISSING | 90710043 | success | none | merged | USEFUL |
| 22193 | 25bbaf57 | update_branch.updated | refresh/ready-light | MISSING | cd3209ba | success | none | merged | WASTED (same-red) |
| 22235 | 21807754 | update_branch.updated | refresh/ready-light | MISSING | 324ef5a3 | success | none | merged | WASTED (same-red) |
| 22203 | 9c25bca6 | update_branch.updated | refresh/ready-light | MISSING | 6f273ef1 | success | none | merged | WASTED (same-red) |
| 22234 | 0539c5b9 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 4c844bb4 | success | none | merged | USEFUL |
| 22193 | cd3209ba | update_branch.updated | refresh/ready-light | MISSING | c96847c1 | success | none | merged | WASTED (same-red) |
| 22203 | 6f273ef1 | update_branch.updated | refresh/ready-light | MISSING | 1e3c920b | success | none | merged | USEFUL |
| 22235 | 324ef5a3 | update_branch.updated | refresh/ready-light | MISSING | a382b7f3 | success | none | merged | WASTED (same-red) |
| 22262 | 95ca7b0c | update_branch.updated | refresh/ready-light | MISSING | d017504c | success | none | merged | WASTED (same-red) |
| 22193 | c96847c1 | update_branch.updated | refresh/ready-light | MISSING | c2eb2afb | success | none | merged | USEFUL |
| 22235 | 24a9e5e0 | update_branch.updated | refresh/ready-light | MISSING | 25717647 | success | none | merged | USEFUL |
| 22226 | 051db86b | update_branch.updated | refresh/ready-light | MISSING | 213624ce | success | none | merged | WASTED (same-red) |
| 22277 | c19270f9 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | c6402592 | success | none | merged | USEFUL |
| 22275 | 4e053861 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | f347a405 | success | none | merged | WASTED (same-red) |
| 22271 | bd904009 | update_branch.updated | refresh/ready-light | MISSING | 45620861 | success | none | merged | WASTED (same-red) |
| 22278 | 67ba8427 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | ab2a543a | failure | 1 (remudero/ci-judge) | merged | WASTED (same-red) |
| 22268 | f6cc7c82 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 5ea23c7f | success | none | merged | WASTED (same-red) |
| 22226 | 213624ce | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 62cffd01 | none | none | merged | WASTED (same-red) |
| 22262 | e52f9370 | update_branch.updated | refresh/ready-light | MISSING | 4d72b025 | success | none | merged | WASTED (same-red) |
| 22275 | f347a405 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 5f3ea8f3 | success | none | merged | USEFUL |
| 22278 | ab2a543a | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 4a532817 | failure | none | merged | USEFUL |
| 22271 | 45620861 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | aa29992c | success | none | merged | USEFUL |
| 22262 | 4d72b025 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | e2bd5b19 | success | none | merged | USEFUL |
| 22268 | 5ea23c7f | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 6b2a3568 | success | none | merged | USEFUL |
| 22270 | 1b192c20 | update_branch.updated | refresh/general | MISSING | b74e02af | success | none | merged | USEFUL |
| 22226 | 62cffd01 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | f315d77f | success | none | merged | USEFUL |
| 22250 | f1a2fe80 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | c02f76a4 | success | 2 (baseline-monotonic) | merged | USEFUL |
| 22262 | e2bd5b19 | update_branch.updated | refresh/ready-light | MISSING | 2a877530 | success | none | merged | WASTED (same-red) |
| 22226 | f315d77f | update_branch.updated | refresh/ready-light | MISSING | d4824b46 | success | none | merged | USEFUL |
| 22262 | 2a877530 | update_branch.updated | refresh/ready-light | MISSING | e0c72dc7 | success | none | merged | WASTED (same-red) |
| 22262 | e0c72dc7 | update_branch.updated | refresh/ready-light | MISSING | 2d89a18d | success | none | merged | USEFUL |
| 22301 | fdc0c41e | update_branch.updated | refresh/ready-light | MISSING | 4ebf1836 | success | none | merged | WASTED (same-red) |
| 22301 | 4ebf1836 | update_branch.updated | refresh/ready-light | MISSING | 41c4fd10 | success | none | merged | USEFUL |
| 22318 | fa055964 | update_branch.updated | refresh/ready-light | MISSING | d45f7f7b | success | none | merged | USEFUL |
| 22327 | 432f01d4 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 01e2ed02 | none | none | merged | USEFUL |
| 22346 | 787a5054 | update_branch.updated | refresh/general | MISSING | 35279ccf | success | none | merged | USEFUL |
| 22327 | 01e2ed02 | fix:base_refreshed | refresh/fix-base-refresh | yes/partial | c218dc30 | success | none | merged | USEFUL |
| 22361 | 04bed961 | update_branch.updated | refresh/ratchet-collision | MISSING | dfefca9f | success | none | merged | USEFUL |
| 22340 | 2f911a92 | update_branch.updated | refresh/ready-light | MISSING | 9048176d | success | none | merged | USEFUL |
| 22394 | ac889998 | update_branch.updated | refresh/ready-light | MISSING | 0e6dfd34 | success | none | merged | USEFUL |
| 22409 | d4a5ae59 | update_branch.updated | refresh/ready-light | MISSING | 9247f8c7 | success | none | merged | USEFUL |
| 22415 | 592c970e | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | 28c8b4c3 | success | none | merged | USEFUL |
| 22372 | e2d0e1b9 | update_branch.updated | refresh/ready-light | MISSING | 2a593d1b | success | none | merged | USEFUL |
| 22417 | 45d2285b | update_branch.updated | refresh/ready-light | MISSING | fd44c603 | success | none | merged | USEFUL |
| 22400 | e320371d | update_branch.updated | refresh/general | MISSING | aa2c29ad | success | none | merged | USEFUL |
| 22434 | e4d16eea | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | none | - | - | merged | UNKNOWN (no-later-head) |
| 22470 | 0269b3c4 | base_fixed.refresh/value-skip | skip/base-red | yes/merged-probe | f040c32c | success | 1 (remudero/ci-judge) | merged | NO-REFRESH |
| 22470 | f040c32c | base_fixed.refresh/value-skip | skip/base-red | yes/merged-probe | none | - | - | merged | NO-REFRESH |
| 22535 | 20641204 | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | 65545405 | success | none | merged | USEFUL |
| 22547 | f5e75535 | update_branch.updated | refresh/ready-light | MISSING | b5c1a7ad | failure | none | merged | USEFUL |
| 22567 | 4e325f43 | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | 0a0ce628 | success | none | merged | USEFUL |
| 22574 | c3718ed5 | base_red.refresh/value-skip | skip/base-red | yes/merged-probe | 76f8583b | success | none | merged | NO-REFRESH |
| 22579 | ee75dee1 | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | 5cfd8819 | none | none | closed | WASTED (same-red) |
| 22596 | bdd8faaf | base_fixed.refresh/value-skip | skip/base-red | yes/merged-probe | bcd0a0d6 | success | none | merged | NO-REFRESH |
| 22596 | bdd8faaf | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | bcd0a0d6 | success | none | merged | USEFUL |
| 22579 | a70ea414 | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | aa762a2c | none | none | closed | WASTED (closed) |
| 22602 | 811e58a3 | base_fixed.refresh/head-moved | refresh/base-fixed-admission | yes/merged-probe | b059b3d5 | success | none | merged | NO-REFRESH |
| 22601 | cce18a04 | base_fixed.refresh/updated | refresh/base-red | yes/partial | 71bedc0c | failure | none | merged | USEFUL |
| 22639 | ba699a38 | base_fixed.refresh/value-skip | skip/base-red | yes/merged-probe | 5edf0a7c | success | none | merged | NO-REFRESH |
| 22639 | ba699a38 | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | 5edf0a7c | success | none | merged | USEFUL |
| 22646 | 0395daa6 | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | 924c0e14 | success | none | merged | USEFUL |
| 22693 | 721d63ea | base_fixed.refresh/value-skip | skip/base-red | yes/merged-probe | none | - | - | merged | NO-REFRESH |
| 22687 | 138c34b6 | update_branch.updated | refresh/ready-light | MISSING | f06ee6ce | success | none | merged | USEFUL |
| 22733 | 053c4e8f | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | 1b923173 | failure | none | merged | USEFUL |
| 22772 | 21b6f3af | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 067f0883 | failure | none | merged | USEFUL |
| 22765 | 7d31d0bc | update_branch.updated | refresh/general | MISSING | 7b6734ab | success | none | merged | USEFUL |
| 22771 | 0e6d021c | base_red.refresh/updated | refresh/base-red | MISSING | d998bfc7 | success | none | merged | USEFUL |
| 22786 | 2adc4f65 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 1ccfee05 | success | none | merged | USEFUL |
| 22786 | 2adc4f65 | base_fixed.refresh/head-moved | refresh/base-red | yes/merged-probe | 1ccfee05 | success | none | merged | NO-REFRESH |
| 22790 | 1a52d35a | fix:base_refreshed | refresh/fix-base-refresh | yes/unrunnable | 6899eef3 | none | 1 (remudero/ci-judge) | merged | USEFUL |
| 22766 | 5501b757 | update_branch.updated | refresh/general | MISSING | ce2547bf | failure | none | merged | USEFUL |
| 22792 | e29e9900 | base_red.refresh/value-skip | skip/base-red | MISSING | 9620b38d | failure | none | merged | NO-REFRESH |
| 22792 | e29e9900 | base_red.refresh/updated | refresh/base-red | MISSING | 9620b38d | failure | none | merged | USEFUL |
| 22800 | 002decd3 | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | d3d379f5 | success | none | merged | USEFUL |
| 22802 | 6e830859 | base_fixed.refresh/value-skip | skip/base-red | yes/merged-probe | b0ce9c27 | success | none | merged | NO-REFRESH |
| 22802 | 6e830859 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | b0ce9c27 | success | none | merged | USEFUL |
| 22806 | 078cf897 | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | 7285bebf | success | none | merged | WASTED (same-red) |
| 22804 | 1ed924a9 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 6bfe2a26 | success | none | merged | USEFUL |
| 22792 | 8ed82b21 | update_branch.updated | refresh/general | MISSING | ccaaf9b7 | failure | none | merged | WASTED (same-red) |
| 22784 | 604fd1e8 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 8e6f71c0 | success | none | merged | USEFUL |
| 22806 | 8394a87e | update_branch.updated | refresh/general | MISSING | 20514867 | failure | none | merged | WASTED (same-red) |
| 22799 | 346fb46b | update_branch.updated | refresh/general | MISSING | b3605f98 | failure | none | closed | WASTED (closed) |
| 22792 | ccaaf9b7 | update_branch.updated | refresh/general | MISSING | 39998306 | failure | none | merged | WASTED (same-red) |
| 22814 | 4499176a | update_branch.updated | refresh/general | MISSING | 702a85a1 | failure | none | merged | USEFUL |
| 22839 | e3b23d1d | update_branch.updated | refresh/general | MISSING | none | - | - | closed | UNKNOWN (no-later-head) |
| 22808 | da6bc9ee | update_branch.updated | refresh/general | MISSING | 27063234 | success | none | merged | USEFUL |
| 22806 | 8814eb66 | update_branch.updated | refresh/general | no/fileless | 0a8433a9 | success | none | merged | USEFUL |
| 22852 | f7852d5a | base_red.refresh/updated | refresh/base-red | MISSING | 4a133b33 | success | none | merged | USEFUL |
| 22859 | e05288e8 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 8d45b96b | success | none | merged | USEFUL |
| 22792 | 39998306 | update_branch.updated | refresh/general | MISSING | 50ff5ad9 | failure | none | merged | USEFUL |
| 22853 | c855fe75 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | eb500199 | failure | 1 (remudero/ci-judge) | merged | USEFUL |
| 22867 | b1f00284 | base_fixed.refresh/value-skip | skip/base-red | yes/merged-probe | fbb09a1a | success | none | merged | NO-REFRESH |
| 22868 | 5baab3dd | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | 5324481c | success | none | merged | USEFUL |
| 22867 | b1f00284 | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | fbb09a1a | success | none | merged | USEFUL |
| 22819 | b88acf7a | update_branch.updated | refresh/general | MISSING | 6eba282e | success | none | merged | USEFUL |
| 22870 | e3e9b172 | update_branch.updated | refresh/general | MISSING | 8b5cfc9a | failure | none | merged | USEFUL |
| 22844 | 52fddec6 | update_branch.updated | refresh/general | MISSING | 88760e3f | success | none | merged | USEFUL |
| 22884 | fcfec056 | update_branch.updated | refresh/ready-light | MISSING | 9bccbed6 | success | none | merged | USEFUL |
| 22894 | 3c48548d | update_branch.updated | refresh/general | MISSING | 167dee5e | success | 1 (remudero/ci-judge) | merged | USEFUL |
| 22886 | 6d9f8728 | update_branch.updated | refresh/general | MISSING | e4a7da4f | failure | none | merged | USEFUL |
| 22931 | befa7227 | update_branch.updated | refresh/ready-light | MISSING | 14179781 | success | none | merged | USEFUL |
| 22940 | 8d3d53b1 | update_branch.updated | refresh/ready-light | MISSING | 56dd3732 | success | none | merged | USEFUL |
| 22938 | 5c911973 | update_branch.updated | refresh/ready-light | MISSING | cc0c14ba | success | none | merged | USEFUL |
| 22944 | 51ec31c4 | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | 0814597d | failure | none | merged | USEFUL |
| 22951 | 78dd0032 | update_branch.updated | refresh/ready-light | MISSING | b604018d | success | none | merged | USEFUL |
| 22944 | 6ee4a351 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 02919e98 | success | none | merged | USEFUL |
| 22969 | 05b836e6 | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | 8210db2f | none | none | merged | USEFUL |
| 22973 | e69bfbe5 | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 918d17cc | success | none | merged | USEFUL |
| 22963 | d2dec851 | base_fixed.refresh/head-moved | refresh/base-red | yes/merged-probe | none | - | - | merged | NO-REFRESH |
| 22969 | 8210db2f | base_red.refresh/updated | refresh/base-red | yes/merged-probe | 7646fb18 | success | none | merged | USEFUL |
| 22993 | 767067c7 | update_branch.updated | refresh/general | MISSING | 55defadb | failure | none | merged | USEFUL |
| 22990 | 1232355a | update_branch.updated | refresh/general | MISSING | 9cac6a25 | failure | none | merged | USEFUL |
| 22994 | b7fcd3aa | update_branch.updated | refresh/general | MISSING | ba9ce92b | success | none | merged | USEFUL |
| 23031 | 201b4fdb | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | 62c8cca2 | success | none | merged | USEFUL |
| 23031 | 1a54dfec | update_branch.updated | refresh/ready-light | MISSING | 3d738cf4 | success | none | merged | USEFUL |
| 23082 | ad975986 | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | 9994e775 | success | none | merged | USEFUL |
| 23113 | 54779281 | update_branch.updated | refresh/ready-light | MISSING | abede212 | success | none | merged | USEFUL |
| 23100 | e3b99d7d | update_branch.updated | refresh/ready-light | MISSING | a1d06fd6 | success | none | merged | USEFUL |
| 23143 | d35bdc89 | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | fb765787 | failure | none | merged | USEFUL |
| 23117 | 36a09e86 | update_branch.updated | refresh/general | MISSING | 0eb5e00e | success | none | merged | USEFUL |
| 23154 | db0d6ec3 | update_branch.updated | refresh/ready-light | MISSING | 386feb83 | success | none | merged | USEFUL |
| 23114 | d9b4271f | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 95747434 | success | none | merged | USEFUL |
| 23148 | 69f1048b | update_branch.updated | refresh/ready-light | MISSING | 1f8d846f | success | none | merged | USEFUL |
| 23122 | 75998cdd | update_branch.updated | refresh/general | MISSING | da183498 | success | none | merged | USEFUL |
| 23116 | f24bac1d | update_branch.updated | refresh/ready-light | MISSING | 2cdf666c | success | none | merged | USEFUL |
| 23133 | de505825 | update_branch.updated | refresh/ready-light | MISSING | ae821f20 | success | none | merged | USEFUL |
| 23174 | 6d64ca57 | update_branch.updated | refresh/general | MISSING | 975b831b | success | none | merged | USEFUL |
| 23188 | 28042116 | update_branch.updated | refresh/general | MISSING | e71fa21f | failure | none | merged | WASTED (same-red) |
| 23165 | 7d455888 | update_branch.updated | refresh/ready-light | MISSING | 66955a10 | success | none | merged | USEFUL |
| 23163 | c5f4267e | update_branch.updated | refresh/ready-light | MISSING | 1f9e4e63 | success | none | merged | USEFUL |
| 23188 | 31e4cf86 | update_branch.updated | refresh/ready-light | MISSING | 32fefe79 | success | none | merged | USEFUL |
| 23149 | bc0d9482 | update_branch.updated | refresh/general | MISSING | f665d855 | success | none | merged | USEFUL |
| 23180 | dc0d2c5e | update_branch.updated | refresh/general | MISSING | 021b437c | success | none | merged | USEFUL |
| 23215 | 5cec6769 | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | d19ca69c | success | none | merged | USEFUL |
| 23231 | 0b3a9abb | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | c117046f | success | none | merged | USEFUL |
| 23222 | 52b901ad | update_branch.updated | refresh/ready-light | MISSING | 5b982d5d | success | none | merged | USEFUL |
| 23250 | e87b241b | update_branch.updated | refresh/ready-light | MISSING | 777571b5 | success | none | merged | USEFUL |
| 23193 | 1ccceebb | update_branch.updated | refresh/general | MISSING | df959fb4 | success | none | merged | USEFUL |
| 23270 | ad6d0f3f | base_fixed.refresh/updated | refresh/base-red | yes/merged-probe | 97af89d3 | success | none | merged | USEFUL |
| 23270 | 97af89d3 | update_branch.updated | refresh/ready-light | MISSING | 253ae166 | failure | none | merged | USEFUL |
| 23220 | edbce06e | update_branch.updated | refresh/ready-light | MISSING | f6554470 | success | none | merged | USEFUL |
| 23284 | d0f21abd | update_branch.updated | refresh/ready-light | MISSING | d4404da6 | failure | none | merged | USEFUL |
| 23317 | 61719cb5 | update_branch.updated | refresh/general | MISSING | 7bf7e4c6 | success | none | merged | USEFUL |
| 23325 | 0be0286f | update_branch.updated | refresh/ready-light | MISSING | 4e5ab56d | success | none | merged | WASTED (same-red) |
| 23297 | f35ef399 | update_branch.updated | refresh/general | MISSING | 4a218f85 | success | none | merged | USEFUL |
| 23325 | 4e5ab56d | update_branch.updated | refresh/ready-light | MISSING | e2639145 | success | none | merged | USEFUL |
| 23327 | 89df2ddd | update_branch.updated | refresh/general | MISSING | 443e5111 | success | none | merged | USEFUL |
| 23321 | b240b909 | update_branch.updated | refresh/general | MISSING | d819cf35 | success | none | merged | USEFUL |
| 23326 | 625987a8 | update_branch.updated | refresh/general | MISSING | 6d0c3a6a | success | none | merged | USEFUL |
| 23365 | 6f7d6fff | update_branch.updated | refresh/ready-light | MISSING | 57fa0c48 | success | none | merged | USEFUL |
| 23376 | 71478c6c | fix:base_refreshed | refresh/fix-base-refresh | yes/merged-probe | 65f4d76e | none | none | merged | USEFUL |
| 23376 | 65f4d76e | fix:base_refreshed | refresh/fix-base-refresh | yes/fileless | ba6079cf | none | none | merged | USEFUL |
| 23384 | 2117aa5b | update_branch.updated | refresh/ready-light | MISSING | 256288de | success | none | merged | USEFUL |
| 23386 | 1f144d5a | update_branch.updated | refresh/ready-light | MISSING | 21188f2b | success | none | merged | USEFUL |
| 23390 | 74db3c04 | update_branch.updated | refresh/ready-light | MISSING | 2014fdaf | success | none | merged | USEFUL |
| 23396 | 0cbd6efe | update_branch.updated | refresh/general | MISSING | 3c70c0fd | success | none | merged | USEFUL |
| 23397 | 4d05a5cc | update_branch.updated | refresh/ready-light | MISSING | db2584e0 | success | none | merged | USEFUL |
| 23399 | 909b0cb7 | update_branch.updated | refresh/ready-light | MISSING | 29dc5713 | success | none | merged | USEFUL |
| 23448 | 4d5cfc34 | update_branch.updated | refresh/general | MISSING | 72f9a4e7 | success | none | merged | USEFUL |
| 23484 | 0fdfa96d | update_branch.updated | refresh/ready-light | MISSING | fd5e380c | success | none | merged | USEFUL |
| 23483 | 184441c1 | update_branch.updated | refresh/ready-light | MISSING | a2bd7dad | success | none | merged | USEFUL |
| 23474 | 05f13888 | update_branch.updated | refresh/general | MISSING | d08ee0f9 | success | none | merged | USEFUL |
| 23522 | fcc8daea | update_branch.updated | refresh/general | MISSING | c19e12f8 | failure | none | merged | USEFUL |
| 23537 | 09287629 | update_branch.updated | refresh/general | MISSING | b8efd24d | failure | none | merged | USEFUL |
| 23528 | 78fff8fd | update_branch.updated | refresh/general | MISSING | f6372429 | failure | none | merged | USEFUL |
| 23554 | 93228111 | update_branch.updated | refresh/general | MISSING | 3584d067 | success | none | merged | USEFUL |
| 23587 | 50a16b07 | update_branch.updated | refresh/ready-light | MISSING | a36beb62 | success | none | merged | USEFUL |
| 23540 | dc3cadde | update_branch.updated | refresh/general | MISSING | ed655714 | success | none | merged | USEFUL |
| 23596 | e59ce216 | update_branch.updated | refresh/general | MISSING | 01034a5a | success | none | merged | USEFUL |
| 23623 | e58992e2 | update_branch.updated | refresh/general | MISSING | 3db57c7f | success | none | merged | USEFUL |
| 23616 | 6b0e18f2 | update_branch.updated | refresh/general | MISSING | ca6cb288 | success | none | merged | USEFUL |
| 23628 | fa53572d | update_branch.updated | refresh/ready-light | MISSING | 3c650e94 | success | none | merged | USEFUL |
| 23643 | ae38a955 | update_branch.updated | refresh/ready-light | MISSING | 7f3b6cdd | success | none | merged | USEFUL |
| 23650 | 855f2ecd | base_red.refresh/updated | refresh/base-red | MISSING | 3d9f09f5 | success | none | merged | USEFUL |
| 23661 | 7f303181 | update_branch.updated | refresh/ready-light | MISSING | 2598f2f1 | success | none | merged | USEFUL |
| 23658 | 31089b4c | update_branch.updated | refresh/general | MISSING | 9a5d4374 | failure | none | merged | USEFUL |
| 23666 | 4e7cb236 | update_branch.updated | refresh/ready-light | MISSING | 6bb5069b | success | none | merged | USEFUL |
| 23673 | 9d814ff6 | update_branch.updated | refresh/ready-light | MISSING | f07ded39 | success | none | merged | USEFUL |

Next step: no refresh-policy change is filed by this section. Any such task should
cite the counts above with their UNKNOWN count and window, and first establish why
143 rows carry no clearance.
