# Record the baseline census of tests launching host-switch scripts

Measured at `de8a21fa68b78a1deae8ed3fa1c265f17b8e6d26`, the checkout's
`origin/main` at the start of the scan. The unit of the launch inventory is a
test file. A file may exercise several scripts and several environment
variants.

## Scan coverage

- baseline census: 39 top-level `deploy/*.sh` files and 7,529 TypeScript files under `test/` yielded four distinct host defaults in three scripts, 57 naming files, 16 hand-built environment literals, zero missing setup pins, and zero flagged literals.
- The counts above are from `hostSwitchCensus` in [the census suite](../../test/infra/a-test-never-reads-a-host-switch-under-etc-remudero.test.ts).
  Its walker skips hidden entries and `node_modules`. It unions the seams of
  scripts named anywhere in each file, then looks for replacement environment
  literals that carry `process.env.PATH`. The 16 literals occur in 15 files.
  This count covers literal shape and key presence. It does not resolve values,
  environment filtering, command arguments, wrappers, or rendered shell code.
  The installer's runtime children are also outside its map because the
  installer declares no host-switch default of its own.
- A separate `git grep -l -E '(serve-container|scratch-mounts|edge-heal|install-host-units)\.sh' HEAD -- test/`
  across the 8,002 tracked paths under `test/` returned 134 paths, including 129
  test files, two TypeScript support files, two shell fixtures, and one fixture
  provenance file. Test-file mentions by basename are 35 serve, 24 scratch, 9
  edge, and 86 installer. Counts overlap. Launch classification follows the
  command, fixture copies, and environment supplier. Source assertions,
  mock-only launches, and installer output that is merely rendered count as
  mentions of their respective downstream scripts.
- The companion search added the basenames `recycle-container.sh`,
  `host-update.sh`, `entrypoint.sh`, `provision-instance.sh`, and
  `rmd-relaunch.sh` to expose wrapper and generated-script candidates (314
  tracked paths in the union). Shell call sites and the installed scratch
  helper were inspected for indirect loads. This is a static inventory. A
  dynamically composed command without a checked basename or a traced wrapper
  can evade these searches.

## Shell reads and effective pins

| Seam | Host default | Read site |
| --- | --- | --- |
| Scratch enable | `/etc/remudero/scratch-mounts.on` | `RMD_SCRATCH_SWITCH` in `scratch_enabled` |
| Hot checkouts | `/etc/remudero/scratch-checkouts.on` | `RMD_SCRATCH_CHECKOUTS_SWITCH` in `scratch_checkouts_enabled` |
| Serve swap | `/etc/remudero/serve-blue-green.on` | `RMD_SERVE_BLUE_GREEN_SWITCH` in `serve_blue_green_switch_on` |
| Tunnel token | `/etc/remudero/cloudflared-token` | `RMD_CLOUDFLARED_TOKEN_FILE` in `edge-heal.sh`, checked for a nonempty file and passed to Docker as a read-only mount |

[Scratch](../../deploy/scratch-mounts.sh) reads the scratch enable and hot-checkout
seams when planning, resolving a checkout or recording its placement. The
`--restore` branch reads the recorded paths and mount information. It does not
consult either switch. Explicit `RMD_SCRATCH=on|off` and
`RMD_SCRATCH_CHECKOUTS=on|off` bypass their respective file checks.
`NODE_TEST_CONTEXT` with no hot-checkout seam makes the hot-checkout check return
off. The scratch enable check has no equivalent test-context guard.

[Serve](../../deploy/serve-container.sh) reads the serve swap seam and sources
scratch for checkout selection and mount planning. It can source the recycler
for registry functions, which adds no distinct switch. Explicit
`RMD_SERVE_BLUE_GREEN=on|off` bypasses the swap file. The swap check also returns
off when the test marker is set and its seam is absent.

