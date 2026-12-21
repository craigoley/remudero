# W1-T15999: original scout window and terminal causes

Initial evidence snapshot on 2026-12-21: checkout and local `origin/main`
`1a989ba32ef5c793c874b4e2ad38685550bbbeb3` (behind-count: 0).
During validation, local `origin/main` advanced to
`5c58c79a07657f7de2f282d1fab9965b147e341a` (behind-count: 1);
the two cited forensic documents and the output path have no changes between
those commits. The evidence statements below use the initial snapshot.
Revalidation on 2026-12-21 checked local `origin/main` at
`3eec8729c8d790cd750f9e217e7308a8b744a723` (four commits beyond the initial
snapshot). E2 and E3 remain unchanged from that snapshot, and this report's path
is still absent from that main tree. The original filing was re-read from E1's
historical commit; its counts still provide no individual row identities.
This report retains only the permitted filing counts, published census summary,
source pointers and unresolved dispositions. No raw host ledger was accessed.

## Permitted evidence checked

- **E1 — original filing:**
  [`9ca98e4f5a92fb212497e7b982fa4cba4a2fbdc2:plan/tasks.d/W1-T10232-scout-feedback-landing-review-failed.yaml`](https://github.com/craigoley/remudero/blob/9ca98e4f5a92fb212497e7b982fa4cba4a2fbdc2/plan/tasks.d/W1-T10232-scout-feedback-landing-review-failed.yaml),
  read with `git show`. It records `feedback.landing_review.failed`: six rows,
  three in the older half and three in the newer half of the trailing seven days.
  It supplies no event timestamps, PR URLs, run IDs, head SHAs or raw row offsets.
  The [filing PR #13029](https://github.com/craigoley/remudero/pull/13029)
  opened at `2026-10-20T03:06:06Z`, per the GitHub PR API. That opening time
  does not establish the scout's exact measurement cutoff.
- **E2 — W1-T15999 diagnosis:**
  [Evidence window](../../docs/forensics/landing-review-failures.md#evidence-window)
  explicitly says the original six identifiers and values were unavailable.
  Its [fix task decision](../../docs/forensics/landing-review-failures.md#fix-task-decision)
  describes the missing extract and companion review events needed for attribution.
  Read at the checkout SHA above and at its introducing commit `cc850aad31`.
- **E3 — retained host census summary:**
  [Landing review failures: ledger census](../../docs/forensics/feedback-landing.md#landing-review-failures-ledger-census),
  read at the checkout SHA above. It reports 163 matching attempts in
  `[2026-10-02T00:38:41.574Z, 2026-12-16T00:38:41.574Z)`, with newest match
  `2026-12-15T15:16:59.397Z`. Reported source coverage is one live ledger,
  zero plain rotations, 519 gzip rotations and zero unread archives.
  These are the published census's measurements, not a fresh host scan.
  The summary explicitly does not identify the six-row subset.
- **E4 — permitted GitHub discussions:** PR API bodies and combined discussion
  timelines for [#13029](https://github.com/craigoley/remudero/pull/13029) and
  [#22490](https://github.com/craigoley/remudero/pull/22490) were read on
  2026-12-21. The former names the original filing; the latter names W1-T15999.
  Their returned discussions contain filing/diagnosis review results, not an
  extract of the six landing failures or their companion ledger events.
  A passing review of the diagnosis does not identify those events.

The task contract supplied to this worker has no file:line citations to revalidate.
Before editing, the output path was absent from local `origin/main`, so none of
the eight acceptance markers existed there. E1's filing and E2/E3's evidence
statements were re-read rather than relying on the reconnaissance summary.

## Availability and access limits

**scout_window_extract: unavailable.** The permitted sources E1–E4 yield the
count-only extract above, not the original six event records or an exact cutoff.
The worker's permission profile denies host state and configuration reads;
no private host ledger, rotation, ops catalog or retained review-evidence store
was opened, and no attempt was made to bypass that limit. No separately supplied
six-row export is present among the checked checkout evidence. This establishes
unavailability to this worker, not deletion or absence from the host's history.

**companion_review_events: unavailable.** E2 requests companion ledger events;
E3 contains only landing-failure aggregates, and E4 supplies PR review discussions
instead of the runtime review ledger. The same host-state access limit applies.
No landing PR URL/timestamp or review run/head identity is available for any of
the six rows, so no one-to-one review correlation can be made.

## Six individual dispositions

The numbers below are six accounting slots for the reported cohort, not recovered
ledger order or invented source identifiers. The only established source identity
is cohort membership: E1's `feedback.landing_review.failed` measurement. Individual
identity is unavailable for every slot, including which three belong to each half.

| Scout row | Source identity | Terminal cause or unresolved reason | Evidence pointer |
| --- | --- | --- | --- |
| row_1: | E1 cohort; individual timestamp, PR URL, run ID and source offset unavailable. | Unresolved: original event and matching companion review event unavailable; no terminal cause established. | E1 count; E2 missing identifiers; E3 unmarked subset; E4 discussions; access limits above. |
| row_2: | E1 cohort; individual timestamp, PR URL, run ID and source offset unavailable. | Unresolved: original event and matching companion review event unavailable; no terminal cause established. | E1 count; E2 missing identifiers; E3 unmarked subset; E4 discussions; access limits above. |
| row_3: | E1 cohort; individual timestamp, PR URL, run ID and source offset unavailable. | Unresolved: original event and matching companion review event unavailable; no terminal cause established. | E1 count; E2 missing identifiers; E3 unmarked subset; E4 discussions; access limits above. |
| row_4: | E1 cohort; individual timestamp, PR URL, run ID and source offset unavailable. | Unresolved: original event and matching companion review event unavailable; no terminal cause established. | E1 count; E2 missing identifiers; E3 unmarked subset; E4 discussions; access limits above. |
| row_5: | E1 cohort; individual timestamp, PR URL, run ID and source offset unavailable. | Unresolved: original event and matching companion review event unavailable; no terminal cause established. | E1 count; E2 missing identifiers; E3 unmarked subset; E4 discussions; access limits above. |
| row_6: | E1 cohort; individual timestamp, PR URL, run ID and source offset unavailable. | Unresolved: original event and matching companion review event unavailable; no terminal cause established. | E1 count; E2 missing identifiers; E3 unmarked subset; E4 discussions; access limits above. |

No exit code, cancellation, quota refusal or other cause from the wider census is
assigned to these slots. Missing evidence establishes neither recovery nor a
particular failure cause. Row-level attribution remains unresolved for all six.
