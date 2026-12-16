# Name the terminal cause of each feedback.landing_review.failed row (read-only diagnosis)

The available census accounts for 163 failed landing-review attempts. It identifies the immediate error for 14 and preserves only a return code for 149.

## Evidence window

The checked-in host census covers **2026-10-02 00:38:41.574 UTC inclusive through 2026-12-16 00:38:41.574 UTC exclusive**. Its staging summary reports one live file, zero plain rotations, 519 gzip rotations and zero unread archives. The newest matching row was at 2026-12-15 15:16:59.397 UTC. The 163 matches establish that the scan reached this event stream. The counts below come from that census. [Host census](feedback-landing.md#landing-review-failures-ledger-census)

The original scout filing reports three rows in each half of its trailing seven days. The later census covers a wider window and publishes aggregate counts. The original six rows' identifiers and values are unavailable in the evidence for this diagnosis, so their individual classifications remain unverified. [Scout filing](https://github.com/craigoley/remudero/pull/13029)

## The three failure branches

The daemon gives the landing sweep an in-process, deterministic review callback. The landing code supplies either a URL returned by GitHub's open-PR listing or a pull-request URL extracted from successful PR creation output. Each failure event includes `pr_url`. [URL producers](../../src/lib/feedback-landing.ts#L1073-L1133) · [Listing decoder](../../src/lib/feedback-landing.ts#L2716-L2735) · [Daemon wiring](../../src/cli/commands/daemon.ts#L2364-L2382)

| Event field | Branch and terminal cause at the handoff |
| --- | --- |
| `reason: "unparseable pull-request URL"` | The callback could not extract a numeric PR number from the supplied URL. The review command never started. |
| Nonzero `exit_code` | The review command resolved with a nonzero code. Several terminal paths return the same number. |
| `error` | The review promise rejected. The wrapper retained the exception message, which can identify the terminating condition. |

A poll that requests a review already running for the same PR returns silently. Settlement releases that PR for a later poll, so census counts are attempts and can include repeated attempts on one PR. [Failure emitter and retry behavior](../../src/run-task.ts#L11969-L11993)

## Classification of the 163 census rows

| Branch | Recorded value | Rows | Terminal cause supported by the evidence |
| --- | --- | ---: | --- |
| URL parse | `reason: "unparseable pull-request URL"` | 0 | This branch was absent in the measured census. |
| Resolved nonzero | `exit_code: 2` | 148 | The command declined or withheld review completion. The specific reason is unknown for these rows. |
| Resolved nonzero | `exit_code: 1` | 1 | The command returned a setup refusal or ended with a non-success verdict. The sole row, at 2026-11-17 05:28:50.907 UTC, has neither `reason` nor `error` to distinguish those paths. |
| Rejected | `This operation was aborted` | 5 | The review was interrupted by cancellation. The message leaves the initiating action unknown. |
| Rejected | GitHub API rate-limit error | 4 | GitHub rejected an API request under rate limiting. The census records four distinct PRs. It leaves the endpoint and limit type unknown. |
| Rejected | Pacer refused a blocking sleep of 25 ms | 2 | Local GitHub pacing refused a synchronous wait on the event-loop thread. The blocked call stopped before it could run. |
| Rejected | Pacer refused a blocking sleep of 1,315 ms | 1 | Same local pacing refusal. |
| Rejected | Pacer refused a blocking sleep of 1,757 ms | 1 | Same local pacing refusal. |
| Rejected | Pacer stood down at 1,513/15,000 core quota | 1 | A local GitHub budget guard refused admission. The census preserves the quota reading and leaves the triggering threshold unknown. |
| **Total** | | **163** | **149 resolved nonzero and 14 rejected.** |

On the current review path, code `2` can represent a PR that closed after listing, a live claim or concurrent head write that makes the command stand down, or a withheld verdict. Code `1` can come from a refusal to use the resolved subject checkout or from a non-success verdict. The landing caller supplies only `--repo` and deterministic mode. It omits the optional exit-cause file used to record the command's named disposition. The census gives no basis for assigning the 148 code-`2` rows to one disposition or for declaring the code-`1` row an acceptance failure. [Closed PR handling](../../src/cli/commands/review.ts#L4211-L4223) · [Claim and head-write handling](../../src/cli/commands/review.ts#L4714-L4722) · [Subject refusal](../../src/cli/commands/review.ts#L4373-L4388) · [Verdict return codes](../../src/cli/commands/review.ts#L5100-L5126) · [Optional exit cause](../../src/cli/commands/review.ts#L254-L289)

The current tracker supplies the review's abort signal. Both stale-review reclamation and restart drain can abort tracked reviews. A bare abort message cannot distinguish them. The GitHub transport's local errors distinguish a refused blocking sleep from a quota-floor stand-down. Both are pre-call refusals, while the API rate-limit error describes an upstream refusal. [Tracking and abort producers](../../src/lib/sweep.ts#L24265-L24282) · [Stale review reclaim](../../src/lib/sweep.ts#L24365-L24378) · [Restart drain](../../src/lib/sweep.ts#L24408-L24428) · [Quota floor](../../src/lib/github-transport.ts#L750-L826) · [Pacer sleep refusal](../../src/lib/github-transport.ts#L917-L941)

## Fix task decision

The evidence does not warrant a blanket behavior fix. The December 4 change already suppressed overlapping requests for the same PR within the daemon. The census includes at least one later failure, based on its December 15 newest timestamp, but provides no count of later failures by cause. The overlap fix cannot be credited with removing any particular share of the code-`2` rows. [Duplicate-request fix](https://github.com/craigoley/remudero/pull/21705)

Cancellation and quota refusals have their own controls, and the code-`2` class combines several distinct outcomes. A narrowly scoped diagnostic fix is warranted if the retained history cannot resolve those outcomes. The landing event would need the review command's named terminal cause and an attempt identifier shared with the review ledger. The pacer sleep refusals would warrant a call-site fix if correlated rows identify a recurring synchronous call that could await pacing.

For the historical rows, the evidence required is a permitted extract of the original scout window and matching review events. Start with PR URL and timestamp, then use the review run ID and head SHA on the companion rows to distinguish repeated attempts. Useful events include `review.skipped_closed_before_review`, `review.subject_refused`, `review.stood_down`, `review.posted` and `review.in_process_reclaimed`. Keep a row unresolved if multiple review runs fit. The landing logger's run ID belongs to the daemon, and the review command creates its own run ID. [Daemon logger](../../src/cli/commands/daemon.ts#L1690) · [Review run identity](../../src/cli/commands/review.ts#L4233-L4235)
