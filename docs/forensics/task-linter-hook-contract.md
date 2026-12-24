# Compatibility-invariant hook contract

This report compares W1-T11746's design with the task-linter insertion points at
`f228cfed5bd673298bdbbd4cdcb0898016b54a93`. The historical record was read from
`7ba650b90b:plan/tasks.d/W1-T11746-declared-compatibility-invariants-have-executable-acceptance-proofs.yaml`,
including design points 1–4 and its proof-mapping and legacy-debt invariants.
The existing insertion-point proposal is in
[task-linter.md](task-linter.md#w1-t11746-proof-hook-insertion-points).
Line references below describe the inspected HEAD; symbols are the durable anchors.

## The changed-task-only invariant mapping contract

W1-T11746 requires new or changed implementation tasks to inventory the behavior
they preserve: output buckets, legacy receipts, defaults, error/unknown paths and
public side effects. Each guarantee gets a structured design line
`INVARIANT <slug>: <statement>`. Slugs use lower-case alphanumerics and hyphens,
starting with an alphanumeric character. An implementation with no inherited
behavior instead supplies one `NO-INVARIANTS: <reason>` line with a real reason,
not an empty value or a `<reason>` placeholder. The two forms are mutually exclusive.
Arbitrary prose and keyword counts do not establish declarations.

`invariantSlugViolations` in `src/lib/task-linter.ts:4133` enforces the mapping:

- Each declared slug occurs once in the design and maps to exactly one acceptance
  claim containing `invariant:<slug>`.
- Each invariant has its own claim; combining multiple slugs in one claim is invalid.
  Missing, duplicate, orphaned and multiply mapped slugs produce blocking
  `design-invariant-proof` violations.
- Each mapped claim needs a non-empty executable proof accepted by the existing
  proof parser, even when `satisfied_by` supplies prior credit. Different invariants
  must have distinct proofs; the implementation compares trimmed proof strings.

This mapping establishes a structural obligation, not semantic coverage or proof
execution. Ordinary proof resolution and base discrimination still apply through
`lintTask`; a mapped proof can still fail those checks. A preservation test that
already passes at base needs the appropriate explicit guard or prior-credit
declaration under the existing proof rules. Invariant labels do not infer guards.

## Hook locations and runtime facts

`LintOpts.requireDesignInvariantDeclaration` is declared in
`src/lib/task-linter.ts:3885`. The invariant helper immediately returns no findings
unless that option is exactly `true`, and also returns none for non-implementation
tasks. `lintTask` calls it at `src/lib/task-linter.ts:4306`, followed by
`unguardedInvariantViolations`, `guardsOnlyViolations`,
`blockedRecordUnruledViolations` and the call-site/filing checks. A new compatibility
mapping check belongs in that cluster and must preserve the same opt-in boundary.
A separate diagnostic needs its own check-name union member; adding a second
mapping check is unnecessary for obligations already enforced by the existing helper.

The production producer is `lintPlanCommand` in `src/run-task.ts`:

- The base reader materializes the base plan and shards. At lines 19120–19122,
  `changedTaskIds(oldPlan.tasks, plan.tasks)` supplies `scope`, and `oldById` retains
  the loaded base tasks. If the base cannot parse, the command uses its existing
  raw-change fallback rather than pretending it has a parsed base task.
- The per-task loop skips ids outside `scope` at line 19359 and obtains `oldTask`
  from `oldById`. At line 19421, the changed-pass options set
  `requireDesignInvariantDeclaration: designContractChanged(oldTask, task) || declaresDesignInvariant(task)`.
  `lintTask(task, opts)` consumes those options at line 19499.
- Additional contract facts must be derived beside this option from the already
  loaded `oldTask` and `task`, then passed through `LintOpts`. No additional Git
  reads are needed to compare those records. An option supplied only by fixtures
  would leave the production hook dormant.

The post-lint `scope ? [...] : lintViolations` composition at line 19521 is a
different hook: it appends changed-pass advisory checks after plan-only diagnostic
promotion. It is suitable for a deliberately warn-only finding, not a substitute
for the blocking invariant mapping check inside `lintTask`.

## The historical task and dispatch boundaries

W1-T11746 leaves unchanged historical records valid and does not backfill their
declarations. Current behavior further incorporates W1-T12832:
`designContractChanged` at `src/lib/task-linter.ts:4252` is true for an absent base
task, byte-different design, or changed acceptance claim list. Metadata-only edits
and proof-only repairs do not demand a declaration from a legacy task that never
declared one. A changed task that already declares either form is still checked.
Unchanged tasks are skipped by the changed-task loop entirely.

Without changed-task scope, the CLI leaves the declaration option absent.
The real pre-dispatch path in `src/cli/commands/run-task-verb.ts:4722` constructs
only `{ proofResolvability: "warn" }`, then passes it to `lintTask` and
`assertLintClean`. Neither enables invariant declarations. Those existing dispatch
checks remain active; this compatibility contract adds no historical-task refusal.

There is also a deliberate production producer outside the CLI changed-task pass:
`MACHINE_SHARD_LINT_OPTIONS` in `src/lib/machine-filing.ts:133` sets the option to
true, and `machineShardLint` passes it to `lintTask`. This validates newly generated
filings, not the historical dispatch population. A future option requiring a base
comparison must account for this caller's lack of a checkout or base record.

## Comparison with the proposed insertion points

The proposed pure-linter cluster and changed-task option producer remain valid.
Three qualifications prevent an extension from widening their contract:

- The cluster now includes `guardsOnlyViolations` between the unguarded-invariant
  and blocked-record checks. That check does not share the declaration option's
  guard; adjacency alone does not establish changed-task scope.
- “Changed task” is not sufficient to demand a new declaration: use the existing
  authored-contract-or-already-declaring predicate, preserving legacy metadata and
  proof-only edits.
- The claim that only `lint-plan --base` sets the option is incomplete because
  machine filing explicitly opts in too. Whole-plan and pre-dispatch boundaries
  still hold. Also, `invariant-unguarded` is warn-level in the pure helper but can
  be promoted to blocking for introduced plan-only diagnostics; the post-lint
  advisory append is outside that promotion.

Existing behavioral evidence is in
`test/plan/design-invariants-have-executable-acceptance-proofs.test.ts` (mapping,
distinct executable proofs, prior credit and opt-in),
`test/plan/a-metadata-only-edit-to-a-task-filed-before-the-invariant-rule-is-not-refused.test.ts`
(authored-contract boundaries), and
`test/lint-plan-fast-scopes-to-the-merge-base.test.ts` (real changed-task runner).
This report changes documentation only; it introduces no hook or lint behavior.
