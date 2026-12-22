# Compare intervening commits for ledger reader and board glance conflicts

The endpoint trees leave the ledger reader and board glance unchanged, but the requested range points backwards in history.

range: edeca4289a..c7c1a75278

ledger reader verdict: untouched

board glance verdict: untouched

## Endpoint and ancestry evidence

Inspected from checkout HEAD and local `origin/main` at
`f69f370948488b87c031827df9ad1287a6019260` (zero divergence).
The requested main snapshot is pinned to `c7c1a75278`; it is not this checkout's current main.
All evidence below comes from committed objects, not the recon's descriptions or live ledger state.

| Endpoint | Full commit | Commit date (UTC) |
| --- | --- | --- |
| Requested base | `edeca4289ab2cbfa6db8e02347350cca480cd167` | 2026-12-19 06:39:34 |
| Requested main snapshot | `c7c1a75278787792cce6eedc233fe1f5fdb8b097` | 2026-12-18 20:06:09 |

`git rev-list --left-right --count edeca4289a...c7c1a75278` returns `36 0`:
`c7c1a75278` is an ancestor of `edeca4289a`, not an advance from it.
`git log --oneline edeca4289a..c7c1a75278` therefore has no entries.
This empty forward set does not imply equal trees: the endpoint diff changes 62 paths.
The positive control is `git log --reverse --name-only c7c1a75278..edeca4289a`,
which returns the 36 commits inventoried below. That reverse range excludes `c7c1a75278`
and includes `edeca4289a`. Reading the requested tree diff in its written direction
reverses those changes; it is not evidence of 36 newly landed commits on the named main snapshot.

## Reader and glance boundaries

Here, the ledger reader means `src/lib/status.ts` (live, tail, bounded and memoized readers),
`src/lib/ledger-union.ts` (rotation union), and `src/lib/ledger-day-rows.ts` (the day-cost reader).
The board glance means `src/lib/board.ts` and `src/lib/glance.ts`, including their spend input wiring.
The verdicts concern changes to these implementations, not a claim that every runtime input stayed constant.

At `c7c1a75278`, `board.ts:424-425` supplies real day rows from
`readLedgerDayRows(dirname(deps.ledgerPath), nowMs).rows` to `computeGlanceSpend` on the
default/live-tail path; an explicitly supplied non-tail reader uses its own rows.
`board.ts:434` defaults snapshot reads to `readLedgerLines`, and `board.ts:782` uses
`readLedgerTail` for route caching. `ledger-day-rows.ts:129` constructs the incremental
union and `:287` exposes the process reader. `glance.ts:80-85` accepts the day rows and
overrides today's cost only: weekly spend still comes from `lines`.
These are endpoint-qualified references; they do not describe the later weekly-reader implementation at HEAD.

`git diff edeca4289a c7c1a75278 -- src/lib/status.ts src/lib/ledger-union.ts src/lib/ledger-day-rows.ts src/lib/board.ts src/lib/glance.ts`
is empty. As a stronger control, `git ls-tree` at both endpoints returns these identical blobs:

| Path | Blob at both endpoints |
| --- | --- |
| `src/lib/board.ts` | `21e77ccf5d5643a53033c82cf4f06fc00199bc0e` |
| `src/lib/glance.ts` | `d997524b4337af2ecb07e91243ac4c41b15f266f` |
| `src/lib/ledger-day-rows.ts` | `bfb1c67b811f0d12097c415ee46619e5509c2649` |
| `src/lib/ledger-union.ts` | `cdf394391e6071d5fe08be05922852f86a8f9859` |
| `src/lib/status.ts` | `6986392f6911a04b496ebbc17c45b644fa20a06e` |

The broader changed-path sweep also returns no paths for
`git diff --name-only c7c1a75278 edeca4289a -- 'src/lib/*ledger*' 'src/lib/*board*' 'src/lib/*glance*' src/lib/status.ts`.
The complete 62-path diff is the positive control for that scoped absence.

## Implementation conflict assessment

