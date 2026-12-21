# W1-T16007 authoritative record and inventory contract

Inspected 2026-12-18. This report recovers a documentation contract and its published
recommendation; it does not establish a running host inventory service.

## Search result

**Found the exact W1-T16007 task record in `craigoley/remudero-ops`, at
`plan/tasks.d/W1-T16007-determine-the-host-to-daemon-process-inventory-contract.yaml`.**
The inspected catalog revision is `f451697195ba27a86dee5b767c3e7efeb32e9ffa`.
The record's title is **Determine the host-to-daemon process inventory contract**.
Its acceptance criteria, preserved verbatim, are:

1. The daemon's PID namespace boundary, available host-side sources for process names and working directories, and a recommended transport are documented with source evidence
   — `grep: host-process-visibility: pid-namespace-boundary in docs/forensics/daemon.md`
2. The recommendation defines freshness, bounds, and unavailable-data behavior for the process inventory
   — `grep: host-process-visibility: unavailable-data in docs/forensics/daemon.md`

The record was read from the local ops repository's Git objects, rather than inferred
from neighboring task IDs or the core repository's document. Its title and both criteria
also match the stored body of [PR #22489](https://github.com/craigoley/remudero/pull/22489).
The GitHub PR API independently reports `merged: true`, merge time
`2026-12-16T11:41:07Z`, branch `run-W1-T16007-1797419633049`, the exact
`Remudero-Task: W1-T16007` trailer, and merge commit
`9c80f29d4e47c0487cccfb2f89510296375b3a17`.
Reading that commit locally confirms it changed only `docs/forensics/daemon.md`:
113 additions and one deletion.

## Catalog and history coverage

| Source | Pinned revision and coverage | Result and positive control |
| --- | --- | --- |
| Core `craigoley/remudero`, this checkout | HEAD and local `origin/main`: `4da93f7c15e927059cb8122d3fce171bcbda19c1`, committed 2026-12-18 10:24:19 UTC. Read `plan/tasks.yaml` and enumerated all 5,350 YAML shards in `plan/tasks.d/`. | No exact W1-T16007 occurrence in those catalog paths. Same catalog query finds W1-T31 in the monolith at line 8035 and W1-T10000 in its shard at line 1. |
| Core reachable catalog history | Non-shallow repository; searched all locally reachable refs, both the monolith and shard directory, for exact-ID changed lines and target-named paths. | Neither search finds W1-T16007. The same changed-line query finds W1-T11608 in `8e1410fdff548e0252611eb58d7009506be39e3f` (2026-11-13). Latest catalog history control is `30ca024a3fe36086b0636794b91b8253c200d311` (2026-12-17); these controls establish catalog history visibility, not the existence of W1-T16007 there. |
| Ops `craigoley/remudero-ops`, local checkout `/home/node/Remudero/repos/remudero-ops` | Local `origin/main`: `f451697195ba27a86dee5b767c3e7efeb32e9ffa`, committed 2026-12-18 11:06:39 UTC; monolith plus 3,075 YAML shards. Also enumerated local HEAD `aaf4ddc48a87bef4b52efbe01ed8a2e76bda9f32`, committed 2026-12-18 09:32:26 UTC, with 3,069 shards. HEAD is nine commits behind local `origin/main`. | Exact record present at both pins. `git grep -n -w W1-T16007` finds its `- id:` at line 1; mentions in W1-T17343's shard are references, not a second W1-T16007 record. |
| Ops reachable catalog history | Non-shallow repository; searched all locally reachable refs across `plan/tasks.yaml` and `plan/tasks.d/`, plus target-named path history. | Record appears in `e36733de92924f9626d941d5578896ce9305f9fa` and ratification merge `3988c47938ff98ea57eb050cb9c1aa439214210d` on 2026-12-04. Later path change: `cb20f4415b03550db3799b93e5f1fe6137dbd72f`, 2026-12-16. Direct comparison of the ratification record with the inspected ops tip changes only its status; title and acceptance are unchanged. These hits are positive controls for the ops history query. |
| Published output in core | Read `9c80f29d4e47c0487cccfb2f89510296375b3a17:docs/forensics/daemon.md` and the document at the pinned core HEAD. | Contract starts at line 138 in the merge version and line 349 at HEAD. Original proof markers are at merge lines 140/211 and HEAD lines 351/422. |

Reproducible search shapes, run separately in each repository:

```sh
git ls-tree -r --name-only origin/main -- plan
git grep -n -w W1-T16007 origin/main -- plan/tasks.yaml plan/tasks.d
git log --all --format='%H %cI %s' -G 'W1-T16007([^0-9]|$)' -- plan/tasks.yaml plan/tasks.d
git log --all --format='%H %cI %s' -- 'plan/tasks.d/*W1-T16007*'
git show f451697195ba27a86dee5b767c3e7efeb32e9ffa:plan/tasks.d/W1-T16007-determine-the-host-to-daemon-process-inventory-contract.yaml
```

The last command applies to the ops repository. The core history control uses the same
`-G` query with W1-T11608 and `-1`. Exact-ID matching excludes longer numeric IDs;
individual matches must still be checked for an actual task declaration.

Coverage limits: `git ls-remote` for core main returned the pinned core SHA during this
inspection; HEAD versus local `origin/main` was `0 0`. Ops remote freshness could not be
established: its `git ls-remote origin refs/heads/main` failed authentication. Ops local
objects, including the record and reachable history above, were readable. These searches
do not cover unfetched refs, unreachable objects, or host-side pending edits. No live
collector, deployment namespace/mount inspection, or commissioning evidence was read.
The public document's external technical references were not independently re-audited;
this report recovers the published recommendation, rather than certifying deployment.

At final validation, shared core `origin/main` advanced to
`18910f6c6f9cd06dffbbc8cda52c76551fb7c4cd` (2026-12-18 11:16:19 UTC), also
confirmed by `git ls-remote`; HEAD was then one commit behind. Its only changed path
relative to the inspected core pin is `plan/feedback/fb-1794159828278-e81fb6.yaml`.
The catalog and inventory document inspected above are unchanged, and the new report
path is still absent from that main revision.

Before editing, the W1-T17343 record was read at the ops pin. It cites no file:line
premises. Its three heading proofs did not pass on pinned core `origin/main`, because
`docs/research/w1-t16007-authoritative-record.md` was absent there. The existing
W1-T16007 documentation therefore did not already satisfy this record-location task.

## Inventory contract

The authoritative task requires documentation of the namespace boundary, material
sources, recommended transport, freshness, bounds and unavailable-data behavior.
The detailed recommendation below comes from the matching
[published contract at its merge revision](https://github.com/craigoley/remudero/blob/9c80f29d4e47c0487cccfb2f89510296375b3a17/docs/forensics/daemon.md#host-process-visibility-contract).
Its current local counterpart is [Host process visibility contract](../forensics/daemon.md#host-process-visibility-contract).
The numerical limits are proposed initial settings, not measured production settings.

- **Boundary and observations:** preserve the daemon's private PID namespace and existing
  mounts. Daemon-local `ps` and `/proc` cannot enumerate external host workloads. Start with
  a Linux host collector: host `ps` supplies PID/PPID/age; `/proc/<pid>/comm` supplies the
  short name; `readlink /proc/<pid>/cwd` supplies cwd; host boot ID and `/proc/<pid>/stat`
  start ticks distinguish PID lifetimes. Non-Linux cwd adapters are optional; unsupported
  or unreadable cwd must be explicit. Worker-filtered `doctor.ts` readings are not a full
  host inventory. Preserve observed paths and their namespace without guessing worktree
  associations. Raw argv is unnecessary and must not be published to heartbeat branches
  or general ledger rows.
- **Producer and transport:** an independently scheduled host collector gathers kernel/host
  observations, writes a versioned JSON snapshot atomically into each selected instance's
  mounted state directory, and a daemon reader consumes it for diagnostics. Bind the
  directory so rename remains visible. Continue collecting while the daemon is paused or
  busy; allow one collection in flight per host. The existing heartbeat atomic-file pattern
  and `readFleetRuntimeHealth` are precedents, not producers of process inventory rows.
  Do not tie freshness to five-minute heartbeat publication. Treat container-writable state
  as untrusted; inventory is never kill/reclaim authority and needs no Docker socket or
  host PID sharing.
- **Envelope and identity:** include version, host identity, boot ID, host namespace,
  collection start/completion times, `ok`/`partial`/`unavailable`, reasons, scanned/emitted
  counts and truncation. Rows carry host PID, PPID, start ticks, short name and nullable cwd
  with field reasons. Identity is host + boot ID + PID + start ticks; never use a host PID
  as a container-local kill target.
- **Freshness:** collect every 60 seconds with a 10-second total collection/subprocess
  deadline. Accept collection-start age at most 180 seconds, duration at most 10 seconds,
  and neither timestamp over 5 seconds in the future. Check on every use. Expired last-good
  rows remain historical with their original timestamps.
- **Bounds and validation:** inspect at most 16,384 PID entries, emit at most 4,096 rows,
  serialize at most 4 MiB and limit each cwd to 4 KiB UTF-8. Enumerate numeric PIDs
  deterministically. A reached limit yields `partial` with a reason; overlong cwd is null
  with `too-long`, never a truncated attribution path. Validate size before parsing, then
  schema, identities and fields. Retain one snapshot, use JSON escaping and deliberate
  local reader permissions.
- **Races and missing fields:** re-read start ticks after collecting each row; skip exited
  or reused PIDs and count races. Unreadable name/cwd is null with `permission-denied`,
  `exited` or `unsupported`. Incomplete rows or scans mark `partial`. Missing cwd does not
  establish idleness, death, or absence from a worktree.
- **Unavailable data:** distinguish missing file/producer, permission failure, malformed or
  oversized JSON, unsupported version, wrong host/namespace, staleness, clock skew and
  timeout with separate reasons. Publish an unavailable envelope when possible; a failed
  write leaves the previous sample to age out, without refreshing its timestamp. Only
  complete successful enumeration can establish an empty inventory. Partial/unavailable
  readings cannot prove absence or justify cleanup.
- **Commissioning:** show a known-cwd host process outside the daemon namespace, its host
  identity/start ticks, and its appearance through the mounted snapshot while absent from
  the daemon-local table. Exercise producer loss, denied cwd access, PID exit/reuse and
  bounds. The published section explicitly describes producer and reader as a
  recommendation; neither that section nor this recovery establishes live operation.
