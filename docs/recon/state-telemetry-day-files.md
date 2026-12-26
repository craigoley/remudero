# Who writes and who reads `state/telemetry/` day files (W1-T19123)

Read against `origin/main` at `451bd484c005e63c254f0d79c42b0dc8194836e0` on 2026-12-26.

## Answer

- **Writers of `state/telemetry/`: none exists** on `origin/main`.
- **Readers of those day files: none exists** on `origin/main`.
- **Longest look-back a reader needs: none is established.** With no reader, this tree gives no
  evidence for a `keepDays` value.
- **Future pruner call site:** `src/cli/commands/sweep.ts`, the per-poll pass in `buildSweepHook`.

## What was searched

| Query at the SHA above | Result |
| --- | --- |
| `git grep -c "state/telemetry"` over the whole tree | no match |
| quoted or slash-delimited `telemetry` path segment in `src`, `scripts`, `deploy`, `bin`, `packages`, `hooks`, `settings`, `.github` | only the `/v1/console/telemetry` HTTP route |
| `keepDays` over the whole tree | no match |

Control for the zero: the same `git grep -c` form, searching `state/runs` under `src`, matched in
`src/cli/commands/sweep.ts`, `src/lib/serve.ts` and `src/run-task.ts`.

Limits: this is a text search of one commit. A directory name assembled from fragments would escape
it. Unmerged branches, other repositories and other hosts were not searched. On the host that ran
this recon, `state/telemetry` did not exist under the Remudero root.

## Similar names that are not this directory

| What | Where | Why it is not a writer or reader here |
| --- | --- | --- |
| `POST /v1/console/telemetry` | `src/lib/console-telemetry.ts:127` and `:131` | appends `console.latency` rows to the ledger |
| Read-broker request log, `requests-<day>.ndjson` | writes at `src/lib/gh-read-broker.ts:1046`, prunes at `:1054`, reads at `:1435` | lives in the broker's own `log/` directory |
| Private routing daily review, `<day>.json` | reads at `scripts/private-routing-daily-review.mjs:246`, writes at `:328` | lives in that script's output directory |

## Choosing `keepDays`

The longest look-back has to come from the change that adds the first reader. Until then, any value
is a policy choice rather than a measurement. Two existing 7-day bounds are precedent only, since
neither covers these files: `GH_BROKER_LOG_RETENTION_DAYS` (`src/lib/gh-read-broker.ts:561`) and
`WORKER_TAIL_RETENTION_MS` (`src/run-task.ts:3766`).

## Where a pruner would be called from

The call site is `src/cli/commands/sweep.ts`. Its per-poll pass already runs the worker-tail age-out
at line 1563 (`worker_tail_sweep`), and `src/cli/commands/daemon.ts:3582` builds that hook with
`buildSweepHook`. A telemetry pruner fits beside it as another timed rung. The worker-tail rung it
would copy is `runWorkerTailSweepRung` (`src/run-task.ts:33045`), which calls
`sweepStaleWorkerTails` (`src/run-task.ts:3775`).
