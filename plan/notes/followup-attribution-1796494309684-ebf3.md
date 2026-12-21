# Follow-up attribution: source cohort unavailable

## Source and measurement

Source run: `work-fix-dispatch-W1-T12435-1796494309684-ebf3`.
Source task: `W1-T12435`; PR: https://github.com/craigoley/remudero/pull/21730;
PR head: `33bb1d6574f08bc00a47228652369c1065d88d25`.
Extract line 39 is the `report.followups` requesting attribution of “22 rows”; line 40
is `fix.needs_design`, explicitly saying their production cause is unidentified.
Line 42 records `fix_outcome: NEEDS_DESIGN` despite a successful worker exit.

Initial inspection used source at `d1094f2a6fba71c236e7479301432e6ab5f72f1b`
(then HEAD and local `origin/main`; behind-count 0). Rechecked the reviewed note
at `3433f522202e15dae9885658ede55b8444e3d074`: its source tree has no `src/`
changes from that initial inspection. The current local `origin/main` comparison
is 2 commits unique to HEAD and 3 unique to `origin/main`; remote freshness is
unmeasured. The required note remains absent on local `origin/main`, so none of
its five grep proofs already passes there. The supplied task contract is the
available task record; no W1-T16190 record exists in the checkout's `plan/` tree.
`src/lib/ledger-path.ts:27` defines `ledgerPathFor`; line 28 joins the configured
root with `state` and `LEDGER_FILENAME` (defined at line 7).

The authorized input is `.rmd-evidence/W1-T16190.ledger.ndjson`, with coverage in
`.rmd-evidence/W1-T16190.summary.json`. These harness inputs are not part of this
change. All ledger line citations below are **one-based extract lines**, not
original host archive offsets: the extract supplies no original file/line mapping.
Timestamp, step, task, source run and PR head provide re-identification keys.

Extract SHA-256: `0df520b8837acd3cd042c3d665497c933e63929fbc8cf319c755b8c411b0daa0`.

Selection: a literal occurrence of the source run anywhere in a serialized row,
not just equality on `run_id`. Independently parsed JSON and literal byte searches
both find 131 matching rows. Positive controls are the 131 parseable records and
the exact follow-up at line 39. Exact `step == gardener_overseer.escalated` finds
0 records; a literal full-step search finds its name only inside the unmet-claim
text at lines 37 and 40. This answers whether the run-selected extract contains
those events, not whether the full host ledger contains them.

Coverage metadata reports 1 live source, 0 plain archives, 305 gzip archives and
no unread archives. Its selection window is `[2026-11-21T16:12:51.877Z,
2026-12-21T16:12:51.877Z)`. The corpus newest timestamp is
`2026-12-21T01:16:53.012Z`, earlier than the window end: no completeness claim is
made for the remaining interval. Original observation bounds for the 22 are unknown.
No access to the restricted host state was attempted. The two local searches are
independent implementations, not a second host-environment measurement.

rows-attributed: 131
original-cohort-rows-attributed: 0
rows-located-in-run-extract: 131
original-cohort-unlocated: 22

The attributed count refers to the literal run-matched set, whose size is 131,
not the unlocated original cohort. It is intentionally not reported as 22.

### Count proof remains blocked

Rechecking the supplied extract at the reviewed commit reproduces the SHA-256
above and these distinct populations:

| Population / selector | Measured count | Meaning |
| --- | ---: | --- |
| All parseable extract records | 131 | Positive control: the supplied corpus was read |
| Literal source-run occurrence anywhere in the serialized row | 131 | Located workflow records, all inventoried below |
| Exact `step == "gardener_overseer.escalated"` | 0 | No original escalation event is available for attribution |
| Original rows named only by the follow-up's aggregate | 22 unlocated | Reported count at line 39, not a measured set of identities |

