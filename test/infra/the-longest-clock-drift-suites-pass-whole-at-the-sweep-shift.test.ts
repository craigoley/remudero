/**
 * W1-T14786's whole-suite clock sweep, groups 1 and 3 of 4: each of these suites runs in full, as its own child, at the
 * sweep's own shift. The other groups and the 7-day runs are in
 * test/infra/the-fifteen-clock-drift-suites-pass-a-seven-day-shift.test.ts, which held all four until W1-T18704.
 */
import { testWholeSuites } from "#test/helpers/shifted-clock-suites.js";

testWholeSuites("second", [
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: console-api/serve/product-routes",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: dispatch/product-plan-operation",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: sweep/the-sweep-effects-read-terminal-heads-from-the-slice-store",
  "W1-T14786 the clock sweep reports no new drift for the fifteen suites: expiring-fixture-census",
], [
  { title: "W1-T14786 the whole-suite clock sweep group 1 of 4 shows no new drift", suites: [
    "test/dispatch/product-plan-operation.test.ts",
  ] },
  { title: "W1-T14786 the whole-suite clock sweep group 3 of 4 shows no new drift", suites: [
    "test/console-api/serve/product-routes.test.ts",
    "test/sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails.test.ts",
    "test/expiring-fixture-census.test.ts",
    "test/sweep/the-sweep-effects-read-terminal-heads-from-the-slice-store.test.ts",
    "test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts",
  ] },
]);
