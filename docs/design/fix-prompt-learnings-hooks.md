# Fix-round prompt assembly and learnings-selection hooks

The fix prompt has no matched-learnings input; the existing fix-round selector observes matches for logging only.

Locations below were verified against the implementation checkout on 2026-12-15.
They are navigation anchors, not stable API identifiers; search the named symbols after a rebase.

## Prompt renderer and callers

`renderFixPrompt` is exported at `src/lib/prompt-render.ts:449`. Its current signature is:

```ts
renderFixPrompt(opts: {
  task: {
    id: string;
    title: string;
    files?: readonly string[];
    design?: string;
    amendment?: string;
    narrativeUnavailable?: true;
  };
  round: number;
  branch: string;
  evidence: FixEvidence;
  baselineDiffFiles?: readonly string[];
  harnessCommits?: boolean;
  censusSnapshotPath?: string;
  reachableRemedyFiles?: readonly RemedyFileForGate[];
  scopeRetryPaths?: readonly string[];
  skillsPart?: string;
}): string
```

`skillsPart` is rendered skill guidance, not selected learnings. There is no matched-learnings
parameter in this signature, and the current callers do not supply a learnings block.

All invocations under `src/` are:

| File and line | Purpose and current inputs |
| --- | --- |
| `src/cli/commands/fix.ts:5694` | Main fix-round prompt: task, attempt, branch, evidence, harness ownership, census snapshot, scope retry paths, rendered skills, baseline diff files and reachable remedies. |
| `src/cli/commands/run-task-verb.ts:3435` | Pre-push census/coverage repair: task, strike, branch, harness ownership, census snapshot, synthetic CI failure evidence from the refusal and reachable remedies. |
| `src/run-task.ts:6572` | Plan merge-conflict worker: task restricted to unmerged paths, round 1, PR branch, harness ownership, plan conflict findings and operator constraint. |
| `src/run-task.ts:6690` | Plan gate-repair worker: task restricted to allowed files, round 1, PR branch, harness ownership, gate findings, CI failures and operator constraint. |
| `src/cli/commands/fix.ts:2690` | `fixPromptTemplate(evidence: FixEvidence, harnessCommits: boolean): string \| undefined`, defined at line 2688; renders placeholder task/evidence for prompt revision tracking rather than dispatching a worker. |
| `src/lib/fix-lineage-replay.ts:289` | Replay prompt: prepared task/branch, round 1, harness ownership, baseline files and recorded review evidence. |

The main assembly starts at `src/cli/commands/fix.ts:5693`: the renderer result and round-specific
evidence are joined into `prompt`. That value reaches the worker through `fixArgs.prompt` at
line 5800 and `spawnFixWorkerBounded` at line 5989. The evidence producer is `evidenceBase` at
line 5569, augmented into `evidence` at line 5602: it chooses current merge-conflict, CI-log or
review/gate evidence for this strike.

## Selection API

`selectLearnings` is exported at `src/lib/learnings.ts:2231`. Its current signature is:

```ts
selectLearnings<T extends LearningEntry>(
  entries: T[],
  taskFiles: string[] | undefined,
  budgetChars: number = DEFAULT_KNOWLEDGE_BUDGET_CHARS,
  context?: LearningsSelectionContext,
): {
  selected: T[];
  dropped: T[];
  matchedBy: LearningMatchCounts;
  propensity?: Record<string, number>;
  selectedMatches?: Array<{ id: string; counts: LearningMatchCounts }>;
} & LearningDrawRecord
```

`DEFAULT_KNOWLEDGE_BUDGET_CHARS` is 8,148 (`src/lib/learnings.ts:44`).
`LearningsSelectionContext` at line 1943 accepts `text?: string | readonly string[]`,
`includeMatchDetails?: boolean`, `usage?: LearningUsage`, `seed?: number`,
`propensityDraws?: number`, and `knownSymbols?: ReadonlySet<string> | readonly string[]`.
Only active entries are candidates. With absent or empty task files, selection requires a
symbol or error-signature hit; an empty file list does not select the whole corpus.

The material loader is `loadLayeredLearningsForTaskFiles` at `src/lib/learnings.ts:1184`:

```ts
loadLayeredLearningsForTaskFiles(
  homes: LayeredLearningsHomes,
  taskFiles: string[] | undefined,
  context?: LearningsSelectionContext,
): LayeredLearningsResult
```

It loads indexed project candidates, then merges user-overall and verified global entries.
The matching text must reach both loader and selector so index pruning sees the same evidence.

## Match counts and weights

`matchCounts` is private at `src/lib/learnings.ts:2158`, with this current signature:

```ts
matchCounts(
  entry: LearningEntry,
  taskFiles: string[],
  haystack: string,
  knownSymbols: LearningsSelectionContext["knownSymbols"],
): LearningMatchCounts
```

It returns `{ file, symbol, error }`: file-glob matches, boundary-aware literal symbol hits
(including fact-derived symbols when a known-symbol corpus is supplied), and literal
error-signature substring hits. The weights at lines 2172–2175 are error = 3, symbol = 2,
file = 1, with `MATCH_STRENGTH_FRACTION = 0.25`. `matchStrength` at line 2177 computes
`3 * error + 2 * symbol + file`.

These weights control the strength cutoff during budget filling; sorting first compares error,
symbol and file counts lexicographically, then layer, optional usefulness draw, citation date
and id. Once one entry is selected, candidates below 25% of the best strength are dropped.

## Existing shadow hook and insertion point

`fixLearningsShadowFields` at `src/lib/fix-learnings-shadow.ts:31` currently takes:

```ts
fixLearningsShadowFields(round: FixLearningsRound, input: {
  config: Config;
  repo: string;
  failures: readonly CiFailure[];
  review: FixEvidence["review"];
})
```

Its context producer at lines 41–45 concatenates failing check names, titles, the final 6,000
characters of each log, unmet review claims, and finding mechanisms/remedies. It derives
project, user-overall and global homes from the supplied config/repo, loads layered entries at
line 47 and calls `selectLearnings(entries, undefined, fields.budget_chars, context)` at line 52.
Passing `undefined` task files admits symbol/error matches only. It returns match ids/kinds
and selection status for the ledger, not rendered learning facts.

The production caller is `src/cli/commands/fix.ts:5840`: `recordFixLearningsShadow` logs
`fix.learnings_shadow` using config, review repository, `priorCiFailures ?? []` and
`evidence.review`. `priorCiFailures` at line 5566 retains only failures relevant to this round.
The callback runs at lines 5877 and 5975. Its offered/withheld arm currently changes observation
metadata only; neither arm injects learnings into the prompt.

For a later injection implementation, the main assembly seam is immediately before the prompt
array at `src/cli/commands/fix.ts:5693`, after round evidence is finalized. Selection must happen
there from real round evidence and loaded entries, and its rendered result must be passed into
an explicit renderer input added at `src/lib/prompt-render.ts:449`. The existing observation at
line 5840 happens after prompt construction and cannot itself supply that prompt. Reuse the
shadow context construction so observation and injection do not silently match different text.
`renderMatchedLearnings(selected: LearningEntry[], notes?: ReadonlyMap<string, string>): string`
at `src/lib/learnings.ts:2491` is the existing matched-fact rendering hook.

A later renderer change must account for every caller above, preserve plan-gate behavior and
keep placeholder template rendering independent of live corpus selection. The existing shadow
suite, `test/learning/a-fix-round-records-the-learnings-its-failure-would-match.test.ts`, includes
prompt equality checks across arms; those encode today's observation-only behavior.

This note identifies the hooks and data path. It introduces no prompt or selection behavior.
