# Unclear-message papercuts of the PR 26257 run: which command, and does the shell-wrapper parser mis-read it?

Task W1-T20806. Read-only measurement: no source or test file changes. Checkout HEAD `e5d9d5b1a7`.

## Question

PR 26257 (task W1-T20749, head `b431a0635012d6786cda31c9f4394397c6a6e8ff`) widened `CODEX_SHELL_WRAPPER_RE` to accept `-l -c` and `-ilc`. It did this to repair a recurring bash papercut with the symptom `unclear-message`. The review of run `review-PR26257-1798879690798` (finding `7436af82147b0e04f0047285c414c4dcbadce54677e2bba2ad7385b987e1b64e`) says the regression test's inputs (`/bin/bash -l -c ...`, `/bin/zsh -ilc ...`) are not shown to come from the cited runs. This note names the command each unclear-message papercut recorded and checks it against the parser.

## Evidence read

The daemon staged 472 host-ledger rows into `.rmd-evidence/W1-T20806.ledger.ndjson` (window 2026-12-26T14:14:02.858Z to 2027-01-02T14:14:02.858Z, newest row 2027-01-02T12:23:50.945Z). The rows are the runs `review-PR26257-1798879690798` and task `W1-T20749`, read with 1 live and 149 gzip sources and 0 unread archives.

Positive control: the set is not empty and it does hold the PR's run. The review run `review-PR26257-1798879690798` has 52 rows (`review.start_phases` through `followup.harvested`), including the `review.finding` row quoted above. So a zero below is a zero in a corpus that was read, not an unread one.

## (a) Each unclear-message papercut row: run_id and verbatim command

A papercut is a ledger row whose `step` is `worker.papercut` (`WORKER_PAPERCUT_STEP`, `src/lib/papercuts.ts:20`).

- Rows with `step == "worker.papercut"` in the staged evidence: **0**. The staged `byStep` census has no such step either.
- So the run `review-PR26257-1798879690798` has no papercut row, and neither has any W1-T20749 run in the window. Each unclear-message papercut row therefore **holds no command**, because there is no such row.

The row shape shows that this is not only a gap in the window. `workerPapercutRows` (`src/lib/papercuts.ts:107`) builds a row from exactly five fields: `tool`, `tool_fingerprint`, `symptom`, `task_class` and `provider`. The `symptom` is one word from `PAPERCUT_SYMPTOMS` (`src/lib/compaction.ts`), so the worker's `tried=`, `expected=` and `happened=` prose never reaches the ledger. No field of a `worker.papercut` row carries a command that was actually run. Even a row that had been written could not name one.

What the evidence does hold about the papercut:

| Row | run_id | What it says | Holds a command? |
|---|---|---|---|
| `risk_judge.decision` / `machine_judge.ruled` (2027-01-02T07:38:14.87Z) | `machine-judge:W1-T20749:9a97d102...` / `GARDEN-machine-judge-1798875385294` | The task is "a narrow fix to a worker tool problem (bash unclear-message)"; the papercut family has 11 merged and 0 declined tasks | No |
| `report.followups` (07:54:14.991Z) | `W1-T20749-1798875898383` | "the symptom is not yet characterized"; asks for the `worker.papercut` rows and the bash tool-result rows | No |
| `report.followups` (08:20:22.391Z) | `W1-T20749-1798877564855` | asks what `9f0a27c1b1` changed and what still produces the error | No |
| `review.finding` (08:51:44.383Z) | `review-PR26257-1798879690798` | the test inputs `/bin/bash -l -c ...` and `/bin/zsh -ilc ...` "are not shown to come from the cited unclear-message runs" | No: it describes the test |

The only `Bash` command lines in the window are the PR 26257 worker's own `worker.activity` rows (for example `node --test test/worker/spawn/papercut-60d145d833aa6fde.test.ts`). They are the worker running its own test, not the command a papercut complained about, so they are not used here.

**Recorded commands: none.**

## (b) Each recorded command against `CODEX_SHELL_WRAPPER_RE` and `codexCommandScript`

Because (a) records no command, there is no recorded command to run. The table below is therefore the control, not the measurement: it runs the forms the repository's own tests use, on this checkout (`node --import tsx`, calling `CODEX_SHELL_WRAPPER_RE.test` and `codexCommandScript` from `src/lib/worker-provider.ts`). None of them is a recorded papercut command.

`CODEX_SHELL_WRAPPER_RE` is `/^(?:\/(?:[^/]+\/)*|)(?:bash|sh|zsh|dash) +(?:-l +-c|-[ile]*c) +([\s\S]+)$/` (`src/lib/worker-provider.ts:3822`).

| Input (not a recorded command) | Regex result | `codexCommandScript` returns |
|---|---|---|
| `/bin/bash -l -c 'git status --short'` | true | `git status --short` |
| `/bin/zsh -ilc 'pwd'` | true | `pwd` |
| `/opt/homebrew/bin/bash -lc 'pwd && git status --short'` | true | `pwd && git status --short` |
| `bash -lc "echo $HOME"` | true | `bash -lc "echo $HOME"` (unchanged: `literalShellWord` refuses a `$` inside double quotes, as designed) |

The first two lines are the constructed inputs of `test/worker/spawn/papercut-60d145d833aa6fde.test.ts`. They already match on this checkout, as the task design says. Before `9f0a27c1b1` the regex was `-l?c`, which did not match them, so that commit did change the answer for those two forms. That shows the forms were widened. It does not show that any papercut run emitted them.

The one production call site is `observeToolCalls` (`src/lib/worker-provider.ts:3810`), which passes `codexCommandScript(item.command)` to `observeToolCall("Bash", ...)`. It only touches codex `command_execution` items. The parser runs on the codex provider's commands; the papercut rows it could affect carry `provider` but no command.

## Verdict

Verdict: the cause lies elsewhere. No unclear-message papercut row was recorded for run `review-PR26257-1798879690798` or any W1-T20749 run, and a `worker.papercut` row has no field that holds a command (`tool`, `tool_fingerprint`, `symptom`, `task_class`, `provider` only), so there is no recorded wrapper for the parser to mis-read. The cause of the papercut is not in the parser. It lies in the papercut record: the symptom is a one-word label written from the worker's own report, and the command behind it is never captured, so the fix of PR 26257 was built on inputs nobody recorded.