There is no direct intervening edit to reconcile in either implementation between these endpoints.
A change confined to the five reader/glance files has no competing file edits from this interval.
This is a file-history assessment, not a trial merge of an unpublished patch or a runtime correctness proof.
The following adjacent changes still matter for integration:

- `9d4e355cc9` changes `src/lib/daemon.ts` so compaction runs asynchronously while sweeps continue,
  retaining a single in-flight compaction and logging its firing reason and outcome.
  The production producer is the self-target daemon wiring at `edeca4289a:src/cli/commands/daemon.ts:2626`
  and `:3503-3504`, which passes the compaction hooks into the daemon. Reader work must preserve
  tolerance of archive/live-file changes during operation; an untouched reader is not proof of unchanged scheduling.
- `60ad990403` adds light-pass wait reporting through daemon/sweep wiring and adds overdue-sweep evidence.
  `287a277f32` changes dependency-update CI classification, and `d9aa7d46d1` changes review admission
  while a fix round holds a branch. These affect ledger-producing behavior in `sweep.ts`, a module
  imported by glance. Inspection of its endpoint diff shows no changes to the day/week spend reducers
  or UTC window functions used by glance. Existing producers can nevertheless emit different activity rows.
- `8df5cb1131` changes pending-review owner attribution in `tick-read-worker.ts`; it is adjacent
  status input work, not a ledger parsing or glance spend implementation edit.

The later commits mentioned in recon are outside both endpoint sets:
`8ef361b8ef` changes board/glance/day-reader wiring for weekly rotation spend;
`0947db4f81` adds rotation-inflate accounting in `ledger-union.ts`; and
`228f5114d1` corrects lazy-bundle caller attribution there.
`git log edeca4289a..origin/main -- src/lib/board.ts src/lib/glance.ts src/lib/ledger-day-rows.ts src/lib/ledger-union.ts`
returns those three commits. They are relevant when implementing against current HEAD,
but cannot turn either pinned-range verdict into “touched.” Any implementation against current main
must use those installed interfaces rather than the older endpoint behavior described above.

## Commits and changed paths between the endpoints

Chronological ancestry order for `c7c1a75278..edeca4289a` (36 commits).
Paths come from each commit's `git show --format= --name-only`; together they cover the
62 distinct endpoint-diff paths. None edits a reader/glance file defined above.
Subjects are included for identification; conflict conclusions use the path lists and inspected diffs.

