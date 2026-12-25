# Does drain.ts's import closure reach inbox.ts? (W1-T18921)

Read-only recon at `d617c1cfda`. It files no refactor and changes no source.

drain-inbox-verdict: EDGE

direct-importers: 45 files import `./inbox.js` by that specifier; 47 files under `src/` import inbox.ts; 246 files under `test/` import it too (lists and specifiers below).

consumed-symbols: values `createProposalShardReader`, `parseProposalRegistryResult`, `proposalShardDir`, `updateProposalRegistry`, `updateProposalRegistryAsync`, `ledgerProposalVerdicts`, `loadProposalRegistry`, `SKILL_DRAFT_ID_PREFIX`, `inboxDraftPrompt`, `runDraftRung`; types `Proposal`, `EvidenceAnchor`, `UpdateProposalRegistryOpts`, `DraftSpawn`, `SkillLifecycleAction`.

## Symbols by the module that enters inbox.ts

| Module in `src/lib` | Values | Types only |
|---|---|---|
| `bakeoff-trigger` | `createProposalShardReader`, `parseProposalRegistryResult`, `proposalShardDir`, `updateProposalRegistry` | `Proposal` |
| `retro` | `updateProposalRegistry`, `updateProposalRegistryAsync` | `EvidenceAnchor`, `Proposal`, `UpdateProposalRegistryOpts` |
| `skill-workshop` | `ledgerProposalVerdicts`, `loadProposalRegistry`, `SKILL_DRAFT_ID_PREFIX`, `updateProposalRegistry` | `Proposal`, `SkillLifecycleAction`, `UpdateProposalRegistryOpts` |
| `verdict-calibration` | `updateProposalRegistry` | `Proposal`, `UpdateProposalRegistryOpts` |
| `inbox-verdict-receipts` | `ledgerProposalVerdicts` | none |
| `inbox-bakeoff` | `inboxDraftPrompt`, `runDraftRung` | `Proposal`, `DraftSpawn` |
| `machine-filing-judge` | none | `Proposal` |

## Method and size of the graph

- Graph: `depcruise src --config .dependency-cruiser.cjs --output-type json`, walked to full depth.
- Closures, counting only `src/` files and the starting file: drain.ts 414, inbox.ts 294. inbox.ts does not reach drain.ts.
- drain.ts has no direct import of inbox.ts.
- The shortest path is `drain -> sweep -> bakeoff-trigger -> inbox`.
- There are 62 simple paths (no module repeated). 27 use no type-only edge, so the verdict holds at runtime.
- Every path passes through `sweep.ts`. A type-only route, `drain -> dispatch-governor =type=> sweep`, bypasses the direct `drain -> sweep` import.
- Limit: only literal import specifiers appear in this graph, and one parser (swc) produced it.

## Direct importers

The 45 files importing `./inbox.js`, all in `src/lib` (some import types only):
approval-jobs, ask-classification, bakeoff-trigger, benchmark-readiness-intake, board-review, ci-friction-gardener, code-health-store, codeql-quality-intake, daemon, digest, doctrine-lifecycle, fix-learnings-shadow, fleet-lane, garden-registry, improvement-thread, inbox-bakeoff, inbox-board-referents, inbox-draft-settled, inbox-gardener, inbox-replay, inbox-responder, inbox-thread-items, inbox-thread-view, inbox-verdict-command, inbox-verdict-receipts, inbox-view, instance-inbox-proposal, knowledge-gardener, machine-filing-judge, measurement-cadence, nav-badge-view, needs-you-view, opportunity-intake, opportunity-outcomes, panel-graph, redesign-gardener, retro, rule-efficacy, ruling-judge, skill-eval-auto, skill-eval-command, skill-workshop, status-board, verdict-calibration, verify-human-judge.

The other 2 files under `src/`:

- `src/run-task.ts` imports `./lib/inbox.js`.
- `src/cli/commands/daemon.ts` imports `../../lib/inbox.js`.

The 246 test files use `#src/lib/inbox.js` or `../src/lib/inbox.js`. To list them:
`git grep -lE "(from|import\(|import) *[\"'][^\"']*/inbox\.js[\"']" -- test`

## Every path from drain.ts to inbox.ts

Names are files in `src/lib` without `.ts`. `=type=>` marks a type-only import.