[Edge heal](../../deploy/edge-heal.sh) reads the tunnel token seam on create or
roll. When serve is absent, it runs `RMD_SERVE_CONTAINER_SCRIPT` or the shipped
serve script, bringing in the three serve and scratch seams. Existing serve
containers and fixture serve stubs cut that edge.

[The installer](../../deploy/install-host-units.sh) has no direct read of these
four defaults in its check or render/install path. It copies scratch as
`rmd-scratch-mounts` and renders a launcher that can source either the checkout
library or this installed copy. The generated launcher can converge the
installer, invoke the recycler (which sources scratch), and invoke edge heal
on a clean core exit when the checkout has an executable copy. The resulting
closure can reach all four seams. A non-core launcher has no edge-heal rung.
Rendering an executable or a systemd unit that names it does not run it.
`RMD_INSTANCE_REGISTRY` refers to a separate registry input. The installer's
message recommending the host overlay is not one of these switch defaults.

[The test preload](../../test/setup/no-live-remote.ts) derives the four dead
paths from the deploy defaults. In the normal runner,
`test/setup/tmp-hygiene.ts` loads it and `installNoLiveRemote` writes the pins
into the test process before the test runs. An inherited or spread process
environment carries them into Bash. A replacement environment can spread
`deadHostSwitchEnv()` first and override individual paths with fixture files.
The inventory distinguishes those pins from explicit mode settings, guard
branches, and script paths that never reach a file check.

## Launch inventory

Paths in the tables are relative to `test/`. **Inherited** means the normal
preload supplies every seam in the row's closure unless an explicit fixture
value takes precedence. **Dead paths** means the child or its environment
helper supplies `deadHostSwitchEnv()`. Both provide host-independent paths.
An explicit mode or test-context guard can make an absent pin harmless on the
observed invocation. Day-one exposure on the identified exceptions is recorded
below.

### Serve and edge

