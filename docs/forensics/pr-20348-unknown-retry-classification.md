# PR #20348 retry classification: unavailable ledger evidence

Retry run: `work-fix-dispatch-PR-20348-1795393422901-b5e4` (follow-up of PR 20348 at
head `0a55a8bd7e9a3a226de8d3ed94b5dfe7cd4a3f24`).

PLANNER EXIT: not applicable — the retry-specific ledger rows are unavailable, so no exit
timestamp or code can be established.

FIRST READ: not applicable — without the retry's rows, its first post-exit read timestamp and
result cannot be established.

OUTCOME: unresolved — accessible evidence cannot establish whether this retry reported unknown,
so none of the three classifications is supported.

LEDGER ROW: none — no ledger row or step name was accessible to cite.

The checkout contains no retry ledger archive: `state/` contains only the census snapshot and
the predecessor transcript. The archive path named in supplied review text is
`state/ledger.2026-11-23T11-46-30-458Z.ndjson.gz`, but the text contains no row data. The
active permission profile denies access to `/home/node/Remudero/state`; that path and the
archive name are not authorization to read it. Missing evidence cannot be classified as NOT
REPRODUCED, TIMING RACE or HANDOFF FAILURE.

## Review findings and coverage

- Planner-exit timestamp class: reports that substitute a placeholder for an observed
  timestamp. The required `PLANNER EXIT:` field is present, but no automated report-content
  test exists in the declared scope.
- First-read timestamp/result class: reports missing either the time or result. The required
  `FIRST READ:` field is present, but no automated report-content test exists in the declared
  scope.
- Outcome-label class: values outside the three allowed labels. No permitted label can be
  selected without ledger evidence; no automated report-content test exists in the declared
  scope.
- Ledger-citation class: citations without a real row and step name. No row is accessible to
  cite; no automated report-content test exists in the declared scope.

The four findings require ledger-backed facts. These fields record the evidence limitation;
they cannot satisfy the factual criteria without this retry's own rows. Related contracts
W1-T6529 and W1-T11742 do not supply those rows.

REFUSED:
2. [needs-operator-input] The protected retry ledger is unavailable, so its planner exit timestamp cannot be established.
3. [needs-operator-input] The protected retry ledger is unavailable, so the first read timestamp and result cannot be established.
4. [needs-operator-input] No permitted outcome can be selected without the retry's ledger evidence.
5. [needs-operator-input] The protected retry ledger is unavailable, so no real row or step name can be cited.

## Follow-ups

action: Provide an authorized export of this run's ordered planner, exit and handoff-read rows;
the protected host ledger is unavailable to this worker.

FIX_OUTCOME: NEEDS_DESIGN The required classification and row citations depend on protected ledger evidence unavailable in this worker session; the task cannot be completed from the supplied data.

COMMIT_MESSAGE: docs(forensics): document pr-20348 retry evidence limit

PR_URL: <url>
