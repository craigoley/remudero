# W1-T16451 task record location

**Authoritative record:** W1-T16451 is filed in `craigoley/remudero-ops`.
The locally stored `origin/main` was at commit
`ef4d37937542da14e4d54505bc7b6b6647b6232c` (2026-12-17 06:41:30 UTC).
The path is
`plan/tasks.d/W1-T16451-measure-the-linux-worker-sandbox-s-unix-socket-behaviour-before-any-sock.yaml`
and its Git blob is `4cee0a1780103443e7cbf88a012303c4b7543659`. The blob
declares `id: W1-T16451` and contains the acceptance criteria and the operator's
December 15 amendment.
[Pinned ops catalog shard](https://github.com/craigoley/remudero-ops/blob/ef4d37937542da14e4d54505bc7b6b6647b6232c/plan/tasks.d/W1-T16451-measure-the-linux-worker-sandbox-s-unix-socket-behaviour-before-any-sock.yaml)

## Socket experiment

**Socket experiment scope:** The record calls for documenting three Linux
results in `docs/forensics/worker-unix-sockets.md`:

1. Whether a Unix socket can bind under the worker's temporary directory with
   the current `settings/worker.json`.
2. The same bind result under `allowUnixSockets(TMPDIR)` and
   `allowAllUnixSockets(true)`.
3. Whether a worker can connect to the daemon state directory's
   `git-credential/helper.sock` under each of those three settings.

The record calls for citing the installed SDK declaration, which says Linux
ignores the path-specific setting because seccomp cannot filter by path.
The December 15 operator amendment withdrew the earlier grant-approval
precondition for isolated measurement and accepted a temporary instance of the
credential-socket server with dummy credentials for the connection criterion.
Shipping a Linux socket grant requires a separate operator ruling.

The existing [measurement report](../forensics/worker-unix-sockets.md), added in
public commit `4baaf6a5be37c267706d0c5b9c75f284ed462669` (#22336), documents
the three settings on an isolated GitHub-hosted Linux runner. It records
refusals for bind and connect under the current settings and the path-specific
setting, and success for both under the all-sockets setting. The experiment
used a temporary listener with dummy credentials and left the live daemon
unmeasured. This lookup used existing evidence.

## Catalog searches

**Search controls:** The same exact YAML ID declaration search that found
W1-T16451 in the pinned ops shard tree also found the W1-T17201 task shard
there. The ops monolith at that commit contains the empty list `[]`. On each
public catalog tree below, the declaration search found W1-T1 in
`plan/tasks.yaml` and W1-T6154 in `plan/tasks.d/`. W1-T6154 also matched the
shard filename search used on those trees.

| Public snapshot | Commit |
| --- | --- |
| Worker `HEAD` and locally stored `origin/main` | `6e4f1940f1b7d4da518e70a40f96327e8d314820` |
| Locally stored `origin/run-W1-T16451-1797313955741` | `e0398993e1d88f1b54a218eaed4fa568747381b0` |
| Locally stored `origin/run-W1-T16451-1797340692135` | `9270cf7fff84db4e73277fe6ad0bd75b40916a7d` |
| Public commit cited by the lookup's filing | `740d4b10eb7382b9aa62bff86067b2cd5ad00cce` |
| Public commit adding the measurement report | `4baaf6a5be37c267706d0c5b9c75f284ed462669` |
| Measurement run commit cited by the report | `dde02d337498c12ac99712346155edda85bed7f8` |

Each public snapshot lacked both an exact W1-T16451 declaration in the plan
monolith or shards and a shard filename beginning `W1-T16451-`. The stored
`refs/rmd-dispatch/W1-T16451` points to a claim commit with an empty tree. Run
branch names and commit trailers identify work associated with the task. The
SDK declaration, implementation, tests, and prior socket reports can support
behavioral findings. The ops shard supplies the task's criteria and operator
amendment. The catalog findings are pinned to local Git snapshots.
