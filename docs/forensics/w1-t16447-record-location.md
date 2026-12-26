# W1-T16447 task record location

W1-T16447's task record remains in the separate private ops catalog under its original ID.

W1-T16447 catalog verdict: found

- Catalog: `craigoley/remudero-ops`, `refs/heads/main` (the catalog's `origin/main`).
- Catalog commit read: `02f91dbce3def0a2658dda7e8a7decd8b6c68cd3`.
- Shard: `plan/tasks.d/W1-T16447-a-forensic-report-names-the-commit-that-held-or-dropped-the-plan-record.yaml`.
- Blob SHA: `a9bf28624252c9199d6ca4d527698d5a73cb656f`.
- Exact record ID verified: `W1-T16447`; recorded status: `merged`.

The status above is the record's field, not an independent determination of an implementation PR's merge state.
The private record body and review reasons are omitted. No task record was created, edited or re-filed.

## Searches performed

These reads were performed on 2026-12-23, starting from the earlier
[W1-T16179 provenance note](w1-t16179-record-provenance.md) and
[W1-T13590 record-location note](followup-w1-t13590-task-record.md).
The installed `findTaskInCatalogs()` in `src/lib/task-lookup.ts` was inspected;
the catalog reads below used the authorized GitHub connector directly, without reading host configuration.

### Public repository

`git ls-remote origin refs/heads/main` freshly read `craigoley/remudero` main as
`c6b001e22460ec4c8f0df0a032db38e302eb26a1`, matching the local `origin/main` ref.
The worker HEAD was `13cf897a01f2a95c1c34ae134c6093230db0c6db`, one commit behind that snapshot.

- `git grep -n -F 'W1-T16447' origin/main -- plan/` returned no match.
  This searches plan contents, including `plan/tasks.yaml` and `plan/tasks.d/`.
  The same search at HEAD also returned no match.
- Positive control: `git grep -n -F 'id: W1-T6153' origin/main -- plan/` found
  `plan/tasks.d/W1-T6153-the-test-slow-gate-refused-7-pull-requests-in-this-window-and-each-was-r.yaml:1`.
  The same control also matched at HEAD.
- `git log origin/main --format='%H %s' -S W1-T16447 -- plan/` returned no change
  in the public plan history reachable from that pinned main.
  The equivalent control with `-S W1-T11114 -- plan/tasks.d/` found changes,
  including its move to the ops catalog at `5c0bd3abbb27be2f4b9c720ceefa40462060d133`.

These results describe the public plan only; they cannot establish that a task was never filed.

### Separate ops catalog

All requests below used the authorized GitHub connector for `craigoley/remudero-ops`.
The reads succeeded; none was refused.

1. `GET /repos/craigoley/remudero-ops/git/ref/heads/main` pinned the catalog commit above.
2. `GET /repos/craigoley/remudero-ops/git/trees/02f91dbce3def0a2658dda7e8a7decd8b6c68cd3?recursive=1`
   returned a complete tree (`truncated: false`) containing 3,752 task-shard blobs.
   Filtering its paths for `W1-T16447-` found the shard and blob SHA above.
3. `fetch_file(repository_full_name="craigoley/remudero-ops", path=<shard>, ref="02f91dbce3def0a2658dda7e8a7decd8b6c68cd3")`
   confirmed the exact ID, blob SHA and recorded status.
4. `GET /repos/craigoley/remudero-ops/commits?sha=02f91dbce3def0a2658dda7e8a7decd8b6c68cd3&path=<shard>&per_page=100&page=1`
   (with the shard path URL-encoded) returned two commits. Each commit's file metadata
   and the shard at that revision were read, checking the exact ID in both historical versions:

   | Catalog commit | UTC date | Path change | Blob SHA | Recorded status |
   | --- | --- | --- | --- | --- |
   | `0b3ca80f9217355bcb2a517543b9754514cb360e` | 2026-12-09 | added | `7be8b4068d5f7fb628a08331cc3e5bc9cc88adf5` | `queued` |
   | `cb20f4415b03550db3799b93e5f1fe6137dbd72f` | 2026-12-16 | modified | `a9bf28624252c9199d6ca4d527698d5a73cb656f` | `merged` |

This path history establishes a filing under the original ID and a retained record at the pinned catalog main.
It is not a search of every catalog branch or every possible former path.
