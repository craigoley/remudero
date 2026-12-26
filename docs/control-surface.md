# Control surface — fleet commands & safe dispatch

The `rmd` CLI is the control surface for an **unattended daemon**, so it must be safe and
unsurprising on bad input. Two rules govern it.

## 1. Bad input never spawns

An **unknown command** prints the command list, and an **unrecognized argument** to a command
prints that command's own usage. Both exit **non-zero, spawning nothing**. The control surface
never falls through to a drain on bad input.

```
$ rmd bogus-cmd                     # exit 2, prints usage
$ rmd daemon install --dry-run      # exit 2: "unexpected argument 'install'" — does NOT drain
$ rmd drain --bogus-flag            # exit 2: "unexpected argument '--bogus-flag'"
```

Spawning commands (`rmd drain`, `rmd daemon`) validate their flags **before** touching
config, locks, or workers — so a malformed control command can never start an unintended run.
(Regression: `rmd daemon install --dry-run` once silently ran the daemon and merged a task
unattended, because the bogus `install` subcommand was ignored.)

## 2. STOP is one-shot; PAUSE is a persistent hold

`STOP` and `PAUSE` are genuinely different in **lifecycle**, not two names for a latch:

| | `rmd stop` | `rmd pause` |
|---|---|---|
| purpose | halt an accidental / runaway run **now** | deliberate maintenance hold |
| scope | the **currently running** drain/daemon | **one instance**, across runs (`--fleet`: every instance) |
| lifecycle | **ONE-SHOT** — auto-consumed when the halted run terminates | **PERSISTENT** — survives across runs |
| cleared by | nothing (auto) — your next drain starts clean | **`rmd resume`** only |
| when idle | **no-op that warns** (writes no latch) | writes the hold (needs `--reason`) |

- **`rmd stop`** halts the running drain within one tick and **auto-clears** as that run
  exits, so a subsequent `rmd drain` starts clean with **no `rmd resume` and no manual
  `rm`**. With nothing running, `rmd stop` is a **no-op that warns** — it never writes a
  persistent latch that would silently block your next drain. (Regression: STOP used to be a
  persistent latch that blocked every future drain until manually cleared.)
- **`rmd pause --reason <text>`** is drain-and-hold: any in-flight task still runs to full
  completion (verdict + merge), no new task spawns, and the hold **survives across runs** until
  you run **`rmd resume`**. This is the deliberate-maintenance case.
- **A bare `rmd pause` only reads** (W1-T12457). It prints the instance's pause state (reason, who
  set it, expiry) and the fleet-wide hold state, changes nothing and exits 0. `rmd pause --status`
  does the same with `--instance` or `--fleet`, also when `--reason` is given. A hold needs a
  non-empty `--reason`: without one, `--instance <name>` or `--fleet` refuses with exit 2 and
  changes nothing. An unknown flag also refuses with exit 2.
- **`rmd resume`** clears the pause (and any stop) — the one command that always means "go".

### Which instance a pause holds (W1-T7727)

