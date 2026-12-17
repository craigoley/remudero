# sweep.fix.dispatch_failed: error shapes and emit paths

The observed step combines dispatch refusals, lost children and abandoned admission; its message alone does not establish a retry policy or a common repair.

## Evidence and scope

Inspected source at `adfc945f05a0f33582b90f3bedbffa883841f507` on 2026-12-15.
The local branch and `origin/main` ref files both name that SHA; remote freshness was
not established. The requested page did not exist before this change.

The supplied ledger-union extraction contains **799** rows, all with step
`sweep.fix.dispatch_failed`, covering **314** distinct PR numbers. Its window is
`[2026-11-15T21:12:44.424Z, 2026-12-15T21:12:44.424Z)`; observed rows span
`2026-11-16T01:04:04.862Z` through `2026-12-15T18:25:57.809Z`.
The extraction summary reports one live source, zero plain rotations, 388 gzip
archives and zero unread archives. These are extraction receipts, not an independent
re-read of the host archives. Counts below come from parsing every supplied JSON line;
the 799 matching steps are the positive control. The last portion of the window has
no matching row, rather than a measured absence of all daemon activity.

## Original triple resolution

The source searched for the original three rows was run
`W1-T15050-1797368928951`, observed while working at PR #22401 head
`240153926f7da35e5f6b418f477ea70f38df5ed9` (short head `240153926f`). That
head is **not reachable from origin/main**. I checked with
`git merge-base --is-ancestor 240153926f7da35e5f6b418f477ea70f38df5ed9 origin/main`
(exit 1); the PR's squash merge `2997bdc093b440c5890a430f7db19d867363cd40`
is reachable from `origin/main` (same command with the squash SHA, exit 0).

**UNRECOVERABLE:** the original triple cannot be mapped to three timestamps and
run IDs from the available record. I searched:

- The source run's ledger rows in the preserved backup's
  `ledger.2026-12-15T23-59-59-415Z.ndjson.gz`, filtered to run
  `W1-T15050-1797368928951` and step `sweep.fix.dispatch_failed`; no matching
  rows were present.
- PR #22401's merged change and its page at head `240153926f`; the page records
  799 extracted rows and discusses three scout rows at
  `2026-11-16T01:04:04.862Z` (`GARDEN-scout-1794790679949`),
  `2026-11-16T01:42:42.459Z` (`GARDEN-scout-1794792877771`) and
  `2026-11-16T02:39:18.055Z` (`GARDEN-scout-1794796341553`), but explicitly
  says those are not proven to be the originally requested triple.
- The task's source run reference and PR head recorded in the available task
  contract; neither identifies row timestamps or run IDs.

The three scout rows therefore remain examples from the 799-row extraction,
not a resolved identification of the original triple. The old `sweep.ts` line
hints 19326, 22119 and 22147 now lie in review/history handling, not these
emitters. The surviving symbols and current emit sites are listed below.

## Current emit sites and retained error information

All line references in this page refer to the inspected SHA. In particular,
`src/lib/sweep.ts` has four current writers of `sweep.fix.dispatch_failed`:

| Emit site | Input and row shape | Error class, stack and cause retained in this row | Retry information |
| --- | --- | --- | --- |
| `adoptChildWork`, `src/lib/sweep.ts:24811` | A fix child's `settled` promise rejects; first settlement only. Carries PR/head, `child_run_id`, optional dedupe key and memory-shed flag; `error` is `String(reason.message ?? reason)` capped at 4000 characters plus a truncation annotation. | Only message text survives. Neither error class/name, stack, cause nor the lost child's structured `loss` field is copied. | Message can identify a refusal or container loss; child ID permits correlation. No explicit transient/permanent field or retry outcome. |
| `hostFixDispatch`, `src/lib/sweep.ts:29301` | `spawnFix` returns an abandoned admission result, after the review deferral branches. Carries PR/head, optional dedupe key, `reason`, `admission_run_id`, `admission_waited_ms`; fixed `error`: `fix child admission abandoned; no worker spawned`. | No exception required; class, stack and cause are inapplicable. This is a returned admission outcome. | Names abandonment and elapsed wait, but not a transient/permanent decision. |
| `detachFixDispatch`, `src/lib/sweep.ts:29374` | In-process `work(onPhase, decided)` rejects. Direct append includes run/task, PR/head, optional dedupe key; message extraction and cap are the same as child settlement. | Class/name, stack and cause are discarded by the projection. Non-Error rejections fall back to string conversion. | Message only; no structured retry classification. |
| CI-handoff resume catch, `src/lib/sweep.ts:31867` | Awaiting `resumeHandedOffFix` throws/rejects. Logs task, PR/head and `error: String(error)` through `actionError`. | A normal Error's string includes its name and message, but there is no separate class field, stack or cause. This site applies no excerpt cap. | No structured retry classification; it records an exception during resume setup. |

