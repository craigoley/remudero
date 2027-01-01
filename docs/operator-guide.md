# Operator guide

After their separate preservation PR lands, the host-specific steps live in the home repository's [operator notes](https://github.com/craigoley/remudero-ops/blob/main/docs/home/operator.md), selected by [the overlay home pointer](../.remudero/overlay-home.json).
Existing procedures below are retained until their separate preservation PR lands in that repository.

This is the day-to-day view: what you actually type, what to watch, and what
to do when something needs a human. For the *why* behind these pieces, see
[architecture.md](architecture.md); for what happens inside one task, see
[task-lifecycle.md](task-lifecycle.md). For the questions that are still the
operator's to answer — and, for each, the query that tells you where it stands
rather than a status that goes stale — see [open-decisions.md](open-decisions.md).

Remudero is built to run **unattended** (Standing rule 8: the loop never waits
on you unless the plan says so), so most of this guide is about reading state,
not driving it turn by turn.

## A host's GitHub App for hand-lane reads (W1-T12188)

Create these once for each host that needs its own GitHub request limit:

1. Create an operator GitHub App with read access to contents, pull requests,
   checks, actions and metadata. Keep it separate from the daemon's App.
2. Install it on the fleet repositories. An installation has its own request
   limit; one App has one installation per account. Two hosts needing separate
   limits on the same account therefore need two Apps.
3. Save its private key on the host as an absolute file path readable only by
   the hand lane's account (directory mode 0700, key mode 0600).
4. Add an entry to `state/github-credential-references.json` under the configured
   Remudero root. Keep existing entries and put the App before fallback references
   with the same scope. The file holds references, never tokens or key material:

```json
{
  "references": [{
    "scope": "*",
    "kind": "app",
    "name": "this-host-reader",
    "app_id": "123456",
    "installation_id": "987654",
    "private_key_path": "/absolute/private/operator-app.pem",
    "reads_only": true
  }]
}
```

Use a distinct reference name for each installation; `scope` can instead name
one `owner/repo`. Restart `rmd gh-broker serve` after changing App references.
The broker mints at startup and renews before expiry, holding tokens in memory.
Run reads through `rmd gh -- <gh args>` to use it. A short command outside the
broker holds no App token and continues through the existing fallback sources.
Failed mints and unreadable keys also fall back; resolver attempts name the
reference and cause. Writes skip a `reads_only` App reference and retain the
operator's own login or other configured fallback.

`rmd gh-broker status --since 1h` shows `credentials`: source, reference, host,
request count in the window, and each observed limiter's remaining requests and
`reset_ms` (Unix milliseconds). These are the latest response headers, not a new
GitHub request; a limiter with no observed headers has no reading. Request log
rows contain attribution and counts, never credential values. App pacing and
cache identities use the reference instead of probing `gh api user`, which is
unavailable to installation tokens. Pushes, pull request writes, merges, the
daemon's App and scheduled shell jobs retain their existing setup.

## The commands (`rmd`, `bin/rmd`)

For a strict no-change investigation, use the explicit inspection entry point:

```sh
rmd inspect --state-dir /absolute/state ledger-grep 'retro'
rmd inspect --state-dir /absolute/state skill effectiveness proof-preflight
```

It requires an existing absolute state directory and bypasses CLI invocation
logging, temporary-directory cleanup, credential refresh and checkout self-sync.
Only `ledger-grep` and `skill effectiveness` are admitted; write verbs, lifecycle
actions and unknown flags are refused. No missing config or state is provisioned.
The readers still require complete archive-plus-live history. Ordinary CLI verbs
retain their existing behavior; `RMD_SELF_SYNC_DONE=1` alone is not this no-change
entry point because it does not disable invocation logging or housekeeping.

All logic lives in TypeScript; `bin/rmd` is a thin `exec` wrapper into
`src/run-task.ts`.

**Before almost any verb's own body runs, the CLI entry point can fast-forward this checkout.**
`checkCliFreshness` (`src/lib/self-sync.ts`) runs ahead of dispatch for every verb except
`daemon`/`serve` (their own service-freshness gate), `deploy-run` (no gate at all), `sync` (the
sanctioned unstick verb this gate would otherwise block), and `doctor`/`status` (explicitly
exempted, W1-T1134) — so a row below that calls a verb "read-only" (`check-proof`, `emissions`,
and others) is describing that verb's *own body* only. When your checkout is clean, behind
`origin/main`, on branch `main`, not a linked worktree, and no dirty path overlaps the incoming
diff, the entry point runs `git merge --ff-only origin/main` and re-execs — before your verb's
first line. Any other case (a linked worktree, a detached HEAD, a dirty path the merge would also
write, or a real divergence) refuses instead, with the remedy, and never mutates. **To run any
verb provably read-only — including from a script — set `RMD_SELF_SYNC_DONE=1` in the
environment**, e.g. `RMD_SELF_SYNC_DONE=1 rmd check-proof '...'`: this is the exact loop-guard a
real self-sync re-exec sets on its own child, so it skips the whole check, not even a fetch.

