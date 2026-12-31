# Plan-move hold and public status flips

Source audit at `9ed626ae809cf30e2b51d939506a6bbc49c34691`.
The locally stored origin/main was one commit ahead; its diff touches only the
GitHub read broker and its test. This note was absent there, so all five heading
proofs were missing. This is a source map, not evidence of a live race incident.

## Writer

The sole storage writer/remover is `writePlanMoveActive` in
`src/lib/plan-reconcile.ts:344-354`. It writes
`<stateDir>/plan-task-move-active.json`, deduplicating and sorting IDs, then
renaming a PID-specific temporary file over the note. An empty list unlinks it.
Atomic replacement prevents partial JSON; it provides no exclusion with landing.

The production caller is `publishPlanMoveHold` in `src/lib/daemon.ts:7124-7127`,
not the CLI daemon file named in the older proposal. It selects
`fleetLane.stateDir ?? plainBackfill.stateDir` at line 7123; no directory means
no publication. The production CLI supplies `join(config.root, "state")` for
both plainBackfill (`src/cli/commands/daemon.ts:3674`) and fleetLane (line 3693).
Publication errors are logged as `plan.move.hold_unpublished` and swallowed;
apply can therefore proceed without a successfully published hold.

`runPlanTaskMoveTick` publishes preview IDs before awaiting apply
(`src/lib/plan-task-move-janitor.ts:337-339`) and retained IDs or an empty list
in its finally (lines 359-362). The daemon supplies that callback at
`src/lib/daemon.ts:7136-7137`. Preview/apply output supplies `ids` or `id`
through `carriedIds` (janitor lines 215-225, 337, 344); these are mover outputs,
not a new configuration input. `createPlanTaskMover` restores pending-step IDs
from ledger rows at lines 230-237, but does not itself publish the note.

The only other callers found in src/ and test/ are in
`test/plan/hold-reconcile-flips-during-active-plan-moves.test.ts:38`; that suite
also writes malformed note bytes directly at line 83. No other storage writer,
remover or literal-filename user was found in that sweep.

## Reader

`readPlanMoveActive` (`src/lib/plan-reconcile.ts:361-372`) is the storage reader.
Absent means hold nothing; invalid JSON, invalid IDs or a read exception after
the existence check means hold everything. Valid JSON becomes a captured Set,
not a live view of the file. The production call is
`src/lib/measurement-cadence.ts:3204`, once per reconcile report unless `moving`
is injected. Tests call the reader at lines 21 and 85 of the suite above.
`planReconcileCadence` consumes the snapshot at lines 1858-1879: held credit
becomes undefined, held requeues are excluded, and reports name
`plan-move-in-flight` (constant at `src/lib/plan-reconcile.ts:333`).

The production hook passes `join(root, "state")` into the report at
`src/run-task.ts:21498`, with `root = config.root` at line 21411. It also passes
that directory into the production reconcile builder at line 21487. The daemon
builds the hook with its own config at `src/cli/commands/daemon.ts:2974`.
The child spawn receives the same config at lines 2976-2982, serializes it as
`RMD_MEASUREMENT_CADENCE_CHILD_CONFIG` in
`src/lib/measurement-cadence.ts:5243`, validates it at lines 5117-5133 and
passes it through `measurementCadenceChildRun` (5137-5142) to
`src/measurement-cadence-child.ts:98-101`. Thus both production daemon paths
read the writer's configured state directory, not the code checkout's state/.

The fallback `configFor = () => deps.config ?? loadConfig()` is at
`src/run-task.ts:21390`, called for the run at line 21554. With no named config,
the child uses this fallback; malformed named config throws rather than falling
back. `loadConfig` is defined at `src/lib/config.ts:581` (default root at 590).
A manually launched unnamed child is not guaranteed to share a separately
configured daemon's root. Production supplies the config explicitly. This is
configuration propagation, not an unconditional equality for arbitrary callers.

## Race window

The window is OPEN. The read at `measurement-cadence.ts:3204` precedes selection
and `opts.land` at line 1879. The production adapter builds edit callbacks at
lines 1977-1984 and invokes its land seam at 1985. Those callbacks recompute
statuses against current record text, but never reread the hold note.

`buildPlanReconcileProductionInput` (`src/run-task.ts:17924-17930`) routes via
the catalog-aware builder when stateDir is supplied; that builder retains the
public builder at lines 18000-18018. Its additional
`protectInFlightCatalogMoves` filter (`src/lib/status.ts:134-145`, wired at
`src/run-task.ts:18022`) suppresses IDs already observed moving in the catalog
snapshot. It neither reads this note nor revalidates at landing, so a new move
after that snapshot remains possible. Public landing uses
`planReconcileLanding` (`src/lib/feedback-landing.ts:2308-2324`), whose default
is `landPlanReconcileShardsAsync` (2280-2286), then `landContentAsync` and the
plan-reconcile landing steps. It builds a scratch-index commit, runs preflight,
and pushes/opens the public landing PR (push path at lines 4635-4684).
`src/run-task.ts:21546` awaits `planReconcile.settled()` after the report;
awaiting completion does not make selection and publication synchronous.
Public main changes only on subsequent PR merge, another interval to account for.