The 131 inventory entries were compared against their extract lines for timestamp,
task ID, step and recorded cause: 131 distinct line numbers, no mismatches and no
omitted extract rows. This verifies the inventory, not membership in the original
cohort. Criterion (b)'s fixed-count grep therefore remains unproven: its
expected count differs from the measured selection. Changing the count to 22,
or quoting the expected proof text solely to make grep succeed, would not
attribute the missing events. The UNKNOWN cohort below must remain unresolved
until an authorized extract supplies its event identities. Emitter and cause
groupings of the 131 workflow records cannot satisfy criteria (c) and (d) for
the original cohort, or justify the source-fix choice required by criterion (e).

## UNKNOWN

The complete original 22-row cohort remains unlocated. Individual original ledger
lines, timestamps, task IDs, gardener values and cause keys are UNKNOWN; the
follow-up supplies only an aggregate count, not 22 identities. This is one missing
cohort of 22, not 22 fabricated rows. Do not use the 20 later parked-PR remedies,
or pick 22 of the 131 matching workflow records, to fill the gap.

## Emitter attribution

The prefix is a namespace hint, not sufficient proof of a gardener identity.
The original step is emitted dynamically: `OVERSEER_NAME = "gardener_overseer"`
at `src/lib/gardener-overseer.ts:42`; `runGardenerOverseer` logs
`${OVERSEER_NAME}.escalated` at line 860 with `gardener: name`, `kind: health.kind`,
`issue_url` and `last_error`. Lines 853–858 require an un-escalated episode,
persisting failure or silence after healing, and an escalation port. The underlying
gardener is the row's `gardener` field, not necessarily the overseer itself.
The production ledger-union read is at lines 1129–1135. Reading the same module
from the source PR head via `git show` also confirms the dynamic escalation emitter;
current line citations refer only to the inspected HEAD. Thus absence of a full
literal step in a source grep does not mean the emitter is missing.

Below are current emission sites for every located step. Multiple sites mean the
extract alone does not uniquely select a historical call site. A missing site is
explicitly UNKNOWN, not attributed to a reader or registry entry. These are workflow
emitters; none recovers the gardener fields of the missing original cohort.

