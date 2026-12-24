# Diagnose which assertions in the installer test files are stale and which are real installer regressions, before any expectation is edited

PR #23016's CI reported ten stale installer assertions across three files. The merge commit aligned those expectations with the intended CPU policy.

## Which files CI reported

The failed CI run for PR #23016 was associated with head `64b4c48dfd8f792ac14773844f69afeaff5224d1`. The jobs checked out GitHub's test merge `a74d02ce9bd82540260b1a375944100277410f35`. The janitor and UID slice cap suites both ran and passed. [CI run 50733899035](https://github.com/craigoley/remudero/actions/runs/50733899035)

| Test file | Result at the PR head |
| --- | --- |
| `test/the-installer-retires-the-legacy-user-janitor-on-linux.test.ts` | All six passed in [CI shard 2/8](https://github.com/craigoley/remudero/actions/runs/50733899035/job/156622142352). |
| `test/the-installer-converges-the-session-slice-cap.test.ts` | All three passed in [CI shard 6/8](https://github.com/craigoley/remudero/actions/runs/50733899035/job/156622141997). |
| `test/host-units-install.test.ts` | Two inventory assertions failed in [slow shard 3/9](https://github.com/craigoley/remudero/actions/runs/50733899035/job/156622141068). |
| `test/deploy/the-session-cpu-weight-is-set-where-it-competes-with-the-fleet.test.ts` | Six CPU-policy assertions failed in [slow shard 6/9](https://github.com/craigoley/remudero/actions/runs/50733899035/job/156622141976). |
| `test/hand-work-on-the-fleet-host-runs-below-the-fleet.test.ts` | Two CPU-weight assertions failed in [CI shard 6/8](https://github.com/craigoley/remudero/actions/runs/50733899035/job/156622141997). The shard reran both failures. |

## Failing assertions at `64b4c48`

Line numbers point to the assertions in the PR head. The PR introduced `session-.scope.d/50-rmd-cap.conf` and a derived `user.slice` weight to reduce the share of CPU taken by busy SSH sessions while preserving the user manager's share under contention. The feature commit `d77c68fcdd` added both behaviors. The squash commit `a0975ce238` also updated the legacy expectations below. [PR #23016 acceptance criteria](https://github.com/craigoley/remudero/pull/23016), [feature commit](https://github.com/craigoley/remudero/commit/d77c68fcdd), [merge commit](https://github.com/craigoley/remudero/commit/a0975ce238)

### `test/host-units-install.test.ts`

The extra file and directory are the prefix drop-in that the installer must render for new login scopes. Both tests check the exact inventory, so the additional artifact explains the entire diff.

| Assertion line | Expected | Actual | Classification |
| --- | --- | --- | --- |
| 78, exact installed artifacts | 17 paths, including the UID and parent slice drop-ins | The same 17 paths plus `systemd/session-.scope.d/50-rmd-cap.conf` | stale-expectation |
| 557, watchdog fixture's unit directories | `[user-42424.slice.d, user.slice.d]` | `[session-.scope.d, user-42424.slice.d, user.slice.d]` | stale-expectation |

### `test/deploy/the-session-cpu-weight-is-set-where-it-competes-with-the-fleet.test.ts`

The configured baseline 30 and the system peer weight 100 yield a parent weight of 15. The installer derives it from the configured baseline, the peer weight read from `system.slice/cpu.weight` (defaulting to 100 if unreadable), and the new session scope weight. It uses that value in both the persisted parent drop-in and the live `systemctl set-property` call. The memory note identifies the baseline weight on the UID slice, which still renders `CPUWeight=30` with the RAM-derived `MemoryHigh`. [Feature commit](https://github.com/craigoley/remudero/commit/d77c68fcdd)

| Assertion line | Expected | Actual | Classification |
| --- | --- | --- | --- |
| 66, initial parent drop-in | `["[Slice]", "CPUWeight=30"]` | `["[Slice]", "CPUWeight=15"]` | stale-expectation |
| 96, policy note | `true` for a note containing `CPUWeight 30 on user.slice` | `false`. The note ends with `CPUWeight 30 on the UID slice`. | stale-expectation |
| 111, parent drop-in in the UID memory fallback scenario | `["[Slice]", "CPUWeight=30"]` | `["[Slice]", "CPUWeight=15"]` | stale-expectation |
| 123, parent drop-in without usable RAM or UID input | `["[Slice]", "CPUWeight=30"]` | `["[Slice]", "CPUWeight=15"]` | stale-expectation |
| 131, attempted runtime fallback command | `true` for a call to `set-property --runtime user.slice CPUWeight=30` | `false`. The installer supplies the derived weight 15 to this call. | stale-expectation |
| 139, parent drop-in without live systemd | `["[Slice]", "CPUWeight=30"]` | `["[Slice]", "CPUWeight=15"]` | stale-expectation |

### `test/hand-work-on-the-fleet-host-runs-below-the-fleet.test.ts`

For the peer fixture with weight 20, the old cap of 19 is the baseline for the calculation. The derived weight of 8 preserves the user manager's share with the lower session scope weight. [Feature commit](https://github.com/craigoley/remudero/commit/d77c68fcdd)

| Assertion line | Expected | Actual | Classification |
| --- | --- | --- | --- |
| 58, default parent weight | A line matching `/^CPUWeight=30$/m` | `CPUWeight=15` | stale-expectation |
| 82, parent weight with a peer of 20 | `["[Slice]", "CPUWeight=19"]` | `["[Slice]", "CPUWeight=8"]` | stale-expectation |

## Local verification

The local checkout was `0c28a623dc05557ca29fbdc5f31898c06f5dc85d`, one commit behind the local `origin/main` at `616ce294af1bf5d850c579e4d9a0e954cbf5eeac`. The installer, resource policy, and test files listed below had identical contents at those two revisions.

Each file ran separately through the repository's `scripts/test-run.mjs` runner on Linux with Node `v24.24.0`, TAP output, and a private temporary directory and test slot.

```bash
env -u RMD_SELF_SYNC_DONE -u RMD_TEST_SLOT_PARENT \
  RMD_TEST_SLOTS=1 RMD_TEST_SLOT_DIR="$scratch/slots" TMPDIR="$scratch/fixtures" \
  node --import tsx scripts/test-run.mjs --test --test-concurrency=1 \
  --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts "$file"
```

| Test file | Tests | Pass | Fail |
| --- | ---: | ---: | ---: |
| `test/the-installer-retires-the-legacy-user-janitor-on-linux.test.ts` | 6 | 6 | 0 |
| `test/the-installer-converges-the-session-slice-cap.test.ts` | 3 | 3 | 0 |
| `test/host-units-install.test.ts` | 33 | 33 | 0 |
| `test/deploy/the-session-cpu-weight-is-set-where-it-competes-with-the-fleet.test.ts` | 6 | 6 | 0 |
| `test/hand-work-on-the-fleet-host-runs-below-the-fleet.test.ts` | 4 | 4 | 0 |
| `test/deploy/operator-ssh-sessions-yield-cpu-to-the-fleet-while-the-host-is-saturated.test.ts` | 5 | 5 | 0 |

The last suite exercises the new scope drop-in, the derived parent weight, and the preserved UID slice directives through the installer. All 57 tests passed at the checkout's HEAD. The ten historical failures were stale expectations that the merge commit already addressed.

no real-regression
