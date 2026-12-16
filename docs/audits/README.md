# Audit fixtures

Golden inputs for the `rmd audit` rung (MASTER-PLAN §6 process proposals, P36).

## Why these files are byte-identical copies

Each `recon-YYYY-MM-DD.md` here is a verbatim copy of an audit pass, stored **unedited**. They are
fixtures, not documentation: the audit rung's own acceptance test is that a scoped re-run
*reproduces* the findings in one of these files from source. Editing a fixture — even to fix a typo
or correct a stale `file:line` — silently changes the target the rung is measured against, so
corrections belong in the task that acts on a finding, never in the fixture.

Read them as **a snapshot of what was true on their date**, not as current state. Several findings
in the 2026-07-21 pass were fixed within hours of it being written.

## `recon-2026-07-21.md` — fixture #1

An external fresh-eyes production-readiness review: 36 findings across 8 pillars, every one labelled
OBSERVED or INFERRED, with the backlog read only *after* findings were frozen so the tracked ratio
measures real blind spots rather than confirmation.

It is fixture #1 for two rungs:

- **the audit rung (T2 monthly)** — first acceptance test: reproduces >= 80% of these 36 findings
  from source
- **the intake rung** — the manual pass that turned this document into filed tasks, amendments,
  doctrine and a process proposal is the worked example the automated intake is measured against.
  Its required output contract is this document's own Top-10 schema: a finding table with
  severity/effort/tracked columns, and recommendations carrying falsifier-shaped acceptance criteria.

### Known corrections to this fixture

Recorded here rather than in the file, because the fixture stays byte-identical. Each was found by
spot-verifying evidence at `file:line` before filing the corresponding task — the distrust-the-report
discipline the intake rung inherits.

- **R-1** — the audit reports the escalation dedup as an "in-memory Set" that resets across restarts.
  It is in fact already ledger-derived and cross-boot (`dispatch.circuit_broken.escalated`). The real
  defect was ordering: the marker was written only *after* a successful `gh` call, so a throwing call
  recorded nothing and every boot retried. Fixed in #472.
- **R-1 liveness** — the loop had already stopped when intake began. Last boot 06:03:57, four hours
  before. It landed as a latent CRIT, not a live incident.
- **R-35** — the audit implies a stale lock blocks work. `acquireInflightLock` already steals a
  dead holder's lock, so it never blocked dispatch. The harm is operator legibility only: a
  circuit-broken task is never re-dispatched, so nothing ever clears its lock. Fixed in #477.

## `recon-2026-09-05.md` — fixture #2

A second fresh-eyes pass, this time with the codebase at ~170k source lines and ~1,080 task
shards: 59 findings across nine pillars (the ninth, "Generality & console-first", grades the tree
against the harness's own stated goal — any repository, every operator interaction through the
console). Eight parallel sweeps; every top finding re-verified at `file:line` or by re-running the
sweep's reproduction script. Backlog read only after the findings were frozen: 14 of 59 at least
partially tracked, 45 novel, clustering in the assurance plane's own executor, per-tick cost,
structure and test-suite economics.

Unlike fixture #1 it landed with its own doc-class corrections in the same PR (its §9 lists them),
so the doc drift it reports (R-46, R-47, R-52, R-53, R-56) was already repaired at the fixture's
own commit. Everything else it reports was still open at that commit.

### Known corrections to this fixture

None yet. Record them here, never in the file.

## W1-T11274 record locator

W1-T11274 has no shard under `plan/tasks.d/` and no entry in `plan/tasks.yaml`, `MASTER-PLAN.md`,
`DECISIONS.md`, or `LEARNINGS.md` in this checkout. Its remaining mentions here are the
[stranding incident](../../plan/feedback/incident-a999062e59cfd18a.yaml) (298.28 minutes,
`toolchain:3`) and a [task-ID reservation test](../../test/plan/a-next-task-id-can-request-a-larger-bounded-range.test.ts)
that uses the ID as a probe. The earlier task brief also cites a next-runnable summary in
`docs/ORIENTATION.md` that listed medium risk and `depends_on: W1-T11129`.

