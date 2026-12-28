# Security status classification and fix round dispatch

The sweep separates a policy-only security API outage from a red PR with independent repair evidence; the latter can carry the outage status into a fix round.

## Scope and evidence

Inspected checkout commit `8bed979ea40fd26147531f6f7437c4eacb212702`. The locally stored `origin/main` is `54518ae3d0a0bb198ab7be23a5ef4d46d7da2279`, one commit ahead; its diff changes neither the classification nor the dispatch sources cited below. The report and both acceptance markers were absent from that ref. This is a repository data-path analysis, not a measurement of live PRs, hosted checks or deployed enforcement.

status-classification:security-merge-policy: securityMergePolicyRefusal reads the newest matching status and recognizes FAILURE plus a description beginning "blocked: <reason>" as blocked, or ERROR plus "unknown: <reason>" as unknown; the reason is the first non-whitespace token. A policy-only unknown security-api-unavailable red waits as security-unknown-hold, whereas independent repair evidence can route the PR to blocked-fixable / own-red.

fix-round-dispatch:security-api-unavailable: securityMergeMetadataRequests catches a metadata-read failure as unknown/security-api-unavailable; publishSecurityMergeDecision posts ERROR with that description; rollupFromRest preserves it; the tick reader produces securityMergePolicy and ciFailures; when codeqlEvidenceWait rejects an independent red, the DISPOSITION_RULES blocked-fixable CI rule can win, and runSweep passes withCodeqlAlertEvidence output to deps.dispatchFix, whose production implementation invokes runFixRung.

## How the status is produced and classified

The production metadata reader is driven by `scripts/security-merge-producer.mjs` through `runSecurityMergeProducer` and the adapter in `src/lib/code-scanning-merge-adapter.mjs`. In `securityMergeMetadataRequests`, a thrown read within the observation program returns `unknown('security-api-unavailable')`. That catch does not establish whether the underlying cause is an outage, authorization failure or another read error. The script retries selected HTTP 5xx responses within a bound; failures can still escape those retries.

`publishSecurityMergeDecision` rechecks head/base identity before posting to the observed SHA. It emits context `security-merge-policy` and description `${state}: ${reason}` (limited to 140 characters). Merge-allowed decisions post success, blocked decisions post failure, and other refusals post error except the specific awaited-CodeQL reasons eligible for pending. The API-unavailable reason takes the error branch. An observation without a usable head, or a failed publication guard, does not necessarily publish this status.

In `src/lib/open-prs-rest.ts`, `rollupFromRest` retains the status description and timestamp. `securityMergePolicyRefusal` selects by `startedAt` (later array entry wins a tie), then matches `/^(blocked|unknown): (\S+)/`. The description is case-sensitive; the status state is uppercased for comparison. A blocked description requires FAILURE and an unknown description requires ERROR. Success, pending, mismatched state/description pairs and unparsed descriptions return no refusal. This semantic parsing is separate from classifying a failed check as red.

`src/lib/tick-read-worker.ts` assigns `securityMergePolicyRefusal(pr.statusCheckRollup)` directly to the production `OpenPrView.securityMergePolicy`. Its CI failure reader, `ciFailuresSteps` (used by `fetchCiFailuresAsync`), also retains a failed status's `statusDescription` and conclusion. `checksStateFromRollup` and `redQualityGateNames` supply the red-state inputs. Thus the same real REST status can populate both the semantic refusal and the CI failure evidence; neither depends on a test-only injected value.

`src/lib/pr-blocker.ts` maps `security-alert-hold` to owner `fix-lane` and `security-unknown-hold` to `security-policy`. In `finalBlocker`, `ownRed` outranks the mergeable PR's security arm refusal. The blocked/unknown arm-refusal mapping applies to mergeable, unarmed PRs; it is not a blanket routing rule for every red security status.

## The wait and the path into a fix round

In `src/lib/sweep.ts`, `securityApiUnavailableWait` delegates to `codeqlEvidenceWait`. The special wait requires all of:

- A parsed unknown refusal with the exact reason `security-api-unavailable` and blocked CI (`checksState` red or a nonempty `redRequiredChecks`).
- No failing review and no cancelled required check.
- A nonempty combined red-name set from `redRequiredChecks` and `ciFailures`, containing only `security-merge-policy`.
- No nonempty high-severity alert observation for the current head.

The corresponding `DISPOSITION_RULES` row returns `wait` with `security-unknown-hold` before the ordinary red-CI fix rule. The wait action spends no fix strike. On a full, non-dry pass, `observeSecurityApiUnavailable` re-reads the decision: a thrown read, another head or the same outage keeps waiting. A same-head answer with another reason can redispatch the trusted security producer once per head, using a receipt recorded before sending. This is a security producer workflow dispatch, not a source repair round, and does not itself grant merge permission.

A concrete production route out of that wait is a GitHub check-run failure (for example a failed CI shard) beside the error policy status. The tick reader collects that independent failure in `ciFailures` or `redRequiredChecks`; the combined red-name test then fails. Subject to earlier rules and ordinary admission/stand-down gates, `DISPOSITION_RULES` selects `blocked-fixable` via `isBlockedCi`, with blocker `own-red`. Review failure, cancellation or current-head alert evidence also defeats the special wait, but does not alone guarantee a dispatch.

In the `runSweep` blocked-fixable action, `ciFailuresForFix` starts with the PR's CI failures and can be filtered against a fresh rollup. The CI evidence branch builds `{ unmetCriteria: [], ciFailures: withCodeqlAlertEvidence(pr, ciFailuresForFix) }`. That helper handles both CodeQL and policy failures without requiring the policy verdict to be blocked: it replaces a blank policy tail with text naming `unknown: security-api-unavailable` and explaining why alerts were not read. Exact-head alerts, if present, replace those entries with alert evidence instead. Other failures retain their own evidence.

The ordinary admitted route calls `fixClaim.run(() => deps.dispatchFix(pr, fixEvidence))`; the detached route uses `detachFixDispatch` around the same dependency. The production `dispatchFix` implementation in `buildSweepEffects` ultimately invokes `runFixRung`. Terminal history, base-red waits, fresh-green observations, ownership and other admission checks can still stand it down. The conclusion is conditional reachability: an outage status can accompany an independently justified repair round, while the policy-only outage is explicitly held. The outage description itself is not evidence of a source defect or a high-severity alert.

## Existing executable evidence

- `test/github/a-security-api-unavailable-head-waits-and-re-runs-the-producer.test.ts`: policy-only wait with no fix round or strike, disqualifying independent evidence, bounded metadata retries and once-per-head producer redispatch.
- `test/a-security-policy-block-reaches-a-red-prs-fix-round.test.ts`: REST-to-view production transport path, description/state parsing, CI evidence enrichment, actual sweep dispatch for a blocked alert and base-red preservation. Its dispatch fixture uses a blocked alert, not an API outage.
- `test/a-security-arm-refusal-names-its-hold.test.ts`: arm refusal blocker and owner classification.

The API-outage suite tests the independent-evidence exclusions at the predicate and the policy-only wait end to end. The mixed outage-to-fix path above is established by reading its production producers and consumers; these existing tests do not constitute an end-to-end mixed-outage dispatch test. No security policy or dispatch behavior is changed by this report.
