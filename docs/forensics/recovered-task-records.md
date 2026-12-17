# Recovered task records and cited rulings

The ops catalog preserves the original requirements for W1-T14400, W1-T14929, and W1-T13396.

Run `W1-T16470-1797208293010` examined W1-T14400 and W1-T14929. Its
[held-worktree retirement report](held-worktree-retirement-record.md) recovered
their merged PR acceptance text. The originating task shard names both tasks
and traces the root-filesystem question to the follow-up from W1-T13396.

The source locators below are Git object locators in the `remudero-ops` task
catalog at `15f135ee03e3f9474c7321351530275717020c11`. At that same revision,
the originating shard is
`plan/tasks.d/W1-T16470-recover-the-w1-t14400-and-w1-t14929-task-records-and-record-whether-any.yaml`
(lines 13–31). The requirements and citations below come from the three original
shards.

## Recovered record 1 — requirements, cited rulings, and source locator

**W1-T14400** — An idle hand worktree on the Azure host is preserved, then retired, as on the Mac.

**Original requirements**

- For a linked worktree under the configured hand roots that is past the
  retention window and held by no process, write the uncommitted patch, an
  unpublished-commit bundle, and a manifest to a preserved folder on the state
  disk. Use the Mac preserve format so the same restore steps work.
- Read back the patch and bundle before running `git worktree remove`. Keep the
  branch. Restore the saved work with `git worktree add` and the patch.
- Keep held and recent worktrees. Keep and report the worktree if saving fails
  (`nothing-unsaved-is-removed`).

**Cited rulings and references**

The shard cites the 2026-11-22 Azure operator space scan
(`operator-session#azure-space-scan-2026-11-22`) as the observation behind the
work. Its plan references are W1-T5707 (state-disk parent sweep) and W1-T12495
(reclaim alongside a live fleet). The shard states the save-and-read-back
invariant in its own design. [W1-T5707 record on core main](https://github.com/craigoley/remudero/pull/9496),
[W1-T12495 record on core main](https://github.com/craigoley/remudero/pull/18354).

**Source locator**

`15f135ee03e3f9474c7321351530275717020c11:plan/tasks.d/W1-T14400-an-idle-azure-hand-worktree-is-preserved-then-retired.yaml`
(lines 11–12 for citations and 23–34 for requirements).

## Recovered record 2 — requirements, cited rulings, and source locator

**W1-T14929** — The host janitor finds idle linked worktrees through each home clone's worktree list.

**Original requirements**

- Read each home clone's `git worktree list --porcelain` to find linked
  worktrees, including those outside the configured sweep roots. Keep the
  clone's own checkout, protected roots, and live, locked, or open-PR trees
  (`home-checkouts-kept`).
- Once an eligible linked tree passes the retention window, use W1-T14400's
  preserve-and-retire path with a manifest, verified bundle, patch, and
  untracked tar archive.
- If the linked worktree's Git admin directory is gone, archive the tree as a
  tar excluding `node_modules` before removing it.

**Cited rulings and references**

The rationale cites the 2026-10-01 rule keeping the home checkouts `rmd-mint`
and `rmd-op` unswept. The design keeps that protection for the checkouts and
applies W1-T14400's save procedure to their eligible linked worktrees. The
origin citation is the 2026-11-26 operator worktree scan
(`operator-session#worktree-deep-scan-2026-11-26`).
[Home-checkout rule in the cleanup script](https://github.com/craigoley/remudero/blob/828e86e7cb6f2301d470634e1f4adaeaa17f50a7/deploy/rmd-host-cleanup.sh#L181-L186).

**Source locator**

`15f135ee03e3f9474c7321351530275717020c11:plan/tasks.d/W1-T14929-the-host-janitor-finds-linked-worktrees-through-each-home-clone.yaml`
(lines 4 and 10 for the dependency and origin, 16–22 for the cited rule, and
23–36 for requirements).

## Recovered record 3 — requirements, cited rulings, and source locator

**W1-T13396** — Root-filesystem discovery and opt-in reclamation of hand worktrees.

**Original requirements**

- Derive candidates from the Git worktree lists of known checkouts and common
  Git directories already seen by the sweep. Admit real linked worktrees on
  the root filesystem outside configured roots and the `.claude/worktrees`
  sweep. Exclude live and protected checkouts. An unreadable or malformed
  listing yields no candidates from that checkout and logs `KEEP`.
- With `RMD_CLEANUP_DERIVED_WORKTREES_ACT` unset, empty, or `0`, report the
  derived set, each decision, and would-reclaim bytes for `node_modules` and
  coverage. Leave files, directories, and Git registrations untouched.
  Reject other values except `1`. Add the switch to the installed cron line
  only when the installer's environment sets it to `1`. Preserve the existing
  cron line with the switch unset.
- With the switch set to `1`, use the existing retention and worktree rules.
  For an eligible idle, unheld, unmounted tree, prune real `node_modules` and
  coverage first and log each `PRUNE`. Preserve the directory, registration,
  and every other file when remote publication of `HEAD` is unproved, and log
  the reason (`an-unpublished-head-keeps-its-tree`). Whole-tree removal is
  reserved for clean, published, finished trees and goes through Git.
- Keep dependencies and log `KEEP` if there is a recent write, open file,
  container mount, failed or malformed listing, symlinked dependency
  directory, dependency seed, inbound dependency link from another tree,
  nested repository or bundle, or a different filesystem. `DRY_RUN=1` writes
  nothing regardless of the switch (`doubt-keeps-the-dependencies`).
- Handle already covered roots once per pass under their existing rules
  regardless of the switch (`covered-roots-are-handled-as-today`).
- Before implementing, reproduce the discovery gap with an idle linked
  worktree and a real `node_modules` outside the existing roots. The design
  also asks the builder to report whether the existing dependency-seed check
  covers inbound links and identify where the host launcher gets the
  installer's environment for setting the switch.

**Cited rulings and references**

The design records the operator's ruling that the janitor must run on the real
host in dry-run mode before it deletes anything in the newly covered trees.
After installation, the operator uses the cron line's environment, reviews the
derived-set and per-folder reclaim and removal reports, and confirms which
checkouts register the previously missed trees before enabling the switch.
It cites W1-T8863 for the existing six-hour retention window. The shard also
lists W1-T12454, W1-T12256, and W1-T10507 as plan references and cites the
2026-11-17 operator triage (`operator-session#issue-triage-2026-11-17`) as the
source of the host observations. [W1-T8863 retention ruling on core main](https://github.com/craigoley/remudero/pull/11306).

**Source locator**

`15f135ee03e3f9474c7321351530275717020c11:plan/tasks.d/W1-T13396-the-host-janitor-reclaims-idle-hand-worktrees-on-the-root-disk.yaml`
(lines 11–16 for origin and references, 23–33 for acceptance, and 47–58 for
design and rulings).
