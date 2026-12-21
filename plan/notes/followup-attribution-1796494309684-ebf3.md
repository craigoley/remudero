# Follow-up attribution: fix-dispatch 1796494309684-ebf3

The original 22 escalation rows cannot be identified from the supplied run-filtered
extract. This note preserves the measured inventory and separates later remedy
rows from the population the follow-up asks to attribute. No source fix is built.

## Source and measurement boundary

- Source run: `work-fix-dispatch-W1-T12435-1796494309684-ebf3`.
- Source task: `W1-T12435`; PR: https://github.com/craigoley/remudero/pull/21730.
- PR head: `33bb1d6574f08bc00a47228652369c1065d88d25`.
- Inspected checkout: `8446847defc0ef28f72413288736e6d234980b12`.
  The local `origin/main` ref is one commit ahead; the requested note is absent
  there, so none of its five path-based acceptance proofs already passes.
- Authorized evidence: `.rmd-evidence/W1-T16190.ledger.ndjson`, with coverage
  in `.rmd-evidence/W1-T16190.summary.json`. These inputs are not published here.
  The task record is host-side; the supplied contract is the available record.
- Canonical ledger path: `ledgerPathFor(config)`, `src/lib/ledger-path.ts:27–28`,
  joins `config.root`, `state`, and `LEDGER_FILENAME` (`ledger.ndjson`, line 7).
  Host state is inaccessible under this worker's permission profile.

The extract has 130 JSON rows containing the source run ID, including references
in child IDs, proposal IDs and reason text. The extraction window is
`2026-11-21T01:02:17.031Z` inclusive to `2026-12-21T01:02:17.031Z` exclusive.
The supplied coverage records 1 live source, 0 plain archives, 296 gzip archives,
and 0 unread archives. Its newest matching timestamp is
`2026-12-06T08:04:07.663Z`; this is not proof of the newest timestamp in the
unfiltered host corpus or of completeness outside the run-ID predicate.

Extract line 39 is the positive control: `report.followups`, timestamp
`2026-12-05T18:23:52.827Z`, carries the PR head and one research entry asking to
attribute 22 rows. Its entry ID is
`work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0`;
line 89 harvests that same entry. Line 40, `fix.needs_design`, says their production
cause remains unidentified and names `gardener_overseer.escalated` in its covered
criterion. Neither line embeds the 22 rows, their timestamps, source offsets,
gardener names or failure keys.

Independent JSON parsing and literal step-field matching both find zero
`gardener_overseer.escalated` rows and one `report.followups` row in this extract.
That zero answers only whether the run-filtered evidence includes escalation
rows. The overseer's own daemon run IDs need not contain this later fix run ID.
It does not establish zero escalations across the ledger or a healed gardener.

rows-attributed: 0

This counts identified members of the original 22, not all run-ID matches.
Matched extract rows: 130. Rows with an explicit `cause`: 20.

### Count verification after the filed-proof refusal

Rechecked at `288a3966fc4f5f106056ffb9409b1a6464996b1f`: the note is now
committed, but the evidence still contains the same 130 matches. The local
`origin/main` is one commit ahead and two commits behind this branch and still
has no note at this path. The original source citations above describe the
earlier measurement; this recheck does not claim a fresh host-ledger scan.

The following check reproduces the count and its positive control from the
authorized extract, without needing host-state access:

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const rows = readFileSync('.rmd-evidence/W1-T16190.ledger.ndjson', 'utf8')
  .trim().split('\n').map(line => JSON.parse(line));