| Commit and subject | Changed paths |
| --- | --- |
| `60ad990403` feat: a light pass that is still running names the pull request and the step it waits… (W1-T17033) (#22776) | `src/cli/commands/sweep.ts`<br>`src/lib/daemon.ts`<br>`src/lib/sweep.ts`<br>`test/daemon/a-light-pass-that-is-still-running-names-what-it-waits-on.test.ts` |
| `4001a66af3` feat: verify live azure janitor archive enablement and filesystem placement (W1-T17386) (#22794) | `docs/docs-index.json`<br>`docs/research/host-janitor-archive-locus.md` |
| `ea523f5eab` feat: locate w1-t16534's authoritative task record and report the lookup verdict (W1-T17388) (#22793) | `docs/docs-index.json`<br>`docs/forensics/w1-t16534-task-record-lookup.md` |
| `6bb8be0f2e` chore(selector): record the missed edges into 3 suites (#22791) | `scripts/selector-edges/the-retro-and-auto-triage-reads-come-from-durable-digests.json`<br>`scripts/selector-edges/the-triage-claim-runs-git-off-the-daemon-loop.json`<br>`scripts/selector-edges/triage.json` |
| `962264854f` feat: recover and document the w1-t16731 task record (W1-T17389) (#22795) | `docs/forensics/recovered-task-records.md` |
| `8964c89f16` feat: trace the evaluated base of run 1795056386606 and restore the w1-t13212 task… (W1-T17378) (#22797) | `docs/audits/w1-t13212-record-and-evaluated-base.md`<br>`docs/docs-index.json` |
| `d032a511e2` chore(selector): record the missed edges into fix-lane-inherits-empty-scope-from-pr-diff.test.ts (#22796) | `scripts/selector-edges/fix-lane-inherits-empty-scope-from-pr-diff.json` |
| `bc23d3c64e` feat: the reaper's patch-id-equivalent class is fed by its production caller (W1-T14465) (#22798) | `src/run-task.ts`<br>`test/github/the-reapers-patch-id-class-is-wired-in-production.test.ts` |
| `85f147c720` feat: a coverage shard whose named flake recovers on retry, in a run that also left a… (W1-T14409) (#22772) | `scripts/test-with-retry.mjs`<br>`test/a-recovered-flake-keeps-its-coverage-shards-lcov.test.ts` |
| `9d4e355cc9` feat: the daemon keeps sweeping while a ledger compaction runs, and says when it doesn't (W1-T14480) (#22800) | `src/lib/daemon.ts`<br>`test/daemon-ledger-compaction-wiring.test.ts` |
| `fbff6c0846` feat: the defuse gardener counts a crossing covered by a merged or queued ops filing,… (W1-T14588) (#22790) | `src/lib/gate-gardener.ts`<br>`test/a-time-bomb-fixture-is-defused-before-it-reddens-main.test.ts` |
| `3af67e10c3` feat: a fix lane never adds a gate exclusion or baseline entry without the operator's… (W1-T14449) (#22766) | `src/cli/commands/fix.ts`<br>`src/lib/fix-round-gate-loosening.ts`<br>`src/lib/prompt-render.ts`<br>`test/fix-lane/a-fix-round-never-adds-a-gate-exclusion-without-the-operator-yes.test.ts`<br>`test/fix-lane/an-unfiled-scope-question-is-asked-once-and-granted-by-its-owner.test.ts` |
| `1b2756796b` feat: w1-t16913's authoritative record is resolved and the affected run is pinned… (W1-T17409) (#22803) | `docs/docs-index.json`<br>`docs/forensics/w1-t16913-authoritative-record.md` |
| `c253449685` chore(feedback): land pending filings (#22807) | `plan/feedback/evidence-coverage-ci-judge-cost.yaml`<br>`plan/feedback/evidence-coverage-feedback-summary-cost.yaml` |
| `81c46e46dd` feat: recover the w1-t16916 contract record and its incident ci run url into one… (W1-T17408) (#22805) | `docs/docs-index.json`<br>`docs/forensics/w1-t16916-contract-recovery.md` |
| `cf4370d2cd` feat: name the count gaps on the three benchmark_run_unavailable_reason catch arms,… (W1-T14509) (#22809) | `src/lib/benchmark-run.ts`<br>`src/run-task.ts`<br>`test/benchmark-nondispatch-attempts.test.ts`<br>`test/benchmark-worker-attempt-wiring.test.ts` |
| `2b902974be` chore(test): refresh recorded review inputs (#22802) | `test/fixtures/review-replay/sample.ndjson` |
| `287a277f32` feat: a dependency update red on a check an older green main commit passed is read as… (W1-T17122) (#22810) | `src/lib/sweep.ts`<br>`test/sweep/an-own-red-update-is-classified-while-mains-newest-run-is-pending.test.ts` |
| `b2f80806e4` feat: rmd next-task-id prints the ids it was refused on stderr when it holds none, so a… (W1-T17113) (#22812) | `src/run-task.ts`<br>`test/cli/a-refused-reservation-prints-no-id-on-stdout.test.ts` |
| `9ea921d8a1` feat: the affected w1-t16913 run's timed-out shards are compared with passing shards… (W1-T17410) (#22811) | `docs/docs-index.json`<br>`docs/forensics/w1-t16913-shard-load-comparison.md` |
| `8df5cb1131` feat: a green head carries a dead-owner fact only when the live pending status is… (W1-T14120) (#22813) | `src/lib/tick-read-worker.ts`<br>`test/review-status-pending.test.ts` |
| `e633e76cff` feat: read pr #22160's github api record and stored body and record them as the… (W1-T17419) (#22816) | `docs/audits/pr-22160-api-record.md`<br>`docs/docs-index.json` |
| `90da0a8ad4` feat: trace #22428 draft diagnostics through their downstream consumers (W1-T17414) (#22815) | `docs/forensics/inbox.md` |
| `0a88b4726b` feat: locate the missing w1-t14477 record and authorized runtime evidence (W1-T17413) (#22804) | `reports/followup-w1-t14477-runtime-evidence.md` |
| `d9aa7d46d1` feat: the sweep does not admit a review onto a branch a live fix round holds, so a long… (W1-T16959) (#22817) | `src/lib/sweep.ts`<br>`test/sweep/a-review-is-not-admitted-onto-a-branch-a-live-fix-round-holds.test.ts` |
| `6f2759c38f` feat: locate w1-t12826’s authoritative task record and recover its scope (W1-T17429) (#22821) | `docs/audits/w1-t12826-authoritative-record.md`<br>`docs/docs-index.json` |
| `fc97a4ab8a` feat: replay the stall and close-candidate steps over both halves of the trailing… (W1-T17424) (#22820) | `docs/audits/wider-gate-stall-replay.md`<br>`docs/docs-index.json` |
| `bdd033114d` chore(test): the test gardener proposes to adopt-durations 17 manifest row(s) (#22818) | `scripts/test-tier-manifest.json` |
| `14d06ab6cf` feat: locate w1-t15250's authoritative record and reconcile its acceptance criteria (W1-T17422) (#22823) | `docs/docs-index.json`<br>`docs/research/w1-t15250-authoritative-task-record.md` |
| `7611e14323` chore(test): refresh recorded review inputs (#22822) | `test/fixtures/review-replay/sample.ndjson` |
| `c5bbe32e6e` feat: locate w1-t17182's authoritative task record and record the source (W1-T17420) (#22825) | `docs/docs-index.json`<br>`docs/research/w1-t17182-authoritative-task-record.md` |
| `192ee33315` feat: join the replayed stall prs to their github outcomes and count the stalls a wider… (W1-T17425) (#22826) | `docs/audits/wider-gate-stall-outcomes.md`<br>`docs/docs-index.json` |
| `a12cec6081` feat: the production ops status landing preflight in buildcatalogplanreconcileinput is… (W1-T14579) (#22828) | `test/plan/merge-credit-and-status-reconcile-cover-both-catalogs.test.ts` |
| `8e5c70061e` chore(plan): regenerate docs/ORIENTATION.md (#22829) | `MASTER-PLAN.md`<br>`docs/ORIENTATION.md`<br>`plan/proposals.d/P52-block-with-no-observation-is-a-retry.yaml`<br>`plan/proposals.d/P78-acceptance-dialect-gaps.yaml`<br>`plan/proposals.d/P88-pre-push-verbs-workers-cannot-run.yaml`<br>`plan/proposals.d/P93-proof-injects-its-producer.yaml` |
| `c65feff46c` feat: recon: which catalogs reach the status projection and the dispatcher, so a… (W1-T16704) (#22827) | `plan/notes/w1-t13862-rebuild-credit-seam.md` |
| `edeca4289a` feat: an operator command in the daemon container runs when main moved only plan or… (W1-T14492) (#22784) | `scripts/write-only-ledger-step-baseline.json`<br>`src/lib/self-sync.ts`<br>`test/deploy-run-freshness-exempt.test.ts`<br>`test/self-sync-branch-guard.test.ts`<br>`test/self-sync-refusal-names-the-guard-env.test.ts`<br>`test/the-fleet-lanes-approve-runs-in-an-origin-main-tree.test.ts` |

## Validation and limits

The report did not exist in the inspected local `origin/main` tree, so none of its three
text acceptance proofs could already pass there. No source behavior is changed by this report.
The comparison used commit objects, ancestry counts, per-commit path lists, endpoint diffs,
source reads and matching blob identities. No runtime tests, live deployment observations,
GitHub mergeability checks or trial patch merges are claimed.