| Step | Count | Current emission site(s) |
| --- | ---: | --- |
| `anchor.built` | 1 | `src/cli/commands/run-task-verb.ts:6331` |
| `approve.id_materialized` | 1 | `src/run-task.ts:39389`; `src/run-task.ts:40039` |
| `approve.shards_written` | 1 | `src/run-task.ts:39400`; `src/run-task.ts:40048` |
| `child_entry.store_build_requested` | 1 | `src/cli/commands/run-task-verb.ts:5877`; `src/lib/child-entry-store.ts:384` |
| `child_entry.store_hit` | 1 | `src/lib/child-entry-argv.ts:389` |
| `child_entry.store_miss` | 4 | `src/lib/child-entry-argv.ts:389` |
| `child_entry.store_present` | 1 | `src/lib/child-entry-store.ts:345` |
| `ci.polling` | 1 | `src/run-task.ts:7134` |
| `codex_experiment.excluded` | 1 | `src/lib/worker-provider.ts:4415` |
| `daemon.child_work_settled` | 1 | `src/lib/sweep.ts:25948` |
| `fix.census_check` | 1 | `src/run-task.ts:10705` |
| `fix.census_snapshot` | 1 | `src/run-task.ts:10512`; `src/run-task.ts:10516`; `src/cli/commands/fix.ts:6066` |
| `fix.dispatch` | 1 | `src/cli/commands/fix.ts:3536` |
| `fix.done` | 1 | `src/cli/commands/fix.ts:7085` |
| `fix.learnings_outcome` | 1 | `src/cli/commands/fix.ts:4223`; `src/cli/commands/fix.ts:6259` |
| `fix.learnings_shadow` | 1 | `src/cli/commands/fix.ts:6257` |
| `fix.needs_design` | 1 | `src/cli/commands/fix.ts:7587` |
| `fix.needs_design_routed` | 1 | `src/cli/commands/fix.ts:7593` |
| `fix.remedy_path_execution` | 1 | `src/cli/commands/fix.ts:5166` |
| `fix.routing_decision` | 1 | `src/cli/commands/fix.ts:1830`; `src/cli/commands/fix.ts:1839` |
| `fix.routing_evidence_read` | 1 | `src/cli/commands/fix.ts:1816` |
| `fleet_lane.decided` | 2 | `src/lib/fleet-lane.ts:414` |
| `followup.file_refused` | 1 | Historical emitter: `33bb1d6574f08bc00a47228652369c1065d88d25:src/lib/followup-filing.ts:120`; no literal emitter found at HEAD |
| `followup.harvested` | 1 | `src/lib/retro.ts:3076` |
| `gate.merged_before_review` | 1 | `src/run-task.ts:11681` |
| `github.budget.configured` | 1 | `src/lib/installation-budget-start.ts:175` (constant at line 21) |
| `inbox.draft_account` | 1 | `src/lib/inbox.ts:3459` |
| `inbox.draft_shortlist_recall` | 1 | `src/lib/inbox.ts:3433` |
| `inbox.draft_synthesized` | 1 | `src/lib/inbox.ts:3306`; `src/lib/inbox.ts:3360` |
| `inbox.drafted` | 1 | `src/lib/inbox.ts:3438` |
| `memory_budget.enforce_admit` | 1 | `src/lib/host-memory-admission.ts:953` |
| `memory_budget.enforce_wait` | 2 | `src/lib/host-memory-admission.ts:978` |
| `panel.proposal_declined` | 1 | `src/lib/fleet-lane.ts:656`; `src/lib/fleet-lane.ts:741`; `src/lib/inbox.ts:1235`; `src/lib/inbox-responder.ts:509`; `src/lib/inbox-responder.ts:619` |
| `parked_pr.remedy` | 20 | `src/lib/parked-pr-remedy.ts:602` |
| `plan_pr.check_proof_child` | 5 | `src/lib/plan-pr-emitter.ts:944` |
| `pr.opened` | 1 | `src/run-task.ts:39760`; `src/cli/commands/run-task-verb.ts:7564` |
| `push_gate.ran` | 1 | `src/lib/git-push.ts:812` |
| `ratify.approved` | 1 | `src/run-task.ts:39228`; `src/run-task.ts:39658`; `src/lib/inbox.ts:4976`; `src/lib/inbox.ts:5550` |
| `ratify.cli_exited` | 1 | `src/lib/panel-graph.ts:4073` |
| `ratify.cli_started` | 1 | `src/lib/panel-graph.ts:4076` |
| `report.followups` | 1 | `src/run-task.ts:9227` |
| `run.awaiting_external` | 1 | `src/run-task.ts:7106` (constant at line 33894) |
| `run_child.admission_waiting` | 1 | `src/lib/run-child.ts:917` |
| `run_child.launch_segments` | 1 | `src/lib/run-child.ts:1158` |
| `run_child.settled` | 1 | `src/lib/run-child.ts:1350` |
| `run_child.spawned` | 1 | `src/lib/run-child.ts:1141` |
| `skills.selection` | 1 | `src/cli/commands/fix.ts:6096` |
| `sweep.disposed` | 26 | `src/lib/sweep.ts:31159` |
| `sweep.fix.child` | 1 | `src/lib/sweep.ts:30604` |
| `sweep.fix.child_phase` | 1 | `src/lib/sweep.ts:25862` |
| `sweep.fix.child_queued` | 1 | `src/lib/sweep.ts:30515` |
| `sweep.fix.parallel_attempts_plan` | 1 | `src/lib/sweep.ts:5876` |
| `sweep.fix.prepare_timing` | 11 | `src/lib/sweep.ts:5795`; `src/lib/sweep.ts:25622`; `src/lib/sweep.ts:28548` |
| `sweep.fix.strike_schedule_plan` | 1 | `src/lib/sweep.ts:5889` |
| `sweep.fix_capacity` | 3 | `src/lib/sweep.ts:27160` |
| `transcript.archived` | 1 | `src/run-task.ts:10020` |
| `worker.assignment` | 1 | `src/run-task.ts:10188` |
| `worker.attempt` | 1 | `src/run-task.ts:10219` |
| `worktree.add` | 2 | `src/lib/worker.ts:7308` |
| `worktree.node_modules` | 2 | `src/lib/worker.ts:7342` |
| `worktree.prune` | 1 | `src/run-task.ts:23857`; `src/run-task.ts:35202`; `src/run-task.ts:36089`; `src/run-task.ts:36649`; `src/run-task.ts:39319`; `src/run-task.ts:39480`; `src/run-task.ts:39498`; `src/run-task.ts:39521`; `src/run-task.ts:39978`; `src/cli/commands/run-task-verb.ts:5738` |
| `worktree.typecheck_entry_skipped` | 2 | `src/lib/worker.ts:7381`; `src/lib/worker.ts:7383`; `src/lib/worker.ts:7387` |
| `worktree.workspace_node_modules` | 1 | `src/lib/worker.ts:7356` |

