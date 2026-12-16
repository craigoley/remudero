# Causes of the two fix-round push failures

Both rounds failed to land because Git rejected their force-with-lease pushes with
`stale info`. Each retained `fix.done` row records the cause as
`"push_failure_cause": "git-push-failed"` and the push outcome as `failed`.

## Evidence and limits

Source: the supplied `.rmd-evidence/W1-T15692.ledger.ndjson` extract, selected by
`step == "fix.done"` and the exact `run_id` below. Parsing all 1,927 rows found
exactly one row for each run. The accompanying summary reports a window from
2026-11-16T08:44:00.884Z (inclusive) to 2026-12-16T08:44:00.884Z (exclusive),
with one live source, zero plain archives, 440 gzip archives, and no unread
archives. The extract's newest timestamp is 2026-12-16T07:38:54.223Z.
Archive coverage is reported by the supplied summary, not independently re-read.

The field producer is `fixRoundLandingFields` in `src/cli/commands/fix.ts`
(lines 1902–1907 in the inspected checkout), spread into `logFixDoneRow`
(line 6663). For a non-landed push it writes `subtype: "push_failed"`, copies
`landing.cause` into `push_failure_cause`, and stores at most 500 characters of
`landing.reason` in `push_failure_reason`. The quotations below come from those
ledger fields; no worker transcript was used.

## Round ending 0726

- Run: `work-fix-dispatch-W1-T15064-1795758073164-0726`
- Round: `work-fix-dispatch-W1-T15064-1795758073164-0726:1:1795758821029`
- `fix.done` timestamp: `2026-11-27T06:27:11.245Z`; extract line 967; PR #21079.

Selected fields, quoted verbatim from the row:

```json
{
  "subtype": "push_failed",
  "fix_outcome": "NOT_LANDED",
  "worker_subtype": "success",
  "worker_fix_outcome": "FIXED",
  "push_outcome": "failed",
  "push_failure_cause": "git-push-failed"
}
```

The `push_failure_reason` contains this rejection line verbatim:

```text
 ! [rejected]            fe6f8cc86a2d0df3ef04afa97c1af24e1bbc11fe -> run-W1-T15064-1795745219794 (stale info)
```

Its command used
`--force-with-lease=refs/heads/run-W1-T15064-1795745219794:ccdf7aef98c9abab138f710d401d266b852a0911`.
The recorded push failure is a stale lease rejection, despite the worker's
`FIXED` result.

## Round ending f784

- Run: `work-fix-dispatch-W1-T15064-1795781004766-f784`
- Round: `work-fix-dispatch-W1-T15064-1795781004766-f784:1:1795781656157`
- `fix.done` timestamp: `2026-11-27T13:08:15.667Z`; extract line 988; PR #21079.

Selected fields, quoted verbatim from the row:

```json
{
  "subtype": "push_failed",
  "fix_outcome": "NOT_LANDED",
  "worker_subtype": "success",
  "worker_fix_outcome": "FIXED",
  "push_outcome": "failed",
  "push_failure_cause": "git-push-failed"
}
```

The `push_failure_reason` contains this rejection line verbatim:

```text
 ! [rejected]              4ab42ad313abc50325ee9b8b2dc53159af2d58a7 -> run-W1-T15064-1795745219794 (stale info)
```

Its command used
`--force-with-lease=refs/heads/run-W1-T15064-1795745219794:da7d550bfc635c326ff6b1d903361708f9a65ec6`.
This row also records a stale lease rejection, despite the worker's `FIXED`
result. Neither row identifies who changed the remote branch or its actual head
at rejection; attributing that change would require additional evidence.
