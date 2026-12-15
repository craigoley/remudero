# Another instance can hold the Codex history prune

YES: a running container from another instance holds the history prune when it
mounts the shared Codex home. This verdict follows from the read-write mount and
the host-wide Docker scan in `codex_history_holder()`, rather than a measurement
of the fleet's current containers.

## Source evidence

In [the recycle script](../../deploy/recycle-container.sh), the selected instance's
registry record supplies `codex_dir` (lines 759–785). The script assigns that value
to `RMD_CODEX_DIR` (line 826), then resolves `CODEX_DIR` from it, with a home-directory
fallback for the legacy path (line 889). When the directory exists, lines 890–893
construct `-v "${CODEX_DIR}:/home/node/.codex"`. There is no `:ro` option: this is a
read-write bind. Lines 3492–3493 add that mount to the actual Docker launch arguments.
Thus any instance using this launch path binds its resolved, existing Codex home.

The deployment history library's `codex_history_holder()` (lines 65–90) runs
`docker ps --format '{{.Names}}'` without an instance or name filter. It inspects
the mount sources of every running container returned on that Docker host. A
source matching the Codex home, its physical path, a directory inside either, or
a directory containing either produces a holder reason naming the container and
mount. The first match is enough; the scan does not require evidence of an active
database writer. An unreadable Docker listing or container inspection also holds
the prune conservatively.

The library checks that holder before pruning (lines 208–210). A nonempty reason
reports `deleted nothing — reason: held (...)` and returns. The recycle invokes
the library after removing its own container (line 3423) and before starting its
replacement (lines 3441–3456). Removing that instance alone therefore cannot open
a pruning window while a sibling container still mounts the shared home.

## Existing fixture

[the-codex-history-is-bounded-in-the-stopped-window.test.ts](../../test/deploy/the-codex-history-is-bounded-in-the-stopped-window.test.ts),
`W1-T14397 criterion 3`, lines 168–179, already pins this case. Its fake Docker
listing supplies the second container `remudero-site-daemon`, whose mount sources
include the fixture's Codex home. The test drives the real shell library, asserts
that the held report names that container, and checks that both databases remain
byte-identical. It also checks a container mounting the home's parent directory.
These are fixture assertions, not observations of a live fleet container.

## Unmeasured registry input

Each instance's registry `codex_dir()` resolution is the input this checkout
cannot read. In the installed shell implementation it is the registry field
`codex_dir`, not a shell function named `codex_dir()`. Whether those per-instance
values resolve to the same host directory remains unmeasured; this record does
not infer equality from the shared container destination `/home/node/.codex` or
from the fixture. No live holder or deployed version is established here.

The source verdict is conditional and complete: if another running container on
the host mounts that home (or a matching ancestor or descendant), it holds the
prune even after the recycling instance has stopped.