## Located-row inventory

This lists all 131 matched records without treating them as the original 22.
`ABSENT` means no `cause` field is recorded; it is not a synthesized failure key.
The step joins to the emission-site table above. Task IDs are copied verbatim.

| Extract line | Timestamp (UTC) | Task ID | Step | Recorded cause key |
| ---: | --- | --- | --- | --- |
| 1 | 2026-12-05T18:11:59.913Z | W1-T12435 | `run_child.admission_waiting` | ABSENT |
| 2 | 2026-12-05T18:11:59.914Z | W1-T12435 | `sweep.fix.child_queued` | ABSENT |
| 3 | 2026-12-05T18:12:00.034Z | W1-T12435 | `memory_budget.enforce_wait` | ABSENT |
| 4 | 2026-12-05T18:12:12.448Z | W1-T12435 | `memory_budget.enforce_wait` | ABSENT |
| 5 | 2026-12-05T18:12:58.851Z | W1-T12435 | `memory_budget.enforce_admit` | ABSENT |
| 6 | 2026-12-05T18:12:59.432Z | W1-T12435 | `run_child.spawned` | ABSENT |
| 7 | 2026-12-05T18:12:59.436Z | DAEMON | `sweep.fix.child` | ABSENT |
| 8 | 2026-12-05T18:13:06.979Z | W1-T12435 | `run_child.launch_segments` | ABSENT |
| 9 | 2026-12-05T18:13:15.141Z | W1-T12435 | `github.budget.configured` | ABSENT |
| 10 | 2026-12-05T18:13:15.171Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 11 | 2026-12-05T18:13:15.283Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 12 | 2026-12-05T18:13:17.599Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 13 | 2026-12-05T18:13:40.349Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 14 | 2026-12-05T18:13:52.413Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 15 | 2026-12-05T18:14:34.763Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 16 | 2026-12-05T18:14:56.357Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 17 | 2026-12-05T18:14:56.361Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 18 | 2026-12-05T18:14:56.362Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 19 | 2026-12-05T18:14:58.604Z | W1-T12435 | `sweep.fix_capacity` | ABSENT |
| 20 | 2026-12-05T18:14:58.895Z | W1-T12435 | `sweep.fix_capacity` | ABSENT |
| 21 | 2026-12-05T18:14:58.895Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 22 | 2026-12-05T18:14:59.060Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 23 | 2026-12-05T18:15:18.359Z | W1-T12435 | `sweep.fix.prepare_timing` | ABSENT |
| 24 | 2026-12-05T18:15:18.490Z | W1-T12435 | `sweep.fix.parallel_attempts_plan` | ABSENT |
| 25 | 2026-12-05T18:15:18.490Z | W1-T12435 | `sweep.fix.strike_schedule_plan` | ABSENT |
| 26 | 2026-12-05T18:16:39.494Z | W1-T12435 | `fix.remedy_path_execution` | ABSENT |
| 27 | 2026-12-05T18:19:17.569Z | W1-T12435 | `fix.census_snapshot` | ABSENT |
| 28 | 2026-12-05T18:19:20.132Z | W1-T12435 | `skills.selection` | ABSENT |
| 29 | 2026-12-05T18:19:32.927Z | W1-T12435 | `fix.routing_evidence_read` | ABSENT |
| 30 | 2026-12-05T18:19:33.763Z | W1-T12435 | `fix.learnings_shadow` | ABSENT |
| 31 | 2026-12-05T18:19:35.336Z | W1-T12435 | `sweep.fix.child_phase` | ABSENT |
| 32 | 2026-12-05T18:19:53.150Z | W1-T12435 | `worker.assignment` | ABSENT |
| 33 | 2026-12-05T18:20:04.003Z | W1-T12435 | `codex_experiment.excluded` | ABSENT |
| 34 | 2026-12-05T18:21:06.271Z | W1-T12435 | `worker.attempt` | ABSENT |
| 35 | 2026-12-05T18:21:06.279Z | W1-T12435 | `fix.routing_decision` | ABSENT |
| 36 | 2026-12-05T18:23:49.637Z | W1-T12435 | `fix.census_check` | ABSENT |
| 37 | 2026-12-05T18:23:52.645Z | W1-T12435 | `fix.dispatch` | ABSENT |
| 38 | 2026-12-05T18:23:52.654Z | W1-T12435 | `transcript.archived` | ABSENT |
| 39 | 2026-12-05T18:23:52.827Z | W1-T12435 | `report.followups` | ABSENT |
| 40 | 2026-12-05T18:23:52.994Z | W1-T12435 | `fix.needs_design` | ABSENT |
| 41 | 2026-12-05T18:23:52.994Z | W1-T12435 | `fix.needs_design_routed` | ABSENT |
| 42 | 2026-12-05T18:23:52.998Z | W1-T12435 | `fix.done` | ABSENT |
| 43 | 2026-12-05T18:23:53.001Z | W1-T12435 | `fix.learnings_outcome` | ABSENT |
| 44 | 2026-12-05T18:23:54.748Z | W1-T12435 | `sweep.fix_capacity` | ABSENT |
| 45 | 2026-12-05T18:23:55.697Z | W1-T12435 | `run_child.settled` | ABSENT |
| 46 | 2026-12-05T18:23:55.698Z | W1-T12435 | `daemon.child_work_settled` | ABSENT |
| 47 | 2026-12-05T18:41:25.008Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 48 | 2026-12-05T18:41:25.012Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 49 | 2026-12-05T18:41:25.042Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 50 | 2026-12-05T18:50:44.449Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 51 | 2026-12-05T18:51:52.852Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 52 | 2026-12-05T21:51:03.568Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 53 | 2026-12-05T21:51:03.574Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 54 | 2026-12-05T21:51:03.734Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 55 | 2026-12-05T21:56:27.462Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 56 | 2026-12-05T21:56:27.471Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 57 | 2026-12-05T21:56:27.493Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 58 | 2026-12-05T22:00:03.252Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 59 | 2026-12-05T22:32:07.396Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 60 | 2026-12-05T22:32:07.402Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 61 | 2026-12-05T22:33:50.343Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 62 | 2026-12-05T22:33:50.354Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 63 | 2026-12-05T22:33:55.180Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 64 | 2026-12-05T22:34:46.015Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 65 | 2026-12-05T22:44:23.495Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 66 | 2026-12-05T22:49:51.149Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 67 | 2026-12-05T22:50:45.413Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 68 | 2026-12-05T22:52:33.129Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 69 | 2026-12-05T23:03:03.361Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 70 | 2026-12-05T23:07:26.393Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 71 | 2026-12-05T23:42:59.078Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 72 | 2026-12-05T23:42:59.089Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 73 | 2026-12-05T23:45:31.409Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 74 | 2026-12-05T23:45:31.423Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 75 | 2026-12-05T23:45:36.897Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 76 | 2026-12-05T23:47:24.806Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 77 | 2026-12-05T23:59:43.623Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 78 | 2026-12-06T00:00:02.744Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 79 | 2026-12-06T00:16:35.722Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 80 | 2026-12-06T00:23:45.509Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 81 | 2026-12-06T00:50:54.882Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 82 | 2026-12-06T00:50:54.885Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 83 | 2026-12-06T00:51:16.423Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 84 | 2026-12-06T00:53:25.378Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 85 | 2026-12-06T00:53:25.380Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 86 | 2026-12-06T00:53:27.962Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 87 | 2026-12-06T01:06:14.557Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 88 | 2026-12-06T01:09:10.944Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 89 | 2026-12-06T01:24:31.509Z | W1-T12435 | `followup.harvested` | ABSENT |
| 90 | 2026-12-06T01:28:21.767Z | RETRO | `followup.file_refused` | ABSENT |
| 91 | 2026-12-06T01:29:25.680Z | followup:work-fix-dispatch-W1-T12435-1796490645399-470d:2026-12-05T17:18:43.101Z:0 | `fleet_lane.decided` | ABSENT |
| 92 | 2026-12-06T01:29:25.685Z | followup:work-fix-dispatch-W1-T12435-1796490645399-470d:2026-12-05T17:18:43.101Z:0 | `panel.proposal_declined` | ABSENT |
| 93 | 2026-12-06T02:07:01.533Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 94 | 2026-12-06T02:07:01.535Z | W1-T12435 | `parked_pr.remedy` | needs-design |
| 95 | 2026-12-06T02:22:21.561Z | W1-T12435 | `sweep.disposed` | ABSENT |
| 96 | 2026-12-06T06:17:14.717Z | DAEMON | `inbox.draft_synthesized` | ABSENT |
| 97 | 2026-12-06T06:17:14.877Z | DAEMON | `inbox.draft_shortlist_recall` | ABSENT |
| 98 | 2026-12-06T06:17:14.877Z | DAEMON | `inbox.draft_account` | ABSENT |
| 99 | 2026-12-06T06:32:57.720Z | DAEMON | `inbox.drafted` | ABSENT |
| 100 | 2026-12-06T07:58:03.537Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `fleet_lane.decided` | ABSENT |
| 101 | 2026-12-06T07:58:12.155Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `ratify.cli_started` | ABSENT |
| 102 | 2026-12-06T07:58:45.495Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `worktree.prune` | ABSENT |
| 103 | 2026-12-06T07:58:46.408Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `worktree.add` | ABSENT |
| 104 | 2026-12-06T07:58:46.469Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `worktree.node_modules` | ABSENT |
| 105 | 2026-12-06T07:58:46.472Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `worktree.typecheck_entry_skipped` | ABSENT |
| 106 | 2026-12-06T07:58:48.868Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `worktree.add` | ABSENT |
| 107 | 2026-12-06T07:58:48.916Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `worktree.node_modules` | ABSENT |
| 108 | 2026-12-06T07:58:48.918Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `worktree.workspace_node_modules` | ABSENT |
| 109 | 2026-12-06T07:58:48.918Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `worktree.typecheck_entry_skipped` | ABSENT |
| 110 | 2026-12-06T07:58:55.758Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `approve.id_materialized` | ABSENT |
| 111 | 2026-12-06T07:58:55.793Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `approve.shards_written` | ABSENT |
| 112 | 2026-12-06T07:59:54.399Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `child_entry.store_build_requested` | ABSENT |
| 113 | 2026-12-06T07:59:54.416Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `child_entry.store_miss` | ABSENT |
| 114 | 2026-12-06T07:59:54.417Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `plan_pr.check_proof_child` | ABSENT |
| 115 | 2026-12-06T08:00:03.661Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `child_entry.store_miss` | ABSENT |
| 116 | 2026-12-06T08:00:03.671Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `plan_pr.check_proof_child` | ABSENT |
| 117 | 2026-12-06T08:00:07.448Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `child_entry.store_miss` | ABSENT |
| 118 | 2026-12-06T08:00:07.455Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `plan_pr.check_proof_child` | ABSENT |
| 119 | 2026-12-06T08:00:10.872Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `child_entry.store_miss` | ABSENT |
| 120 | 2026-12-06T08:00:10.875Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `plan_pr.check_proof_child` | ABSENT |
| 121 | 2026-12-06T08:00:13.613Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `child_entry.store_hit` | ABSENT |
| 122 | 2026-12-06T08:00:13.614Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `plan_pr.check_proof_child` | ABSENT |
| 123 | 2026-12-06T08:02:54.936Z | HARNESS | `push_gate.ran` | ABSENT |
| 124 | 2026-12-06T08:03:20.242Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `ratify.approved` | ABSENT |
| 125 | 2026-12-06T08:03:22.658Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `pr.opened` | ABSENT |
| 126 | 2026-12-06T08:03:25.444Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `child_entry.store_present` | ABSENT |
| 127 | 2026-12-06T08:03:32.260Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `run.awaiting_external` | ABSENT |
| 128 | 2026-12-06T08:03:32.261Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `ci.polling` | ABSENT |
| 129 | 2026-12-06T08:04:04.304Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `gate.merged_before_review` | ABSENT |
| 130 | 2026-12-06T08:04:07.663Z | followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0 | `ratify.cli_exited` | ABSENT |
| 131 | 2026-12-21T01:16:53.012Z | W1-T16190 | `anchor.built` | ABSENT |

