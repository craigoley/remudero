# Check whether main advanced past the W1-T15065 base before restore

main_ahead_of_base: no

restore_assessment: stale

## How to read the results

- `main_ahead_of_base: (yes|no|unknown)` compares the named main snapshot with the verified run base. `yes` means the snapshot strictly descends from the base. `no` means the available ancestry establishes that it does not. `unknown` means the base or ancestry could not be established.
- `restore_assessment: (proceed|conflict|stale|unknown)` describes the proposed restore. `proceed` means the restore is still needed and the evidence supports applying it. `conflict` means intervening changes may interfere. `stale` means the intended metadata is already present. `unknown` means the evidence is insufficient to assess the restore.

## Named snapshot and run base

| Role | Full commit SHA | Evidence |
| --- | --- | --- |
| Named main snapshot | `c7c1a75278787792cce6eedc233fe1f5fdb8b097` | Local commit object and the `origin/main` reflog entry at 2026-12-18 20:06:33 UTC |
| W1-T15065 run base | `ae49cedf70357efcd792fedc35ff5308500242bc` | Sole parent of the run head and its merge base with `origin/main` |
| W1-T15065 run head | `084b5a03e18f2277f61ecdd579be9bb736a29544` | Remote branch `run-W1-T15065-1797672472044` from `git ls-remote`, corroborated by the commit's task trailer |
| Main tip observed for this report | `b1b9b520d9ae8b021b55a76094200c0867f36772` | Local `origin/main`, confirmed by `git ls-remote origin refs/heads/main` |

`git merge-base c7c1a75278 ae49cedf70` returned the named main snapshot.
`git rev-list --left-right --count c7c1a75278...ae49cedf70` returned
`0 46`. Both commits are on the first-parent history of `origin/main`.
The named snapshot is an ancestor of the run base, 46 commits behind it.

## Evidence about restore timing

The local `origin/main` reflog records main at the run base on 2026-12-19
at 09:25:27 UTC and at its first-parent successor,
`1120e514cd2917181068d8555f2bb09a6fdfae4f`, at 09:43:19 UTC.
The local remote-tracking reflog for the run branch records its first push
at 09:54:19 UTC and the listed run head at 09:55:51 UTC. Main had therefore
advanced past the base before the first observed push of the restore branch.
The timestamp of any separate restore operation is unknown.

## Restore assessment

The proposed metadata restore is stale. The W1-T10976 shard already had
`verify: human`, `status: blocked`, and `retirement: retired` in the named
snapshot and the run base. The retirement commit,
`c287903b2090ec0311ae5923fcec093ea955cfa5` (PR #19220), had changed
`verify` from `auto` to `human` on 2026-11-17, before either snapshot.
The run head adds only
`test/plan/restore-w1-t10976-to-verify-human-in-a-plan-only-change.test.ts`,
which asserts those existing values. The observed main tip still has all
three values. Comparing the shard on the run base and observed main tip
shows a single provenance note added by
`064a4a87502f6fa74167a1d9e447cb40c6e99973`.
