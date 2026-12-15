# W1-T11043 record location

W1-T11043 moved from the public `remudero` catalog to the ops catalog.
The public removal commit was `bae8b426d1521e990c9d4aa5b0e9212eddb70125`
(PR #20686, November 24, 2026).
The commit deleted `plan/tasks.d/W1-T11043-check-gate-fix.yaml`, where the record
had status `queued` immediately before removal. Its `Remudero-Moved-To` receipt
names W1-T11043 and the ops import commit
`1ea6bbc932117d57a9661aa185d2db4841f86f6e`. Commit `5e203fbbb` covers a
separate migration batch.

The copy is in the `craigoley/remudero-ops` ops catalog at
`plan/tasks.d/W1-T11043-check-gate-fix.yaml`. The operator host's local
`origin/main` at `5a7552b0016ca1f0a29226f0ad1ccf99266add93` records status
`blocked` and `moved_from: remudero@fa0a02c96f3e2c2a5cabb09fd3a2118a5cb46f90`.
The import commit identifies where the copy landed. The `moved_from` value
identifies its public source revision.

These findings come from the operator host's Git objects and local tracking
refs and were not verified from this checkout.

## Lookup commands

Run these from the public `remudero` repository on the operator host, with
both repositories' object stores available. The final lookup uses the pinned
ops revision so it returns the recorded state even after `origin/main` advances.

```bash
git show --stat bae8b426d
git show --stat 5e203fbbb
git log --all --oneline --grep 'W1-T11043'
git log --all --oneline -S 'W1-T11043' -- plan/tasks.d
git show --format=fuller --name-status bae8b426d -- plan/tasks.d/W1-T11043-check-gate-fix.yaml
git show 'bae8b426d^:plan/tasks.d/W1-T11043-check-gate-fix.yaml'
git -C /home/node/Remudero/repos/remudero-ops show 1ea6bbc932117d57a9661aa185d2db4841f86f6e:plan/tasks.d/W1-T11043-check-gate-fix.yaml
git -C /home/node/Remudero/repos/remudero-ops rev-parse origin/main
git -C /home/node/Remudero/repos/remudero-ops show origin/main:plan/tasks.d/W1-T11043-check-gate-fix.yaml
git -C /home/node/Remudero/repos/remudero-ops show 5a7552b0016ca1f0a29226f0ad1ccf99266add93:plan/tasks.d/W1-T11043-check-gate-fix.yaml
```