## Failure-pattern grouping

Original cohort, by gardener: UNKNOWN (22 unlocated).
Original cohort, by failure-pattern cause key: UNKNOWN (22 unlocated).
No `check:ci-log:`, `fix_refusal:`, `hand_fix:` or `stood-down:` key can be assigned
to those rows from the follow-up's prose.

For the located extract, the namespace grouping is reproducible below. It is a
workflow grouping, not a claim that each namespace is a registered gardener.

| Namespace | Count | Extract lines |
| --- | ---: | --- |
| `anchor` | 1 | 131 |
| `approve` | 2 | 110, 111 |
| `child_entry` | 7 | 112, 113, 115, 117, 119, 121, 126 |
| `ci` | 1 | 128 |
| `codex_experiment` | 1 | 33 |
| `daemon` | 1 | 46 |
| `fix` | 11 | 26, 27, 29, 30, 35, 36, 37, 40, 41, 42, 43 |
| `fleet_lane` | 2 | 91, 100 |
| `followup` | 2 | 89, 90 |
| `gate` | 1 | 129 |
| `github` | 1 | 9 |
| `inbox` | 4 | 96, 97, 98, 99 |
| `memory_budget` | 3 | 3, 4, 5 |
| `panel` | 1 | 92 |
| `parked_pr` | 20 | 47, 48, 52, 53, 55, 56, 59, 60, 61, 62, 71, 72, 73, 74, 81, 82, 84, 85, 93, 94 |
| `plan_pr` | 5 | 114, 116, 118, 120, 122 |
| `pr` | 1 | 125 |
| `push_gate` | 1 | 123 |
| `ratify` | 3 | 101, 124, 130 |
| `report` | 1 | 39 |
| `run` | 1 | 127 |
| `run_child` | 4 | 1, 6, 8, 45 |
| `skills` | 1 | 28 |
| `sweep` | 45 | 2, 7, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 31, 44, 49, 50, 51, 54, 57, 58, 63, 64, 65, 66, 67, 68, 69, 70, 75, 76, 77, 78, 79, 80, 83, 86, 87, 88, 95 |
| `transcript` | 1 | 38 |
| `worker` | 2 | 32, 34 |
| `worktree` | 8 | 102, 103, 104, 105, 106, 107, 108, 109 |

