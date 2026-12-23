# Live GitHub merge-queue ruleset state

Rulesets API observation for `craigoley/remudero` on 2026-12-22 UTC.

merge queue verdict: present-disabled

## API reads

GET only. A refused or rate-blocked read is recorded verbatim and gives a verdict of `unknown`.
The task names `gh api repos/craigoley/remudero/rulesets` and
`gh api repos/craigoley/remudero/rulesets/24525891`. This run used `curl` for the
same REST endpoints to capture the HTTP status directly. The two requests were
196 seconds apart.

### Repository ruleset list

```sh
curl --disable --silent --show-error --max-time 25 --request GET --include --header 'Accept: application/vnd.github+json' 'https://api.github.com/repos/craigoley/remudero/rulesets?includes_parents=true&per_page=100'
```

GitHub returned HTTP 200 at 22:38:07 UTC. The response contained one repository
ruleset and no pagination link. The list response reports enforcement and omits
the rule bodies. The detail response supplies the `merge_queue` presence below.

| ID | Name | Target | Enforcement | `merge_queue` present |
| --- | --- | --- | --- | --- |
| 24525891 | `main merge queue (W1-T5515/W1-T5522)` | `branch` | `disabled` | Yes |

### Ruleset detail by ID

```sh
curl --disable --silent --show-error --max-time 25 --request GET --include --header 'Accept: application/vnd.github+json' 'https://api.github.com/repos/craigoley/remudero/rulesets/24525891'
```

GitHub returned HTTP 200 at 22:41:23 UTC. The detail for ruleset 24525891 confirmed
`enforcement: disabled`, an include condition of `~DEFAULT_BRANCH` (`main`), no
exclusions and a `merge_queue` rule. Its `updated_at` was
`2026-10-05T21:35:05.464Z`.

The queue is configured for `SQUASH` merges and `ALLGREEN` grouping, with up to
four builds at once, one to four entries per merge, a one-minute minimum-entry
wait and a 60-minute check timeout. The same disabled ruleset lists `ci`,
`coverage-ratchet` and `test-slow` as required status checks, with its strict
status-check policy set to `false`.

## Reconciliation

The [canary rehearsal](merge-queue-canary-rehearsal.md) records that ruleset 24525891
was enabled on 2026-10-05 and disabled the same day. On 2026-10-28 the operator
parked the rehearsal, with the ruleset to stay disabled and no token to gain
`Administration: write`. The live enforcement state matches that decision.

The [merged-PR wait attribution](merged-pr-wait-attribution.md) recorded queue state
as unestablished for its 2026-12-18 to 2026-12-19 cohort. The 2026-12-22 snapshot
establishes the ruleset state at capture time. The cohort's merge-queue wait
durations remain unknown.

## Task decisions

- **W1-T4784** covers re-entry after queue ejection. The plan marks it retired
  and names W1-T5909 and W1-T5956 as its replacements. Live ejection observations
  on `main` require an enabled queue.
- **W1-T6088** covers running the `merge_group` fast tier once. The plan marks
  it retired while the queue is off. An enabled queue would restore the
  workload this task was meant to optimize.
- **W1-T526** covers strict queue throughput. The plan marks it closed. The
  rulesets read can establish whether GitHub's merge queue is active on `main`.
  Legacy branch protection and its strictness are outside this read's scope.
