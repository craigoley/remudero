# Where non-passing proof records lose argv and stderr

The failure formatter preserves the proof command and arguments, but only a bounded output tail; successful child execution drops stderr before classification, and some non-passing classifications omit the excerpt from the verdict entirely.

Source snapshot: `13cf897a01f2a95c1c34ae134c6093230db0c6db`. All file:line references below
refer to this commit. Cached `origin/main` was `c6b001e22460ec4c8f0df0a032db38e302eb26a1`
(checkout behind by one commit); `src/lib/review.ts` and `src/lib/proofExecutor.ts` were
identical between those trees. The note did not exist on that main ref, so none of its four
acceptance phrase checks already passed. These are source findings, not live-ledger or
deployment measurements.

## Duplicated bounds: PROOF_FAILURE_EXCERPT_CHARS

| Copy | Line limit | Character limit | Consumer |
| --- | --- | --- | --- |
| `src/lib/proofExecutor.ts` | `FAILURE_TAIL_MAX_LINES = 40`, line 12 | `FAILURE_TAIL_MAX_CHARS = 3000`, line 14 | Defaults of `formatTail`, lines 47–51 |
| `src/lib/review.ts` | `PROOF_FAILURE_EXCERPT_LINES = 40`, line 4575 | `PROOF_FAILURE_EXCERPT_CHARS = 3000`, line 4576 | Explicit arguments from `proofFailureTail`, lines 4581–4582 |

The review path uses the second pair, not the defaults of `formatTail`. Changing only the
executor constants would leave review excerpts at the old bounds. Both pairs currently agree.

`formatTail` (`src/lib/proofExecutor.ts:53–65`) joins **stdout then stderr**, redacts the
combined text, trims line ends, and removes blank lines. It then:

1. Selects the last 40 nonblank lines (`slice(-maxLines)`, line 58).
2. Removes whole lines from the front until their joined length is at most 3,000 characters
   (lines 59–60; newline separators count).
3. If the remaining final line alone exceeds the character limit, keeps its suffix with a
   leading `…` inside the limit (line 62).
4. Prefixes `(N earlier lines omitted)` when whole lines were dropped (lines 63–65).

Thus the **line bound runs first**, but there is no universal answer that the line bound
actually removes content first on every real failure. Fifty short lines lose ten at step 1;
three 1,000-character lines lose a line only at step 2; one 3,001-character line is cut only
at step 3. The two bounds constrain the same tail, not separate stdout/stderr budgets.
An ample stderr tail can displace every stdout line. When stderr is supplied, its final
nonblank line survives, though that line can be shortened and redacted. The omission count
counts whole nonblank lines, not characters lost within the final line. The note is outside
the 3,000-character body budget; argv and exit headers are outside both output budgets.
No production capture was inspected to claim which bound dominates in practice.

## stderr omitted on exit-0 failure branches

The production `ProofSpawner` returns a string, not both streams. Synchronous
`spawnPreparedProofSync` (`src/lib/review.ts:3069–3085`) pipes both streams but returns
`execFileSync`'s stdout. Async `execFileAsync` (`3090–3117`) resolves only stdout at line 3103;
on error it attaches both stdout and stderr (3105–3111). Therefore an exit-0 child's stderr
is **dropped entirely**, not merely trimmed. The async executor replays that string or
error through the same classifier (`4715–4736`).

`recordFailure` (`src/lib/review.ts:4448–4453`) defaults stderr to `""` and calls
`recordFailureTail` at line 4449. These are all six call sites that supply no captured stderr
(two explicitly pass `""` to reach the fourth, `complete`, argument):

