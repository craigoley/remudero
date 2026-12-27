# W1-T16863 follow-up on PR and round evidence

The selected ledger rows report 89.3 PR-minutes for `check:flake-screen`
across twelve rounds on seven pull requests. The rows give no identifiers
that tie individual PRs or rounds to that total, so the record lookup stopped
at the task record.

## Sources

Read the W1-T18276 task record at ops catalog commit
`088b2c59a521343ca4757107caaba59aeee9028b`, the commit that merged its filing
into `main`. The task record's blob SHA is
`4226f544531b07c65aa93db692bb8b8a297cbed7`. Private ops catalog record bodies withheld.

Parsed all 249 rows in the supplied export for `W1-T16863-1797960099909` and
matched the export summary's per-step counts. The requested window was
`2026-11-23T11:51:55.574Z` inclusive to `2026-12-23T11:51:55.574Z` exclusive.
Of those rows, 220 were emitted under the source run ID. The newest matching
row was at `2026-12-23T09:14:32.434Z`. The findings apply to this selected
export.

## Seven PR failure records

The `anchor.built` row reports seven PRs in aggregate. Its reference to
PR #10724 is a repository rule example. The references to ops PR #6580
identify the filing for this follow-up. Neither reference links a PR to the
reported cost. There are no attributable PR verdicts or record blob SHAs.

## Twelve round records

The same `anchor.built` row gives the round count. The `report.followups`
and `followup.harvested` rows repeat the request for individual records
without naming them. The source run's `verdict` row records `no_pr` and
describes missing failed-round evidence and a missing log. There are no
identifiable round records from which to verify check output, repairs, or
record blob SHAs.

## Reported cost reconciliation

The 89.3 PR-minutes, seven PRs, and twelve rounds are the aggregate reported
in `anchor.built`. The rows supply neither a per-round cost breakdown nor
the PR and round identifiers needed to join one. The reported total remains
unreconciled at the record level.

## Shutdown cause, pull requests 20917 and 21093

Read the four complete `flake-screen` job logs below through the GitHub job-log
API on 2026-12-27. Each log's checkout targets `refs/remotes/pull/<PR>/merge`,
confirming the PR association. The quoted shutdown and exit lines are positive
controls that the search reached the relevant log tails. All timestamps are UTC.

### Pull request 20917

Job log: https://github.com/craigoley/remudero/actions/runs/45649602866/job/139330256250

```text
2026-11-25T15:56:41.5845323Z ##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.
2026-11-25T15:56:41.5929558Z ##[error]Process completed with exit code 143.
```

Job log: https://github.com/craigoley/remudero/actions/runs/45665113471/job/139385175252

```text
2026-11-25T17:30:44.7058994Z ##[error]Process completed with exit code 143.
2026-11-25T17:30:44.7094921Z ##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.
```

Memory evidence in these two jobs: neither log contains an OOM-kill,
out-of-memory/heap-exhaustion or allocation-failure message, cgroup memory event,
or free-memory reading. The shutdown message and exit code 143 establish
termination but do not identify its cause; they do not establish memory exhaustion.

unreadable source: runner-service shutdown diagnostics and host/kernel memory
telemetry for PR 20917's quoted timestamps (not present in the retrieved GitHub
job logs; their availability elsewhere was not established).

verdict 20917: UNKNOWN

### Pull request 21093

Job log: https://github.com/craigoley/remudero/actions/runs/46047601247/job/140670726407

```text
2026-11-27T18:13:47.6891459Z ##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.
2026-11-27T18:13:47.7186597Z ##[error]Process completed with exit code 143.
```

Job log: https://github.com/craigoley/remudero/actions/runs/46047601247/job/140693371316

```text
2026-11-27T19:09:56.6654149Z ##[error]Process completed with exit code 143.
2026-11-27T19:09:56.6863350Z ##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.
```

Memory evidence in these two jobs: neither log contains an OOM-kill,
out-of-memory/heap-exhaustion or allocation-failure message, cgroup memory event,
or free-memory reading. The shutdown message and exit code 143 establish
termination but do not identify its cause; they do not establish memory exhaustion.

unreadable source: runner-service shutdown diagnostics and host/kernel memory
telemetry for PR 21093's quoted timestamps (not present in the retrieved GitHub
job logs; their availability elsewhere was not established).

verdict 21093: UNKNOWN

Memory exhaustion remains unestablished for both PRs. These UNKNOWN verdicts are
reported to the operator; the shipped memory bound is unchanged.
