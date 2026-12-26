# W1-T16628 triage run evidence

- triage_pr_url: unrecovered. The retained evidence does not identify the historical triage run's intended pull request.
- base_sha: unrecovered. The retained evidence does not identify the commit checked out when the historical triage worktree was created.
- evidence_source: [W1-T16832 retained recon, RECORD-PR-STATE](../../docs/recon/triage-record-pr-state-and-base.md#record-pr-state), introduced by core commit `b232bb9d894294de9419c4cfdd88f864adc08d27`. GitHub PR metadata and retained core and ops Git history were checked on 2026-12-21.

## Confirmed identifiers

[Ops PR #3857](https://github.com/craigoley/remudero-ops/pull/3857) filed the
W1-T16628 task record. GitHub reports that it merged into `main` on
2026-12-11 at 18:10:25 UTC as `2cc8e1f948c4672e28f4bf85aecbe7ae6cc6d82e`.
Its API-reported PR base is `2d9504a2a2c02b7d82ea7714a201d9241d54a78c`.
The ops merge commit adds the task shard, and both that commit and the PR
head `1a139aea1b8c21dadc6b6d51495acdac54e1b36b` have the reported base as
their parent. The PR body describes an operator request, and GitHub identifies
the head branch as `run-unfiled-179701246778561`. These records establish the
operator filing and its Git base.

[Core PR #22065](https://github.com/craigoley/remudero/pull/22065) implemented
W1-T16628. Its merge commit `ec65440052bc183aaf4b169f0dfcc8c1ec3d4bdc`
contains the source and test changes. W1-T16832's retained lookup of
[core PR #3901](https://github.com/craigoley/remudero/pull/3901) identifies a
console change, confirmed by core commit `923a346b41895926e7bfdd3ce69060bd988579c6`.
[Ops PR #3901](https://github.com/craigoley/remudero-ops/pull/3901) is a separate
feedback landing, confirmed by ops commit `b8801984364107d272e1ef7163e67ba0bc74dd7b`.
Each result identifies a particular PR or Git commit. The lookup gives no
worktree creation record tying either #3901 to this run.

## Search boundary

The search covered the retained recon and its [banked follow-up](../../MASTER-PLAN.md),
local core and ops Git history and worktree registrations, and an ops GitHub
PR search for W1-T16628. The search found the filing, implementation, and
subsequent task references. It yielded no originating triage publication
receipt or worktree creation record. Host run logs and publication receipts
were outside this workspace's read scope. Recovery requires the originating
run's publication and creation records joined by run or worktree identity.
