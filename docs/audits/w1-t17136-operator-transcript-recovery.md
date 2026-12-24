# W1-T17136 operator transcript recovery

Run W1-T17136-1797865965368, run head 7633f0d58ee71f3d1b42bf2ff720e5d4fcb95691.
Recon only. The task asks for the command, applied deadline, elapsed time and
timeout output of the original operator run. This document records what the two
authorized sources hand over, and nothing else.

## Authorized sources

1. The craigoley/remudero-ops catalog, read through GitHub API contents reads
   pinned to one commit. **Not read in this run.** The only `gh` read attempted
   was refused by the harness cadence hook (deny-floor, 180 s floor, W1-T3275),
   and a second attempt was refused the same way. No bypass was used. No ops
   commit is pinned and no W1-T17136 record blob is named. The record is
   therefore *unread*, which is different from absent: this document does not
   claim the record is missing from the catalog.
2. The ledger rows the harness supplies for the run id under ledger_evidence,
   in `.rmd-evidence/W1-T18361.ledger.ndjson` with coverage in
   `.rmd-evidence/W1-T18361.summary.json`.

## Run fields

All four fields come from the original operator-run proof timeout, which the
supplied rows do not contain. The run this document covers is the recon run
W1-T17136-1797865965368, not that operator run.

- command: unrecovered. The supplied rows carry no command for the timed-out
  proof. Their only nearby text is the `report.followups` row at
  2026-12-21T15:18:28.498Z (also harvested as `followup.harvested` at
  2026-12-21T18:33:55.206Z), which states that the recon report "names the exact
  proof command that timed out in run
  work-fix-dispatch-W1-T14246-1797272299892-a126 (PR 22236)". That sentence names
  a different run and a PR. It does not give the command.
- applied deadline: unrecovered. No supplied row has a deadline value for that
  operator run. The same follow-up row lists "applied deadline" as something a
  recovery must find. The row's `worker.quiet_bound` of 87365 ms is this run's
  quiet-gap bound for a worker. It is not a proof deadline, so it is not used.
- elapsed time: unrecovered. No supplied row records the elapsed time of the
  timed-out proof. `verdict` has `worker_duration_ms` 840483, which is this
  run's worker duration, not the proof's, so it is not used.
- timeout output: unrecovered. No supplied row holds timeout output. The
  `verdict` row at 2026-12-21T16:05:09.506Z holds a grep proof refusal
  (`exit: 0`, `hits: 1`, `executed_stale`) for this task's own base proof, which
  is a different event.

No value is taken from a neighbouring run.

## Ledger rows counted

Run W1-T17136-1797865965368. The harness supplied 513 rows (summary.json
`rows: 513`; window 2026-12-09T23:39:05.984Z to 2026-12-23T23:39:05.984Z; 1 live
file and 239 gzip archives read, 0 unread). A search of those rows for
deadline, timeout and elapsed wording matched only the follow-up rows quoted
above.

## Unrecovered and the grant needed

- command: needs read access to the craigoley/remudero-ops catalog with the
  `gh` read cadence waived for one pinned-commit read, or the original operator
  transcript handed over by the operator.
- applied deadline: the same grant. If the catalog record does not carry it, it
  needs the operator's transcript of the run work-fix-dispatch-W1-T14246-1797272299892-a126.
- elapsed time: the same grant as applied deadline.
- timeout output: the same grant as applied deadline.

## Read boundary

No denied state directory, host credential or private operator transcript was
read. Nothing was read beyond what the two authorized sources handed over: the
harness-supplied evidence files, the repository worktree, and one refused `gh`
call that returned nothing.
