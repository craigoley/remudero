# Open PRs one SLO past their current head (W1-T18609)

Capture time: 2026-12-24T20:29:34Z. `origin/main` at capture: `9b916f5649cc9572f8f6e6883f23bc57967ae225`.

**This is not a `gh pr list` snapshot.** The open set below is reconstructed from the sweep ledger and
`git ls-remote`. Treat it as a best available reading, not as GitHub's list of open PRs.

## Snapshot command

Requested, and refused twice by the host's deny-floor hook (180 s floor between `gh` reads, W1-T3275), so it
returned nothing:

    rmd gh -- pr list --state open --limit 200 --json number,title,headRefName,headRefOid,...

No override was used. What was read instead:

    git ls-remote origin 'refs/heads/*' 'refs/pull/*'
    git log -1 --format=%cI <head>
    # plus, from the daemon host's state/ledger.ndjson and the 2026-12-23 and 2026-12-24 rotated archives:
    #   each PR's newest `sweep.disposed` row, its `pr.terminal` rows, and the first row naming its current head

A PR is in the set when its `refs/pull/<n>/head` equals a live non-main branch head, or its newest
`sweep.disposed` row (after 19:00Z) is not superseded by a terminal row, and in both cases it has no
`pr.terminal` row and a branch still at its head.

Census completeness: unresolved against GitHub (no `gh` list exists); all 16 PRs in the reconstructed set appear exactly once below.

Known limits:

- A PR whose head branch is in a fork, or was deleted while the PR stayed open, would be missed.
- A PR closed without a `pr.terminal` row, whose branch survives, would be wrongly included.
- #23800 is left out: its branch is gone and its 20:25:27Z row says "the re-read found the PR no longer open".
  It has no `pr.terminal` row.
- #23814, #23816, #23817 and #23818 have no `sweep.disposed` row by the capture time. Their open state rests on
  the branch match alone.
- CI, review and merge state were not read from GitHub.

## SLO source

`src/lib/pr-blocker.ts`: `blockerDeadlineMs` gives each blocker class the p95 of its cleared dwell times
(`BLOCKER_DEADLINE_QUANTILE`), pooled across classes below 20 episodes. The sweep records the result as
`slo_deadline_ms` on each `sweep.disposed` row. The deadline used here is the newest value recorded for the
PR's current class at capture: `awaiting-arm` 26.4 min, `awaiting-ci` 58.2 min, `awaiting-review` 63.0 min,
`own-red` 101.8 min. A PR with no row has no class, so it has no applicable SLO.

That SLO times a blocker, not a head. No source read here defines "one SLO past the current head". This report
reads it as: the age of the current head exceeds the deadline of the PR's current blocker class.

Head age is bounded, because push time was not read. The upper bound runs from the head's commit time. The
lower bound runs from the first ledger row naming that head.

## Classification key

No source read here defines `refused-escalate`, so these are this report's definitions.

Classification key: refused-escalate means the record shows an automated repair was refused at the current head and a person is asked to act.

- `blocked-fixable`: the record names a concrete blocker at the current head that an existing lane can clear.
- `unresolved`: the evidence shows neither, for example a check or review still in flight, or no disposition.

Counts: 1 `refused-escalate`, 1 `blocked-fixable`, 14 `unresolved`. Only #23775 is shown to be past one SLO.

## Census

Ages are in minutes at capture, as lower to upper bound.

