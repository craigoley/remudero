# fix-lane.gardener_failed rows after 2026-11-10T17:38Z

All 21 matching rows in the supplied ledger extract have a complete, non-empty
`error` field. The table identifies each row by UTC timestamp and `run_id`
and points to the full decoded value. The byte count is for the UTF-8 field,
including any final newline.

## Source and coverage

The daemon supplied `.rmd-evidence/W1-T16189.ledger.ndjson` and its coverage
summary, `.rmd-evidence/W1-T16189.summary.json`. The extract contains 46
`fix-lane.gardener_failed` rows from `2026-10-22T00:58:13.872Z` inclusive to
`2026-12-21T00:58:13.872Z` exclusive. Twenty-five rows are at or before the
strict cutoff of `2026-11-10T17:38:00Z`. The newest matching row is
`2026-12-18T19:05:06.157Z`.

The summary records one live ledger, 428 gzip archives, zero plain archives,
and zero unread archives. The extract and summary give no row-to-file mapping,
and the original host ledger was outside this checkout's read access. Coverage
ends at the extract's exclusive upper bound.

Twelve values match the [earlier recovery report] byte for byte. Its pinned
line links include the full 86,162-byte GraphQL failure. The other nine values
are reproduced below. Extract line numbers refer to the daemon-supplied file.

[earlier recovery report]: ../../docs/fix-lane-gardener-failed-error-fields.md

## Recovered rows