| Test file | Entry and seam coverage |
| --- | --- |
| `a-changed-serve-policy-reaches-the-running-console.test.ts` | The admitted real replacement runs via the production convergence argv and fixture `exec`. Dead paths for all three serve seams, with an explicit scratch-off mode and a fixture scratch path in its isolation control. |
| `a-second-instance-serves-its-own-gateway.test.ts` | Direct and legacy-copy serve dry runs. Inherited pins for all three. |
| `console-api/serve/a-serve-recycle-swaps-in-a-ready-replacement.test.ts` | Serve replacement and scratch plan. Inherits both scratch pins, can turn scratch on over a fixture mount, and deliberately deletes the inherited swap pin. Uses explicit swap mode, fixture switch paths, or the test-context guard. |
| `console-token-refresh.test.ts` | The shell launch in `runServeLauncherFixture` uses inherited pins for all three. |
| `daemon/a-recycle-and-a-start-write-a-row-for-each-phase.test.ts` | Serve replacement uses inherited pins for all three. Its recycler paths likewise inherit the two scratch pins. |
| `deploy/the-serve-launch-carries-the-hook-listener-port.test.ts` | Serve dry run with dead paths for all three. |
| `one-gateway-serves-every-instance.test.ts` | Legacy-copy serve dry run inherits all three. The repos fixture filters the environment, sets a fixture scratch path and explicit scratch/checkouts modes, and relies on test context for the absent swap pin. |
| `recycle-container.test.ts` | Selected-instance serve via the shared `runRecycle` Bash runner inherits all three. The scratch mount comparison sources scratch with explicit on/off modes and inherited pins. |
| `routing/the-console-claude-login-reaches-the-fleet-store.test.ts` | Copied serve and scratch scripts with dead paths for all three. The separate fleet-auth-plan probe exits before mount/swap planning. |
| `scratch-mounts.test.ts` | Serve dry run uses the fixture scratch switch and inherits the other two pins. |
| `selected-registry-shell-consumers.test.ts` | Real serve via `registryShellFixture.run` supplies explicit scratch/checkouts-off modes and test context for the absent swap pin. Its installed launcher can reach real edge heal with a fixture-local absent token. |
| `serve-convergence-mounts-a-newly-registered-instance.test.ts` | Real legacy-copy serve runs with an explicit fixture scratch switch and both scratch modes off. The filtered test environment lacks a swap pin and keeps test context. Other convergence cases provide a stub serve script. |
| `serve-generations-live-on-scratch.test.ts` | Serve dry run with dead paths for all three, overriding scratch enable with the fixture switch. |
| `serve-image-preflight.test.ts` | Direct serve runs with inherited pins for all three. |
| `serve-supervisor-main.test.ts` | Serve dry run with inherited pins for all three. |
| `serves-key-mount-is-a-snapshot-of-a-sibling-container.test.ts` | Direct serve with dead paths for all three. |
| `the-console-backend-keeps-its-share-of-the-host.test.ts` | Serve dry run and recycler environment inherit the three serve pins and two scratch pins, respectively. |
| `the-console-does-not-serve-whatever-the-daemon-checked-out.test.ts` | Serve dry run with inherited pins for all three. |
| `the-hot-checkouts-live-on-scratch.test.ts` | Serve dry run supplies both scratch fixture switches and inherits the swap pin. |
| `w1-t5319-the-acr-login-refreshes-itself-and-escalates-when-it-cannot.test.ts` | Serve dry run/replacement and a mutated serve copy keep inherited pins for all three. |
| `deploy/a-failed-tunnel-roll-never-darkens-the-console.test.ts` | Direct edge heal supplies a fixture token and inherited serve/scratch pins. The serve fixture is already present. |
| `deploy/a-tunnel-off-its-pinned-image-is-rolled-with-no-gap.test.ts` | Direct edge heal supplies a fixture token and inherited serve/scratch pins. The serve fixture is already present. |
| `deploy/the-tunnel-image-is-pinned-at-or-above-the-security-floor.test.ts` | Direct edge heal supplies a fixture token and inherited serve/scratch pins. The serve fixture is already present. |
| `edge-containers-self-heal.test.ts` | Direct edge heal supplies a fixture token and a stub serve executable. The generated-watchdog coverage uses an edge stub, so neither child reaches the host switches. |
| `infra/a-test-never-reads-a-host-switch-under-etc-remudero.test.ts` | Runs serve against an explicit swap fixture and dead scratch paths, and against all dead paths. Its scratch-only enable probe reads only the fixture or dead enable path. The unpinned census examples are source text fed to the scanner. |

`console-api/serve/serve-policy-convergence-replaces-serve-under-the-active-selection.test.ts`
asserts the command through a fake executor. `serve-is-replaced-when-its-scratch-mount-plan-drifts.test.ts`
executes the actual scratch planner with dead paths and intercepts the serve
replacement. `deploy/a-failed-tunnel-roll-raises-a-host-alert.test.ts` and
`deploy/the-rendered-watchdog-passes-the-installed-registry-to-the-memory-policy.test.ts`
run generated launchers with edge-heal stubs. A stub's basename alone adds no
live switch read.

### Scratch as the test entry

