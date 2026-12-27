# Inbox draft verification trace

An approved proposal's new task gets its authored `verify` value from the Architect draft, with possible mechanical draft repair before filing.

This is a static trace of the installed checkout. References below are repository-relative
`file:line` locations, checked against the source; they describe new drafted tasks, rather than
the separate RELEASE path for an existing parked task (`src/lib/inbox.ts:2238`).

## Draft producer and extraction

1. `inboxDraftPrompt` is the prompt-side writer of the inbox draft's verification policy:
   `src/lib/inbox.ts:2034` instructs the Architect to emit `verify: auto`, except for a task
   declaring a `.github/workflows/` path (`src/lib/inbox.ts:2036`). Its worked example writes
   `verify: auto` at `src/lib/inbox.ts:1978`. Correction: `src/lib/inbox.ts:2098` is a type
   field (`reason?: string`), not the prompt's workflow-path exception, which is at `:2034-2036`. The material producer of the fragment is the
   drafting model's answer: `runDraftRung` builds this prompt at `src/lib/inbox.ts:3127` and
   parses the worker transcript at `src/lib/inbox.ts:3106`. The prompt directs the value;
   it does not itself insert the key into an arbitrary returned fragment.
2. `parseDraftedCandidate` prefers the last structured JSON fragment and stamp
   (`src/lib/inbox.ts:2247`), otherwise extracts the last YAML fragment, stripping its
   Markdown fence (`src/lib/inbox.ts:2257`). Extraction does not assign `verify`.
3. The JSON route has an explicit schema: `INBOX_DRAFT_FRAGMENT_SCHEMA` requires `verify`
   (`src/lib/inbox.ts:2277`), but specifies a nonempty string, not an enum
   (`src/lib/inbox.ts:2284`). The runtime validator checks that requirement at
   `src/lib/inbox.ts:2318`. `fragmentJsonToYaml` validates before rendering, but on invalid
   data returns the raw JSON for ordinary YAML parsing/linting (`src/lib/inbox.ts:2357`).
   Thus this preliminary validation sees a missing JSON key, but its failure is not itself
   a hard rejection. Valid JSON is serialized to YAML at `src/lib/inbox.ts:2343`.

## Missing keys, lint and repair

4. The raw YAML route does not call `validateDraftFragmentData`: its extraction returns text
   at `src/lib/inbox.ts:2257`. It is nevertheless field-validated by `parseTasksFromYaml`,
   which requires a list of mappings (`src/lib/plan.ts:945`) and validates individual fields,
   for example risk (`src/lib/plan.ts:954`) and status (`src/lib/plan.ts:963`). It is not
   checked against the JSON route's required-key schema.
5. `parseTasksFromYaml` reads `e.verify ?? "auto"` at `src/lib/plan.ts:958`. Both an absent
   key and YAML null become `auto` in the parsed task. Its default `verifyReading` is
   `keep-raw` (`src/lib/plan.ts:937`): it preserves other invalid values for lint. The
   installed parser DOES have an enum check, conditional on `verifyReading === "refuse"`
   (`src/lib/plan.ts:959`); plan loaders use that strict wrapper at `src/lib/plan.ts:921`.
   The inbox calls at `src/lib/inbox.ts:1287`, `src/lib/inbox.ts:2922` and
   `src/lib/inbox.ts:5057` use the default mode.
6. Before that default, YAML extraction and the status-only `queueDraftedBlockedTasks`
   (`src/lib/inbox.ts:2886`) can hold/inspect the raw mapping, but neither checks whether
   `verify` is present. The draft linter parses first (`src/lib/inbox.ts:2922`), then
   judges parsed tasks. Consequently it sees `auto`, not an absent key. The structured
   route's earlier missing-key observation in step 3 does not prevent this default either.
   Approve's document-based helpers also retain raw mappings, but do not require a
   `verify` key before parsing (`src/lib/inbox.ts:5073`, `src/lib/inbox.ts:5076`).
