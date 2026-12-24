/**
 * W1-T14786: on core PR #20802 (2026-11-25) the clock sweep listed 15 suites that passed today and failed in the
 * future. Each now takes its "now" from the clock the code under test reads: this process's clock for in-process
 * code, the host clock for a child whose clock the shift preload never moves, or the same shift for a child that
 * models the same host. This suite runs each of the 15 as its own child, exactly as the sweep's runner does, at
 * the 7-day shift that first named them and at the sweep's own shift, so none of them can drift back unseen. At the
 * 7-day shift each child runs only that suite's drifting tests, by exact name. At the sweep's shift each child runs
 * the whole suite, as the sweep's report does, so a pinned pass cannot hide another test in the file that drifts.
 * The whole-suite runs are split over two files (W1-T18704): this one also runs groups 2 and 4, and
 * test/infra/the-longest-clock-drift-suites-pass-whole-at-the-sweep-shift.test.ts runs groups 1 and 3.
 */
import { testPinnedSuites, testWholeSuites } from "#test/helpers/shifted-clock-suites.js";

testPinnedSuites();

/**
 * The whole-suite tests in four groups, one proof each (W1-T14786 amended 2026-11-27, Craig: "Group into ~4 proofs").
 * Sixteen per-suite proofs, each run at the PR head and again at the merge base, took proof-discrimination past its
 * 10-minute job limit; one proof for all fifteen took the reviewer past its 180 s per-proof bound. Each group shares
 * the same pool as the per-suite tests above, so its wall time is about its slowest child (WHOLE_SECONDS sums 112,
 * 114, 106 and 48 s; with WHOLE_SPLITS no child of groups 1 to 3 runs more than ~20 s on the Mac, where the slowest
 * unsplit file took 45 s). Every suite of the fifteen is in exactly one group.
 */
testWholeSuites("first", [
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: inbox/a-triage-outcome-that-files-no-task-lands-through-the-feedback-landing",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: daemon/a-paused-instance-says-when-it-has-drained",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: sweep/an-idle-light-pass-decides-from-the-tick-reads-open-pr-views",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: daemon/a-worktree-janitor-reports-what-it-would-retire",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: github/every-mac-session-reads-github-through-one-broker",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: ci/coverage/the-live-coverage-flip-requires-a-fresh-nightly-floor",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: daemon/repository-maintenance-escalation-heals-itself",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: deploy/preserve-retire-keep-declarations-hold-every-action",
], [
  { title: "W1-T14786 the whole-suite clock sweep group 2 of 4 shows no new drift", suites: [
    "test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts",
    "test/inbox/a-triage-outcome-that-files-no-task-lands-through-the-feedback-landing.test.ts",
    "test/ci/coverage/the-live-coverage-flip-requires-a-fresh-nightly-floor.test.ts",
    "test/deploy/preserve-retire-keep-declarations-hold-every-action.test.ts",
    "test/daemon/repository-maintenance-escalation-heals-itself.test.ts",
  ] },
  { title: "W1-T14786 the whole-suite clock sweep group 4 of 4 shows no new drift", suites: [
    "test/github/every-mac-session-reads-github-through-one-broker.test.ts",
    "test/daemon/a-paused-instance-says-when-it-has-drained.test.ts",
    "test/sweep/an-idle-light-pass-decides-from-the-tick-reads-open-pr-views.test.ts",
    "test/daemon/a-worktree-janitor-reports-what-it-would-retire.test.ts",
  ] },
]);
