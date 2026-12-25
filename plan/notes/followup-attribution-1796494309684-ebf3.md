# Follow-up attribution: fix-dispatch run W1-T12435 / ebf3 (W1-T16190)

Source run: `work-fix-dispatch-W1-T12435-1796494309684-ebf3`, repairing PR 21730 at head
`33bb1d6574f08bc00a47228652369c1065d88d25`. Its fix round ended `fix.needs_design` (row 40) with the reason
"The production cause of the 22 rows is still unidentified", and emitted the follow-up this task executes
(`report.followups`, row 39).

Method: the 132 rows the daemon extracted for the run id (window 2026-11-25 to 2026-12-25, 1 live + 365 gzip sources,
0 unread) were read from `.rmd-evidence/W1-T16190.ledger.ndjson`. "Ledger line" below is the 1-based line in that
extract. Rows are selected as the follow-up family: steps `parked_pr.remedy`, `followup.*`, `report.followups`.

## Located rows

rows-attributed: 22

The run holds 23 follow-up-family rows. One is the origin: `report.followups` (line 39) is the row that states the
follow-up itself, so it is listed first and is not counted among the attributed rows. The other 22 are the rows the
follow-up concerns: 20 `parked_pr.remedy`, 1 `followup.harvested`, 1 `followup.file_refused`. That is the matched set
of 22. The "22 rows" quoted in the follow-up text came from an earlier set of gardener escalation rows on PR 21730;
those do not name this run id and no step in the 132 has a gardener prefix. They are not located, are listed under
UNKNOWN, and are not padded in.

| Ledger line | ts | step | task id | cause key / remedy / outcome |
|---|---|---|---|---|
| 39 | 2026-12-05T18:23:52.827Z | report.followups | W1-T12435 | entries=1 (research) |
| 47 | 2026-12-05T18:41:25.008Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 48 | 2026-12-05T18:41:25.012Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 52 | 2026-12-05T21:51:03.568Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 53 | 2026-12-05T21:51:03.574Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 55 | 2026-12-05T21:56:27.462Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 56 | 2026-12-05T21:56:27.471Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 59 | 2026-12-05T22:32:07.396Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 60 | 2026-12-05T22:32:07.402Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 61 | 2026-12-05T22:33:50.343Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 62 | 2026-12-05T22:33:50.354Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 71 | 2026-12-05T23:42:59.078Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 72 | 2026-12-05T23:42:59.089Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 73 | 2026-12-05T23:45:31.409Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 74 | 2026-12-05T23:45:31.423Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 81 | 2026-12-06T00:50:54.882Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 82 | 2026-12-06T00:50:54.885Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 84 | 2026-12-06T00:53:25.378Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 85 | 2026-12-06T00:53:25.380Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |
| 89 | 2026-12-06T01:24:31.509Z | followup.harvested | W1-T12435 | entry `...:2026-12-05T18:23:52.827Z:0` |
| 90 | 2026-12-06T01:28:21.767Z | followup.file_refused | RETRO | reason `draft-bound` |
| 93 | 2026-12-06T02:07:01.533Z | parked_pr.remedy | W1-T12435 | needs-design / close-and-rebuild / refused |
| 94 | 2026-12-06T02:07:01.535Z | parked_pr.remedy | W1-T12435 | needs-design / fix-on-pr / taken |

Per step: parked_pr.remedy 20, followup.harvested 1, followup.file_refused 1 (22 attributed) plus the origin row report.followups 1 (23 located).

UNKNOWN:
- the 22 gardener escalation rows the follow-up text counts: not in this run's rows (no gardener-prefixed step in the
  132); they sit under other run ids, so attributing them needs a PR-number selection (pr_number 21730) rather than
  this run-id selection.

## Emitter attribution

None of the 23 steps has a gardener prefix. Each step's emitter, at HEAD 6f7035de97:

- `parked_pr.remedy` (20 rows): `src/lib/parked-pr-remedy.ts:25` (`PARKED_PR_REMEDY_STEP`). The taken row is written at
  `:602` (`takeParkedPrRemedy`); the refused row at `:1245`. The refusal text for a failed landing is
  `src/lib/parked-pr-remedy.ts:805` ("the task files did not land"). The `fix-on-pr` reason text is `:108`.
  Registered in `src/lib/ledger-steps.ts:801`. The daemon is the actor (`"actor":"daemon"`).
- `report.followups` (1 row): `src/run-task.ts:9379` (`ctx.log("report.followups", ...)`), actor `run_child`.
- `followup.harvested` (1 row): `src/lib/retro.ts:2900` (`mineFollowups`), actor `daemon`.
- `followup.file_refused` (1 row, task id RETRO): no emitter at HEAD. `grep -rn "file_refused" src scripts packages`
  returns nothing, and `draft-bound` is also absent from `src`. The step comes from retired code. UNKNOWN emitter.

## Failure-pattern grouping

By gardener: 0 rows belong to a gardener module. The 23 rows come from the parked-PR remedy ladder (20), the retro
follow-up miner (1 harvested, 1 refused) and the run-task report (1).

By cause key:
- `needs-design`: 20 rows (lines 47-94). They are 10 pairs, each pair within 20 ms, at one head
  (`33bb1d65`), across 5 daemon processes (pids 1257805, 1931500, 2414553, 2691901, 3099830): every sweep
  tries `close-and-rebuild`, which is `refused` with
  "the task files did not land: the plan preflight refused it: [lint-plan] ... W1-T16144: 1 violation(s)
  (0 pre-existing on base origin/main ...)" (`refusal_checks: ["lint-plan"]`), then falls to `fix-on-pr`, which is `taken`
  ("the criteria that need operator input have not had the stall remedies yet").
- `draft-bound` (a follow-up filing refusal, not a cause key): 1 row, line 90. The follow-up filing was refused
  after harvest (line 89).
- `report.followups` / `followup.harvested`: 2 rows, the one follow-up entry and its harvest.

Of the 23, 20 are one repeating failure: a design-hold PR whose rebuild task never passes `lint-plan`, so each sweep
re-attempts a rebuild that cannot land and then spends another fix round.

## Recommended source fix

Make a `close-and-rebuild` refused by a `lint-plan` preflight refusal at a given head count as a spent remedy for that
head, so the ladder does not re-attempt it every sweep and a held-for-input PR escalates (or is left) after one refusal.
The code is `src/lib/parked-pr-remedy.ts` around `:101` (decision) and `:1245` (the refused row).

Rows that rule out the alternatives:
- Suppress escalations by gardener or time window: ruled out by rows 47-94. There is no gardener step in the matched
  set and the 20 repeats are not clustered in a window; they recur across 5 daemon processes over 8 hours.
- Fix the follow-up filing path (`draft-bound`): ruled out by row 90. It is one row, and a refusal that happens once
  does not account for 20 repeats.
- Repair the harvest or `report.followups` emitters: ruled out by rows 39 and 89, one row each and both correct.
- Attribute the 22 original gardener rows first: not possible from these rows (see UNKNOWN); it would need a separate
  pr_number selection and does not change the choice, since the 20 repeats are fully explained above.
