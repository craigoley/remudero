# Inbox recommendation refusals

`inbox.recommendation_refused` reports how many proposal fingerprints failed recommendation validation in a backfill tick.

## Production writer

The sole production emitter is `startRecommendationBackfill` in
[`src/lib/inbox-recommendation.ts`](../../src/lib/inbox-recommendation.ts#L719). It logs
`{ count: t.refused }` when the returned count is positive. The source line numbers below refer to
commit `1771067ee5ac19c6312871895247705118c8e03e`.

`backfillRecommendations` allows at most two writer attempts per pending item. If the first answer
fails `checkRecommendation`, the second prompt includes the first answer’s checker problems
(lines 664–677). If both answers fail validation, the refused branch atomically writes the
proposal ID mapped to its fingerprint in `inbox-recommendation-refusals.json` under the state
directory, then increments `tick.refused` once (path at line 72, write and count at lines 683–688).
Later ticks skip the stored fingerprint while it remains current (lines 647–648).

Each refused proposal fingerprint contributes one to the count, even if validation returns
several problems. The count alone cannot identify the proposal or the checker cause. A writer
exception takes the `inbox.recommendation_failed` path (lines 668–679 and 721–723).

## Checker refusal causes

`checkRecommendation` returns these problems in `src/lib/inbox-recommendation.ts`.

| Source line | Cause |
| --- | --- |
| [381](../../src/lib/inbox-recommendation.ts#L381) | The answer is absent or fails the object check. |
| [384](../../src/lib/inbox-recommendation.ts#L384) | `action` must be one of `approve`, `decline`, `reframe`, `reply`, or `keep`. |
| [388](../../src/lib/inbox-recommendation.ts#L388) | The item’s current lane cannot route the selected action. `keep` is exempt. |
| [389](../../src/lib/inbox-recommendation.ts#L389) | The selected route posts input and `text` is missing, non-string, or blank. |
| [392](../../src/lib/inbox-recommendation.ts#L392) | The operator-message checker reports a missing part of the `why`. |
| [393](../../src/lib/inbox-recommendation.ts#L393) | `obsolete` must be a boolean. |
| [394](../../src/lib/inbox-recommendation.ts#L394) | `group` must be text when supplied. |
| [396](../../src/lib/inbox-recommendation.ts#L396) | `evidence` must be a list of strings naming PR numbers, commit SHAs, task IDs, or file paths. |
| [400](../../src/lib/inbox-recommendation.ts#L400) | An evidence entry does not resolve on main. |
| [404](../../src/lib/inbox-recommendation.ts#L404) | For `obsolete: true`, the checker reports `obsolete needs a merged PR or a commit on main as evidence` unless at least one entry resolves to either kind. |