| Test file | Entry and seam coverage |
| --- | --- |
| `a-container-is-recreated-when-its-mount-plan-drifts.test.ts` | Real scratch planner and generated launcher. The fixture spreads dead paths, explicitly enables scratch, and uses a fixture hot-checkout switch in its checkout probe. |
| `a-test-process-never-plans-a-bind-under-the-real-scratch-root.test.ts` | Sources scratch and runs restore tests. The replacement environment uses dead paths plus a fixture scratch switch, including when the test marker is removed. |
| `a-test-process-never-reads-the-hosts-scratch-switch.test.ts` | Inherited pins or a dead-path map plus an explicit fixture scratch switch. Both scratch seams are isolated. |
| `ci/suites/a-container-test-slot-waiter-can-make-its-queue.test.ts` | Explicit scratch on and inherited hot-checkout pin. Drops the test marker for the production-mode queue plan while keeping the pins. |
| `every-test-run-in-a-container-takes-the-host-wide-slot.test.ts` | Explicit scratch on, inherited hot-checkout pin, and the production-mode marker override. Restore itself reads neither switch. |
| `infra/a-recycle-runtime-contract-checks-every-mount-the-launch-selected.test.ts` | Sources scratch with explicit scratch and hot-checkout modes on, inherited pins and a fixture mount table. |
| `ledger/rebuildable-state-trees-live-on-scratch.test.ts` | Sources scratch with dead paths and a fixture scratch enable path and mount table. |
| `managed-repos-live-on-scratch.test.ts` | Sources scratch with inherited hot-checkout pin and explicit scratch mode plus a local switch. |
| `no-test-fixture-state-lands-under-the-real-scratch-root.test.ts` | Sources scratch with dead paths, explicit scratch on and a local mount table. |
| `recycle-container.test.ts` | Direct Bash planner probe sets scratch on and checkouts off and also inherits pins. |
| `scratch-mounts.test.ts` | Sources scratch and invokes its restore CLI. Fixture scratch path and inherited checkout pin for planning. Restore and the invalid CLI invocation need neither. |
| `selected-registry-shell-consumers.test.ts` | Planner probe inherits the helper's fixture env and chooses scratch on, checkouts off. |
| `serve-is-replaced-when-its-scratch-mount-plan-drifts.test.ts` | Convergence's real scratch planner uses dead paths and explicit scratch mode over a fixture mount. |
| `the-hot-checkouts-live-on-scratch.test.ts` | Both switch paths supplied by the fixture for planning, including generated launcher and recycler paths. One deliberate missing checkout pin retains test context. |

The census suite's scratch probe appears in the serve table. The recycler and
host-update load sites below extend the coverage beyond direct Bash planners.

The basename scan also finds tests that exercise extracted code without
launching its parent script. `account-identity-is-readable.test.ts` runs the
serve launcher’s argument-array expansion. The watchdog build tests in
`infra/` run the extracted build function, and
`deploy/an-unreadable-progress-verdict-names-why.test.ts` runs an extracted
verdict reader. Those snippets have no switch readers.
`deploy/check-test-test-the-deploy-tick-runs-current-deploy-code-without-trippin.test.ts`
writes a synthetic installer for its detector. The token fixture regression
test checks the fixture env without running edge heal.

### Installer and generated launcher

The files below invoke the real installer or a fixture copy of it. All have
zero switch checks in the installer process itself. The groups describe how
each file treats the generated output. When a fixture runs a live generated
branch, its reachable seam set is the installer closure above, narrowed by the
branch and by the files actually available in its checkout.

Render, check, or run only a separately extracted function. No switch reads on these installer paths.

- `a-gardener-capture-never-defers-the-deploy-code-refresh.test.ts`
- `ci/suites/the-host-test-slot-sweep-cron-runs-the-converged-install.test.ts`
- `crash-loop-signature-recency-bound.test.ts`
- `deploy/a-cron-line-that-cds-into-a-frozen-checkout-reads-drifted.test.ts`
- `deploy/a-host-worktree-links-its-dependencies-whoever-creates-it.test.ts`
- `deploy/a-repo-tracked-instance-refusal-names-the-overlay.test.ts`
- `deploy/every-launch-names-its-instance-to-the-sre-lane.test.ts` (also runs the recycler with inherited pins)
- `deploy/operator-ssh-sessions-yield-cpu-to-the-fleet-while-the-host-is-saturated.test.ts`
- `deploy/the-fleet-cron-lines-converge-to-the-install.test.ts`
- `deploy/the-host-janitor-reclaims-idle-hand-worktrees-on-the-root-disk.test.ts`
- `deploy/the-host-janitor-retires-finished-hand-worktrees-on-the-scratch-disk.test.ts`
- `deploy/the-host-scripts-and-the-selected-registry-accept-one-field-set.test.ts`
- `deploy/the-install-checkout-s-dependencies-follow-its-lockfile.test.ts`
- `deploy/the-session-cpu-weight-is-set-where-it-competes-with-the-fleet.test.ts`
- `hand-work-on-the-fleet-host-runs-below-the-fleet.test.ts`
- `infra/a-new-instance-creates-its-absent-mount-sources-as-the-service-user.test.ts`
- `instance-launchers-pass-their-own-state-root.test.ts`
- `instances-share-a-credential-not-a-state-directory.test.ts`
- `the-hosts-own-node-follows-nvmrc.test.ts`
- `the-installer-converges-the-session-slice-cap.test.ts`
- `the-launcher-host-alert-carries-the-app-credential.test.ts`
- `the-sre-lane-finds-its-instance-from-inside-its-container.test.ts` (also runs the recycler with inherited pins)
- `the-watchdog-asks-the-live-edit-ladder.test.ts`
- `w1-t5319-the-acr-login-refreshes-itself-and-escalates-when-it-cannot.test.ts`

