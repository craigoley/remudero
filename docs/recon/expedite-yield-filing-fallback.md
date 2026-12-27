# Measure how often the expedite yield fires with both ready waits unknown, and whether a filing-date fallback would flip the pick

Both dependency-ready waits were unknown in 12 of 88 one-lane yields (13.6%). A filing-date fallback would have kept the ordinary head first in all 12 cases.

## Window and count

The host ledger extract covers `[2026-11-27T17:55:23.049Z, 2026-12-27T17:55:23.049Z)`. The extraction summary reports one live file and 390 gzip archives read, with zero plain archives and zero unread archives. The first matching row was at `2026-11-29T19:48:32.183Z` and the last at `2026-12-14T12:24:07.861Z`.

Both wait fields were present on all 88 `dispatch.expedite_yielded` rows and every row had `lanes = 1`. Counts are per yield event.

| Expedited ready wait | Ordinary ready wait | Yields |
| --- | --- | ---: |
| Null | Null | 12 (`both_unknown_yields`, seven distinct head pairs) |
| Null | Known | 12 |
| Known | Null | 0 |
| Known | Known | 64 (ordinary wait was longer in all 64) |

## Filing-date replay

[The one-lane selector](../../src/lib/drain.ts) yields after a previous expedited start when either ready wait is null or the ordinary head's ready wait is strictly longer. For the 12 rows with both waits null, `would_flip` is yes if the ordinary replay wait is less than or equal to the expedited replay wait. That would put the expedited head first.

The replay used [`filingDatesFromPlanHistory`](../../src/lib/dispatch-value.ts) on first-parent, oldest-first patches with commit timestamps for the public plan at `b71a40b4e56bc948a8838d4cb3705b9e8bd9fdc9` and the Ops task shards at `ae902bb361c466584d90a0e9dac83c4ecdb3bed9`. Public dates took precedence where both histories held an ID, as in [the catalog filing reader](../../src/lib/dispatch-filing-catalogs.ts). Public history supplied five of the 13 distinct heads and Ops history supplied the other eight.

For each head, the replay subtracts the later of its filing time and its last dependency merge from the row's UTC timestamp. The recorded timestamp serves as the comparison time for both heads, so any offset from the selector clock cancels in the comparison. Dependency lists came from plan snapshots at the time of each row. W1-T15015 was the only head with a dependency. Its filing time was `2026-11-26T17:15:06Z` and its dependency merged at `2026-11-30T12:16:45Z`, so the two W1-T15015 waits use the merge time. [Dependency merge PR #21307](https://github.com/craigoley/remudero/pull/21307)

| Yield timestamp (UTC) | Expedited head | Expedited replay wait (ms) | Ordinary head | Ordinary replay wait (ms) | would_flip |
| --- | --- | ---: | --- | ---: | --- |
| 2026-11-29T19:48:32.183Z | W1-T15200 | 144966183 | W1-T9939 | 3795934183 | no |
| 2026-11-29T20:28:08.143Z | W1-T15200 | 147342143 | W1-T9939 | 3798310143 | no |
| 2026-11-30T05:54:57.521Z | W1-T15039 | 294704521 | W1-T10249 | 3520527521 | no |
| 2026-11-30T15:13:44.809Z | W1-T15015 | 10619809 | W1-T10667 | 3070318809 | no |
| 2026-11-30T15:20:19.530Z | W1-T15015 | 11014530 | W1-T10667 | 3070713530 | no |
| 2026-12-01T10:17:56.193Z | W1-T15229 | 244809193 | W1-T10232 | 3653885193 | no |
| 2026-12-01T11:57:43.654Z | W1-T15229 | 250796654 | W1-T10232 | 3659872654 | no |
| 2026-12-01T18:21:31.324Z | W1-T15161 | 358878324 | W1-T6153 | 4792269324 | no |
| 2026-12-01T20:06:25.088Z | W1-T15161 | 365172088 | W1-T6153 | 4798563088 | no |
| 2026-12-02T02:42:55.414Z | W1-T15231 | 303908414 | W1-T10232 | 3712984414 | no |
| 2026-12-02T04:45:16.901Z | W1-T15231 | 311249901 | W1-T10232 | 3720325901 | no |
| 2026-12-14T04:15:53.151Z | W1-T16886 | 1142151 | W1-T15939 | 937041151 | no |

The ordinary replay wait was longer in all 12 rows. The smallest gap was 935899000 ms, about 10.8 days.

RECOMMENDATION: Keep the yield on dependency-ready waits. The fallback would have changed zero picks in the measured population.