The cap is defined by `STDERR_EXCERPT_CAP` and `capStderrExcerpt` in
`src/lib/worker.ts:691-695`. Truncation is explicit, but can remove diagnostic detail.
The `log` sites require the production logger to persist the row. The daemon logger
in `src/cli/commands/daemon.ts:1690-1695` appends to its configured ledger with
run/task/lane fields; it is supplied to `buildSweepLightHook` at line 3352 and
onwards. That hook passes `log` through its common sweep dependencies
(`src/cli/commands/sweep.ts:1642`). The one-shot sweep supplies its own append-backed
logger (`src/cli/commands/sweep.ts:834-835`). The two direct append sites use
`deps.appendLine ?? appendLedger` (`src/lib/sweep.ts:27358`).
`appendLedger` delegates to `appendLedgerWhole` (`src/lib/ledger.ts:361`), which writes
the ledger record. Logging is not evidence that a fix worker actually ran.

## Rejected dispatch to ledger row

The hosted path is `detachFixDispatch` → `hostFixDispatch` → `host.spawnFix`.
A launched child's settlement promise is passed to `adoptChildWork`
(`src/lib/sweep.ts:29314-29319`). A daemon restart also adopts children through
`adoptChildWork` (`src/lib/daemon.ts:6558`). The child executes
`runFixDispatchChild` → `runAdmittedFixDispatchChild` →
`runRecheckedFixDispatchChild` (`src/lib/sweep.ts:24611-24745`). Rechecks, fleet
holds, worker admission and declined dispatch outcomes can produce
`new Error("fix dispatch refused: …")`. These are production refusals before or
instead of a worker round, rather than hypothetical injected errors.

The child runner catches its failure and serializes `toRunChildFailure(error)` into
failed status (`src/run-child-main.ts:409-420`). That serializer keeps bounded
message, class, reason class and selected fields, but no stack or cause
(`src/lib/run-child-contract.ts:467`). The runner separately writes a stack to
stderr when available. In the parent, `awaitRunChild` reconstructs the failure
through `fromRunChildFailure`, rejecting `settled`; an unclassified failure instead
becomes a lost run (`src/lib/run-child.ts:1221-1234`). Container-identity mismatches
can directly produce `RunChildLostError` through its `lost` arm at line 1218.
`adoptChildWork` turns that rejection into an outcome, settles the registry entry,
and calls `log("sweep.fix.dispatch_failed", …)` with the projected message.
Thus structured failure information available earlier is absent from this final row.

The in-process path is `detachFixDispatch` → `detachPassFix` →
`work(onPhase, decided).catch(...)` → `appendLine(ledgerPath, row)` →
`appendLedger`. The catch at `src/lib/sweep.ts:29371-29380` consumes the work
rejection after appending its failure row. The outer resume path calls
`resumeHandedOffFix` → `detachFixDispatch`; exceptions escaping that setup instead
reach the catch at line 31865 and its logger. A rejection caught inside detached
work belongs to the inner emit site, not automatically the outer resume catch.

Admission abandonment takes a separate path: `host.spawnFix` returns an abandoned
result → release claim → direct append at line 29301. It is not a rejected child:
no worker was spawned. Review-in-flight and review-precedence results take earlier
branches and do not emit this abandonment row.

## Deployed revision attribution rule

Only a deploy.ok row establishes a deployed revision, taken verbatim from its `to` field. For a
timestamp, the latest deploy.ok at or before it names the revision. If the timestamp is before any
healthy deploy, the revision is unknown with reason `no-prior-healthy-deploy`. A
deploy.unhealthy_rollback after the latest deploy.ok makes the revision unknown with reason
`rolled-back-since-last-healthy-deploy`. The deploy.kickstart and deploy.pulled rows never establish
a deployed revision. This rule never guesses a revision.

