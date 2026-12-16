# Worker-preference assignment scope

The preference-to-assignment path is built; the harvested scope item needs no further worker change.

OUTSTANDING: none identified for worker-preference assignment in the inspected checkout.

The production input is `.remudero/mounts.yaml`: `capabilities.provider_preference`
names Claude for frontier and Codex for balanced, while `capabilities.role_preference`
names Claude for reviewer. `loadMounts` parses these into `providerPreference` and
`rolePreference` in `src/lib/mounts.ts`. In `src/lib/worker.ts`,
`resolveWorkerCapabilities` loads that table, and `spawnWorker` passes the capability,
preferences and disposable-review role to `policyForCapability` in
`src/lib/provider-routing-policy.ts`. The role preference takes precedence over the
capability preference; an explicit operator preference takes precedence over both.

The returned preference metadata reaches `routedCapabilityPreference` and
`routedRolePreference`, then both the Codex and Claude auction calls of
`emitWorkerSelectionAssignment`. `workerSelectionAssignment` records it in
`routing.capabilityPreference` and `routing.rolePreference`; `routingRule` names
preference, bypass and auction decisions. The emitter invokes `onSelectionAssignment`
before execution. Production sinks retain the assignment as `worker.assignment`:
the fix receipt wrapper in `src/run-task.ts` and `benchmarkNonDispatchSpawn` in
`src/lib/benchmark-run.ts` are concrete consumers. This is a path from committed
configuration to a recorded assignment, rather than a field supplied only by tests.

The reviewer path is already covered by
`test/routing/a-review-goes-to-claude-first-and-to-codex-when-claude-is-not-eligible.test.ts`.
Its `W1-T12172 criterion 4: the assignment row still records the arm the live experiment drew, and that the role preference chose the provider`
test exercises `spawnWorker`, preference selection, experiment crossover and the
experiment reader. GitHub's pull-request API confirms that
[#17824](https://github.com/craigoley/remudero/pull/17824) merged on 2026-11-11;
its head branch is `run-W1-T12172-1794364190000`. The later balanced build/fix
preference and learner restriction shipped in
[#20245](https://github.com/craigoley/remudero/pull/20245), confirmed merged on
2026-11-22 with trailer `Remudero-Task: W1-T14297`.

Sol-trial stand-aside is also already covered. In `src/lib/worker.ts`,
`applyFixLearner` recognizes `modelDecision.solModelTrial.assignment` and excludes
that Codex model from the learner's model re-read. The production `readCodexFor`
passes the task identity to model selection, preserving the task's trial arm.
The existing test
`W1-T13447 criterion 3: the fix learner stands aside from a Sol trial task's Codex model`
in `test/routing/sol-6-2-and-sol-6-1-are-randomized-per-task-on-the-codex-sol-seats.test.ts`
drives `spawnWorker` with evidence favoring Sol 6.2 and asserts that a Sol 6.1 task
is assigned, routed and launched as Sol 6.1, with no learner re-read. That named
test passed during this inspection. It is evidence for the existing stand-aside,
not an outstanding implementation requirement.

OWNER: none for an outstanding worker-preference assignment path; no addition of
`src/lib/worker.ts` to an open task's scope is justified by the inspected behavior.
The checkout catalog scan read 5,350 task records, including W1-T12172 as a positive
control. Its preference-related records and worker-scoped candidates supplied no
missing preference-to-assignment requirement. This ruling follows the built path
and tests, not decorative task status. The private ops record is absent from this
checkout; the supplied contract defines this note's scope. This does not claim
that unrelated worker receipt, fallback or runtime-evidence work is complete.

VERDICT: retire the harvested worker-preference assignment scope item; no outstanding path requires re-scoping to an open task.
