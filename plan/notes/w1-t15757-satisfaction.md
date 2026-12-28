# W1-T15757 satisfaction evidence

Measured on 2026-12-28. This note recommends only; it changes no task disposition.

## Snapshot and ancestry

At initial inspection, the checkout HEAD and local `origin/main` both resolved to
`f005588b3a85f75c8285c613bf93d57efd4b0083`; `git rev-list --count HEAD..origin/main`
returned 0. Initial inspection used no fetch because this worker is explicitly
prohibited from running Git commands that write. Instead, the read-only command
`git ls-remote origin refs/heads/main` returned
`1ca43c096fdbf971c0aa1de8fdb2abdac36728fd`. GitHub's pinned compare of those two
commits reports remote main one commit ahead, changing only
`scripts/selector-edges/a-new-test-is-placed-by-its-imports.json`. Thus the guard
and both fixtures measured below have the same bytes on that remote snapshot.
The later required `npm run --silent source-size-ratchet` attempted an internal
refresh, which failed because `FETCH_HEAD` is read-only; it still reported OK
for zero changed source files. No successful worker fetch is claimed here.
At final inspection the shared local `origin/main` resolved to the same pinned
remote SHA above, leaving HEAD one commit behind; the ancestry command still
returned 1 and the three-file diff against `origin/main` was still empty.

`git merge-base --is-ancestor a84e18c70e origin/main` returned exit 1: a84e18c70e is **not** an ancestor of local `origin/main`.
Its full SHA is `a84e18c70e28f0da6f9f40acb1c5db6d2a6d0611`.
`git show a84e18c70e --format=fuller --name-status` names exactly:

- Added: `test/fix-lane/fix-lane-fixtures-carry-no-fixed-instant.test.ts`.
- Modified: `test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts`.

The GitHub comparison of that full SHA against the pinned remote main also reports
`diverged`, with `behind_by: 1`, confirming that remote main does not contain this
checkpoint commit either. The guard's local main history instead names
`6856cab2ec` (PR #24059). Equivalent landed behavior does not establish checkpoint
ancestry.

## Guard and fixtures

`git show origin/main:test/fix-lane/fix-lane-fixtures-carry-no-fixed-instant.test.ts`
confirms the guard exists. Lines 12–15 name the two fixtures below; line 18 defines
`QUOTED_INSTANT`; lines 24–31 read each fixture, require more than ten code lines,
reject matching quoted ISO instants after dropping `//` comment lines, and check
a positive regex control. The guard and both fixture files are unchanged from
local `origin/main` (`git diff origin/main --` over those three paths was empty).

Command: `node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts test/fix-lane/fix-lane-fixtures-carry-no-fixed-instant.test.ts`.
Result: exit 0, `# tests 1`, `# pass 1`, `# fail 0`. The file paths were verified
before execution. This runs the main guard against the main fixture bytes.

- `test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts`:
  no quoted ISO-8601 date-time literal in the guard's code-line scan. Lines 24–25
  derive `STAMP` from `systemClock.now()`; line 224 reads
  `const at = new Date(Date.now() - 60 * 60_000).toISOString();`.
- `test/fix-lane/a-fix-child-writes-how-long-each-step-before-its-admission-took.test.ts`:
  no quoted ISO-8601 date-time literal in the same scan. Line 22 derives activity
  from `Date.now() - 3_600_000`.

## Acceptance comparison

Read W1-T15757's own acceptance from the ops catalog at commit
`c0181a4eaca7a2081ea8f99391095d61ce3b3608`, file
`plan/tasks.d/W1-T15757-fix-lane-fixtures-carry-no-fixed-instant-in-code.yaml`:

1. “the never-reports fixture derives its injected sweep clock from Date.now() rather than a fixed date-time literal” — proof: `grep: const at = new Date in test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts`. This matches line 224 on local main.
2. “the two fix-lane fixtures named by the proposal carry no fixed ISO-8601 instant in code, so a 14-day staleness threshold cannot age them past the clock” — proof: `unit test: fix-lane fixtures carry no fixed instant in code`. The existing guard has that exact title and passes as reported above.

Both acceptance proofs have evidence, but the specified checkpoint ancestry
condition is false. This verdict does not assert that the landed guard is broken.

In this run, no source or test file changed; only this note was added. No task
status or satisfied_by was written, and `plan/tasks.yaml` was not edited.

Verdict: NOT-SATISFIED
