# Path-not-changed test index

Verified by reading `test/` and `src/` at `c14c8508c113416b33d682668455456978b30bd7`.
Discovery: `rg -l -F 'path-not-changed' test/` returns the 14 files below.
This is an index of assertions inspected, not a report of tests executed.
Criterion numbers belong to the task IDs in the existing test titles.

The source refusal site is `src/lib/proof-amendment.ts:813` in `prepareScopeRequest`
(original reference: `src/lib/proof-amendment.ts:715`). Build requests retain the
changed-path guard; only fix requests in `judged-on-request` mode bypass it.
The sweep retry branch is now `src/lib/sweep.ts:34221`
(original reference: `src/lib/sweep.ts:32256`).

| Test file | Refusal or control pinned; existing criterion |
| --- | --- |
| `test/fix-lane/a-needs-scope-for-an-unedited-path-is-judged-on-the-request.test.ts` | W1-T15484 criterion 3 (line 194): mixed requests trim untouched paths, build requests retain `path-not-changed`, repeats resume; criterion 4 (line 216): request judgment bypasses only the changed-path check. Criteria 1 and 2 cover untouched fix requests and the remaining eligibility refusals. |
| `test/a-refused-scope-amendment-never-parks-its-pr.test.ts` | W1-T10259, “a refused scope amendment does not park the PR at its head” (line 61): historical `path-not-changed` reaches the progress judge and dispatches a retry telling the worker to save the missing edit; created/resumed amendments still hold. No numbered criterion in this title. |
| `test/fix-lane/a-fix-round-drops-unchanged-scope-paths-before-it-asks-for-an-amendment.test.ts` | W1-T10585 (line 134): mixed requests drop untouched paths before amendment; fully touched and fully untouched controls distinguish amendment from request judgment. No numbered criterion. |
| `test/worker/run-task/fix-refusal-non-test-paths-need-scope-path-not-changed.test.ts` | W1-T10585 (line 8): previously committed changes do not substitute for edits made in this fix round; prevents the unchanged-path refusal. No numbered criterion. |
| `test/fix-lane/a-fix-round-that-needs-scope-keeps-its-in-scope-repairs.test.ts` | “an untouched ask after a partial repair is judged on the request, never refused path-not-changed” (line 206): partial repair preserves request judgment. This case has no numbered criterion; neighboring W1-T13377 criteria 1 and 2 cover preservation of repairs. |
| `test/fix-lane/a-needs-scope-round-told-to-make-the-edit-saves-it.test.ts` | W1-T16026 criterion 1 (line 108): untouched requests open an amendment; criterion 2 (lines 128, 158): ordinary prompt/write surface remains, and retry instructions appear only with sweep retry paths. |
| `test/gardeners/fix-lane-commit-refused-non-test-paths-need-scope-path-not-changed-src-cli-commands-fix-t.test.ts` | W1-T16026 criteria 1 and 2 (lines 108–158) repeat the untouched-request and prompt controls; W1-T11060 regression (line 172) clears the refusal without a person. |
| `test/a-fix-round-that-needs-scope-gets-it.test.ts` | W1-T6465 identity checks (line 108) retain unchanged-path refusal alongside trailer/head identity guards. No numbered criterion. |
| `test/a-fix-round-that-needs-scope-files-its-own-amendment.test.ts` | “scope amendment failures retain the scope escalation fallback” (line 146): fallback control; its comment distinguishes the newer untouched-request behavior from `path-not-changed`. No numbered criterion. |
| `test/fix-lane/a-needs-scope-ruling-for-declared-paths-holds-nothing.test.ts` | “a NEEDS_SCOPE ruling for declared paths holds nothing” and the undeclared-path control: historical refusal rows do not hold already-declared scope. No numbered criterion. |
| `test/fix-lane/a-new-path-scope-refusal-becomes-a-plan-amendment.test.ts` | W1-T14819 criterion 3 (line 140): other refusals, including historical `path-not-changed`, still escalate rather than entering the new-path amendment route. |
| `test/fix-lane/a-scope-amendment-of-an-ops-record-lands-through-the-ops-plan-landing.test.ts` | W1-T15229 criterion 4 (line 293): shared scope guards, including unchanged-path refusal, run before ops landing. |
| `test/fix-lane/an-instrument-scope-need-escalates-once-and-holds.test.ts` | PR 13223 cases (lines 93–168): instrument refusal escalates and holds; non-instrument requests still seek an amendment. Historical unchanged-path context is supporting context, not a numbered criterion or direct retry proof. |
| `test/a-ci-friction-workflow-owner-is-discovered.test.ts` | Refusal-prefix discovery and cause/hold preservation (lines 344, 367): locates the templated `path-not-changed` signature. No numbered criterion; this tests ownership discovery rather than amendment admission. |

Uncovered reference: `src/lib/sweep.ts:32846` originally named the
“There is no amendment to wait for after path-not-changed” rule, now at
`src/lib/sweep.ts:34947`. Its `canRetryScope` branch bypasses the prior-round
stand-down for retry paths with a `NEEDS_SCOPE` hold when proof repair is inactive.
No test in the discovery grep explicitly cites that comment or either line anchor;
`rg -n 'no amendment to wait for|32846|34947' test/` also returns no matches.
This is a citation gap found by text search, not a claim of measured branch coverage;
the sweep retry test above exercises related behavior.