7. `lintDraftedFragment` feeds `lintTask` through `filingBlockers` with `newlyAdded: true`
   (`src/lib/inbox.ts:2933`). `lintTask` includes `shardShapeViolations`
   (`src/lib/task-linter.ts:4241`); that function checks `auto|human` at
   `src/lib/task-linter.ts:3695` and emits `shard-shape` warnings at
   `src/lib/task-linter.ts:3702`. `shard-shape` belongs to
   `PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS` (`src/lib/task-linter.ts:3686`).
   `filingBlockers` calls `promoteIntroducedPlanOnlyDiagnostics`
   (`src/lib/inbox.ts:1391`), which promotes the new shard's warning to block
   (`src/lib/task-linter.ts:3712`, `src/lib/task-linter.ts:3717`). Readiness uses the
   same promotion with the base-task comparison (`src/lib/inbox.ts:1368`).
8. Separately, `lintDraftedFragment` blocks ordinary `verify: human` as
   `draft-human-ask-repeated` (`src/lib/inbox.ts:2850`). Its exception is the workflow-path
   predicate `workflowPaths`, defined at `src/lib/task-linter.ts:1642` (a file's trimmed path,
   with a leading `./` removed, starts with `.github/workflows/`). `src/lib/inbox.ts:19`
   imports it (the task-linter import block spans `src/lib/inbox.ts:18-19`; line 18 carries
   the other task-linter names), and the check tests `workflowPaths(task).length === 0`.
   Correction: `src/lib/inbox.ts:3029` is not this check. That line is the `inboxDraftPrompt`
   call inside `runDraftRung`, not the draft-human-ask-repeated exception. Inbox keeps no local
   copy of the predicate; the inbox-side pin is
   `test/inbox/inbox-reuses-the-workflowpaths-export-from-drain-without-an-import-cycle.test.ts`.
   This exception permits human verification; it does not itself rewrite the value.
9. The current draft path can actually rewrite verification. `runDraftRung` calls
   `lintDraftedFragmentWithRepair` with autofix enabled unless explicitly false
   (`src/lib/inbox.ts:3115`). The wrapper lints, repairs, applies ratification repair,
   then relints (`src/lib/inbox.ts:2988`, `src/lib/inbox.ts:2990`,
   `src/lib/inbox.ts:2996`, `src/lib/inbox.ts:3000`). In `repairDraftedFragment`, an
   existing scalar outside the enum becomes `auto`, or `human` for workflow files,
   when `shard-shape` was raised; applicable workflow `ruling-verify`/`rule15-filing`
   checks can also change it to `human` (`src/lib/draft-repair.ts:361`). The guard
   requires a scalar with a source range, so this repair does not insert a missing key.
   An ordinary valid `human` value is not automatically changed by these branches.
   `src/lib/draft-repair.ts:223` holds a SEPARATE `declaresWorkflowPath` copy, not imported
   from `task-linter`. Its body matches `workflowPaths`, but it is a duplicate, not inbox's
   predicate. It is used at `:250` (the declarable-proof-paths filter), at `:400` (the
   workflow flag) and at `:402` (the shard-shape verify rewrite). The ruling-verify and
   rule15-filing human branch is `:403`.

## Cache, approval and the written shard

10. The rung keeps the repaired fragment text (`src/lib/inbox.ts:3118`) and puts
    `parsed.fragmentYaml` into its candidate (`src/lib/inbox.ts:3357`). Scoped completion
    adoption stores that candidate (`src/lib/inbox.ts:2578`) and persists the draft cache
    (`src/lib/inbox.ts:2585`). The CLI approval reader loads this cache at
    `src/run-task.ts:37579` and classifies the named proposal at `src/run-task.ts:37601`.
    Classification repairs and parses via `fragmentVerdict` (`src/lib/inbox.ts:954`),
    then carries `verdict.judged` forward (`src/lib/inbox.ts:1679`).
11. `approveProposal` creates its payload from `draft.fragmentYaml`, passing it through
    `carryRatificationRationale` when proposal provenance exists (`src/lib/inbox.ts:4864`).
    That helper edits only the rationale's source ranges (`src/lib/inbox.ts:5017`,
    `src/lib/inbox.ts:5027`, `src/lib/inbox.ts:5042`). Approval hands this payload to
    its branch gateway (`src/lib/inbox.ts:4887`). The production CLI filing path stamps
    priority and materializes placeholder IDs (`src/run-task.ts:39267`), then passes
    `materialized.fragmentYaml` to `fileRatificationDraft` (`src/run-task.ts:39316`).
    These steps do not derive a new verification value.
