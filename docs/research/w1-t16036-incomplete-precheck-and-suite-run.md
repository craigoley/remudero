# Trace the incomplete census precheck and affected-suite run

The original run's cause remains unresolved: its command, verified suite list,
capture and termination receipt are unavailable in the inspected checkout.
Current bwrap availability and a successful counts-only precheck cannot establish
why that earlier run was incomplete.

## Evidence boundary

Inspected on 2026-12-16 at approximately 15:11–15:15 UTC. Reading the worktree's
HEAD ref and common Git refs directly resolved both HEAD and locally stored
`origin/main` to `e3471d9a35c03938bfbba3eb2e22e61d7ffb8917`.
Remote freshness and hosted merge state were not established. The requested
report was absent before editing. The adjacent
[managed-worktree report](../forensics/managed-worktree-census-precheck-rerun.md)
was readable, providing a positive control for the documentation search.

The supplied task contract is the authority for this report; no W1-T16083 or
W1-T16036 record was found by enumerating `plan/tasks.d/`, and `tasks.d/` is
absent. The same enumeration found W1-T10253's record. Searches of repository
docs, plan, learnings, scripts and doctrine did not locate the original run's
receipt or output. There is no `coverage/` directory in this worktree. These
observations concern this checkout, not the host's private run archives; those
archives and the live ledger were not inspected. No absence claim about their
contents follows from this search.

## Census precheck and W1-T10253

CENSUS_PRECHECK_CAUSE: result=original run unresolved; current counts-only control exited 0 with zero changed files and no census suites run.

The current control, run before editing, was:

```sh
node scripts/census-precheck.mjs --base e3471d9a35c03938bfbba3eb2e22e61d7ffb8917 --counts-only
```

It exited 0 and printed:

```text
census-precheck: counts OK — 0 changed file(s) checked against e3471d9a35c03938bfbba3eb2e22e61d7ffb8917; census suites not run (--counts-only)
```

This is an observed counts-only result over an empty committed comparison, not
a full census measurement, a test result, or a reproduction of the original run.
The installed options are at `scripts/census-precheck.mjs:2881–2888`; the
counts-only return is at line 2943. Earlier reports' option line numbers have
drifted. The full runner separately returns 2 for unmeasured work at lines
3030–3032, after reporting violations if present.

The current execution environment is host `c59351b8549f`, Linux
`7.0.0-1017-azure`, x64, UID 1000, Node v24.23.0. Both `/usr/bin/bwrap` and
`/bin/bwrap` exist; `bwrap --version` printed `bubblewrap 0.8.0` and exited 0.
`bwrap --ro-bind / / --unshare-user -- true` exited 0 with no output. This tests
minimal namespace startup here, not the full production proof sandbox or the
historical Azure host's package installation state.

The evidence used to assess W1-T10253 is its checked-in
`plan/tasks.d/W1-T10253-the-pre-push-census-precheck-never-measures-on-the-azure-host.yaml`:

| Recorded observation | Assessment |
| --- | --- |
| October 20 rationale: missing bwrap in 50 of 52 push logs; reader-runtime refusal in 13 of 52 | Two distinct blockers were recorded. Those counts were read from the record, not remeasured from the original logs here. |
| Amendment: bwrap installed at 14:51:09; the 16:20:09 filing push still left three admitted reader suites unmeasured | The record itself supplies a post-install counterexample to treating installation as sufficient. Its expanded sample reports reader refusals in 18 of 57 logs. The sample windows differ. |
| October 21 retirement comment: bwrap is installed | This addresses the package blocker; it does not independently establish reader execution. |

Current `hooks/pre-push:243–246` delegates census suites and plan lint to CI.
Its old reader-refusal branch is no longer the current hook's execution path.
The managed-worktree report records three successful fixture pushes with zero
reader executions, alongside a separately passing 29-test calibration file.
Neither successful pushes nor that calibration result prove census qualification.
The earlier [membership calibration](census-membership-calibration.md) instead
records tsx CLI IPC `listen EPERM` before the implementation loaded, with an
outside-sandbox attempt rejected before process startup. That is a separate
startup observation, not evidence of bwrap absence or test termination.

The current author path also differs from the historical description:
`authorCensusPrecheckArgs` at `scripts/preflight-author.mjs:230–235` selects
`--counts-only` when its CI contract is confirmed, otherwise
`--skip-when-unread`. Lines 1181–1191 allow the specifically identified census
time-bound case while stopping expensive validation on other measurement errors.
Snapshot mode has another distinct unmeasured outcome:
`runSnapshotSuites` at `scripts/census-precheck.mjs:2652–2666` names selected
suites lacking a git-free reader. Without the original invocation and diagnostic,
none of these paths can be assigned as its cause.

## Affected-suite command, files and termination

AFFECTED_SUITE_RUN_CAUSE: command=original argv unavailable; verified file list=unavailable; termination evidence=unavailable; cause=unresolved.

The original run's SHA, cwd, selected arm, expanded argv, file verification,
start/end times, process exit, signal and capture-completeness flag are unknown.
No surviving output or runner exit marker was supplied. Thus there is no basis
to call it a timeout, OOM kill, sandbox refusal, assertion failure, or successful
subset run. An incomplete-output description alone cannot identify which occurred.