The daemon starts move ticks detached (`src/lib/daemon.ts:7131-7137`). Its
single-flight guard serializes move ticks with each other, not with the cadence
child or landing. A tick can publish a hold and start apply after the snapshot
read and before the landing edit/commit/push. Main-blob drift checks in the
landing (feedback-landing lines 4647-4664) protect changed blobs; a hold note
change alone is not a changed public blob. There is no shared exclusion in
these paths. The human-invoked `rmd move-task` entry also calls `movePlanTask`
directly (`src/run-task.ts:43491`) without publishing a hold. A final reread
alone would leave another gap between that read and publication.

## Note outlives its move

The normal release test is `a settled plan move releases the held reconcile
flip on the next pass` in
`test/plan/hold-reconcile-flips-during-active-plan-moves.test.ts`. It closes the
step and runs another tick; external settlement alone does not remove the note.
Source paths that can retain it are:

- A step lands/closes externally between ticks: IDs remain until a later tick
  verifies settlement (janitor lines 286-306) and finally publishes. The normal
  release test covers that next-tick release, not a bounded release time.
- A detached tick hangs before finally, including while waiting on heads,
  last-step reads, dry run, stall observation or apply. The daemon refuses a
  second tick while one is in flight (daemon lines 7131-7141). The suite
  `test/plan/a-move-janitor-tick-still-in-flight-names-its-phase.test.ts` covers
  phase reporting and the guard; no test found proves stale-note release after
  a hang. A hang before first publication can instead leave no hold at all.
- A crash/kill after publication bypasses finally. Restart reseeds memory from
  the newest ledger step (janitor lines 230-237); only a subsequent tick
  republishes or clears. A crash before the step row is logged may seed no
  pending step. `W1-T13681 criterion 5` in
  `test/plan/the-plan-task-move-janitor-runs-one-move-per-converged-tick.test.ts`
  covers cut-off move convergence, not on-disk hold-note recovery. No note
  recovery test found.
- A later tick returns early while memory still has lastStep: move switch off,
  unavailable/mismatched selection, dispatch off/unavailable, heads unreadable,
  or last-step open/unreadable/unverified (janitor lines 275-301). Finally
  republishes the retained IDs even if the external move has already settled.
  An unresolved read/observation can delay clearing after settlement is noticed.
  Ordinary tick gating is tested in the W1-T13681 suite; no on-disk stale-note
  test found for these branches. With no lastStep, finally clears active IDs.
- Clearing/replacement can fail (unlink, mkdir, write or rename), leaving the old
  note; the production callback swallows that failure (daemon line 7127).
  No publication-failure/stale-note test found. A crash during atomic replacement
  can similarly leave the old note and a temporary file.
- If no later tick runs (daemon stopped, mover unwired), or a restarted process
  uses another state root, nothing expires or cleans the original note. There
  is no timestamp/TTL in its format. No stale-note lifecycle test found.

The hold suite's other tests cover selective active holds, stable public records
and unreadable JSON holding all flips. The malformed-note test proves the read
policy, not repair or expiry. The note's comment promising none survives a move
is conditional on later successful tick publication, not a guaranteed lifetime.

## Implement scope

A subsequent hold-flip implementation needs the following changes and proofs;
this audit changes no runtime behavior:

1. Carry one explicit state-directory identity through daemon, cadence child
   and standalone entry points. Proof: production-spawn/config-fallback tests
   with different code-checkout and configured roots; invalid named config must
   fail without reading another root.
2. Coordinate move admission/apply with reconcile selection and public landing,
   including queued PR lifetime through merge or cancellation. Wire both daemon
   and direct CLI movers. Proof: controlled interleavings that publish/start a
   real mover after selection and during landing, asserting no conflicting
   public flip is published or merged; preserve unrelated task progress. A
   snapshot-only filter or an uncoordinated final reread cannot carry this proof.
3. Make publication failure an explicit admission outcome before apply, and
   distinguish failed cleanup from successful release. Proof: filesystem error
   cases for initial publication and clear/rename, asserting mover and reconcile
   outcomes rather than just log text.
4. Define ownership and recovery for retained notes across hangs, crashes,
   disabled gates, unreadable settlement and restarts; reconcile with the actual
   pending step before releasing IDs. Proof: restart with a persisted note both
   before and after the ledger row, externally closed/landed steps, blocked ticks
   and failed cleanup. Elapsed time alone must not release a still-active move.
5. Preserve current selective holds, requeue exclusion, fail-closed reads,
   next-tick normal release and current-text status composition. Proof: retain
   the four existing hold tests and add production-landing coverage for requeues
   and current-text edits. Each new concurrency/lifecycle test must fail when
   its corresponding coordination/recovery change is removed.
