# W1-T13122 record and ledger evidence

Initial evidence verification on 2026-12-20 used checkout HEAD and cached
`origin/main`, both `40de01f12fcf9fc50966529d85c2b9487f686d1b`
(ahead/behind at that observation: 0/0). These identities describe the evidence
base, not the later commit containing this note. No fetch was performed during
that verification; it does not establish the live remote main.

## Authoritative record

authoritative_record: `craigoley/remudero-ops:plan/tasks.d/W1-T13122-scout-fix-push-failed.yaml`

The [pinned authoritative shard](https://github.com/craigoley/remudero-ops/blob/962029df3c474a1c0ed2a97bc12dfb58748b886f/plan/tasks.d/W1-T13122-scout-fix-push-failed.yaml)
was read through the GitHub file API at commit
`962029df3c474a1c0ed2a97bc12dfb58748b886f`, blob
`35690dd9be90952a73997235e98b9623aaaa244f`. It contains `- id: W1-T13122`.
The recursive tree at that commit returned `truncated: false` and includes that
exact shard. This establishes a catalog location at a pinned revision, not its
continued identity with a moving branch.

Canonical local searches used
`git grep -n -E 'id: W1-T(13122|16121|10000)$' HEAD -- plan/tasks.yaml plan/tasks.d`
and the same invocation against `origin/main`. Neither contains the W1-T13122
record; W1-T10000 matched as a positive control in both searches.
Local history contains the historical shard at
`ae1954988f:plan/tasks.d/W1-T13122-scout-fix-push-failed.yaml`.
Migration commit `dc6733383d4c5adeeed2d9783613c95244cb89e1` deletes it and carries
a `Remudero-Moved-To` trailer naming the same ops path at ops commit
`529848cb9cb701c25bb3e33fd6f22e0ae69ae900`. The historical local shard is not
the current authoritative record.

`test/gardeners/scout-fix-push-failed.test.ts` is fixture evidence. Its
`retainedRound` helper creates temporary Git repositories, a synthetic task and
PR, and an injected ledger array. The tests titled
`W1-T13122: fix.push_failed no longer recurs` and
`W1-T13122: the symptom is still recorded when its failure occurs` assert fixture
behavior, not live recurrence or its absence. The production logging surface
still exists at `src/cli/commands/fix.ts:3968`.
The catalog's `status: merged` is not independent PR merge evidence; no merge
state or post-merge observation boundary is established here.

## Permitted ledger evidence

ledger_evidence_scope: `.rmd-evidence/W1-T16121.ledger.ndjson` and `.rmd-evidence/W1-T16121.summary.json` only; daemon-selected `fix.push_failed` rows in the window below.

The authorized extraction covers `[2026-11-20T21:21:07.117Z,
2026-12-20T21:21:07.117Z)`. The summary names exactly one selected step,
`fix.push_failed`, with no run-ID filter or step pattern.
JSON parsing independently verified 79 rows, 79 distinct serialized rows, the
selected step on every row, and every timestamp inside that window. The first
selected timestamp is `2026-11-21T18:44:58.970Z`; the newest is
`2026-12-17T14:11:48.602Z`, matching the summary. This is a count of selected
ledger rows, not distinct failures, affected PRs, or recurrences of one cause.

The required complete ledger union is the live `state/ledger.ndjson`, plain
rotations `state/ledger.*.ndjson`, and gzip rotations `state/ledger.*.ndjson.gz`,
deduplicated across forms. The supplied coverage controls report sources read
separately: live **1**, plain **0**, gzip **299**; `unreadArchives` is empty.
These are per-form file counts, not matching-row counts. The reported zero plain
rotations is explicit rather than a silently omitted form. The nonempty parsed
selection is a readability control; it cannot independently prove completeness.

Host state is denied to this worker. The extraction and coverage metadata are
permitted evidence, but the complete source union cannot be independently
reopened or audited here. Completeness therefore relies on the daemon's supplied
metadata. The newest selected row does not establish the newest timestamp of the
entire source union or prove coverage through the window end. The raw extraction
and summary remain supplied, ignored evidence and are not committed.

## Limits of interpretation

No live recurrence, cessation, post-fix recurrence, or shared mechanism is claimed.
The selected step alone does not identify which mechanism produced each row.
The extraction does not include a complete per-PR decision, CI, review, and
remediation history. Existing per-PR dispositions remain unchanged; omitted
dispositions and unresolved causes remain evidence gaps. Neither fixture titles,
the task's historical counts, nor its catalog status fills those gaps. A causal
conclusion would require PR merge evidence, a verified observation boundary, and
the corresponding per-PR evidence rather than a class-wide repair inferred from
this row count.
