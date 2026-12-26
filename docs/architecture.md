# Architecture

Remudero is a headless fleet of Claude Code and opt-in Codex agents that carries plan items from
`plan/tasks.yaml` through to a merged PR, unattended. This document is the
conceptual map of how the pieces fit together — not a generated API reference
(that is Tier A, §12A of `MASTER-PLAN.md`, not built yet), but the mental model
a reader needs before touching `src/lib/*`.

> **Two hosts.** This document describes the planes, not the deployment. The
> fleet runs on two independent hosts with disjoint state, and that topology —
> along with the daemon loop and the idea→deployed path — is drawn from measured
> symbols in [system-diagrams.md](system-diagrams.md). It is deliberately not
> restated here.

## The three planes

**Plan plane — what to do.** `MASTER-PLAN.md` (narrative intent) and the task
corpus are the source of truth for *what* work exists. That corpus is **not one
file**: since W1-T122 `loadPlan` (`src/lib/plan.ts`) reads `plan/tasks.yaml`
**plus every `plan/tasks.d/*.yaml` shard**, and the shards now hold the large
majority of tasks — a sweep that reads only the monolith sees a small fraction
of the plan. A task carries an `id`, acceptance criteria (`claim`/`proof`
pairs), `depends_on`, `risk`, and provenance (`origin`/`plan_refs`). **Nothing
flips a task's stored `status` on merge** — that field is decorative and real
merge-state is derived from GitHub; see [task-lifecycle.md](task-lifecycle.md).
Humans and the Architect edit the narrative and criteria. Both land through the
**same PR gate as code** — see [plan-sync.md](plan-sync.md) — never scp'd in.

**Control plane — when to run it, and how far.** Three layers, each built on
the one below, never reimplementing it:

- `src/run-task.ts` runs exactly **one** task end to end (see
  [task-lifecycle.md](task-lifecycle.md) for the full walk): pre-flight guards,
  a recon pass, a pre-authored prompt, a worker spawn, a PR, the CI +
  review gate, and a merge.
- `src/lib/drain.ts` (`rmd drain`) is a **thin, bounded** loop over
  `run-task`: pick the next runnable task from the DAG
  (`unmetDependencies` in `plan.ts`), run it, repeat — **stop on any block**.
  It invents no orchestration of its own; dependency logic, status derivation,
  and the merge gate are all reused verbatim.
- `src/lib/daemon.ts` (`rmd daemon`) is the **same** machinery — `nextRunnable`,
  the fleet-control gates, the headroom tracker — reused wholesale but wired
  into a **persistent**, self-pacing loop instead of a one-shot pass: new work
  landing later (a plan PR merges, a dependency lands out of band) is picked up
  without a human re-invoking anything.

**Assurance plane — proving the work is real, not vibed.** Standing rule 2/4/12
(`MASTER-PLAN.md` §12): a merge gate is a **deterministic predicate**, never an
LLM decision. This shows up as three enforcement layers (§5):

