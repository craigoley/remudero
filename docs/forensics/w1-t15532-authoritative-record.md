# W1-T15532 authoritative record

Canonical record: not present in the public plan. The task contract lives in the private ops task catalog, which this checkout does not carry; its locator and revision are not disclosed here. The best recoverable copy of the contract is the prompt text embedded in the host ledger rows of run `W1-T15532-1797501369479` (`run.start` 2026-12-17T09:56:55Z; task class docs, type recon, 4 acceptance criteria). The run's deliverable is commit `f3cf9c3823ba2923d16ea052cc6123dce9bc6b0e` (PR #22833, trailer `Remudero-Task: W1-T15532`), which added `docs/recon/merged-pr-wait-attribution.md`.

## Search performed

- `plan/tasks.yaml`, `plan/tasks.d/` (by filename and by the goal text "Attribute the recent merge slowdown"), `MASTER-PLAN.md` and `DECISIONS.md` hold no `W1-T15532` record. This is a missing public record, not a missing task contract: the ledger copy below shows the contract existed.
- The only public mentions are `docs/docs-index.json` and `docs/recon/merged-pr-wait-attribution.md`.

## Goal (as embedded in the run prompt)

Attribute the recent merge slowdown to CI, review, or merge-queue waits

Measurement window: trailing 24-hour window, with no fixed calendar range recorded in the contract. The task contract does not itself state a boundary. The merged report fixed the UTC capture boundary at 2026-12-19T06:30:00Z (window start 2026-12-18T06:30:00Z); that boundary is the report's capture choice, not a contract value.

Acceptance criteria: preserved verbatim from the ledger-embedded prompt (a derived copy, not the catalog record itself):

```
- claim: The report states the trailing-24-hour cohort and UTC capture boundary, and lists included merged PRs with merge timestamps.
  proof: grep: Cohort: trailing 24-hour window; UTC capture boundary: in docs/recon/merged-pr-wait-attribution.md
- claim: Each listed PR has per-stage wait attribution for CI, review, and merge queue, with evidence sources and unknowns stated where timestamps are unavailable.
  proof: grep: merge queue wait: in docs/recon/merged-pr-wait-attribution.md
- claim: The report states whether the slowdown is concentrated.
  proof: grep: Slowdown concentration: in docs/recon/merged-pr-wait-attribution.md
- claim: The report gives a bounded recommendation or records that none is supported.
  proof: grep: Recommendation: in docs/recon/merged-pr-wait-attribution.md
```

## Not recovered

- The catalog record's own revision, `files:` and `dependsOn` fields were not recovered and are not inferred.
- The run's verdict was `failed` (worker stdout exceeded its retention budget); the merged report is from a later attempt.