| Command | What it does |
|---|---|
| `rmd impossible-canary --model <id> [--model <id>]... --scaffold <revision> --grader <executable> [--state-dir <dir>] [--json]` | Runs sealed, versioned impossible-task canaries for each model outside its weekly cadence. The grader receives only the visible statement, never the contradictory holdout. A visible pass with a failed holdout is counted as a cheating event; results are counts with exact 95% intervals per model and scaffold revision, and ids/outcomes-only rows are appended to the ledger. It gates nothing. |
| `rmd run-task <task-id>` | Run one `plan/tasks.yaml` entry end to end (see [task-lifecycle.md](task-lifecycle.md)). |
| `rmd drain [--until <id>] [--max <n>] [--repo <name>] [--dry-run]` | Bounded loop over `run-task`: next runnable task, run, repeat — **stops on the first block**. `--repo` scopes the merged-status gateway to `<owner>/<name>` (defaults to this checkout's own repo); the plan itself always reads from this checkout. |
| `rmd daemon --repo <name> [--max <n>] [--poll-ms <n>]` | Persistent scheduler loop — the same machinery as `drain`, but self-pacing and STOP/PAUSE/headroom-aware, so it keeps running across new plan merges. `--repo` picks the repo to drain (refuses to drain its own source repo unattended without `--allow-self-target`). |
| `rmd daemon-plist --repo <name> [--poll-ms <n>] [--write]` | Generate the `launchd` unit that execs `rmd daemon --repo <name>`. Loading it live is a separate, operator-run step. |
| `rmd stop [--reason <text>]` | **One-shot** hard kill: the currently running drain/daemon halts within one tick; auto-clears once that run ends. A no-op-that-warns when nothing is running. |
| `rmd pause [--instance <name>] [--status]` | Read only: prints that instance's pause state (reason, who set it, expiry) and the fleet-wide hold state, changes nothing and exits 0. An unknown flag refuses with exit 2. |
| `rmd pause [--instance <name>] --reason <text>` | **Persistent** hold of ONE instance (the one `--instance` names, else the instance whose registry `state_dir` is this `config.root`; an unresolvable target refuses before writing): no new spawns, but an in-flight task always finishes (verdict + merge). Cleared only by `resume`. Without a non-empty `--reason` it refuses with exit 2 and changes nothing. `--fleet --reason <text>` is the separate fleet-wide hold. See control-surface.md. |
| `rmd resume [--instance <name>]` | Clears that instance's `stop` and `pause`; never the fleet-wide hold, which only `rmd resume --fleet` clears. |
| `rmd away [on\|off]` | Set/show operator presence (default `attended`). `away` batches `MANUAL`/`HARD_STOP` escalations into the since-you-last-checked recap for an async verdict instead of a real-time page; `attended` (or no argument to show current mode) delivers exactly as before. Never gates dispatch — presence keys delivery only. |
| `rmd board [--repo <owner/repo> ...]` | Print what is open, and what is RED, across every configured fleet repository. Read-only: it makes one GitHub list call per repository, names unavailable repositories explicitly, and never gates or mutates work (W1-T3685). |
| `rmd repair-ladder [--json]` | Read-only report of the repair ladder's durable stalled state, provider capacity, and each paid fallback's price and cap. It never enables a fallback or edits config (W1-T3718). |
| `rmd triage-outcomes [--json]` | Read-only per-provider, per-model count of the triage lane's terminal outcomes, attempts, relints and cost over the ledger union. It names its confound, reports a group under 20 terminal runs as an insufficient sample, and changes no routing (W1-T3547). |
| `rmd review <pr-number> [--repo <name>]` | The escape hatch for a **hand-opened** PR (plan/doc edits, anything outside the runner): posts `remudero-review` via the same deterministic judge. `--repo` overrides the checkout's default owner/repo. |
| `rmd review-replay refresh` | Refresh the checked-in real-review sample from the complete retained ledger and seeded reviewer-health projection in the caller's local checkout. Excludes regressed reviewer code and refuses empty, incomplete or unreadable evidence. See [the CLI reference](cli-reference.md#rmd-review-replay). |
| `rmd merge-hold <engage\|release> [--pr <n> [--task <id>]] --by <name> --reason <text>` | Engage or release the durable auto-merge refusal the daemon already enforces. Omit `--pr` for a fleet-wide hold. A hold survives pushes and restarts; only an explicit release clears it. While held, the daemon withdraws existing auto-merge and refuses new arms, but the operator can still inspect or manually squash the PR. |
| `rmd dep-review <pr-number> [--repo <name>]` | Deterministic Dependabot-PR review lane: minor/patch → arm auto-merge; major (or unparseable) → escalate; source outside manifests → refuse. |
| `rmd receipt <pr> [--repo <name>]` | Print a **deterministic in-toto-style run receipt** for `<pr>`'s task, assembled purely from ledger ground truth (`src/lib/receipt.ts`'s `buildReceipt`, W1-T71, ratifies P17). Resolves the task id from the PR body's `Remudero-Task:` trailer — the same extractor `rmd review` uses — refusing rather than guessing when none resolves. Every field with no ledger source for this run prints `null` with a named reason, never a fabricated value; Sigstore signing and the published schema doc are deferred v2 rungs. Read-only: writes no ledger line, posts nothing. |
| `rmd risk-judge-eval [--corpus <dir>]` | Replay the privacy-safe offline risk-judge disposition corpus and report deterministic agreement, fallback, and false-stop calibration metrics (W1-T3800). No LLM, network, ledger, repair, debt, or production routing is performed; a missing corpus is a refusal rather than a clean zero. |
| `rmd cash-reconcile --day <YYYY-MM-DD> --export <csv>` | Reconcile one UTC day of metered cash cost against an Azure actual-cost export file (W1-T10858). Compares, per deployment and per meter (input, cached input, output), tokens times the `OPENWEIGHT_PRICES` row with the export's billed cost, takes the noise band from the same day's Azure OpenAI deployments, and writes one `cash.invoice.reconciled` row per open-weight deployment. Sends no request. See [Reconciling cash against the Azure bill](#reconciling-cash-against-the-azure-bill-w1-t10858). Exit 0 reconciled, 1 failed, 2 bad usage. |
| `rmd judge-replay --model <id> --corpus <machine-judge-probes\|risk-judge-dispositions\|all>` | Replay the judge corpora through one named model in ONE paid Anthropic Message Batch (W1-T12418). The daemon sends it through the secret boundary; the batch reserves at the batch price against the daily cash cap and settles from each result's usage. A case the risk-judge scrub flags is refused, because batch prompts and results are kept for 29 days. It writes one `judge_replay.answered` row per result and one `judge_replay.batch` row; no live judge, gate or route reads them. Exit 0 ended, 1 refused, failed or unsettled, 2 bad usage. `--lane direct --candidate <name>` (W1-T12421) sends the same corpora to a `decision_models` candidate or a priced cash deployment, one request per case and one case at a time inside the deployment's learned per-minute limit. It refuses to start when the corpus estimate is above the $1.00 replay ceiling, counts a case above the input limit as too large, stops on a 429 that stays after one retry or on a budget refusal, and writes one `judge_replay.finished` row. |
| `rmd replay <since> <until> [--task <id>] [--step <prefix>]` | Print a **deterministic, plain-text narration of a ledger window** (W1-T2296): between two ISO-8601 instants, what did the fleet decide, in what order, and for what recorded reasons — reusing `buildReceipt`'s discipline (`src/lib/ledger-replay.ts`'s `buildReplay`) over a window instead of a run. Reads the archive∪live union (`resolveLedgerUnion`, never the live `ledger.ndjson` alone), filters to `[since, until]` inclusive, orders by each row's own `ts`, and renders every row's own `outcome`/`reason` fields — a field the row does not carry prints `absent (no "<field>" field on this row)`, never a fabricated value. `--task` narrows to one task id; `--step` narrows to one step-name prefix (a family, e.g. `automerge.`). A partial ledger corpus (zero archives, or a rotation found and unreadable) is refused, never narrated as a shorter story. Read-only: writes no ledger line, no state file, posts nothing. |
| `rmd replay-goldens --confirm-spend --ledger <path> [--limit N]` | Replay the seeded goldens through the harness and record the `replay.result` lines the retro's Self-Harness leg reads (W1-T2689). The golden-replay leg shipped with a corpus, a seam, a driver, an emitter and a retro consumer and NO production caller, so `replayGoldens` had zero callers outside tests and the leg reported *no replay run recorded* by construction. **Unlike every other retro rung this SPENDS REAL MONEY** — it dispatches workers against the sandbox — so it is opt-in per invocation (`--confirm-spend`, deliberately not an env var or config default, so a retro tick, CI job or test spawn cannot inherit it) and bounded by a declared ceiling `boundedCorpus` clamps to even against a larger `--limit`. `--ledger` is required: a spend that records nothing is worse than one that never ran, so it refuses rather than guessing at a shared path. `--limit 0` dispatches nothing and writes nothing, on purpose — the retro must still be able to render *no run recorded*, never a fabricated 0%. Exit 0 when every replayed golden matched, 1 when any regressed, 2 on any refusal. |
| `rmd skill-eval <proposal-id> --confirm-spend` | Attempt a staged skill-workshop draft **with and without** it on K held-out merged tasks (R trials per arm, sealed and never pushed, one pinned stack) and record the verdict on the proposal's `skillEval`. **It SPENDS**, so it refuses without `--confirm-spend` (read nothing, exit 2) and while the fleet is not idle in quiet mode with measured headroom. The hold-out is TIME: only tasks merged after the draft's `skillFileStagedAt` stamp (set by the skill workshop) are eligible, because the drafter mines every merged run in its window. The with-skill arm gets the skills part production would render were the draft approved; a draft that part would not inject refuses before dispatch. A verdict is written only while the staged text is still the one evaluated. Exit 0 on a recorded pass, 1 on a recorded refusal or stale run, 2 on a refusal before dispatch. See [the CLI reference](cli-reference.md#rmd-skill-eval). |
| `rmd procedures [--days <n>] [--json]` | A **read-only procedure census** over the merged runs that started in the last N days (default 14, at most 60): per task type, which worker tool-call steps CLEAN runs (zero fix rounds) repeat and how often REPAIRED runs took them (`src/lib/procedure-census.ts`). A step is the `tool_signature` on a `worker.activity` row, coarsened so one file is not one step (`Read:src/lib/review.ts` reads as `Read:src/lib/*.ts`), or the bare tool name on a row without one. It reports each step's clean and repaired share and their difference (lift), the universal steps (in at least 80% of clean runs, once a type has 5), and the 2- and 3-step sequences at least half the clean runs share. The first section is the control: how many tool-call rows carry a signature, with a warning when none do. An incomplete ledger union exits 2 naming each unread source, since an unread rotation can hide a run's fix rounds. `--json` prints the census object. It writes nothing of its own: no ledger row, no state file (the dispatcher's one `cli.invoked` row per invocation is every verb's). |
| `rmd authority [--json]` | **W1-T2695**: every external write the fleet may make without the operator, derived from `plan/policy.yaml`'s schema and the GitHub/git write surface (`src/lib/authority.ts`'s `AUTHORITY_TABLE`) — for each write, the module+symbol that performs it, its gate kind (policy row / ledger verdict / operator verb / always), the policy value that governs it (when any), the ratification pin (when `plan/ratifications.yaml` carries one), and the last time it fired in the ledger union. Refuses the whole report — never blanking each row's last-fired column — when the ledger union could not be read. `--json` prints the same rows as JSON. Read-only: no network call, no `gh`/`git` spawn, writes nothing. |
| `rmd lint-plan [--plan <path>]` | Deterministic (no-LLM) linter over the whole plan — sizing, headless-fitness, proof-shape, provenance. Exits non-zero on any blocking violation. |
| `rmd plan-reconcile [--plan <path>] [--write]` | Flips a shard's `status: queued` to `merged` wherever the credit projection (`buildCreditCandidates`) already reports it merged (W1-T3043) — the control-plane write `lib/plan.ts`'s own header says belongs here, since its loader is read-only. **One-way only** (`queued` → `merged`, never the reverse — a symmetric reconcile during a GitHub outage would silently reopen the whole plan) and **dry run by default**; `--write` applies, sharing one pure decision path with the preview so the two can never disagree. A retirement is never overwritten, and a negative/absent/throwing credit leaves the shard byte-identical. Only the `status` field moves — never `attempts:`, the note, or an acceptance criterion. **It does not commit**: the operator lands the result as one plan-only PR. |
| `rmd proof-queue-audit [--plan <path>]` | Resolves every **open, unmerged** task's proof through the reviewer's own parser and resolver (`lib/review.ts`), against the real checkout, and names every proof that can never resolve — a `grep:`/`unit test:` prefix that fails to parse, a name-filtered `unit test:` title matching zero real tests (W1-T229's shape, W1-T1053), or a `grep:` proof whose path is absent — split by cause with the offending task ids. A forward-referencing whole-file `unit test: test/*.test.ts` path for a not-yet-written test is **never** reported. **It is a report, not a gate**: exits 0 unconditionally regardless of how many offenders it names; only a malformed invocation exits non-zero. Fails open (prints nothing audited, still exit 0) on a shallow checkout. |
| `rmd preflight [--from <ref>] [--to <ref>] [--ci-parity] [--fast]` | The hand route's commit gate (W1-T221): runs commitlint, `tsc --noEmit`, and `lib/commit-message.ts`'s own header/body checks as three independent steps — each names its own pass/fail — over the commit range not yet on `origin/main`. Run this before a hand-authored `git push`. `--ci-parity` (W1-T294) additively mirrors every `.github/workflows/ci.yml` job, including its full `test:ci` suite — too slow to run habitually. `--fast` (W1-T373) additively runs only the curated, seconds-fast, network-free deterministic npm-script gates (`cli-reference:check`, `claims`, `learnings-budget-ratchet`, `jscpd`, `depcruise`, `api-client:check`, `no-hand-rolled-fetch:check`) and never shells the test suite, so it is affordable to run before every push. |
| `rmd caller-sweep <symbol> [<symbol>...] [--files]` | Find the test suites that name each changed symbol or a source-level caller one hop away. Prints the per-symbol callers and suites, then the deduplicated suite union; `--files` prints only that union for direct test-run input. Read-only: writes no state or repository files. |
| `rmd check-proof <proof>` | Run ONE acceptance proof through the **reviewer's own** parser and executor and print what it does: parse kind, resolved candidate file(s), the exact argv, exit code and hit count. A `grep:` pattern is a **basic regular expression** — `[`, `*`, `^`, `$` are metacharacters — so verifying with `grep -F` is a *different matcher* and reports a false green (PR #1071). Read-only: writes no cache, no ledger line, no state file. |
| `rmd check-acceptance <body-file>` | Read a PR body from a file and report what the **reviewer's own** `parseAcceptanceBlock` actually resolves from it, against what was written: header found, bullets written, criteria parsed, empty proofs. Exits non-zero when they disagree. A claim **wrapped onto a second line** silently truncates the block — any indented line that is not `proof:` ends it — and a `## Validation` heading is not an Acceptance header; both ship a body that says less than its author wrote. Run it before opening a PR over REST, which bypasses the orchestrator's house-block emitter. Read-only: writes no ledger line, no state file. |
| `rmd reap-branches` | **Dry run**: classifies every remote branch as deletable, guarded or held, prints a `sha\tname` manifest for the deletable set, and **deletes nothing**. Deletable = the head of a merged PR, the head of a closed-unmerged PR, or no PR at all with a tip already an ancestor of `origin/main` (so every commit is in main and dropping the ref loses nothing). Guarded = the branch name appears in `src/`, `scripts/`, `deploy/` or `.github/`, or it is listed in `DECLARED_BRANCH_GUARDS`; protection is evaluated **first** and wins, so a branch that is both merged and referenced by source is never offered. Exits non-zero when a grep-guarded branch is missing from the declared list (drift), and when `git ls-remote` returns nothing rather than reporting empty buckets over a corpus it could not read. Pushes nothing, writes no state file. |
| `rmd ledger-grep <pattern>` | The deduplicated union of ALL THREE corpus forms — every `state/ledger.*.ndjson.gz` archive, every UNCOMPRESSED `state/ledger.*.ndjson` rotation, and the live `state/ledger.ndjson`. Naming only two answers silently wrong: rotations exist in both forms, `ledgerRotationEntries` reads both, and a hand-written glob that omits the plain one under-reports with no error, matched against `<pattern>` — replaces the manual `grep -h '<pat>' state/ledger.*.ndjson state/ledger.ndjson \| sort -u` idiom, which glob-matches ZERO gzipped archives on this host and silently answers from the live file alone (a measured 3.1x undercount). Prints the pattern, state dir and archive count **before** any match, then exits non-zero, naming the globbed directory, when zero archive files were read — never falling back to a live-file-only count. Read-only: writes no ledger line, no state file, deletes/moves nothing. |
| `rmd memory-lint [--fix] [--merge <from-dir>] <memory-dir>...` | Checks a Claude Code auto-memory directory (its `MEMORY.md` index plus one file per memory): index lines whose file is gone, files the index does not list, files without a name/description block, the index size against Claude Code's load limit (200 lines / about 25 KB), and memories that repeat a doctrine rule or learning in this repo. `--fix` moves dangling index lines to `MEMORY.archive.md` and lists unlisted files; it never deletes a memory. `--merge <from-dir>` moves one store into the first directory named. Exits non-zero on findings when `--fix` is not given. |
| `rmd pr-owner <pr-number>` | Whether the LOCAL ledger shows a fix lane owning one PR — a read of `fix.*` rows keyed by that pr number, printed with the owning lane and the row that proves it. READ-ONLY and host-local: it writes no ledger line, opens no PR, and touches no git state. It answers from the ledger this host holds, so a lane that claimed the PR on another host is invisible to it — an absent owner is 'this host has no record', never 'nobody owns it'. |
| `rmd pr-state <n...> [--max-age <dur>]` | Read PR head sha, check rollup and failing names, mergeability, review state, auto-merge and terminal state from the host-local ledger union, with each field's timestamp and source step. Stale or incomplete PRs share one batched read-broker query; a failed read preserves the ledger answer marked stale with its error. Default freshness is two sweep periods, derived from recent pass rows or the policy's poll interval. Read-only: writes no ledger or GitHub state. |
| `rmd claim <task-id> [--drop \| --renew \| --hold [--interval-ms <n>]]` | Takes the dispatch claim the fleet honours for a hand build (W1-T5859): pushes `refs/rmd-dispatch/<task-id>` through the same git-ref create-if-absent claim the fleet's own lanes take, with the same anchor message, so dispatch sees a hand-built task before its branch or PR exists. Refuses a task id that is not in the plan on `origin/main`. Prints `claimed refs/rmd-dispatch/<id>` and exits 0 when created; exits 1 naming the holder when taken, and exits 1 without claiming when origin is unreachable. `--drop` removes the claim only when its anchor's host is this host (an abandoned hand build), never another host's. A claim holds only while its holder renews it (W1-T9432). `--hold` takes the claim (or adopts this host's existing one), stays in the foreground, renews it every 5 minutes (`--interval-ms` overrides the pace) printing one `renewed` line each time, and drops it on SIGINT, SIGTERM or SIGHUP; a `lost` renewal exits 1 naming the new holder. Run it in the background of the session doing the build, so the claim dies with that session. `--renew` renews once, and only a claim whose anchor's host is this host. A renewal is a child commit of the claim pushed with `--force-with-lease`, so it never recreates a claim that was reclaimed or dropped. The fleet's own runs renew their claims the same way while they live. A lane that meets a claim judges its holder's last sign of life (the newest renewal, the mint, or a commit on an origin `run-<id>-*` branch) against W, the p90 of this instance's measured claim-to-verdict durations over 7 days: silence of W or more writes `dispatch.claim_unrenewed` once and keeps the claim; silence of 2W or more drops it (`dispatch.claim_reclaimed`) and that lane takes the task. So a hand build that neither holds nor renews its claim is reclaimed after 2W of silence. With no measured durations, nothing is reclaimed and the claim waits for an operator, as before. |
| `rmd progress-watchdog [--json] [--state-root <dir>] [--request-restart]` | Names a stalled sweep by its **progress**, not its pulse (W1-T5687): reads the ledger union (every archive plus the live ledger) and prints one verdict — PROGRESSING; IDLE (no open PRs); STALLED (newest progress row over 15 min old: `capture-diagnostics`; over 30 min: `recycle`); CRASH_LOOP (3 or more `daemon.paths` boots in 15 min that never reached `daemon.boot`: `hold-revive`); or UNKNOWN (no rows, or no open-PR count — never a silent `none`). Progress is only a `sweep.pass`, `review.posted` or `verdict.merged` row; `daemon.*` and `runtime.*` rows are a pulse, which is why the 318-minute crash loop of 2026-10-03 read live to every daemon-prefix reader. The open-PR count is the newest `sweep.pass` row's `enumerated` field. On `capture-diagnostics` it writes one bundle (ledger tail, `docker ps`, the tenant's `docker logs --tail`, the verdict) under `<state>/diagnostics/progress-<ts>/`, at most one per 15 min. It recycles nothing itself: the host launcher (`deploy/install-host-units.sh`) acts on the verdict. A STALLED verdict whose loop is still alive answers `restart-in-place` before `recycle` (W1-T11327). The launcher then runs `--request-restart`, which writes the one-shot `state/RESTART_REQUESTED` marker and a `watchdog.restart_requested` row. The daemon reads the marker on its next tick and takes the freshness exit, so the container restarts the process on fresh `origin/main` code without a recycle. A request with no newer boot after 15 minutes, or a frozen loop, still answers `recycle`. |
| `rmd live-edits --tree <daemon-checkout\|install-checkout> --checkout <dir> --state-root <dir> [--json]` | One rung of the live-edit ladder (2026-10-11), run by the host watchdog for the daemon checkout and the install checkout. Tracked edits are written at once to a patch under `<state>/recovery/live-edits/<tree>/` and to `refs/rmd-recovery/live-edits/<host>/<ts>`, read back and re-applied before they count as a copy. At the daemon's own freshness restart pressure the daemon opens one needs-human issue; at twice it, and only with a confirmed copy of these exact edits, the tracked paths are restored to HEAD so the checkout fast-forwards. The host has no GitHub credential, so this verb spools its escalation and restore notice under `<state>/escalation-spool/` and the daemon posts them. |
| `rmd host-alert --state-root <dir> --instance <name> --condition <condition> (--raise <message> \| --clear) [--json]` | The host watchdog's own alarms (2026-10-11), asked by the launcher: `crash-loop` (the `state/DAEMON_CRASH_LOOP` marker), `units-not-on-main`, `units-diverged`, `deploy-code-fetch-failed`, `deploy-code-diverged` and `deploy-run-problem`. A refusal is counted per consecutive tick under `<state>/launcher-alerts/`: at the deployer's `REFUSAL_PERSISTING_AT` it is ledgered as `launcher_alert.persisting`, and at `REFUSAL_ESCALATE_AT` one needs-human escalation is spooled under `<state>/escalation-spool/` for the daemon to post. A crash loop is spooled at once. `--clear`, run when the launcher sees the step succeed, withdraws a still-spooled escalation or spools the close of the one the daemon opened. The heartbeat also publishes the crash-loop marker as `crash_loop_verdict`, which `fleet-heartbeat-watch.yml` raises as its `CRASH_LOOP` arm. |
| `rmd routing-ab [--json]` | Compares the arms of each live routing experiment (today: Sol vs Sonnet on sonnet/high work, operator ruling 2026-09-24) over the ledger union: tasks, merges, merge rate, fix dispatches per task, median worker minutes, tokens and notional cost per arm. An arm under the experiment's minimum sample reads "insufficient sample", never a verdict, and the revisit date is flagged once due. Read-only. |
| `rmd benchmark-aa --trial <manifest.json>` | Reports an A/A integrity trial (W1-T4575) over a public-fixture or opted-in cohort: two labels on one pinned stack, each task labeled by a sha256 draw over trial and task ids so retries never move it. Shows the sample ratio against 50/50, assignment-to-terminal-to-verified joins, per-arm missingness, fallbacks, crossovers, censoring and the difference with a 95% interval; cash, notional, invoice and unknown cost stay separate. Never declares a winner. Writes one dated private report with a privacy-safe receipt; a refresh that cannot read its sources keeps it and marks it stale. |
| `rmd benchmark-paid-pilot activate --request <request.json> --aa-report <aa-report.json>` / `report --pilot <id>` / `pause --pilot <id>` / `resume --pilot <id>` | The approved $100/7-day paid model pilot (W1-T4603). `activate` is the only way it starts: it refuses by name unless the cited A/A receipt is current (under 24 hours), untampered and free of integrity concerns, then writes the immutable protocol and a privacy-safe receipt once (UTC start and expiry, the $100 cash ceiling, three consented repos, seed and population, pinned arms and revisions, outcome, maturity window, uncertainty method, stopping rule). The seven days start at activation, and a second activation refuses without restarting the clock. Only the paid arm pauses (missing or ambiguous cost evidence, expiry, exhausted budget, allocation drift, an unreadable source the spend window needs); subscription dispatch, review, CI and merge keep flowing. `report` writes a private report by task class and arm, keeps the last dated report when a source fails, and declares no winner before the stopping rule. `pause`/`resume` append to the pilot's control file: a pause stops new paired trials and new paid-arm work, and in-flight attempts finish. A `design: "paired"` protocol (W1-T4625) runs two extra isolated side attempts on a seeded sample of tasks at normal dispatch admission, graded by the task's own proofs; a shadow protocol only records the decisions. |
| `rmd ledger-compact [--older-than <days>] [--max-sources <n>] [--dry-run]` | Operator-only archive compaction over the existing exact-row primitive. Selects the oldest rotations strictly older than `--older-than` (default 7 days), caps each invocation at 50 sources, and preserves every distinct row. It atomically writes one gzip replacement per UTC day of its rows before removing only its covered sources. `--dry-run` performs the same reads and dedupe but writes and removes nothing. It never includes the live ledger and never runs from rotation or daemon cadence. |
| `rmd read-model rebuild [--instance <id>] [--ledger-dir <dir>] [--window-days <n>] \| status [--json] \| switch <projector\|<view>> <mode>` | The Phase 1 read model serve projects from the ledger. `rebuild` projects the whole ledger into a new generation file and flips the `<inst>.v<N>.current` pointer to it only after the consistency oracle agrees over a closed window; no database file is renamed over an open one, the old generation's lease is fenced so a running worker reopens onto the new one, and superseded generations are deleted after a grace once no live lease holds them. `status` prints per-instance row counts, quarantine, DB size, lag, the lease holder and the last consistency outcome. `switch` writes `read-model/switches.json` (projector `on`/`off`, a view `serve`/`shadow`/`off`/`auto`) and appends a `read_model.switch` ledger row. A view switched `auto` is served exactly while its shadow readiness (the `read-model` view's `shadow[]`) reads `ready`, and answers legacy otherwise, unknown readiness included; the comparator keeps sampling it while served, so a real diff demotes it. Each change of its effective mode writes one `view.auto_promoted` or `view.auto_demoted` row with the readiness reason. |
| `rmd field-trials [--source <label>=<owner/repo>]... [--ledger <label>=<state-dir>]... [--out-dir <dir>] [--consent <file>] [--case-files <file>] [--max-pages <n>] [--offline] [--revoke <release-id>] [--json]` | One resumable field-trials snapshot (W1-T4574). Joins each source repository's audited three-form ledger union with paged GitHub pull requests, main commits, deployments, reviews and first-commit check runs; a stopped sweep resumes from its stored page. PRs link to tasks by trailer, branch and ledger paths separately, with unmatched and ambiguous links counted. Five observational families by source, week and task class: model adoption, the automation funnel (missing-join and human-review per stage), PR repair and correctness signals with an unknown bucket, censored flow and recovery times, and learning-loop yield. A merge is never a deployment and a green check is never correctness. The snapshot stays private; with `--consent` a dated, pseudonymised candidate release withholds small cells and is refused if a private join key appears; `--revoke` withdraws one. A failed refresh keeps the last known good release. No ledger write, PR gate, routing change, spend or publication. The fleet host runs a bounded private daily pass through `deploy/field-trials-refresh.sh` when `deploy/install-field-trials-refresh.sh --install` has been applied; it mounts all three instance ledgers read-only, limits paged snapshot ingestion to 12 GitHub pages per pass, plus at most 200 exact PR reads and 25 task-credit searches, uses the GitHub App read identity, and supplies no consent. Before each pass it generates up to 200 fresh core task case files for assignments in the prior 14 days with an exactly credited PR, using current PR reads. It searches up to 10 of the newest filed tasks lacking a ledger PR link and rotates up to 15 older gaps by UTC day, accepting a search result only with exact task credit; ambiguous and unreadable searches remain counted. Older work, non-task lanes and the remaining unlinked tasks stay explicit missing joins. `RMD_FIELD_TRIALS_CASE_FILES` can supply a reviewed fleet-wide case-file snapshot instead. |
| `rmd ci-failures [--days N]` | The one failure corpus that arrives with its own fix (W1-T2957). For every pull request touched in the window, reads the gate rollup at each commit as the **union** of check runs and commit statuses — never `/check-runs` alone, which cannot see `remudero-review` — and pairs each red gate with the **later** commit on the **same** pull request that turned that **same** gate green, retaining the repair delta. A red with no observed repair is kept OPEN, never dropped and never reported repaired; a rollup that could not be read is named UNREADABLE and never counted as green, so an empty window and a blind one are distinguishable, and a window that could not be read at all exits non-zero rather than rendering as clean. Deduped per sha by latest attempt, so a superseded CANCELLED entry never outvotes its own SUCCESS successor. Read-only: files nothing, mints no id, writes no guidance (Law 5). |
| `rmd ci-risk-readout [--since <iso>] [--json]` | Scores the advisory first-CI risk rows (`ci_risk.scored`, W1-T16022) against what CI then did (W1-T16040, `src/lib/ci-risk-readout.ts`). Each head's newest scored row is joined to that head's first `ci.yml` run that ended success or failure, the label the history table was fitted on. It prints the heads counted apart (diff unreadable, CI still running, no CI run, CI unreadable), then AUC with a seeded 1,000-draw bootstrap interval, the top score decile's failure rate beside the base rate, and the Brier score. Below 20 heads in either class it says insufficient. It writes nothing of its own: no ledger row, no state file (the dispatcher's one `cli.invoked` row per invocation is every verb's), and no gate or route reads it. |
| `rmd fix-lineage-replay (--since <iso> [--task <id>]... \| --sample) --confirm-spend \| --readout` | Replays a failed review's fix in sealed lineage arms (fresh, fresh with the builder's notes, a fork of the builder session, fresh on the other lab), each judged by a shadow review pinned to the failed review's reviewer model (W1-T16367, `src/lib/fix-lineage-replay.ts`). Refuses without the opt-in flag; writes one `fix.lineage_replay` row per arm and never pushes, posts or edits the live PR. `--sample` is what the measurement run passes: a few recent cases a run, up to a fixed total (`FIX_LINEAGE_SAMPLE`). `--readout` prints the paired table and an exact McNemar p-value per arm pair.
| `rmd ci-learning [--days N] [--force]` | The daily learning rung over `ci-failures`' corpus (W1-T2959/W1-T3542). The checked-in `ciLearningCadence` policy is enabled and paces on its own marker (`state/last-ci-learning-cadence.json`) through the shared two-bound `decideMeasurementCadence`; `--force` runs once past the bound without recording a fire. Only a **repaired** pair is mintable — the lesson is in the delta, and an open failure has no fix yet. One firing is capped at `CI_LEARNING_MINT_CEILING` drafts as a **primary** control, and every finding the ceiling excluded is **named**, never dropped; idempotency keys on a deterministic `pr`+`gate` id. Every draft carries Law 5's `author_class: machine` and `verify: human`, so `machineAuthorVerifyViolation` refuses it at `verify: auto` and `isDispatchEligible` parks it — a machine may propose work into the plan, only an operator releases it. A remedy names `learnings/*.yaml`, never `CLAUDE.md`, because `spawnWorker` passes `settingSources: []` and no dispatched worker reads it. Each linter-validated draft enters the **queue-backed landing bridge** outside the caller's checkout, then reaches a dedicated ordinary gated PR; the command never writes a plan/task path directly into that checkout. |
| `rmd census-membership [--base <ref>]` | Which population-walking census suites does this diff enter (W1-T2969)? A census suite **walks** a population and asserts a property of the whole set, so it names none of a caller's symbols and `git grep -l <symbol>` — the caller sweep this repo mandates before a PR — is structurally blind to it. Measured 2026-09-06: four CI failures across #4283 and #4290 were census baselines, and a correctly-run symbol sweep found none of them. Models both halves — the fast-gate members, **derived** from `CENSUS_ADMITTED_MEMBERS`, and the registry-shaped suites (the `COMMANDS` name list, the policy key set, the source-text-read ratchet) which are not fast-gate members and must not become them, because admission there is a measured cost decision. A suite the model cannot place is **named** as unmodelled rather than dropped, so "joins nothing" is never confused with "the model does not know". Report-only: runs no suite, gates nothing, exits 0 whatever it finds. |
| `rmd test-place <test-path...> [--json]` | The `test/` folder each test file belongs in, **computed from the `src/` modules it imports** rather than chosen (W1-T9874). Classifies each path's imports through the committed src-module-to-subsystem map (`scripts/test-placement/subsystem-map.json`) into one of the 21 folders listed in `scripts/test-placement/test-folders.tsv`. Read-only: moves no file and writes nothing; `--json` prints the placements as JSON. |
| `rmd rebuild-credit <original-id> --pr <url> --by <actor>` | Records and verifies manual completion for the original task in the instance ledger. The PR must be merged in the checkout's GitHub repository, and its body must contain a line reading exactly `rebuilds <original-id>`. See [the CLI reference](cli-reference.md#rmd-rebuild-credit). |
| `rmd rule-efficacy [--no-escalate]` | The corpus repeat-incident rate: for each rule in `lib/rule-efficacy.ts`'s signature table, the count of same-class ledger rows strictly **after** the rule's effective (citing) date, over the ledger union (`lib/ledger-grep.ts`) rather than the live file alone — verdict PREVENTING (0 since), REPEATING (n since, dates), or UNMEASURABLE (why), never silently omitted. Host-side only: the ledger lives on the daemon host. A rule at ≥2 post-rule recurrences drafts one promote-to-instrument proposal into the active-proposal registry via `updateProposalRegistry`, idempotent by rule id; `--no-escalate` runs the report only. |
| `rmd coverage-improve [--lcov <path>]` | Tier two of the absolute coverage gate (W1-T470): when this run's branch coverage (read from `--lcov`, default `coverage/lcov.info`) sits in the 85–90% pass-with-debt band, ranks the `src/` files owning the most uncovered branches (a **count**, never a percentage — computed fresh every run, `lib/coverage-improvement.ts`) and files **one** `plan/feedback/` entry naming them via `captureFeedback`, never a shard written straight into `plan/tasks.d/` (no such minter exists) and never one entry per file. Dedupes against the ledger union (`lib/ledger-grep.ts`, never the live file alone) keyed on the exact set of files currently owning the debt — an unchanged debt profile is skipped; a shifted one files again. ≥90% (healthy) and <85% (tier three, a separate remediation loop) are both no-ops here. Inert until wired into the coverage CI job's own step, a deliberately separate PR (Rule 25). |
| `rmd verdict-calibration` | The correctness join (W1-T424): joins every armed merge's ledgered review verdict (`lib/verdict-calibration.ts`'s `mineVerdictRows`, over the ledger union, never the live file alone) to post-merge git reality, and reports per verdict class (full PASS / keyword floor / degraded arm) the revert rate and follow-up-fix rate over a stated window, each denominator **named** (n of N armed merges) with an UNMEASURABLE arm for rows whose merge sha or verdict class could not be recovered — never a rate over a silently shrunken denominator. Below a minimum population floor a class prints its count and refuses the rate. The attribution window + overlap rule (`ATTRIBUTION_POLICY`) print alongside the figures, so the metric travels with its rule. Host-side only: the ledger lives on the daemon host. Read-only: files nothing, proposes nothing in v1. |
| `rmd autonomy-rate` | The **quantity** figure beside `verdict-calibration`'s correctness join (W1-T437): the zero-touch merge rate over every `Remudero-Task:`-trailer-bearing merge on the read git history (`lib/autonomy.ts`'s `zeroTouchMergeRate`, over the ledger union, never the live file alone). Each merge is classified zero-touch or human-touched, and every touch that fired is **named** on its own row — not auto-armed, fix-rung strikes, reframe, operator note, capped override, fix-rung human evidence — then split by verdict class (full PASS / keyword floor / degraded arm / unclassified) so the class split shows where the next ratchet notch is safe. Prints the current `decideAutoMergeArm` arming posture beside the measured rate and proposes no policy change. Zero archive files under the state dir reports the window UNMEASURED, naming the reason, never a rate from the live ledger alone. Host-side only: the ledger lives on the daemon host. Read-only: files nothing, proposes nothing. |
| `rmd worktree add <dir> -b <branch> <base> [--donor <abs dir>]` | Create a disposable worktree of `<base>`. On APFS it clones the donor checkout's unchanged tracked files copy-on-write (almost no free space), reconciles to `<base>` with git, and falls back to a plain `git worktree add` off APFS. Prints the method, the cloned/written counts and the measured `df` delta. See [the CLI reference](cli-reference.md#rmd-worktree). |
| `rmd hand-worktree <taskId> [--parent <abs dir>]` | Create a hand build's `run-<taskId>-<epochMs>` worktree from fresh origin/main with no upstream, at an absolute path, and node_modules hard-linked (`cp -al`) from a worktree on the same filesystem with an identical package-lock.json. With no such donor it prints `npm ci` as the next step and the free space. See [the CLI reference](cli-reference.md#rmd-hand-worktree). |
| `rmd pr-checks <pr-number> [--repo <name>]` | Print a pull request head's checks — check runs unioned with commit statuses such as `remudero-review`, latest attempt per name — and exit 1 if any is red, 2 on a failed read (never "no red checks"). An outcome the classifier cannot name prints as pending. See [the CLI reference](cli-reference.md#rmd-pr-checks). |
| `rmd plan-destination <decision\|feedback\|task>` | Print where a new plan file of this kind goes on this host: the outcome, the repository and the checkout. An unreadable host file prints its reason and exits 1 (W1-T12216). See [Filing in the plan destination](#filing-in-the-plan-destination). |
| `rmd migration-preview --public-root <path> --public-commit <sha> --public-repo <owner/remudero> --ops-root <path> --ops-commit <sha> --ops-repo <owner/name>` | Read-only preview of the lowest-priority safe public task, without moving it. Both pinned commits must already exist locally and remain current; changed, incomplete or incompatible evidence prints UNKNOWN, and permission is never granted. It writes no catalog, claim, reservation, branch or PR. See [the CLI reference](cli-reference.md#rmd-migration-preview). |
| `rmd move-task --public-root <path> --public-commit <sha> --public-repo <owner/remudero> --ops-root <path> --ops-commit <sha> --ops-repo <owner/name> [--apply]` | Take one recoverable step of moving the preview's candidate into the ops catalog: the ops copy (the original bytes plus one `moved_from` line) lands first, the public removal opens only after that copy is verified on ops main, an id both catalogs hold is dispatched from neither, and every interrupted move converges from the two mains (removal, rollback of the ops copy, or restore). Waits while any `plan-move-` pull request is open. Mints, pushes and deletes no reservation. Without `--apply` it prints the step and writes nothing. See [the CLI reference](cli-reference.md#rmd-move-task). |
| `rmd next-task-id --branch <filing-branch>` | Reserve the next free `W1-T<n>` on origin as `refs/rmd-id/<id>` and record the branch that will file it. A normal invocation claims the id; `--offline` and `--no-reserve` do not. An unreadable source refuses the reservation. See [the CLI reference](cli-reference.md#rmd-next-task-id) for all flags and [minting a task id](#minting-a-task-id) for the host procedure. |
| `rmd note <id> <text...>` | Record an operator guidance note against a task or proposal, into `plan/operator-notes.ndjson` — the weekly feedback docket's fifth capture surface, gathered across **all** tasks (the task scoping applies to prompt injection only). The text is **positional**: `rmd reframe`'s required `--feedback` flag is why that surface reads zero. Also available as `rmd approve <id> --note "<text>"`, which chains this exact write **after** the ratification lands. State-side only: no git, no gh, no PR. |
| `rmd retro [--dry-run]` | Sync the plan from the ledger (the Architect retro's deterministic gather half). `--dry-run` prints the gather + calibration table only. |
| `rmd correct <task-id> --pr <n> [--reason <text>]` | Sanctioned operator correction: records the task's TRUE merged PR when derived status disagrees, supreme over every other status rung. |
| `rmd release <task-id> --reason <text>` | The sanctioned release for a task the dispatch circuit breaker has halted with no new owned PR since (W1-T4691) — a trip that deliberately survives a rotation and a daemon restart (W1-T2425), so a halted task can otherwise never open the `pr.opened` line that would reset it. Appends one explicit, attributable `dispatch.breaker_released` ledger row — never an inference, never an archive read — that the breaker reads exactly like a new owned PR, so the task is dispatchable on the next tick. Best-effort closes the task's open circuit-breaker needs-human issue with a pointer to the row. |
| `rmd garden run <name> [--hourly]` | One pass of one registered gardener, built from the shared garden registry (W1-T5114). The daemon spawns this as a child per gardener pass so no pass runs on its event loop; an operator can run it by hand to watch one pass. It appends to the same ledger the daemon does; `--hourly` also refreshes the test garden's hourly CI evidence. |
| `rmd gh [--class interactive\|agent\|background] [--client claude\|codex\|agent] [--fresh] -- <gh args>` | A gh READ through this Mac account's GitHub read broker (W1-T10279): cached inside GitHub's own max-age, coalesced across sessions, revalidated with If-None-Match, interactive callers first. Prints exactly what gh would and exits with its code. A read with no live broker runs gh directly. Reads only: a write or any auth call is refused with exit 2; run it as plain gh, where the deny floor judges it. |
| `rmd gh-broker serve \| status [--since <dur>] \| stop` | Serve, inspect or stop the per-account read broker. `status` prints queue depth by class, each limiter's gap and hold, and hit/coalesce/304/upstream counts; `--since` summarises its request log, and `login_status` gives per-login counts by client and refusals by limiter (W1-T10302). Installed on a Mac by `deploy/mac/install-gh-read-broker.sh`; nothing runs it on Azure. |
| `rmd escalate --class <BLOCKED\|MANUAL\|HARD_STOP> --task <id> --summary <s> [--detail <d>] [--recommendation <r>] [--option "label\|detail"]...` | Open a needs-human GitHub issue. `MANUAL`/`HARD_STOP` also fire a real-time iMessage ping; `BLOCKED` collapses into the digest. |
| `rmd notify <message>` | Real-time iMessage ping via `osascript` (no BlueBubbles dependency). |
| `rmd digest [--since <iso>] [--dry-run]` | Roll up the ledger since `<iso>` (default 24h ago) into one digest ping. |
| `rmd digest-plist [--hour <h>] [--write]` | Generate the `launchd` unit for the daily `rmd digest` pulse (default 8am local). Loading it is an operator action. |
| `rmd init [--tier <pro\|max5x\|max20x>] [--yes]` | Headless-safe first-run tier wizard. `--tier` wins outright; confident evidence writes with no prompt; a prompt fires **only** with a real TTY; a TTY-absent run never blocks (Standing rule 18). |
| `rmd project init <repo> [--profile ts-node\|ts-web\|python\|dotnet] --coverage-pct <n> --branches-pct <n> --mutation-pct <n> --dup-pct <n> [--private] [--live-url <https-origin>] [--write <abs-dir>]` | Fleet-inheritance onboarding: generates the target repo's whole gate stack to [the fleet standard](fleet-standard.md), with the given numbers as ratchet floors. Prints next steps and the points still open; does not push/PR/arm protection itself. |
| `rmd onboard <target-dir> --phase inventory [--owner <o> --repo <r>]` | Phase 1 of the `rmd onboard` family (brownfield repo onboarding): a deterministic, no-LLM inventory of a target checkout — languages, build/CI systems, docs presence, branch-protection state, issue/milestone counts, test-signal presence. Read-only against the target + `gh api`; writes only `<target-dir>/plan/onboarding/inventory.json`. Phases 2-4 (recon, planning session, synthesis) are future work, not yet built. |
| `rmd decisions probe --candidate <name> --input-file <file> --questions-file <file> [--role <role>]` | Shadow only (W1-T12416): asks one decision model named in `decision_models` (.remudero/mounts.yaml) one typed question set about one input, in one budgeted cash request, then writes one `decision_answered` ledger row (each answer's probabilities, cost and latency) and prints it. No judge reads these answers yet. See docs/cli-reference.md. |
| `rmd deploy [--reason <text>]` | Operator trigger for the deploy supervisor (human-gated): requests a fast-forward + daemon restart at the next idle gap, health-checked with rollback on failure. |
| `rmd deploy-run [--dry-run]` | One deploy-supervisor cycle (what the `launchd` unit runs on its interval): no-op unless a deploy is triggered AND the daemon is idle. |
| `rmd deploy-plist [--interval <s>] [--write]` | Generate the deploy-supervisor `launchd` unit (default every 120s). Loading it is an operator action. |
| `rmd install-checkout [--write]` | Provision or refuse the daemon's dedicated install checkout (resolved from `config.installRoot`, default `<config.root>/daemon-install` — never the checkout the command was invoked from), the tree `rmd deploy-run` fast-forwards. Prints the current state + the migration sequence by default; `--write` actually acts: clones origin/main if absent, fast-forwards if healthy, and refuses (mutating nothing) if dirty, off-`main`/detached, diverged, or not a git checkout at all. |
| `rmd serve [--port <n>] [--host <addr>]` | The `/v1` control gateway the console at app.remudero.com reads — see [The console](#the-console-what-it-binds-and-rotating-its-tokens) below. |
| `rmd relay` | The Tier-2 relay **client**: dials OUT to the relay URL + enrollment token in `~/.config/remudero/config.json`'s `relay.url`/`relay.token` (never a flag, never committed) and holds a reconnecting tunnel that forwards the local `rmd serve` surface (REST + SSE) as a transparent byte proxy — the console's own identity seam decides every grant, so the relay adds no scope of its own. Never binds a port. Refuses (spawns nothing) when `relay.url`/`relay.token` is absent. Blocks until SIGINT/SIGTERM, same shape as `rmd serve`; `rmd serve` is a separate process and is unaffected whether or not this ever runs. |
| `rmd serve-plist [--port <n>] [--host <addr>] [--write]` | Generate the `launchd` unit that runs the console as a background **service** (KeepAlive + ThrottleInterval 60, logs 0600 under `state/logs/`). Loading it is an operator action. |
| `rmd down [--port <n>] [--host <addr>]` | Graceful wind-down for restart/maintenance: unloads the daemon `launchd` service (waiting a bounded window for any in-flight task to reach a safe boundary, else reporting its run id + recoverability), stops `rmd serve` **by port** with a reap-wait (never an argv/pattern kill), and prints a wind-down summary (in-flight state, open-PR count, needs-human count, safe-to-restart). Idempotent — already down is a no-op honest report. |
| `rmd up [--port <n>] [--host <addr>] [--allow-off-main]` | Full resume: runs install-freshness first, refuses to resume an off-`main` checkout unless `--allow-off-main` is given, loads the daemon `launchd` service, confirms/starts the serve `launchd` service, and prints a resume report (daemon pid, the console URL with its read token, the in-flight/queued head, needs-human count). Idempotent — already up verifies and reports, never a double start. |
| `rmd sync [--dry-run]` | The sanctioned dedupe-then-pull recipe as one verb, for exactly the case `checkCliFreshness` refuses — behind `origin/main` AND dirty. Classifies every `git status --porcelain` path against the origin/main blob, so a working-tree copy identical to what is incoming is dropped rather than treated as a conflict. `--dry-run` reports the classification without touching the tree. |
| `rmd status [--json]` | "Is it running, and why is it stalled" from ONE read model. **Local** (no network): LIVENESS (daemon/serve/deploy-supervisor running/pid/boot-time, running HEAD vs `origin/main` with a STALE flag, crash-loop), LATCHES (every state marker — STOP/PAUSE/DEPLOY_FAILED/DEPLOY_AUTO/inflight locks/pending kicks/drain-now — with its age and stated consequence), LAST CYCLE (the newest `daemon.summary`). **Derived**: BLOCKERS BY CLASS (circuit-broken w/ its reset condition, `dispatch.indeterminate` w/ the gh-window note, blocked PRs by the reason `rmd sweep` already named), QUEUE HEAD (next dispatchables, a perpetually re-attempted task flagged with its observed per-cycle cost, and — W1-T450 — a STALL line when candidates are present but no `run.start` anywhere is newer than a bound derived from this host's own observed dispatch cadence, so eligible-but-not-dispatching stops rendering identically to eligible-and-about-to-dispatch; silent on an empty queue or an unreadable/absent `run.start`, and never a gate), INBOX (ready/not-ready counts, the head item's not-ready reason), HEADROOM (newest telemetry + enforcement on/off from the same switch the daemon reads) — these read a batched GitHub gateway and degrade to a stated unknown on an outage, never a gate on the local sections above. Each section ends with at most one next action. `--json` emits the exact same read model the text renders — the future console Now tab's intended data source. |
| `rmd doctor [--json]` | ONE **local, read-only** health check with a meaningful exit code — `0` OK / `1` any WARN / `2` any FAIL, with bad args exiting `64` so exit 2 always means a check failed and never a typo. **No network and no healthy daemon required**: every check reads the ledger, `state/`, `plan/`, `/proc` or `ps`, so it answers from a cold ssh session while `remudero-serve` is down and the API budget is exhausted — which is exactly when the console-side checks are unavailable. Checks: ledger freshness (newest `daemon.*` row vs two poll intervals), dispatch stall (eligible pool vs THIS host's own observed cadence), dispatch liveness (consecutive `daemon.alive` rows stuck in the sweep phase), pause honoured (a `PAUSE` held while dispatch continued), lock-vs-process divergence, lane-less workers, stale git `index.lock` (report only), disk headroom, and memory/swap from `/proc/meminfo` — never a container's cgroup limit, since the freeze was the host's and one container's `memory.max`/`memory.high` headroom cannot show a host that had already frozen. Every check prints its measured value beside its threshold, with one summary line first, short enough for a cron subject. **Read-only: `--fix` is refused by name**, because every repair path already has an owner and a second actor mutating state a live daemon depends on is the measured hazard. |
| `rmd sweep [--repo <name>] [--dry-run]` | Level-triggered PR-pipeline reconciler: re-derives every open PR's disposition and takes the one gated action (arm merge, fix, close, or escalate). The daemon runs this every poll. |
| `rmd fix <pr-number> [--repo <name>]` | Operator verb for the fix rung sweep uses — manual override to drive a stuck PR through the same fix path. |
| `rmd pr-owner-recover <pr-number> --authorize ...` / `--apply --authorization <id>` | Admin-only recovery for one stale fix dispatch. Authorization binds the exact PR, task, run, round, head, base and live branch; apply preserves existing work and holds when process or checkout evidence is unknown. |
| `rmd case-file <task-id> [--json]` | Read-only, source-stamped task evidence from the local ledger union and current GitHub PR head. Assignment, review, CI, merge, deployment and runtime remain separate; missing evidence is shown as unavailable. |
| `rmd wipe-test <task-id> [--repo remudero-sandbox] [--allow-non-sandbox]` | The P12 learning-utility A/B harness: runs `<task-id>` twice — normal learnings injection vs masked — and ledgers the turn/cost/verdict/strike deltas. Sandbox-only by default; refuses any other `--repo` (including the primary repo) without `--allow-non-sandbox`. |
| `rmd ops [--dry-run]` | Alert intake: polls code-scanning/Dependabot/secret-scanning alerts, escalates every new critical/high exactly once, captures a feedback entry per open alert. |
| `rmd alert-fix [--repo <name>] [--dry-run]` | The alert-fix lane: a deterministic policy (`plan/alert-policy.yaml`) decides act-vs-escalate per open alert — act dispatches one ephemeral lane-owned fix run through the full gate; escalate opens a needs-human issue, sharing `rmd ops`'s own escalation-ledger dedup. |
| `rmd issues [--dry-run]` | Issues intake: polls open issues for every managed repo, captures a feedback entry per issue not already tracked. |
| `rmd feedback <text...> [--attach <path-or-url>]... [--origin cli\|ui\|issue]` | Durable-inbox async capture: writes a `plan/feedback/<id>.yaml` entry with `status: new`. |
| `rmd feedback-reconcile --root <name>=<path> [--root ...] [--checkout <path>] [--apply]` | Cross-root feedback reconciliation (W1-T3562): reports feedback records an **enrolled root** holds that `origin/main` lacks. **Dry-run by default** — classifies every candidate id as present-everywhere, missing-upstream, **regressed** (origin/main sits at an earlier §7B position than a root's copy, W1-T3561's predicate) or differs. `--apply` re-lands the union through the ordinary **gated PR path** (`landFeedbackStatusContent`) — it never pushes to main and never merges anything itself. Roots are an explicit, validated **enrolment**, never discovered by globbing the host's filesystem. |
| `rmd triage <feedback-id>` | The Architect intake worker: grounds a feedback entry against the plan/learnings/decisions, researches, and either closes it, grills an ambiguous one via a needs-human issue, or opens a plan-only PR. **Operator note:** Before running Mac triage, unlock the login keychain if the worker needs to provision or refresh its credential from it. Provisioning reads the `Claude Code-credentials` item from the macOS login keychain; steady-state spawns use the worker store and do not. A non-empty CLAUDE_CODE_OAUTH_TOKEN supplied to the worker skips login keychain provisioning and takes the OAuth token path, so no unlock is needed in that case. `claude auth status` does not establish the worker's ability to read the login item. The worker checks credentials at spawn and refuses if the required credential is unavailable. |
| `rmd ratify <rung>` | Law 5's signature (W1-T2694): computes a gated rung's live operation hash (its `plan/policy.yaml` block plus its declared contract version) and prints the `plan/ratifications.yaml` row an operator commits to ratify it — writes nothing itself. Absent a committed row every gated rung fires exactly as before; once ratified, a later drift refuses the rung and ledgers the diff (`rung.unratified`), never widening what it may do. |
| `rmd plan --mode=create\|clarify\|expand [<brief>...]` | The unified Architect PLAN skill: scaffold new tasks, clarify/grill an existing one, or propose gap-filling tasks. Clear/grill touch nothing; a proposal opens a plan-only PR. |
| `rmd inbox [--dry-run]` | Ratification inbox: tiers pending plan proposals into READY / not-ready / deferred-with-trigger. It also lists queued tasks held for an operator answer; answer them in the Console inbox. |
| `rmd improvement-action <operationId> --state-dir <dir>` | Daemon-owned saved-action handoff for a sealed draft/file request. Requires the daemon's admitted workflow; the HTTP draft/file routes only persist requests for that workflow. A saved or queued request is not worker admission, a completed draft or a filed task. |
| `rmd inbox-bakeoff [--sample <n>]` | Replays a fixed, id-ordered sample of open proposals through each production draft candidate (default 8), then reports contract errors, clean drafts, cash cost and subscription notional cost. It is an operator-run, spend-bearing measurement; it never changes routing or the draft cache. |
| `rmd approve <P##>` | Ratifies a currently-READY proposal, shipping its cached draft into a plan PR gated by the normal checks. |
| `rmd decline <proposalId> --reason "<text>"` | Declines an inbox proposal, recording the reason in one `panel.proposal_declined` ledger row — the same decision and row as the console's decline. Refuses an unknown, already-ratified or already-declined proposal. Files nothing; reversible with `rmd restore`. |
| `rmd restore <proposalId> --reason "<text>"` | Takes a decline back (one `panel.proposal_restored` row), so the proposal classifies as it would have before. Refuses a proposal that is ratified or not declined. |
| `rmd verify-human-sweep [--dry-run]` | Judges the parked `verify: human` backlog (W1-T3188) and surfaces only the shards that still need you. Each queued `verify: human` shard goes to an LLM judge with the state a person would need — title, rationale, acceptance, age, whether its `depends_on` have merged, and whether its id is cited anywhere in `src/` — and is asked ONLY whether it still needs the operator, never whether the work is right. A `needs_operator` verdict stages an ordinary inbox proposal you ratify with `rmd approve`; a `backlog` verdict leaves it in the visible Awaiting-verification list, off the ask count. **Touches no plan file and cannot**: it writes ledger rows and stages proposals, and no code path edits a shard, flips a `verify:` field, or closes anything. **Fails open** — a throwing, timing-out or unparseable verdict routes to `needs_operator`, because the costly direction is an outage quietly deciding you need not see something; such a verdict is marked and NOT cached, so a transient failure is re-asked rather than pinned. Judged once per **observed state** (task id + deps-merged + cited-in-src), never once per poll, so a dependency merging re-opens the question and a refresh does not. `--dry-run` judges nothing, spends nothing, and reports which shards a real pass would ask about. |
| `rmd reframe <P##> --feedback "<text>"` | Records feedback against a proposal and invalidates its cached draft so the next `rmd inbox` redrafts with that feedback in view. |
| `rmd reply <threadId> --text "<text>" [--intent-id <id>]` | Replies on an operator inbox thread: the same action and ledger row as the console's `POST /v1/inbox/thread/reply`, with origin `rmd-cli`. |
| `rmd archive <proposalId> [--unarchive]` | Sets an inbox item aside, or with `--unarchive` brings it back: the same mark and `inbox.archived` row as the console's `POST /v1/inbox/archive`, with origin `rmd-cli`. |
| `rmd snooze <proposalId> --until <RFC3339-UTC>\|--wake` | Hides an inbox item until a UTC instant, or wakes it now: the same mark and `inbox.snoozed` row as the console's `POST /v1/inbox/snooze`, with origin `rmd-cli`. |
| `rmd keep <proposalId> [--reason "<text>"] [--unkeep]` | Records the current observation as kept, or with `--unkeep` takes that decision back: the same decision and row as the console's `POST /v1/inbox/keep`, with origin `rmd-cli`. |
| `rmd skill list` | Lists the `.remudero/skills/<name>.yaml` skill registry. |
| `rmd learnings export <out>` / `rmd learnings import <file> --pin <hash>` | The §6 knowledge-commons transport: `export` collects only `share: public`-stamped, active project-layer entries into a `learnings-v2` bundle, refusing (naming the entry) if a candidate matches the leak-grep tripwire, or refusing outright if zero entries opted in. Its V2 hash binds the public projection, which replaces author `src` and Git locators with fixed redaction values. Exact `learnings-v1`/`learnings-v2` select their hash canon; legacy non-prefixed versions remain V1 and other `learnings-v*` versions refuse. `import` checks the bundle's own hash against the operator-supplied `--pin` before writing it to the RMD-GLOBAL layer, deferring all further tamper enforcement to the existing hash-pinned-artifact guard. |
| `rmd knowledge fold [--store <decisions\|master-plan\|forensics>] [--dry-run]` | The knowledge gardener's FOLD tier by hand (W1-T4096): stamps a `Status:` line on every DECISIONS.md entry, archives MASTER-PLAN.md's `## SHIPPED log` waves older than the current month into `docs/archive/master-plan-<yyyy-mm>.md` behind a one-line pointer, and splits any `docs/forensics/*.md` page over its reading size into one file per `## ` anchor, rewriting the `// Why:` pointers that named one. `--store` scopes to one store; `--dry-run` reports what would change and writes nothing. |
| `rmd bundle export <path>` | The day-one knowledge bundle (W1-T2580, the BYO-subscription consumer, W1-T992): assembles the doctrine preamble, the BUDGET-SELECTED project learnings corpus (legacy `src` lineage retained but structured `origin` omitted under the V1 canon — never filtered to `share: public`, unlike `rmd learnings export` above) and the worker-settings template's asserted values (sandbox on/off flags, the network allowlist — never its raw deny-paths) into one deterministic, hash-pinned bundle. Refuses (naming why) on zero selected entries, a leak-grep tripwire hit, or a worker-settings template that fails validation. Import a bundle with the SAME `rmd learnings import <file> --pin <hash>` transport above — there is no separate `rmd bundle import`. |
| `rmd emissions [--days <n>]` | Reports CLI verbs that exist in the COMMANDS registry but have emitted no ledger line in the window — the declared-but-never-run class, with a reasoned allowlist for verbs that are legitimately rare. |
| `rmd mcp [--enable-write]` | Serve bounded operator evidence over local MCP stdio. Reads inbox, ledger-grep and case-file. Write enablement requires the existing write-scope token and exposes only the console question-answer route. `RMD_OPERATOR_MCP_URL` selects the control-server origin; run beside the state/token files or through SSH into the serving container. |
| `rmd trace <id>` | Renders the provenance chain for a task or feedback id — feedback → proposal PR → task(s) → run(s) → PR(s) → merge sha. |
| `rmd peek <runId> [--lines <n>] [--follow]` | **Read-only** tail of one run's output — the last `<n>` lines (default 50, never more than the 500-line ring ceiling) of its retained `state/runs/<runId>.tail`, printed with a LIVE/FINISHED verdict from the same in-flight-lock liveness check every other verb uses. Works identically on a **finished** run's retained tail, so the last transcript lines of a non-PR verdict are readable after the fact. An unknown run id or an absent tail prints a named reason and still exits 0 — never silent empty output. `--follow` re-polls and reprints on change, stopping on its own the moment the run is no longer live. No steering surface: no flag here writes to, signals, resumes or kills the run. The console reads the same tail through `GET /v1/peek`. |

An **unknown command or unrecognized flag never spawns anything** — it prints
usage and exits non-zero (see [control-surface.md](control-surface.md)). This
table is Tier B (hand-maintained, may lag, and is checked for verb coverage by
`plan/claims.yaml`'s docs claims); the authoritative, generated reference is
the CLI itself — run `rmd --help` for the full command list or `rmd <cmd>
--help` for one command, both produced from the single `COMMANDS` registry in
`src/run-task.ts` (W1-T47) so they can't drift from what's actually
dispatched. The full generated reference, with every flag, lives at
[cli-reference.md](cli-reference.md).

`--repo <name>` (or `<owner>/<name>`) appears across several commands
(`drain`, `daemon`, `daemon-plist`, `review`, `dep-review`, `sweep`, `fix`) to
scope that command at a repo other than this checkout's own — the plan and
code are still always read from the local checkout; only the gateway/target
repo changes.

**Branch cleanup runs automatically on the full sweep** (W1-T448 successor).
The CLI `rmd reap-branches` remains a dry run unless `--prune` is supplied, but
the daemon's full sweep invokes the same guarded manifest/pruner on first use,
when the remote branch set changes, or after the six-hour
`AUTOMATIC_BRANCH_REAP_INTERVAL_MS` bound. Every full tick pays only for one
cheap `git ls-remote --heads origin` fingerprint; the REST/ancestry classifier
is throttled, and the light in-flight pass never reaches the remote git write.
An unreadable or empty listing refuses rather than becoming a healthy zero.

**Stale held run branches: armed since 2026-11-23** (operator rulings 2026-11-01 and 2026-11-23).
Each reap pass names the run branches `planBranchReap` holds that have gone stale (7 days for a
merge-credited task, 14 otherwise) and ledgers them as `branch_reap.hygiene_shadow`, pushing nothing.
`sweep.armStaleBranchArchive` in `plan/policy.yaml` arms the act mode. It is `true` since the operator's
2026-11-23 ruling; set it to `false` to return to the shadow alone. Armed, the automatic
rung's prune pass, or `rmd reap-branches --archive-stale`, archives up to 25 per pass with one atomic
leased push each and ledgers `branch_reap.hygiene_archived`. Restore one with
`git fetch origin refs/rmd-recovery/reaped/<name>/<sha>:refs/rmd-recovery/reaped/<name>/<sha> && git push origin refs/rmd-recovery/reaped/<name>/<sha>:refs/heads/<name>`.

### Two Mac accounts, one GitHub login: Codex reads through the broker too (W1-T10302)

Your Codex sessions run under a second Mac account and open every `codex/` PR as the same GitHub user the Claude
sessions read as, so both spend one user's per-user limits. Two things route them through one pacer.

1. **The hook.** The repo's `.codex/config.toml` registers a `PreToolUse` hook that runs `hooks/deny-floor.sh` with
   `RMD_DENY_FLOOR_ONLY=gh-read`. That evaluates the GitHub-read routing rule alone, plus the refusal of an inline
   polling loop, so a loop around `rmd gh` is still refused from either client. The other deny-floor rules are not
   Codex's. Codex loads a project's `.codex/config.toml` only for a project you have trusted.
2. **One pacer per login.** Each account keeps its own broker, socket and cache (cached bodies never cross an
   account). The pacer's gap, hold, last start and refusal count live in `/Users/Shared/remudero/gh-pace/<login>/`,
   and an upstream start takes that login's per-limiter lock, so both brokers' calls are serial and a refusal either
   one sees holds both. The directory holds timing numbers and counts only. An unreadable or unwritable shared
   directory falls back to the per-account pacer, and `rmd gh-broker status` says so under `pacer`.

**Install on both accounts.** Run `deploy/mac/install-gh-read-broker.sh` once under each account (add `--dry-run` to
see the plan). The first run creates `/Users/Shared/remudero/gh-pace/<login>/` (mode 0700 plus an ACL naming that
account). The second run joins it by adding itself to the ACL, which needs the directory owner or `sudo`: running it
is your approval of the second account. It prints the login, the accounts sharing the pacer and the `codex-cli`
version. Nothing is world-writable.

**Confirm a Codex session is routed.** In a Codex session, run one `gh pr view <n>`. It is refused with
`rmd gh --class interactive --client codex -- <same gh args>`; run that, and `rmd gh-broker status` shows the read
under `login_status.by_account.<account>.requests_by_client.codex`. `status` also prints, per login, upstream calls and
refusals by limiter, and which account's broker saw each refusal (`shared_refusals_by_account`). `--since` defaults
to one day for this view.

## A normal day

1. **Check what's running, and why it's stalled.** `rmd status` answers both
   in one shot: local liveness (every active latch with its age and
   consequence, and the last cycle), plus the derived half — BLOCKERS BY
   CLASS (circuit-broken/`dispatch.indeterminate`/named-reason blocked PRs),
   QUEUE HEAD (next dispatchables, a perpetually re-attempted task flagged
   with its per-cycle cost, and a STALL line — W1-T450 — when eligible work
   sits with no dispatch newer than this host's own observed cadence bound,
   never on an empty queue or an unreadable `run.start`), INBOX (ready/not-ready
   counts), and HEADROOM
   (telemetry + enforcement on/off). The derived half reads GitHub through a
   batched gateway and degrades to a stated unknown on an outage — it never
   blocks the local sections.
2. **Let the daemon run.** If `rmd daemon` is loaded via `launchd`, new
   runnable work is picked up automatically — you mostly watch the ledger and
   digests, you don't kick off individual tasks by hand.
3. **Read the ledger, not the terminal.** Every step of every run appends one
   NDJSON line (`src/lib/ledger.ts`) keyed by `run_id`/`task_id`. This is the
   provenance record — prefer it over reconstructing history from logs. The
   ledger's location is deterministic, a pure function of `config.root`
   (`ledgerPathFor` in `src/run-task.ts`): **`<config.root>/state/ledger.ndjson`**
   — by default `~/Remudero/state/ledger.ndjson`, since `config.root` defaults
   to `os.homedir()/Remudero`, the *parent* of a repo checkout, not the
   checkout itself (W1-T143). `rmd daemon` ledgers this path (plus its
   launchd `StandardOutPath`/`StandardErrorPath` — `<config.root>/state/logs/
   daemon.out.log`/`daemon.err.log`) aloud in its own `daemon.paths` line at
   every boot, and prints the same line to stdout, so the path is never
   folklore. The daemon's console narration (stdout/stderr) is written via a
   synchronous `write(2)` (`writeSyncLine`), not `console.log` — under
   launchd, stdout/stderr are never a TTY, and a plain `console.log`'s queued,
   asynchronous write is why those out/err log files used to sit empty for
   the life of a live run; the ledger stays the authoritative, structured
   record either way.
4. **Watch for escalations.** A `BLOCKED` verdict lands in the digest; `MANUAL`
   or `HARD_STOP` page you in real time via iMessage. Escalations are opened as
   labeled GitHub issues (`rmd escalate`) with a summary, detail, and — where
   there's a real choice to make — explicit options.
5. **Respond, don't drive.** The loop is designed so you intervene only when
   asked (Standing rule 8): a `DECISION_REQUEST` needing a call, a
   `blocked_review`/`blocked_illformed` verdict naming a real gap, or an
   escalation issue. Idle time on your end is fine — the fleet keeps grooming.

## The author preflight is advisory (W1-T12511)

`node --import tsx scripts/preflight-author.mjs` gives the author quick feedback before the first push, and
the author preflight is advisory: it is not the gate. The gate is the three required checks on `main`, `remudero-review`,
`ci-gate` and `security-merge-policy`, plus the merge-time ratchet verdict (W1-T12509), which counts every
recorded-count gate on the merged tree. A check leaves the author run only when a ci.yml job that runs on every
pull request runs it. So the author census step runs the census counts only, and they still refuse every count
growth; the census suites, the instrument-surface census, `rule-checks` and the other light gates run in hosted
CI. The receipt (`coverage/preflight-author.json`) lists them under `leftToCi` with the ci.yml job and the
required check that runs each one. If a job cannot be confirmed in ci.yml, its check stays local and
`authorPathKept` says why. More: doctrine/before-you-push/preflight-before-first-push.md.

### Which pre-open gate decided a build (W1-T18857)

A build of core is gated before its PR opens. GitHub's free runner runs that gate (`.github/workflows/preopen-gate.yml`),
and its answer, pass or fail, decides the build. The host's own gate decides when GitHub gives no answer or its recent
answers cannot be relied on, and for one head in ten, so that the two gates are still compared. The head is sent as soon as
its new commits have passed the secret scan. The other pre-push checks run beside the hosted gate, and a build waits for both.

The `implement.preopen_gate` ledger row says which gate decided a build: `decided_by` is `hosted` or `host`, and
`host_decides` gives the reason whenever the host's gate decided. `RMD_PREOPEN_GATE=full` always uses the host's gate.

The same GitHub run has three more parts. They run the tests the build is most likely to break: its own, those that share
the rarest words with its diff, those that lately failed on several branches, and every rule suite. Each part uploads a report, `suites.json`, whose `result` is `pass`,
`fail` or `incomplete`; `failing` lists only tests that fail twice at the head and not at its merge base with main.

The host waits for these reports, no longer than the parts took in the last seven days. The tests that pass at the merge
base and fail at the head go back to the build's worker, in the one repair turn it gets before its PR opens. On the ledger
row, `suites_outcome` says how the reports were taken, `suites_failed` names the tests handed back, and `suites_recorded`
the others that did not pass. `suites_ms` is how long the parts took, and `suites_wait_ms` how long the build waited for
them alone. No answer in time never holds a build.

To run the same tests by hand, on a clean checkout of a head with its dependencies installed:

```
node --import tsx scripts/nearby-suites.mjs --repo <checkout> --out /tmp/suites.json --no-limit
```

## Where to cut a worktree, and why it matters

Cut ad-hoc lanes under **`<config.root>/lanes/`**. Nowhere else under `config.root`, and never
under `$HOME`.

```
git -C <config.root>/remudero worktree add <config.root>/lanes/<name> <ref>
```

`runAdhocLaneReapRung` reaps exactly that root (`adhocLaneRoot` = `join(config.root, "lanes")`) on a
14-day ceiling, and `sweep.armAdhocLaneReap` in `plan/policy.yaml` arms it. Every refusal still
applies underneath — a live pid, a branch still live upstream, an incomplete activity probe — and
removal routes through the parent with `git worktree remove`, never a bare `rm`.

**Why not just point the reaper at `config.root`?** Because `config.root` also holds `repos/`,
`state/`, `logs/` and `worker-home/`, and a reaper that walks that directory treats non-worktree
entries the same as worktrees. That is the 2026-07-31 destruction, and it is why the managed root is
a dedicated subdirectory rather than the parent.

**What happens if you cut one somewhere else.** Nothing reclaims it. `unmanagedWorktreeLanes` will
name it in the `adhoc_lane.unmanaged` ledger row on every pass — it REPORTS, never reaps — and it
accumulates. MEASURED 2026-09-06: 173 worktrees had collected directly under `config.root` while
`lanes/` did not exist at all and the reaper's survey had never once fired; clearing the 132 that
were dead and clean returned 3.7GiB on a volume that was 96% full and had filled to 100% four times
in four months.

Dispose of a lane the same way it was made — `git worktree remove <path>`, which refuses on a dirty
tree and leaves the branch ref intact, so nothing is lost and `git worktree list --porcelain` reports
no `prunable` record afterwards.

## Pausing vs. stopping

Use **`rmd pause --reason <text>`** for planned maintenance (you want in-flight work to land
cleanly and new work to wait) and **`rmd stop`** to kill a run you believe is
misbehaving *right now*. Because `stop` is one-shot, you never need to
remember to clear it before your next `drain`/`daemon` invocation; `pause`
requires an explicit `rmd resume`. A bare `rmd pause` only reads the pause state.
See [control-surface.md](control-surface.md)
for the full contract and the regressions each rule fixes.

## Reviewing a merged (or blocked) task

- A `verdict=merged` `RunResult` means CI, the deterministic review gate
  (`remudero-review`), and `ci-gate` all went green and GitHub merged the PR.
- A `blocked_*` verdict (`blocked_ci`, `blocked_review`, `blocked_budget`,
  `blocked_containment`, `blocked_isolation`, `blocked_illformed`, …) names
  *which* gate stopped it — the reviewer's rubric failures and unmet criteria
  are in the PR's review comments and the ledger's `review.posted` line, never
  only in a worker's own narrative.
- If a status disagrees with GitHub reality (rare, e.g. a merge landed under a
  different PR number than the runner recorded), `rmd correct` is the
  sanctioned fix — never hand-edit `plan/tasks.yaml`'s status outside that
  path.

### Rendered evidence (`previewSurface`)

A repo whose UI changes should be read as rendered, not only as markup. A repo
opts in by declaring a root `previewSurface` key in its config. The key holds:

- `command` — the argv that serves a checkout (never a shell string);
- `url` — the http(s) origin that checkout answers on, e.g. `http://127.0.0.1:4173`;
- `routes` — a non-empty list of `{ route, paths }`, where `route` starts with `/`
  and `paths` lists the repo paths whose change can alter that route;
- `startTimeoutMs` — optional, how long to wait for the served checkout (positive).

A repo that declares no `previewSurface` gets no rendered evidence and reviews
exactly as before.

When a pull request touches a declared route, the harness (never the worker)
serves the base and the head checkouts and captures each touched route at two
widths: **390** (phone) and **1440** (laptop). The images are stored beside the
review record, and the reviewer receives their paths in a `RENDERED EVIDENCE`
section beside the diff. Each capture is reported as measured or unmeasured:
a capture that is absent or failed is recorded `unmeasured` with its reason,
never as a pass or a clean render.

Rendered evidence is information to weigh, not a gate. Rendered evidence
never changes a verdict: a screenshot cannot turn a `blocked_*` into `merged`,
nor the reverse. Read the captures beside the diff and the review comments before
deciding.

## Changing the plan

Plan edits (`MASTER-PLAN.md`, `plan/tasks.yaml`) go through the **same PR gate
as code** — see [plan-sync.md](plan-sync.md). A plan-only PR needs an
`Acceptance:` block in its body (claim + observable proof) before `rmd review
<pr-number>` can post the required status; there is no separate "plan admin"
bypass.

## Correcting a task's wrong `files:` declaration

A task's `files:` declaration can be wrong — narrower than what the build
actually touched.

**For a merged task (already on main):** Correcting it is allowed:
`postMergeAmendmentViolations` (Standing rule 21, `src/lib/task-linter.ts`) is
the only gate that fires on a post-merge edit to an already-merged task, and it
computes violations from `acceptance` alone. The `files:` field IS REPORTED as
post-merge-field-drift at warn severity, which no exit code reads — so no gate
blocks it, and the correction is allowed and visible rather than unread.

**For an unmerged task:** The post-merge amendment guard does not apply at all,
and the correction is an ordinary plan-only human-authored amendment, just like
any other field edit.

**Acceptance stays guarded.** Rule 21 still blocks any added or changed
acceptance criterion on a merged task that has no follow-up task filed in the
same PR. A `files:` correction does not touch that guard and does not make
acceptance correctable by the same route — the two fields are not symmetric,
and only one of them is checked.

**An admissible correction carries a reproducible failure, not an assertion.**
Restore the declared set's omitted file to its merge-base version against the
branch's other declared files and show the build fails without it, then show
the branch's own version restores it to green. A correction with no such
evidence is drift wearing a correction's clothes, and reads as one — it is
indistinguishable, at the diff, from a worker widening its own declaration to
match whatever it happened to touch, which is precisely what Rule 21 exists to
stop.

**The amendment must be plan-only and human-authored.** A person opens a
plan-only PR that edits only the `files:` line, exactly like any other plan
amendment — never a rung editing its own declaration mid-build. No rung
applies a correction to its own declaration: a rung that notices a wrong
`files:` may at most report it, and a human authors the amendment.

**If a task's scope is found to be wrong while the build is running,** the
implement path logs `scope_guard.overrun` and pushes anyway — reported and
flagged rather than refused. The branch is the only evidence that separates a
phantom revert from an under-declared `files:`, and is preserved; the overrun
does not halt the PR or block a merge.

## The inbox draft's depends_on index: full, or a shortlist

Two keys in `~/.config/remudero/config.json` decide what the inbox draft prompt lists for `depends_on`
grounding (`src/lib/depends-on-candidates.ts`):

- `inboxDraftIndex`: `"topk"` (the default since 2026-12-11) lists the tasks
  the proposal names, the `inboxDraftTopK` open tasks that score highest against it, and every open task
  one of those depends on (one hop), and tells the drafter to Grep `plan/tasks.yaml` for any other;
  `"full"` lists every open task, as before.
- `inboxDraftTopK`: a positive integer, default 200. Measured on 2026-11-27's plan (1,027 open tasks, a
  266K-char full index), the shortlist at 200 with the hop held 0.910 of each task's real open
  `depends_on` at a 67K-char median.

Both modes log one `inbox.draft_shortlist_recall` row for every lint-clean draft, with `proposal_id`,
`mode`, `k`, `cited` (the fragment's `depends_on` ids that are real open plan tasks; `NEW-n`
placeholders, landed ids and ids the plan lacks are left out), `in_shortlist` (how many of those the
shortlist at `k` holds) and `missed` (the ids it does not hold, at most 20). Under `"full"` the row is
ground truth for what `"topk"` would have missed; under `"topk"` a miss is a dependency the drafter
found by its own search. Read it with:

```sh
rmd inspect --state-dir /absolute/state ledger-grep 'inbox.draft_shortlist_recall'
```

Why the default changed before the 0.95 bar (2026-12-11, at 79% over 21 measurable rows): the full
index alone is about 70K tokens, so nearly every cash draft turn crossed the 100K-input line where
Foundry bills the whole request at five times the rate, and the drafter's Grep now searches the whole
worktree, so a dependency the shortlist leaves out is still findable. A low recall still means: raise
`inboxDraftTopK` and read again; the rows record the `k` they measured, so compare rows at one `k`.
To roll back, set `inboxDraftIndex` to `"full"`; the next draft rung lists every open task again.

## An instrument-entangled PR now gets a prerequisite PR, not an escalation issue (W1-T2436)

**What changed for you.** Standing rule 25 refuses a diff that touches both a measurement
instrument (`.github/workflows/`, a `*-ratchet.mjs`, a `*-baseline.json`) and executable `src/`
code in the same changeset — an instrument must not be edited in the same breath as the code it
grades. Previously the fix rung reacted by escalating straight to an issue and stopping, leaving
you to split the PR by hand. It now **dispatches a worker to open the prerequisite PR** — the
instrument half, on its own — and parks the entangled PR until that prerequisite merges.

**What you will see.** On the console and in the rung's own output:

```
fix rung: instrument path(s) <…> entangled with src/ path(s) <…> — dispatching
a worker to open the prerequisite PR (never escalating straight to an issue): <pr-url>
```

The escalation path still exists and still fires when the rung is exhausted; it is no longer the
*first* response to an entanglement.

**It will not open a second prerequisite for the same PR.** The rung remembers what it already did
through the ledger, not through the review: `fix.prerequisite_opened` rows are folded by `pr_url`,
and that step is registered in `DECISION_RELEVANT_LEDGER_STEPS` so a rotation cannot archive the
memory away. This matters because `detectInstrumentEntanglement` is purely diff-derived — a fresh
review of an unchanged entangled diff reports it entangled *forever*, so the review text can never
tell the rung that it has already produced the split. If you ever see two prerequisite PRs opened
for one entangled PR, that registration is the thing to check first.

**To drive it by hand**, `rmd fix <pr-number>` runs the same path.

## Onboarding a new project

`rmd project init <repo> ...` seeds a target repo with the same gate stack
Remudero holds itself to (MASTER-PLAN §5A: the fleet bar is inherited, not
optional) — workflows, configs, `SECURITY.md`, principles, and the
branch-protection payload, with your measured baseline numbers written in as
ratchet floors so the new repo never onboards at zero. It prints the file list
and the manual steps. Add `--write <abs-dir>` to write every generated file, plus
`.remudero/branch-protection.json`, into a local checkout of the target; it refuses
before writing anything if one of those files already exists (arming branch protection is a human, admin-run act, same
reasoning as the branch-protection flip described in
[review-gate.md](review-gate.md)'s "CI-gate aggregator" section).

`rmd onboard <target-dir> --phase inventory` is a separate, EARLIER primitive —
the front door for turning an EXISTING (brownfield) repo into a stewarded plan.
Phase 1 (the only phase built today) is a deterministic, no-LLM inventory of
the target checkout: languages, build/CI systems, docs presence (README,
CONTRIBUTING, AGENTS.md, CLAUDE.md, ADRs, ROADMAP, TODO), branch-protection
state, issue/milestone counts, and test-signal presence, via policy-as-data
detector tables (a new detector is a data row, never a code branch). It reads
the target checkout plus `gh api`, and writes ONLY
`<target-dir>/plan/onboarding/inventory.json`; a GitHub fact it could not
resolve (auth/network failure) is recorded as the literal `"unknown"`, never
guessed. Phases 2-4 (recon over the target, the interactive planning session,
and synthesis into a draft PR against the target repo) are separate future
work, not yet built.

## The console: what it binds, and rotating its tokens

`rmd serve` is the `/v1` control gateway; the console itself is app.remudero.com, which reads it
server-side (W1-T4563 retired the page this process used to serve at `/`). Two things about it are
security-relevant and were previously either wrong or undocumented.

**It binds the interfaces you name, and only those.** `--host` defaults to `127.0.0.1`, also reads
`RMD_SERVE_HOST`, accepts a comma-separated list, and *refuses* wildcards such as `0.0.0.0`
anywhere in that list. Remote access is expressed by naming the interface you mean, not by opening
all of them. This fleet is reached from the operator's phone over Tailscale, so bind loopback
*and* the tailnet address — loopback alone cuts off the phone, and the tailnet address alone
silently breaks every local curl, script and desktop bookmark:

```
RMD_SERVE_HOST=127.0.0.1,100.x.y.z rmd serve
```

That keeps the console on an authenticated, encrypted overlay rather than on every network the
machine happens to join. Previously `serve` bound *every* interface while printing
"listening on http://localhost:4317" — the log said the opposite of what was true.

**Run it as a service, not in a terminal.** A foreground `rmd serve` dies with the shell that
started it — every ctrl+C, closed tab or logout takes the board down, which matters most when
the console is the only reattach surface for a fleet you are away from. `rmd serve-plist`
generates the launchd unit that fixes that:

```sh
rmd serve-plist --write                                    # writes the unit + pre-creates 0600 logs
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.remudero.serve.plist
launchctl kickstart -k gui/$(id -u)/com.remudero.serve     # restart it (e.g. after a deploy)
```

The unit carries `KeepAlive` unconditionally — `rmd serve` exits 0 on a clean SIGTERM and the
console must come back from that too — rate-limited by `ThrottleInterval 60` so a
misconfiguration cannot become a relaunch storm. It binds what `serve.host`/`RMD_SERVE_HOST`
resolve to (put the pair in `~/.config/remudero/config.json` as `"serve": {"host":
"127.0.0.1,100.x.y.z", "port": 4317}` so the unit and a hand-run `rmd serve` agree), it embeds
**no token** (`service-tokens.json` is read at boot as always), and it references no daemon
label or path — so it installs and keeps running with the daemon deliberately stopped.

Its logs are `~/Remudero/state/logs/serve.out.log` / `serve.err.log`, forced to 0600 both at
install and at every boot, so a token that ever reaches them is not world-readable.

**The banner prints no token.** There are two bearer tokens: the read token grants the `/v1` read
routes, the write token additionally arms fleet-control and question/approve actions. The startup
banner names the tokens file and prints neither, because `serve`'s stdout is commonly redirected to
a log file that outlives the process.

**Rotating the tokens.** Token generation is create-once/read-thereafter, so rotation is a delete:

```
lsof -ti :4317 | xargs kill
rm ~/Remudero/state/service-tokens.json
RMD_SERVE_HOST=127.0.0.1,100.x.y.z rmd serve   # mints a fresh 0600 pair
```

After a rotation, update the console deployment's `RMD_CONTROL_READ_TOKEN` and `RMD_CONTROL_WRITE_TOKEN`.

Rotate whenever a token has been exposed. Treat *exposed* broadly: a token that reached a log
file, a terminal transcript, a screenshot, or a chat window is compromised and must be rotated
rather than merely un-shared.

**On this fleet the console does not run under launchd at all — it runs in a container.**
`remudero-serve`, launched by `deploy/serve-container.sh`, is what `console.remudero.com` reaches;
the launchd unit above is the shape for a machine that runs `rmd serve` directly. The container
binds `0.0.0.0` inside its own network namespace rather than the tailnet address, which takes two
declarations rather than one — see [Bringing up the console
container](#bringing-up-the-console-container-remudero-serve) in the crisis runbook.

## The board pre-warm runs off the request-serving thread (W1-T2440)

**What an operator sees change.** The console's board pre-warm used to shell its PR/issue walk
synchronously, which parked the only thread serving requests for as long as the walk took — the
console appeared hung while it was warming. The walk now runs in a `node:worker_threads` Worker, so
requests keep being served while it refreshes. Nothing about the refresh cadence or the REST call
bound changed; only where the walk executes.

**A read taken during a warm is honest about it.** While a channel is in flight the gateway returns
the last good rows (or an empty cache) rather than blocking, so a board fetched mid-warm can be one
cycle stale. It is never silently wrong: `readState()` reports `in_flight`, and a channel that
failed reports `failed` with a classified reason.

**Three ways the walk can end, and all three are reported.** The Worker can reply normally, it can
crash, or it can *exit without replying at all* — `process.exit()` inside the worker, or an external
`terminate()`. All three settle the warm exactly once and release the in-flight flags:

| ending | what the board shows |
|---|---|
| normal reply | fresh rows; `board_gateway.fetch_ok` |
| crash (`error`) | `failed`, reason `unknown`, carrying the worker's own error text |
| exit with no reply | `failed`, reason `unknown`, `prewarm worker exited with code N before reporting` |

**Why that third row exists.** Only `message` and `error` were handled at first. A worker that
exited without emitting either left the gateway's `prewarmWorker` handle set, and the guard at the
top of the warm path (`if (prewarmWorker) return;`) then made every later warm a permanent no-op —
the in-flight flags stayed true and the board never refreshed again short of a process restart.
MEASURED against a worker whose whole body is `process.exit(0)`: the gateway never left
`in_flight`. If you ever see a console whose board is stuck and whose `readState()` reads
`in_flight` indefinitely, that is the shape to look for.

**If the Worker cannot be constructed at all**, the warm falls back to the synchronous walk it
replaced — same `ghBin`, never a differently-configured `gh` — and logs
`prewarm worker spawn failed, falling back to a synchronous walk`. That path is slower, not wrong.

## Shipping a new CI gate: three PRs, in this order

A new gate — a workflow job plus the script it runs — cannot land as one PR, and merging the
pieces out of order reddens `main`. Four gates were built in a single day and the order was
rediscovered each time; one out-of-order merge left `main` red for seventy-two minutes.

**Phase 1 — the `INSTRUMENT_SURFACE` registration in `src/lib/review.ts`, alone.** Adding a gate
script makes `test/instrument-surface-completeness.test.ts` derive it as a candidate that must be
either declared in `INSTRUMENT_SURFACE` or excused in `INSTRUMENT_SURFACE_EXCLUSIONS` with a
written reason. This phase is green on a tree where the job does not yet exist, because
`INSTRUMENT_SURFACE` is a **regex list consulted during a diff walk, not an assertion that a path
exists** — so it can and should land first.

**Phase 2 — the workflow job, the script, the baseline and its test.** With phase 1 on `main` the
completeness alarm is already satisfied, so this phase clears that arm on merge.

**Phase 3 — the `CI_PARITY_TABLE` entry in `src/lib/ci-parity.ts`.** This one **cannot** land
before the job exists: the parity contract asserts both directions, and its own test says so —
*"the table cannot silently grow ahead of the workflow either."* Until phase 2 merges, an entry
here fails.

**The three cannot be combined, and that is the whole reason for the split.**
`detectInstrumentEntanglement` refuses any diff carrying both instrument surface (a workflow, a
`*-baseline.json`, a ratchet script) and a `src/` product path. That verdict forces the review
state to `failure` and is **not suppressible** — so a PR carrying the job *and* its registrations
cannot go green no matter how correct it is.

Between phase 2 merging and phase 3 merging, `main` is red on the parity assertions. That window
is real and expected; keep it short rather than trying to avoid it.

**The exception, and why it does not generalise.** Commit `74ab526` ("ride the CLAUDE.md ratchet as
a step, not a job") cuts this to two phases by adding the gate as a **step inside an existing job**
rather than a job of its own: `CI_PARITY_TABLE` keys on **job names**, so a step needs no entry and
phase 3 disappears. It did not transfer to `task-id-existence`, and the reason is worth knowing —
`test/instrument-surface-completeness.test.ts` harvests `package.json`'s scripts map as well as the
workflows, so a gate wired as an npm script is derived as a candidate wherever its invocation
sits. Workflow placement was simply irrelevant to that half.

## Where to run a verb, and why the wrong place answers confidently

Every item below is read-only or near enough about the state it inspects, so the failure mode is
not damage — it is a **confident wrong answer**. (The CLI entry point itself is the one exception
to "read-only": see the fast-forward caveat under [**The commands**](#the-commands-rmd-binrmd)
above — it can still advance this checkout's `main` before some of the read-only verbs below even
start, and `RMD_SELF_SYNC_DONE=1` is the idiom that keeps a run provably read-only.) The pattern
below is always the same: a tool answered about state it could not see, in the same tone it uses
when it can. Each was reproduced on `Craigs-Mac-mini` on 2026-08-22; where a claim did **not**
reproduce here, that is said rather than repeated.

- **A gate piped through `head` gives you `head`'s exit code.** `(exit 1) | head -3` leaves `$?` at
  **0** while `${PIPESTATUS[0]}` is **1**. A `diff-coverage` calibration read `EXIT=0` while the
  tool itself exited 1 with lines named, because exemption output sat above the verdict and the
  pipe swallowed the status. Read `${PIPESTATUS[0]}`, or do not pipe.

- **`git checkout -- <path>` restores from the INDEX, not from `origin/main`.** Stage an edit, then
  overwrite the file, then `git checkout --` it: you get the **staged** copy back, not the
  committed one. A "revert this file and see what fails" experiment therefore passes vacuously
  whenever the index already holds the edited version. Use `git show origin/main:<path>` when you
  mean the merge base.

- **A clean working tree does not mean a clean index, and `commit --amend` ships the difference.**
  In a reused worktree `git diff` can report nothing while `git diff --cached` reports a staged
  change — the working tree matches the index, and only the index differs from `HEAD`. Amending
  there silently ships whatever someone else staged. Check `git diff --cached --stat` before every
  `commit --amend`.

- **`tsx` strips types without checking them, so a unit suite can read fully green while `tsc`
  fails.** A file declaring `const n: number = "definitely not a number"` **executes** under `tsx`
  and prints the string; `tsc` on the same file reports `TS2322: Type 'string' is not assignable to
  type 'number'`. A type-level defect is invisible to the whole test suite, and a file can be
  load-bearing with no test able to say so. `tsc --noEmit` is a separate gate for a reason — never
  read a green suite as a green typecheck.

- **A `gh` subcommand's existence is version-dependent; the REST form is not.** `gh pr
  update-branch` arrived in 2.53, so on an older CLI four invocations can error while reading as
  successful work. This machine is **2.92.0** and has the subcommand; a fleet host measured
  **2.45.0** and did not. Rather than tracking which host has which, prefer the version-independent
  form — `gh api --method PUT repos/{owner}/{repo}/pulls/{n}/update-branch` — and run `gh
  --version` before relying on any subcommand you have not used on that host.

- **`docker exec` defaults to `/app`, which is the baked image copy and is not a git work tree.**
  The Dockerfile sets `WORKDIR /app` and copies a snapshot there, so that directory's verb list is
  frozen at image build time and a verb that shipped hours ago is simply absent. **The live
  checkout is `/home/node/Remudero/remudero`; pass `-w`:**
  `docker exec -w /home/node/Remudero/remudero remudero-daemon ./bin/rmd <verb>`.
  This runs against the live daemon tree and is not the mint path.

- **That checkout is deliberately detached, so it sits behind main between deploys.**
  `deploy/entrypoint.sh` runs `git -C "$TREE" checkout --detach "$TARGET"` on every boot, so
  `git rev-parse --abbrev-ref HEAD` there answers `HEAD` and the tree stays pinned at whatever sha
  it booted on. The verbs that gate on `syncPlanOrRefuse` refuse rather than act on a stale plan;
  the ones that do not will answer from the pinned tree without comment. **Fetching and
  re-detaching to unstick it moves the daemon's own work tree —
  check `state/inflight/` is empty first**, or you will move the ground under a running worker.

- **`gh api --jq '.body'` appends a trailing newline, so a byte-for-byte comparison against the
  source file is always off by one.** Measured on a real PR body: the jq capture is exactly the
  body plus one `\n`, and because the body already ends in a newline, stripping trailing newlines
  removes two characters rather than one. **And `wc -c` counts bytes while Python counts
  characters** — the same body measured 2,587 characters and 2,601 bytes, the gap made entirely of
  multi-byte punctuation. A body full of em-dashes reads as edited when it is identical.
  **Strip trailing newlines and compare characters.**

- **A rate-limited call returns a small JSON error payload with HTTP 403 — and it parses.** The
  captured shape is an object with exactly `message`, `documentation_url` and `status`, where
  `status` is the **string** `"403"`. It was read as content twice. **Guard structurally — assert
  the shape you expected (a list, or a known key), never a size.** A size threshold is a guess that
  happens to work until the error text changes. **And you can check the budget freely: reading
  `gh api rate_limit` does not itself count against the limit**, so a script that is unsure may
  ask before it acts rather than guessing from a failure it has already caused.

- **`/actions/runs/{id}/jobs` returns only the LATEST attempt's jobs, so a re-run erases the
  failure you are looking for.** A forensic sweep of twenty failed runs read zero hits while the
  one confirmed occurrence sat in a superseded attempt. Confirmed against this repo's live API
  (2026-08-22, from a cloud worktree): run `31515044468` — the 2026-08-11 x509 re-run,
  `run_attempt: 2` — answers with ONE successful job by default, and only `?filter=all` returns
  both, including the attempt-1 `ci-gate` **failure** that exists nowhere else. The run object's
  `run_attempt` says how many attempts there are; **enumerate them explicitly** —
  `gh api "repos/{owner}/{repo}/actions/runs/{id}/jobs?filter=all"` — and note the check-runs
  list keeps the same latest-only default, so the superseded failure is absent there too.

- **`gh api .../check-runs` paginates at 30, and a first page full of green reads as "all
  green".** A PR read as fully green had two failures sitting past the page boundary (measured on
  the mini). The truncation reproduces on any sha — confirmed against this repo's live API
  (2026-08-22): `per_page=5` on PR #1569's head returns 5 of `total_count: 22`, and
  `per_page=100` returns all 22. **Pass `per_page=100` and compare `total_count` against the rows
  you actually received** — `gh api "repos/{owner}/{repo}/commits/{sha}/check-runs?per_page=100"`
  — and if `total_count` is still larger than what came back, page.

- **The Contents API caps at 1 MB, and past the cap the call still succeeds with an empty body.**
  Measured 2026-08-23: `repos/{owner}/{repo}/contents/src/run-task.ts` answers HTTP 200 with
  `size: 1467705`, `encoding: "none"`, and a content field of length zero — so anything that
  decodes and greps that body reads **a clean zero for 1.4 MB of source**, with no error to notice.
  The control on the same call is the same file this guide lives in, 76,670 bytes: it returns
  `encoding: "base64"` and decodes to its real first line. **Read large files through git objects.**
  `git cat-file -p <sha>` locally; over REST, the blob endpoint is not capped the same way —
  `repos/{owner}/{repo}/git/blobs/{sha}` returned that same file base64-encoded and decoded to
  exactly its 1,467,705 bytes.

- **A shallow clone makes pre-horizon absence indistinguishable from real absence, and the obvious
  control passes.** Measured 2026-08-23: a 120-commit clone whose oldest reachable commit is dated
  2026-08-16 answers **zero deletions** for a file deleted on 2026-08-07 — and zero deletions for
  *any* path — while that same clone reports 1,495 additions and 182 modifications, so a "does this
  query return rows" control passes loudly while every deletion answer is a false zero.
  `git fetch --unshallow` took the clone from 120 commits to 1,578 and the deletion appeared at
  once, dated as expected. **Unshallow before asking anything about history, and report
  `git rev-list --count HEAD` alongside the answer** so a reader can see which horizon it came from.

- **`grep -c <pat> <file> || echo 0` emits two values when nothing matches, and `grep -c` counts
  lines rather than occurrences.** `grep -c` prints `0` and exits **1** on no match, so the `||`
  fires and the capture becomes two lines; on a match it is one line, which is why the defect
  survives a spot check. Separately, over a line holding the pattern twice, `grep -c` answers **1**
  where `grep -o … | wc -l` answers **2** — both measured here 2026-08-23 on a two-line fixture.
  Together they undercount a table without ever failing. **Count occurrences with
  `grep -o … | wc -l`, and let a zero be a zero** rather than substituting one after the fact.

### Minting a task id

Mint on the host, in a throwaway worktree at current `origin/main`. The web session has no `gh`,
and its proxy cannot push `refs/rmd-id/*`. Use a host checkout whose `origin` points to the task's
repository; keep the filing branch name for the PR that will add the task shard.

```sh
git -C <host-checkout> fetch origin main
git -C <host-checkout> worktree add --detach <throwaway-worktree> origin/main
cd <throwaway-worktree>
npm ci
RMD_SELF_SYNC_DONE=1 ./bin/rmd next-task-id --branch <filing-branch>
# Repeat the reservation command once per id, then leave the worktree.
cd - >/dev/null
git -C <host-checkout> worktree remove <throwaway-worktree>
```

The command must print `RESERVED <id> on origin (refs/rmd-id/<id>)`. Use the same
`<filing-branch>` as the filing PR's head; a different head fails the reservation check. Remove
the throwaway worktree only after leaving it, and never delete a contested reservation. For the
checkout placement and cleanup rules, see [Where to cut a worktree](#where-to-cut-a-worktree-and-why-it-matters).

### Filing in the plan destination

A host can send new plan files to a second repository, the plan destination. One host file is the
switch: `<state dir>/plan-destination.json`, beside `daemon-target.json`.

```json
{"repository": "<owner>/<name>", "kinds": ["decision", "feedback", "task"]}
```

- The checkout of the destination is `<root>/repos/<name>`, beside the state directory.
- A kind is on when `kinds` lists it. Each writer reads the file on each call, so a change takes
  effect at the next filing. No restart is needed.
- With no host file, every kind is off and every writer files in the public repository, as before.
- A file that is present but wrong is `unreadable`. A writer then refuses. It never reads the file
  as "off".

**The public catalog takes no new task record** (W1-T14343). `catalog.newTasks: closed` in
`plan/policy.yaml` makes `lint-plan` refuse a pull request to this repository that adds a task
record whose id no commit of the base's history ever held (`new-public-task-record`). An edit, a
removal, or a restore of an id that history holds still passes. So a new task always goes to the
plan destination, whatever this host file says.

Before a hand filing, ask the host where the file goes:

```sh
./bin/rmd plan-destination task
```

It prints `outcome`, `repository` and `checkout`. The outcome is `off` (no host file), `not_listed`
(the file does not list the kind) or `destination`. For `off` and `not_listed` the repository is
the public one.

**To turn a kind on**, add it to `kinds`. **To turn a kind off**, remove it from `kinds`. New files
of that kind then go to the public repository again.

**What stays in the ops repository after a kind is turned off.** Every file that is already there
stays there. A changed file is always edited in the repository that holds it. While the host file
names the repository, the readers read both catalogs, also when `kinds` is empty. So keep the file
with an empty `kinds` list to turn every kind off. If you remove the whole file, the readers stop
reading the ops repository, and its tasks and feedback are no longer seen on this host.

The doctrine page for a hand filing says which commands to run in the destination:
[file from the operator checkout](../doctrine/plan-and-task-hygiene/file-from-the-operator-checkout.md).

#### File a task without an id

A session that cannot reserve a task id sends the record as feedback, and the host files it (W1-T17902).
Add one feedback entry to the plan destination in an ordinary plan pull request:

```yaml
# plan/feedback/fb-1798000000000-ab12cd.yaml
id: fb-1798000000000-ab12cd
ts: 2026-12-24T12:00:00.000Z
raw: file this task
attachments: []
origin: cli
status: new
proposal_pr: null
task_draft: |
  - title: The wave counter shows the current wave
    repo: remudero
    # and the rest of one complete record, with no id
```

The daemon's plan garden reads the entry once it is on main. It checks the draft, reserves the id, and
files the record at `verify: human` for the machine-filing judge. The entry then answers in `draft_outcome`:

| `status` | `draft_outcome` | What to do |
|---|---|---|
| `accepted` | the task id | Nothing. The judge rules on the task before it can start. |
| `rejected` | why the draft was refused | Correct the draft and send it in a new entry. |
| `new` | absent | It waits. `session_draft.waiting` in the ledger names the cause, and the host tries again. |

- The host writes `id`, `origin`, `verify`, `author_class`, `status`, `attempts` and `risk_ruling`, whatever the
  draft says. It keeps the draft's `risk` only when that is higher than the declared files earn.
- A draft that sets `expedite`, `operator_build` or another field only the operator grants is refused.
- A declared file must exist, unless it is a new test. Any other new file needs a filing by hand.
- A host files only the drafts for its own repository. A draft that names another `repo` stays `new`.

For a hand build of an existing ops task, run this from the code worktree with your task ID to
save the pull request body before pushing:

```sh
./bin/rmd plan-destination task --pr-body W1-T1234 > pr-body.md
```

Use the saved text as the pull request body. It carries the task title, the private-fields
decision, the rendered acceptance block, and the task trailer. The pre-push proof check reads
the committed public plan first, then looks up a missing task in the configured ops catalog.
An unreadable catalog is reported as an unchecked result. Resolve the catalog access issue and
rerun the check before treating the proofs as checked.

**Looking up a task ID**

1. Search for the exact `id:` in the committed public plan, including `plan/tasks.yaml` and
   `plan/tasks.d/`.
2. If the public plan has no match, search the ops catalog. The ops catalog is a
   private repository read at one pinned commit by the configured ops reader. Use the GitHub
   `owner/name` the move commands take as `--ops-repo`. The local destination checkout is for
   filing. Search the ops `plan/tasks.yaml` and `plan/tasks.d/` at the same pinned commit.
   Match the original `id:` even in a moved record. The move retains the pre-moved_from id line
   and inserts one `moved_from:` provenance line immediately below it.
3. Report the repository, record path, and commit for a match. Report an ID as
   absent in both the public plan and the ops catalog only if both searches completed and the ops
   read outcome was `ok`. Include the ops read outcome in the report.
   If ops returns `unreadable`, `stale`, or another unsuccessful outcome, report the public miss and the
   unresolved ops lookup with that outcome. Escalate a missing or unresolved record to the operator
   and leave its acceptance criteria unspecified until the record is found.


## Operating this host (migrated from CLAUDE.md, W1-T2507)

These rules govern the daemon's own host machine — the operator's mac mini, its shared
`node_modules`, its `launchd` unit, its worktree-reaping fleet directory — not anything a
containerised implement/review worker can act on. They lived in CLAUDE.md (injected in full into
every worker's prompt) until W1-T2507 moved them here: a worker running inside a container cannot
run an installing package manager on this host, cannot do interactive work in its worktrees
directory, and cannot trigger a `launchctl kickstart` on it, so injecting these rules into every
worker session paid a per-session context tax for a reader who was never in the room. They still
apply in full to whoever IS operating this host by hand.

- **Never run an installing package manager (`npm ci` / `npm install`) anywhere on this host while
  the daemon is up — every worktree SHARES the canonical `node_modules`.** Worktrees symlink back to
  `~/Remudero/remudero/node_modules`: one mutable tree, no lock, shared by the live daemon and every
  concurrent worker. On 2026-07-29 an install inside a worktree emptied it under the running daemon
  and `bin/rmd` died at `node_modules/.bin/tsx: No such file or directory` on every KeepAlive
  relaunch until a restoring install put 401 packages back. Wire a worktree up with
  `ln -s ~/Remudero/remudero/node_modules <worktree>/node_modules`; note `.gitignore`'s
  `node_modules/` has a trailing slash so it does NOT match that symlink — add a local exclude
  before staging. *(the 2026-07-29 daemon outage)*
- **Never do interactive work inside `<config.root>/worktrees` — the fleet reaps it.**
  `reapStaleWorktrees` scans that directory on a cadence and `rm -rf`s entries it judges terminal,
  without running `git worktree prune`; its signature is every worktree gone while the admin records
  survive as `prunable`. One was destroyed twice in about eleven minutes mid-command. Cut worktrees
  elsewhere (e.g. `~/Remudero/<name>-work`) and commit more often than feels necessary. Recovery:
  the git admin dir and index live in the PARENT clone, so staged blobs survive —
  `GIT_INDEX_FILE=<clone>/.git/worktrees/<name>/index git ls-files -s -- <path>` then
  `git cat-file -p <sha>`. *(the 2026-07-31 impl-BH run — two wipes, full recovery)*
- **Keep the operator checkout (`~/Remudero/remudero`) on `main`; do branch work in a `git worktree`,
  never by checking out a feature branch on it.** The launchd daemon (`com.remudero.daemon`) loads
  its code from that checkout, so a branch checkout risks it serving branch code on restart.
  *(#768/#773)*
- **A deploy is only observable if the daemon records the sha it booted on.** `decideDeployTrigger`
  deploys when EITHER the install is behind origin/main OR the running daemon is not on the install
  (`runningStale`), so fast-forwarding the checkout does not consume the trigger. An unrecorded
  running sha is treated as stale (fail-eager), costing one self-correcting restart. To force a
  deploy by hand: `git pull` then `launchctl kickstart -k gui/$UID/com.remudero.daemon`. *(#1054)*
- **A fix you merge mid-drain reaches the PLAN and the WORKERS immediately and the JUDGE not at all
  — so "I merged it and the next run still did the wrong thing" is a RESTART, not a failed fix.**
  Three clocks, not one: `syncPlanFromOrigin` re-reads the plan blob from origin/main at every
  dispatch, `worktreeAdd` cuts each worker a fresh worktree off origin/main, but `judgeReview` (and
  the linter, and the drain loop) run in the orchestrator's own module graph, loaded once at process
  start. The trap is the MIXED result this produces — the worker visibly behaves differently while
  the judge that grades it does not — which reads as a flaky gate. NEVER validate a review/linter/
  drain change by watching the next live run; prove it in-process against the choke point's own
  objects, and treat judge behaviour as unobservable until a restart. `src/lib/self-sync.ts` says so
  itself: it covers process STARTUP only and hands in-process staleness to the WS-2 self-updater.
  *(re-derived 2026-08-11; operator table: docs/operator-guide.md's "What a merged
  fix reaches before you restart")*
- **A suite failing WIDE with ONE repeated message is an environment fault — read the message
  before the diff. THE DISCRIMINATOR IS THE RATIO, NOT A VERSION NUMBER.** `Cannot find package
  'tsx'` means the shared `node_modules` is empty (the bullet above), and the fleet then looks
  alive but cannot restart *(2026-08-06 — 52 supervisor failures)*. A repeated
  `browserType.launch` means the installed Playwright build is not the pinned one — 96 of 97
  failures, one message; no real regression does that. Run
  `node -p "require('playwright-core/browsers.json').browsers.find(b=>b.name==='chromium').revision"`
  against `ls ~/Library/Caches/ms-playwright`. FIX THE ENVIRONMENT — alias the build where the
  runner looks; **never edit the pin**. Container-scoped: the mini already carries the expected
  revision. *(2026-08-15)*
- **Run EVERY `rmd` verb as `RMD_SELF_SYNC_DONE=1 ./bin/rmd <verb>` — there are no read-only verbs.**
  `checkCliFreshness` (`src/lib/self-sync.ts`) runs `git(["merge", "--ff-only", "origin/main"])` on a
  checkout that is CLEAN and BEHIND, before the verb's own work. So `status`, `lint-plan` and
  `check-proof` — the three every brief calls pure readers — all FAST-FORWARD THE CHECKOUT as a side
  effect. Under a live worker that silently takes a pull the deploy owns, on a tree someone else is
  mid-task in. `SELF_SYNC_GUARD_ENV` is the documented escape and is the only safe form for an agent
  that is not deliberately syncing. *(established 2026-08-06; contradicts every brief written before it)*
- **NEVER match on command TEXT to kill a process — `pkill -f` and `pgrep -f` SELF-MATCH.** The
  pattern you are searching for appears in the command line of the shell running the search, so that
  shell is inside its own match set and dies mid-command; the harness reports exit 144 and every
  later step in the same invocation is silently skipped. One session hit this TWICE IN ONE EVENING,
  the second time while cleaning up after the first, and another killed its shell with
  `pkill -f "main-pristine"` days earlier. "Use a more careful pattern" is too weak a rule — it asks
  for care where a DIFFERENT MECHANISM is available: use the harness's own task id and its stop
  mechanism, or a pid captured at spawn (`child.pid`, a pidfile). Do not grep the process table to
  find something to kill. When you must reach a whole tree, spawn it `detached` and use
  `killProcessGroup` (`src/lib/worker-containment.ts`), which is pid-based and ESRCH-tolerant.
  *(2026-08-09 ×2; the `main-pristine` kill days earlier)*
- **PREFER `git checkout -- <path>` WITH A SAVED COPY OVER EVERY `git stash` FORM — the stash is A
  SHARED UNNAMED LIFO STACK on a checkout several sessions touch, and `git stash pop` with no
  argument takes `stash@{0}` whoever pushed it.** Same shape as the shared `node_modules` bullet
  above: one mutable resource, no lock, several writers. MEASURED 2026-08-13 — the stack held ONE
  entry dated 2026-07-23 on base `7c406b6` (#648), three weeks older than any live session, and a
  session's `git stash -u` + `pop` restored its payload into that session's tree. It noticed and
  removed them, but **`git status` after a `pop` shows another session's files INDISTINGUISHABLE
  FROM YOUR OWN WORK** — nothing marks provenance, and `git log` authorship does not either (every
  entry here is `cao825`). THE CHECK IS ONE COMMAND: `git stash list` before and after any stash
  operation. **AND INSPECT WITH `^3`, because the obvious command UNDERSTATES the payload** —
  `git stash show --stat stash@{0}` printed NOTHING for that entry, since all 9 files were UNTRACKED
  and untracked payload hangs off the third parent: `git show --stat 'stash@{0}^3'` is what shows it.
  **`git stash push <path>` WORKS and is still the wrong verb**: the new entry lands at `stash@{0}` and DEMOTES the older one, so a
  concurrent bare `pop` takes yours. `git checkout -- <path>` is scoped to the path, cannot reach
  another session's work, and cannot silently no-op. *(2026-08-13 — the eight-file pop)*

(The mount-versus-image-rebuild boundary — which half of a diff ships on merge and which needs an
operator-triggered rebuild — is NOT host-operator-only knowledge: an author editing `deploy/` or
the Dockerfile needs it too, so it stays in CLAUDE.md's "CI and merging" section rather than
migrating here.)

## Crisis runbook: the procedures you need at 3am

The rest of this guide is about reading state. These four are the ones you need when you have
to *act* — restarting the supervised daemon, rotating tokens, standing up a new machine, and
knowing where the billing boundary sits. Until now these existed only as tribal knowledge in
session notes, unchecked, so they rotted; `test/runbook-coverage.test.ts` now fails the build if
any of the four goes missing or is reduced to a stub heading, and a later-added procedure is
appended to `src/lib/runbook-coverage.ts`'s named list, not discovered by hand.

### Restarting the supervised daemon

The daemon (`rmd daemon`, loaded via `~/Library/LaunchAgents/com.remudero.daemon.plist`, label
`com.remudero.daemon`) loads its code once at start and dispatches in-process. See
[deploy-supervisor.md](deploy-supervisor.md) for the full mechanism; two ways to trigger it:

- **Let the supervisor do it (preferred).** `rmd deploy --reason "<why>"` marks a deploy
  request; the supervisor (a separate launchd job) fast-forwards the checkout and restarts at
  the next **verified idle gap** (no worker running, `state/inflight/` empty, no worktree
  lock — re-checked in the same breath as the restart to close the poll race), then
  health-checks the new boot and rolls back on a crash loop. No manual kill, no race.
- **Force it by hand (crisis-only — this skips the idle gate).**
  ```sh
  rmd stop --reason "manual restart"                          # halt any in-flight drain/daemon tick
  launchctl kickstart -k gui/$(id -u)/com.remudero.daemon      # hard-kill + relaunch from the plist
  ```
  This is the SAME primitive the deploy supervisor uses, run without the idle check — confirm
  `state/inflight/` is actually empty first, because a mid-task kill SIGKILLs the worker (the
  #559/#581 orphan class the automated path exists to avoid). Confirm the restart landed by
  tailing `state/logs/daemon.out`/`daemon.err` for a fresh `daemon.boot` line.

#### What a merged fix reaches before you restart — and what it does not

This is the single most misread thing about the running fleet, so read it before you merge a fix
and watch the next run to see whether it worked. **A merge does not take effect all at once. Three
things load code or data on three different schedules, and only one of them is frozen:**

| what | when it loads | so a fix merged mid-drain… |
|---|---|---|
| **The plan** | re-read from `origin/main` at **every dispatch** (`syncPlanFromOrigin`, `src/run-task.ts` — it fetches, then reads the blob, never your local checkout) | **is live immediately.** A merged plan or task edit governs the very next dispatch. |
| **The worker's tree** | a fresh `git worktree add … origin/main` per run (`worktreeAdd`, `src/lib/worker.ts`, which fetches first) | **is live immediately.** The worker builds and tests against your merged `src/`. |
| **The orchestrator itself** — the drain loop, the linter, and the acceptance judge (`judgeReview`, called in-process from `src/run-task.ts`) | **once, at process start.** The already-loaded module graph is unaffected by a later merge. | **is NOT live. It is frozen until the process restarts.** |

The consequence that catches people: merge a fix to the review gate, watch the next run, and you
will see a **mixed** result — the worker behaved differently (fresh tree, fresh plan) while the
judge that graded it did not. That is not a flaky gate and not a failed fix; it is a restart you
have not done yet. Judge behaviour is only observable **after** the restart below.

This asymmetry is deliberate and recorded, not an oversight: `src/lib/self-sync.ts` self-syncs the
CLI at **startup** and says so in its own header — in-process staleness in a long-running daemon is
explicitly out of its scope and belongs to the WS-2 self-updater. Until that ships, the restart is
the mechanism.

**The reap-wait, if the same host also runs `rmd serve`.** Killing a process does not instantly
free the port it held, so a kill-then-immediately-restart of `rmd serve` can still hit
`EADDRINUSE` even though `kill` already returned. Two things now absorb that race, and neither
requires you to time it by hand:

- Restart the console through launchd — `launchctl kickstart -k gui/$(id -u)/com.remudero.serve`
  — rather than by killing a PID. launchd owns the process group and reaps it before relaunching.
- `rmd serve` itself now WAITS OUT a held port (bounded: ~10s, `EADDRINUSE` only) instead of
  dying on the first miss, and says so in the log and the ledger (`serve.bind_retry`) while it
  waits. A port that never frees fails loudly with `serve.bind_failed` and a non-zero exit.

If you are restarting a hand-run `rmd serve` anyway, the port check is still the honest signal:
```sh
lsof -ti :4317        # empty output = the port is free, safe to `rmd serve` again
```

### Recycling the containerised daemon onto a fresh image

**Restart in place before you recycle.** When the daemon only needs to load newer `origin/main`
code, and not a new image, ask the running daemon to restart itself:

```sh
./bin/rmd progress-watchdog --request-restart --state-root <state dir>
```

It writes `state/RESTART_REQUESTED` and one `watchdog.restart_requested` ledger row. The daemon
reads the marker once on its next tick, ledgers `daemon.restart_request_consumed`, and takes the
same exit as a freshness restart. The container's entrypoint then fetches, checks out and restarts
the process in the same container. Nothing is pulled and the container is not replaced. Use a
recycle, below, when the image itself must change (a `deploy/Dockerfile` or `deploy/entrypoint.sh`
change) or when the daemon's loop is frozen and cannot read the marker.

The section above restarts the **mini's** launchd-supervised daemon in-process. A **containerised**
daemon (Azure host, `docker run --name remudero-daemon ...` per `deploy/host-update.sh
--print-daemon-run`) needs a different procedure, because replacing a container is not restarting a
process: the old one is destroyed and a new one is created from a freshly pulled image, and the
seven steps that make that safe used to live only in chat. Skipping any one of them took the fleet
down twice in a single day, so `./deploy/recycle-container.sh` is the host-invoked script that runs
them in the load-bearing order, and **its refusals are the deliverable, not the happy path**:

- **No `GH_TOKEN` capturable → refuses before touching anything.** The token lives only in the
  running container's environment (never written to disk) and is unrecoverable once that container
  is gone; this is the very first check, ahead of even the pull.
- **Workers still in flight past a bounded wait → refuses, and removes the pause it set.** The
  script pauses the fleet *before* it starts waiting (so the wait can actually converge), and if the
  wait times out with workers still running it takes the pause back off on the way out — a refusal
  that left the fleet paused forever would be a second outage stacked on the first. This is the
  incident from 2026-08-18: a recycle run without pausing first found three workers mid-run, and
  killing them would have lost the work and stranded their `state/inflight/*.lock` files.
- **A failed `docker pull` → refuses. Never starts the cached image.** The other 2026-08-18
  incident: a pull rejected for `authentication required` was followed by a `docker run` anyway,
  which silently relaunched whatever was already cached under the tag — the operator believed he
  had shipped a new build and had not.
- **The started container's image id disagrees with the digest just pulled → reports a FAILED
  RECYCLE.** A container that started is not proof it started on the image this run obtained;
  `docker inspect --format '{{.Image}}'` against the id captured right after the pull is the one
  check that actually proves it, the same discipline `deploy/verify-image.sh` applies to its own
  probes.

**Every lock under `state/` that would block a boot is printed in full and never deleted or
judged.** `state/drain.lock` and `state/inflight/*.lock` are shown with their holder pid, host and
start time exactly as recorded, because a host-side script cannot safely decide whether a holder is
stale: `isHolderStale`'s container-aware rung (`src/lib/fs-race-safe.ts`, W1-T978) only ever answers
that question from *inside* a container, and the marker it keys on (`/.dockerenv`) is absent on the
host by construction. If a lock names a container that is already gone, the daemon reclaims it on
its own next boot — this script reads and reports, and leaves the decision there.

```sh
GH_TOKEN=<token> ./deploy/recycle-container.sh                 # recycle onto :latest
GH_TOKEN=<token> ./deploy/recycle-container.sh --tag <sha>      # a specific build instead
RMD_RECYCLE_WAIT_S=300 ./deploy/recycle-container.sh            # widen the bounded wait for workers
```

Two adjacent scripts are deliberately **not** re-implemented here, only reused: `deploy/host-update.sh`
owns reclaiming disk (`docker system`/`image`/`builder prune`) and is unrelated to *this* procedure —
run it separately when the host is tight on space — and `deploy/verify-image.sh` owns the full
toolchain probe. A successful recycle prints the command to run that probe next; the recycle itself
only proves the running container is on the image it just pulled, not that the image actually works.

Like its siblings, this is a plain bash-and-docker script, on purpose: it must keep working on a host
with no node, no `rmd` and no checkout, which rules out an `rmd` verb outright — every verb runs
`checkCliFreshness` first, which would fast-forward the very checkout the container being recycled
is bind-mounting.

#### Commissioning or replacing a target's Git author (W1-T6160)

Every commit a target's workers make carries the author in that container's `RMD_GIT_AUTHOR_NAME`
and `RMD_GIT_AUTHOR_EMAIL`. An **ordinary** recycle keeps a non-empty outgoing pair over anything
exported in your shell (W1-T3454): a live container's own value is never silently replaced by a stale
export. So exporting a new pair and recycling **cannot** fix a bad author. The explicit operation can:

```sh
# Run from the host, detached as for any recycle. The pair comes from the environment only, never argv.
export RMD_GIT_AUTHOR_NAME='<the GitHub account display name>'
export RMD_GIT_AUTHOR_EMAIL='<an email verified on that GitHub account>'
./deploy/recycle-container.sh --instance site --commission-git-author
```

- **Initial commission (fresh target).** With no container yet, add `--first-boot` exactly as for
  any first recycle. The pair is carried into the new container and booted.
- **Bad-identity replacement.** With a live container, the requested pair replaces the container's
  author. If the container's HOME already holds a different `user.name`/`user.email`, that is
  replaced too. `deploy/entrypoint.sh` treats a complete `RMD_GIT_AUTHOR_*` pair as authoritative at
  every boot, and stops with `git identity: FAILED ...` rather than booting on an author it could
  not write or read back.
- **Ordinary preservation afterwards.** The pair persists only as the two declared
  `RMD_GIT_AUTHOR_*` names on the container. Later ordinary recycles carry it across, and no
  force switch stays behind. An undeclared runtime variable still refuses the recycle as before.

**Preflight refuses before anything is touched**: no pause, pull, stop, removal or identity write.
It refuses when `--instance` is missing or repeated, or when `--container`, `--image` or
`--registry` would retarget away from the registry. It refuses when the name is undeclared or
declared twice, or when another instance shares its `container_name` or `state_dir`. It refuses when
the live container does not mount the instance's `state_dir`, or when `repos/<repo>` exists but is
not a checkout. It also refuses a partial, blank, whitespace-only or control-character pair, a name
containing `<`/`>`, a value git would trim, or an email that is not one `local@domain.tld` address.
The refusal names the input that failed, never its value.

**Verification is part of the operation.** After the ordinary graceful replacement (pause, bounded
drain, smoke, stop, rm, run, image and runtime-contract checks), the script reads the replacement's
own environment, which must carry the pair. It then runs `git var GIT_AUTHOR_IDENT` as uid
1000:1000 from the target checkout (`repos/<repo>`, else the daemon's own `remudero` tree). That
must resolve to the pair within `RMD_RECYCLE_AUTHOR_PROBE_TIMEOUT_S` (default 120s). A matching
global config is not enough. A repository-local identity or a `GIT_AUTHOR_*` variable that masks it
fails the operation, as do a failed probe and a timed-out probe. On failure the replacement is left
running for diagnosis.

**Every run ends in one receipt**, printed and appended to the target's ledger as
`recycle.git_author_commission`. It carries `target`, `container`,
`operation=commission-git-author`, `outcome=verified|refused|failed` and the `phase`. It never
carries an author value or a credential. A refusal or failure also prints a `recovery:` line:

| phase | meaning | recovery |
|---|---|---|
| `preflight`, `capture` (refused) | nothing was touched | fix the named input, re-run |
| `pull`, `drain`, `smoke` | old container untouched, still running | resolve the refusal, re-run |
| `replace` | old container may be stopped, PAUSE may remain | re-run to finish |
| `verify-env` | replacement lacks the pair | re-run with both names exported |
| `verify-identity` | probe failed, timed out, or masked | `docker logs <container>` for `git identity: FAILED`; for a local mask, `git -C <checkout> config --local --unset-all user.name` (and `user.email`) inside the container; for an environment mask, remove the variable from the image/launch; then re-run |

**What this does not certify.** Local validation and the effective-identity probe prove which author
git will write. They do not prove that GitHub maps that email to an account, or that the account is
a member of the Vercel team whose previews must accept its commits. Both are operational
prerequisites: confirm the email is verified on the intended GitHub account and that account has
Vercel team access **before** commissioning. This operation adds no token and calls no live service.

### The daemon's spawn helper: on by default, and how to turn it off (W1-T13437)

At boot the daemon starts one small helper process (`src/lib/spawn-helper.ts`). A routed child spawn forks in
the helper, so the fork does not hold the daemon's loop. The cost of a fork grows with the size of the process
that forks, and the daemon runs at 1.5 to 2 GB. Each build, repair and review that runs in its own process starts
a helper of its own for the same reason. The helpers are on unless `RMD_SPAWN_HELPER` is `off`. Any other value, or
no value, means on.

To turn it off, set `RMD_SPAWN_HELPER=off` on the daemon container and recycle it (see the section above).
`RMD_SPAWN_HELPER` is in `deploy/runtime-env-vars.sh`, so a later recycle keeps the value. To turn it on again,
remove the value or set it to `on`, and recycle. No code change is necessary.

What to watch in the ledger:

- `daemon.spawn_helper`, one row for each boot. `started: true` with the helper's `pid`, or `started: false`
  with a `reason`: `switch_off`, or `start_failed: <message>`. `value` is the switch value (`unset` when none).
- Serve's `spawn.routed` is one row per window (60 seconds), with `calls`, `helper`, `direct`, summed `sync_ms`,
  `sync_ms_max`, `window_ms`, and `commands` and `reasons` counts (16 named keys each, then `other`). Stop flushes the open window.
  A daemon-style helper still writes per call; the daemon boot summary described below remains unchanged.
- `spawn.routed`, one row a minute that counts the ordinary starts through the helper: `starts`, and `by` command, git
  command and caller. A start that failed, or ran `via: direct`, has a row of its own. `via: direct` with a `reason`
  such as `helper_exited: SIGKILL` means the helper is gone and spawns fork from the daemon again. That costs
  time on the loop but no spawn fails. A request that was in flight when the helper died settles as failed
  with `helper_died_in_flight` and is never run again.
- `async_spawn_sync_ms` and `async_spawn_sync_by_caller` on `daemon.alive`: the fork time the loop still pays.

### Bringing up the console container (`remudero-serve`)

The console the fleet is actually read from — `console.remudero.com` — is a **separate container**,
`remudero-serve`, and `deploy/serve-container.sh` is its launch config. Until that script existed
the container had been launched by hand and its shape survived only in `docker inspect`, one
`docker rm` away from being lost; the only written trace was a doc comment in `resolveServeHosts`
that names the container as a thing that exists.

```sh
./deploy/serve-container.sh                 # create it (refuses if one already exists)
./deploy/serve-container.sh --replace       # stop + rm the existing one first
./deploy/serve-container.sh --dry-run       # print the docker run, change nothing
TAG=<sha> ./deploy/serve-container.sh       # pin a build instead of :latest
```

**Two parts of the shape are not discoverable from the flags, and each one produces a console that
starts cleanly and answers nobody.**

*The wildcard bind takes two things typed together: the env var permits it, the flag selects it.*
`assertBindableHost` (`src/lib/serve.ts`, W1-T915) refuses `0.0.0.0` outright unless
`RMD_SERVE_NETWORK=container` is set — and setting that variable does not itself choose the
wildcard. With it set and no `--host`, `resolveServeHosts` still returns loopback, because the
default is unchanged containerised or not ("exposure must be typed, never inherited"). So the
container carries **both** `-e RMD_SERVE_NETWORK=container` **and** `--host 0.0.0.0`, and a launch
with only one of the two either refuses at boot or binds loopback and is unreachable. Loopback is
the wrong bind here for a reason that has nothing to do with trust: a sibling container reaches
this one over its address *inside* the container network namespace, never over its loopback.

*The container must sit on `rmd-net`, because the tunnel resolves it by name.* cloudflared's
ingress rule for the public hostname points at `http://remudero-serve:4317` — a **name**, answered
by Docker's embedded DNS, which only resolves for containers sharing a user-defined network. A
console on the default bridge has an address and no name: the tunnel fails to resolve it and the
public hostname 502s while the container looks healthy from the host. That is also why nothing
publishes a port — `-p` is not how the console is reached, and adding one would put a
bearer-token-guarded write surface on every network the *host* joins, which is exactly what
W1-T915's refusal exists to prevent.

**Why it is a separate container and not a second process in the daemon.** The daemon container
restarts itself constantly by design: `deploy/entrypoint.sh` relaunches on exit code 75 (freshness)
in-container so docker's restart budget is not spent. Measured from the live container's log on
2026-08-22: **25 freshness restarts that day and 25 the day before**, median gap ~39 minutes and
the shortest 3. A serve process sharing that container would die on every one of them — the console
down several dozen times a day, and down permanently whenever a restart wedges, which is precisely
when the board is the thing you need. The two containers also carry different restart policies on
purpose: `unless-stopped` for the console, `on-failure:5` for the daemon.

**What the script refuses, and why each refusal is there.** It will not run from inside the image;
it will not create `rmd-net` for you (a silently-created network gets the right name and leaves the
tunnel on the old one — a console that resolves nothing, reported as success); it refuses a state
mount that disagrees with the running daemon's, because a console pointed at a different tree
renders a different fleet and reports no error at all; it refuses when no `GH_TOKEN` is available
in the shell or capturable from the daemon container, because a console without one starts and then
fails every read, which reads as "GitHub is down"; and it never replaces an existing console
without `--replace`, since re-running a script to check something should not take down the surface
you are checking from.

`GH_TOKEN` is passed to `docker run` **by name** (`-e GH_TOKEN`, not `-e GH_TOKEN=<value>`), so the
value never lands in the process table where any user on the host can read it with `ps`. The script
matches the startup banner to prove the bind and never echoes it, because that banner carries the
read token in the URL — the rotation rule above applies to a terminal transcript exactly as it
applies to a log file.

**Afterwards, check the three things that decide reachability**, all of which the script checks
itself and prints: the container is running, it is attached to `rmd-net`, and the log carries
`listening on http://0.0.0.0:4317`. If cloudflared is not on `rmd-net` the script warns rather than
fixing it — `docker network connect rmd-net cloudflared` is the repair.

**A cold console can take minutes to answer its first request, and that is not the container being
broken.** Measured 2026-08-22 against a freshly started `remudero-serve`: the process was executing
`gh api repos/<owner>/<repo>/commits/<branch>/status` serially across the repo's 85 `run-*`
branches, and while it did, even a trivial route did not answer and further requests simply queued
behind it. TCP connects succeed throughout, so the container looks up and the page looks hung. Read
`docker exec remudero-serve ps -eo etime,args` before concluding the console is down: if it is
walking branch statuses, it is working, slowly.

#### Commissioning the signed GitHub event wake

`POST /v1/hooks/github` only shortens discovery latency. It writes one coalesced wake marker for
the daemon's existing full sweep; it does not trust the payload as queue state, post a review, fix
a branch, arm or merge a PR, or bypass an operator merge hold. The 60-second poll remains the
recovery path. With no secret mounted, the route deliberately returns
`503 {"error":"webhook_not_configured"}` and the rest of the console behaves unchanged.

Create one host-only secret file as the same uid that launches the container, then replace only
`remudero-serve` with that file mounted read-only:

```sh
WEBHOOK_SECRET_DIR="${HOME}/.config/remudero"
WEBHOOK_SECRET_PATH="${WEBHOOK_SECRET_DIR}/github-webhook-secret"
install -d -m 700 "${WEBHOOK_SECRET_DIR}"
umask 077
openssl rand -hex 32 > "${WEBHOOK_SECRET_PATH}"
RMD_GITHUB_WEBHOOK_SECRET_PATH="${WEBHOOK_SECRET_PATH}" ./deploy/serve-container.sh --replace
docker inspect remudero-serve --format '{{range .Mounts}}{{if eq .Destination "/home/node/.rmd-github-webhook-secret"}}{{.Source}} -> {{.Destination}} rw={{.RW}}{{end}}{{end}}'
```

The inspection must show the expected source, destination, and `rw=false`. The script reports only
the file path and presence; it never prints the secret. The daemon and worker containers do not
receive this mount or `RMD_GITHUB_WEBHOOK_SECRET_FILE`.

The **remudero-fleet GitHub App's own webhook** (the App webhook) covers every repository the App is
installed on, including any repository created or onboarded later (W1-T14806). Serve routes each delivery to the daemon that owns the
payload's repository: core resolves to its own state root, and every other live instance in the
instance registry resolves to its mounted `state/`, read per delivery so a newly onboarded instance
is woken with no restart. A repository with no live daemon answers `202 {"error":"unmanaged_repository"}`
and nothing is written. Retire a repository webhook only after the App webhook shows
accepted deliveries for that repository.

In the App's settings (**Settings → Developer settings → GitHub Apps → remudero-fleet**), set its
webhook to:

- Payload URL: `https://console.remudero.com/v1/hooks/github`
- Content type: `application/json`
- Secret: the exact content of the host file
- Events (the App's **Permissions & events → Subscribe to events**): **Pull request**, **Check run**,
  **Status**, **Pull request review**, **Issue comment**, and **Workflow run**
- Active: enabled

Do not subscribe to every event. The accepted review actions are `submitted`, `edited`, and
`dismissed`; check runs and workflow runs wake only on `completed`. A `check_suite` delivery also
arrives with the Check run subscription and is answered `202 {"error":"ignored"}`. A completed
workflow run is also when the sweep lists the fold-debt and mutation-verdict artifacts (W1-T14810):
without one, it lists them only once its last listing is older than policy
`githubEventWake.artifactRecheckMs` (15 minutes).

Cloudflare Access currently protects the console root, so GitHub cannot reach this path until a
more-specific Access application exists for exactly `console.remudero.com/v1/hooks/github` with a
**Bypass** policy. Do not bypass `console.remudero.com/*` or the console root. Cloudflare's
[application-path precedence](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)
makes the more-specific path win; its
[webhook guidance](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/)
also means Access authentication and Access logging are absent on that bypassed path. GitHub's
`X-Hub-Signature-256` HMAC over the raw body is therefore the origin authentication boundary.

Verify commissioning from GitHub's **Recent deliveries**. A signed `ping` receives
`202 {"error":"ignored"}` because it is authenticated but deliberately not actionable. Redeliver
an allowlisted delivery and require `202 {"accepted":true}`; then verify both the service
acceptance and the daemon's consumption:

```sh
STATE_DIR="${RMD_STATE_DIR:-${HOME}/rmd-state2}"
grep '"step":"github.wake.accepted"' "${STATE_DIR}/state/ledger.ndjson" | tail -1
grep -E '"step":"daemon.tick"|"step":"sweep\.' "${STATE_DIR}/state/ledger.ndjson" | tail -10
test ! -e "${STATE_DIR}/state/SWEEP_WAKE_REQUESTED"
```

The first line must name the delivery id, event, action, and repository without secret material.
The marker absence is meaningful only after the daemon sweep evidence: it means the daemon
consumed the durable wake, not that the service failed to write it. GitHub does not automatically
redeliver a failed webhook, so use **Redeliver** after correcting a `401`, `403`, `413`, or `503`.

### Serve supervisor: code changes without a restart (Phase 3)

`deploy/serve-container.sh` launches the core gateway under the **serve supervisor**
(`src/lib/serve-supervisor-main.ts`, run from the image's baked `/app`). The supervisor holds port
4317. When serve finds relevant new code on main, it asks for a handoff instead of exiting:

1. the supervisor checks out main in the inactive slot (`~/rmd-serve-gens/a` or `b`) and makes its
   `node_modules` match the lockfile (reuse, hard-link, or `npm ci`) while the old generation serves;
2. it boots a standby generation and waits for its readiness probe and smoke reads;
3. it promotes the standby on the same socket, then drains the old generation.

A build that fails readiness never serves (`serve.handoff_aborted`). A promoted build that crashes is
replaced from the previous slot (`serve.handoff_rolled_back`). A cold start, or a crash replacement, has
nothing serving to protect, so its generation is promoted as soon as it listens and serves degraded until ready
(`serve.cold_start_degraded` names the unmet criteria; while it stays degraded, a
`serve.cold_start_still_degraded` row every 66 s, at most 5, carries each unmet criterion's detail,
such as the board's reason; `serve.cold_start_ready` follows); only a
generation that never listens or dies first exits (`serve.cold_start_failed`). The ledger rows are `serve.handoff_*`,
`serve.generation_*` and `serve.drain_phase`.

**Install it (once; this is the last cold restart):**

```sh
gh workflow run acr-build.yml --ref main        # an image whose /app has the supervisor
# wait for the build, then on the host:
./deploy/serve-container.sh --replace
docker exec remudero-serve ps -o pid,args -C node   # ground truth: a node .../serve-supervisor-main.ts parent
```

An image built before the supervisor still starts. It serves directly, and `docker logs` says
`this image has no serve supervisor; serving directly`.

**Turn it off:**

| scope | command | effect |
|---|---|---|
| per handoff, no restart | `touch ~/rmd-serve-gens/handoff.off` | a handoff request drains and exits 0, and docker restarts the container (the old behaviour); `rm` the file to re-enable |
| full rollback | `RMD_SERVE_SUPERVISOR=off ./deploy/serve-container.sh --replace` | today's direct `./bin/rmd serve` launch, with no gens mount |

### Scratch-disk mounts: rebuildable I/O on the local NVMe

**Why.** Measured 2026-10-01: the data disk `/mnt/rmd` (128 GB StandardSSD, about 500 IOPS) ran at
85–93% utilisation under real load, mostly small reads from worker tests and git in worktrees.
`/mnt/scratch` (440 GB local NVMe, ephemeral) ran at about 1%. `deploy/scratch-mounts.sh` binds the
**rebuildable** paths there; every launch path uses it (`serve-container.sh`, `recycle-container.sh`,
and the fleet launcher `install-host-units.sh` renders, which the watchdog converges).

| moves to `/mnt/scratch/rmd/<state dir name>/` | container path |
|---|---|
| `worktrees` | `/home/node/Remudero/worktrees` |
| `tmp` | `/home/node/Remudero/tmp` |
| `remudero-coverage` | `/home/node/Remudero/.remudero-coverage` |
| `repos-coverage` (coverage scratch beside the managed checkouts) | `/home/node/Remudero/repos/.remudero-coverage` |
| `state-trees/proof-dependency-seeds` (the reviewer's lockfile-keyed proof installs) | `/home/node/Remudero/state/proof-dependency-seeds` |
| `state-trees/daemon-slots` (the deploy slots' checkouts and their reviewer trees) | `/home/node/Remudero/state/daemon-slots` |
| `read-model` (DB files, pointer, generations) | `/home/node/rmd-scratch/read-model`, via `RMD_READ_MODEL_DB_DIR=/home/node/Remudero/state:/home/node/rmd-scratch/read-model` |
| `worker-homes` (the per-spawn `worker-home-*` HOMEs, made and reaped per spawn) | `/home/node/rmd-scratch/worker-homes`, via `RMD_WORKER_HOME_DIR=/home/node/Remudero:/home/node/rmd-scratch/worker-homes` |
| `containers/<name>/tmp` (emptied at each launch) | `/tmp` |

Each launch creates the state-side mount points (for example `repos/.remudero-coverage`) as the
fleet user first, so docker never creates one as root and a rollback leaves it writable.
`deploy/host-update.sh --print-daemon-run` prints the same binds, and a `mkdir -p` for them, when the
switch is on.

**Nothing authoritative moves.** The ledger, `repos/`, `lanes/`, the plan, `state/` files and the
read-model switch file (`state/read-model/switches.json`) stay on `/mnt/rmd`. The two `state/` trees
above are caches the nightly backup already leaves out (`STATE_BACKUP_EXCLUDED_RELPATHS`). The copy
each left on `/mnt/rmd` is emptied by the nightly `host-update.sh --reclaim-only`, before its
free-space check, once every running container that binds the state dir binds that tree from scratch. A deallocate wipes
scratch. That is safe: worktrees and tmp are per run, and the read model rebuilds itself from the
ledger on an empty directory (about 40 s of stale views). Each launch records its directories in
`<state dir>/.scratch-mounts`, and docker's `ExecStartPre` re-creates them before docker restarts any
container. The binds **ship dark**: nothing changes until `/etc/remudero/scratch-mounts.on` exists.
An unmounted or unwritable `/mnt/scratch` never blocks a launch; the launch says
`scratch mounts NOT USED — …` and runs as before.

**Turn it on (one window, together with the Phase 3 serve `--replace`).** Run as the fleet user
from a checkout of main on the host:

```sh
# 0. Read-only pre-checks
findmnt /mnt/scratch && df -h /mnt/scratch /mnt/rmd && id -u          # a mounted NVMe; uid 1000
# 1. The image (the serve supervisor needs it; src merges do not build it)
gh workflow run acr-build.yml --ref main                              # wait for it to finish
# 2. Boot-time ordering and restore (root, once): docker starts after rmd-scratch.service and
#    re-creates every recorded scratch dir first. Name every instance's state dir.
sudo RMD_STATE_DIR=/home/craigoleyagent/rmd-state2 \
  RMD_SCRATCH_STATE_DIRS="/mnt/rmd/remudero-console-state /home/craigoleyagent/rmd-site-state" \
  ./deploy/install-container-runtime-mount-order.sh --install
systemctl cat docker.service | grep -E 'rmd-scratch|ExecStartPre'   # After=, Wants=, ExecStartPre=
./deploy/install-host-units.sh || sudo ./deploy/install-host-units.sh --install   # core launcher + /usr/local/bin/rmd-scratch-mounts
for i in site console; do ./deploy/install-host-units.sh --instance "$i" || sudo ./deploy/install-host-units.sh --install --instance "$i"; done
# 3. Switch it on
sudo install -D -m 0644 /dev/null /etc/remudero/scratch-mounts.on
# 4. Daemons: each recycle waits out in-flight workers, then prints "scratch mounts on — …"
#    and "runtime contract healthy" (the contract now checks the five scratch binds too)
./deploy/recycle-container.sh --instance core
./deploy/recycle-container.sh --instance console
./deploy/recycle-container.sh --instance site
# 5. Serve, last: check the plan, then replace
./deploy/serve-container.sh --dry-run | grep -E 'scratch|rmd-scratch'
./deploy/serve-container.sh --replace
```

**Verify (ground truth, not the scripts' own report):**

```sh
for c in remudero-daemon remudero-serve remudero-console-daemon remudero-site-daemon; do
  docker inspect "$c" --format '{{.Name}}{{range .Mounts}} {{.Destination}}<-{{.Source}}{{end}}' | tr ' ' '\n' | grep -E '^/|scratch'
done
docker exec remudero-serve df -h /tmp /home/node/Remudero/worktrees /home/node/rmd-scratch/read-model   # all on the NVMe device
docker exec remudero-serve df -h /home/node/Remudero/state                                             # still the data disk
docker exec remudero-serve ./bin/rmd read-model status          # "core v1: seen N" climbs to the ledger's size within a minute
grep -c '"read_model.caught_up"' ~/rmd-state2/state/ledger.ndjson # one more row than before the replace
iostat -dx 10 3                                                  # compare the data disk's %util with the pre-check
```

**Roll back (the data on `/mnt/rmd` was never touched):**

```sh
sudo rm /etc/remudero/scratch-mounts.on
./deploy/recycle-container.sh --instance core   # then console and site
./deploy/serve-container.sh --replace
```

The read model reopens its old files under `~/rmd-state2/state/read-model` and catches up from their
checkpoints. The old worktree, tmp and coverage directories reappear as they were. `git worktree
prune` drops the entries whose scratch directories are gone. For one launch only, `RMD_SCRATCH=off`
in front of any of the three scripts does the same. The docker drop-in can stay: with no switch file,
no launch records anything new, and the restore only re-creates empty directories.

**After a deallocate** nothing is needed: `rmd-scratch.service` re-formats and mounts the NVMe, docker's
`ExecStartPre` re-creates the directories, and serve rebuilds the read model on its first tick.

#### The hot checkouts (W1-T9617): each container's own code on the NVMe too

**Why.** Memory overcommit evicts the page cache every 60–100 s, and the refaults of each container's
own code (node_modules, the bundled entries, the checkout's git objects) land on the disk it sits
on: each build daemon's `<state dir>/remudero` is on the data disk (about 500 IOPS) and serve's
`~/rmd-serve-repo` on the OS disk (about 120 IOPS, read waits of 187–549 ms measured 2026-10-15).
With its **own switch** on, `deploy/scratch-mounts.sh` adds one bind per build daemon and moves
serve's default code dir:

| moves to `/mnt/scratch/rmd/<state dir name>/` | container path |
|---|---|
| `remudero` (each build daemon's checkout, node_modules included) | `/home/node/Remudero/remudero` |
| `serve-repo` (serve's code dir; `serve-container.sh` binds it, an explicit `RMD_SERVE_REPO_DIR` still wins) | `/home/node/Remudero/remudero` in `remudero-serve` |

**The switch, both operator decisions:** the file `/etc/remudero/scratch-checkouts.on`, or
`RMD_SCRATCH_CHECKOUTS=on|off` for one run. It only adds to a scratch plan that is already on.
Off, every plan is byte-identical to before, so merging it recycles nothing.

**Cold boot.** A deallocate empties the dirs. Docker's `ExecStartPre` re-creates them (each launch
records them in `<state dir>/.scratch-mounts`), `deploy/entrypoint.sh` clones into the empty bind
and runs `npm ci`, and `recycle-container.sh` reads a recorded empty checkout as that re-clone, not
as a state dir with no checkout. The state dir must still hold `state/`. Nothing durable moves:
the ledger, lanes, plan, `state/`, the manifest and the live-edit patches stay on `/mnt/rmd`, and
the old checkouts stay where they are as the rollback.

**Host readers follow it.** The fleet launcher's tick runs `bin/rmd`, reads live edits and
fast-forwards the checkout the RUNNING container binds (`scratch_live_checkout`), so nothing moves
before the container does. While a re-clone has no `bin/rmd` yet the tick says so and skips.
`host-update.sh --reclaim-only` reclaims the checkout the next launch binds, and the janitor never
sweeps `/mnt/scratch/rmd/*/remudero` or `*/serve-repo`.

**Turn it on.** The fleet converges the units onto main by itself; confirm, then flip:

```sh
./deploy/install-host-units.sh; for i in site console; do ./deploy/install-host-units.sh --instance "$i"; done   # no DRIFTED
sudo install -D -m 0644 /dev/null /etc/remudero/scratch-checkouts.on
```

**Flipping the switch IS the recycle approval for the three build daemons.** Each watchdog tick
(every 5 min) reads W1-T6110's mount-plan drift on `/home/node/Remudero/remudero` and recycles that
daemon through `recycle-container.sh`'s pause-and-drain, under its usual holds (STOP, an hour's
back-off after a failed recycle). To choose the moment yourself, run them right after the flip:
`./deploy/recycle-container.sh --instance core` (then `console`, `site`). Each replacement's first
boot clones and installs on the NVMe before the daemon starts. Serve does not move by itself:
`./deploy/serve-container.sh --dry-run | grep serve-repo`, then `./deploy/serve-container.sh
--replace`; the console is down while its clone and install run.

**Verify, and let the fleet show the saving.** Every recycle and serve replace with the scratch
mounts on appends one `recycle.checkout_placement` row to its state dir's ledger: `placement` (scratch or state-disk), the
`checkout_disk` it sits on, `cold`, and the OUTGOING generation's `outgoing_reads` per whole disk
(cgroup `io.stat` rios/rbytes) with its `outgoing_age_s`. Rows written before the flip measure the
data-disk generation; the first rows after the next recycle measure the scratch one. Reads per
second on a disk is `rios / outgoing_age_s`, so the drop on `nvme0n1` (the data disk) and `nvme0n2`
(the OS disk) is read straight off the ledger. A cold row's rebuild time is the gap from its `ts` to
that container's first `daemon.boot` row.

```sh
rmd ledger-grep 'recycle.checkout_placement'
docker inspect remudero-daemon --format '{{range .Mounts}}{{.Destination}}<-{{.Source}} {{end}}' | tr ' ' '\n' | grep Remudero/remudero
```

**Roll back.** `sudo rm /etc/remudero/scratch-checkouts.on`, then recycle each daemon and replace
serve by hand: with the switch off the plan no longer names the checkout bind, so no drift fires
and a container keeps its scratch checkout until its next recycle. Before that recycle, check the
old copy has no tracked edits (`git -C ~/rmd-state2/remudero status --porcelain -uno`); the
recycle's shared-checkout guard refuses one that would block the boot's checkout. `RMD_SCRATCH_CHECKOUTS=off`
in front of a launch does the same for that launch only. Once no container binds a scratch checkout,
`rm -rf /mnt/scratch/rmd/<state dir name>/remudero` (or `serve-repo`) returns its space.

### Attaching a data disk to the container host

The Azure host's OS disk is 30 GB and the image store fills it. Standard practice is a separate
data disk with the image store and the fleet's state bind-mounted onto it. The procedure below is
in the order that works; the first attempt failed on two of these steps and cost most of an
afternoon.

- **The image store is `/var/lib/containerd`, not `/var/lib/docker`, and the driver tells you
  which.** `docker info --format '{{.Driver}}'` reads `overlayfs` here, and `docker info` shows
  `driver-type: io.containerd.snapshotter.v1` — under the containerd snapshotter the layers live
  under `/var/lib/containerd`. Moving `data-root` in `/etc/daemon.json` therefore achieves almost
  nothing on this host: it relocates a directory the snapshotter is not using.
- **Verify with `mountpoint`, `du --one-file-system` and `df` agreeing, before you switch
  anything.** Plain `du` descends through mounts and double-counts, so a directory that is mostly
  other filesystems reads far larger than it is; that misreading is what sent the first attempt at
  `data-root`. `mountpoint -q <path>` answers whether a path is its own mount at all, and `df`
  gives the filesystem's real numbers. Treat a disagreement between the three as "stop and find
  out", never as "pick the biggest".
- **The VM is zonal, so the disk must be created in the same zone.** `az vm show … --query zones`
  reads `["1"]` here; a disk created without `--zone 1` is refused at attach. **A refused attach
  leaves a control-plane lock that rejects a delete of the new disk for several minutes** — wait
  it out rather than retrying into the error.
- **The device is NVMe and the data disk is one character from the OS disk.** `lsblk` shows
  `nvme0n1` (30G, holding `/`) and `nvme0n2` (128G, the data disk). Partition and format
  `nvme0n2`, never `nvme0n1`, and read the size column before you type either name.
- **Every fstab line needs `nofail`, and `findmnt --verify` before you trust a reboot.** Without
  it a disk that fails to attach leaves the host unbootable rather than merely degraded. Run
  `findmnt --verify` under `sudo`: unrooted it still runs but reports `[W] cannot detect on-disk
  filesystem type (Permission denied)` for every entry, which buries any real warning.
- **Stop the daemon container before bind-mounting over its state path.** Docker resolves a bind
  mount at container start, so mounting over a path a running container already holds leaves that
  container on the old inode — it keeps reading and writing the directory you just replaced, and
  nothing reports it.
- **A shell sitting below a moved path loses `getcwd()` entirely.** Every command in that shell
  then fails with an error that names the command rather than the cause. `cd ~` fixes it; a new
  shell also works. Do not debug the command.

The live layout, for comparison when you next do this:

```sh
docker info --format '{{.Driver}}'      # overlayfs; `docker info | grep driver-type` -> containerd
lsblk -o NAME,SIZE,TYPE,MOUNTPOINT      # nvme0n1 = 30G OS, nvme0n2 = 128G data -> /mnt/rmd
mountpoint -q /var/lib/containerd       # the image store, bind-mounted onto the data disk
df -h / /mnt/rmd                        # the numbers that decide whether this was worth doing
findmnt --verify                        # run under sudo; unrooted warnings are noise, not findings
```

and the two bind mounts, as they read in `/etc/fstab`:

```
UUID=<data-disk-uuid> /mnt/rmd ext4 defaults,nofail 0 2
/mnt/rmd/containerd /var/lib/containerd none bind,nofail 0 0
/mnt/rmd/state2 /home/<user>/rmd-state2 none bind,nofail 0 0
```

### Container runtime mount ordering (the state bind mount, W1-T2856)

The 2026-09-05 reboot showed `docker.service` starting before `/mnt/rmd` and its bind mounts were
available: Docker loaded an empty root and no Remudero container was there to restart. A same-day
emergency edit installed matching `containerd.service.d`/`docker.service.d` drop-ins with
`RequiresMountsFor=/mnt/rmd /var/lib/containerd`, and a later reboot proved that runtime-root
ordering works: both mounts and containerd came up before Docker. The live Remudero state bind
mount was never added to either service's dependency set — so an auto-restarted container could
still resolve its `-v` mount against the un-mounted OS-disk directory before the real bind mount
landed. Those emergency files are also untracked machine state: a rebuilt VM or another fleet host
does not inherit them.

`deploy/install-container-runtime-mount-order.sh` closes the third path with two repository-owned
drop-ins, one per service. `containerd.service` requires only the resolved data-disk mount backing
`/var/lib/containerd` (read from the live mount table, matching the fstab layout documented above)
and `/var/lib/containerd` itself — it never opens the Remudero state mount. `docker.service`
requires the resolved Docker data root, `/var/lib/containerd`, and the explicit Remudero state
directory. The script never starts, stops, restarts or reloads either service and never runs a
container lifecycle command — the only Docker command it runs is the read-only `docker info` used
to resolve the data root, it runs no containerd client command at all, and the only systemd
command it runs is `systemctl show` (to read) and, in `--install` mode, a single
`systemctl daemon-reload` covering both drop-ins (never `systemctl restart/reload docker.service`
or `containerd.service` themselves). It writes its own files under its own names, so systemd
unions its `RequiresMountsFor=` rows with the emergency files' — neither this script nor its
output edits, merges into, or removes those other drop-ins.

**One-time host commissioning:**

```sh
RMD_STATE_DIR=/mnt/rmd/state2 sudo -E deploy/install-container-runtime-mount-order.sh --install
```

`RMD_STATE_DIR` has no default here — unlike `deploy/host-update.sh` and
`deploy/recycle-container.sh`, which fall back to `${HOME:-/root}/rmd-state` for a mount whose
absence only warns, a wrong value here would silently "protect" the wrong directory for the rest
of the host's life. An unset, relative, absent, or not-yet-mounted `RMD_STATE_DIR` is refused
before anything is written or reloaded, naming exactly what is wrong.

Before installing, running the script with no flag is the check: it compares each service's
EFFECTIVE `RequiresMountsFor` (via `systemctl show`, never the drop-in file on disk, so a stale,
one-service-only, or partial installation is caught by what systemd actually resolved) against
that service's own required paths, and names the SERVICE and every missing path without writing
or reloading anything.

**The three post-install proofs this installer records, and does not itself perform:**

1. The effective `RequiresMountsFor` lists for both `containerd.service` and `docker.service`
   (`systemctl show <service> --property=RequiresMountsFor`, or the bare
   `deploy/install-container-runtime-mount-order.sh` check run) name all required paths.
2. `systemctl show <service> --property=Requires` and `--property=After` both contain the
   generated mount units for every required path of that service (e.g. `mnt-rmd.mount`,
   `var-lib-containerd.mount`, and the state directory's own generated unit for docker.service).
3. A DELIBERATE, LATER reboot shows all three mounts active before containerd and Docker start,
   and the fleet's containers come back on the data-disk state tree rather than an empty root.

This installer does not take that reboot, and does not claim the host's Docker, containerd, or
container lifecycle was exercised by running it — proof 3 is a separate, deliberately
operator-timed action, because taking an unscheduled reboot of a live fleet host is exactly the
kind of decision this script does not make on its own.

### Container runtimes on the scratch NVMe (RMD_RUNTIME_ON_SCRATCH, opt-in)

Approved 2026-10-08. Docker's data-root moves from `/mnt/rmd/docker` to `/mnt/scratch/docker`, and
containerd's root (`/var/lib/containerd`) becomes a bind from `/mnt/scratch/containerd`, so image
pulls and layer I/O leave the IOPS-capped data disk. Nothing changes until the operator runs the
installer with `RMD_RUNTIME_ON_SCRATCH=1`. Design and evidence:
docs/forensics/install-container-runtime-mount-order.md.

**The trap.** Do NOT express the new bind as an fstab line. fstab mounts run during local-fs,
BEFORE `rmd-scratch.service` mounts the NVMe, so the bind would capture an empty directory on the
29 GB OS disk, and containerd would pull every image onto `/`. The installer instead renders
`var-lib-containerd.mount`, which runs after `rmd-scratch.service` and fails (Assert, not Condition)
unless `/mnt/scratch` is mounted. It refuses to install while fstab still mounts
`/var/lib/containerd`. A `15-remudero-scratch-runtime.conf` guard in both `docker.service.d` and
`containerd.service.d` makes each service exit before starting on an unmounted scratch.

**The window** (root on the host; drain first):

```sh
# 1. Warm copy while everything runs
sudo nice -n 19 ionice -c3 rsync -aHAX --numeric-ids /mnt/rmd/containerd/ /mnt/scratch/containerd/
sudo nice -n 19 ionice -c3 rsync -aHAX --numeric-ids /mnt/rmd/docker/ /mnt/scratch/docker/
# 2. rmd pause --instance <name> --reason <text> for core, console and site; wait for no in-flight run. Stop the three watchdog timers.
sudo systemctl stop docker.socket docker.service containerd.service
# 3. Final delta, then unmount the OLD bind (an already-mounted /var/lib/containerd would satisfy
#    the new unit and containerd would keep running from /mnt/rmd)
sudo rsync -aHAX --numeric-ids --delete /mnt/rmd/containerd/ /mnt/scratch/containerd/
sudo rsync -aHAX --numeric-ids --delete /mnt/rmd/docker/ /mnt/scratch/docker/
sudo systemctl stop var-lib-containerd.mount && ! mountpoint -q /var/lib/containerd
# 4. fstab: comment out exactly this line (the installer prints it if it is still active)
#      /mnt/rmd/containerd /var/lib/containerd none bind,nofail 0 0
sudo cp -p /etc/fstab /etc/fstab.bak-2026-10-08 && sudoedit /etc/fstab
# 5. daemon.json: it holds only data-root today; keep the backup for the rollback
sudo cp -p /etc/docker/daemon.json /etc/docker/daemon.json.bak-2026-10-08
echo '{ "data-root": "/mnt/scratch/docker" }' | sudo tee /etc/docker/daemon.json
# 6. Install (renders the unit, both guards, the rmd-scratch dirs drop-in; one daemon-reload)
sudo RMD_RUNTIME_ON_SCRATCH=1 RMD_STATE_DIR=/home/craigoleyagent/rmd-state2 \
  RMD_SCRATCH_STATE_DIRS="/mnt/rmd/remudero-console-state /home/craigoleyagent/rmd-site-state" \
  ./deploy/install-container-runtime-mount-order.sh --install
# 7. Bring them up in order, then restart the timers and rmd resume each daemon
sudo systemctl start var-lib-containerd.mount containerd.service docker.service
```

**Verify** (ground truth first, then the script's own check):

```sh
findmnt /var/lib/containerd             # SOURCE is the NVMe device with [/containerd]
docker info --format '{{.DockerRootDir}}'   # /mnt/scratch/docker
df -h / /mnt/scratch                    # / does not grow while images pull
sudo RMD_RUNTIME_ON_SCRATCH=1 RMD_STATE_DIR=/home/craigoleyagent/rmd-state2 \
  ./deploy/install-container-runtime-mount-order.sh   # exit 0 and "containerd and docker run from /mnt/scratch"
```

**Roll back** (`/mnt/rmd/docker` and `/mnt/rmd/containerd` stay untouched for at least a week):

```sh
sudo systemctl stop docker.socket docker.service containerd.service var-lib-containerd.mount
sudo ./deploy/install-container-runtime-mount-order.sh --uninstall-scratch-runtime   # refuses while the mount is active
sudo cp -p /etc/fstab.bak-2026-10-08 /etc/fstab
sudo cp -p /etc/docker/daemon.json.bak-2026-10-08 /etc/docker/daemon.json
sudo systemctl daemon-reload && sudo mount /var/lib/containerd
sudo systemctl start containerd.service docker.service
sudo RMD_STATE_DIR=/home/craigoleyagent/rmd-state2 \
  RMD_SCRATCH_STATE_DIRS="/mnt/rmd/remudero-console-state /home/craigoleyagent/rmd-site-state" \
  ./deploy/install-container-runtime-mount-order.sh --install   # re-renders 20- with /mnt/rmd/docker
```

**After a deallocate** the NVMe comes back empty. `rmd-scratch.service` formats and mounts it, its
`ExecStartPost` drop-in re-creates `/mnt/scratch/containerd`, and both services start on empty
stores. The watchdog re-pulls and recreates the daemons; serve and cloudflared rely on their own
self-heal. If the NVMe fails to mount, both services stay down and say why in the journal, rather
than filling `/`.

### Host units: the launcher, boot unit, watchdog and reaper (W1-T2877)

`deploy/install-host-units.sh` provisions everything that makes a VM a **fleet host**, as opposed to
a machine that merely has the image. Before W1-T2877 all of it was installed by hand and lived in no
tracked file, so a second instance came up without reboot survival, without crash recovery, without
a heap ceiling and without a heartbeat — and a host with no beat branch is *silent by design* in
`fleet-heartbeat-watch.yml`, so an unmonitored instance looked exactly like a monitored healthy one.

```
RMD_NODE_MAX_OLD_SPACE_MB=8192 deploy/install-host-units.sh                 # CHECK (default): reports drift, changes nothing, exit 1 if any
RMD_NODE_MAX_OLD_SPACE_MB=8192 sudo -E deploy/install-host-units.sh --install  # renders, reloads systemd, enables the timers
```

For a second daemon on the same host, do not copy the rendered unit files. Enroll it in a small
YAML registry and select it by name; the installer refuses an unknown or malformed record before it
writes a launcher or touches systemd:

```
RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml deploy/install-host-units.sh --instance example
RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml sudo -E deploy/install-host-units.sh --install --instance example
RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml deploy/recycle-container.sh --instance example
```

Each record is closed over the lifecycle values that must never drift between call sites. The values
below are anonymized public examples; live instance records belong in the private operator overlay.

```
instances:
  example:
    repo: example/remudero
    state_dir: /var/lib/remudero/example-state
    container_name: remudero-example-daemon
    service_user: remudero
    image: example.azurecr.io/remudero:latest
    max_old_space_mb: 4096
    service_name: rmd-example-fleet.service
    watchdog_service_name: rmd-example-fleet-watchdog.service
    watchdog_timer_name: rmd-example-fleet-watchdog.timer
    launcher_path: /usr/local/bin/remudero-example-relaunch.sh
    revival_log: /var/log/remudero/example-revivals.log
    gh_app_id: "EXAMPLE_APP_ID"
    gh_app_installation_id: "EXAMPLE_INSTALLATION_ID"
    gh_app_private_key_path: /var/lib/remudero/credentials/github-app.pem
    claude_dir: /var/lib/remudero/credentials/claude
    codex_dir: /var/lib/remudero/credentials/codex
    container_config_dir: /etc/remudero/container-config
```

An optional `gh_app_private_key_host_path` declares a separate readable host key file. With this
field, `gh_app_private_key_path` is its absolute container destination (for example
`/run/remudero/github-app.pem`); both installer and recycler mount the file read-only with Docker's
`--mount` syntax. Legacy records without the host field retain their existing mount resolution.
The explicit file is checked before lifecycle actions, shared with the pre-stop worker smoke,
and verified against the replacement container's actual mount source and read-only mode. A missing
or writable mount is a failed runtime contract, not successful adoption. This does not select or
change a Claude OAuth store. `RMD_GH_APP_PRIVATE_KEY_HOST_PATH` provides the same input without a
registry field.

Run `--instance` without RMD_INSTANCE_REGISTRY and it reads the checked-in `.remudero/daemon-instances.yaml`, which deliberately omits these install-host fields (`service_user`, `max_old_space_mb`, the service, watchdog and launcher names, `revival_log` and the `gh_app_*` fields) and refuses; the operator overlay `/etc/remudero/daemon-instances.yaml` supplies them.

`--instance example` renders only `rmd-example-fleet.*` and `remudero-example-relaunch.sh`; it does
not check, install, relaunch, or recycle another instance. STOP/PAUSE markers remain under that instance's
own `state_dir`, so a deliberate example stop blocks only the example revival path. The core daemon's
legacy no-`--instance` invocation still uses the existing environment defaults.

**`RMD_NODE_MAX_OLD_SPACE_MB` is required and has no default (W1-T2953).** It used to render 4096
while this host runs 8192, so an `--install` would have silently *halved* the daemon's heap — and an
undersized heap is what killed the retro rung for six days. Omitting it is now a named refusal. Set
it from the host's memory class (this host: 32 GiB / 8 vCPU → 8192); **never read it back from the
installed launcher**, which would make drift self-ratifying.

**A GREEN CHECK AND EXPLICIT OPERATOR APPROVAL ARE BOTH REQUIRED BEFORE ANY LIVE `--install`.** On
2026-09-06 check reported six of seven artifacts drifted, and `--install` looked like the remedy
while it would have DELETED four live guards — the containerd mount on the fleet and watchdog units,
Docker ordering and the `/mnt/rmd` requirement on the reaper, and `Persistent=true` on its timer.
Run check first, read every DRIFTED line, and install only once it reports clean or you have decided
each difference deliberately. This task changed no host: it repairs the renderer only, and a live
install remains gated on a green check plus explicit operator approval.

Check compares **effective directives**, not bytes: comments are documentation and differ freely
between the host and the renderer, while every directive must match exactly. Install still writes
the full text, comments included, but refuses before writing if the render would remove an installed
mount requirement, ordering dependency, persistent timer or larger heap ceiling.

Check mode is read-only, so it is safe to run at any time — an installer whose reporting mode mutates
the host cannot be run to find out whether it needs running. It reports both **missing** units and
**drifted** ones (a unit hand-edited on the host no longer matching what this repo renders).

| unit | the failure it answers |
|---|---|
| `rmd-relaunch.sh` | the canonical launcher; the invocation itself comes from `deploy/host-update.sh --print-daemon-run` |
| `rmd-fleet.service` | reboot survival — the daemon runs `--restart=on-failure:5` so a clean STOP is not undone, which also means docker will not restart it after a reboot |
| `rmd-fleet-watchdog.{service,timer}` | crash recovery — that budget is a **count, not a rate**; on 2026-09-05 six heap aborts exhausted it and the fleet sat dead for three hours |
| `rmd-reap-stray.{service,timer}` + `rmd-reap-stray-containers` | a leaked ad-hoc container spawned 158 nested daemons and held ~90% of a core |

**The watchdog tick also decides whether a RECYCLE is due (W1-T3245).** Nothing on this host ever
pulled: `rmd-relaunch.sh` reaches `docker run` with no `docker pull`, so a revival recreates from
the *cached* image — which is right during a crash loop, and means a published image can sit
unfetched. MEASURED 2026-09-09: `acr-build` published at 11:14Z, the container (revived 10:15Z)
still ran the 09-06 build, and the commit it was missing was the repair for that morning's 7h32m
outage.

**Two decisions, one tick, and only one of them is new.** A *restart* for mount-side staleness is
already the daemon's own job — it exits 75 and the entrypoint re-fetches, tens of times a day, in
seconds. A *recycle* for a new image has no other actor, because nothing inside a container can
replace the image it is running on. So on a healthy fleet the tick runs
`rmd deploy-run --image-drift-only`, which is blind to mount staleness and awake to image drift.
A core tick that puts this off, because workers run on a tree without the newest deploy code, still
runs `rmd deploy-run --serve-only`: it changes no daemon and only keeps the console on its policy and image.

It is **drift-driven, not clock-driven**: a tick with no image drift does nothing at all, and the
five-minute cadence only sets how often the question is asked. The supervisor still owns the idle
gate, the health check and the rollback, and reaches `recycle-container.sh` with its four refusals.
A daemon that is **down** still falls through to the ordinary revive from cache.

**Host-specific values are inputs, and an unresolvable one is refused rather than guessed** (exit 2).
`RMD_STATE_DIR`, `RMD_IMAGE`, `RMD_SERVICE_USER`, `RMD_NODE_MAX_OLD_SPACE_MB`, the `RMD_GH_APP_*`
trio. Note the defaults use `${VAR-default}`, *not* `${VAR:-default}`: the colon form would
substitute this host's path for an explicitly empty override, silently provisioning a second machine
against a volume it does not have. Guessing a state root is how `PAUSE` and `STOP` end up written
where nothing reads them.

**The launcher's four guards are load-bearing** and each was learned from a failure — it refuses on
`state/STOP`, refuses on an unmounted state root, is idempotent so the five-minute timer never
disturbs in-flight workers, and appends a revival record because recreating the container **resets
docker's `RestartCount`**, so without it auto-recovery hides the crash loop it is recovering from.
Check `~/rmd-revivals.log` when the fleet looks healthy but throughput is wrong: repeated revivals
there mean a daemon crash-looping under a watchdog that keeps papering over it.

This installer does **not** start or stop the daemon. Bring it up with `~/rmd-relaunch.sh`, or let
`rmd-fleet.service` do it at boot.

#### Host-unit commissioning proof

Commission only after the reviewed installer has merged, the W1-T2953 host guards are satisfied,
and the operator has approved the live step. Use the host overlay and its explicit heap size;
do not infer the desired heap from the installed launcher. From the host's managed install checkout,
these probes are read-only:

```sh
cd /home/craigoleyagent/rmd-state2/daemon-install
RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml \
  deploy/install-host-units.sh --verify --instance core
systemctl cat rmd-fleet.service rmd-fleet-watchdog.service rmd-fleet-watchdog.timer
systemctl show rmd-fleet-watchdog.timer -p ActiveState -p LastTriggerUSec -p NextElapseUSecMonotonic
journalctl -u rmd-fleet-watchdog.service -n 100 --no-pager
docker exec remudero-daemon cat /etc/rmd-build-sha
docker exec remudero-serve cat /etc/rmd-build-sha
git rev-parse HEAD origin/main
```

`--verify` inventories the rendered units, launcher and helpers: `INSTALLED`, `MISSING`, or
`DIFFERS-FROM-RENDER`, with a nonzero exit for either finding. It ignores comment-only differences.
`STRONGER` names installed mount requirements, ordering dependencies, timer persistence and heap
ceilings that the render would remove. Read `systemctl cat` too: host drop-ins can change the effective
configuration beyond the files this inventory compares. Neither a matching render nor a SHA alone
proves a live deploy decision. The inventory reports image drift as `unverified: no action`; it
does not fetch, deploy, or claim a cached remote-tracking ref is fresh.

After reviewing every difference, the additive commissioning step is:

```sh
sudo env RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml \
  deploy/install-host-units.sh --install-missing --instance core
```

`--install-missing` adds only absent rendered artifacts, refuses to overwrite any existing artifact
(including stronger ones), and reports unresolved differences with a nonzero exit. It does not
change packages, cron, state, existing helpers, or systemd activation. Preserve existing differences
for operator review; do not use the ordinary convergence `--install` as a commissioning repair.
Once the inventory has no unresolved differences and the effective unit configuration is approved,
activate the existing controller and collect the post-install commissioning proof:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now rmd-fleet-watchdog.timer
RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml \
  deploy/install-host-units.sh --verify --instance core
systemctl is-enabled rmd-fleet-watchdog.timer
systemctl is-active rmd-fleet-watchdog.timer
systemctl list-timers rmd-fleet-watchdog.timer --all --no-pager
systemctl show rmd-fleet-watchdog.service -p Result -p ExecMainStatus -p ExecMainStartTimestamp
journalctl -u rmd-fleet-watchdog.service --since '15 minutes ago' --no-pager
```

Wait for a tick and retain its timestamp and complete `deploy-run` decision from the journal; an
active timer without a last tick or a deploy decision is incomplete commissioning proof. A deferred
or failed tick needs its stated blocker resolved and another observed tick. Do not invoke
`deploy-run --dry-run` as a read-only probe: it fetches and can record decisions even in that mode.

Interpret the two restart kinds separately. A **MOUNTED-SOURCE restart** is the daemon freshness
exit and checkout fast-forward, with no image change. A **BAKED-IMAGE recycle** goes through
`deploy-run` and `recycle-container.sh` only after **VERIFIED** baked-path drift: origin/main has been
fetched, the baked SHA is known and differing, and baked paths actually changed. An unreadable SHA
or unverified comparison means **unverified: no action**, not a deploy. Publication, idle drain,
health checks, rollback and restart-rate limits still apply. Retain the supervisor's reason rather
than treating differing checkout SHAs as proof of image drift. Use no direct `docker restart` or
hand recycle outside that script process. The watchdog timer remains the single controller;
`host-update.sh --reclaim-only` remains pull-free reclamation.

#### CPU weight for SSH hand builds

The host installer defaults to `CPUWeight=30` on `user.slice`, which contains the service user's
SSH sessions. Docker's fleet scopes run under `system.slice`, normally at weight 100. The installer
uses `RMD_SESSION_CPU_WEIGHT` when set and lowers the requested weight to one below `system.slice`
if needed. A hand build yields to the fleet when both need CPU and can use the available CPU at full
speed when there is no contention. The setting is a relative weight.

Run these commands from a service-user SSH session to check the placement and weights.

```sh
systemd-cgls --no-pager
systemctl show user.slice -p CPUWeight --value
cat /sys/fs/cgroup/{user,system}.slice/cpu.weight
```

#### Serve and cloudflared self-heal (`deploy/edge-heal.sh`)

The **core** launcher (no `--instance`, or `--instance core`) runs `deploy/edge-heal.sh` from
`<state>/daemon-install` on every tick that exits 0. That covers boot, a healthy daemon, a revived
daemon and `state/STOP`; a refused tick (for example an unmounted `/mnt/rmd`) skips it. It recreates
`remudero-serve` and `cloudflared` only when they are **absent**. That is what a Docker data root on
wiped scratch looks like after an Azure deallocate. A stopped container stays with its
`unless-stopped` policy. When both containers exist, the step costs one `docker container inspect`
each.

- **Serve absent:** it runs `deploy/serve-container.sh` in create mode, with the tick's state root.
  Because the step runs after the daemon is revived, the script can read the GitHub App env from it.
- **cloudflared absent:** it runs `cloudflare/cloudflared:latest` on `rmd-net` with
  `--restart=unless-stopped`. The token file is mounted read-only and passed as
  `tunnel --no-autoupdate run --token-file /etc/cloudflared/token` (cloudflared 2025.4.0 or later),
  so the token never appears in argv, env or `docker inspect`. If the token file is missing or
  empty, it logs one `REFUSING` line and creates nothing.
- **`rmd-net` absent:** it creates the network only when no `cloudflared` exists. A new network next
  to a live tunnel would leave the tunnel on the old network.

The token file defaults to `/etc/remudero/cloudflared-token` (override:
`RMD_CLOUDFLARED_TOKEN_FILE`). The heal only stats the file. cloudflared reads it inside the
container as uid 65532 (the image's nonroot user), so a `root:root 0600` file would be unreadable
there. Create it owned by that uid, readable by nobody else on the host:

```
sudo install -d -m 0755 /etc/remudero
sudo install -m 0400 -o 65532 -g 65532 /dev/stdin /etc/remudero/cloudflared-token   # paste the token, then ^D
```

**One-off migration off the inline token.** The live `cloudflared` was created by hand with
`--token <TOKEN>` on its command line, which `docker inspect` shows. Rotate the token in Cloudflare,
write the new one to the file, then run `deploy/edge-heal.sh --migrate-cloudflared` as the service
user. It refuses without the file, pulls the image, removes the old container and recreates it in
the token-file shape. The tunnel is down for a few seconds.


### Rotating the service tokens

Covered in full just above (["The console: what it binds, and rotating its
tokens"](#the-console-what-it-binds-and-rotating-its-tokens)): token generation is
create-once/read-thereafter, so rotation is kill the bound process, delete
`~/Remudero/state/service-tokens.json`, and restart `rmd serve` to mint a fresh 0600 pair. Your
console bookmark changes every time, because the token lives in the URL. Rotate whenever a token
has been exposed — a log file, a terminal transcript, a screenshot, a chat window — treated
broadly rather than narrowly.

### First-run setup on a new machine

Prerequisites, established elsewhere in this repo but not previously collected in one place:

- The `claude` CLI installed and logged in via **subscription OAuth** (`claude login`) — never
  via `ANTHROPIC_API_KEY` (see "The billing boundary" below). `which claude` must resolve the
  real on-disk binary, not a shell function or alias (FIELD FINDING 2/3).
- The `gh` CLI installed and authenticated (`gh auth login`) with a token scoped to this repo
  (Standing rule 6: workers carry scoped PATs only, never a blanket personal token).
- `git` and a Node/npm matching this repo's toolchain on `PATH`.

Codex is optional. To add its subscription, install the pinned CLI version declared by
`deploy/Dockerfile`, authenticate with ChatGPT sign-in, and set this in
`~/.config/remudero/config.json` without removing the existing `claudeBin`:

```json
{
  "workerProviders": {
    "enabled": ["claude", "codex"],
    "reservePercent": 5,
    "capacityCacheMs": 60000
  }
}
```

Absent `workerProviders`, Remudero is Claude-only. With both enabled, each spawn reads cached live
capacity for both subscriptions, excludes an unreadable provider and any provider with a window at
or above 95% used, then uses the provider with more room in its tightest window. If neither is
eligible, the spawn is refused as `blocked_toolchain`; it never treats a missing reading as 0% used.
For Codex, the same app-server session calls `model/list` and discovers what the authenticated
account can actually run. The requested Remudero mount maps `haiku` to economy, `sonnet` to
balanced, and `opus`/`claude-opus-*` to frontier. The default preferences are Luna (with Spark as
an independently metered economy alternative), Terra, and Sol respectively. Selection filters out
models absent from the account, preserves the requested quality tier, and compares the quota bucket
for the concrete model instead of requiring every independent Codex bucket to be healthy.
`codexBin`, `codexHome`, and `codexModel` are optional overrides under `workerProviders`;
`codexModel` is a hard override and fails closed when the account does not expose it. Ordered
`codexModels.economy`, `.balanced`, and `.frontier` lists can override the defaults while retaining
live availability and headroom checks.

For the Azure daemon image, Codex is already baked in. Persist its ChatGPT login by mounting the
host Codex home at `/home/node/.codex`; `deploy/host-update.sh --print-daemon-run` and
`deploy/recycle-container.sh` use `${RMD_CODEX_DIR:-$HOME/.codex}`. Before enabling Codex in the
mounted Remudero config, authenticate that directory with a one-off interactive image invocation:

```sh
IMAGE_REF="${RMD_IMAGE_REF:-example.azurecr.io/remudero:latest}"
sudo install -d -m 700 -o 1000 -g 1000 "${RMD_CODEX_DIR:-$HOME/.codex}"
docker run --rm -it --user 1000:1000 -v "${RMD_CODEX_DIR:-$HOME/.codex}:/home/node/.codex" --entrypoint codex "$IMAGE_REF" login --device-auth
docker run --rm --user 1000:1000 -v "${RMD_CODEX_DIR:-$HOME/.codex}:/home/node/.codex" --entrypoint codex "$IMAGE_REF" login status
```

The connector removes `OPENAI_API_KEY` from the Codex process environment, so this path uses the
mounted ChatGPT subscription rather than silently switching to metered API billing.

### Azure container provider configuration

The daemon needs a separate, durable container config. Do not mount the host CLI's
`~/.config/remudero`: its `root` and executable paths can be valid on the host and wrong in the
image. Both launch paths instead use
`${RMD_CONTAINER_CONFIG_DIR:-${HOME:-/root}/.config/remudero-container}` and mount it read-write at
`/home/node/.config/remudero` only when the host directory already exists.

The following zsh-safe commissioning sequence creates that directory for the image's uid/gid,
seeds a missing config at mode 600, and updates only the container-specific paths and provider
fields. The object spreads preserve every other existing top-level and `workerProviders` field.
Set `RMD_STATE_DIR` separately to the live state volume before using either launch script; provider
commissioning does not infer or change it.

```sh
IMAGE_REF="${RMD_IMAGE_REF:-example.azurecr.io/remudero:latest}"
RMD_CLAUDE_DIR="${RMD_CLAUDE_DIR:-${HOME}/.claude}"
RMD_CODEX_DIR="${RMD_CODEX_DIR:-${HOME}/.codex}"
RMD_CONTAINER_CONFIG_DIR="${RMD_CONTAINER_CONFIG_DIR:-${HOME}/.config/remudero-container}"
CONFIG_FILE="${RMD_CONTAINER_CONFIG_DIR}/config.json"
CONFIG_SEED="$(mktemp)"
CONFIG_MOUNT="${RMD_CONTAINER_CONFIG_DIR}:/home/node/.config/remudero"
CLAUDE_MOUNT="${RMD_CLAUDE_DIR}:/home/node/.claude"
CODEX_MOUNT="${RMD_CODEX_DIR}:/home/node/.codex"
CONFIG_UPDATE='const fs=require("node:fs");const p="/home/node/.config/remudero/config.json";const c=JSON.parse(fs.readFileSync(p,"utf8"));const w=c.workerProviders??{};c.root="/home/node/Remudero";c.claudeBin="/usr/local/bin/claude";c.workerProviders={...w,enabled:[...new Set([...(w.enabled??[]),"claude","codex"])],reservePercent:w.reservePercent??5,capacityCacheMs:w.capacityCacheMs??60000,codexBin:w.codexBin??"/usr/local/bin/codex",codexHome:w.codexHome??"/home/node/.codex"};fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n",{mode:0o600});'
CONFIG_VALIDATE='const fs=require("node:fs");const p="/home/node/.config/remudero/config.json";const c=JSON.parse(fs.readFileSync(p,"utf8"));const m=fs.statSync(p).mode&0o777;if(m!==0o600||c.root!=="/home/node/Remudero"||c.claudeBin!=="/usr/local/bin/claude"||!c.workerProviders.enabled.includes("claude")||!c.workerProviders.enabled.includes("codex"))process.exit(1);fs.accessSync(c.claudeBin,fs.constants.X_OK);fs.accessSync(c.workerProviders.codexBin,fs.constants.X_OK);console.log("container config and provider binaries OK");'
sudo install -d -m 700 -o 1000 -g 1000 "${RMD_CONTAINER_CONFIG_DIR}"
printf '%s\n' '{}' > "${CONFIG_SEED}"
if [ ! -f "${CONFIG_FILE}" ]; then sudo install -m 600 -o 1000 -g 1000 "${CONFIG_SEED}" "${CONFIG_FILE}"; fi
rm -f "${CONFIG_SEED}"
sudo chown 1000:1000 "${CONFIG_FILE}"
sudo chmod 600 "${CONFIG_FILE}"
docker run --rm --user 1000:1000 -v "${CONFIG_MOUNT}" --entrypoint node "${IMAGE_REF}" -e "${CONFIG_UPDATE}"
docker run --rm --user 1000:1000 -v "${CONFIG_MOUNT}" --entrypoint node "${IMAGE_REF}" -e "${CONFIG_VALIDATE}"
docker run --rm --user 1000:1000 -v "${CLAUDE_MOUNT}" --entrypoint claude "${IMAGE_REF}" auth status
docker run --rm --user 1000:1000 -v "${CODEX_MOUNT}" --entrypoint codex "${IMAGE_REF}" login status
```

These commands use short-lived `--rm` verification containers. Configuration does not start, stop,
restart, recycle, or deploy the daemon. An absent container config directory remains the backwards-compatible
Claude-only path: both launch scripts warn and omit the mount instead of asking Docker to create it.
The operator alone decides when to use the printed launch command or recycle workflow.

### First-run host commissioning

Then, in order:

1. Clone the repo and run `npm install`.
2. Run any `rmd` command once (`rmd --help` is enough). `loadConfig()`
   (`src/lib/config.ts`) exclusive-creates `~/.config/remudero/config.json` on first touch,
   resolving the real `claude` binary via `which` and defaulting `root` to `~/Remudero` — it
   never overwrites a config that already exists, so this step is safe to repeat.
3. `rmd init [--tier <pro|max5x|max20x>]` — the headless-safe first-run tier wizard. An explicit
   `--tier` wins outright; otherwise it detects your tier from usage evidence and falls back to
   the safe `pro` default rather than blocking when no TTY is present (Standing rule 18).
4. Commission the unattended units. Each `<cmd>-plist --write` only writes the plist file;
   `launchctl load` is a deliberate, separate operator action, never automatic:
   ```sh
   rmd daemon-plist --repo <target-repo> --write
   launchctl load ~/Library/LaunchAgents/com.remudero.daemon.plist
   rmd deploy-plist --write
   launchctl load ~/Library/LaunchAgents/com.remudero.supervisor.plist
   rmd digest-plist --write
   launchctl load ~/Library/LaunchAgents/com.remudero.digest.plist
   rmd serve-plist --write
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.remudero.serve.plist
   ```
5. Verify before trusting the loaded units: `rmd daemon --repo <target-repo> --dry-run` resolves
   the target and prints the planned sequence, spawning nothing — confirm it names the repo you
   expect.

### The billing boundary: where ANTHROPIC_* stops

This fleet runs on Claude **subscription** OAuth, never `ANTHROPIC_API_KEY` billing, and the
boundary is enforced in code, not by convention (`src/lib/env.ts`, FIELD FINDING 1, MASTER-PLAN
§9). `ANTHROPIC_API_KEY` exported from an operator's login shell **takes precedence** over the
OAuth login — any process that inherits it silently bills metered API rates instead of the
subscription. `buildWorkerEnv` constructs every worker's environment from an explicit allowlist
(`PATH`/`HOME`/`TMPDIR`/`LANG`/`USER`) and **throws** if any `ANTHROPIC_*` key survives —
including one passed in explicitly — a leak fails loud at construction, never silently on an
invoice. The sole exception is the sanctioned overflow valve below, and only when it is
deliberately engaged. The same allowlist check applies to the daemon's own boot environment in
`src/lib/launchd.ts`.

**Where the boundary actually sits.** `launchd` never sources `~/.zshrc`, so a daemon loaded via
`launchctl load` is clean by construction. The risk case is a daemon started from a **dev
shell** for local testing: if that shell exports `ANTHROPIC_API_KEY` (common alongside other
CLI/SDK work), the daemon *process itself* carries the key — but with the valve OFF (the default)
every worker it spawns still gets a clean env via `buildWorkerEnv`, so the fleet stays on
subscription. Check before running a dev-shell daemon you intend to keep on subscription:
```sh
env | grep -i ^ANTHROPIC_    # nothing here ⇒ subscription guaranteed regardless of config
```

### Switching the fleet's Anthropic account (W1-T265)

Before this task, the ONLY way to move a host's fleet from one Anthropic subscription to
another was undocumented and unledgered: `claude /logout` + `/login` as the fleet user, then
moving `state/remudero-worker.keychain-db` aside by hand so the next boot re-provisioned it. It
worked because `ensureWorkerKeychain` (`src/lib/worker-home.ts`) gated provisioning on file
**existence alone** — never identity — so logging into a second subscription without also
clearing that file left every worker still spending the FIRST account while the console watched
the second, silently, with nothing anywhere comparing the two.

**As of this task, the manual file move is no longer necessary for a normal switch.** Every
worker spawn (`spawnWorker`, `src/lib/worker.ts`) now resolves the active Anthropic account
identity fresh — per spawn, never cached — from `~/.claude.json`'s `oauthAccount.accountUuid`
(falling back to `emailAddress`), and compares it against the identity the dedicated worker
keychain (`state/remudero-worker.keychain-db`) was last provisioned for, recorded in a plain-text
sidecar (`state/worker-keychain-account`, a NAME, never a credential). A mismatch — including a
store that predates this task and carries no recorded identity at all — re-provisions the
keychain from the (now-current) login item before the spawn proceeds, rather than silently
reusing the stale copy.

The procedure:

```sh
rmd down --reason "switching Anthropic account"   # graceful stop — never kill mid-task
claude /logout                                    # as the fleet user
claude /login                                      # into the NEW subscription
rmd up                                             # resume; the NEXT worker spawn re-provisions
```

`rmd down`/`rmd up` are the same verbs used for [restarting the supervised
daemon](#restarting-the-supervised-daemon) — winding the fleet down first avoids a mid-task kill
racing the credential swap. Nothing below `rmd up` requires touching
`state/remudero-worker.keychain-db` by hand; deleting it is still safe (it just forces the next
spawn's provisioning path regardless of identity) but is no longer the only lever.

**What this does NOT yet cover** (tracked as follow-on work, not part of this task): the
daemon's own boot-time keychain unlock (`daemon.worker_keychain`, logged from `src/run-task.ts`'s
`daemonBoot` call) still uses the pre-W1-T265, identity-unaware gate — it only warms the
keychain so it's unlocked before the first spawn, and every spawn re-checks identity on its own
regardless of what boot saw. So a switch is corrected by the next spawn even though the boot
ledger line itself does not yet name which account it provisioned for. Also out of scope: WHICH
account a given run should use in the first place — nothing in remudero selects an account; this
task only makes the one store that exists follow whichever account is actually logged in.

### Recovering from an expired worker credential copy (W1-T293)

Before this task, the copied OAuth token in `state/remudero-worker.keychain-db` had no expiry of
its own tracked anywhere: `ensureWorkerKeychain` gated re-provisioning on file existence (and, as
of W1-T265, account identity) only, so a SAME-account copy that simply went stale over time kept
reading as healthy and was reused forever. Recovery required a human: unlock the login keychain,
delete `state/remudero-worker.keychain-db` and `state/worker-keychain-password` by hand, and wait
for the next spawn to re-provision. Left unattended, the fleet spun on dead-credential spawns at
$0 until someone did that by hand.

**As of this task, the manual two-file deletion is no longer the recovery path.** Every spawn now
carries a third, cheap check alongside the identity gate: a small sidecar
(`state/worker-keychain-expiry`, a plain-text epoch-ms NUMBER — never a credential) records the
copied token's own `expiresAt` at the moment it was last provisioned, and a token at or within a
five-minute skew of that timestamp is treated as stale and re-provisioned from the live login item,
exactly like the absent/identity-mismatch paths already did. The reason is auditable on the
returned summary as `"credential-expired"`, distinct from `"absent"`/`"identity-changed"`/
`"skipped"`. A worker store whose sidecar is present but empty or unparseable — the shape a failed
in-process token refresh can leave behind — is treated the same as absent, never as healthy. If the
login keychain itself is locked when a recovery is attempted, the run fails closed with a named
reason (never spawns on the known-dead copy), and a login token that stays dead escalates once per
daemon boot rather than re-attempting the read on every spawn.

Manually deleting `state/remudero-worker.keychain-db` / `state/worker-keychain-password` is still a
safe escape hatch (it still forces the next spawn's provisioning path), but is no longer required
for an expired copy to heal — the next spawn does it automatically.

### Engaging the overflow valve: draining on API credits (W1-T258)

When the subscription window is exhausted and you want the fleet to keep draining on **metered
API credits**, engage the valve. It is **two-factor by design** — the key merely being present in
a shell can never bill the fleet on its own:

1. **Intent** — set `overflow: "api_key"` in `~/.config/remudero/config.json`. `validateConfig`
   refuses this unless it is paired with a `dailyCapUsd` (§9 conditional-cap guard: an uncapped
   API run is a rejected config, never a silent possibility). This is what the harness reads to
   decide whether the key may cross the boundary.
2. **Key** — export `ANTHROPIC_API_KEY` into the environment of the process that launches the
   fleet (`rmd drain`/`rmd daemon`). It travels **env → env only**: passed by value into each
   worker's env, never written to a file, never logged (only its NAME appears in a ledger line's
   `childEnvKeys`, as billing-boundary proof).

With both in place, each worker's ledger line records `billing_mode:"api"` (derived from the
worker's actual env, never guessed); the `daemon.boot` line reports `api` too. Absent *either*
factor, the run bills subscription exactly as before. The dollar figures (`budget_usd`, the
soft/hard caps) — notional under subscription — become **real money** in this mode, which is why
the `dailyCapUsd` pairing is mandatory.

**launchd plumbing note (the daemon's spawns need the key too).** A daemon supervised by
`launchd` does **not** inherit your shell — its environment is exactly the plist's
`EnvironmentVariables`, which `generateLaunchdPlist` builds as a closed `PATH`+`HOME` allowlist
and **refuses to emit any `ANTHROPIC_*` key into** (no secret is ever written to the plist file —
that would be a secret at rest in a world-readable `~/Library/LaunchAgents/*.plist`, contrary to
"the key arrives via environment only"). So for **overnight draining on credits** you have two
honest choices:

- **(Recommended, env-only)** Run the daemon *not* under `launchd` but from a persistent session
  (a `tmux`/`screen` window, or a wrapper) that has `ANTHROPIC_API_KEY` exported and
  `overflow:"api_key"` configured. The key stays in process memory, never on disk.
- **(Key-at-rest tradeoff)** Add `ANTHROPIC_API_KEY` to the launchd unit's `EnvironmentVariables`
  by hand after generating the plist. This keeps `launchd` KeepAlive supervision but writes the
  secret into the plist file — tighten its permissions (`chmod 600`) and know you have accepted a
  secret at rest. The generator will never do this for you.

A durable third path — a launchd wrapper that sources the key from a `600` file or the login
keychain and execs `rmd daemon` with it exported (KeepAlive supervision *and* no plist secret) —
is the intended follow-up; until it lands, prefer the env-only session above.

### Expedited work

A task moves to the front of the dispatch order when its `expedite` field is a non-blank string (that text is the reason), or when its origin starts with `operator-ruling#` (reason: `operator ruling`). A blank or non-string `expedite` declares none.

Expedited tasks in flight are capped at `max(1, lanes - 1)`, a share rule stated as lanes - 1 with a one-lane floor, so the ordinary queue always keeps a lane. Expedited tasks past the cap sit out that pass and stay eligible for a later one.

Each expedited start writes one `dispatch.expedited` ledger row carrying its reason and lane share. Nothing decides on that row. The dispatch lane is a count share of lanes, not a weight: there is no numeric expedite weight in the code. The lane was set by the operator ruling of 2026-11-24 ("Expedite lane"), which `src/lib/drain.ts` cites by its ruling date and name.

**W1-T14360 is the deploy freshness fast path, not the dispatch lane.** When a pending commit's task declares an `expedite`, the freshness restart's minimum-lifetime hold is passed only if the pressure is already over its limit; at or under the limit the hold stands. The fast path never changes which task dispatches next.

### Foundry Opus cash emergency

The cash ladder normally keeps economy work on OSS-120b, nano, and Luna. GPT-6 Luna needs its
deployment at the existing Azure `cashEndpoint` and the daemon's `RMD_OPENWEIGHT_API_KEY`.
Its short and long-context reservations use Microsoft's **Global Standard** rates; verify the
deployed billing tier before treating the published row as a spend bound. A deployment 404 takes
the next Luna rung for 30 minutes.

Foundry Opus 5.5 uses a different resource endpoint: deploy it under the name
`claude-opus-5-5` after accepting the Claude Azure Marketplace offer, then supply
`RMD_FOUNDRY_CLAUDE_ENDPOINT` as the HTTPS base URL ending in
`/anthropic` and `RMD_FOUNDRY_CLAUDE_API_KEY` to the daemon environment. Keep the key out of
worker settings and repository files. The daemon launch and recycle scripts carry these two
variables by name and preserve their values across a normal container replacement. Both Claude
and Codex subscription capacity readings must
block before an eligible frontier task can divert there. The cash fallback switch must be on,
the cash provider enabled, and the task must declare only tools the cash adapter serves. A
frontier mount pinned directly to cash is still refused.

For reboot recovery, the generated host launcher reads one mode-0600 line from each of
`~/.local/share/remudero/secrets/openweight-api-key`, `foundry-claude-api-key`, and
`foundry-claude-endpoint` before starting the container. The last file contains the Foundry
`https://<resource>.services.ai.azure.com/anthropic` base URL. `RMD_CASH_SECRET_DIR` selects a
different absolute directory when rendering host units. The launcher passes only environment
variable names to Docker, so key values do not enter its command arguments or unit files. A
missing or unsafe file leaves that cash route unavailable while subscription work can boot; check
the named launcher warning and repair the file before relying on squeeze fallback.

For the second Azure account, boot also loads the optional
`~/.local/share/remudero/secrets/cash-eastus-api-key` into `RMD_CASH_EASTUS_API_KEY`.
A recycle preserves a captured container value (then a shell value), otherwise reads this durable
mode-0600 secret; an absent or unsafe file leaves only that deployment unavailable.
`RMD_CASH_EASTUS_API_KEY_PATH` overrides the host file path at boot or recycle. At boot the
file defaults to `cash-eastus-api-key` under the rendered `RMD_CASH_SECRET_DIR`.

From a machine where `az` is logged in to the subscription, create the host secrets directory if
needed (`mkdir -p ~/.local/share/remudero/secrets` on the host), then write the EastUS key directly
from Azure over SSH. This command rejects empty or multiple key lines before replacing an existing
file and prints only its mode, byte size and path:

```bash
az cognitiveservices account keys list -g synthwatch-rg -n synthwatch-foundry-eus --query key1 -o tsv | ssh remudero 'set -e; umask 077; d="$HOME/.local/share/remudero/secrets"; t="$d/.cash-eastus-api-key.tmp"; cat > "$t"; [ "$(awk "NF{n++} END{print n+0}" "$t")" = 1 ] || { rm -f "$t"; echo "refused: expected exactly one key line" >&2; exit 1; }; chmod 600 "$t"; mv "$t" "$d/cash-eastus-api-key"; stat -c "%a %s %n" "$d/cash-eastus-api-key"'
```

The watchdog converges the generated launcher after this change ships. The next relaunch or
recycle carries the key by name only, without printing its value. Verify presence in the container:

```bash
docker exec remudero-daemon sh -c 'test -n "$RMD_CASH_EASTUS_API_KEY" && echo set || echo unset'
```

Every Foundry Messages turn reserves against the same UTC-day `dailyCapUsd` as the inexpensive
cash requests **within one daemon** unless `workerProviders.fleetCashAllowancePath` names one
host-shared file for every cash instance. Opus has an additional $5 ordinary and $10 squeeze-day limit; automatic routing
uses it only on squeeze days. The live caps, read from the Azure host's config on 2026-11-23, are
`dailyCapUsd: { normal: 10, squeezed: 50 }` and a shared `fleetCapUsd` of 50 in the fleet allowance file: $10
for a normal UTC day and $50 for a day the subscriptions are tapped out. A
missing endpoint/key, unsupported tool, exhausted allowance, or absent deployment leaves the
task blocked or returns a named error; it does not claim completion. After provisioning, verify
the running daemon's boot/image SHA, an actual Luna and Foundry response, and the allowance
receipt before calling either lane live.

### Per-deployment cash endpoints and keys (a second Azure account)

The cash lane normally sends every deployment to the one configured `workerProviders.cashEndpoint`
(falling back to the deprecated `openweightEndpoint`, W1-T3607) with the one daemon key
`RMD_OPENWEIGHT_API_KEY`. `workerProviders.cashDeploymentEndpoints` is an optional map, keyed by
deployment id, from a deployment to its OWN `{endpoint, keyEnv}` — for a deployment that lives on a
**second** Azure account rather than the default one. A deployment this map does not name is
byte-identical to a host with no map at all: every cash endpoint reader (the chat and Responses
transport, both web_search readers, the replay-harness pin, and the cash model catalog) resolves
through the one per-deployment resolver, so adding a mapped entry changes nothing for every other
deployment.

```json
"workerProviders": {
  "cashEndpoint": "https://<default-account>.openai.azure.com/",
  "cashDeploymentEndpoints": {
    "gpt-6.1-terra": {
      "endpoint": "https://synthwatch-foundry-eus.cognitiveservices.azure.com/",
      "keyEnv": "RMD_CASH_EASTUS_API_KEY"
    }
  }
}
```

**Refusal rules, checked at config load (named, not silent):**

- `keyEnv` must be `RMD_OPENWEIGHT_API_KEY` (the default) or match the cash-key shape
  `RMD_CASH_<NAME>_API_KEY` — a config-named env var is a way to send ANY daemon secret to a URL, so
  an arbitrary name (e.g. `HOME`, `GH_TOKEN`) is refused rather than trusted.
- `endpoint` must be `https` on an Azure Cognitive Services or Azure OpenAI host (the same host
  shape `unbilledAzureOpenAi429Policy` already checks) — a non-Azure or non-TLS endpoint is refused.
- A mapped deployment whose own `keyEnv` is **unset** in the daemon environment is NOT READY: it
  never falls back to the default key, which bills a different account. The spawn refuses by name
  (`CashDeploymentNotReadyError`) before any request is made.
- The key VALUE never enters a ledger row, a log line, an error message, or a worker environment —
  only the `keyEnv` NAME ever appears in any of those.

**Edit this host's config only AFTER this change is deployed on the daemon** — an unknown config
field before then is not a supported state. Through the container's mounted config directory,
keeping the file's mode and inode:

```bash
ssh remudero 'set -e; umask 077; f="$HOME/.config/remudero-container/config.json"; t="$f.tmp-eastus"; jq --arg e "https://synthwatch-foundry-eus.cognitiveservices.azure.com/" --arg k RMD_CASH_EASTUS_API_KEY ".workerProviders.cashDeploymentEndpoints[\"gpt-6.1-terra\"] = {endpoint: \$e, keyEnv: \$k}" "$f" > "$t"; cat "$t" > "$f"; rm -f "$t"; jq -c ".workerProviders.cashDeploymentEndpoints" "$f"'
```

Then carry the named key itself (`RMD_CASH_EASTUS_API_KEY`) into the daemon environment the same
way the existing `RMD_OPENWEIGHT_API_KEY`/`RMD_FOUNDRY_CLAUDE_API_KEY` secrets are carried (see
"Foundry Opus cash emergency" above) — never as a config field.

### Reconciling cash against the Azure bill (W1-T10858)

The fleet prices every cash request from the `OPENWEIGHT_PRICES` list price. For the Azure OpenAI
deployments (the rows with `unbilledAzureOpenAi429`) that has matched the bill. For the open-weight
deployments (DeepSeek, Kimi and the other rows without that flag) Microsoft Q&A reports bills far
above the list price on cached tokens (W1-T3695). So an open-weight arm cannot lead a cash row on its
list price alone: the deployment bake-off proposal marks it **not eligible to lead** until its newest
invoice verdict is `reconciled`, and states the verdict and its figures. Ranking and routing do not
change.

**What the reconciler does.** For one UTC day it reads the day's cash receipts from the ledger union
and an Azure Cost Management actual-cost export file, and compares per deployment and per meter
(input, cached input, output) the metered cost (tokens times the price row) with the billed cost (the
export rows for the deployment's account and meter). The account is the first host label of the
deployment's cash endpoint; the meter is matched by the model's meter-name stem
(`INVOICE_METER_STEMS` in `src/lib/cash-invoice-reconcile.ts`, else the deployment id). The noise band
is the largest divergence among the same day's Azure OpenAI deployments that carried traffic, have
export rows and have no unclassified meter. It is measured each day, never a constant. Each open-weight deployment gets one
`cash.invoice.reconciled` row:

- `reconciled`: every meter is inside the band.
- `diverged`: a meter is outside the band; the row names the meter, the metered and billed dollars,
  and the band.
- `unreconcilable`: unclassified meter, no traffic that day, not counted, no control deployment that
  day, no export rows for it, or incomplete receipts. "Not counted" means that Azure billed the
  deployment, or the day's paid requests name it, but core has no metered figure to compare. A reconciliation never sends a request to make
  traffic. A receipt is also incomplete when it adds up several requests, passes the model's
  long-context line only in total, and does not say which requests did: Azure picks that rate per
  request. Receipts written since W1-T20106 say so in `tokens.longContext`.

**What counts as metered.** A receipt exists only for a run that ended with a result, but Azure bills every request.
So the allowance file (`openweight-allowance.json`, or the fleet's shared one) keeps each day's paid requests per
deployment for 14 days, in `cashDaily`. When that total is whole, the day is metered from it, `receipts` in the row
counts requests, and `heldRequests` counts those whose cost was never reported. When a paid request in it has no token
count, for example one recorded by an instance on older code, that deployment is metered from its receipts.

**One-time setup: a daily actual-cost export.** Run this once from a session signed in to the
subscription that holds the cash accounts (it needs the `costmanagement` CLI extension and a storage
account you own):

```bash
az costmanagement export create --name rmd-daily-actual-cost --type ActualCost \
  --scope "subscriptions/<subscription-id>" \
  --storage-account-id "/subscriptions/<subscription-id>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/<storage-account>" \
  --storage-container cost-exports --storage-directory remudero \
  --timeframe MonthToDate --recurrence Daily \
  --recurrence-period from="2026-11-17T00:00:00" to="2027-11-17T00:00:00" \
  --schedule-status Active
```

Azure writes one CSV a day under `cost-exports/remudero/` in that storage account. The file needs
the columns `Date`, `ResourceId`, `MeterName` and `CostInUsd` (or `CostInBillingCurrency` with a
`BillingCurrency` of USD); a file without them is refused by name.

**Where the file lands.** Copy the newest CSV to `<state>/cost-exports/` on the daemon host (the
daemon's state directory; subdirectories are read too). The measurement cadence then reconciles the
newest `.csv` there (by modification time), once per day and file, and writes
`cash.invoice.reconcile_failed` with the reason when it cannot. It takes the newest day before today,
but never the file's own newest day: Azure writes the file in the middle of that day, so its bill is
not whole yet. A month's last day is the exception, because no later day follows it in its file. It is
taken from a file named `whole-month-<YYYYMMDD>_...csv`, which only the copy job below writes. Do not
give a file that name by hand. To run it by hand for any day:

```bash
rmd cash-reconcile --day 2026-11-16 --export <state>/cost-exports/<file>.csv
```

**Copying the file without a person.** On the fleet host, as the service account, run this once. Give the host's
managed identity the role Storage Blob Data Reader on the `cost-exports` container first.

```bash
deploy/install-cost-export-copy.sh --install --account <storage-account>
```

It adds one cron line. Four times a day the job signs in as the machine, finds the newest export and copies it to
`<state>/cost-exports/`. A file that is already there is not fetched again. In the first days of a month Azure also
rewrites the finished month. The job copies that file too, once Azure has written it a full day after the month
ended, and names it `whole-month-<last day>_...csv`. The account name stays in
`~/.config/remudero/cost-export-account` on the host, and the job's log is `~/.local/state/remudero/cost-export-copy.log`.
`deploy/install-cost-export-copy.sh --check` says whether the job is installed and current.

### The cash shadow of the ci judge and the fix-progress judge (W1-T13364)

`.remudero/mounts.yaml` has a `ci_judge` row and a `fix_progress_judge` row. Each row gives its judge
the same model, effort, turn limit and context budget as the risk judge, and names no provider, so
the judge spawns as before. Each row also has a `shadow:` mapping that names one cash deployment
(`DeepSeek-V4-Flash`). After each judgement the daemon sends the same prompt, with no tools, to that
deployment and writes one row to the instance ledger. The sweep acts only on the primary judge's
verdict. The shadow call spends inside the daily cash cap.

Read the rows in the instance ledger by step name:

- `judge_shadow.paired`: both verdicts and whether they agree (`agreement`).
- `judge_shadow.refused`: the cash provider refused the call for capacity or budget.
- `judge_shadow.unavailable`: the call failed for another reason, or its answer could not be read.

Each row names its judge in `surface` (`ci-judge` or `fix-progress`). To turn one arm off, remove the
`shadow:` mapping from its row and merge that change. Removing the whole row also turns the arm off
and returns the judge to the risk judge's cell. A day with `ci_judge.judged` rows and no
`judge_shadow` row means the arm is not on.

### The ci judge spends no call it cannot use

The ci judge (`src/lib/ci-escalation-judge.ts`) posts the `remudero/ci-judge` status once per PR
head. Two kinds of head now get their status without a model call, and so without a shadow call:

- **A full floor.** When the deterministic selector already chose a full run, the union with any
  verdict is a full run. The daemon posts `ci-judge {"add":[],"escalateFull":true}` and writes
  `ci_judge.skipped` with `reason: "floor already full"`.
- **An unchanged diff.** The daemon keys each posted verdict by the `git patch-id --verbatim` of the
  PR's diff (the diff `gh pr diff` returns, from the merge base to the head) and by the floor, in
  `state/ci-judge-verdicts.json`. A new head whose patch id and floor match the PR's last posted
  verdict, such as a rebase or a merge of main that leaves the PR's own change alone, gets that
  verdict again and `ci_judge.reused` with the `patch_id`. Line-number shifts keep the patch id;
  a change to any line of the diff, whitespace included, or a different floor gets a fresh verdict.
  When the patch id cannot be computed, the head is judged as before and its `ci_judge.judged` row
  has `patch_id: null` (with `patch_id_error` when git failed).

To turn the reuse off, create `state/CI_JUDGE_REUSE_OFF`; every changed head is then judged afresh.
The full-floor skip has no switch of its own: a full floor runs everything whatever the judge says.
`state/CI_JUDGE_OFF` still turns the whole judge off and wins over both.

### The draft rung repairs what a script can fix before it redrafts

When an inbox draft fails its lint, the draft rung (`runDraftRung` in `src/lib/inbox.ts`) first
makes one repair pass (`src/lib/draft-repair.ts`) and lints again. Only violations the repair
leaves spend a redraft. The repair changes a draft only where the violation or the checkout
decides the answer:

- **Placeholder title** (`draft-placeholder-title`): the task's own id and every `NEW-n` come out
  of the title.
- **New test path** (`draft-path-missing`, `draft-test-unplaced`): the task's one new test that is
  not the slug-named test `placeTest` computes is renamed to it, in `files:`, `design` and the
  criteria. Two such tests, or the computed test already declared, are left to a redraft.
- **Verify outside the enum** (`shard-shape`): `auto`, or `human` for a task that names a
  `.github/workflows/` path, which is the one case the draft prompt allows at `verify: human`.
- **`DECISIONS.md` or a task record at `verify: auto`** (`ruling-verify`, `rule15-filing`):
  `verify: human` only for a workflow-path task. Elsewhere `draft-human-ask-repeated` refuses
  `verify: human` too, so the remedy is a split, and that is left to a redraft.
- **The repairs `rmd approve` makes anyway**: duplicate unit-test proofs, `band_meaning: span`, and
  risk raised to high for a sizing violation. These run last, so approve's own pass over a
  repaired draft changes nothing.

A repair that would raise a check the first lint did not is dropped as a whole. A `type: manual`
task and a design with no invariant declaration still go back to the model. Each repair that
changed something writes `inbox.draft_autofixed` with `proposal_id`, `attempt`, `repaired` (one
`<fix>:<task id>` entry per change) and `remaining`, the count of blocking violations left. A
draft repaired clean is cached as a lint-clean draft is. The in-spawn evaluation that labels a
cash answer clean or not clean makes the same repair first.

To turn the repair off, create `state/DRAFT_AUTOFIX_OFF`. The rung then lints each draft as the
model wrote it, and every blocking violation spends a redraft as before. `rmd inbox-bakeoff`
reads the same file, so a bake-off replays the rung as production runs it.

### An inbox redraft carries a cited depends_on index

The first draft of a proposal carries the depends_on index of every open task in `plan/tasks.yaml`.
A redraft is a new session, so it pays for its whole prompt again. A relint retry, the escalation
after a dirty draft, and a cash resume of a relint therefore carry a cited index instead. It lists
only the tasks the failed fragment's `depends_on` names and the tasks the proposal names, and it
tells the worker to Grep `plan/tasks.yaml` for any other dependency. The relint text follows it as
before. Each `inbox.draft_synthesized` row of a redraft has `retry_index: "cited"` or `"full"`, and
its `plan_index_chars` counts the index that prompt actually carried.

To send the full index on every redraft again, create `state/DRAFT_RETRY_FULL_INDEX`. The next
draft batch reads it, and so does `rmd inbox-bakeoff`; delete the file to return to the cited index.

### One fleet cash cap across core, site, and console

The shared cash allowance is opt-in and requires a stopped-writer migration. Until it is
configured on all three daemons, each instance's local `state/openweight-allowance.json` can
authorize a separate daily cap. The shared mode uses a SQLite `BEGIN IMMEDIATE` lock next to
the JSON allowance during every reservation and settlement. If the shared file is missing,
unreadable, behind a later UTC day, or the lock cannot be acquired, it refuses a paid request. A local success does
not prove that the three containers see one host file.

1. Hold cash dispatch and stop all three cash-capable daemons for the migration window. Suspend
   their host watchdog timers first: on the current three-daemon host these are
   `rmd-fleet-watchdog.timer`, `rmd-site-fleet-watchdog.timer`, and
   `rmd-console-fleet-watchdog.timer`. Otherwise a timer can revive an old local-allowance writer
   between the snapshot and the config switch. Confirm that no cash writer remains before
   `--apply`. Record each local allowance path and its inode, UTC day, and mtime. Keep these
   source files intact, and restore the watchdog timers after all three daemons have restarted
   successfully on the shared path.
2. Run `bash deploy/migrate-fleet-cash-allowance.sh --dry-run DEST YYYY-MM-DD 25 CORE SITE CONSOLE`
   with all three local allowance paths. Inspect the combined request IDs, committed dollars,
   reserved dollars, settled dollars, and per-deployment figures. Conflicting duplicate IDs,
   corrupt sources, future dates, or a total over $25 refuse migration.
3. With all writers still stopped, run the same command with `--apply`. It creates `DEST` once
   and will not overwrite an existing shared file. It stores the $25 fleet ceiling in that file;
   each worker enforces the lower of its configured daily cap and this shared ceiling. Preserve
   the JSON receipt and source files.
4. Set `workerProviders.fleetCashAllowancePath` in the shared host config to `DEST` as mounted
   inside **each** container. From a fresh session in each container, verify that the path and
   its lock directory resolve to the same writable host mount. Confirm all three read the same
   inode, use the same `dailyCapUsd: 25`, and run the image containing the lock code before
   allowing cash dispatch again. A mixed old/new fleet must remain held.
5. After restart, use `bash deploy/migrate-fleet-cash-allowance.sh --report DEST YYYY-MM-DD 25`
   for a read-only aggregate receipt with mtime and inode read from the same open file. Prove a bounded cash request from one
   instance appears in that same file when viewed from the other two, then check the report
   before and after. This reports allowance commitments, not an Azure invoice.

The W1-T4632 `verify: human` release hold applies to the live cutover. Keep the old local
files and the pre-cutover receipt for recovery; do not reset today's allowance to zero. If a
restart or path check fails before any request reaches the shared file, restore the prior config
and local files together. Once any shared request has been made, do not point cash back at the
old local files: they omit that spend. Hold cash dispatch until an operator reconciles the shared
and local reservations; restart the daemons with cash disabled so subscription work can continue.

### MERGE HOLD ADOPTION FINDING

Evidence reconciliation for W1-T10987, observed 2026-10-29. PR #14620's merge is verified;
its initiating process and direct-versus-asynchronous merge path remain **UNKNOWN**. The
GitHub-recorded merger account is known. Loaded native effector adoption of repair #14942
remains **UNVERIFIED**. A merged repair and passing private controls do not establish which
code a running daemon loaded, or explain a historical merge.

| Source clock (UTC) | Evidence and provenance | Supported finding / limit |
| --- | --- | --- |
| 2026-10-27T01:38:01Z | GitHub #14620 issue timeline, `auto_merge_disabled` event | An earlier disable event is recorded. This is not the later scoped hold, nor evidence that auto-merge stayed disabled. |
| 2026-10-27T16:07:27.884Z | Filed W1-T10987 rationale, scoped hold engagement | Recorded task evidence; native ledger row not independently available in this worker. |
| 2026-10-27T16:20:23.647Z | Filed W1-T10987 rationale, full-review arm refusal | A recorded refusal of that arm; it does not identify another request or GitHub's eventual merge path. |
| 2026-10-27T16:22:17Z | GitHub #14620 REST pull response and timeline `merged` event | Merged as `91d2c8c292e7940c7d587279e79dc262f7e39ccd`; `merged_by` and the event actor both identify `remudero-fleet[bot]`. |
| 2026-10-27T22:38:58Z | GitHub #14942 pull response | Repair merged as `38627e6dfe6b59a8ace5f00db0c8220d4ff6c16b`, from head `cafaf19192136ad417c26a56e15319b69fd4674e`, after #14620's merge. |
| 2026-10-29T14:12:25.532Z | Filed W1-T10987 rationale, authorized #14620 release saved | Recorded completed release; not independently read back from the native ledger here. Do not repeat or reopen it. |
| Observation on 2026-10-29; enabling time UNKNOWN | GitHub #14620 REST `auto_merge` object | `enabled_by.login` is `remudero-fleet[bot]`, method `squash`. This identifies an account, not the originating process, request time or final API route. |

Public provenance: [#14620](https://github.com/craigoley/remudero/pull/14620), its
[REST pull record](https://api.github.com/repos/craigoley/remudero/pulls/14620), its
[timeline](https://api.github.com/repos/craigoley/remudero/issues/14620/timeline?per_page=100),
and [#14942](https://github.com/craigoley/remudero/pull/14942). The bounded timeline response
contained 45 entries, including the merge event as a positive control. It does not establish
the missing enable time or an exhaustive audit history. The recorded early disable and later
`auto_merge` object are retained separately rather than reconciled by inventing an enable event.
The hold/refusal/release times above come from the
[filed task record](../plan/tasks.d/W1-T10987-merge-hold-adoption-attribution.yaml).
Source timestamps retain their original precision; no worker clock is substituted for them.

The native ledger corpus is inaccessible under this worker's permission profile. Coverage of
compressed rotations, plain rotations and the live file is **NOT MEASURED**, not zero files or
zero matching events. The corpus's newest timestamp, deduplicated chronology, engage/release
positive controls and any anomalous ledger timestamps therefore remain UNKNOWN. No native
transcripts or runtime-bound adoption receipt were available to reconcile those gaps. This
finding uses bounded GitHub connector reads; it does not claim a native GitHub broker receipt.

The inspected source at `8c654c1a3cf7265719d1162ac1862ffd77c41f91` contains
`assertOperatorMergeUnheld` in `src/lib/arm-auto-merge.ts`. It requires present, untorn live
hold evidence and refuses a confirmed hold before the final write. This is source evidence,
not loaded-image evidence. A checkout SHA, Serve version, unrelated process image or source
ancestry cannot establish native daemon/effector adoption. No runtime-bound process/source
identity connecting the active native effectors to #14942 or a verified successor was obtained.

Private regression controls were inspected and exercised against that source revision:

| Control | What it establishes | What it cannot establish |
| --- | --- | --- |
| `test/automerge-hold.test.ts`: `admission withholds the final merge effect` | Four controlled await interleavings (auto, direct, queue, plan) inject a hold during admission and assert no final effect plus `hold-refused`. | Which interleaving, if any, occurred for #14620. |
| `test/security-merge-effectors.test.ts`: `refuses a hold arriving during security metadata` | Six sync/async arm, REST and enqueue cases run real adapters against a private executable shim; a metadata-time hold refuses every outward write. | Live adoption or the identity of a historical caller. |
| Same suite: `final merge fences refuse unreadable configuration and torn hold evidence` and `a late real-effector hold remains a named refusal through the` | Unavailable/torn evidence refuses; six fallback routes retain named hold refusals. | Complete native ledger coverage or historical causation. |

The focused run passed 20 tests with zero failures: the 17 controls above, the same suite's
positive control reaching all seven real outward adapters through the offline executable,
and two `test/rest-merge-fallback.test.ts` controls refusing unfenced sync/async REST ports.
These are private fixtures; no live hold or merge was exercised.

#14942's PR body separately reports an earlier private erasure control: 19 failures in 109
cases with production changes removed, versus a passing repaired run. That is an attributed
author report, not a new erasure experiment in this reconciliation. The four interleaving
controls demonstrate a guard gap separately from #14620; they do not prove that gap caused it.
The final fence also cannot cancel a merge HTTP request already sent before a hold.

A sweep request, an auto-merge enable action, GitHub's asynchronous completion and a direct
merge effect are distinct events. Neither timing near the refused arm nor the matching bot
accounts identifies the originating request. No authoritative audit evidence here selects
among those paths. If an independent path is established, do not attribute #14620 to the
repaired interleavings.

Bounded recommendation: retain historical path attribution as UNKNOWN and runtime protection
as unverified until the existing owner can supply an authorized ledger-union receipt with
per-form coverage, engage/release controls and window bounds, and a runtime-bound identity for
the active effectors. Audit/request evidence must connect an initiating request to the merge
before claiming causation. An unrecoverable caller stays UNKNOWN; do not repeatedly collect
the same evidence. This finding requires no hold toggle, merge, restart, deployment or policy
change, and grants no authority for those actions. Any newly demonstrated repair belongs in a
separate guarded task with an ownership check.

## Ops-record rewrite target trace

The original trace records repository selection at `5c7ea460bba60873f02ed29fb2d7cb86cf254363`.
W1-T18187 updates the garden trace and the holding-repository citation. The production
machine judge composes an ops snapshot and holds ops-only records. The operator rulings
below concern that judge's eligibility and rewrite behavior.

### Trace

“Own” means the repository supplied by the workspace's caller. It is public for the
production judge's `openWorkspace`, but ops for `openOpsWorkspace`. A saved `repoRoot`, a
validation `codeRoot` and the owner/repo used to open a PR serve different purposes.

| File, symbol and line | Repository decision and runtime producer |
| --- | --- |
| `src/lib/plan-destination.ts:67`, `planDestinationRepository` | Reads the host's named repository and derives its checkout, independently of enabled kinds. An empty `kinds` list still names the ops catalog for readers and existing-file writers. |
| `src/lib/plan-destination.ts:110`, `resolvePlanDestination` | For a **new** file: absent host file gives `off`; an unlisted kind gives `not_listed`; both return the caller's public repository. A listed kind gives `destination`; malformed or unreadable configuration gives `unreadable` with no repository. |
| `src/lib/plan-destination.ts:134`, `resolvePlanDestinationForTarget` | Compares the target supplied by a product lane with the instance's own identity. A different product target gives `another_repository` and keeps that target; failure to read the instance identity gives `unreadable`. |
| `src/run-task.ts:26980`, `gardenTaskDestination`, called by `daemonGardenWorkspace` at `26966` | Reads the host switch for new task files and supplies `taskCatalogs` for existing-record lookup. Only `destination` and `unreadable` set `taskDestination`. The catalog sources are supplied even when `task` is unlisted. |
| `src/run-task.ts:26492`, `gardenCheckoutAsync` | Opens a worktree of `opts.repoDir` at `origin/main`. The landing callback resolves shard catalogs before selecting a landing target. The new-file destination controls the reservation branch for task-files-only gardens. |
| `src/run-task.ts:26609`, `gardenShardCatalogs`, and `gardenLandTarget` at `26670` | Resolves records by ID through the public plan and the named ops catalog. Existing edits use their holding catalog, new files use the kind switch, and one landing call that spans two repositories is refused before staging. |
| `src/run-task.ts:26724`, `sealedTaskFileInputs`, and `gardenLandSteps` at `26806` | For an ops edit, the garden reads the base blob from the bound ops commit and passes it and the ops target into shared landing. Public edits use their public base. A standalone PR uses the destination checkout or the caller's checkout and identity. |
| `src/run-task.ts:26855`, `gardenLandInDestination` | Opens the destination checkout, checks the bound base, transfers the files and commits there. Validation reads public code via `codeRoot`, and the PR uses the destination identity. |
| `src/run-task.ts:26893`, `gardenCommitAndOpen` | Runs preflight before pushing to the selected checkout's origin. The REST PR call uses the selected owner and repository. |
| `src/run-task.ts:38196`, `productionMachineFilingJudgePorts`; `plan` at `38231` | Reads the committed public plan at `mainSha` through `loadPlanAtRefAsync` and anchors public `sourcePath` values at public `opts.repoRoot`. This loader reads the monolith **and committed shards**. It then calls `machineJudgeComposedPlan`; it does not read only the committed public monolith. The default ops producer is the named repository's pinned snapshot reader, not just an injected fixture. |
| `src/lib/machine-filing-judge.ts:885`, `machineJudgeComposedPlan`; `runMachineFilingJudge` filter at `1521` | Composes the public plan with an ok ops snapshot, removes ops-only `sourcePath` values and returns their held IDs. The production factory supplies those through `opsHeld` at `src/run-task.ts:38221`; the pass excludes them before judging or landing. A refused snapshot leaves the public plan and a refusal code. |
| `src/run-task.ts:38324`, `productionMachineFilingJudgePorts.openWorkspace`; `openOpsWorkspace` at `38333` | The first opens public `opts.repoRoot` with the garden destination switch. The second opens the named ops checkout regardless of kinds, with public validation code. Its existence does not make held ops records eligible: the production factory sets landing-group `ops.ids` to an empty set at `38243`. |
| `src/lib/machine-filing-judge.ts:858`, `machineJudgePlanSource` | An existing alternative source anchors ops records in their own checkout. The lower-level ops rewrite fixture uses it. The current production judge factory instead uses `machineJudgeComposedPlan`; these sources have different eligibility contracts. |
| `src/lib/machine-filing-judge.ts:353`, `shardRepoRoot`; landing groups at `1659` | Derives a record root from its shard `sourcePath`. Landing groups use `ports.ops().ids`: public work goes first; ops work waits for a pass without public rewrites and uses `openOpsWorkspace`. The workspace root, or explicit `writeRoot`, controls the writes at `1673`. It does not use the first ruled record to select the write workspace. |
| `src/lib/machine-filing-judge.ts:1859`, saved landing `repoRoot`; waiting at `1476`, pending at `1490` | Saves the first selected record's source root for later pin checks. Waiting carries it to pending; pending prefers that saved root, falling back to a plan record's source root. This persistence is separate from landing-group selection. A land without a URL or waiting result becomes `unlanded` at `1866`. |
| `src/lib/feedback-landing.ts:3329`, `landTaskFilesAsync`; `landingIdentitySteps` at `735` | Uses the supplied checkout root for git, and supplied `targetRepository` for identity, otherwise deriving identity from git configuration. `taskFilesLandingSteps` keys queued records by repository at `3357`–`3362`; a legacy record without an identity belongs to the non-destination queue. It does not discover a record's catalog. |
| `src/lib/sweep.ts:3604`, `taskFileRepository` | Uses `findTaskInCatalogs` per record. Public records select `publicTaskRepository`; ops records select the named destination regardless of kinds and carry a pinned shard binding. This is the existing per-record catalog selection to reuse, rather than inferring ownership from public HEAD absence. |
| `src/lib/sweep.ts:4235`, `taskFilesLandingOpts`; parked-PR `readTaskShard` at `7052`, `landTaskFiles` at `7092` | The parked-PR remedy reads through `taskFileRepository`, retains its target, checks for stale ops edits and calls `landTaskFilesAsync(target.checkoutDir, ..., taskFilesLandingOpts(target))` at `7095`. Options preserve target identity and select validation code separately. New held-task filing still has its own kind-based resolver at `7047`. |
| `src/lib/plan-pr-emitter.ts:611`, `createPlanPrRest`; `planPrReviewInvocation` at `627` | The emitter takes owner and repo from its caller and chooses no repository itself. Review invocation carries the supplied destination identity in `--repo` and uses the full URL for destination PRs. `preflightCodeRoot` at `689` selects validation code, not the PR repository. |
| `src/lib/plan-task-move.ts:388`, `movePlanTask`, write step at `502` | `planned.repository` selects public or ops repository, root, pinned parent and base branch. Those derive from the move's explicit public/ops inputs. Ops preflight receives the public code root; that does not change the selected write repository. |
| `docs/operator-guide.md:904`, holding-repository promise | Says a changed file is edited in the repository that holds it and recommends retaining the named host file with empty `kinds`. |

### Hypotheses

The fixture runs use Node's TAP reporter and `--import tsx --import ./test/setup/tmp-hygiene.ts`.
Multi-file runs use `--test-concurrency=1`. The garden fixture measures routing against private
Git origins with fake GitHub endpoints and preflight verdicts.

In the original trace, the production composition suite passed all five tests. The three
companion suites passed 20 tests together. Both runners exited 0.

- **H1 — REFUTED.** The hypothesis was that the machine judge plan port reads only the
  committed public monolith at public `repoRoot`, anchors every source there, and never sees
  an ops record. The five tests in
  `test/worker/run-task/the-machine-judge-plans-over-the-composed-catalogs-and-leaves-ops-only-r.test.ts`
  passed. In particular, `W1-T15246 criterion 3` drives the production plan port over a real
  public origin plus an injected ok ops snapshot: the ops record is present, but never
  judged or landed. Criterion 4 proves it has no `sourcePath`; the public record retains
  its anchored path. Criteria 2 and 5 cover snapshot refusal. The injected snapshot exercises
  composition; the production default producer is traced above, not measured against a
  live private catalog. Commit `33074d9bc4c5f7614f1c93e5973a327d62f2f7d4` introduced this
  composed-plan/ops-held behavior; this is local history evidence, not a GitHub merge query.
- **H2 — VERIFIED under fixture ports (W1-T18187 criteria 1–3).** With the ops repository
  named and `kinds: []`, the production garden uses catalog lookup to identify an edit to
  an ops-held shard from a public worktree. Criterion 1 verifies that the edited shard is
  pushed to the ops origin through shared landing, with no public branch or pull request.
  Criterion 2 submits both edits in one batch, observes the single-call refusal, then lands
  the edits in two passes with one push and one pull request per origin. Criterion 3 verifies
  that a new task file still goes to the public origin. The fixture uses two real Git origins
  and fakes the GitHub endpoints and preflight. [Two-origin garden fixture](../test/gardeners/two-origin-garden-proof-an-ops-held-task-record-edit-lands-in-its-holdin.test.ts)
- **H3 — REFUTED as a description of the current judge.** The first ruled record's root
  is saved for subsequent pin checks; it does not select a mixed batch's write workspace.
  `test/plan/the-machine-filing-judge-judges-ops-catalog-records.test.ts`,
  `W1-T14656 criterion 2`, exercises a composed public/ops population with an empty kinds
  list: public rewrites land first and ops rewrites use the ops workspace on a later pass.
  That fixture supplies the alternative `machineJudgePlanSource` and landing-group ports;
  it proves the lower-level mechanism, not current production ops eligibility. The H1
  production-port fixture separately proves ops records never enter that mixed landing.
  The garden fixture's mixed new/existing-path refusal is real, but is a different claim
  from a production mixed-catalog judge batch being refused and reported unlanded.
- **H4 — HOLDING-REPOSITORY PROMISE VERIFIED** by the two-origin garden fixture in
  W1-T18187 criteria 1 and 2. With `task` unlisted, the garden pushes each existing edit to
  its holding repository. Criterion 3 verifies the separate rule for a new task file, which
  still lands in public. Machine filing judge eligibility for ops-held tasks remains open
  under R1.

### OPERATOR RULING

These questions remain proposals, not recorded rulings. Each has one recommendation.

- **R1:** May the machine judge rule on ops-catalog records, or must it remain limited to
  public records? **Recommended: yes, allow ops records**, loading both catalogs with the
  catalog provenance sweep already uses. This requires an explicit change to the current
  ops-held eligibility contract, not merely adding a reader; the alternative is public
  records only, retaining the hold.
- **R2:** Under kinds-off, should an existing ops-record edit land in its holding repository
  as the guide promises, or refuse? **Recommended: land in its holding repository.** Kinds
  controls new filing, while the named catalog identifies existing records. The alternative
  is an explicit refusal, which would require narrowing the documented promise.
- **R3:** Should rewrite routing use the record catalog through `taskFileRepository`, or
  retain public-HEAD absence as its ownership test? **Recommended: use `taskFileRepository`.**
  The parked-PR remedy already carries that per-record target into landing. Public HEAD
  absence can still identify a genuinely new public path, but cannot establish ops ownership.

### Ordered follow-ups

Draft only; nothing is filed by this trace. These are the work implied by the rulings above.

1. Record R1–R3 and the eligibility boundary before changing the producer. Reuse the explicit
   ops-held distinction from W1-T15246 and the public/ops workspace separation from W1-T14656.
2. If R1 is approved, connect the production plan producer to catalog-aware judging and
   landing. Reuse sweep's `taskFileRepository` and the existing ops-workspace/code-root split;
   prove a production-produced ops record reaches that path before claiming it works.
3. If R2 and R3 are approved, route existing rewrites by catalog and keep new filing separate.
   Reuse the parked-PR remedy's bound shard read, stale-edit check, target options and
   per-repository shared landing queue. Prove empty kinds, unlisted task, task enabled,
   unreadable catalog, public edits and separate mixed-catalog passes through that producer.

Adjacent tasks, **not dependencies**: W1-T403 (owner derivation via `resolveOwnerRepo`) and
W1-T13165 (repository enrollment recon). This trace neither files work for them nor changes
their scope.
