# PR #20348 retry classification: evidence unavailable

Retry run: `work-fix-dispatch-PR-20348-1795393422901-b5e4` (follow-up of PR 20348 at
head `0a55a8bd7e9a3a226de8d3ed94b5dfe7cd4a3f24`).

The supplied review comment names `state/ledger.2026-11-23T11-46-30-458Z.ndjson.gz` but
contains no ledger row payload. That file is absent from this checkout's `state/` directory;
the active permission profile denies `/home/node/Remudero/state`. The archive name is not
authorization to read the protected host path. No timestamp, result, terminal row, or step
name can be established from the available evidence.

PLANNER EXIT: unavailable — no retry ledger rows are accessible; timestamp and exit code are unknown.

FIRST READ: unavailable — no retry ledger rows are accessible; timestamp and read result are unknown.

OUTCOME: cannot classify from available evidence.

LEDGER ROW: none — no row or step name is available to cite.

## Review findings and coverage

- Planner-exit timestamp class: missing or placeholder timestamp. No test covers this one-shot
  report fact; the required source is the retry's ledger row, which is unavailable here.
- First-read timestamp/result class: missing timestamp or read result. No test covers this
  one-shot report fact; the required source is the retry's ledger rows, which are unavailable.
- Outcome-label class: a value outside the three permitted labels. No test can select a
  truthful label without the retry's own rows; selecting one would guess whether the retry
  reported unknown and violate the task invariant.
- Ledger-citation class: absent or fabricated row citation. No test covers this report fact;
  a real step-name citation requires the inaccessible row payload.

These facts cannot be filled with `not applicable`: the task permits that only when the retry
did not report unknown, and the available evidence does not establish that. Nor does lack of
access establish that no terminal row exists. The requested evidence must be supplied before
the timing-race versus handoff-failure classification can be made.

REFUSED:
2. [needs-operator-input] The protected retry rows are unavailable, so the planner exit timestamp and code cannot be established.
3. [needs-operator-input] The protected retry rows are unavailable, so the first post-exit read timestamp and result cannot be established.
4. [needs-operator-input] The retry's own rows are required to determine whether it reported unknown and which permitted label applies.
5. [needs-operator-input] The protected retry rows are unavailable, so no real row and step name can be cited.

## Follow-ups

action: Provide an authorized export of this run's ordered planner, terminal and handoff-read
rows so the required fields can be recorded without inference.

FIX_OUTCOME: NEEDS_DESIGN The protected ledger rows needed to satisfy the criteria are not present in this checkout and are inaccessible to this worker; no classification can be made without guessing.

COMMIT_MESSAGE: docs(forensics): record pr-20348 retry evidence blocker

PR_URL: <url>