const summary = JSON.parse(readFileSync('.rmd-evidence/W1-T16190.summary.json', 'utf8'));
const run = 'work-fix-dispatch-W1-T12435-1796494309684-ebf3';
assert.equal(rows.length, summary.rows);
assert(rows.every(row => JSON.stringify(row).includes(run)));
assert.deepEqual(rows.reduce((counts, row) => {
  counts[row.step] = (counts[row.step] ?? 0) + 1;
  return counts;
}, {}), summary.byStep);
const note = readFileSync('plan/notes/followup-attribution-1796494309684-ebf3.md', 'utf8');
const inventory = note.split('\n').filter(line => /^\| [0-9]+ \|/.test(line));
assert.equal(inventory.length, rows.length);
inventory.forEach((line, i) => {
  const cells = line.split('|').slice(1, -1).map(cell => cell.trim().replaceAll('`', ''));
  const row = rows[i];
  assert.deepEqual(cells, [String(i + 1), row.ts, row.step, row.task_id,
    Object.hasOwn(row, 'cause') ? row.cause : '—']);
});
const count = step => rows.filter(row => row.step === step).length;
assert.equal(count('report.followups'), 1);
assert.equal(count('gardener_overseer.escalated'), 0);
console.log({ matches: rows.length,
  followups: count('report.followups'),
  escalations: count('gardener_overseer.escalated'),
  explicitCauses: rows.filter(row => Object.hasOwn(row, 'cause')).length });
