# Fix-round weakening guards: who refuses what (W1-T16503)

Read at commit `120f8a52cd`. Line numbers drift, so search for the symbol name. The behaviour under
`## Gap` was observed by calling the functions on small made-up inputs. This document changes no source.

## Owners

Four owners can refuse a weakened test or guard. One judges a pull request at review time. Three judge a
fix round before it commits or pushes. Those three are part of one `??` chain, `renameDodgeAt` in
`src/cli/commands/fix.ts`, so the first refusal wins.

| Owner | Defined in | Called from | Weakening it refuses |
| --- | --- | --- | --- |
| `weakenedTestBoundFindings` | `src/lib/review.ts:6882` | `src/lib/review.ts:7462` | A lowered lower bound, raised upper bound or raised timeout in a test, with no measured reason |
| `readAssertionDropRefusal` | `src/lib/fix-round-assertion-drop.ts:241` | `src/cli/commands/fix.ts:3652` | A round that removes or changes an `assert` statement `origin/main` holds |
| `readInvariantDropRefusal` | `src/lib/fix-round-invariant-drop.ts:51` | `src/cli/commands/fix.ts:3654` | A round that drops or rewrites an `INVARIANT` line `origin/main` holds |
| `readExpectationRewriteRefusal` | `src/lib/ci-remedy-execution.ts:423` | `src/cli/commands/fix.ts:3656` | A round that changes a test's expected value in a test the answered finding does not name |

`weakenedTestBoundFindings` takes the bounds from `weakenedTestBoundsInDiff` and attaches any reason the
report states on a `Weakened-Test-Bound: <file>:<line> — <reason>` line. A reason needs at least three
words and a digit. A bound left without one (`weakenedUnexplained`) fails the review verdict.

This map does not assess the other checks around that chain: test deletion, rename dodge, proof anchor
and gate loosening.

## Gap

### `weakenedTestBoundFindings` (review time) cannot see

- A bound held in a named constant. `assert.ok(n >= LIMIT)` has no number to compare, and lowering
  `const LIMIT = 10` is not reported.
- A timeout spelled as an upper-case constant, such as `const TIMEOUT_MS = 1000` raised to `9000`.
- A comparison on a continuation line that does not itself say `assert`.
- A removed timeout, lower `toBeCloseTo` precision, or a changed `assert.equal` value.
- A bound in a test the pull request itself adds. The pull request's diff then has no old line to pair
  with the new one, even if a fix round lowered the number.
- Anything under `test/fixtures/`.

### `readAssertionDropRefusal` (commit time) cannot see

- A raised timeout, unless it sits inside an `assert` statement. A timeout in a `test(...)` options object
  is not an assert statement, so this guard does not read it.
- A changed constant that an unchanged `assert` statement reads.
- `expect(...)` assertions. It reads `assert(` and `assert.<name>(` only.
- Files that are not named `*.test.<ext>`, such as shared test helpers.
- A statement that `origin/main` does not hold, such as one in a test the pull request added.

A proof the task itself owns exempts some test files:

- A `unit test:` proof that names a test file's path exempts every assertion in that file.
- A `unit test:` proof that names a title exempts the tests whose opening line holds that title.
- A `grep:` proof over a test file exempts the tests whose opening line holds its pattern.
- A `replaces_pinned` entry exempts statements in its file that hold the pinned value.

A separate check in `fix.ts`, `readProofAssertionRemovals`, still compares the assertions of tests named by
a `unit test:` title. It does not take names from path proofs or `grep:` proofs.

### `readInvariantDropRefusal` (commit time) cannot see

- Any test bound or timeout. It reads changed files under `src/` and `scripts/` only.
- A guard that was loosened while its `INVARIANT` line stayed unchanged.

### `readExpectationRewriteRefusal` (commit time) cannot see

- A raised timeout. A timeout is not an expected value.
- A change in a test that the answered finding names by file or title. That change is allowed on purpose.
- A changed value that the task's `replaces_pinned` entry names.
- A diff or file it cannot read. It logs the error and lets the round continue.

It does see a lowered number in `assert.ok(n >= 10)`, in `expect(n).toBeGreaterThan(10)` and in a
constant those read, when the finding does not name the test.

## Ruling

**Extend, do not duplicate.** A new weakened-bound finding extends `weakenedTestBoundFindings` in
`src/lib/review.ts`. A new pattern for what counts as a bound goes into `weakenedTestBoundsInDiff`, which
that function calls, so the reason line and the verdict fold keep working. No fix-round guard gets a
second bound detector.

The reasons:

- Of the four owners, only this one reads timeouts and knows which direction is weaker.
- It judges every pull request, not only fix rounds.
- A second detector would need its own patterns and its own way to accept a measured reason, and the two
  could disagree on one diff.

**No concrete finding is named.** The proposal for this work does not say which bound was weakened, so
this ruling does not invent one. Before anyone changes a detector, the missing input is:

1. the test file;
2. the assertion (or timeout) in it;
3. the value of the bound before the change and after it.

Check that input against `## Gap` first. If the before value exists only at a fix round's start, and not
on the pull request's base, the review diff cannot show it. That case reopens this ruling.
