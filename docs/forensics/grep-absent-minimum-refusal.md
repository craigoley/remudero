# What a grep-absent proof with a `>= N` minimum prints

Recorded at head `54605cbc63cae8a8afa47c77a3b7ddc33adba0e0`, by running the tools. The source was not read for these outputs. No source file changed.

Proof under test: `grep-absent: removedSymbol in src/lib/review.ts >= 2`. It names a real file.

## 1. `rmd check-proof`

```
proof:      grep-absent: removedSymbol in src/lib/review.ts >= 2
parse:      REFUSED — parseWhitelistedProof returned null.
            A `grep:` proof needs an explicit `in <path>` clause; a `unit test:` proof needs a
            test path or title. A proof wrapped in markdown backticks parses since #1063, but a
            proof with no dialect prefix at all is prose and never executes.
```

Exit code 2. The parse line is `parse: REFUSED`. The reason is generic and tells the author to add an `in <path>` clause, which the proof already has.

## 2. Linter (scratch task record, one acceptance proof; the scratch file lived in `$TMPDIR` and was deleted)

proof-dialect (severity block):

```
criterion 1 ("removedSymbol is gone") proof "grep-absent: removedSymbol in src/lib/review.ts >= 2" cannot execute (a `grep-absent:` proof needs an explicit `in <path>` clause naming an in-checkout file (no `..` traversal, absolute path, or glob) — not executable as written) — the dead proof floor (moratorium finding 9): rewrite as `unit test: <path-or-test-title>` or `grep: <pattern> in <path>`
```

proof-resolvability (severity block):

```
criterion 1 ("removedSymbol is gone") proof "grep-absent: removedSymbol in src/lib/review.ts >= 2" is `grep-absent:`-prefixed but names no resolvable artifact — name a pattern with an `in <path>` clause (e.g. "grep: TODO in src/lib/foo.ts"), or drop the `grep-absent:` prefix and write it as prose
```

## 3. Review verdict path (`judgeCriterion`)

The verdict was `met: false`, `proof_exec: not_executable`, `proof_skip: dialect-parse-error`. The review NOTE it writes:

```
proof unmet: report does not substantiate it (matched 0/5 proof keywords) — NOTE: proof declares a dialect prefix (grep:/unit test:) but its body does not parse into a runnable check (authoring error — malformed syntax, not free prose); not executed, keyword floor applied
```

## Does any of the three name the `>= N` conflict?

No. The `check-proof` parse reason, both linter messages and the review NOTE all describe a missing or unresolvable `in <path>` clause or "malformed syntax". None mentions `>=`, a minimum or a count, and `grep-absent` takes no count. The `check-proof` output and the linter messages say an `in <path>` clause is missing, although the proof has one. An author who follows them will add a clause that is already present.