Run a generated launcher with inherited pins for any reachable scratch, swap and token read. Fixture recyclers, edge stubs, early exits and absent checkout scripts can shorten the closure.

- `a-baked-path-fix-is-recycled-in-not-waited-out.test.ts`
- `a-busy-daemon-tree-behind-on-deploy-logic-reaches-the-drain-recycle.test.ts`
- `a-busy-primary-hands-its-image-recycle-to-the-drain.test.ts`
- `a-busy-primary-reaches-its-image-recycle.test.ts`
- `a-daemon-that-dies-before-node-starts-is-seen.test.ts`
- `a-host-reboot-keeps-cash-credentials.test.ts`
- `a-host-tsx-run-keeps-its-transpile-cache-on-scratch.test.ts`
- `a-recovered-daemon-is-not-recycled-before-its-first-pass.test.ts`
- `a-recycle-pause-whose-writer-died-is-released.test.ts`
- `a-stall-recycle-reclaims-only-what-a-frozen-daemon-holds.test.ts`
- `a-watchdog-tick-that-never-exits-is-killed-at-a-deadline.test.ts`
- `an-app-key-mount-survives-instance-isolation.test.ts`
- `an-untracked-file-does-not-block-convergence.test.ts`
- `daemon/the-host-watchdog-reads-free-disk-on-the-root-and-state-volumes.test.ts`
- `deploy/a-failed-tunnel-roll-raises-a-host-alert.test.ts`
- `deploy/a-host-node-off-its-pin-raises-a-host-alert.test.ts`
- `deploy/a-recycle-ends-its-wait-before-its-tick-does.test.ts`
- `deploy/a-recycle-that-cannot-finish-in-its-tick-never-pauses-the-fleet.test.ts`
- `deploy/a-tick-that-puts-off-the-deploy-still-looks-after-serve.test.ts`
- `deploy/a-watchdog-recycle-waits-as-long-as-its-lanes-need.test.ts`
- `deploy/a-watchdog-restart-request-launcher.test.ts`
- `deploy/an-edited-registry-replaces-the-daemons-that-pin-it.test.ts`
- `deploy/deploy-revival-resource-policy.test.ts`
- `deploy/the-daemon-carries-the-eastus-cash-key.test.ts` (also runs the recycler and host update with inherited pins)
- `deploy/the-host-watchdog-does-not-report-healthy-while-the-daemon-loop-is-stopped.test.ts`
- `deploy/the-rendered-watchdog-passes-the-installed-registry-to-the-memory-policy.test.ts`
- `deploy/the-watchdog-asks-for-a-restart-in-place-before-it-recycles-a-lagging-daemon.test.ts`
- `deploy/the-watchdog-keeps-the-full-reason-for-each-verdict.test.ts`
- `deploy/the-watchdog-waits-out-the-daemons-own-restart-limit.test.ts`
- `edge-containers-self-heal.test.ts`
- `every-recycle-names-who-invoked-it.test.ts`
- `host-unit-drift-converges-on-the-watchdog-tick.test.ts`
- `host-units-install.test.ts`
- `multi-instance-daemon-lifecycle-registry.test.ts`
- `scratch-mounts.test.ts`
- `the-deploy-tick-never-runs-older-code-than-it-deploys.test.ts`
- `the-deploy-tick-runs-current-deploy-code-without-tripping-its-guard.test.ts`
- `the-host-watchdog-acts-on-a-stalled-daemon.test.ts`
- `the-host-watchdogs-own-alarms-reach-the-spool.test.ts`
- `the-hot-checkouts-live-on-scratch.test.ts`
- `the-installer-retires-the-legacy-user-janitor-on-linux.test.ts`
- `the-janitor-reclaims-saved-work-idle-six-hours.test.ts`
- `the-watchdog-tick-skips-git-and-node-work-when-nothing-changed.test.ts`

