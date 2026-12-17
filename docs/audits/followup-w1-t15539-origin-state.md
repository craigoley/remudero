# W1-T15539 live origin state

Observed on 2026-12-17, between 00:05 and 00:06 UTC, against
`https://github.com/craigoley/remudero.git`. The inspected checkout HEAD and
cached `origin/main` are `f52a38c23bfff5e93c068772fa4d2c98dc01f4fe`.
The live main query below returned that same SHA; the checkout was not behind
at that observation. This is a point-in-time record before any duplicate build.

## Origin run branches

`git ls-remote --heads origin 'run-*'` exited 0 and returned run heads.
There were **no matching output lines for `refs/heads/run-W1-T15539-*`**:
origin held no W1-T15539 run head at this observation. Two verbatim lines from
the returned corpus provide positive controls:

```text
c0767f8578f5273afe20dbbdf79bd26fce6ba8ca	refs/heads/run-W1-T10667-1796290378463
cce18a045b754b95122a651a9d021a97f514ae79	refs/heads/run-W1-T16720-1797464298535
```

A second live query included main as a positive control:

```sh
git ls-remote origin refs/heads/main 'refs/heads/run-W1-T15539-*' 'refs/rmd-dispatch/W1-T15539' 'refs/rmd-dispatch/W1-T16709' 'refs/heads/run-W1-T16709-*'
```

It exited 0 at 2026-12-17T00:05:28Z and returned only:

```text
f52a38c23bfff5e93c068772fa4d2c98dc01f4fe	refs/heads/main
740c8d7a2132c2350b5793fcbae933c91739728c	refs/rmd-dispatch/W1-T16709
```

Thus it also returned no W1-T15539 dispatch claim. The cached remote-tracking
branch named in earlier recon is not evidence of a currently existing origin head.

## Open pull requests

The requested CLI call is `gh pr list --state open --search W1-T15539`.
It was **not executed**, because this run's instructions prohibit `gh` commands.
Instead, the connected GitHub `search_prs` tool was called with:

```json
{"query":"repo:craigoley/remudero is:open W1-T15539"}
```

The successful response was `{"issues":[]}`: no open PR matching W1-T15539
was found. This is the connector's result, not claimed CLI output. A positive
control using the same tool with `repo:craigoley/remudero is:open` returned open
PRs, including [#22603](https://github.com/craigoley/remudero/pull/22603),
created at `2026-12-17T00:04:47Z`, so the corpus includes current activity.

The connected GitHub `get_pr_info` call for repository `craigoley/remudero`,
PR 22009, independently returned `state: closed`, `merged: true`, and
`merged_at: 2026-12-11T07:59:32Z`. Its body contains the exact trailer
`Remudero-Task: W1-T15539`; its head is `run-W1-T15539-1796954432009`
at `8350a0df9f11cbf523625a930b2eb196b07556b8`, and its merge commit is
`3acb1d843275895597d2043e9202ae8ee9469432`.
[PR #22009](https://github.com/craigoley/remudero/pull/22009) is therefore
merged, rather than an open duplicate-build candidate. Absence of a live branch
or an open search match does not imply that the task was never implemented.

## Existing origin seam

At the inspected HEAD, `src/lib/dispatch-claim.ts:960` exports
`runBranchHeadFromLsRemote`. It parses a successful remote listing for the exact
`refs/heads/<branch>` and a 40-character hexadecimal SHA.
The synchronous `gitDispatchClaimReserver.branchHead` at lines 356–357 and
the asynchronous equivalent at lines 572–573 supply its runtime input through
`ls-remote origin refs/heads/<branch>`. Their `list` methods at lines 353–354
and 566–567 read `ls-remote origin refs/rmd-dispatch/*` and pass the output to
`claimIdsFromLsRemote`, defined at line 487. The production construction in
`src/run-task.ts:16800` uses `gitDispatchClaimReserverAsync` with
`gitClaimRunnerAsync(repoDir)`.

The local-only assumption does **not** hold on this tree: these reads already
consult origin. This observation establishes the existing remote seams; it
does not assert that the branch parser alone implements every dedup decision.