[PR #20823](https://github.com/craigoley/remudero/pull/20823) moved the record to the private ops catalog,
`craigoley/remudero-ops`. The criteria live in the [`acceptance:` block of the W1-T11274 shard](https://github.com/craigoley/remudero-ops/blob/main/plan/tasks.d/W1-T11274-the-review-cpu-band-keeps-the-ruled-recovery-point.yaml#L33).
They stay in the private ops catalog until the operator copies them into a plan shard in this repository.

The 2026-11-03 operator ruling set `cpuPsiLowPct` to 15 in [plan/policy.yaml](../../plan/policy.yaml).
The CPU shed uses that recovery watermark as the calm line above which it can reduce review capacity.
W1-T11129 merged in
[PR #16523](https://github.com/craigoley/remudero/pull/16523), so there is no open `depends_on` edge.

## W1-T16248: five fix-dispatch refusals — evidence unavailable

Assessment attempted on 2026-12-16 against checkout
`0c6054132a0879b6696b38eec78e78da08c49933`. Source references below describe
that checkout revision; the live README comparison is recorded separately below.

### fix-dispatch-refusal-row-5 — inventory blocked

**Finding class:** missing historical-observation evidence. The attempted proof matched
this label, not five refusal records. No test in this read-only documentation task
covers extraction of these records; the relevant class needs a ledger-evidence fixture
with five selected rows and assertions for each row's step, timestamp and verbatim
reason. The task invocation supplied no `ledger_evidence` selector, and the only
available host-ledger path is denied by this session's permission profile.

The five refusal rows from the W1-T13123 fix run are not available in this checkout.
The session's permission profile explicitly denies access to the host ledger under
`/home/node/Remudero/state`. No ledger extraction identifying these five observations
was supplied. Their steps, timestamps and verbatim reasons therefore remain unverified;
this section is an incomplete assessment, not a five-row refusal inventory.

The [existing dispatch-failure investigation](../forensics/sweep-fix-dispatch-failed.md)
describes an extraction of 799 observations across 314 PRs. It does not identify the
five W1-T13123 observations, so its aggregate families cannot substitute for their
individual reasons. A search of `docs/`, `plan/`, `learnings/`, `src/` and `scripts/`
for W1-T13123 found its source comment in `src/lib/fix-round-reapply.ts:16`. That
comment concerns moved-tip merge conflicts and seven refusals on 2026-12-04/05;
it does not supply the five requested dispatch rows.

Current dispatch code also cannot reconstruct historical row values. At this revision,
`runRecheckedFixDispatchChild` in `src/lib/sweep.ts:24916` can refuse a recheck, fleet
hold, admission grant or dependency reconstruction, logging `sweep.fix.child_refused`
with the corresponding reason. Those are possible production paths, not observations
of the W1-T13123 run.

### Evidence availability recheck

The GitHub connector confirms that [PR #21739](https://github.com/craigoley/remudero/pull/21739)
merged on 2026-12-06. Its body mentions five `fix.round_reapply_refused` rows,
but supplies no individual timestamps or reasons. Its discussion records review
outcomes and explicitly says that detailed evidence was retained on the host.
Review comment timestamps are not refusal timestamps. The PR's merged source
comment describes seven refusals on 2026-12-04/05; that is a different stated
population from the five rows requested here. Neither count identifies this
report's five observations. In particular, `fix.round_reapply_refused` and
`sweep.fix.child_refused` must not be treated as interchangeable ledger steps.

The current checkout has no `.rmd-evidence` directory. The installed
[`prepareLedgerEvidenceBlock`](../../src/lib/ledger-evidence.ts) returns without
extracting anything when a task supplies no `ledger_evidence` selector. When
configured, it delegates to `stageLedgerEvidence`, which reads the ledger union
and writes selected rows and a coverage summary into that directory. This is an
existing route for supplying evidence without opening the state directory to a
worker; running it here against the denied host state would still require access
this session does not have. Absence of an extract is not a measurement of zero
refusals.

The live GitHub `main` version of this README was also read through the connector:
it contains no W1-T16248 section or five-row inventory. Thus the three proof labels
in this working copy do not establish that the task was already satisfied on main.

### fix-dispatch-recurring-cause — assessment blocked

**Finding class:** unsupported causal conclusion. The earlier label-only proof did not
establish a cause. **Cause assessment:** undetermined: without the five verbatim
reasons, this report cannot name a recurring production cause or conclude that the
reasons share none. No test was added because the source evidence is unavailable; a
test cannot establish historical causes without the selected ledger rows.

### fix-dispatch-reason-scope — assessment blocked

**Finding class:** per-observation remedy-scope classification missing. The earlier
label-only proof did not mark any reason. **Scope assessment:** undetermined for each
of the five reasons. A refusal step or message family alone does not establish
whether its remedy belongs inside this repo.
Completing this assessment requires a permitted extraction of the five rows with
their run/task/PR identities, step, timestamp and unmodified reason or error fields,
plus a ledger-union coverage receipt. No dispatch behavior or guard is changed here.
No test was added: a scope-classification test also requires those five observations
as input and cannot be meaningfully authored from the absent evidence.

These labels locate the blocked assessments for the acceptance greps; their presence
does not prove that the five rows, their recurring cause or their individual scope
have been established.
