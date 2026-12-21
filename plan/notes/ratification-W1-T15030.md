# W1-T15030 ratification evidence

Saved head `94ba7979a7bf580def930e5fd1d54bfed15feec3` was a tip of
`origin/run-W1-T15030-1795725234024`. Its merge base with the local `origin/main`
at `3cee9cb6bb9bffa5f2a482bcc46eb8ac3f8d9212` is
`cbaa906b15c43ad286cedf04f73520d1aa7fd5da`.

## Saved head file set

The complete merge-base-to-head diff contains these paths.

| Status | Path |
| --- | --- |
| Modified | `src/cli/commands/review.ts` |
| Modified | `src/lib/arm-auto-merge.ts` |
| Modified | `src/lib/github-app.ts` |
| Modified | `src/lib/review.ts` |
| Modified | `src/lib/sweep.ts` |
| Modified | `test/disarm-on-capped-verdict.test.ts` |
| Added | `test/review/a-review-run-renews-its-github-credential-before-it-posts.test.ts` |

`src/lib/tick-read-worker.ts` has identical content at both endpoints, with blob
`f33fe9b61ddaef4e16c7bfdf12dbf2936e15f625`. The pinned head contains a review fix.
A tick-read-worker fix and its regression test cannot be attributed to this head.

## Review regression tests added by the saved commit

The saved head adds three tests relative to its parent, all in
`test/review/a-review-run-renews-its-github-credential-before-it-posts.test.ts`.
Using the current checkout's test population, the `rmd test-place` scorer
returned `test/github/` for the saved contents and `test/review/` for the current
contents, both with low confidence. The path above comes from the saved Git tree.

- Review regression test title: `W1-T15030 criterion 2: an input refused token_unrenewable is re-reviewed on the next pass`
- Review regression test title: `W1-T15030 criterion 2: the conflicting-verdict hold renews a refused token and retries once`
- Review regression test title: `W1-T15030 criterion 3: a review run called the way runTask calls it stays live past the orphan window`

## Scope for a tick-read-worker change

The originating run's task ID, W1-T15030, has no task record under `plan/` at the
saved head or at the local `origin/main` checked above. A change to
`src/lib/tick-read-worker.ts` requires a filed task whose `files:` list includes
that path.