| Call in `src/lib/review.ts` | stderr omitted: branch | Reachable on child exit 0? |
| --- | --- | --- |
| 4469 | Name-filtered result is pass/no-match, but inline judge reports an unfinished run; passes `""`, `complete=false` | Yes: the successful spawn returned stdout, but the judge did not observe completion of every expected file. |
| 4470 | Name-filtered classifier returns fail; default stderr | Yes: node/Vitest TAP classification, rather than the successful process status, decides the named proof failed. |
| 4482 | Other inline-judged test run is unfinished; passes `""`, `complete=false` | Yes: a successful exit is insufficient when the judge reports missing completion. |
| 4495 | `grep-absent:` has surviving matches; default stderr | Yes: grep exits 0 for a match, which contradicts the requested absence. |
| 4499 | Self-line-filtered dialect grep has fewer than `minMatches ?? 1` surviving matches; default stderr | Yes: grep can match only the declaration line that the classifier excludes, or fewer lines than required. |
| 4504 | Other dialect grep has fewer than explicit `minMatches`; default stderr | Yes: grep's exit 0 means at least one match, not that the requested count was reached. |

All six are after `runChild()` returns successfully at line 4461 and pass recorded status 0.
The producers are actual test runners' stdout/judge completion data and grep's matching
lines; the proof's dialect/options select the classification. Stderr emitted by those
successful children is unavailable at every one of these calls.

By contrast, the numeric-error branches at `src/lib/review.ts:4547` (name-filtered fail)
and `4566` (remaining genuine failure) explicitly pass `stderr` extracted from the thrown
child error at line 4534. `recordFailureTail` (`4595–4605`) writes both `failureOutput`
(command/exit/output excerpt) and, if nonempty, the bare `failureTail`. Those streams are
trimmed/redacted by the formatter, not discarded at the call boundary.

Other thrown classifications can bypass these two record calls: grep status 2 (4524),
per-test timeout (4535), retried load failure (4545), incomplete pure-path run (4561),
and wrapper-only runtime failure (4563). Their downstream records depend on the exception
classification, rather than an automatic full failure excerpt. In particular, a retried
load failure carries combined stdout/stderr in `ProofCannotLoadError`; its criterion becomes
`cannot_evaluate` and keeps only `proofFailureTail(e.loadOutput)` (`5701–5707`). A successful
spawn's load failure has only stdout to carry (`4476–4478`).

## argv unredacted: the displayed command versus the executed command

`shownArgs` at `src/lib/review.ts:4435` is the prepared/narrowed proof argv after
`withoutProofJudge` (`4350–4353`). That helper finds the first argument starting with
`--test-reporter=data:` and removes it **and the following argument** (the inline judge's
two flags). It does not redact other arguments. The synchronous path computes `shownArgs`
before adding the judge at line 4436. The production async path adds the judge at line 4710,
spawns at line 4718, then supplies `replayArgs` as `preparedArgs` at line 4733; stripping
the judge therefore also matters on that real path.

`proofFailureExcerpt` (`src/lib/review.ts:4610–4618`) constructs
`[command, ...args].join(" ")`, prefixes `$ `, adds `exit <status>`, then adds the bounded
redacted output tail. **The recorded argv is judge-stripped, unbounded, and never redacted
by this formatter or the criterion serialization.** Redaction is applied to the output
streams through `proofFailureTail`, not to the command/args header. The joined string also
does not shell-quote argument boundaries.

It is not the exact argv actually executed. Beyond the omitted judge flags, owned Vitest
cache args can be added after the snapshot (`4442–4445`, async `4711–4718`). Production
`prepareProofChild` (`2954–2977`) can transform node's test command, apply priority/concurrency
handling, and wrap it in bwrap with sandbox flags. The excerpt names the logical proof
command and prepared arguments, not that final executable/wrapper invocation.

## exec_error output: what survives the criterion gate

The early catch in `src/lib/review.ts:4516–4521` builds `whitelisted.failureOutput` from
judge-stripped argv and both error streams when `code === "ETIMEDOUT"` or status is not
numeric, then rethrows. A missing executable, a signal, or a timeout can therefore have an
excerpt even though no `recordFailure` call ran. Missing executables may have no captured
streams, in which case the excerpt says `(no output)`. This arm does not set `failureTail`.

The result is not automatically persisted:

| Criterion outcome | Code path in `src/lib/review.ts` | Excerpt in recorded verdict? |
| --- | --- | --- |
| `executed_fail` | Genuine fail assigns output/tail at 5694–5698 | Yes, when populated. |
| `inconclusive_load` | Ordinary test timeout/signal/spawn error reaches 5775–5793; `inconclusiveUnderLoad` copies `whitelisted.failureOutput` at 5533–5538 | Yes, when the executor populated it. Incomplete-run exceptions that bypassed recording can still have none. |
| `exec_error` | Test retry at no higher starting load uses 5780–5789; generic/non-test thrown error uses 5794–5796 | **No.** Neither copies the excerpt there, and the return gate excludes this outcome anyway. |
| `cannot_evaluate` | Retried load error uses 5701–5707 | No argv excerpt; only the bare bounded `failureTail`. |
| `sandbox_start_failed` | Structured start-check exception uses 5718–5730 and `startFailureOutput` at 2506–2508 | Yes: status/signal and bounded stderr, but no argv header. Structured `sandboxStartFailure` also survives. |

The decisive gate is `src/lib/review.ts:5883–5884`: `proofFailureOutput` is returned only
for `executed_fail`, `inconclusive_load`, or `sandbox_start_failed`, and only when truthy.
Lines 5885–5886 return `failureTail` only for `executed_fail` or `cannot_evaluate`, supplying
`(the proof printed nothing)` if empty. Thus **exec_error output does not survive**, even
if the executor built it. A timeout/spawn failure reclassified as `inconclusive_load` can
survive; a structured sandbox start-check failure follows the separate surviving path.

Sandbox start checks are real production spawns (`2989–3018`); their errors become
`ProofSandboxUnavailableError` carrying `sandboxStartFailure`. That structure captures raw
stderr, status/signal and bind-source existence (`2512–2519`), not a full argv. An unavailable
sandbox without structured start-check evidence takes `5732–5742`: tests become inconclusive,
other proofs not executable; there need not be any stderr excerpt to preserve.

Observation caching is not the final loss point: async execution captures output alongside
the error (`7958–7966`), and fold replay restores it before rethrow (`8143–8147`); sync memo
and async memo do likewise (`7238–7242`, `7334–7337`). The criterion gate above still applies.
The posting path writes the resulting verdict as `review.posted.decision_verdict`
(`16328–16338`); it does not reconstruct fields the criterion dropped.

Some diagnosis can remain outside `proofFailureOutput`. Test interruption reason text uses
`proofRunEndCause` (`643–662`): first message line capped at 120 characters plus the last
500 UTF-8 bytes of redacted stderr, with timing/code/signal information. The separate
`review.proof_execution` row is not a complete backup: `proofExecutionRowOutcome`
(`8050–8054`) keeps only a generic error's first line capped at 200 characters;
`proofPhaseRecorder` (`8079–8086`) does not serialize command, args or failure output.
Structured sandbox start failures have separate stderr/status/bind fields (`8044–8047`).
Finally, `reviewerProofOutputLines` (`src/lib/prompt-render.ts:1040–1048`) renders the excerpt
only for `executed_fail`. Persistence for an inconclusive or sandbox-start outcome does not
imply that this fix-prompt surface displays it.

## Existing evidence and its limits

- `test/review/a-non-passing-proof-keeps-its-full-argv-and-stderr.test.ts`: W1-T14952
  criteria 1–3 cover long argv formatting, sync/async inconclusive-load propagation, and
  structured sandbox stderr. The long-argv test calls the formatter directly; it does not
  establish byte-identical executed argv or retention for `exec_error`.
- `test/proof-failure-tail-bounded-redacted.test.ts`: checks whole output under bounds,
  line/character trimming, final-line suffix, omission counts and redaction before cutting.
- `test/proof-failure-tail-recorded-on-verdict.test.ts`: checks recording of the excerpt and
  bare tail, empty-output handling, and sync/async failed-criterion tail retention.
- `test/review/proof-spawner-stderr.test.ts`: real synchronous child spawns establish error
  stderr retention, successful stdout separated from stderr, and bounded/redacted public
  error messages. This distinguishes capture loss from formatter truncation.

These tests were read as evidence of their stated coverage; this documentation change adds
no tests or runtime behavior. The source trace above establishes the branches not asserted
by those fixtures.
