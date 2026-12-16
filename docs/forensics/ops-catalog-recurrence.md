# Ops-catalog failure recurrence

One specific failure still recurs: 13 of the week's 23 failed landing reviews had finished, but could not publish because the daemon's reviewer code was behind main.

OPS-CATALOG RECORD: W1-T10232, craigoley/remudero-ops/plan/tasks.d/W1-T10232-scout-feedback-landing-review-failed.yaml | revision: catalog commit 4fc01a620ed5264aacd224bf9ef58599a3f6423f; record blob 1f2e15925b0ce9f4541450de3352c878e5b93b26

LEDGER WINDOW: UTC trailing seven days | forms: gzip rotations, plain rotations, live NDJSON | per-form coverage: gzip 581 of 581 read; plain 0 of 0; live 1 of 1; none unread | newest row ts: 2026-12-16T12:06:10.865Z

The window is **2026-12-09T08:46:17.000Z inclusive to 2026-12-16T08:46:17.000Z exclusive**. The daemon host's
ledger was read at 2026-12-16 12:06 UTC, without writing to it. The step counted is exactly `feedback.landing_review.failed`.

## Coverage

| Ledger form | Files in corpus | Files read | Unread | Rows in window, any step | Matching rows in window |
| --- | ---: | ---: | ---: | ---: | ---: |
| Gzip rotations | 581 | 581 | 0 | 2,341,257 | 23 |
| Plain rotations | 0 | 0 | 0 | 0 | 0 |
| Live NDJSON | 1 | 1 | 0 | 9,601 | 0 |

337 of the gzip files were rotated before the window opened. They were searched for this step only, and none of their
matching rows falls in the window; the other 244 were read in full. No matching line was malformed or repeated.

Positive control: the same scan finds the row at 2026-12-15T15:16:59.397Z, which the earlier
[landing review failure census](feedback-landing.md#landing-review-failures-ledger-census) names as its newest.
Over the whole ledger it finds 164 rows, from 2026-09-30T12:36:55.911Z to that same row.

## Groups by reason, exit_code, error, and count

`<absent>` means that the row has no such property. No row held an empty string or `null`.

| reason | exit_code | error | count | Pull requests | First row (UTC) | Last row (UTC) |
| --- | --- | --- | ---: | ---: | --- | --- |
| `<absent>` | `2` | `<absent>` | 18 | 13 | 2026-12-10 17:47:57.250 | 2026-12-15 15:16:59.397 |
| `<absent>` | `<absent>` | `"This operation was aborted"` | 5 | 4 | 2026-12-11 15:03:33.108 | 2026-12-14 03:02:34.207 |
| **Total** | | | **23** | **17** | | |

The total equals the 23 matching rows. No row in the window came from the unparseable-URL branch.

## What the exit code 2 rows were

`exit_code: 2` covers several outcomes, so the group alone does not name a failure. Each row was matched to the review rows
written for the same pull request by the same daemon process (`pr_url` and `actor_pid`) within five seconds before it.
All 18 matched one clear outcome.

| Outcome on the review's own rows | Rows | Pull requests |
| --- | ---: | --- |
| `review.post_refused`, reviewer code materially behind `origin/main`, with `review.refused_after_finished_review` | 13 | 21994, 22022, 22069, 22146, 22167, 22173 (4 rows), 22228, 22239 (2 rows), 22348 |
| `review.post_refused`, `claim_lost` | 2 | 22014, 22099 |
| `review.stood_down`, `head-write-in-flight` | 2 | 22279 (2 rows) |
| `review.stood_down`, `pr_merged` | 1 | 22266 |

The first outcome runs from 2026-12-10 to 2026-12-15 on nine pull requests. In each case the review had finished and its result
was withheld, so the review had to run again. The check that withholds it is `reviewerCodePublicationRefusal` in
[review.ts](../../src/lib/review.ts). The two `claim_lost` rows and both rows for 22279 followed an earlier review on the same
pull request that had already posted success, and 22266 had already merged.

For four of the five aborted rows, the review recorded `review.run_threw` at the same moment. The fifth, for 22033, has no
companion row. Nothing in these rows says what aborted the review.

RECURRENCE VERDICT: YES, a specific failure recurs. A finished landing review is refused publication because the reviewer code is materially behind `origin/main`: 13 of 23 rows in the window, on nine pull requests, most recently 2026-12-15T15:16:59.397Z.

This is a recurrence signal, not a root-cause diagnosis. It shows which refusal repeats. It does not show why the daemon's
code was behind main each time, or whether the refusal was the wrong choice.

W1-T10232 fixed a different fault: two reviews of one pull request running at once. That fix reached main on 2026-12-04
([#21705](https://github.com/craigoley/remudero/pull/21705)), and all 23 rows are later. They show that this step still fails,
not that the overlap came back. The earlier
[terminal cause report](landing-review-failures.md) could not name the cause of its exit code 2 rows, because it had only the
census counts. The method above names it for these 18, and older rows would need the same match.

## How to repeat this

1. Read `state/ledger.*.ndjson.gz`, `state/ledger.*.ndjson` and `state/ledger.ndjson` on the daemon host as one set.
2. Keep parsed rows whose `step` equals `feedback.landing_review.failed` and whose `ts` is in the window, dropping exact repeats.
3. Group on the JSON values of `reason`, `exit_code` and `error`, keeping an absent property apart from an empty one.
4. For each row, list the `review.*` rows with the same `pr_url` and `actor_pid` in the 30 minutes before it, and read the last few.
