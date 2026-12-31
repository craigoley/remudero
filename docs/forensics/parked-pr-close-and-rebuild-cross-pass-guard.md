## Digest comparison

PR #21730 had ten recorded `needs-design` refusals of `close-and-rebuild` at head `33bb1d6574f08bc00a47228652369c1065d88d25`. All ten `input_digest` values are identical across five daemon processes. Each refusal is followed by a `fix-on-pr` row with outcome `taken` at the same head, cause and PID.

The W1-T12435 run-ID extract contains 1,806 rows, including 44 `parked_pr.remedy` rows for PR #21730. The numbers below are line numbers in that extract. Its requested UTC window was November 28 at 18:31:58.470 through December 28 at 18:31:58.470, 2026. It read one live file and 412 gzip archives, with 15 archives unread and the newest selected row at `2026-12-28T08:20:54.593Z`. The ten pairs also match the timestamps in the [earlier follow-up attribution](../../plan/notes/followup-attribution-1796494309684-ebf3.md#located-rows).

| Refusal line | Refusal `ts` (UTC) | `input_digest` | `refusal_checks` | Daemon `actor_pid` | Next `fix-on-pr` line |
| --- | --- | --- | --- | ---: | ---: |
| 1026 | `2026-12-05T18:41:25.008Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 1257805 | 1027 |
| 1067 | `2026-12-05T21:51:03.568Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 1931500 | 1068 |
| 1083 | `2026-12-05T21:56:27.462Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 1931500 | 1084 |
| 1114 | `2026-12-05T22:32:07.396Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 1931500 | 1115 |
| 1122 | `2026-12-05T22:33:50.343Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 1931500 | 1123 |
| 1243 | `2026-12-05T23:42:59.078Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 2414553 | 1244 |
| 1245 | `2026-12-05T23:45:31.409Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 2414553 | 1246 |
| 1318 | `2026-12-06T00:50:54.882Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 2691901 | 1319 |
| 1344 | `2026-12-06T00:53:25.378Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 2691901 | 1345 |
| 1417 | `2026-12-06T02:07:01.533Z` | `3b6fbb4a1e6028677a2322465cc56c58d9f4526fa2ccdc1db12be85914174a5c` | `["lint-plan"]` | 3099830 | 1418 |

Row 1067 records a landing-branch move in its `reason` and still carries `refusal_checks: ["lint-plan"]`. The guard uses the recorded checks and digest, regardless of the reason text.

## Guard path

At checkout `e5c0a12ee5`, `runSweep` selects `readLiveLedgerRows` at `src/lib/sweep.ts:29134` and copies the live file returned for `deps.ledgerPath` into `ledgerLines` at line 29264. The `needs-design` arm sets that cause at line 33621 and passes this array at line 33650. The escalation paths at lines 33704 and 34643 pass the same array. The remedy append writes to `deps.ledgerPath` through `appendLine`, so its row is visible to a fresh read while it remains live. `actOnParkedPr` forwards the array to `takeParkedPrRemedy` at `src/lib/parked-pr-remedy.ts:1225`.

The latter computes `remedyInputDigest` at lines 583–587 and 724 from the remedy, full PR head, shard path and text (or sorted unique `planFiles`), and sorted criterion claims. Its `findLast` at lines 725–731 selects the latest `parked_pr.remedy` row in the supplied array for the same PR number, cause and remedy. It returns `unchanged: true` before landing if that row is refused, its `input_digest` equals the current digest and it has nonempty `refusal_checks`. The paired `fix-on-pr` rows cannot mask the refusal because the lookup filters by remedy. The identical recorded digests show that the comparison value stayed the same across processes. Which checkout supplied the shard is unrecorded in those rows.

The December 5 source at `8c465818da` shows the same lookup at `src/lib/parked-pr-remedy.ts:579–586`, the refusal append at lines 661–665, and the `needs-design` sweep call and append at `src/lib/sweep.ts:30549–30566`. Lines 26746–26748 and 26836–26837 select and copy the live ledger. The reader at lines 35178–35190 resets its tail on rotation and reads the replacement live file. The historical rotator archives the ledger delta at `src/lib/ledger.ts:2367–2376`, then applies live retention at lines 2398–2414. `parked_pr.remedy` qualified under none of the retention categories there. Once a refusal was rotated out, the next pass's `ledgerLines` lacked that row even though the archive could supply it to the extract.

Under this guard, each recorded retry means its snapshot lacked a qualifying latest refusal. Rotation explains how that happens within a single daemon process as well as across restarts. The run-ID extract contains neither the deployed SHA for each PID nor the individual pass snapshots or archive boundaries. It establishes the recorded retries and the source establishes the retention defect. The exact rotation between any two retries remains an inference.

## Conclusion

The defect was the mismatch between live retention in `src/lib/ledger.ts:2398–2414` and the live-only sweep snapshot in `src/lib/sweep.ts:26836–26837` at `8c465818da`. A rotation could remove the prior refusal from the only view queried by `takeParkedPrRemedy`, letting the same digest reach landing again.

The fix at that boundary is to carry the latest qualifying open-PR refusal through rotation. Commit `dc37d9b956` first added retention for taken remedies on December 13. Commit `bfa91dcaed` added bounded refusal retention on December 15, with current selection at `src/lib/ledger.ts:1538–1549`. The W1-T16842 regression test passes the retained row to the guard and checks that there is no second reservation or landing. [`a-refused-parked-pr-remedy-row-survives-ledger-rotation.test.ts`](../../test/ledger/a-refused-parked-pr-remedy-row-survives-ledger-rotation.test.ts)
