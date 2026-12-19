# Audit fixtures

Golden inputs for the `rmd audit` rung (MASTER-PLAN §6 process proposals, P36).

## Why these files are byte-identical copies

Each `recon-YYYY-MM-DD.md` here is a verbatim copy of an audit pass, stored **unedited**. They are
fixtures, not documentation: the audit rung's own acceptance test is that a scoped re-run
*reproduces* the findings in one of these files from source. Editing a fixture — even to fix a typo
or correct a stale `file:line` — silently changes the target the rung is measured against, so
corrections belong in the task that acts on a finding, never in the fixture.

Read them as **a snapshot of what was true on their date**, not as current state. Several findings
in the 2026-07-21 pass were fixed within hours of it being written.

## `recon-2026-07-21.md` — fixture #1

An external fresh-eyes production-readiness review: 36 findings across 8 pillars, every one labelled
OBSERVED or INFERRED, with the backlog read only *after* findings were frozen so the tracked ratio
measures real blind spots rather than confirmation.

It is fixture #1 for two rungs:

- **the audit rung (T2 monthly)** — first acceptance test: reproduces >= 80% of these 36 findings
  from source
- **the intake rung** — the manual pass that turned this document into filed tasks, amendments,
  doctrine and a process proposal is the worked example the automated intake is measured against.
  Its required output contract is this document's own Top-10 schema: a finding table with
  severity/effort/tracked columns, and recommendations carrying falsifier-shaped acceptance criteria.

### Known corrections to this fixture

Recorded here rather than in the file, because the fixture stays byte-identical. Each was found by
spot-verifying evidence at `file:line` before filing the corresponding task — the distrust-the-report
discipline the intake rung inherits.

- **R-1** — the audit reports the escalation dedup as an "in-memory Set" that resets across restarts.
  It is in fact already ledger-derived and cross-boot (`dispatch.circuit_broken.escalated`). The real
  defect was ordering: the marker was written only *after* a successful `gh` call, so a throwing call
  recorded nothing and every boot retried. Fixed in #472.
- **R-1 liveness** — the loop had already stopped when intake began. Last boot 06:03:57, four hours
  before. It landed as a latent CRIT, not a live incident.
- **R-35** — the audit implies a stale lock blocks work. `acquireInflightLock` already steals a
  dead holder's lock, so it never blocked dispatch. The harm is operator legibility only: a
  circuit-broken task is never re-dispatched, so nothing ever clears its lock. Fixed in #477.

## `recon-2026-09-05.md` — fixture #2

A second fresh-eyes pass, this time with the codebase at ~170k source lines and ~1,080 task
shards: 59 findings across nine pillars (the ninth, "Generality & console-first", grades the tree
against the harness's own stated goal — any repository, every operator interaction through the
console). Eight parallel sweeps; every top finding re-verified at `file:line` or by re-running the
sweep's reproduction script. Backlog read only after the findings were frozen: 14 of 59 at least
partially tracked, 45 novel, clustering in the assurance plane's own executor, per-tick cost,
structure and test-suite economics.

Unlike fixture #1 it landed with its own doc-class corrections in the same PR (its §9 lists them),
so the doc drift it reports (R-46, R-47, R-52, R-53, R-56) was already repaired at the fixture's
own commit. Everything else it reports was still open at that commit.

### Known corrections to this fixture

None yet. Record them here, never in the file.

## W1-T15353 record locator