Run a generated launcher with a separately assembled environment. See the per-fixture details below.

- `a-container-is-recreated-when-its-mount-plan-drifts.test.ts`
- `daemon/a-revised-registry-selection-invalidates-shell-observations.test.ts`
- `infra/a-new-instance-installs-and-first-boots-in-one-step.test.ts`
- `selected-registry-shell-consumers.test.ts`

The registry helper's installer and launcher callers in
`daemon/a-revised-registry-selection-invalidates-shell-observations.test.ts`,
`recycle-container.test.ts` and `selected-registry-shell-consumers.test.ts`
share the [registry fixture](../../test/helpers/registry-shell-fixture.ts).
It forces both scratch modes off, supplies a fixture-local absent tunnel
token, and carries the test marker for serve. The revised-registry test
deliberately turns scratch on over a fixture mount table. The container mount
drift test supplies dead paths plus its scratch mode and checkout controls.
`infra/a-new-instance-installs-and-first-boots-in-one-step.test.ts` filters
`RMD_*` before running the installer and launcher. It supplies a local
hot-checkout pin and an unmounted fixture scratch root, leaving the scratch
enable pin absent. The fresh instance has no edge-heal rung.

### Indirect scratch entry through the recycler or host update

[The recycler](../../deploy/recycle-container.sh) sources scratch on checkout
resolution and again for the mount plan. [Host update](../../deploy/host-update.sh)
sources it for printed plans and the reclaim path. Both have the two scratch
seams. The installer also reaches this library through the generated paths
listed above. In the following file groups, inherited pins protect both
seams where the fixture reaches the scratch functions. Short circuits such as
registry refusal, early lock refusal or a stubbed Docker status can end a case
before the read.

Recycler entry, inherited pins. Some scenarios also set scratch mode off or set both modes explicitly.

