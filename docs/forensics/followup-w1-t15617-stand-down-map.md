# Conflict-gardener, stand-down and required-checks code map

A docs-only map of where the conflict gardener, the stand-down writers and the required-checks readers live. Line numbers are at this HEAD and drift; search by symbol.

## Conflict gardener

- `runConflictGarden` — `src/lib/conflict-gardener.ts:83`, the entry point. It is called from `src/lib/garden-registry.ts` (import at line 61, call near line 1235).
- Existing test: `test/gardeners/a-conflict-gardener-resolves-what-the-sweep-left-conflicted.test.ts`.

## Stand-down writers

- `STAND_DOWN_SITES` — `src/lib/incident-templates.ts:67`, the closed list of `rung.<name>` sites. It is the second part of the `stood-down` cause family in `INTERVENTION_CAUSE_FAMILIES`.
- Fix-lane stood-down reason: `src/lib/fix-lane-gardener.ts` builds causes of the form `stood-down:<site>:<class>` (line 636). It collapses `stood-down:rung.needs_design:...` to its prefix (line 75).
- Fail-open rule — `src/cli/commands/fix.ts` (around line 1418): the merge-facts read for the merge-conflict check is wrapped in try/catch. An unreadable merge-facts read never manufactures a stand-down. The catch sets `facts = undefined` and logs `fix.gate_read_error` with `read: "merge_facts"`. Line 4641 applies the same rule to an unreadable tree capture.

## Required-checks readers

- `readCiGateRequiredChecks` — `src/lib/ci-gate-required.ts:127`. It reads the required check names from the CI-gate workflow. Callers include `src/cli/commands/daemon.ts` and `src/lib/dep-review.ts`.
- `readRequiredStatusCheckContexts` — `src/lib/status.ts:4804`. It reads the branch-protection required contexts. `src/cli/commands/review.ts` uses the async variant `readRequiredStatusCheckContextsAsync`.
- `stillRedRequiredNames` — `src/lib/sweep.ts:11254`. It keeps the red check names that are still red in the current rollup. Callers are in `src/cli/commands/fix.ts` (lines 1436 and 4717) and in `src/lib/sweep.ts`.
