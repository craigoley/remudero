# Branch-gap persistence in W1-T15551's window

The observation window is identified by the host reviewer, but persistence after repair remains unmeasured here: the four-step ledger extract is absent from this checkout.

Inspected on 2026-12-18 at `9bbab2b6311e42cc0259f424ed959487f6085de5`.
The locally stored `origin/main` matches HEAD (behind/ahead: 0/0); this is
not a remote-freshness claim. No host state was read and no ledger zero is
reported as a measurement.

## Cohort and source coverage

The historical source is [W1-T15551's report](../preopen-gate-branch-gap-recon.md),
read from commit `58999c3db84609c2beaedc38d9051d7f2fcf9bdc` as well as HEAD.
Its source anchors describe `a0f6f6f5580700debe2ac898f7dc9493f0e3dccf`;
the gate/continuation sequence was also read at that commit. Its final open
question requests the four-step run-id join; it does not publish an extract,
run_ids, a window start, or a window end. The commit date is not an observation
boundary. The host review supplied the missing window through a staging-row
observation; it supersedes the earlier claim that the boundaries were unknown:

- Inclusive start: `2026-12-02T02:04:14.993Z`.
- Exclusive end: `2026-12-16T02:04:14.993Z` (14 days).
- Reported source: host `state/ledger.ndjson`, `step=ledger_evidence.staged`,
  `run_id=W1-T15551-1797386462371`, `ts=2026-12-16T02:05:05Z`.
- Reported coverage fields: `sources_read={live:1, plain:0, gzip:276}`.

These are reviewer-supplied observations, not a fresh extraction by this worker.
The review gives no physical line number, complete staging row, per-step counts,
unread-archive count, or selected-row newest timestamp. Its separate statement
that the host now has 506 `ledger.*` files is a later inventory; it cannot be
substituted for the historical per-form read counts. All four requested steps
use the exact half-open window above. Selecting another trailing 14-day window
at today's staging time would answer a different question.

The task contract supplied to this worker is the authority for the requested
report. Exact task-id searches of HEAD's `plan/tasks.yaml`, `plan/tasks.d/`, and
`docs/` found no W1-T17288 record. The report path is absent from `origin/main`,
so none of the three acceptance heading proofs already passes there.

| Requested ledger step | Intended selection in the original window | Historical rows available here |
| --- | --- | --- |
| `pr.open_refused` | Preserve all classes; cohort uses `refusal_class=branch-gap` | Unavailable |
| `verdict` | Preserve all verdicts; terminal refusal uses `stage=pr_open.refused` and checks `refusal_class` | Unavailable |
| `implement.preopen_gate` | Preserve initial and `after_repair=true` results, including skipped/unmeasured | Unavailable |
| `implement.preopen_continued` | Preserve repair continuations and distinguish `continued_by=self_check` | Unavailable |

Coverage distinction: the historical read counts below come from the review;
the current-worker counts come from the missing local evidence paths. Neither
column establishes historical enumerated-file counts or unread-file counts:

| Ledger form | Expected union input | Historical sources read, reported by reviewer | Files opened here / unread count / newest timestamp |
| --- | --- | --- | --- |
| Compressed rotations | `state/ledger.*.ndjson.gz` | 276 | 0 / unknown / unknown |
| Plain rotations | `state/ledger.*.ndjson` | 0 | 0 / unknown / unknown |
| Live file | `state/ledger.ndjson` | 1 | 0 / unknown / unknown |

There is no checkout-local `state/` or `.rmd-evidence/` directory (`ls -ld`
reports each missing). The host state directory is outside this worker's read
authority. Repository test fixtures are not observations of production runs.
There was therefore no extraction, deduplication, or time filtering of historical
rows in this run, and no claim that any ledger form is empty on the host.

The installed delivery path is
[prepareLedgerEvidenceBlock](../../src/lib/ledger-evidence.ts#L159), called by
[run-task-verb](../../src/cli/commands/run-task-verb.ts#L6254).
It stages `.rmd-evidence/<task>.ledger.ndjson` and `<task>.summary.json` only
when the task supplies an evidence specification. Neither file is present for
this task. This observation does not establish why staging was absent.
The installed specification uses `window_days` relative to staging time;
reusing the same number of days at a later time does not reproduce the original
window. Its summary includes per-form `sourcesRead`, `unreadArchives`, `byStep`,
`windowStart`, `windowEnd`, and `newestTs`. The latter is the newest **selected**
row, not the newest timestamp of the entire host corpus.

## Run-id join and findings

No refusal-cohort run_ids can be enumerated from the available evidence.
The supplied staging run_id identifies the research run, not a branch-gap refusal. All of
these counts are **unmeasured**, not zero:

| Population | Count | Supporting run_ids |
| --- | --- | --- |
| Distinct runs with a branch-gap refusal | Unmeasured | Unavailable |
| Refused runs with matching terminal refusal verdict | Unmeasured | Unavailable |
| Refused runs with an ordered repair continuation and after-repair gate | Unmeasured | Unavailable |
| Refused runs whose after-repair gate passed | Unmeasured | Unavailable |
| Refused runs whose after-repair gate failed | Unmeasured | Unavailable |
| Refused runs with skipped/unmeasured repair gates or incomplete evidence | Unmeasured | Unavailable |

The runtime join key is produced by the run-scoped logger, which supplies
`run_id` and `task_id` to every step
([run-task-verb](../../src/cli/commands/run-task-verb.ts#L4699)).
Current producers were verified rather than relying on historical line numbers:

- [Initial gate](../../src/cli/commands/run-task-verb.ts#L7102) logs
  `result`, `failed`, and gate details under `implement.preopen_gate`.
- [Repair continuation and recheck](../../src/cli/commands/run-task-verb.ts#L7131)
  log `implement.preopen_continued`, then a gate with `after_repair: true`.
  A worker error can return before the recheck.
- [Self-check continuation](../../src/cli/commands/run-task-verb.ts#L7180)
  uses the same continuation step with `continued_by: "self_check"`;
  that row alone is not evidence of gate repair.
- [recordRefusedPrOpen](../../src/lib/pr-open.ts#L315) emits `pr.open_refused`
  with `refusal_class`, `reason`, branch, head SHA, and available proof details.
- [Terminal catch](../../src/cli/commands/run-task-verb.ts#L7636) emits
  `step=verdict`, `stage=pr_open.refused`, `verdict=failed`, and
  `refusal_class` from the refusal exception. `pr_open.refused` is a stage,
  not the step to extract.

These producers demonstrate that a later refusal can follow a repair round;
they do not establish how often it happened. No refusal can currently be
classified as persisted, resolved, or unresolved in the requested window.

For a reproducible join once the authorized evidence is supplied:

1. Use the exact inclusive start and exclusive end above. Verify the
   reviewer-supplied staging identity and boundaries against the delivered summary.
2. Enumerate all three ledger forms above, record enumerated and successfully
   opened file counts separately for each form, and retain unread-file errors.
   Check corpus timestamp coverage against both boundaries. Extract the four
   exact step names, parsing JSON rather than matching a stage as a step.
   Preserve source filename and physical line number for each row.
3. Deduplicate identical raw rows across rotations, retaining their source
   locations. Do not collapse distinct rows just because they share a run_id.
   Select `start <= ts < end`; count raw rows, distinct rows, and distinct runs
   separately. Retain missing/invalid timestamps and run_ids as anomalies.
4. Group by exact `run_id` and order by parsed timestamp. For each branch-gap
   refusal, list the initial failed gate, non-self-check repair continuation,
   `after_repair=true` gate, refusal, and matching terminal verdict. Record
   timestamps, gate result/failed steps, branch/head, refusal reason, and proof
   details. Resolve timestamp ties from source order only where that order is
   established; otherwise classify the sequence as ambiguous.
5. Count a refusal after repair only with the ordered repair evidence preceding
   it. Separate after-repair pass, fail, skipped, and unmeasured outcomes.
   Do not interpret a passed gate as proof the later refusal has the same cause
   as the initial gate failure. Report missing/conflicting evidence separately.
6. For runs crossing either window boundary, obtain the four steps outside the
   window as explicitly labelled supporting context, without expanding the
   refusal cohort. Without that context or complete source coverage, an
   unmatched row remains unclassified rather than evidence of persistence.

## Limits and positive control

The repository search had a positive control: the same `git grep -n -F`
surface found `How often does a` at HEAD's
`docs/preopen-gate-branch-gap-recon.md:59`. Reading that file from the named
historical commit confirmed its join request. `git cat-file -e` successfully
resolved that existing document on `origin/main`, while it failed for the new
report path. These controls establish repository visibility only.

**The extraction positive control has not been executed.** The review supplies
a known production staging-row identity, but the corpus and four-step extract
are still absent. The session's explicit deny on `/home/node/Remudero/state`
precludes direct reads, escalation, or invoking a helper to read it indirectly.
The installed staging module documents that only the selected rows cross into
the checkout; no such delivery exists here.

The staging row is **50.007 seconds after the exclusive window end** and its
step is not one of the four requested steps. Therefore the exact four-step,
in-window filter must exclude it. It can control a separate metadata lookup
that locates the historical extract and validates its summary, but it cannot
by itself demonstrate that the four-step extraction selected an in-window row.
A positive control for that extraction must name a known row with one of the
four steps and `start <= ts < end`, and recover it with the same selector.
No observed recovery count is available. A source-code producer, repository
search, or hypothetical expected hit does not constitute a passing ledger
control.

Before accepting the extraction, recover an independently known in-window
production row (run_id, timestamp, exact step, and source location) and verify
that the same extraction selects it. Publish that control's observed identity
and count with per-form coverage, unread counts, and corpus timestamp bounds.
A passing control alone does not establish completeness; reconcile form counts
and ensure the corpus covers the original window. Preserve errors instead of
discarding them with shell redirection. No persistence rate or repair efficacy
estimate is supported by this report's current evidence.
