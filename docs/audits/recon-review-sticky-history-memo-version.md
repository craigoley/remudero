# Sticky reviewer history: pattern and memo-version audit

Retain `sticky-reviewer-history-v5`: the two pattern expansions in W1-T15447 already advanced the cache version. Reusing an unchanged version across either expansion would be unsafe.

Memo: `stickyReviewerHistoryMemo` in `src/lib/sweep.ts` uses holder `sweep-sticky-reviewer-history` and durable reducer version `sticky-reviewer-history-v5` at the examined checkout; W1-T15447 merged with `v4`, and W1-T16314 subsequently advanced it to `v5` when adding model fields.

Patterns: W1-T15447's initial step-only pattern was `/"step":"review\.(posted|reviewer)"/`; the pre-join-change pattern was `/"step":"review\.(?:posted|reviewer)"|^(?!.*"step":"[^"]*")/`; the merged and current pattern is `/"step":"review\.(?:posted|reviewer)"|^(?!.*"step":"[^"]*")|.\{"ts":"/`.

Cache validation: `rotationDigestCodec` checks schema and record shape; `readValidatedRotationDigest` checks holder, archive basename, file key (`size:mtimeMs` by default), and exact `durableDigest.reducerVersion`. It does not compare the input pattern or reducer implementation. A matching old digest bypasses archive parsing; a version mismatch makes `createLedgerRotationMemo` rebuild from the archive with the current pattern and reducer, then atomically replace the digest if publication succeeds.

Positive control: a controlled five-line corpus contained two valid review rows, one pre-step tear, one tear joined to a complete non-review row, and one unrelated complete row. The pre-join pattern matched 3/5 lines and the current pattern matched 4/5, including both valid review rows. Both plain and gzip archive loads preserved those two rows; an unchanged version retained only one torn line, while a bumped version rebuilt and retained both. This is fixture coverage, not a measurement of host history.

Recommendation: retain current `v5`; no additional bump is needed for the identified W1-T15447 changes because they already shipped with `v2 → v3 → v4`, and `v5` also rejects those earlier digests. Advance the version whenever the pattern or reducer next changes. Retaining `v5` preserves compatible cache hits; advancing it would force each encountered older-version archive digest to rebuild, adding archive I/O without recovering evidence beyond the already-versioned changes established here.

## Historical comparison

The examined source baseline is `a22d02476360aacd204a0a6e642c1e3bd8744de9`.
The supplied task record is host-side and absent from the local task catalog; its supplied
contract defines this audit's scope. The requested audit file was absent before this change
and a GitHub contents lookup at that baseline returned 404, so its acceptance greps did not
already pass there. Live `origin/main` freshness was not established.