12. `fileRatificationDraft` checks fileability before writing (`src/lib/inbox.ts:5201`).
    This runs ratification relint and the full draft linter with its stamp
    (`src/lib/inbox.ts:5181`), so the human-ask block also applies here.
    `writeRatificationShards` relints again (`src/lib/inbox.ts:5153`), optionally carries
    rationale, and calls `ratificationShardFiles` (`src/lib/inbox.ts:5156`).
    Ratification repair adjusts status, proofs and sizing metadata rather than `verify`
    (`src/lib/inbox.ts:5072`, `src/lib/inbox.ts:5091`, `src/lib/inbox.ts:5109`).
13. `ratificationShardFiles` splits the fragment's own text at column-zero `- ` entries
    (`src/lib/inbox.ts:4974`). It derives the filename from ID/title and writes each block
    to `plan/tasks.d/<id>-<slug>.yaml`, trimming trailing whitespace and adding a final
    newline (`src/lib/inbox.ts:4993`). It does NOT re-serialize parsed tasks.
    `writeRatificationShards` writes those contents directly (`src/lib/inbox.ts:5159`).
    This preserves task text after the preceding targeted edits, rather than guaranteeing
    byte identity to the original model response. In particular, a missing `verify` can
    remain absent in the shard despite parsing as `auto`.

## Machine filers are a separate producer

The caller sweep was `rg -n 'machineShardHeaderLines' src test scripts`, followed by
`rg -n 'renderMachineShard' src`. Positive controls include the definition
(`src/lib/machine-filing.ts:99`) and its internal renderer call
(`src/lib/machine-filing.ts:209`). Direct production callers outside that module are
`src/lib/selector-shadow-gardener.ts:1514`, `src/lib/selector-shadow-gardener.ts:1548`
and `src/lib/measurement-cadence.ts:4112`. Neither inbox drafting nor approval imports
or calls this header renderer: the inbox producer/filing calls are steps 1–13.

`machineShardHeaderLines` writes `verify: human` at `src/lib/machine-filing.ts:102`.
The module's header names four historical filers: ci-friction, selector-shadow,
CI-learning and feedback landing (`src/lib/machine-filing.ts:4`), and explicitly says
feedback landing does not import it (`src/lib/machine-filing.ts:15`). The installed
`renderMachineShard` caller set is broader: ci-friction, flow-remedy, host-resource,
gate, scout, flow, hot-file, papercuts and flake-incident gardeners
(`src/lib/ci-friction-gardener.ts:1886`, `src/lib/flow-remedy-gardener.ts:708`,
`src/lib/host-resource-gardener.ts:1029`, `src/lib/gate-gardener.ts:161`,
`src/lib/scout-gardener.ts:514`, `src/lib/flow-gardener.ts:757`,
`src/lib/hot-file-gardener.ts:273`, `src/lib/papercuts.ts:254`,
`src/lib/flake-incident-gardener.ts:584`). That separate machine header is not the
source of an approved inbox draft's verification policy.

## The two referenced tasks

W1-T13605 concerns classification scope: Console approval reads the committed plan
and classifies only the named proposal (`src/lib/panel-graph.ts:4505`). Its tests
cover the one-proposal anchor query, unknown ID and committed-plan preservation
(`test/inbox/an-inbox-approve-classifies-only-the-proposal-it-names.test.ts:68`,
`:78`, `:86`). W1-T13864 concerns draft reuse: `draftInputKey` combines anchor
fingerprint and reframe count (`src/lib/inbox.ts:526`); clean receipt keys and
selection suppress repeated drafting (`src/lib/inbox.ts:537`, `src/lib/inbox.ts:674`).
Its tests cover receipt keys and cache loss
(`test/a-proposal-with-a-clean-draft-at-its-input-is-not-redrafted.test.ts:68`, `:86`).
Neither mechanism reads or writes a task's `verify` field. They select/classify or
retain an opaque draft whose verification is governed by the separate paths above.

## Open questions

- Which value did a particular live proposal actually emit or retain? The static
  producer is the worker transcript (`src/lib/inbox.ts:3106`) and approval reads
  the runtime draft cache (`src/run-task.ts:37579`); no live proposal/cache or
  resulting shard was supplied or inspected. This trace establishes the code path,
  not a runtime observation of one proposal.
