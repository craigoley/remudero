# Triage record PR state and historical base staleness

Evidence checked on 2026-12-17 at checkout HEAD and cached `origin/main`
`8e31e40c6fc8c28e49f2b9694962cd606d0ba30f` (behind-count: 0).
During validation, the shared cached ref advanced to
`e5779ad7fac308ce1f97915e43da0c6b15fd97f2` (behind-count: 1).
The counts below use the initial pinned snapshot, not the moving ref.
This is a historical comparison with harness-supplied `gh` evidence and new
read-only GitHub connector evidence (checked 2026-12-17, approximately 05:30–05:35 UTC).
Live main was not read. The repository is not shallow (`git rev-parse --is-shallow-repository`: false).

## RECORD-PR-STATE

The **W1-T16628 record filing PR** is
[craigoley/remudero-ops#3857](https://github.com/craigoley/remudero-ops/pull/3857),
**MERGED** at **2026-12-11T18:10:25Z**, targeting **`main`**, with merge commit
**`2cc8e1f948c4672e28f4bf85aecbe7ae6cc6d82e`**. The API's base SHA is
`2d9504a2a2c02b7d82ea7714a201d9241d54a78c`; this is the returned base SHA,
not a measurement of the triage worktree's creation SHA.

Identity evidence: GitHub connector `search_prs` for `W1-T16628` in
`craigoley/remudero-ops` found #3857. `list_pr_changed_filenames` confirms it
changes `plan/tasks.d/W1-T16628-a-created-path-is-a-declared-path.yaml`;
`get_pr_info(repository_full_name="craigoley/remudero-ops", pr_number=3857)`
returned the state, timestamp, base and merge SHA above. This identifies the
record filing, separately from the implementation PR #22065. No retained
triage-run receipt links its particular worktree to #3857, so that stronger
provenance claim remains unverified.

These are **connector/API reads, not `gh` executions**. The required
`gh pr view 3857 --repo craigoley/remudero-ops` result was not supplied and was
not run: this worker is prohibited from running `gh`. Its result remains
unmeasured by that command; the live metadata above is independently API-verified.
The host-side W1-T16832 task record was read through `fetch_file` in
`craigoley/remudero-ops`; absence from this checkout does not date the checkout.
The destination note does not exist on cached `origin/main`, so its three
heading proofs did not already pass there.

The supplied `gh` read is the harness's command at
**2026-12-17T05:15:32.342Z**:

```sh
gh pr view 3901 --repo craigoley/remudero --json number,title,state,headRefName,baseRefName,createdAt,closedAt,mergedAt,mergeCommit
```

It returned [PR #3901](https://github.com/craigoley/remudero/pull/3901) as
**MERGED**, targeting `main`, merged at **2026-09-04T13:21:51Z**, with merge commit
`923a346b41895926e7bfdd3ce69060bd988579c6` and head
`run-W1-T2660-1788522282191`. Its title is
“feat(serve): render measurement_cadence.ran rows on the console (W1-T2660)”.
`baseRefName: main` is a branch name, not the base commit SHA at creation.
This result establishes #3901's state, not that it is the intended record PR or
that a particular triage worktree actually has that HEAD.

`git show ec65440052bc183aaf4b169f0dfcc8c1ec3d4bdc --stat` identifies
[core PR #22065](https://github.com/craigoley/remudero/pull/22065) as the
created-path scope implementation, changing five source/test files and no plan
record. The current `docs/ORIENTATION.md` snapshot has no W1-T16628 entry.
The missing local record is explained by its **separate ops repository**;
it does not prove this checkout predates the record filing.

Repository qualification also matters for #3901. A separate live connector
`get_pr_info` read of
[craigoley/remudero-ops#3901](https://github.com/craigoley/remudero-ops/pull/3901)
returned **MERGED**, `main`, **2026-12-12T00:10:24Z**, merge SHA
`b8801984364107d272e1ef7163e67ba0bc74dd7b`, base SHA
`6af444080923b50d2651b77d3055f4518989482d`, head `feedback-landing`.
Its title is “chore(feedback): land pending filings”. Neither the bare number
nor the supplied core-repository `gh` result establishes which #3901 was the
triage worktree's base. Do not substitute the ops SHA into the core history count.

## BASE-STALENESS

[PR #22057](https://github.com/craigoley/remudero/pull/22057) denotes a historical
integration on main, **not this checkout's main tip**. Its local commit is
`b01d99a04640c10d1cf8aaad43890667a1fa4296`, dated
**2026-12-11T23:46:49Z**, titled “chore(feedback): land pending filings (#22057)”.
`git show` reads that commit directly; its message names the durable-inbox bridge.
Both that commit and #3901's supplied merge SHA are ancestors of cached main.
Connector `get_pr_info` for `craigoley/remudero#22057` independently returned
`merged: true`, merged at **2026-12-11T23:46:50Z**, base `main`, and that same
merge SHA. Thus #22057 is API-confirmed **MERGED**, rather than merely a
PR-labelled Git commit. Its `gh pr view` result remains unmeasured.

Treating #3901's merge SHA as the requested historical baseline, the range
**(#3901, #22057]** contains:

- **12,948 distinct PR numbers on first-parent integration commits**:
  12,921 squash-style `(#N)` subjects and 27 `Merge pull request #N` subjects.
- Seven other first-parent commits, for **12,955 first-parent commits** total.
- **13,030 commits** when side histories are included.

Thus the history-derived merged-PR count is **12,948 including #22057**, or
**12,947 strictly between the endpoints**. This is not an API census of merge
states. Subtracting PR numbers or counting every Git commit would count different
units. Reproduce the integration-label count with this read-only query:

```python
import re
import subprocess

base = "923a346b41895926e7bfdd3ce69060bd988579c6"
end = "b01d99a04640c10d1cf8aaad43890667a1fa4296"
subjects = subprocess.check_output(
    ["git", "log", "--first-parent", "--format=%s", f"{base}..{end}"],
    text=True,
).splitlines()
ids = []
for subject in subjects:
    match = (re.search(r"\(#(\d+)\)$", subject)
             or re.match(r"Merge pull request #(\d+) ", subject))
    if match:
        ids.append(match[1])
print(len(subjects), len(ids), len(set(ids)))  # 12955 12948 12948
```

Positive controls: the newest first-parent row is #22057 itself; the oldest is
`6a7e6d0ae1b08aef174c8b0956abe624e31ae1c4` (#3913). The complete range reaches the
specified endpoint, rather than stopping at a date-filtered snapshot.
`git rev-list --count b01d99a04640c10d1cf8aaad43890667a1fa4296..8e31e40c6fc8c28e49f2b9694962cd606d0ba30f`
returns **570**, explaining why the previous **13,600** all-commit count to cached
main is not the answer to the #22057 comparison. Live-main lag and the actual
triage worktree's base remain unmeasured.

## BASE-CAUSE

**The proposed cause, an unsynced operator checkout determining a new triage
worktree's base, does not describe the production creation path.** Rechecked at
HEAD `8e31e40c6fc8c28e49f2b9694962cd606d0ba30f` on 2026-12-17, 05:37 UTC:

- `triageCommandLocked` selects the filing repository and either resumes a
  publication receipt or calls `addLaneWorktree` (`src/run-task.ts:35200–35205`).
  `openArchitectFilingTarget` creates a separate public source view when filing
  in the ops repository (`src/run-task.ts:35852–35864`). Those repositories have
  independent histories; their PR numbers are not a shared clock.
- `addLaneWorktree` supplies **`origin/main`**, not the operator's HEAD, to
  `addLockedRunWorktreeAsync` (`src/run-task.ts:23299`). That function calls
  `worktreeAddAsync` (`src/run-task.ts:23391`).
- `worktreeAddAsync` **fetches before adding the worktree**, records its created
  base, independently reads the remote head, and attempts a fast-forward if the
  remote moved (`src/lib/worker.ts:7425–7481`). It then calls
  `assertWorktreeBaseCurrent` (`src/lib/worker.ts:7492`), which throws on a known
  mismatch (`src/lib/worker.ts:6843–6845`). An unreadable remote instead logs
  `worktree.base_uncheckable` and proceeds; that is a distinct, observable case,
  not proof that this incident took it.
- Only after selecting the worktree does triage select `entryRoot` and call
  `readFeedbackEntry` (`src/run-task.ts:35207`, `:35245`). Reading a fresh
  feedback entry does not reset an existing publication worktree.

This is not just a later repair: read-only `git show` of the historical
`b01d99a04640c10d1cf8aaad43890667a1fa4296` (#22057) shows the same chain at
`src/run-task.ts:37348`, `:24703`, `:24795` and the fetch, independent remote
read, catch-up and currency check at `src/lib/worker.ts:7420–7495`.
Consequently a stale operator HEAD alone is insufficient to explain the alleged
#3901 base. A resumed receipt, a remote-read failure, or elapsed time after
creation would require that run's evidence before being named as its cause.

The proposed ownership premise is stale:

- `plan/tasks.yaml:3430` identifies W1-T243, the feedback durability bridge.
  Lines 3500–3503 mark it `status: blocked` **and `retirement: closed`**, with an
  operator closure dated 2026-10-01. It cannot be cited as an open remedy.
- `plan/tasks.yaml:9266` identifies W1-T60. Its design explicitly avoids mutating
  the operator checkout; lines 9302–9305 also mark it blocked and retired closed.
  Its concern is fetching and dispatching from origin/main, not pulling every
  existing checkout forward.
- `plan/tasks.yaml:11894` identifies W1-T126, daemon process freshness. The record
  has no explicit `status` or `retirement` field before W1-T127 at line 11965;
  absence of those fields does not prove it is open or queued. Connector
  `get_pr_info` for [core PR #824](https://github.com/craigoley/remudero/pull/824)
  confirms **MERGED**, **2026-07-28T23:18:22Z**, merge commit
  `2626f1a672682546daf7126840fff675202495aa`, base `main`, with the exact
  `Remudero-Task: W1-T126` trailer. `git show` of that SHA confirms the pure
  daemon freshness change. W1-T126 is therefore not an open owning task.
  Process restart is also distinct from worktree sync.

**Cause established for the apparent inconsistency:** the diagnosis treats an
absent ops record as evidence of an old core checkout and compares unqualified
PR numbers across repositories. The record filing's live API response also names
an operator branch, `run-unfiled-179701246778561`, not a `run-TRIAGE-*` branch.
It establishes no link from that filing to a triage worktree at core #3901.

**Open owning task for the stale-checkout contribution: W1-T79.** Its plan entry
(`plan/tasks.yaml`, “CLI self-freshness”) remains `status: queued` and directly
owns the behavior implicated when a checkout's CLI is behind `origin/main`: it
requires a clean behind checkout to sync and execute the new code. W1-T60 is
closed and concerns dispatching the plan from `origin/main`; it does not make an
already-running CLI current. W1-T79 is therefore the open task that owns this
identified cause: a checkout can be stale when it invokes triage because no
shipped CLI entry freshness mechanism advances it. This explains why triage can
run old code against a fresh `origin/main` worktree.

The exact historical worktree-base cause for the purported #3901 incident is
still unproven: no retained run receipt identifies its repository, creation
base, remote-head observation, `worktree.base_uncheckable` event, or resumed
publication receipt. The note names the known open owner for the stale-checkout
cause without claiming those missing incident-specific facts. W1-T79 is a
separate remedy proposal and is not filed by this recon task.