The installed production path provides a trace to the evidence that would settle
the question, rather than a reconstructed command presented as an observation:

| Stage | Installed producer and required evidence |
| --- | --- |
| Selection | `scripts/preflight-author.mjs:1111–1124` selects narrow, floor or full fallback and stores `receipt.suites`. `verifiedSuites` at lines 270–277 deduplicates, sorts and checks each path is a real test file inside the root. The original list is unavailable; it is not an empty list. |
| Capacity | Lines 1360–1406 can select a smaller subset or record NOT RUN. `receipt.tiered.planned`, `receipt.tiered.ran`, `receipt.partial` and `affectedTestsNotRunReason` distinguish these outcomes. |
| Invocation | Lines 1420–1430 construct Node `--test --test-reporter=tap`, optional duration reporting, tsx, tmp hygiene and the actual `ranSuites`, then apply bounded arguments, the completion judge, test runner, worker grant and low priority wrapper. This is the command construction, not recovered original argv. |
| Capture | `runStep` at lines 938–955 supplies actual executable, argv, cwd and environment to `captureStepSync`. Diagnostics under `coverage/rmd-author-*/` include `<step>.stdout.log`, `<step>.stderr.log`, `<step>.native-result.json`, progress and final `receipt.json`. The step may be `affected-tests-subset`. |
| Exit | `scripts/lib/author-step-capture.mjs:120–176` waits for child `close`, records status/signal, errors, timestamps, output completeness and process-group closure. Timeout, interrupted capture and parent loss have separate error codes. The default four-hour backstop at line 9 is a bound, not evidence it fired. |
| Verdict | `scripts/preflight-author.mjs:1436–1439` requires both `completeTestResult(tests)` and a complete per-suite judge. Lines 973–989 save step metadata and diagnostic paths; lines 1532–1533 save the final receipt. |

Recover the original runner invocation/exit record together with those captures,
the original checkout identity and the selection receipt. Verify every named file
with `ls -l` in that tree before treating a summary as covering it. Compare the
full command and planned versus executed lists; do not substitute today's
membership list. If no native receipt exists, an external runner's exit marker
can establish termination, but a reporter's last `duration_ms` cannot.

## Disposition

NO_SUMMARY_DISPOSITION: no test result when output lacks a `# tests` summary.

A stream of passing assertions, an exit-zero claim or fewer observed failures
cannot replace the summary. Require `# tests`, `# pass` and `# fail` on both sides
before comparing failure sets, and first verify the actual input files. The
installed `completeTestResult` at lines 279–283 also requires exit 0, no signal or
error, complete output, positive test/pass counts and zero failures. Even that
outer summary needs the per-suite completion judge. No original-run pass/fail
count is inferred in this report.

## Retrieval for W1-T16083-1797433540562

Retrieved on 2026-12-18 from checkout HEAD
`e3410070517272a9bab843a9ccf76462b29d9b38`, equal to the locally stored
`origin/main` (behind-count 0). This section records retrieval only, not cause.
It supplies the evidence boundary for W1-T52 (terminal-cause triage of incomplete
runs) and W1-T71 (run receipt). No original-run pass/fail count is asserted.

TASK_RECORD: UNAVAILABLE — the local history search recovered the research note, not the original task record.

Commands and results:

```sh
git log --all -S'W1-T16083' --oneline
```

The complete search returned these two hits:

```text
1a6e15edb2 feat: trace the incomplete census precheck and affected-suite run (W1-T16083) (#22529)
d2d8bcab3c chore(checkpoint): yield at container recycle
```

The first hit's source is commit
`1a6e15edb266c8da338bd8f024b9b4b7be6d3fd8`,
`docs/research/w1-t16036-incomplete-precheck-and-suite-run.md:18–20`:

```text
The supplied task contract is the authority for this report; no W1-T16083 or
W1-T16036 record was found by enumerating `plan/tasks.d/`, and `tasks.d/` is
absent. The same enumeration found W1-T10253's record. Searches of repository
```

`git show origin/main:plan/tasks.yaml | rg -n 'W1-T16083|W1-T10253'`
returned no matches. A separate read of that blob's first 18 lines confirmed
the plan file was readable. The ignore-disabled search
`rg -n --hidden --no-ignore -g '*.yaml' 'W1-T17370|W1-T16083|W1-T10253' plan`
found neither retrieval task nor original task; its positive control was
`plan/tasks.d/W1-T10253-the-pre-push-census-precheck-never-measures-on-the-azure-host.yaml:1`:
`- id: W1-T10253`. `git grep -n 'W1-T16083' 1a6e15edb2 -- plan`
and the same command at `d2d8bcab3c` both returned no matches. These searches
cover available local refs, not inaccessible host catalogs or remote freshness.

RECEIPT_RETRIEVAL: UNAVAILABLE — the operator ledger is denied by the active permission profile, and the named run worktree is absent.

`docs/operator-guide.md:305–312` identifies the ledger as
`<config.root>/state/ledger.ndjson`, defaulting to
`~/Remudero/state/ledger.ndjson`. The session's supplied permission instructions
state verbatim:

