# Coverage improvement refusals from W1-T20649

Both recorded refusals carry HTTP 502 from the GitHub Actions workflow jobs list. The current reader retries that failure once.

## REFUSED ROWS:

The ledger extract contains two `coverage_improvement.refused` rows from
`2026-12-26T10:45:52.753Z` inclusive to `2027-01-02T10:45:52.753Z` exclusive.
The extraction summary reports one live ledger and 131 gzip archives read, with zero unread archives.
The JSON quotes below preserve the recorded values, including the final `\n` in each `detail`.

```jsonl
{"ts":"2026-12-27T16:31:34.708Z","reason":"github_unreadable","detail":"workflow run lookup unreadable: Command failed: gh api repos/craigoley/remudero/actions/runs/52123480454/jobs?per_page=100\ngh: Server Error (HTTP 502)\n","run_id":"MEASUREMENT-CADENCE-1798386466789"}
{"ts":"2026-12-31T01:41:44.382Z","reason":"github_unreadable","detail":"workflow run lookup unreadable: Command failed: gh api repos/craigoley/remudero/actions/runs/52833898020/jobs?per_page=100\ngh: Server Error (HTTP 502)\n","run_id":"MEASUREMENT-CADENCE-1798673338502"}
```

## ENDPOINT AND STATUS:

| Ledger `run_id` | GitHub endpoint in `detail` | HTTP status | Current reader |
| --- | --- | --- | --- |
| `MEASUREMENT-CADENCE-1798386466789` | Workflow jobs list, `GET /repos/craigoley/remudero/actions/runs/52123480454/jobs?per_page=100` | 502 | Retries once |
| `MEASUREMENT-CADENCE-1798673338502` | Workflow jobs list, `GET /repos/craigoley/remudero/actions/runs/52833898020/jobs?per_page=100` | 502 | Retries once |

[`workflowJobsForRunRestArgs`](../../src/lib/coverage-improvement.ts#L388-L390) builds both paths.
In [`fetchMergedCoverageArtifact`](../../src/lib/coverage-improvement.ts#L582-L627), the jobs read retries once when stderr has a line matching `/^gh: .* \(HTTP 502\)$/m`.
Both recorded error lines match. The workflow runs list, artifact list, and artifact zip download calls are outside that loop and refuse on their first failure.

If the second jobs read fails, the outer catch records `github_unreadable` with the `workflow run lookup unreadable` prefix. Both rows contain the error that reached the ledger. They carry neither an attempt count nor a code revision, so the historical attempt count and whether either request would have succeeded on retry are unknown.

## SUCCESSOR FILING

None needed for the two recorded failures. Both match the existing retry.

## VERDICT: COVERED
