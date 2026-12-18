# W1-T16180 task-record custody and admission evidence

Task-record custody: unresolved; the authoritative record is unavailable within this session's access boundary.

Inspected on 2026-12-18 at `cd396e0c20f07c27ef8ad01876565eb3851c6a25`.
HEAD and the locally stored `origin/main` both name that commit (behind-count: 0).
This is checkout evidence, not a measurement of the deployed daemon or fresh remote main.

## Record resolution and access result

The installed resolver is `findTaskInCatalogs()` in
[task-lookup.ts](../../src/lib/task-lookup.ts), lines 208–234 at this revision.
It looks in the supplied public plan first. A miss reads the host destination with
`planDestinationRepository(stateDir)`, then selects the ID from the verified ops snapshot.
An ops hit carries its catalog and snapshot commit. A refused fresh read can return a
last-good hit with refusal and age; without that hit it remains unreadable (lines 270–279).
Neither a local filename miss nor a refused read establishes global absence.

The production configuration path matters. `criteriaAtHead()` in
[proof-resolve-precheck.mjs](../../scripts/proof-resolve-precheck.mjs), lines 135–148,
loads the public plan at the requested commit and, on a miss, obtains `stateDir` from
`loadConfig().root` before calling the resolver. `configPath()` in
[config.ts](../../src/lib/config.ts), lines 343–345, constructs the instance config path.
`planDestinationRepository()` in
[plan-destination.ts](../../src/lib/plan-destination.ts), lines 64–74, reads the destination
file from that state directory. Omitting `stateDir` returns `off`; doing so here would
disable the very catalog whose custody is being investigated.

The permission profile denies the instance configuration directory
(`/home/node/.config/remudero`) and host state (`/home/node/Remudero/state`).
Consequently, resolution stops before reading configuration or destination: no configured
ops lookup was executed, no ops snapshot or retained cache was opened, and no catalog
repository identity or authoritative record revision was established. This is a policy
access gap, not an observed resolver error code or proof that the destination is off.
No alternate clone, guessed catalog location, credential read or denied-path probe was used.

The supplied W1-T17367 contract is the authority for this report's two acceptance checks;
its host-side record could not be independently opened through the same configuration
boundary. It cites no file:line premises to re-verify. The source citations above were
checked at this HEAD. W1-T16180's own contract was not recovered, so its evidence permissions
cannot be inferred from the earlier report or another task's contract.

## Admission evidence boundary

Admission-evidence disposition: unavailable; neither W1-T16180's evidence authorization nor a permitted admission-time runtime extract was available.

The specific gaps are the unread authoritative contract and the denied runtime state.
No supplied extract identifies the foreign task, target repository, run, decision time,
or decision reason. No task-specific read-only runtime source can therefore be certified
as permitted from W1-T16180's own contract in this session.

The existing [foreign-task report](foreign-task-quiet-admission.md) is a secondary account.
It explicitly leaves task identity and the admission cause indeterminate. Its source mapping
and public PR observations do not supply contract authorization or an admission decision.
They are not used here to select repository filtering, quiet hours, PR pressure, maintenance,
or any other cause. No new public PR search was used to reconstruct runtime state.

## Coverage and controls

| Question | Source, coverage and positive control | Supported result |
| --- | --- | --- |
| Are the records in this public plan snapshot? | `loadPlanAtRef(process.cwd(), "plan/tasks.yaml", ref)` for HEAD and local `origin/main` parsed 5,621 tasks each, including the monolith and 5,350 tracked YAML shards. `byId.has("W1-T2860")` was true in both; checks for W1-T16180 and W1-T17367 were false. A separate `git grep` found the control declaration at shard line 1. | Neither ID is declared in those public snapshots; external or historical custody remains unmeasured. |
| Did these acceptance proofs already pass? | `git show origin/main:docs/forensics/w1-t16180-task-record-and-admission-evidence.md` reported the path absent. The existing foreign-task report was readable at HEAD as a docs corpus control. | Neither required grep could pass at that path before this edit. No merged-task or credit claim follows. |
| Was the configured ops catalog searched? | The resolver and its real configuration producer were inspected; configuration and destination reads were prohibited. | Unavailable, not zero matches. No private corpus count, binding or freshness control exists. |
| Does runtime evidence cover the admission window? | No runtime corpus was opened or supplied. Archive-form coverage, newest timestamp and a known admission-row positive control cannot be established; the incident window itself is unknown. | Unavailable, not an empty ledger or evidence that no admission occurred. |

An authorized continuation requires host-side resolution of W1-T16180 with its catalog
binding (and age/refusal if served from a retained snapshot), followed by inspection of its
own evidence permissions. Only then can a permitted runtime extract establish the foreign
task and matching admission decision, with the source's time coverage and positive controls.
Until those gaps are closed, both custody and the admission cause remain unresolved.
No private task fields or runtime payloads are reproduced here.