## Observed rows and attribution limits

The supplied rows partition without overlap as follows:

| Observed shape | Rows | Attribution against current source |
| --- | ---: | --- |
| Has `child_run_id` | 759 | Matches `adoptChildWork`; exact historical deployed revision is unverified. |
| Has `admission_run_id`, fixed abandonment error | 36 | Matches `hostFixDispatch`; all have `reason: admission-abandoned`. |
| Scout `reason`, no `error`, PR/head or child ID | 3 | No matching current sweep emit site; individually identified below. |
| PR/head and message, neither child nor admission ID | 1 | Compatible with an in-process append; historical emitter cannot be uniquely proven from shape. |
| **Total** | **799** | Exhausts the supplied extraction. |

Concrete row identities and error shapes:

| Timestamp / run | Attributed deployed revision | Error and emit-path finding | Transient versus permanent? |
| --- | --- | --- | --- |
| `2026-11-16T01:04:04.862Z`, `GARDEN-scout-1794790679949` | `99a71759f21eae38289427f7291592186628d3af` | Scout task `W1-T9946`; `reason` says sizing spans two concerns (ledger, sweep) at low risk and requires higher risk or decomposition. No `error`, class, stack or cause. No current matching writer in `src/lib/sweep.ts`. | An actionable sizing refusal, not evidence of a transport failure; historical producer remains unverified. |
| `2026-11-16T01:42:42.459Z`, `GARDEN-scout-1794792877771` | `99a71759f21eae38289427f7291592186628d3af` | Same sizing reason and absent error metadata; distinct scout pass. No current matching sweep writer. | Same limitation; repetition does not establish a dispatch repair. |
| `2026-11-16T02:39:18.055Z`, `GARDEN-scout-1794796341553` | `ceb0914b5aab5a064186d1573da28fb002195e95` | Same sizing reason and absent error metadata; third scout pass. No current matching sweep writer. | Same limitation. These are the three scout rows, not a proven identification of the originally requested triple. |
| `2026-11-16T02:00:01.029Z`, `DAEMON-1794794311545-7`, PR 18689 | `ceb0914b5aab5a064186d1573da28fb002195e95` | Child `work-fix-dispatch-W1-T12527-1794794006515-1128`: `run child … lost: status names container 3d28f50d1b97@proc:3750970, this is 9c1a12e377d0@proc:4063115`. Matches `adoptChildWork`; current producer is container generation comparison → `RunChildLostError` → rejected settlement. Class/stack/cause absent from row. | Identifies a lost child across containers; does not show whether retry succeeded. |
| `2026-11-20T13:33:31.766Z`, `DAEMON-1795181139281-7`, PR 19812 | `f176b71eb65088f7de909663997cf47e92ec643e` | Admission `work-fix-dispatch-W1-T13905-1795181601243-b28f`, waited 0 ms; fixed abandonment error and `reason: admission-abandoned`. Matches returned-result append in `hostFixDispatch`; no exception metadata. | Establishes no worker spawned, not why retry would succeed. |
| `2026-11-18T18:13:08.080Z`, `DAEMON-1795018965355-8`, PR 19362 | `e6154ca40905376ea5593024802468d255cdfe5c` | `error: task catalog unreadable: ops-unreadable`; no class/stack/cause. No child/admission ID. Message-only in-process shape; cannot uniquely attribute a historical emit site. | Cannot distinguish temporary catalog access failure from persistent configuration failure. |

Grouping all 799 observations by their actual message/reason yields:

| Message family | Rows |
| --- | ---: |
| Worker admission refused (live host capacity exhausted) | 305 |
| PR head moved | 118 |
| CI resume refused (89 checkout mismatches, 2 conflicted heads, 1 consumed/replaced handoff) | 92 |
| Canonical task context changed (75) or unavailable (15) | 90 |
| Child lost after container identity changed | 86 |
| Child admission abandoned | 36 |
| Checkout claim declined | 21 |
| Task/PR retired, merged or closed | 16 |
| Task catalog unreadable | 12 |
| Worker admission held | 6 |
| Temporary worker path permission denied | 6 |
| GitHub call pacer stood down | 5 |
| PR-head task contract unreadable | 3 |
| Scout sizing refusal without `error` | 3 |
| **Total** | **799** |

