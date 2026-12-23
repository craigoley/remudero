# Campaign shard writers and projection vocabulary

The checkout defines one campaign shard writer and one progress projection, with no production callers of either.

Audited at `13cf897a01f2a95c1c34ae134c6093230db0c6db`. Local `origin/main`
was `c6b001e22460ec4c8f0df0a032db38e302eb26a1`, one commit ahead; the two
campaign source modules have no diff between those revisions. These findings
describe tracked code in this checkout, not external consumers or deployed use.

## Writer and callers

`appendCampaignShardEvent` in `src/lib/campaigns.ts` is the sole writer of a
`campaign.shard` ledger row. Its production caller count is **0**. It validates
the event against `CAMPAIGN_SHARD_EVENTS`, requires a selected managed repo that
is not opted out, and requires a nonblank reason for `refused`. Only then does it
append through the injected `append` port or its default `appendLedger` to
`<root>/state/ledger.ndjson`. The row carries `campaign_id`, `repo`, `event`, an
optional `reason`, `task_id=campaign:<id>` and `run_id=campaign-<id>-<epoch>`.

| Symbol | Definition | Non-test callers across the repository |
| --- | --- | --- |
| `appendCampaignShardEvent` | `src/lib/campaigns.ts` | None (0 production calls) |
| `campaignShadowPass` | `src/lib/campaigns.ts` | None (0 production calls) |
| `campaignProgress` | `src/lib/campaign-progress.ts` | None (0 production calls) |

`campaignShadowPass` writes `campaign.shadow_pass`, not `campaign.shard`. It
returns a digest of the selected shards with `filed: 0`; it creates no task,
branch, shard file or PR. `plan/campaigns/` has no tracked files at this HEAD.

Reproduce the symbol and import sweep:

```sh
git grep -n -E 'appendCampaignShardEvent|campaignShadowPass|campaignProgress' HEAD -- '*.ts' '*.tsx' '*.js' '*.mjs' ':!test/**'
git grep -n -E 'campaigns\.(js|ts)|campaign-progress' HEAD -- '*.ts' '*.tsx' '*.js' '*.mjs' ':!test/**'
git grep -l -E 'campaign\.shard|appendCampaignShardEvent|campaignShadowPass|campaignProgress' HEAD -- '*.ts' '*.tsx' '*.js' '*.mjs'
git ls-tree -r --name-only HEAD plan/campaigns
```

The first sweep returns definitions and documentation references in the two
modules, providing a positive control for the searched symbols. The import
sweep finds only the projection's import of vocabulary and selection helpers
from `campaigns.ts`; it finds no consumer importing either entry point. The
third sweep returns those modules and two test files:
`test/console-api/a-campaign-shard-event-has-one-writer-over-the-projection-vocabulary.test.ts`
and `test/plan/a-campaign-fans-one-spec-out-into-one-task-per-managed-repo.test.ts`.
Those tests are the only callers found.

## Projection vocabulary and ordering

`CAMPAIGN_SHARD_EVENTS` in `src/lib/campaigns.ts` is the closed event vocabulary.
`src/lib/campaign-progress.ts` re-exports that list and derives `EVENT_STATE`
from it using `STATE_OF`:

| Ledger event | Projected repo state |
| --- | --- |
| No recognized shard event | `would-file` |
| `filed` | `filed` |
| `pr_open` | `pr-open` |
| `merged` | `merged` |
| `refused` | `refused` |

The `pr_open` ledger spelling and `pr-open` projection spelling are deliberately
different. `campaignProgress` starts every selected repo at `would-file` and
applies matching campaign rows in supplied array order: the last recognized
shard row for a selected repo wins. It does not sort timestamps or enforce
forward state transitions. Unknown events and unselected repos are ignored.
A shadow row only supplies `lastShadowPassAt` from the last matching shadow
row's string `ts`; it does not change any repo state.

## Console and serve consumption

No Console or serve code reads `campaignProgress` or imports its module at this
HEAD. The all-code symbol and import greps above answer this question: they
find no production consumer anywhere, including Console and serve. The opening
comment in `campaign-progress.ts` calls it a projection “the Console reads,”
but the caller search does not establish that integration. A test living under
`test/console-api/` is not a production Console consumer.

## W1-T16636 record boundary

There is no W1-T16636 plan record in this checkout. Both content and filename
searches are empty; the known task below provides a positive content control:

```sh
git grep -il -F W1-T16636 HEAD -- plan
git ls-tree -r --name-only HEAD plan | rg -i 'W1-T16636'
git grep -l -F W1-T10000 HEAD -- plan/tasks.d/W1-T10000-a-run-waiting-for-its-childs-memory-admission-never-holds-a-latched-restart.yaml
```

This establishes absence from the tracked plan, not absence from another task
catalog. This note declines to scope W1-T16636; its scope belongs to its owner.