```text
drain -> dispatch-governor =type=> sweep -> bakeoff-trigger -> inbox-bakeoff -> inbox
drain -> dispatch-governor =type=> sweep -> bakeoff-trigger -> inbox
drain -> dispatch-governor =type=> sweep -> bakeoff-trigger -> judge-replay-batch -> judge-replay-settled-corpus -> verdict-calibration -> inbox
drain -> dispatch-governor =type=> sweep -> bakeoff-trigger -> knowledge-gaps -> retro -> inbox
drain -> dispatch-governor =type=> sweep -> bakeoff-trigger -> knowledge-gaps -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> bakeoff-trigger -> knowledge-gaps -> retro -> skill-workshop -> inbox
drain -> dispatch-governor =type=> sweep -> cost-anomaly -> retro -> inbox
drain -> dispatch-governor =type=> sweep -> cost-anomaly -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> cost-anomaly -> retro -> skill-workshop -> inbox
drain -> dispatch-governor =type=> sweep -> fold-debt-pull -> mutation-verdict-pull -> retro -> inbox
drain -> dispatch-governor =type=> sweep -> fold-debt-pull -> mutation-verdict-pull -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> fold-debt-pull -> mutation-verdict-pull -> retro -> skill-workshop -> inbox
drain -> dispatch-governor =type=> sweep -> machine-filing-judge -> flake-incident-gardener -> selector-shadow-gardener -> fold-debt-pull -> mutation-verdict-pull -> retro -> inbox
drain -> dispatch-governor =type=> sweep -> machine-filing-judge -> flake-incident-gardener -> selector-shadow-gardener -> fold-debt-pull -> mutation-verdict-pull -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> machine-filing-judge -> flake-incident-gardener -> selector-shadow-gardener -> fold-debt-pull -> mutation-verdict-pull -> retro -> skill-workshop -> inbox
drain -> dispatch-governor =type=> sweep -> machine-filing-judge =type=> inbox
drain -> dispatch-governor =type=> sweep -> mutation-verdict-pull -> retro -> inbox
drain -> dispatch-governor =type=> sweep -> mutation-verdict-pull -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> mutation-verdict-pull -> retro -> skill-workshop -> inbox
drain -> dispatch-governor =type=> sweep -> recycle-yield =type=> retro -> inbox
drain -> dispatch-governor =type=> sweep -> recycle-yield =type=> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> recycle-yield =type=> retro -> skill-workshop -> inbox
drain -> dispatch-governor =type=> sweep -> retro -> inbox
drain -> dispatch-governor =type=> sweep -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> retro -> skill-workshop -> inbox
drain -> dispatch-governor =type=> sweep -> reviewer-duration-tail -> host-resource-gardener -> retro -> inbox
drain -> dispatch-governor =type=> sweep -> reviewer-duration-tail -> host-resource-gardener -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> reviewer-duration-tail -> host-resource-gardener -> retro -> skill-workshop -> inbox
drain -> dispatch-governor =type=> sweep -> workflow-alert-intake -> mutation-verdict-pull -> retro -> inbox
drain -> dispatch-governor =type=> sweep -> workflow-alert-intake -> mutation-verdict-pull -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> dispatch-governor =type=> sweep -> workflow-alert-intake -> mutation-verdict-pull -> retro -> skill-workshop -> inbox
drain -> sweep -> bakeoff-trigger -> inbox-bakeoff -> inbox
drain -> sweep -> bakeoff-trigger -> inbox
drain -> sweep -> bakeoff-trigger -> judge-replay-batch -> judge-replay-settled-corpus -> verdict-calibration -> inbox
drain -> sweep -> bakeoff-trigger -> knowledge-gaps -> retro -> inbox
drain -> sweep -> bakeoff-trigger -> knowledge-gaps -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> bakeoff-trigger -> knowledge-gaps -> retro -> skill-workshop -> inbox
drain -> sweep -> cost-anomaly -> retro -> inbox
drain -> sweep -> cost-anomaly -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> cost-anomaly -> retro -> skill-workshop -> inbox
drain -> sweep -> fold-debt-pull -> mutation-verdict-pull -> retro -> inbox
drain -> sweep -> fold-debt-pull -> mutation-verdict-pull -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> fold-debt-pull -> mutation-verdict-pull -> retro -> skill-workshop -> inbox
drain -> sweep -> machine-filing-judge -> flake-incident-gardener -> selector-shadow-gardener -> fold-debt-pull -> mutation-verdict-pull -> retro -> inbox
drain -> sweep -> machine-filing-judge -> flake-incident-gardener -> selector-shadow-gardener -> fold-debt-pull -> mutation-verdict-pull -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> machine-filing-judge -> flake-incident-gardener -> selector-shadow-gardener -> fold-debt-pull -> mutation-verdict-pull -> retro -> skill-workshop -> inbox
drain -> sweep -> machine-filing-judge =type=> inbox
drain -> sweep -> mutation-verdict-pull -> retro -> inbox
drain -> sweep -> mutation-verdict-pull -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> mutation-verdict-pull -> retro -> skill-workshop -> inbox
drain -> sweep -> recycle-yield =type=> retro -> inbox
drain -> sweep -> recycle-yield =type=> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> recycle-yield =type=> retro -> skill-workshop -> inbox
drain -> sweep -> retro -> inbox
drain -> sweep -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> retro -> skill-workshop -> inbox
drain -> sweep -> reviewer-duration-tail -> host-resource-gardener -> retro -> inbox
drain -> sweep -> reviewer-duration-tail -> host-resource-gardener -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> reviewer-duration-tail -> host-resource-gardener -> retro -> skill-workshop -> inbox
drain -> sweep -> workflow-alert-intake -> mutation-verdict-pull -> retro -> inbox
drain -> sweep -> workflow-alert-intake -> mutation-verdict-pull -> retro -> skill-workshop -> inbox-verdict-receipts -> inbox
drain -> sweep -> workflow-alert-intake -> mutation-verdict-pull -> retro -> skill-workshop -> inbox
```