| UTC timestamp | `run_id` | Extract line | Recorded error | Full `error` (UTF-8 bytes) |
| --- | --- | ---: | --- | --- |
| 2026-11-12T01:50:50.984Z | `GARDEN-fix-lane-1794448153401` | 26 | HTTP 403 rate limit reading check runs | [536](#extract-line-26) |
| 2026-11-12T08:58:14.411Z | `GARDEN-fix-lane-1794473229290` | 27 | HTTP 403 rate limit reading `src/run-task.ts` | [514](#extract-line-27) |
| 2026-11-12T11:54:47.030Z | `GARDEN-fix-lane-1794483423108` | 28 | HTTP 403 rate limit reading check runs | [535](#extract-line-28) |
| 2026-11-13T18:55:59.115Z | `GARDEN-fix-lane-1794596062335` | 29 | HTTP 403 rate limit reading check runs | [536](#extract-line-29) |
| 2026-11-13T19:39:25.043Z | `GARDEN-fix-lane-1794598696560` | 30 | HTTP 403 rate limit reading check runs | [537](#extract-line-30) |
| 2026-11-13T23:41:30.663Z | `GARDEN-fix-lane-1794613243570` | 31 | HTTP 403 rate limit reading check runs | [535](#extract-line-31) |
| 2026-11-14T01:02:28.044Z | `GARDEN-fix-lane-1794618084733` | 32 | HTTP 403 rate limit reading check runs | [536](#extract-line-32) |
| 2026-11-14T01:58:19.563Z | `GARDEN-fix-lane-1794621447281` | 33 | HTTP 403 rate limit reading check runs | [537](#extract-line-33) |
| 2026-11-17T21:43:49.136Z | `GARDEN-fix-lane-1794951661931` | 34 | Ledger union unreadable, four gzip paths | [308][error-34] |
| 2026-11-18T01:00:49.867Z | `GARDEN-fix-lane-1794963182435` | 35 | HTTP 403 rate limit reading `worker-provider.ts` | [521][error-35] |
| 2026-11-18T03:58:14.459Z | `GARDEN-fix-lane-1794973674550` | 36 | HTTP 403 rate limit reading check runs | [537][error-36] |
| 2026-11-21T16:07:20.920Z | `GARDEN-fix-lane-1795275482145` | 37 | Check-runs read stopped by SIGTERM at 60,000 ms | [195][error-37] |
| 2026-11-23T09:23:55.068Z | `GARDEN-fix-lane-1795425065525` | 38 | HTTP 504 reading `feedback-landing.ts` | [143][error-38] |
| 2026-11-27T12:17:56.876Z | `GARDEN-fix-lane-1795780377019` | 39 | Check-runs read stopped by SIGTERM at 60,000 ms | [195][error-39] |
| 2026-11-29T10:08:43.453Z | `GARDEN-fix-lane-1795946664706` | 40 | Ledger union unreadable, two gzip paths | [170][error-40] |
| 2026-12-06T19:53:23.653Z | `GARDEN-fix-lane-1796585093271` | 41 | TLS handshake timeout reading check runs | [300][error-41] |
| 2026-12-06T20:57:14.800Z | `GARDEN-fix-lane-1796589848969` | 42 | HTTP 502 reading a Git blob | [127][error-42] |
| 2026-12-07T03:27:55.062Z | `GARDEN-fix-lane-1796613871430` | 43 | HTTP 502 reading check runs | [168][error-43] |
| 2026-12-12T10:52:26.632Z | `GARDEN-fix-lane-1797069184278` | 44 | GraphQL `createIssue` rejected a body over 65,536 characters | [86,162][error-44] |
| 2026-12-13T03:43:22.285Z | `GARDEN-fix-lane-1797132739668` | 45 | `UND_ERR_SOCKET other side closed` reading `worker.ts` | [197][error-45] |
| 2026-12-18T19:05:06.157Z | `GARDEN-fix-lane-1797620560119` | 46 | HTTP 503 reading check runs | [308](#extract-line-46) |

[error-34]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L31
[error-35]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L39-L40
[error-36]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L48-L49
[error-37]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L57-L58
[error-38]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L66-L67
[error-39]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L75-L76
[error-40]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L84
[error-41]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L92-L93
[error-42]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L101-L102
[error-43]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L110-L111
[error-44]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L119-L145
[error-45]: https://github.com/craigoley/remudero/blob/d9d5384e5c584431f61389923e56ab922c35593a/docs/fix-lane-gardener-failed-error-fields.md#L153-L154

## Error values from the extract

### Extract line 26

~~~text
Command failed: gh api repos/craigoley/remudero/commits/38706897441cbb0923d9acfd71014faec435d395/check-runs?per_page=100 --paginate --slurp
gh: API rate limit exceeded for installation ID 155256285. If you reach out to GitHub Support for help, please include the request ID 9DAC:3DBDBF:A8E757:213AFDF:6AF51B7A and timestamp 2026-11-12 01:50:50 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (HTTP 403)
~~~

### Extract line 27

~~~text
Command failed: gh api repos/craigoley/remudero/contents/src/run-task.ts?ref=eb4f0a7c9942a875ec10caf472d9146a0c61df96
gh: API rate limit exceeded for installation ID 155256285. If you reach out to GitHub Support for help, please include the request ID B3C4:1E7FA4:A01CE8:2002B1F:6AF57FA6 and timestamp 2026-11-12 08:58:14 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (HTTP 403)
~~~

### Extract line 28

~~~text
Command failed: gh api repos/craigoley/remudero/commits/a718e54209c62f2c2b113972eb1930cadde6e48f/check-runs?per_page=100 --paginate --slurp
gh: API rate limit exceeded for installation ID 155256285. If you reach out to GitHub Support for help, please include the request ID EC08:4D8CB:6CDBD9:15CC57B:6AF5A906 and timestamp 2026-11-12 11:54:46 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (HTTP 403)
~~~

### Extract line 29

~~~text
Command failed: gh api repos/craigoley/remudero/commits/38706897441cbb0923d9acfd71014faec435d395/check-runs?per_page=100 --paginate --slurp
gh: API rate limit exceeded for installation ID 155256285. If you reach out to GitHub Support for help, please include the request ID 832E:2F5CD2:A7862C:2158A88:6AF75D3E and timestamp 2026-11-13 18:55:59 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (HTTP 403)
~~~

### Extract line 30

~~~text
Command failed: gh api repos/craigoley/remudero/commits/38706897441cbb0923d9acfd71014faec435d395/check-runs?per_page=100 --paginate --slurp
gh: API rate limit exceeded for installation ID 155256285. If you reach out to GitHub Support for help, please include the request ID C6E8:2E4CA2:1301A1A:3CA631B:6AF7676C and timestamp 2026-11-13 19:39:24 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (HTTP 403)
~~~

### Extract line 31

~~~text
Command failed: gh api repos/craigoley/remudero/commits/38706897441cbb0923d9acfd71014faec435d395/check-runs?per_page=100 --paginate --slurp
gh: API rate limit exceeded for installation ID 155256285. If you reach out to GitHub Support for help, please include the request ID B9E6:3010D:EB35DF:2EB1AF6:6AF7A02A and timestamp 2026-11-13 23:41:30 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (HTTP 403)
~~~

### Extract line 32

~~~text
Command failed: gh api repos/craigoley/remudero/commits/38706897441cbb0923d9acfd71014faec435d395/check-runs?per_page=100 --paginate --slurp
gh: API rate limit exceeded for installation ID 155256285. If you reach out to GitHub Support for help, please include the request ID BE8E:13D41:255174B:771A5BD:6AF7B323 and timestamp 2026-11-14 01:02:27 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (HTTP 403)
~~~

### Extract line 33

~~~text
Command failed: gh api repos/craigoley/remudero/commits/38706897441cbb0923d9acfd71014faec435d395/check-runs?per_page=100 --paginate --slurp
gh: API rate limit exceeded for installation ID 155256285. If you reach out to GitHub Support for help, please include the request ID 9E7E:186A36:2B47246:8A2F017:6AF7C03B and timestamp 2026-11-14 01:58:19 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (HTTP 403)
~~~

### Extract line 46

~~~text
Command failed: gh api repos/craigoley/remudero/commits/38abb322e5d7f8f85e90421334099a083414d469/check-runs?per_page=100 --paginate --slurp
gh: No server is currently available to service your request. Sorry about that. Please try resubmitting your request and contact us if the problem persists. (HTTP 503)
~~~
