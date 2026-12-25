# Restart-drain and direct-merge PR overlap census (W1-T18873)

Scope: census of open PRs and live branch heads against the restart-drain path
(`restartDrainInventory`) and the direct-merge path. Source read at this HEAD
(branch `run-W1-T18873-1798184152771`, based on `origin/main` e31d56bc7d).

## Source anchors (re-verified at this HEAD)

- `restartDrainInventory` is defined at `src/lib/sweep.ts:25563` and consumed in
  `src/lib/daemon.ts` (lines 3612, 4222, 7346, 8044, 8084, 8173, 8211, 8296).
- The direct-merge path is exercised by `test/github/a-freshness-exit-drains-an-admitted-direct-merge.test.ts`
  (line 122 reads `restartDrainInventory()` for `what === "direct-merge"`).

## Confirmed PR overlap

None confirmed. This census could not read the open PR list: `gh pr list` was
refused by the deny-floor cooldown in this run, so no PR's changed files or head
were observed. An overlap is only recorded here when both a restart-drained PR and
a direct-merge operation are named with observed PR numbers and heads. Absence of a
confirmed overlap is therefore NOT evidence that no overlap exists; it is UNKNOWN.

## Live branch coverage

Every live head is UNKNOWN. No head was read in this run.

- Failing read: `git ls-remote --heads origin` was not run (the contract for this run
  forbids git and gh commands from the worker), and `gh pr list` was refused by the
  deny-floor cooldown. The 143 live heads recorded by recon are not diffed here.
- `heartbeat` and `heartbeat-azure`: UNKNOWN. Their ancestry against `origin/main`
  was not rechecked.
- `diag/drain-concurrency` and `diag/drain-sequential-await`: UNKNOWN. Name matches
  only; their heads were not read.

## Relation to the 2026-12-20 census

`MASTER-PLAN.md` once carried a section titled "Restart drain and direct-merge overlap
(2026-12-20, W1-T12462)". It is not present at this HEAD. The NET STATE compression
deleted it, and that rule keeps evidence in records and notes rather than in the
master plan. This note therefore records the census, and the 2026-12-20 figures
(117 heads including main, 15 open PRs) are out of date and are not carried forward
as current.

## Why MASTER-PLAN.md was not edited

The task's design forbids editing `MASTER-PLAN.md`. The NET STATE compression removed
the earlier snapshot, and its rule keeps evidence in records and notes. Evidence for
this census lives in this plan note instead.