JS
```

Observed: `matches: 130`, `followups: 1`, `escalations: 0`, `explicitCauses: 20`.
The check also verifies all 130 inventory entries against their extract lines
and the measured step counts against the supplied summary. Thus the matched
set is 130, not 22; the identified original-population subset remains zero.
The follow-up at line 39 supplies the number 22 only in prose; line 40 preserves
the unresolved cause. Neither supplies a row list. Consequently criterion (b)'s
fixed-count proof remains unmet. Replacing the measured count with the requested
count would contradict both the extract and the instruction to never pad or
drop rows. Criteria (c)–(e) also remain blocked for the original population;
the emitter and grouping sections below apply only within their stated scope.

## UNKNOWN

All 22 original row identities remain UNKNOWN: their individual ledger source
files/line numbers, timestamps, task IDs, steps, emitting gardener and failure
keys were not supplied. There is no defensible way to number or distinguish
these missing members individually. The only population identifier is the
count in line 39 and the escalation step referenced by line 40. No later row
is substituted for a missing member, and no inferred cause is presented as fact.
Original host ledger offsets are also absent for all 130 extract rows.

## Emitter attribution

Citations below refer to the inspected checkout unless a historical SHA is named.
A prefix identifies the emitting subsystem; it need not identify the failing
gardener. In particular, every overseer escalation has the same prefix while
its `gardener` payload names the gardener being monitored.

| Step | Emitter / production input path | Scope of attribution |
| --- | --- | --- |
| `gardener_overseer.escalated` | `src/lib/gardener-overseer.ts:42` defines `OVERSEER_NAME`; line 860 emits the interpolated full step with `gardener`, `kind`, `issue_url`, `last_error`. Lines 852–858 require a persistent condition after healing and invoke escalation. | Emitter known; none of the original rows or their gardener payloads available. |
| `parked_pr.remedy` | `src/lib/parked-pr-remedy.ts:25` defines the step; `takeParkedPrRemedy` constructs the row at line 602. Append paths include line 623 (taken fix-on-pr) and lines 742, 750, 832 (refusals). | All 20 explicit-cause rows in the extract, listed below; not original escalations. |
| `report.followups` | `src/run-task.ts:9225` logs the parsed follow-up entries with available PR/head provenance. | Extract line 39, the source declaration. |
| `fix.needs_design` | `src/cli/commands/fix.ts:7486` emits the design reason and head. | Extract line 40, the unresolved disposition. |
| `followup.harvested` | `src/lib/retro.ts:3076` creates the harvest record from `report.followups` entries read at line 3043. | Extract line 89, linking the later proposal to line 39. |

For the parked rows, the cause is produced by `src/lib/sweep.ts:32691` from an
observed design question. Lines 32701–32702 pass that cause and reason to
`actOnParkedPr` with a real ledger append callback. The remedy emitter copies
`ctx.cause` at `src/lib/parked-pr-remedy.ts:603`. This traces the runtime value
rather than treating the word `needs-design` as the original failure diagnosis.

The named PR head was read directly with `git show
33bb1d6574f08bc00a47228652369c1065d88d25:src/lib/gardener-overseer.ts`.
At that historical revision the name is defined at line 41 and the escalation
is emitted at line 842 with the same four attribution fields. Lines 834–840
check persistence after healing and call escalation. Therefore a literal search
for the full step alone misses this interpolated emitter, and the PR head
provides no substitute for the missing row payloads.

## Failure-pattern grouping

| Gardener / subsystem | Stored cause key | Count | Interpretation |
| --- | --- | ---: | --- |
| Original monitored gardeners: UNKNOWN | UNKNOWN | 22 unlocated | No row-level grouping is measurable. |
| `parked_pr` (remedy subsystem, not a monitored gardener) | `needs-design` | 20 located | Later handling of the unresolved fix; 10 refused close-and-rebuild and 10 taken fix-on-pr. |
| Other run lifecycle / follow-up / approval subsystems | No explicit `cause` field | 110 located | Context rows; absence of `cause` is not a failure key. |

The parked refusal reasons separate into nine plan-lint refusals (lines 47, 55,
59, 61, 71, 73, 81, 84, 93) and one concurrent landing writer (line 52).
Their paired taken rows are 48, 53, 56, 60, 62, 72, 74, 82, 85, 94.
These are reason-based subgroups, not additional stored cause keys. Every pair
occurs after line 39's follow-up. They cannot explain the 22 earlier rows merely
because they quote the same unresolved finding. No `check:ci-log:…`,
`fix_refusal:…`, `hand_fix:…` or `stood-down:…` cause population is recoverable
from these explicit-cause rows.

## Complete located-row inventory

`L` is the one-based line in the supplied extract, not an original host-ledger
line. Each row can be re-found using its timestamp, step and task ID; raw inputs
remain harness-owned. `—` means the row has no explicit `cause` field. All rows
in this table match the source run ID somewhere in their serialized JSON.
The 20 parked rows share the emitter citation above. Other context rows are
inventoried for completeness, without claiming they are the missing population.

| L | Timestamp (UTC) | Step | Task ID | Stored cause |
| ---: | --- | --- | --- | --- |
| 1 | 2026-12-05T18:11:59.913Z | `run_child.admission_waiting` | `W1-T12435` | — |
| 2 | 2026-12-05T18:11:59.914Z | `sweep.fix.child_queued` | `W1-T12435` | — |
| 3 | 2026-12-05T18:12:00.034Z | `memory_budget.enforce_wait` | `W1-T12435` | — |
| 4 | 2026-12-05T18:12:12.448Z | `memory_budget.enforce_wait` | `W1-T12435` | — |
| 5 | 2026-12-05T18:12:58.851Z | `memory_budget.enforce_admit` | `W1-T12435` | — |
| 6 | 2026-12-05T18:12:59.432Z | `run_child.spawned` | `W1-T12435` | — |
| 7 | 2026-12-05T18:12:59.436Z | `sweep.fix.child` | `DAEMON` | — |
| 8 | 2026-12-05T18:13:06.979Z | `run_child.launch_segments` | `W1-T12435` | — |
| 9 | 2026-12-05T18:13:15.141Z | `github.budget.configured` | `W1-T12435` | — |
| 10 | 2026-12-05T18:13:15.171Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 11 | 2026-12-05T18:13:15.283Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 12 | 2026-12-05T18:13:17.599Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 13 | 2026-12-05T18:13:40.349Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 14 | 2026-12-05T18:13:52.413Z | `sweep.disposed` | `W1-T12435` | — |
| 15 | 2026-12-05T18:14:34.763Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 16 | 2026-12-05T18:14:56.357Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 17 | 2026-12-05T18:14:56.361Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 18 | 2026-12-05T18:14:56.362Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 19 | 2026-12-05T18:14:58.604Z | `sweep.fix_capacity` | `W1-T12435` | — |
| 20 | 2026-12-05T18:14:58.895Z | `sweep.fix_capacity` | `W1-T12435` | — |
| 21 | 2026-12-05T18:14:58.895Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 22 | 2026-12-05T18:14:59.060Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 23 | 2026-12-05T18:15:18.359Z | `sweep.fix.prepare_timing` | `W1-T12435` | — |
| 24 | 2026-12-05T18:15:18.490Z | `sweep.fix.parallel_attempts_plan` | `W1-T12435` | — |
| 25 | 2026-12-05T18:15:18.490Z | `sweep.fix.strike_schedule_plan` | `W1-T12435` | — |
| 26 | 2026-12-05T18:16:39.494Z | `fix.remedy_path_execution` | `W1-T12435` | — |
| 27 | 2026-12-05T18:19:17.569Z | `fix.census_snapshot` | `W1-T12435` | — |
| 28 | 2026-12-05T18:19:20.132Z | `skills.selection` | `W1-T12435` | — |
| 29 | 2026-12-05T18:19:32.927Z | `fix.routing_evidence_read` | `W1-T12435` | — |
| 30 | 2026-12-05T18:19:33.763Z | `fix.learnings_shadow` | `W1-T12435` | — |
| 31 | 2026-12-05T18:19:35.336Z | `sweep.fix.child_phase` | `W1-T12435` | — |
| 32 | 2026-12-05T18:19:53.150Z | `worker.assignment` | `W1-T12435` | — |
| 33 | 2026-12-05T18:20:04.003Z | `codex_experiment.excluded` | `W1-T12435` | — |
| 34 | 2026-12-05T18:21:06.271Z | `worker.attempt` | `W1-T12435` | — |
| 35 | 2026-12-05T18:21:06.279Z | `fix.routing_decision` | `W1-T12435` | — |
| 36 | 2026-12-05T18:23:49.637Z | `fix.census_check` | `W1-T12435` | — |
| 37 | 2026-12-05T18:23:52.645Z | `fix.dispatch` | `W1-T12435` | — |
| 38 | 2026-12-05T18:23:52.654Z | `transcript.archived` | `W1-T12435` | — |
| 39 | 2026-12-05T18:23:52.827Z | `report.followups` | `W1-T12435` | — |
| 40 | 2026-12-05T18:23:52.994Z | `fix.needs_design` | `W1-T12435` | — |
| 41 | 2026-12-05T18:23:52.994Z | `fix.needs_design_routed` | `W1-T12435` | — |
| 42 | 2026-12-05T18:23:52.998Z | `fix.done` | `W1-T12435` | — |
| 43 | 2026-12-05T18:23:53.001Z | `fix.learnings_outcome` | `W1-T12435` | — |
| 44 | 2026-12-05T18:23:54.748Z | `sweep.fix_capacity` | `W1-T12435` | — |
| 45 | 2026-12-05T18:23:55.697Z | `run_child.settled` | `W1-T12435` | — |
| 46 | 2026-12-05T18:23:55.698Z | `daemon.child_work_settled` | `W1-T12435` | — |
| 47 | 2026-12-05T18:41:25.008Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 48 | 2026-12-05T18:41:25.012Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 49 | 2026-12-05T18:41:25.042Z | `sweep.disposed` | `W1-T12435` | — |
| 50 | 2026-12-05T18:50:44.449Z | `sweep.disposed` | `W1-T12435` | — |
| 51 | 2026-12-05T18:51:52.852Z | `sweep.disposed` | `W1-T12435` | — |
| 52 | 2026-12-05T21:51:03.568Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 53 | 2026-12-05T21:51:03.574Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 54 | 2026-12-05T21:51:03.734Z | `sweep.disposed` | `W1-T12435` | — |
| 55 | 2026-12-05T21:56:27.462Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 56 | 2026-12-05T21:56:27.471Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 57 | 2026-12-05T21:56:27.493Z | `sweep.disposed` | `W1-T12435` | — |
| 58 | 2026-12-05T22:00:03.252Z | `sweep.disposed` | `W1-T12435` | — |
| 59 | 2026-12-05T22:32:07.396Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 60 | 2026-12-05T22:32:07.402Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 61 | 2026-12-05T22:33:50.343Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 62 | 2026-12-05T22:33:50.354Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 63 | 2026-12-05T22:33:55.180Z | `sweep.disposed` | `W1-T12435` | — |
| 64 | 2026-12-05T22:34:46.015Z | `sweep.disposed` | `W1-T12435` | — |
| 65 | 2026-12-05T22:44:23.495Z | `sweep.disposed` | `W1-T12435` | — |
| 66 | 2026-12-05T22:49:51.149Z | `sweep.disposed` | `W1-T12435` | — |
| 67 | 2026-12-05T22:50:45.413Z | `sweep.disposed` | `W1-T12435` | — |
| 68 | 2026-12-05T22:52:33.129Z | `sweep.disposed` | `W1-T12435` | — |
| 69 | 2026-12-05T23:03:03.361Z | `sweep.disposed` | `W1-T12435` | — |
| 70 | 2026-12-05T23:07:26.393Z | `sweep.disposed` | `W1-T12435` | — |
| 71 | 2026-12-05T23:42:59.078Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 72 | 2026-12-05T23:42:59.089Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 73 | 2026-12-05T23:45:31.409Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 74 | 2026-12-05T23:45:31.423Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 75 | 2026-12-05T23:45:36.897Z | `sweep.disposed` | `W1-T12435` | — |
| 76 | 2026-12-05T23:47:24.806Z | `sweep.disposed` | `W1-T12435` | — |
| 77 | 2026-12-05T23:59:43.623Z | `sweep.disposed` | `W1-T12435` | — |
| 78 | 2026-12-06T00:00:02.744Z | `sweep.disposed` | `W1-T12435` | — |
| 79 | 2026-12-06T00:16:35.722Z | `sweep.disposed` | `W1-T12435` | — |
| 80 | 2026-12-06T00:23:45.509Z | `sweep.disposed` | `W1-T12435` | — |
| 81 | 2026-12-06T00:50:54.882Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 82 | 2026-12-06T00:50:54.885Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 83 | 2026-12-06T00:51:16.423Z | `sweep.disposed` | `W1-T12435` | — |
| 84 | 2026-12-06T00:53:25.378Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 85 | 2026-12-06T00:53:25.380Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 86 | 2026-12-06T00:53:27.962Z | `sweep.disposed` | `W1-T12435` | — |
| 87 | 2026-12-06T01:06:14.557Z | `sweep.disposed` | `W1-T12435` | — |
| 88 | 2026-12-06T01:09:10.944Z | `sweep.disposed` | `W1-T12435` | — |
| 89 | 2026-12-06T01:24:31.509Z | `followup.harvested` | `W1-T12435` | — |
| 90 | 2026-12-06T01:28:21.767Z | `followup.file_refused` | `RETRO` | — |
| 91 | 2026-12-06T01:29:25.680Z | `fleet_lane.decided` | `followup:work-fix-dispatch-W1-T12435-1796490645399-470d:2026-12-05T17:18:43.101Z:0` | — |
| 92 | 2026-12-06T01:29:25.685Z | `panel.proposal_declined` | `followup:work-fix-dispatch-W1-T12435-1796490645399-470d:2026-12-05T17:18:43.101Z:0` | — |
| 93 | 2026-12-06T02:07:01.533Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 94 | 2026-12-06T02:07:01.535Z | `parked_pr.remedy` | `W1-T12435` | needs-design |
| 95 | 2026-12-06T02:22:21.561Z | `sweep.disposed` | `W1-T12435` | — |
| 96 | 2026-12-06T06:17:14.717Z | `inbox.draft_synthesized` | `DAEMON` | — |
| 97 | 2026-12-06T06:17:14.877Z | `inbox.draft_shortlist_recall` | `DAEMON` | — |
| 98 | 2026-12-06T06:17:14.877Z | `inbox.draft_account` | `DAEMON` | — |
| 99 | 2026-12-06T06:32:57.720Z | `inbox.drafted` | `DAEMON` | — |
| 100 | 2026-12-06T07:58:03.537Z | `fleet_lane.decided` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 101 | 2026-12-06T07:58:12.155Z | `ratify.cli_started` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 102 | 2026-12-06T07:58:45.495Z | `worktree.prune` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 103 | 2026-12-06T07:58:46.408Z | `worktree.add` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 104 | 2026-12-06T07:58:46.469Z | `worktree.node_modules` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 105 | 2026-12-06T07:58:46.472Z | `worktree.typecheck_entry_skipped` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 106 | 2026-12-06T07:58:48.868Z | `worktree.add` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 107 | 2026-12-06T07:58:48.916Z | `worktree.node_modules` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 108 | 2026-12-06T07:58:48.918Z | `worktree.workspace_node_modules` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 109 | 2026-12-06T07:58:48.918Z | `worktree.typecheck_entry_skipped` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 110 | 2026-12-06T07:58:55.758Z | `approve.id_materialized` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 111 | 2026-12-06T07:58:55.793Z | `approve.shards_written` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 112 | 2026-12-06T07:59:54.399Z | `child_entry.store_build_requested` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 113 | 2026-12-06T07:59:54.416Z | `child_entry.store_miss` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 114 | 2026-12-06T07:59:54.417Z | `plan_pr.check_proof_child` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 115 | 2026-12-06T08:00:03.661Z | `child_entry.store_miss` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 116 | 2026-12-06T08:00:03.671Z | `plan_pr.check_proof_child` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 117 | 2026-12-06T08:00:07.448Z | `child_entry.store_miss` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 118 | 2026-12-06T08:00:07.455Z | `plan_pr.check_proof_child` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 119 | 2026-12-06T08:00:10.872Z | `child_entry.store_miss` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 120 | 2026-12-06T08:00:10.875Z | `plan_pr.check_proof_child` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 121 | 2026-12-06T08:00:13.613Z | `child_entry.store_hit` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 122 | 2026-12-06T08:00:13.614Z | `plan_pr.check_proof_child` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 123 | 2026-12-06T08:02:54.936Z | `push_gate.ran` | `HARNESS` | — |
| 124 | 2026-12-06T08:03:20.242Z | `ratify.approved` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 125 | 2026-12-06T08:03:22.658Z | `pr.opened` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 126 | 2026-12-06T08:03:25.444Z | `child_entry.store_present` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 127 | 2026-12-06T08:03:32.260Z | `run.awaiting_external` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 128 | 2026-12-06T08:03:32.261Z | `ci.polling` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 129 | 2026-12-06T08:04:04.304Z | `gate.merged_before_review` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |
| 130 | 2026-12-06T08:04:07.663Z | `ratify.cli_exited` | `followup:work-fix-dispatch-W1-T12435-1796494309684-ebf3:2026-12-05T18:23:52.827Z:0` | — |

## Recommended source fix

One bounded recommendation: repair the follow-up evidence handoff so a finding
about selected ledger rows preserves their source file/line identities and
`ts`, `step`, `task_id`, `gardener`, `kind`, `last_error` and available cause key.
Line 39 demonstrates the production handoff currently supplying only a count
and prose for this finding; `src/run-task.ts:9225–9226` records those entries.
The producer selecting the original 22 is UNKNOWN, so this recommendation must
first locate that producer; changing only the logger cannot recover absent
identities. This is an evidence-provenance repair recommendation, not a claim
that it fixes the original escalation cause. This note implements no repair.

Line 40 rules out choosing gardener/time-window suppression from this evidence:
it explicitly preserves the unresolved production cause and relapse risk.
Lines 47–48 through 93–94 rule out attributing the original population to the
later parked-remedy loop; they follow the finding and carry a different step.
Line 52 also prevents treating every later refusal as the same lint defect.
The missing original rows leave an overseer persistence defect, an individual
gardener defect and legitimate repeated failures unresolved alternatives; no
available row rules them out. Selecting exactly one original-cause source fix
therefore remains blocked on an authorized extract of those 22 rows, with their
original source locations and attribution payloads.