Core, site and console run one checkout against one origin, each from its own state root (the
`state_dir` in `.remudero/daemon-instances.yaml`, mounted as the container's `config.root`). A pause
holds exactly **one** of them:

- **`rmd pause [--instance <name>] --reason <text>`** writes `<state_dir>/state/PAUSE` for the
  instance `--instance` names. Without the flag, it writes it for the instance whose registry
  `state_dir` is this process's `config.root`.
  - It is resolved only through the registry and the config, never the cwd, repository, hostname or
    pid.
  - An unreadable registry, an unknown or retired name, a `config.root` that matches no instance or
    several, or an unreachable `state_dir` all **refuse before anything is written**.
  - Inside a daemon container, `config.root` is not the host path the registry records, so run
    `rmd pause --instance <name> --reason <text>` on the host.
  - The flag and the `fleet.pause` row (in that instance's own ledger) carry the instance, reason,
    owner session and expiry.
- **`rmd resume [--instance <name>]`** clears that instance's PAUSE and STOP only. Another
  instance's hold stands.
- **`rmd pause --fleet --reason <text>`** / **`rmd resume --fleet`** are the separate, explicit fleet-wide hold:
  `refs/rmd-pause/hold` on origin, which every daemon on every host sharing that origin honors
  (W1-T1216; an unreachable read still holds). An instance resume never deletes it, and an existing
  fleet-wide hold keeps its meaning.

**What a pause gates, unchanged by scope:**
- that instance's new implement, fix and review spawns (daemon and drain);
- one review-only pass that still runs while a lane is in flight (W1-T5343);
- in-flight work still finishes and merges.
- For the core instance only, deploy-run's automatic serve replace holds while core's PAUSE is set
  (`serve-policy-convergence.ts`).

A recycle's own PAUSE body (`deploy/recycle-container.sh`) is written and removed for the instance
it recycles, as before.

**Auto-consume timing (by design):** STOP is cleared on the halting run's **terminal**
verdict — in the same drain/daemon exit path (and signal handler) that releases the
single-instance lock — so the process STOP was meant to halt consumes it on the way out and
a concurrent/next drain sees a clean slate. (A `SIGKILL` is the one uncatchable exit — the
same limitation the lock itself has; the next drain reclaims a dead-pid lock and `rmd stop`
no-ops when idle.)

See `rmd --help` for the full command list.

## Which repo does the daemon drain? (repo targeting)

The daemon reads the **plan it schedules** and scopes its **status-derivation GitHub gateway**
from an **explicit** repo target — it never silently defaults an unattended run to the repo
that holds its own source.

- **`rmd daemon --repo <name>`** picks the repo to drain: the gateway is scoped to
  `<owner>/<name>` and the plan is read from a synced clone of that repo
  (`<root>/repos/<name>/plan/tasks.yaml`, fetched to the latest `origin/main`).
- **`rmd daemon --plan <path>`** overrides the plan source with an explicit file.
- **`rmd daemon --dry-run`** resolves the target, prints the repo/gateway/plan and the planned
  runnable sequence, logs a `daemon.target` ledger line, and **spawns nothing**.
- **Self-target guard:** a bare `rmd daemon` (which would drain the daemon's own source repo)
  is **refused** unless you pass **`--allow-self-target`** (deliberate self-hosting). This is
  why the launchd unit must bake in a repo — see below.

### Commissioning against remudero-sandbox (W1-T12d)

```
# preview — resolves the sandbox target + planned tasks, spawns nothing:
rmd daemon --repo remudero-sandbox --dry-run

# a bounded live drill (one task through the full gate on the sandbox):
rmd daemon --repo remudero-sandbox --max 1

# generate the launchd unit that drains the sandbox (baked-in --repo), then load it:
rmd daemon-plist --repo remudero-sandbox --write
launchctl load ~/Library/LaunchAgents/com.remudero.daemon.plist
```

`rmd daemon-plist` **bakes `--repo` into the unit's `ProgramArguments`**, so the launchd
daemon drains the intended repo — never an implicit default. A plist generated **without**
`--repo` (or with `--repo` pointed at this checkout's own repo) targets the daemon's OWN
source repo — the same "self" the runtime guard refuses to drain unattended. Generating
that unit now **refuses at generation** (W1-T109) unless you also pass
`--allow-self-target`, which bakes the same consent into the unit so it boots already
acknowledged, rather than silently emitting a unit whose daemon refuses to start and gets
KeepAlive-restarted forever.

## Which surface is `apps/dashboard`? (W1-T2902 ruling, superseded by W1-T4566)

There is one console: app.remudero.com (repo `remudero-console`), which reads this daemon's `/v1`
gateway (`rmd serve`) server-side. W1-T4563 retired the daemon's own inline shell, and W1-T4566
deleted `apps/dashboard`, the portable static page W1-T2902 had ruled "fixed, not deleted". Nothing
served its build once the `/console/*` mount was gone, and its `?daemon=` parameter was the taint
source behind CodeQL alerts #32/#33/#52/#54, so deleting it removes that source outright. The
client-side half of that fix, `packages/api-client`'s pinned origin, stays and is still tested
(`test/api-client-base-url.test.ts`).

## The console is the primary control surface (W1-T2926)

The mission statement's rule is that every human interaction and all operator control goes
through **the console** (`rmd serve`) — the CLI above is the daemon's own operator/dev tool, not
the intended day-to-day surface. That rule had nothing measuring how far the real tree was from
it: audit recon-2026-09-05 §6, move 5 found 48 of the CLI's 65 `COMMANDS` verbs reachable only
from a shell against 49 console routes, including `deploy`, `sync`, `retro`, `triage`, `plan`,
`review`, `fix`, `sweep` and `onboard` — and this doc never mentioned the console at all.

`scripts/console-parity-ratchet.mjs` (wired into CI as the `console-parity` step of the
`comment-load-ratchet` job) closes that measurement gap: every `COMMANDS` verb must map to a
declared console route, or to a stated reason in the script's `CLI_ONLY` table
(`"operator-shell-only: ..."`, or a route it is superseded by) — a verb with neither fails the
build outright. The set of verbs currently cli-only is recorded in
[`scripts/console-parity-baseline.json`](../scripts/console-parity-baseline.json) — a ratchet
that may only **shrink**: a verb added to `CLI_ONLY` without also being recorded there fails the
same build. MEASURED 2026-09-10: 76 `COMMANDS` entries, 50 declared routes, 14 already
console-routed (`status`, `pause`, `resume`, `stop`, `merge-hold`, `feedback`, `trace`, `inbox`,
`approve`, `reframe`, `peek`, `replay`, `skill`, `drain`), 62 recorded cli-only. Routing any of
the remaining verbs — `deploy`, `sync`, `retro`, `triage`, `plan`, `review`, `fix` and `sweep`
among them — is deliberately **not** this ratchet's job; it is what makes each of those
fileable as its own measured shrink, one task, one route, one baseline edit.
