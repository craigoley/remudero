# W1-T15692 fix-round identities

The authoritative ops task record selects the two failed fix rounds for PR #21079.
W1-T15692 investigated those rounds, which ran against W1-T15064's PR.

```text
Resolution: W1-T15692 -> task-record=plan/tasks.d/W1-T15692-name-the-cause-of-the-two-fix-round-pushes-that-never-landed-from-their.yaml; rounds=work-fix-dispatch-W1-T15064-1795758073164-0726:1:1795758821029, work-fix-dispatch-W1-T15064-1795781004766-f784:1:1795781656157
```

## How the record selects the pair

The record is in `craigoley/remudero-ops` at commit
`9bc996e39105dff4dc55844a37ffe2431f3e724a`, blob
`270e2fdaabbfe6b78cde47c2682c245e3bc993cb`. Its first two acceptance criteria
select the `fix.done` rows for the runs ending `0726` and `f784`. The rationale
ties both to the November 28 follow-up on PR #21079. Together, the PR number,
event and run suffixes select the two rows below. The later `1f72` run cited in
the rationale is the source of the follow-up. [Pinned ops task record](https://github.com/craigoley/remudero-ops/blob/9bc996e39105dff4dc55844a37ffe2431f3e724a/plan/tasks.d/W1-T15692-name-the-cause-of-the-two-fix-round-pushes-that-never-landed-from-their.yaml#L17-L33)

| Selected run suffix | Full `round_id` | `fix.done` timestamp (UTC) | Location in the earlier report |
| --- | --- | --- | --- |
| `0726` | `work-fix-dispatch-W1-T15064-1795758073164-0726:1:1795758821029` | `2026-11-27T06:27:11.245Z` | Extract line 967, [report lines 24–28](../fix-push-failure-causes.md#round-ending-0726) |
| `f784` | `work-fix-dispatch-W1-T15064-1795781004766-f784:1:1795781656157` | `2026-11-27T13:08:15.667Z` | Extract line 988, [report lines 54–58](../fix-push-failure-causes.md#round-ending-f784) |

GitHub confirms that PR #21079 used head branch
`run-W1-T15064-1795745219794`, the branch named in both push rejections.
PR #22472 carries the `Remudero-Task: W1-T15692` trailer and the same two
suffix-based criteria as the catalog. It merged as
`11e1e0d6a7db6ff51c3714dac0eedb0fe051a4a8`, adding the earlier report. The IDs
therefore retain the W1-T15064 prefix of the fix runs, while W1-T15692 identifies
the investigation that received the extract. [Fix target PR #21079](https://github.com/craigoley/remudero/pull/21079) · [Investigation PR #22472](https://github.com/craigoley/remudero/pull/22472)

## Evidence limits

The public `remudero` snapshot at `1eb500b1f2880bb0882e148cf703d9c095fcf9c9`
had 5,350 task shards. A literal search of `plan/` and `MASTER-PLAN.md` found
no W1-T15692 reference and did find the W1-T10000 control shard. The pinned ops
record establishes custody outside that public plan tree.

The earlier report says it parsed 1,927 extract rows and found one `fix.done`
row for each exact run ID. Its blob is identical on the investigation PR head,
the merge commit and the inspected `origin/main` snapshot. The raw extract and
its coverage summary were unavailable in this checkout, and the host ledger
was outside this worker's read access. The timestamps, row numbers and push
details above come from the retained report. The catalog and stored PR body
establish intent independently of the extract filename. The actual remote head
at either rejection and who moved it remain unknown.