- `a-failed-worker-smoke-names-dockers-own-error.test.ts`
- `a-frozen-daemon-recycle-survives-a-worktree-with-no-git-admin-dir.test.ts`
- `a-lock-whose-container-is-gone-is-reclaimed-not-waited-on.test.ts`
- `a-pulled-image-reclaimed-during-the-drain-is-re-pulled-before-the-smoke.test.ts`
- `a-recycle-drain-counts-each-worker-once.test.ts`
- `a-recycle-finds-a-holders-worktree-where-the-container-mounts-it.test.ts`
- `a-recycle-names-the-cadence-child-it-kills.test.ts`
- `a-recycle-refuses-a-state-dir-that-is-not-a-checkout.test.ts`
- `a-recycle-that-dies-before-it-stops-the-container-takes-its-pause-with-it.test.ts`
- `a-refused-recycle-retries-when-its-blockers-settle.test.ts`
- `a-second-image-recycle-waits-for-the-host-lock.test.ts`
- `a-stale-inflight-lock-written-by-a-host-process-no-longer-blocks-recycles.test.ts`
- `a-stale-worker-smoke-container-pins-no-image.test.ts`
- `an-unscoped-recycle-refuses-once-instances-are-declared.test.ts`
- `container-config-mount.test.ts`
- `container-runtime-contract.test.ts`
- `daemon-default-credential.test.ts`
- `deploy/a-container-whose-launch-settings-main-has-changed-is-replaced.test.ts`
- `deploy/a-daemon-reaches-serve-over-the-serve-network.test.ts`
- `deploy/a-recycle-drain-counts-in-flight-review-locks.test.ts`
- `deploy/a-recycle-ledgers-how-it-ended.test.ts`
- `deploy/a-recycle-never-starts-on-a-live-recycles-pause.test.ts`
- `deploy/a-recycle-releases-the-host-lock-while-it-waits-for-workers.test.ts`
- `deploy/a-recycle-runs-its-worker-smoke-before-the-pause.test.ts`
- `deploy/a-recycle-smokes-the-instances-own-repository.test.ts`
- `deploy/a-rollback-starts-the-last-image-that-booted.test.ts`
- `deploy/the-recycle-phase-rows-place-the-smoke-before-the-pause.test.ts`
- `deployer.test.ts`
- `dispatch/a-recycle-says-when-builds-may-keep-working.test.ts`
- `git-author-commissioning-failures.test.ts`
- `git-author-commissioning-preflight.test.ts`
- `git-author-commissioning-preservation.test.ts`
- `git-author-commissioning.test.ts`
- `infra/a-recycle-refuses-an-instance-whose-claude-dir-is-absent-before-it-stops.test.ts`
- `memory/a-replaced-containers-start-receipt-does-not-hold-its-lock.test.ts`
- `nothing-reclaims-the-images-the-recycle-pulls.test.ts`
- `the-recovery-path-merges-into-a-shared-checkout.test.ts`
- `the-recycle-wait-is-sized-under-the-run-it-waits-on.test.ts`
- `the-recycler-clears-its-own-stale-smoke-before-the-smoke.test.ts`
- `worker-smoke.test.ts`

Host-update entry, inherited pins. Some printed-plan scenarios also explicitly disable scratch.

- `a-derived-state-dir-with-no-ledger-beside-a-sibling-that-has-one-fails-the-rung.test.ts`
- `a-failed-nightly-backup-alarms-the-fleet.test.ts`
- `agent-history-does-not-fill-the-root-disk.test.ts`
- `agent-history-reclaim-reaches-the-bulk.test.ts`
- `container-config-mount.test.ts`
- `daemon/the-daemon-s-spawn-helper-is-on-by-default.test.ts`
- `deploy/legacy-catalog-and-active-selection.test.ts`
- `deploy/the-codex-history-is-pruned-beside-live-containers.test.ts`
- `deploy/the-nightly-reclaim-reaches-the-root-disk-while-the-fleet-runs.test.ts`
- `deploy/the-nightly-state-backup-keeps-a-copy-of-the-container-config.test.ts`
- `entrypoint-boot.test.ts`
- `every-instance-state-root-is-on-the-persistent-disk.test.ts`
- `host-maintenance-shell-portability.test.ts`
- `host-update-reclaim.test.ts`
- `host-update-tmp-paths.test.ts`
- `the-agent-history-reclaim-never-removes-a-login-or-config-file.test.ts`
- `the-git-reclaim-warns-when-its-target-has-a-live-sibling.test.ts`
- `the-nightly-rung-snapshots-the-state-root-each-running-daemon-mounts.test.ts`
- `the-nightly-state-snapshot-has-an-off-host-copy.test.ts`
- `the-reclaim-survives-a-find-without-printf.test.ts`
- `the-state-snapshot-actually-runs-on-this-host.test.ts`

