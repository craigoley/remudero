# Retrieve the CI logs the committed forensic account cites and record the outcome of each run

GitHub records both cited Actions runs for PR #21229 as failures.
[Pinned forensic account](https://github.com/craigoley/remudero/blob/910207e3d23c882c3a55fc2209941d17c1c947ed/docs/forensics/fix-lane-abandoned-14d.md)

## Runs retrieved

GitHub's Actions REST API supplied the head SHA and conclusion for each run.
The job endpoint with `per_page=100` returned all 56 jobs for each listed attempt.
The GitHub connector fetched the corresponding job logs by ID.

| Run ID | Attempt | Head SHA | Conclusion | Logs retrieved |
| --- | --- | --- | --- | --- |
| [46168665551](https://github.com/craigoley/remudero/actions/runs/46168665551) | 1 | `cd81b3e486c7d265670d56e4c281030ad9d18f25` | `failure` | All six failed jobs |
| [46173768848](https://github.com/craigoley/remudero/actions/runs/46173768848) | 3 | `6136d19bf1f13a8c98a7bd6bdafb1a6e7cc4fe97` | `failure` | All four failed jobs and the cited successful [light-gates job 141098330368](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098330368), whose log records a clear fixture-census verdict |

## Failing jobs

Job names and failing step names come from the Actions job metadata.

| Run ID | Failing job | Job ID | Failing step |
| --- | --- | --- | --- |
| 46168665551 | `coverage-shard (15/16)` | [141051914738](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914738) | Test with coverage (spec output to the CI log, lcov to a file — `src/**` only, `test/**` excluded from the ratio) |
| 46168665551 | `coverage-shard (13/16)` | [141051914771](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914771) | Test with coverage (spec output to the CI log, lcov to a file — `src/**` only, `test/**` excluded from the ratio) |
| 46168665551 | `coverage-shard (6/16)` | [141051914774](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914774) | Test with coverage (spec output to the CI log, lcov to a file — `src/**` only, `test/**` excluded from the ratio) |
| 46168665551 | `coverage-shard (11/16)` | [141051914781](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914781) | Test with coverage (spec output to the CI log, lcov to a file — `src/**` only, `test/**` excluded from the ratio) |
| 46168665551 | `coverage-ratchet` | [141060684476](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141060684476) | Require every coverage shard to produce an artifact |
| 46168665551 | `ci-gate` | [141060779691](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141060779691) | Aggregate sibling check results (ci-gate.yml's own step — fail only on a REAL failure) |
| 46173768848 | `coverage-shard (4/16)` | [141098330694](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098330694) | Test with coverage (spec output to the CI log, lcov to a file — `src/**` only, `test/**` excluded from the ratio) |
| 46173768848 | `coverage-shard (14/16)` | [141098331666](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098331666) | Test with coverage (spec output to the CI log, lcov to a file — `src/**` only, `test/**` excluded from the ratio) |
| 46173768848 | `coverage-ratchet` | [141102627831](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141102627831) | Require every coverage shard to produce an artifact |
| 46173768848 | `ci-gate` | [141102723930](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141102723930) | Aggregate sibling check results (ci-gate.yml's own step — fail only on a REAL failure) |

One failing test title from each run:

- Run 46168665551, job 141051914771 — `W1-T12701 criterion 2: the verb refuses, never fixed, when the judge throws [REDACTED]`
- Run 46173768848, job 141098331666 — `W1-T12702 criterion 1: a trailerless PR on run-W1-T<n>-<ms> resolves W1-T<n> with its unmet criteria`

## Untrusted input

The retrieval tool treated log bodies as untrusted data and checked for expected
test titles on failure lines before returning match results. Raw log bodies stayed
out of agent prompts. The report quotes one test title per run and replaces the
token-shaped string at the end of the first title with `[REDACTED]`. The evidence
comes from GitHub Actions responses.