[PR #21379](https://github.com/craigoley/remudero/pull/21379) is API-confirmed merged,
with merge commit `968d0bc4853f6bdd251eccba81e1309c6425c9f9` on 2026-12-02.
The PR base (`a4a46675aa83d774532d1dd717b0b27417d24abb`) had no
`STICKY_HISTORY_LINE`; the earlier patterns belong to revisions within this PR,
rather than a sticky-history reader already on its base.

| Revision within #21379 | Pattern change | Version change | Evidence newly admitted |
| --- | --- | --- | --- |
| [902564ec3a84](https://github.com/craigoley/remudero/commit/902564ec3a84f4cfbca9738e09500976919f7458) | Step-only to the no-complete-step alternative | `v2 → v3` | A review write torn before its step completes |
| [5455d9001b03](https://github.com/craigoley/remudero/commit/5455d9001b03136ee58a9ed754264c3c24190f5a) | Adds the second-row-opening alternative | `v3 → v4` | A pre-step tear joined to a non-review row whose complete step would otherwise hide it |
| [PR #21894](https://github.com/craigoley/remudero/pull/21894), commit `a5967d50b1d5216b77e42c2c2a0455878bd05f2b` | Pattern retained; projection adds `routed_model` and provenance `routedModel` | `v4 → v5` | Model identity needed by the divergence-incident reader |

The second change is the final line-pattern expansion in #21379. Both expansions
advanced the version in the same source patch. Neither leaves an outstanding bump.

## Runtime data path and cache consequence

[`appendLedger` and `appendLedgerWhole`](../../src/lib/ledger.ts) produce ledger
records with `ts` first. Kernel short writes can leave incomplete JSON; before the
torn-tail newline repair, a subsequent append could join another record onto that
prefix. These are production failure modes, not arbitrary valid-row formats.
The current appender terminates an existing torn tail before appending, but that
does not repair historical joined lines already stored in archives.

[`createLedgerRotationMemo`](../../src/lib/ledger-union.ts) applies `io.pattern`
before JSON parsing, in both its streaming archive loader and buffered seam.
Rejected lines contribute neither records nor torn evidence. Accepted valid
objects pass through the reducer; accepted invalid lines contribute to `torn`
and `tornLines`. `stickyHistoryFields` projects valid review records, while torn
lines retain their text separately. Thus the broadening principally recovers
unreadable-history evidence, rather than additional valid review records.

[`readStickyReviewerHistory`](../../src/lib/sweep.ts) supplies the same pattern
to both the memo and union reader, and gathers `onTorn` callbacks. In `runSweep`,
the deferred-review path passes its rows and torn lines to
[`stickyReviewerExclusion`](../../src/lib/review-sticky-provider.ts).
`tornLineMayBeThisPr` splits joined rows and checks their available attribution;
a possible judge for this PR makes history unread and adds no sticky exclusion.
Dropping that evidence from an old digest could instead make partial history
look complete and permit an exclusion.

The digest stores the reduced result, including torn evidence, under
`cache/rotation-digests/<encoded-holder>/<archive-basename>.json`. Its shape
checks cannot detect evidence omitted by a previous pattern. On a cache hit,
the archive is not re-read, so the reader's newer pattern cannot recover those
omissions. Reinstantiating the memo with a new version causes a `version` miss
for every encountered older-version digest, independently of archive mtime.
`loadOne` re-reads/decompresses the archive, applies the current pattern and
reducer, and publishes through a private temporary file and rename. A failed
cache write leaves the successfully rebuilt in-memory result usable; an archive
load failure follows the failed-marker/inline-retry path, not a successful rebuild.
A version bump cannot restore bytes already missing from an archive.

## Controls, corpus coverage, and limits

On 2026-12-16, a diagnostic used the actual `createLedgerRotationMemo` implementation
with real filesystem archives and the current pattern extracted from source.
It seeded a digest using the pre-join pattern, created a fresh memo with the
current pattern and the same version, then another with a different version.
The reducer retained `review.posted` and `review.reviewer` objects. Each archive
held the same five physical lines described in the positive control above.
The joined line deliberately ended with `ci.polling`: a joined review row would
already match the step alternative and would not distinguish the patterns.

| Archive form | Seed: valid rows / torn lines | Current pattern, same version | Current pattern, changed version |
| --- | --- | --- | --- |
| Plain NDJSON | 2 / 1 | 2 / 1; 1 digest hit | 2 / 2; 1 version miss |
| Gzip NDJSON | 2 / 1 | 2 / 1; 1 digest hit | 2 / 2; 1 version miss |

Diagnostic coverage was two archives, one per supported rotation form, each
read completely; all ten fixture lines had timestamp `2026-12-16T00:00:00Z`
or that timestamp in their torn prefix. This date bounds only the fixture.
The live file was not part of this cache experiment because it is not a rotation
digest. Scratch archives and their digests were removed after the diagnostic.

The existing suites were also run together in one foreground test invocation
(exit 0; TAP summary: 18 tests, 18 passed, 0 failed):

```sh
node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts \
  test/a-cold-memo-reads-rotation-digests.test.ts \
  test/review/a-pull-request-keeps-the-reviewer-provider-that-judged-its-earlier-heads.test.ts
```

The cold-digest test titled `cold digests preserve reduced rows and torn evidence
without archive reads` checks cache hits and version-triggered rebuilds for both
archive forms. W1-T15447's sticky-reviewer suite checks actual sweep routing,
archived history, pre-step tears and joined tears, with controls showing another
PR's tear preserves the earlier reviewer exclusion. These establish executable
reader and cache behavior; they do not establish that any host archive contains
an affected line.

Live state access is prohibited in this worker environment. No live ledger,
plain rotation, gzip rotation, persisted production digest, or deployed memo
version was examined: coverage of each production file form is unavailable,
not zero matches. There is no host corpus count or newest host timestamp to
support a frequency or deployment-window claim. The positive controls above
prove the query reaches relevant fixture rows only.

QUESTION: Does a deployed process still use a pre-v4 memo or persist digests missing the broadened torn evidence?
CURRENT_ASSUMPTION: The checked source is the basis for the version recommendation; deployed state remains unverified.
IMPACT_IF_WRONG: med

This limits deployment assurance, but does not change the source conclusion:
`v5` rejects every older-version digest, and the identified pattern changes
already carried their required invalidation.
