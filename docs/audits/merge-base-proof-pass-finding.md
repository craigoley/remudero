# Flagged run 1795056386606: the filed proof and its refusal

The ledger identifies W1-T13212 criterion 2 as the refused filed proof. It records
`executed_stale` because every matching line was a comment; it does **not** establish
that this proof passed at the merge base. No merge-base pass can be named with
certainty from the supplied evidence.

The [2026-12-27 live verification](w1-t13212-ops-record-live-verification.md)
subsequently confirmed that the live ops record's criterion 2 proof still
matches this refusal. The evidence limits below describe this earlier finding.

## Evidence and coverage

This finding measures the host-ledger extract supplied in
`.rmd-evidence/W1-T16448.ledger.ndjson`, checked against
`.rmd-evidence/W1-T16448.summary.json`. All 377 JSON rows parse. The extract covers
rows naming run `1795056386606` within
`2026-11-01T19:57:20.827Z` inclusive through `2026-12-16T19:57:20.827Z` exclusive.
The coverage receipt reports 1 live file, 0 plain archives and 354 gzip archives
read, with no unread archives. Its newest selected row is
`2026-12-08T20:08:45.221Z`; this is not evidence of later outcomes.

The positive control is the single `pr.open_refused` row for
`W1-T13212-1795056386606`, at `2026-11-19T03:16:07.454Z` (extract line 365).
The `anchor.built` row at `2026-11-19T02:49:02.215Z` independently contains the
same criterion 2 proof among the run's three filed acceptance criteria.
The refusal is repeated by `pr.open_refused.escalated` and `verdict`; these are
three records of one refused proof, not three distinct findings. The extract
does not supply per-proof base results for criteria 1 and 3.

## Identified proof

- Task: `W1-T13212`.
- Criterion: `2`.
- Verbatim filed proof (one physical line):

```text
grep: W1-T13212 criterion 2 in test/github/daemon-github-reads-share-one-in-process-client.test.ts
```

The refusal records executor exit `0`, one hit, `verdict: pass`, proof status `5`,
and `discrimination: executed_stale — every matching line is a comment`.
The returned match is verbatim:

```text
36:  // W1-T13212 criterion 2: include mkdtemp's suffix and the full socket path when choosing a root.
```

The recorded head is `867deb00e829065fa2b54d48d6cc48bb026462e6`.
The `worktree.add` row at `2026-11-19T02:47:51.776Z` records starting base
`fd59afb38b99d981e98194140f9907d5a5d50a22`. A starting base is not evidence
of the merge base actually evaluated at PR open, and the refusal supplies no
evaluated merge-base SHA.

UNKNOWN(.rmd-evidence/W1-T16448.ledger.ndjson; .rmd-evidence/W1-T16448.summary.json; plan/tasks.d/W1-T13212*): evaluated merge-base SHA and proof pass at that base are not established; the task record is absent from this checkout.

The extract is readable, so this finding names the recorded proof rather than
guessing one. If a future audit cannot read the ledger, its result must instead
be `UNKNOWN(<paths searched>)`, naming the actual attempted paths and asserting
no proof identity. Direct access to the operator's state root is denied in this
worker environment; this audit uses the supplied extract and does not claim a
fresh host-ledger sweep. Whether the currently filed proof is unchanged is also
unverified; the identity above is the proof filed for the flagged run.

## Grading and PR-open refusal sites

The following references were checked in this checkout:

- `src/lib/proof-base-stale.ts:25`, `StaleProofRow`, carries `claim`, `proof` and
  `why`. `certainStaleProofs` at line 200 executes passing head greps against
  materialised base files; lines 231–235 use `preexistingProofHits` and describe
  a same-grep merge-base match as `executed_stale`.
- `src/lib/review.ts:5087`, `preexistingProofHits`, returns true only for the
  classifier's `stale` result. The assignment at line 5468 grades a base match
  `executed_stale`. Separately, line 5421 assigns that same grade when all head
  matches are comments, before the base classifier runs. Thus the grade alone
  does not prove a base match.
- `src/lib/check-proof.ts:971–978` implements that comment-only early return:
  it prints the exact discrimination reason in the recorded refusal and returns
  `CHECK_PROOF_EXIT.executedStale` before the base comparison.
- `src/lib/pr-open.ts:507`, `mergeBaseFor`, resolves the base against `HEAD`;
  lines 661–668 pass that SHA to the filed proof runner. The refusal check at
  line 671 is `result.status === STALE_PROOF || /\bexecuted_stale\b/.test(detail)`;
  lines 687–696 reject with class `stale-proof`.

Requested call-form citation: `STALE_PROOF(...)` refers here to that PR-open
refusal check. At this checkout `STALE_PROOF` is actually the numeric constant
`5` (`src/lib/pr-open.ts:605`), not a callable function. An unchanged proof
returning the recorded status and comment-only result reaches this refusal
again; changing no proof or plan is part of this audit. W1-T273 remains withdrawn
as satisfied and is not reopened by this finding.