The recycler launches in `app-auth-satisfies-the-recycle-credential-refusal.test.ts`
and `recycle-container-bash3-portability.test.ts` supply dead scratch paths in
their replacement environments. In
`deploy/host-update-uses-the-shared-claude-directory.test.ts`, the replacement
environment forces scratch off. The printed-plan call returns before the
hot-checkout predicate.
`a-disk-reclaim-that-refuses-while-the-fleet-is-up-can-never-be-scheduled.test.ts`
runs host update via the registry shell fixture with both scratch modes off.
`recycle-capture-falls-back-to-the-shell.test.ts` uses a replacement environment
with neither pin nor explicit mode.

## Unpinned cases and day-one effect

| Invocation | Missing pin and what a host file could change |
| --- | --- |
| `recycle-capture-falls-back-to-the-shell.test.ts`, `runScript` | **Exposed.** Its legacy-copy helper copies the recycler and its scratch library. The child gets `HOME`, a stub-prefixed `PATH`, and first-boot/credential settings, with neither scratch pin nor `NODE_TEST_CONTEXT`. The recycler's early `scratch_daemon_checkout` can consult the host hot-checkout flag. A run that reaches `scratch_plan` can consult the scratch enable flag and pick up scratch binds if the root is mounted. That can make fixture behavior host-dependent, including real scratch preparation or a changed bind contract. The current assertions target token-capture messages, so an assertion failure on a switched host was not measured. |
| `infra/a-new-instance-installs-and-first-boots-in-one-step.test.ts`, `boot` | **Exposed to the scratch enable file check.** The generated launcher's scratch planner can select its enabled branch. An absent or unmounted fixture scratch root prevents a bind plan. A host file alone is not expected to fail its current first-boot assertion. |
| `console-api/serve/a-serve-recycle-swaps-in-a-ready-replacement.test.ts` (unset arm), `one-gateway-serves-every-instance.test.ts` (filtered repos fixture), `serve-convergence-mounts-a-newly-registered-instance.test.ts` (filtered fixture), and serve via `registryShellFixture` | No swap pin on these arms. The child keeps the runner's test marker, so the swap predicate returns off without checking the host file. The unset arm of the swap suite specifically asserts the stop-before-start order and would be sensitive if the marker were also dropped. |
| `the-hot-checkouts-live-on-scratch.test.ts`, unset checkout control | No checkout pin by design. Explicit test context makes `scratch_checkouts_enabled` return off, even if the host file exists. |
| Direct install/check cases with a filtered env, and edge or serve launches intercepted by fixture stubs | The omitted pins have no reader on those invocations. The host files alone cannot affect the observed path. |

An isolated scratch control ran `scratch_daemon_checkout` and `scratch_plan`
from a copy of the shipped library, replacing both default switch filenames
with paths under a temporary directory. With neither pin supplied and a
fixture mount table, absent switches yielded the state-disk checkout and
zero bind arguments. Present switches yielded the scratch checkout and 32
bind arguments. Setting both dead pins with the files still present
restored the state-disk checkout and zero bind arguments.

A host with a present swap switch can select the green
checkout and green `/tmp` bind in a core replacement. An unpinned readable,
nonempty tunnel token can let edge heal reach a tunnel create or roll in a
fixture that expects a refusal. Neither effect was induced using a live host
switch or token.

## Positive control

positive-control: Adding one in-memory test that spawns `bash deploy/serve-container.sh --dry-run` with a replacement environment changed the scan from 57 naming files, 16 literals and zero offenders to 58 naming files, 17 literals and one offender.

The diagnostic named the synthetic test and all three serve/scratch seams.
The result was the same for `PATH: process.env.PATH` and a stub-prefixed
`PATH`. Adding `...deadHostSwitchEnv()` to the same environment kept the
58/17 coverage counts and returned the offender count to zero. The control
ran the census functions on text and never launched the synthetic command.
The existing `W1-T14646 criterion 2` test covers the same remove-and-restore
challenge in a disposable fixture tree. `W1-T14646 criterion 3` separately
checks the shell effect with a fixture switch and a dead-path control.