1. **Deterministic gates** — CI (typecheck + tests) is the floor; the merge
   gate itself (`src/lib/review.ts`'s `judgeReview`) is a **pure function**
   over the PR diff and the implement REPORT, so its falsifier is a unit
   fixture, not a live call. `remudero-review` posts this verdict; `ci-gate`
   aggregates every check-run so a legitimately skipped sub-job never
   deadlocks a merge (see [review-gate.md](review-gate.md)).
2. **Reviewer rubric** (`review.ts`'s `judgeRubric`) — advisory judgment
   items over the same (diff, report): one concern per PR, all callers
   audited, test theater, refactor-phase honesty, **docs awareness** (this
   document's own reason for existing — see below), and the
   `satisfied_by` guard. Each item is an independently exported, independently
   falsifiable pure predicate.
3. **Prompt layer** — Promptsmith injects the repo's principles profile into
   every worker prompt. Weakest layer; never load-bearing.

Two more structural guarantees worth knowing up front:

- **Containment and isolation are PROVEN by probe — once per boot and again
  on any change of the probe's inputs — never assumed** —
  `src/lib/containment.ts` spawns a worker and confirms the sandbox actually
  denies an out-of-tree write; `src/lib/isolation.ts` confirms the worker
  inherited no operator shell state. A daemon and the builds it starts reuse a passing proof,
  which the daemon keeps in memory and serves to them on a pipe (`src/lib/probe-verdicts.ts`), only
  while every input the probes read — image build sha, harness revision,
  rendered worker settings, hook content, CLI version, provider — is
  unchanged (`probeVerdictKey` in `src/run-task.ts`), and ledgers each reuse
  with the proving run. Both fail closed: a failed probe is never cached and
  holds every later run until a probe passes, and a run whose key cannot be
  read probes rather than reuses (Standing rule 11, W1-T5346).
- **Everything is ledgered** — `src/lib/ledger.ts` appends one NDJSON line per
  step (`{run_id, task_id, step, ...}`), so a run's provenance is inspectable
  after the fact without re-deriving it from logs. `rmd retro`
  (`src/lib/retro.ts`) reduces the ledger + `LEARNINGS.md` into a calibration
  gather that feeds the Architect's own plan-health sweep — the harness syncs
  its own plan, deterministically, before any LLM synthesizes a plan PR.
- **Provider routing is capacity-aware and fail-closed** — `spawnWorker` is the one paid-spawn
  choke point. With no `workerProviders` config it follows the existing Claude path. When Codex is
  enabled, it reads Claude subscription usage plus Codex `account/rateLimits/read` and `model/list`,
  excludes any unreadable or reserve-bound provider, and chooses the provider with the most room in
  its tightest relevant window. Codex first maps the requested Claude mount tier to an account-visible
  economy, balanced, or frontier model, then gates only that model's quota bucket; a full independent
  Spark bucket cannot veto Terra/Sol, or vice versa. The Claude-only daemon gate is not also enforced
  in this mode because it cannot describe Codex capacity; every actual spawn is still gated by the
  provider-local check.
- **The three planes do NOT refresh on the same clock, and the assurance plane
  is the frozen one.** The plan plane is re-read from `origin/main` at every
  dispatch (`syncPlanFromOrigin`); each worker gets a fresh worktree off
  `origin/main` (`worktreeAdd`, `src/lib/worker.ts`). But the control and
  assurance planes are the **running process itself** — `judgeReview` is called
  in-process, so the judge, the linter and the drain loop are whatever was
  loaded at boot. A fix merged mid-drain therefore reaches the plan and the
  workers **immediately** and the judge **not at all** until a restart. This is
  deliberate and scoped: `src/lib/self-sync.ts` covers process **startup** and
  says in its own header that in-process staleness belongs to the WS-2
  self-updater. It is the most common way a correct fix looks broken — see
  [operator-guide.md](operator-guide.md#restarting-the-supervised-daemon) for
  what to expect between merge and restart.

## Why "docs awareness" is architectural, not cosmetic

A diff that changes the CLI surface, config, the gate, or a verdict shape
(`RunResult.verdict`, `TaskStatus`, `RubricKey`, …) silently invalidates this
document and its siblings — a behavior change with no doc update is
indistinguishable, from the outside, from a doc that was simply never written.
The `docs-awareness` rubric item (`checkDocsAwareness` in `review.ts`) is the
mechanism that ties the two together: it flags exactly that class of diff,
described further in [task-lifecycle.md](task-lifecycle.md#the-review-gate)
and `MASTER-PLAN.md` §12A (the fuller Tier A/Tier B split this seeds).

The same principle extends to whatever DEFINES a quality gate's measurement,
not just the gate's own code (W1-T212, recon R-15): a diff editing
`.github/workflows/`, a `scripts/*-ratchet.mjs` script, a ratchet's recorded
`scripts/*-baseline.json` floor, `scripts/mutation-relevant-paths.json`, or
`stryker.conf.json` is exactly as "user-visible" as editing `review.ts`
itself — it can weaken the measurement a gate is trusted to enforce (lower a
coverage floor, drop a required check from `ci-gate.yml`'s REQUIRED list, …)
with no reviewer prompted to notice. `USER_VISIBLE_SURFACE_RE` treats all of
those paths as surface for exactly that reason.

## Fleet control

`src/lib/fleet-control.ts` exposes `rmd stop|pause|resume` as two flag files
under `<root>/state/`, checked at the top of every drain/daemon tick — **stop**
is a one-shot hard kill (auto-clears when the halted run terminates); **pause**
is a persistent drain-and-hold (cleared only by `resume`). See
[control-surface.md](control-surface.md) for the full contract, including why
an unrecognized CLI command must fail loud rather than fall through to a
spawn.

## Module map (non-exhaustive; see each file's own header comment)

| Concern | Module |
|---|---|
| Plan loading/validation | `src/lib/plan.ts` |
| Single-task runner (CLI) | `src/run-task.ts` |
| Bounded drain loop | `src/lib/drain.ts` |
| Persistent daemon loop | `src/lib/daemon.ts` |
| Stop/pause/resume | `src/lib/fleet-control.ts` |
| Merge gate + reviewer rubric | `src/lib/review.ts` |
| Pre-dispatch plan linter | `src/lib/task-linter.ts` |
| Worker spawn and provider routing | `src/lib/worker.ts`, `src/lib/worker-provider.ts` |
| Mount routing (class-based dispatch) | [probe.md](probe.md) |
| Sandbox containment probe | `src/lib/containment.ts` |
| Shell isolation probe | `src/lib/isolation.ts` |
| Append-only ledger | `src/lib/ledger.ts` |
| Usage/headroom tracking | `src/lib/headroom.ts` |
| Subscription tier detection | `src/lib/tier.ts` |
| Deterministic self-retro | `src/lib/retro.ts` |
| Advisory turn-level judge | `src/lib/flight-judge.ts` |

For the operator-facing view of these pieces (commands, escalation paths, day
to day usage) see [operator-guide.md](operator-guide.md); for what happens to
one task from `queued` to `merged`, see [task-lifecycle.md](task-lifecycle.md).
