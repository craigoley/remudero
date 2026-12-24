# Review-scope file overlap for PRs #22792 and #22874 (W1-T18657)

Read on 2026-12-24 (git reads at 13:07:11Z) from host `5a905ed758c9`.

**Result:** neither PR's file list includes `src/lib/review.ts` or `src/cli/commands/review.ts`.
The live state of both PRs is UNKNOWN.

## Live PR state

This table gives PRs 22792 and 22874 with a state word for each.

| PR | Live state |
| --- | --- |
| #22792 | UNKNOWN |
| #22874 | UNKNOWN |

The read was `rmd gh --class interactive -- pr view 22792 --repo craigoley/remudero --json ...`.
The host's deny-floor hook refused it before it reached GitHub:

```text
deny-floor: blocked - a read-shaped `gh` call 7s after the last one (floor 180s, W1-T3275).
```

The hook says to report what is known and stop, and that a wait is the operator's to schedule.
The read was not retried or overridden. No `pr view` for #22874 and no `gh pr diff` for either
PR was run after the refusal, so those reads are UNKNOWN for the same reason.

### Secondary evidence from git

This is not a PR state read.

| PR | Head from `git ls-remote origin` | Commit on `origin/main` with the PR number in its subject |
| --- | --- | --- |
| #22792 | `156ab4bfd7` | `7009d23353`, 2026-12-20T12:14:40Z (W1-T9741) |
| #22874 | `19adaf2efd` | `da06cf804d`, 2026-12-19T18:02:35Z (W1-T12475) |

Neither PR has a `refs/pull/<n>/merge` ref. These commits indicate that both changes have
reached `main`. To confirm the state, run `gh pr view <n> --json state,mergedAt` once the
read floor allows it.

## Changed files and overlap

`gh pr diff --name-only` was not available, so these lists come from
`git diff --name-status <merge-base> <PR head>`, with the head read by `git ls-remote` and the
merge base taken against `origin/main` at `48b7981ab1`.

### #22792 (merge base `e596bcd884`)

- `scripts/write-only-ledger-step-baseline.json`
- `src/cli/commands/run-task-verb.ts`
- `src/run-task.ts`
- `test/ci/gates/a-shell-less-build-is-committed-before-its-preopen-gate.test.ts`
- `test/worker/a-build-without-its-data-stops-instead-of-inventing-it.test.ts`

Intersection with `src/lib/review.ts` and `src/cli/commands/review.ts`: **none**.

### #22874 (merge base `e6640968b0`)

- `docs/forensics/task-linter.md`

Intersection with `src/lib/review.ts` and `src/cli/commands/review.ts`: **none**.

## Host worktrees

Output of `git worktree list` on this host, with `/home/node/Remudero` shortened to `<root>`:

```text
<root>/repos/remudero                                   6a6f9e838a [main]
<root>/state/engines/00877836b98f...                    a4bf3e0706 (detached HEAD)
<root>/state/engines/1d6d3317db9f...                    bf6d93b2ed (detached HEAD)
<root>/state/engines/73045c115b6c...                    6a6f9e838a (detached HEAD)
<root>/worktrees/review-PR23720-1798117083688           463e92cf0c (detached HEAD)
<root>/worktrees/run-W1-T15123-1798117112908            bf6d93b2ed [run-W1-T15123-1798117112908]
<root>/worktrees/run-W1-T15145-1798117165832            bf6d93b2ed [run-W1-T15145-1798117165832]
<root>/worktrees/run-W1-T15500-1798111099733            ff329f3587 [run-W1-T15500-1798111099733]
<root>/worktrees/run-W1-T18514-1798115206151            a4bf3e0706 [run-W1-T18514-1798115206151]
<root>/worktrees/run-W1-T18532-1798115294221            c57810ddcf [run-W1-T18532-1798115294221]
<root>/worktrees/run-W1-T18657-1798117220531            bf6d93b2ed [run-W1-T18657-1798117220531]
/tmp/rmd-merged-head-e7pYqk                             463e92cf0c (detached HEAD)
/tmp/rmd-proof-base-NDdDls                              6f6a6ea8f3 (detached HEAD)
```

**Reviewer-worktree activity: UNKNOWN.** The list shows that a `review-PR23720` worktree
exists, but not whether any process is using it. It also covers only this host's clone, so
reviewer worktrees held elsewhere, including the operator's, do not appear.