Recorded cause grouping: `needs-design` = 20 (`parked_pr.remedy`); `ABSENT` = 111.
Preserve these distinct downstream dispositions:

| Failure pattern / disposition | Count | Extract lines |
| --- | ---: | --- |
| Close-and-rebuild refused: plan preflight lint violation | 9 | 47, 55, 59, 61, 71, 73, 81, 84, 93 |
| Close-and-rebuild refused: concurrent task-files writer | 1 | 52 |
| Fix-on-PR remedy recorded taken | 10 | 48, 53, 56, 60, 62, 72, 74, 82, 85, 94 |
| Follow-up filing refused: `draft-bound` | 1 | 90 |

All 20 remedy rows carry `cause: needs-design` and the same PR head; their text
quotes the original uncertainty. Nine lint refusals name different plan records,
and line 52 names writer contention. A taken remedy records an action, not proof
that the underlying escalation cause was repaired. Line 90 is a later harvesting
failure, after the source follow-up already existed. These patterns cannot be
promoted into causes for the original 22.

## Recommended source fix

The alternatives can be assessed only as explanations for the original cohort;
the later workflow failures retain their own dispositions:

| Candidate source fix | Row-level evidence against selecting it for this cohort | What remains unknown |
| --- | --- | --- |
| Repair close-and-rebuild plan lint failures | Lines 47, 55, 59, 61, 71, 73, 81, 84 and 93 are later `parked_pr.remedy` refusals with `cause: needs-design`; line 40 already records the unidentified cause before any of them | Whether any original gardener failed for a related lint reason |
| Repair concurrent task-files writer handling | Line 52 records contention during later task filing, after the research request at line 39 | Whether any original gardener encountered contention |
| Increase the follow-up draft bound | Line 90 refuses filing the already-harvested follow-up from lines 39 and 89; that refusal cannot have caused the earlier cohort | The original cohort's observation window and causes |
| Suppress overseer escalations by gardener or time window | Line 37 requires a cause fix rather than hidden rows; line 40 explicitly warns that suppression could hide a genuine relapse | Which gardeners emitted the 22 events and whether any was a false escalation |
| Repair one specific underlying gardener | Line 39 supplies no gardener identities, and line 40 explicitly leaves the production cause unidentified | Every original row's gardener, failure pattern and linked pass/failure evidence |

These rows rule out using downstream remedies as evidence for choosing a fix to
the original cohort. They do not prove that the corresponding modules are free
of defects, or distinguish one underlying gardener repair from another.

No source fix can be recommended from this evidence. Selecting exactly one would
invent the causal attribution this investigation was meant to establish. The
single next evidence action is an authorized extraction of the original escalation
cohort, selected by exact step plus its original observation window rather than
requiring the fix run ID; include original source file/line, timestamp, gardener,
kind, last_error and linked gardener pass/failure rows. The original window and
22 identities must first be recovered from the source run's observation evidence.
This is an evidence prerequisite, not an implementation proposal or a source fix.

Lines 39–40 rule out claiming that the follow-up itself established a cause.
Lines 47–94 rule out treating downstream parked-PR lint/contention remedies as
the original escalation cohort. Line 90 rules out choosing a draft-bound change
as an explanation for an earlier follow-up. None of these excludes an underlying
gardener defect; none identifies one. Suppressing overseer rows, broadening time
windows, increasing bounds, or choosing a gardener-specific repair is therefore
unsupported. Preserve the existing dispositions until original per-gardener
failure evidence can distinguish the alternatives.