```text
The active permission profile denies reading these paths/globs. Do not request escalation or additional permissions to read them; these denials are policy restrictions.
- path `/home/node/Remudero/state`
```

This is a declared access restriction, not output from a ledger search. No ledger
read was attempted, no alternate route or wider access was requested, and no
claim about ledger contents follows. Searches for
`W1-T16083-1797433540562` and head
`e3471d9a35c03938bfbba3eb2e22e61d7ffb8917` in the ledger union could therefore
not execute; matching row numbers and step names remain unavailable.

The read-only command
`ls -ld /home/node/Remudero/worktrees/run-W1-T16083-1797433540562 /home/node/Remudero/worktrees/run-W1-T16083-1797433540562/coverage coverage`
returned:

```text
ls: cannot access '/home/node/Remudero/worktrees/run-W1-T16083-1797433540562': No such file or directory
ls: cannot access '/home/node/Remudero/worktrees/run-W1-T16083-1797433540562/coverage': No such file or directory
ls: cannot access 'coverage': No such file or directory
```

`git worktree list --porcelain` listed this retrieval checkout but no worktree
for the original run. Thus no `coverage/rmd-author-*` directories, `receipt.json`
or step logs could be listed by name and size at that run path. An additional
checkout search,
`rg --files --hidden --no-ignore -g '!node_modules' -g '!.git' -g '*native-result.json' -g 'receipt.json' -g '*.stdout.log' -g '*.stderr.log'`,
returned no files. This does not establish absence from private host archives.
The original run's worktree and coverage directories were not modified, moved
or deleted.

INVOCATION_RETRIEVAL: UNAVAILABLE — no captured native-result.json or readable ledger step row for W1-T16083-1797433540562 was recovered.

The sources and searches are those recorded above: the original worktree is
absent, the checkout capture search returned no files, and ledger reads are
prohibited. There is no captured argv to quote with a source path and line.
No invocation is inferred from `scripts/preflight-author.mjs` or current command
construction. The original invocation, capture and termination receipt remain
unresolved evidence for W1-T52 and W1-T71; these retrieval outcomes identify no
terminal cause.

## Follow-up retrieval for W1-T17370-1797616237682

Retrieved on 2026-12-24 from checkout HEAD
`25a07f91f5162def3f62d42ba76c965c57422e1d`. This section records retrieval
only, not cause, for the W1-T17370 run; it asserts no pass/fail count and
cross-references W1-T52 (terminal-cause triage of incomplete runs) and W1-T71
(run receipt). The W1-T16083 section above is unchanged.

TASK_RECORD_W1-T17370: FOUND in `craigoley/remudero-ops`, path
`plan/tasks.d/W1-T17370-retrieve-the-incomplete-run-s-task-record-receipt-and-invocation-into-th.yaml`
at pinned `origin/main` revision `9753dd687981c0d27b6a72feb3abb47e070ffcd7`
(committed 2026-12-24T08:45:43Z), record blob
`b64dfe1ce156feb00f6dd6634424a5ab0b1515b2`, read with
`git -C /home/node/Remudero/repos/remudero-ops show 9753dd687981c0d27b6a72feb3abb47e070ffcd7:<path>`.
Its first line is `- id: W1-T17370`; its title is "Retrieve the incomplete
run's task record, receipt and invocation into the existing precheck research
note, with named UNAVAILABLE fallbacks"; `status: merged`. The ref is the local
cached `origin/main` of the ops catalog; its live remote freshness was not
checked. The merge is PR #22787 in this repository (found by
`git log origin/main -S'W1-T17370' --oneline -- docs plan`, hit
`679962c1e3`). The ops tree has exactly one `plan/tasks.d` path containing
`W1-T17370`.

RECEIPT_RETRIEVAL_W1-T17370-1797616237682: UNAVAILABLE — the run's worktree is
absent and the operator ledger was not read, because this task forbids reading
the operator state directory.

Searches actually run:

```sh
ls -ld /home/node/Remudero/worktrees/run-W1-T17370-1797616237682 /home/node/Remudero/worktrees/run-W1-T17370-1797616237682/coverage coverage
git worktree list --porcelain | grep -c T17370
```

Both `ls` paths under the run worktree returned `No such file or directory`, as
did `coverage` in this checkout; the worktree count was 0. No
`coverage/rmd-author-*` receipt or step log could be listed. This does not
establish absence from private host archives or from the ledger; no ledger
search for `W1-T17370-1797616237682` was made and no row numbers are claimed.
No receipt is inferred from the W1-T16083 section.

INVOCATION_RETRIEVAL_W1-T17370-1797616237682: UNAVAILABLE — no captured
`native-result.json` or readable ledger step row for W1-T17370-1797616237682
was recovered.

The only searches are those above (absent worktree, no coverage directory) plus
the unread ledger. There is no captured argv to quote with a source path and
line, and none is inferred from the W1-T16083 section or from current
construction code such as `scripts/preflight-author.mjs`. The invocation,
capture and termination receipt remain unresolved evidence for W1-T52 and
W1-T71.