| PR | Task | Current head SHA | Blocker (SLO min) | Head age | Past SLO | Classification |
|---|---|---|---|---|---|---|
| #23775 | W1-T17902 | `a19c53a48673a62b8c3e049b1d10a8c6c27bf3bf` | awaiting-arm (26.4) | 41.6–66.1 | yes | blocked-fixable |
| #23798 | W1-T18372 | `d54efd4bfe3921fc31abe54bf5672d09acd25117` | awaiting-ci (58.2) | 4.7–20.4 | no | unresolved |
| #23802 | W1-T9375 | `b0f02c6eac59b2f74859d94c3fb5d5ba924adb82` | awaiting-ci (58.2) | 4.7–12.0 | no | unresolved |
| #23803 | W1-T14012 | `cdaaa317bc67e3a8cce5785494c8c37326ce2143` | awaiting-review (63.0) | 38.8–44.0 | no | unresolved |
| #23805 | W1-T18742 | `ffadcadd65caf13def4e302d55084d49569ad80a` | awaiting-review (63.0) | 45.5–50.9 | no | unresolved |
| #23806 | W1-T18722 | `1ee949c85e19ae19ba22a9431cd2e143b607cc19` | own-red (101.8) | 36.1–55.6 | no | refused-escalate |
| #23809 | W1-T18741 | `d0151a3d29c9a87fb51544516d3047a556f08885` | awaiting-review (63.0) | 28.4–43.7 | no | unresolved |
| #23810 | W1-T18755 | `2d7143fa83c2eadeaa77d78253e8ddbbee444745` | awaiting-review (63.0) | 22.5–52.3 | no | unresolved |
| #23811 | W1-T18697 | `dd4d6a34f36032173cb161544de33179054ca992` | awaiting-review (63.0) | 18.4–22.5 | no | unresolved |
| #23812 | W1-T18743 | `1ae1eb7659ccefa7ca9ae77b848e7671b70eb22d` | awaiting-review (63.0) | 18.4–28.8 | no | unresolved |
| #23813 | W1-T18718 | `352467cc50d7ab09a748b71e53a9aab2373de9a2` | awaiting-ci (58.2) | 4.7–19.3 | no | unresolved |
| #23814 | unfiled | `7cda7babc88e713ac67db1eb85bd144a8f811825` | none recorded | 4.7–62.0 | unresolved | unresolved |
| #23815 | W1-T18744 | `dbe9fcf97f7511a07be25f46fa70fa2e8a528245` | awaiting-ci (58.2) | 4.7–8.5 | no | unresolved |
| #23816 | W1-T18318 | `feb7d4064a0c62ec8ef583b76a18682170bbf049` | none recorded | 4.7–30.9 | unresolved | unresolved |
| #23817 | W1-T18698 | `1dc442250f38b7928d063b1a5b99a48187ad1f5e` | none recorded | 0–3.2 | no | unresolved |
| #23818 | W1-T18745 | `6893aada3f35d874415738a390cd86e848d4db81` | none recorded | 0–4.9 | no | unresolved |

#23817 and #23818 are younger than the shortest deadline above, so no class would put them past it.

## Per-PR reason and source

Task ids for rows without a `sweep.disposed` row come from the branch name. "Row" means the PR's newest
`sweep.disposed` ledger row at capture, cited by its UTC time on 2026-12-24.

- **#23775**: `automerge.direct_merge_preflight_refused` at 20:29:22 on this head: reason
  `merged_head_check_running`, cause `overlap`. Review succeeded and required checks were green (row
  20:29:22). The arm lane can retry once that check finishes. The `awaiting-arm` clock itself started at
  20:16:48, 12.8 min before capture, so the blocker alone was inside its SLO.
- **#23798**: row 20:28:03: checks pending, review held for memory headroom. An unmet criterion recorded at
  20:25:31 belongs to the earlier head `ce78eb05`, not this one.
- **#23802**: row 20:28:03: checks pending, review held for memory headroom.
- **#23803**: row 20:25:11: a review is in flight with a fresh heartbeat.
- **#23805**: row 20:27:26: a review is in flight.
- **#23806**: row 20:27:31: "fix needs design at this exact head". The only fix found was refused by
  `fix-round-expectation-rewrite`, and the row says to apply the import edit by hand. The same row says one
  main adoption is still unspent and the sweep is waiting for a pass that can take it before a close and
  rebuild, so an automated path may yet move it.
- **#23809**: row 20:26:42: review not admitted this pass (admission bound 0, 2 in flight).
- **#23810**: row 20:26:42: a review is already in flight for this head.
- **#23811**: row 20:28:03: review held for memory headroom.
- **#23812**: row 20:28:03: review held for memory headroom.
- **#23813**: row 20:28:03: checks pending, review held for memory headroom.
- **#23814**: no `sweep.disposed` row. `sweep.review_started` at 20:28:03.
- **#23815**: row 20:28:03: the task is on `dispatch_hold`, so no review starts until it is lifted. The row
  records neither a refused repair nor a fix a lane can make, and it does not say who lifts the hold.
- **#23816**: no `sweep.disposed` row. `sweep.review_started` at 20:28:03.
- **#23817**: no ledger row names this head.
- **#23818**: no ledger row names this head.

## Gaps left open

- Rerun with a real `gh pr list` when the read floor allows, to confirm the open set and read checks and reviews.
- Define which clock "one SLO past the current head" means. Only `awaiting-review` and `awaiting-arm` restart
  on a new head (`HEAD_SCOPED_BLOCKERS`).
- Define `refused-escalate` and `blocked-fixable` for this census if the readings above are not the intended ones.