The frequent CI message has a concrete current producer:
`beginCiWaitResume` compares checkout `HEAD` with `resumeCi.handoff.headSha`
(`src/lib/sweep.ts:6274`) and returns
`CI handoff checkout does not contain the handed-off head`. The child's
`fixRoundNotRunReason` path wraps the declined outcome and throws at line 24745.
It therefore reaches the child-settlement emitter even though its message mentions
CI. Frequency alone does not prove which earlier producer selected a stale checkout.

## Attributed deployed revision for each observed row

Ledger read: the full ledger union in `/home/node/Remudero/state/`, meaning
`ledger.ndjson` plus all 449 `ledger.*.ndjson.gz` archives (451 files, 21,329,638 lines).
The copies under `/home/node/Remudero/state-backups/` were not read. Identical lines
were counted once (51 duplicate target lines removed). The union was read from the
full ledger, not from the step-filtered 799-row extraction, which has no `deploy.*` rows.

deploy.ok rows read: **130** (129 distinct `to` values; `193af0ce7` appears on two rows and
resolves to the same commit). deploy.unhealthy_rollback rows read: **13**, all dated
2026-10-03 through 2026-11-10, before the first window row. None lies between a window row
and its latest healthy deploy, so no window row is rolled back.

The window `[2026-11-15T21:12:44.424Z, 2026-12-15T21:12:44.424Z)` contains **799**
`sweep.fix.dispatch_failed` rows, matching the extraction. The whole union holds 1,764 such
rows; only the 799 in the window are attributed here.

Each `to` value is a 9-character short revision. It was expanded to a full sha only when
`git rev-parse --disambiguate=<to>` plus `git cat-file -t` showed exactly one commit.
All 129 distinct values resolved to one commit, so **no row is recorded as ambiguous short
revision**. Every window row has a latest prior healthy deploy with no later rollback,
so none is unknown.

Count of the 799 window rows by attributed deployed revision:

| Attributed revision | Rows |
| --- | ---: |
| full `314b4bf3c6ee2294aa5b597cbf34a033d4668ebc` | 370 |
| full `e6154ca40905376ea5593024802468d255cdfe5c` | 68 |
| full `4b7ad1ff9a49ae4962d913af56c3370a3081e9ea` | 59 |
| full `dd829e355cf8f0d40c7ce9c983fab32cdc250a88` | 54 |
| full `29e5869a0443cfb916773f83237c3e924fcb8a67` | 51 |
| full `f176b71eb65088f7de909663997cf47e92ec643e` | 46 |
| full `ceb0914b5aab5a064186d1573da28fb002195e95` | 41 |
| full `94f3287c560cd15eb0102e59abfb776888cb6ef1` | 38 |
| full `ba8cf62e373c366d445675851d8200cc9f7ad954` | 36 |
| full `d96205654c781f11b3759b88309a723e9e1a2d35` | 34 |
| full `99a71759f21eae38289427f7291592186628d3af` | 2 |
| ambiguous short revision | 0 |
| unknown, `no-prior-healthy-deploy` | 0 |
| unknown, `rolled-back-since-last-healthy-deploy` | 0 |
| **Total** | **799** |

Attribution is what the ledger's healthy-deploy record says was live at each timestamp.
It does not show that the row's code ran.

## Finding before repair

These rows do not support one class-wide dispatch fix. Capacity exhaustion and
holds can be expected deferrals; head movement invalidates an old decision;
retirement/merge requires standing down; sizing requires a contract correction;
permission and catalog failures need their own causes established. A checkout
mismatch requires tracing the particular checkout and handed-off SHA before changing
the resume guard. None of those distinctions warrants weakening admission or safety
checks based on the step name.

The concrete diagnostic gap is the projection to message-only rows: it loses class,
cause and stack that could distinguish remedies. The evidence points toward
preserving structured dispatch-failure provenance if instrumentation is later
authorized, but does not establish a behavioral repair or a safe automatic retry
rule. No source behavior is changed by this investigation. Historical source
attribution and subsequent retry outcomes remain unproven by this extraction.
