# Fix-lane scope refusals after the partly-touched remedy

The host ledger recorded 14 confirmed fully-untouched `path-not-changed` refusals after the November remedy and before W1-T15484. The count fell to zero in the observed window after W1-T15484. Two fully-untouched asks demonstrably reached the new review path and stood down at other scope checks.

## Measurement

The host extract covers December 2, 2026 at 10:23:27.841 UTC through December 16 at 10:23:27.841 UTC, end exclusive. It contains 120 `fix.commit_refused` rows and 58 `fix.scope_amendment` rows from one live ledger and 309 gzip archives, with zero unread archives. The newest selected row is December 16 at 07:35:42.624 UTC. The extract starts after the November 17 W1-T10900 remedy (`9e8702bbd7`, PR #19222), so it leaves the November 17–December 2 interval unmeasured.

The count uses `fix.scope_amendment` rows with outcome `refused` and reason `path-not-changed`, matched to `fix.commit_refused` rows with `scope_amendment_refusal=path-not-changed` by PR, run, and head SHA. Each matched pair counts as one refusal. A single-path ask is fully untouched when the validator names that path as unchanged. The two multi-path rows name the first unchanged path, and the extract lacks the worker diff needed to classify the other requested paths.

| Period in the extract | Rows across both steps | Partly-touched refusals confirmed | Fully-untouched refusals confirmed | Unclassified multi-path refusals | Total paired refusals |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before W1-T15484 | 133 | 0 | 14 | 2 | 16 |
| From W1-T15484 onward | 45 | 0 | 0 | 0 | 0 |

The 16 historical pairs span 11 PRs. Zero asked for `src/cli/commands/fix.ts`, the path named by the original proposal. The second period starts at the December 9 22:58:19 UTC commit timestamp of W1-T15484 (`b4dfdea849`, PR #21949). The exact host rollout time is unverified. The 45 later rows include 18 scope-amendment rows and 27 commit-refusal rows. Two scope rows marked `judged_on_request: true` confirm the new branch ran in production.

## Why the two requests stood down

W1-T10900 trimmed untouched paths from mixed asks and preserved the fully-untouched refusal. At this checkout, `src/cli/commands/fix.ts` still trims mixed asks, and W1-T15484 sends asks with zero requested paths in the worker diff to `judged-on-request` review. The existing `none` control in `test/fix-lane/a-fix-round-drops-unchanged-scope-paths-before-it-asks-for-an-amendment.test.ts` expects a created amendment with that mode. The scope validator skips the changed-path check in this mode for a fix request and still applies the other checks.

- PR #22223 requested `plan/tasks.yaml` and received `plan-path`, the designed stop for granting a plan path through scope amendment.
- PR #22402 requested `src/lib/sweep.ts` and received `ops-landing-refused` when plan preflight reported an existing violation. The commit-refusal row records that the fix lane pushed the in-scope repairs before escalating the scope refusal.

The observed stand-downs follow the designed scope checks. The recent extract shows zero recurrence of the fully-untouched `path-not-changed` refusal itself.

## Proposal provenance

W1-T11060's task record is absent from `plan/tasks.yaml` and `plan/tasks.d/` in the core checkout and exists under `plan/tasks.d/` in the separate ops catalog. The historical `no_pr` run ID is unverified because the supplied extract contains only fix commit-refusal and scope-amendment steps. The later core commit `48d84502e4` (PR #21720) carries the W1-T11060 task trailer.

## Operator recommendation

Close the `path-not-changed` recurrence class on the observed post-W1-T15484 evidence.
