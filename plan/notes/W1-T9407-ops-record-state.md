# W1-T9407 ops catalog record

ops catalog commit: `1140c826241ed2fd04a1029f8824a144709699c6`

record status: `blocked` ([record line 22](https://github.com/craigoley/remudero-ops/blob/1140c826241ed2fd04a1029f8824a144709699c6/plan/tasks.d/W1-T9407-check-ci-log-coverage-shard.yaml#L22))

refusal-amendment state: landed. [Record line 19](https://github.com/craigoley/remudero-ops/blob/1140c826241ed2fd04a1029f8824a144709699c6/plan/tasks.d/W1-T9407-check-ci-log-coverage-shard.yaml#L19) contains `# refusal-amendment (W1-T9407, run W1-T9407-1795572519079, 2026-11-25T02:54:32.998Z): the worker refused criterion 1 [outside-declared-files]`.

The catalog reads wrote nothing to `craigoley/remudero-ops`. Recon attempted
`gh api repos/craigoley/remudero-ops/commits/HEAD --method GET --jq '.sha'` and the CLI exited
without authentication. An unauthenticated REST GET of the same endpoint returned HTTP 404.
The successful reads used the authenticated GitHub connector. The equivalent CLI requests for
the reads that establish this receipt are shown below.

```sh
gh api repos/craigoley/remudero-ops/commits/HEAD --method GET
gh api 'repos/craigoley/remudero-ops/contents/plan/tasks.d/W1-T9407-check-ci-log-coverage-shard.yaml?ref=1140c826241ed2fd04a1029f8824a144709699c6' --method GET
```
