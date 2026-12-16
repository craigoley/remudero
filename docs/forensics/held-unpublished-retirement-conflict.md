# Held worktrees with unpublished commits

The Azure janitor can retire an unpublished worktree despite its keep-in-place rule.
The held-worktree retirement path saves and verifies a copy before removing an
eligible linked checkout. All source citations refer to
`7b972b38d2e4dd8b0f53aa8703b48075d2a47327`.

## Reading A — Keep the checkout in place

Header safety rule 3 describes what the janitor keeps. [deploy/rmd-host-cleanup.sh:22–25](../../deploy/rmd-host-cleanup.sh#L22-L25)

> 3. worktrees — locked, recent, open, dirty, or unreadable trees are always kept. Linked trees
> are removed through Git; standalone scratch clones only at their exact approved
> child path. Unpublished or unverifiable work stays IN PLACE, even when an
> archive could be made. Fresh remote refs, not task trailers, prove publication.

The pinned test at [test/host-root-disk-janitor.test.ts:283](../../test/host-root-disk-janitor.test.ts#L283)
is titled “an unpublished worktree stays in place even when an off-disk archive
is available.” It makes an unpushed empty commit, runs the janitor, and checks
that the checkout still exists at the same HEAD, the worktree archive was not
created, and the output mentions `not-proven-published`.

## Reading B — Preserve, then retire an eligible checkout

For a clean linked worktree, a failed publication check in `sweep_worktree`
passes the reason and HEAD to `retire_held_worktree` at
[deploy/rmd-host-cleanup.sh:1123](../../deploy/rmd-host-cleanup.sh#L1120-L1126).
The held-worktree path uses `HELD_PRESERVE_ROOT` and an idle window of
`HELD_WORKTREE_DAYS`, which defaults to `RETAIN_DAYS` (seven days).
[deploy/rmd-host-cleanup.sh:258–269](../../deploy/rmd-host-cleanup.sh#L258-L269)

Once eligibility and archive-space checks pass, the function saves the work
and reads back the manifest, refs, and any bundle, patch, or untracked archive.
It rechecks idleness, activity, Docker mounts, the Git lock, HEAD, and keep
markers, then requires a writable audit log before calling Git
`worktree remove --force` at
[deploy/rmd-host-cleanup.sh:1065](../../deploy/rmd-host-cleanup.sh#L1043-L1066).
The held path has a `DRY_RUN` branch. The configured-root sweep calls
`sweep_worktree` directly, with no separate ACT switch for this path.
[Held path](../../deploy/rmd-host-cleanup.sh#L1023-L1042) · [Configured-root sweep](../../deploy/rmd-host-cleanup.sh#L4262-L4270)

## What the pinned test reaches

The fixture places the checkout at `<fixture home>/agent/.claude/worktrees/unsaved`
and supplies an empty `RMD_CLEANUP_WORKTREE_ROOTS`. The janitor uses that empty
value as `WORKTREE_ROOTS`. The separate Claude worktree scan still discovers the
checkout and calls `sweep_worktree`.
[Fixture roots](../../test/helpers/host-cleanup-fixture.ts#L116-L140) · [Checkout creation](../../test/helpers/host-cleanup-fixture.ts#L168-L175) · [Root setting](../../deploy/rmd-host-cleanup.sh#L181) · [Claude sweep](../../deploy/rmd-host-cleanup.sh#L4253-L4260)

The test reaches `retire_held_worktree` through the unpublished-HEAD call.
`configured_hand_worktree` admits immediate children of configured roots or
the exact worktree being judged by the home-clone sweep. Neither applies in
the Claude scan, so the first guard logs `outside configured hand worktree roots`
and returns before the held idle check, preservation, and removal. The fixture
also ages the worktree by 13 hours, short of the default held window.
[Eligibility check](../../deploy/rmd-host-cleanup.sh#L861-L880) · [Early return](../../deploy/rmd-host-cleanup.sh#L1029) · [Fixture age](../../test/helpers/host-cleanup-fixture.ts#L14-L28)

A replay with the pinned fixture inputs logged
`not-proven-published …; outside configured hand worktree roots` and kept the
checkout. A second run with the fixture's worktree parent configured and the
checkout aged ten days logged `not-proven-published …; idle 7 days, preserved then retired`.
It removed the checkout and left an `unpublished.bundle` in the preservation
directory. The pinned test and retirement behavior therefore coexist. The
conflict is between the unconditional header and what the janitor does to an
eligible linked checkout.

## Operator ruling

The **2026-10-23 operator ruling** documented in
[deploy/mac/JANITOR.md:434–440](../../deploy/mac/JANITOR.md#L434-L440) sets a
seven-day expiry for preserved and archived copies of unpublished work.
The code cites the ruling in the retention phase and includes the held-worktree
preserve root in copy expiry.
[Retention phase](../../deploy/rmd-host-cleanup.sh#L3466-L3467) · [Held-copy expiry](../../deploy/rmd-host-cleanup.sh#L3523-L3544)
No entry for that ruling was found in [DECISIONS.md](../../DECISIONS.md).

The operator must decide whether safety rule 3 requires keeping eligible
unpublished linked checkouts in place or whether verified preservation is an
exception that permits their retirement.
