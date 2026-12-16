# Options for a second instance holding the Codex history prune

Separate Codex homes remove the sibling mount hold when mounts are disjoint, but the nightly rollout sweep must cover each home to reclaim old history.

The [recycle](../../deploy/recycle-container.sh#L3412-L3444) stops and removes
its own container before attempting the prune. The current
`codex_history_holder()` check in the [history library](../../deploy/codex-history-bound.sh#L64-L91)
scans all running containers on the Docker host. A mount of the target Codex
home, an ancestor, or a descendant holds the prune. An unreadable Docker list
or inspection also holds it. The rollback journal and nonempty WAL checks
already inspect the database sidecars directly on the host. This decision
record leaves the holder check unchanged. The
[prior investigation](codex-history-cross-instance-holds.md) establishes the
mount behavior from source and fixtures. Live mount overlap remains unmeasured.

The existing prune targets old thread rows and their associated history only
when the rollout file is gone. All three options keep that retention rule and
the `codex-login-untouched` invariant. The prune never touches `auth.json`.
[Retention and login rules](../../deploy/codex-history-bound.sh#L14-L34)

## Separate the Codex homes

- **Safety.** Keep the full mount scan and SQLite sidecar checks for each
  home. Use physically separate homes and verify that the sibling's other
  mounts include neither an ancestor nor a descendant of the target home.
- **History and login cost.** Existing history stays in the original home.
  A fresh home starts with its own history and cannot use the old home’s
  database-backed history by default. If continuity is required, plan and
  verify a stopped migration of the databases and their rollout files. Each
  new home needs its own Codex login. Leave the existing `auth.json` in place.
- **Rollout retention cost.** The registry cutover only changes the recycle's
  home. The nightly reclaim cron that `fleet_row()` installs runs
  `host-update.sh --reclaim-only` without `RMD_CODEX_DIR`, so its Codex sweep
  defaults to `$HOME/.codex`. The host cleanup sweep also looks under its
  own `.codex` home. Old rollouts in a new home outside these sweep roots
  remain on disk every night. While a rollout exists, the recycle keeps its
  thread and associated history even after the mount hold is gone.
  [Nightly cron](../../deploy/install-host-units.sh#L2576-L2584)
  [Reclaim default](../../deploy/host-update.sh#L194-L197)
  [Reclaim sweep roots](../../deploy/host-update.sh#L1713-L1717)
  [Host cleanup sweep](../../deploy/rmd-host-cleanup.sh#L3559-L3585)
  [Thread retention](../../deploy/codex-history-bound.sh#L118-L143)
- **Who acts.** The operator provisions the homes, changes `codex_dir` in
  each instance's registry record, signs in for each new home, and verifies
  the mounts and session access after recycling. The operator owns extending
  scheduled rollout cleanup to every new home as part of the cutover and
  verifying that it still keeps open rollouts and leaves `auth.json` untouched.
  The recycle reads that
  field into `RMD_CODEX_DIR` and uses the resolved host path for both the
  prune and the container bind. [Registry read](../../deploy/recycle-container.sh#L754-L785)
  [Home resolution and bind](../../deploy/recycle-container.sh#L824-L893)
  [Launch arguments](../../deploy/recycle-container.sh#L3489-L3494)

## Check open handles from the host

- **Safety.** Replace the mount test with an open-handle test for
  `state_*.sqlite` and `thread_history_*.sqlite`. An open handle would defer
  the prune even if its owner is outside Docker. Keep the rollback journal
  and nonempty WAL checks and defer when process visibility is uncertain.
  A point-in-time scan leaves a gap in which a running process can open a
  database. Preserving exclusive access requires preventing new opens from
  the check through the end of pruning and compaction.
- **History and login cost.** Shared history and its rollout paths stay in
  place. Long-lived handles or sidecars can still delay reclamation. There
  is no login change and the probe needs access only to the database files
  and the host's process information.
- **Who acts.** The host operator must measure whether the intended probe,
  under the recycle's actual privileges, can detect opens of the same files
  across container bind mounts and by host processes. Verify visibility with
  a known open handle, and observe whether normal activity leaves a usable
  closed interval. This is the option that needs a host measurement the
  repository cannot make. A maintainer would then need to implement the
  probe and coordinate database users to close the race before deployment.

## Use a coordinated drained window

- **Safety.** Keep the full mount scan and sidecar checks. Drain and stop
  every other instance before recycling the target, and prevent relaunch
  until its prune has finished. Any remaining overlapping mount or SQLite
  sidecar that trips the guard still defers deletion.
- **History and login cost.** Shared history stays in place and follows the
  same retention rule. Users lose access during the window, and reclaim
  waits for the next such window if the guard holds. No new login is needed.
- **Who acts.** The operator schedules the outage, coordinates draining and
  the target recycle, and restores the other instances once pruning finishes.

## Recommendation for the operator to rule

**Recommend separate Codex homes with rollout cleanup for each home.** Disjoint
mounts let each instance run the existing prune during its own recycle. The
sweep must reach the new homes for the prune to reclaim old threads whose
rollouts would otherwise remain. Approve the registry and sweep changes together
and decide how much existing history each new home needs. If shared history
must stay together, schedule a coordinated drained window. Keep the open-handle
option pending the host measurement and a way to prevent new database opens
during pruning.