The W1-T15353 ec62f523aa77cb950411aa3264788db4eb902fd0 task record is in the private ops catalog,
`craigoley/remudero-ops`, under `plan/tasks.d/`; its verified source head is
[`ec62f523aa77cb950411aa3264788db4eb902fd0`](https://github.com/craigoley/remudero/commit/ec62f523aa77cb950411aa3264788db4eb902fd0).

W1-T15353 shard filename: W1-T15353-locate-the-record-of-the-cpupsilowpct-calm-line-task-and-write-where-its.yaml

## W1-T11274 record locator

W1-T11274 has no shard under `plan/tasks.d/` and no entry in `plan/tasks.yaml`, `MASTER-PLAN.md`,
`DECISIONS.md`, or `LEARNINGS.md` in this checkout. Its remaining mentions here are the
[stranding incident](../../plan/feedback/incident-a999062e59cfd18a.yaml) (298.28 minutes,
`toolchain:3`) and a [task-ID reservation test](../../test/plan/a-next-task-id-can-request-a-larger-bounded-range.test.ts)
that uses the ID as a probe. The earlier task brief also cites a next-runnable summary in
`docs/ORIENTATION.md` that listed medium risk and `depends_on: W1-T11129`.

[PR #20823](https://github.com/craigoley/remudero/pull/20823) moved the record to the private ops catalog,
`craigoley/remudero-ops`. The criteria live in the [`acceptance:` block of the W1-T11274 shard](https://github.com/craigoley/remudero-ops/blob/main/plan/tasks.d/W1-T11274-the-review-cpu-band-keeps-the-ruled-recovery-point.yaml#L33).
They stay in the private ops catalog until the operator copies them into a plan shard in this repository.

The 2026-11-03 operator ruling set `cpuPsiLowPct` to 15 in [plan/policy.yaml](../../plan/policy.yaml).
The CPU shed uses that recovery watermark as the calm line above which it can reduce review capacity.
W1-T11129 merged in
[PR #16523](https://github.com/craigoley/remudero/pull/16523), so there is no open `depends_on` edge.

## W1-T16248: the five refused fix rounds behind W1-T13123

Measured 2026-12-16 from the host ledger. Three of the five refusals share one cause, and it has been fixed since 2026-11-14. The
other two have a cause each: one is fixed, and one still happens.

### Which five rows

The five are `fix.round_reapply_refused` rows. W1-T13123 was filed because the scout counted five of them in the seven days before
its filing, two in the older half and three in the newer. Its id was reserved on 2026-11-16 at 02:38Z, and the seven days before
that hold exactly these five, split the same way. The next row came at 16:47Z that day. The W1-T13123 fix run itself
(`work-fix-dispatch-W1-T13123-1796515827420-ffa1`) logged no refusal of this kind. It only reported that it could not read these.

Every row has the step `fix.round_reapply_refused` and comes from a `work-fix-dispatch-*` run. The reasons are verbatim.

| Row | Time (UTC) | Task and pull request | Cause |
| --- | --- | --- | --- |
| fix-dispatch-refusal-row-1 | 2026-11-11T18:07:11.685Z | W1-T11170, #17804 | A |
| fix-dispatch-refusal-row-2 | 2026-11-12T12:43:05.331Z | W1-T12241, #18110 | A |
| fix-dispatch-refusal-row-3 | 2026-11-13T05:20:00.910Z | W1-T12204, #18221 | A |
| fix-dispatch-refusal-row-4 | 2026-11-14T14:07:26.555Z | W1-T12553, #18419 | B |
| fix-dispatch-refusal-row-5 | 2026-11-15T05:48:46.813Z | W1-T12526, #18550 | C |

```text
row 1: the remote tip was unreadable: WorktreePointerRefusedError: worktree-git: refusing a host git call into /home/node/Remudero/worktrees/sweep-W1-T11170-1794419855072: the worktree has no .git entry (recorded gitdir <none>, .git entry <absent>) — nothing was run (W1-T6106)

row 2: the remote tip was unreadable: WorktreePointerRefusedError: worktree-git: refusing a host git call into /home/node/Remudero/worktrees/sweep-W1-T12241-1794487045806: the worktree has no .git entry (recorded gitdir <none>, .git entry <absent>) — nothing was run (W1-T6106)

row 3: the remote tip was unreadable: WorktreePointerRefusedError: worktree-git: refusing a host git call into /home/node/Remudero/worktrees/sweep-W1-T12204-1794545634590: the worktree has no .git entry (recorded gitdir <none>, .git entry <absent>) — nothing was run (W1-T6106)

row 4: the remote tip was unreadable: Error: Command failed: git -C /home/node/Remudero/worktrees/sweep-W1-T12553-1794664154169 fetch origin refs/heads/run-W1-T12553-1794619058000
fatal: couldn't find remote ref refs/heads/run-W1-T12553-1794619058000

row 5: merging c952583 did not complete cleanly: Command failed: git -C /home/node/Remudero/worktrees/sweep-W1-T12526-1794720468496 merge --no-edit c952583a73e7fb6c3f7525598b8f6927297feff8
```

### fix-dispatch-recurring-cause

**Cause A, rows 1 to 3: the fleet deleted the round's worktree while the round was still running.** A `worktree.prune` row names
each of the three worktrees as removed:

| Row | Pruned by | Prune row | Refused |
| --- | --- | --- | --- |
| 1 | the daemon | 2026-11-11T18:04:55Z | 2 min 16 s later |
| 2 | a triage run starting up | 2026-11-12T12:43:05.898Z | 0.6 s earlier, with the folder already gone |
| 3 | a triage run starting up | 2026-11-13T05:19:14Z | 46 s later |

In row 2 the prune logs after it finishes. The round's own git error 0.7 s before that row already says the folder does not exist.
All three pull requests were still open, and none of the three finished commits was pushed.
[PR #18400](https://github.com/craigoley/remudero/pull/18400) (W1-T12537, merged 2026-11-14T03:25Z) gave a sweep fix round a run
lock, so a prune keeps its worktree. That change counted 30 rounds stopped this way from 2026-11-11 to 2026-11-13. From then to 2026-12-16T12:54Z, no `fix.round_reapply_refused` or `fix.push_failed`
row gives this reason.

**Cause B, row 4: the pull request merged while the round ran.** #18419 merged at 13:59:31Z and its branch was deleted. The round
tried to fetch that branch 8 minutes later. This still happens: seven rows give this reason from 2026-11-14 to 2026-12-16, the
latest at 2026-12-16T00:24:13Z for W1-T16324. Nothing needed was lost here, because the pull request had already merged, but the
round still counts as a failed push.

**Cause C, row 5: someone else pushed to the branch while the round ran.** The tip `c952583` was committed from the operator's account at
05:13Z, two minutes after the round started at 05:10Z. The merge of the two did not complete, and #18550 merged with that tip. The row does not keep
git's list of conflicted files, so a content conflict is the likely reading, not a recorded one.
[PR #21739](https://github.com/craigoley/remudero/pull/21739) (W1-T13123, merged 2026-12-06) now records a conflict with a newer tip
as `fix.round_reapply_superseded`. The last failed-merge refusal is from 2026-12-05, and nine superseded rows have followed.

### fix-dispatch-reason-scope

| Row | Scope | Where the fix belongs | State |
| --- | --- | --- | --- |
| 1 | in-scope | the fix round's run lock and the worktree prune | fixed by #18400 |
| 2 | in-scope | the same | fixed by #18400 |
| 3 | in-scope | the same | fixed by #18400 |
| 4 | in-scope | `src/lib/fix-round-reapply.ts`: a branch deleted by a merge should end the round as superseded | open |
| 5 | in-scope | `src/lib/fix-round-reapply.ts` | fixed by #21739 |

None of the five reasons is out-of-scope: this repo's code produced each one and can change it. Only row 4 still needs work.

### How this was measured

The counts come from 480 ledger archives rotated between 2026-11-10T16:01Z and 2026-12-16T12:54Z, plus the live ledger file. Archives from
2026-11-06 on were also read for this step, and the first row in them is row 1. Merge times come from GitHub.

### W1-T16248 source record and refusal run identities

W1-T16248-record-location — The source task is the [W1-T16248 shard in `craigoley/remudero-ops`](https://github.com/craigoley/remudero-ops/blob/7728db26f93212112f1d438936e9269c43f4c792/plan/tasks.d/W1-T16248-record-the-five-fix-dispatch-refusal-reasons-and-assess-their-cause-and.yaml). Its origin identifies the W1-T13123 follow-up that commissioned the audit published in [PR #22497](https://github.com/craigoley/remudero/pull/22497).

The [original host-ledger audit](https://github.com/craigoley/remudero/blob/94b2c2346bc5b45922469d6c080c2c3fe85ab28c/docs/audits/README.md#L90-L154) supplies the exact `fix.round_reapply_refused` timestamps, error text, and prune correlations. This checkout had no staged ledger extract with those refusal rows. Searches of the core and ops repositories for the timestamps and task-specific `work-fix-dispatch-*` IDs, plus the five PR discussions, yielded no further run identities. The [child launcher](https://github.com/craigoley/remudero/blob/50abb3f4033577f9a329be58c55fa70cdb7a7abb/src/lib/run-child.ts#L833) adds a random suffix, so worktree and PR branch names cannot supply missing IDs.

fix-dispatch-refusal-row-1-run-identity — `2026-11-11T18:07:11.685Z`, W1-T11170, [#17804](https://github.com/craigoley/remudero/pull/17804). The matched run is `work-fix-dispatch-W1-T11170-1794418817552-9801`. [Ledger extract 3](../recon/fix-push-failed-lease-correlation.md#independently-identified-examples-from-the-wider-extract) records `fix.push_failed` 1 ms later with the same task, worktree, and missing-`.git` error. [The historical push path](https://github.com/craigoley/remudero/blob/50abb3f4033577f9a329be58c55fa70cdb7a7abb/src/run-task.ts#L11268-L11279) logs the refusal before rethrowing the push error. GitHub shows the PR merged at `19:18:34Z`, after the refusal. The daemon prune reported in the audit was in scope for the [run lock added by #18400](https://github.com/craigoley/remudero/commit/f10a2ad62e9184bb896bd61785af8f6ca184878e).

fix-dispatch-refusal-row-2-run-identity — `2026-11-12T12:43:05.331Z`, W1-T12241, [#18110](https://github.com/craigoley/remudero/pull/18110). Exact `run_id` unavailable. The audit’s `WorktreePointerRefusedError` names `sweep-W1-T12241-1794487045806`, and the triage prune for that path was logged at `12:43:05.898Z` after the directory was already gone. GitHub shows the PR merged at `15:49:33Z`, after the refusal. The [missing-`.git` guard](https://github.com/craigoley/remudero/blob/50abb3f4033577f9a329be58c55fa70cdb7a7abb/src/lib/worktree-git.ts#L195) matches the error, and the prune was in scope for the run lock added by #18400.

fix-dispatch-refusal-row-3-run-identity — `2026-11-13T05:20:00.910Z`, W1-T12204, [#18221](https://github.com/craigoley/remudero/pull/18221). Exact `run_id` unavailable. The audit’s `WorktreePointerRefusedError` names `sweep-W1-T12204-1794545634590`, which the audit ties to the `05:19:14Z` triage prune. GitHub shows the PR merged at `08:48:19Z`, after the refusal. The same missing-`.git` guard applies, and the prune was in scope for the run lock added by #18400.

fix-dispatch-refusal-row-4-run-identity — `2026-11-14T14:07:26.555Z`, W1-T12553, [#18419](https://github.com/craigoley/remudero/pull/18419). Exact `run_id` unavailable. GitHub identifies the exact head `run-W1-T12553-1794619058000` named in the failed fetch and shows it merged at `13:59:31Z`, 7 min 55.555 s before the refusal. The ref was absent when the round fetched it. The [re-apply fetch and refusal path](https://github.com/craigoley/remudero/blob/0a1e95e3fdff16ed7003c7bf18ad32fe88a384e6/src/lib/fix-round-reapply.ts#L61-L108) puts the handling of this merged-and-deleted head in scope for this repo.

fix-dispatch-refusal-row-5-run-identity — `2026-11-15T05:48:46.813Z`, W1-T12526, [#18550](https://github.com/craigoley/remudero/pull/18550). Exact `run_id` unavailable. The audit’s failed merge names [`c952583a73e7fb6c3f7525598b8f6927297feff8`](https://github.com/craigoley/remudero/commit/c952583a73e7fb6c3f7525598b8f6927297feff8), committed at `05:13:15Z`. GitHub records that same SHA as the PR head when it merged at `06:32:57Z`. Handling a conflict with a newer head was in scope for [#21739](https://github.com/craigoley/remudero/commit/b43ecec357), which records supersession when Git reports conflicted paths. The specific Git failure in this row remains unconfirmed beyond the failed merge command.
