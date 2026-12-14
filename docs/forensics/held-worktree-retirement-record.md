# Held-worktree retirement: recovered task evidence

Inspected on 2026-12-14 at `origin/main`
`0127505ef439e3d7fb330744b2e1b38309f6d4a5`, also this checkout's HEAD.
All repository line references below refer to that commit. This is a source and
historical-record audit, not an observation of the installed host janitor.

## Where the records survive

Neither W1-T14400 nor W1-T14929 has a task record in `plan/tasks.d/` at this
revision. `plan/merged.d/` does not exist. Neither ID occurs in `MASTER-PLAN.md`,
`DECISIONS.md` or `LEARNINGS.md`. The original task shards were not recovered;
the merged PR acceptance text and commit trailers were recovered instead.

The GitHub recursive tree for the inspected main commit was complete
(`truncated: false`, 14,892 entries, including 5,350 task shards). It contained
no path naming either task. Searches of local plan contents and the three
documents above also found neither ID. As positive controls, GitHub code search
for each ID found `deploy/rmd-host-cleanup.sh` and its corresponding test file,
matching the checkout. These observations establish absence at this revision,
not that a task shard never existed in another historical tree or host store.

| Task | Recovered record | Evidence on origin/main |
| --- | --- | --- |
| W1-T14400 | [PR #21070](https://github.com/craigoley/remudero/pull/21070), merged 2026-11-27 at 12:33:19 UTC | Commit [`eeb66ae4561d56ec104b618212bd2f69fd624662`](https://github.com/craigoley/remudero/commit/eeb66ae4561d56ec104b618212bd2f69fd624662), containing `Remudero-Task: W1-T14400`; source comments at `deploy/rmd-host-cleanup.sh:260`, `:992` and `:1017`; tests at `test/worker/an-idle-azure-hand-worktree-is-preserved-then-retired.test.ts:56` and `:114` |
| W1-T14929 | [PR #21161](https://github.com/craigoley/remudero/pull/21161), merged 2026-11-28 at 09:20:13 UTC | Commit [`4ee0f96a08eb3ef0756cf089c4e67b8c19eeb0fa`](https://github.com/craigoley/remudero/commit/4ee0f96a08eb3ef0756cf089c4e67b8c19eeb0fa), containing `Remudero-Task: W1-T14929`; source comments at `deploy/rmd-host-cleanup.sh:184` and `:1186`; tests at `test/deploy/the-janitor-reaches-linked-worktrees-of-home-clones.test.ts:83`, `:158` and `:200` |

GitHub's individual PR API returned `merged: true` for both. Their head branches
were `run-W1-T14400-1795728429000` and `run-W1-T14929-1795817064000`.
GitHub comparisons against the inspected main commit returned `behind_by: 0`
and each respective merge commit as the merge base, confirming main ancestry.
Commit-message searches recovered the exact task trailers above; these were
not inferred from commit subjects. No local `git log --all -S` search was run
under this run's instruction to leave git operations to the harness. The search
therefore makes no exhaustive claim about every historical ref.

## Recovered acceptance text and root-disk finding

PR #21070's Acceptance section states, verbatim:

> An idle hand worktree with uncommitted and unpushed work is saved and then removed, and git worktree add plus the patch restores it

> invariant:nothing-unsaved-is-removed — a failed save, a held worktree or a recent one is kept

PR #21161's Acceptance section states, verbatim:

> An idle linked worktree of a home clone outside the sweep roots is preserve-retired

> invariant:home-checkouts-kept — the clone's own checkout and a live, locked or open-PR tree are kept

> A linked worktree whose admin directory is gone is saved as a tar and removed

No ruled text exempting root-disk trees from retirement was found in these
recovered records, their PR conversation comments, or the inspected cleanup
doctrine. The stated protections concern preservation failure, activity,
locks, open PRs, recency and the clone's own checkout; they do not create a
filesystem-wide root-disk exemption. The source identifies itself as the
Azure host's `ROOT-DISK janitor` at `deploy/rmd-host-cleanup.sh:2`.

The standing cleanup doctrine at
`doctrine/plan-and-task-hygiene/finish-owned-work.md:24` says:

> The harness owns its worktree teardown; hand-created checkouts that are no longer needed go through
> the existing guarded publication-aware retirement path, never a blanket recursive delete.

Its lines 14–18 separately protect the current directory, harness-owned trees,
shared dependencies, unpublished work and uncertain safety. Those ownership
and safety requirements still apply. `deploy/mac/JANITOR.md:477` also documents
account opt-in for the Mac preserve-retire mechanism, not a blanket root-disk
exemption for the Azure janitor. No new retirement permission is inferred here.

## The two discovery keys at this revision

`configured_hand_worktree()` is defined at `deploy/rmd-host-cleanup.sh:864`.
Lines 868–878 match immediate children of `WORKTREE_ROOTS`, whose default is
`/mnt/scratch/worktrees` at line 181. Lines 866–867 additionally admit the exact
`HOME_LINKED_TREE` currently being judged by the home-clone sweep. This is
path/configuration keying, not a check for the filesystem holding the tree.
`retire_held_worktree()` calls this guard at line 1029, retaining trees outside
that scope. The state-disk destination for preserved copies at lines 266–268
specifies where the save goes, not which source filesystem may retire.

`derive_worktrees()` is defined at `deploy/rmd-host-cleanup.sh:1581`. This is
the filesystem-keyed worktree-discovery rung: line 1593 obtains the filesystem
of `ROOT_FS`, and lines 1622–1624 reject candidates on a different or unknown
filesystem. `ROOT_FS` defaults to `/` at line 208. It discovers registered linked
trees missed by configured roots, excluding covered roots, home-clone trees,
the repository's own checkout and live/protected trees before validating Git
metadata. Other filesystem checks in the script protect archives and data-disk
operations; this finding concerns worktree discovery.

This rung is report-only by default. Lines 340–343 default and validate
`RMD_CLEANUP_DERIVED_WORKTREES_ACT`; `judge_derived_worktree()` at lines
1669–1672 forces a local dry run unless its value is `1`. The override is
documented at lines 118–120. That activation boundary and the configured hand
roots can explain why a particular root-disk tree is only reported or never
reached by a retirement path; neither is ruled text exempting every root-disk
tree from retirement.
