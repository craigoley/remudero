# Branch-gap persistence in W1-T15551's window

## Cohort and source coverage

The exact half-open observation window used for this extraction is
`[2026-12-02T02:04:14.993Z, 2026-12-16T02:04:14.993Z)`. These boundaries were
reported by the host review as the window in W1-T15551's staging row. I used the
available host backup snapshot
`/home/node/Remudero/state-backups/state-backup.2026-12-17T04-18-09-460Z`, not
the denied live state directory. This snapshot is not asserted to be byte-for-byte
identical to the live corpus at staging time.

I searched exact JSON `step` values for `pr.open_refused`, `verdict`,
`implement.preopen_gate`, and `implement.preopen_continued`, then applied
`start <= ts < end`. Refusal cohort rows are `pr.open_refused` with
`refusal_class=branch-gap`; terminal refusal evidence is `verdict` with
`stage=pr_open.refused` and the matching class. I retained row locations and
joined on exact `run_id`.

| Form searched | Files enumerated / opened | Read or parse errors | Four-step rows in window |
| --- | ---: | ---: | ---: |
| Top-level `ledger.*.ndjson.gz` | 445 / 445 | 0 | 1,224 |
| Top-level `ledger.*.ndjson` | 0 / 0 | 0 | 0 |
| `ledger.ndjson` | 1 / 1 | 0 | 0 |

The four-step in-window row counts are: 44 `pr.open_refused`, 495 `verdict`,
519 `implement.preopen_gate`, and 166 `implement.preopen_continued`. The four-step
rows seen in the scanned corpus span `2026-09-15T00:20:49.551Z` through
`2026-12-17T04:06:56.309Z`; the snapshot therefore has rows both before and after
the requested interval. These bounds describe rows in the four requested steps,
not every ledger row.

Coverage limitation: this backup has a nested `ledger-superseded/` directory.
The extraction followed the documented top-level forms above and did not include
that nested directory. Nor does this backup establish whether other live-host
files existed at the original staging time. Counts below are therefore findings
in this explicitly enumerated snapshot/form set, not a completeness claim about
the host's entire ledger history.

## Run-id join and findings

The extraction found 44 branch-gap refusal rows belonging to 13 distinct runs.
Every refusal row had a matching terminal refusal verdict in the window (44 rows;
13 distinct runs). The run-level classification is:

| Classification | Runs | Count |
| --- | --- | ---: |
| Matching ordered repair continuation and `after_repair=true` gate passed before refusal | `W1-T13973-1796227038505`, `W1-T13973-1796249897800`, `W1-T13973-1796351063369` | 3 |
| Matching ordered repair continuation and `after_repair=true` gate failed before refusal | `W1-T11060-1796351064109`, `W1-T13973-1796321427200` | 2 |
| Matching ordered repair continuation and `after_repair=true` gate was unmeasured before refusal | `W1-T13119-1796436513374` | 1 |
| No matching ordered non-self-check repair continuation plus after-repair gate found in the window; persistence cannot be classified | `W1-T13782-1796951079804`, `W1-T14553-1796377285111`, `W1-T15287-1796758470884`, `W1-T16028-1796405286868`, `W1-T16028-1796433926967`, `W1-T16175-1796551895224`, `W1-T16449-1797378330439` | 7 |

The seven unclassified runs are exactly those in the last table row.

Source-row index for the refusal cohort (all locations are in the backup
snapshot's top-level gzip rotations; line numbers are physical NDJSON lines):

| run_id | `pr.open_refused` / terminal `verdict` rows | Repair continuation / `after_repair=true` gate rows |
| --- | --- | --- |
| `W1-T11060-1796351064109` | `ledger.2026-12-04T23-59-59-866Z.ndjson.gz:58795` / `:58801` | `:54772` / `:56242` (fail) |
| `W1-T13119-1796436513374` | `ledger.2026-12-05T05-50-04-096Z.ndjson.gz:56468` / `:56474` | `:39272` / `:42200` (unmeasured) |
| `W1-T13782-1796951079804` | `ledger.2026-12-11T07-19-08-686Z.ndjson.gz:18308` / `:18314` | No repair continuation or after-repair gate; initial gate `:17691` passed |
| `W1-T13973-1796227038505` | `ledger.2026-12-02T23-05-04-819Z.ndjson.gz:26039` / `:26053` | `:20221` / `:20952` (pass) |
| `W1-T13973-1796249897800` | `ledger.2026-12-03T23-59-59-897Z.ndjson.gz:13675` / `:13698` | `:45804` / `:49323` (pass) |
| `W1-T13973-1796321427200` | `ledger.2026-12-03T23-11-12-834Z.ndjson.gz:48232` / `:48239` | `:20728` / `:22097` (fail) |
| `W1-T13973-1796351063369` | `ledger.2026-12-04T09-37-07-649Z.ndjson.gz:37695` / `:37700` | `:3049` / `:4332` (pass) |
| `W1-T14553-1796377285111` | `ledger.2026-12-04T13-20-17-566Z.ndjson.gz:27822` / `:27831` | No repair continuation or after-repair gate; initial gate `:14745` passed, later continuation was self-check `:26165` |
| `W1-T15287-1796758470884` | `ledger.2026-12-08T21-28-00-433Z.ndjson.gz:51131` / `:51137` | No repair continuation or after-repair gate; initial gate `:45978` passed |
| `W1-T16028-1796405286868` | `ledger.2026-12-04T19-12-56-400Z.ndjson.gz:3604` / `:4142` | No repair continuation or after-repair gate; initial gate `:727` unmeasured, later continuation was self-check `:1790` |
| `W1-T16028-1796433926967` | `ledger.2026-12-05T05-50-04-096Z.ndjson.gz:31353` / `:31358` | No repair continuation or after-repair gate; initial gate `:29316` unmeasured, later continuation was self-check `:30347` |
| `W1-T16175-1796551895224` | `ledger.2026-12-06T11-29-35-322Z.ndjson.gz:4015` / `:4020` | No repair continuation or after-repair gate; initial gate `:2888` unmeasured, later continuation was self-check `:3611` |
| `W1-T16449-1797378330439` | `ledger.2026-12-16T12-33-28-297Z.ndjson.gz:18695` / `:18702` | No repair continuation or after-repair gate; initial gate `:7732` unmeasured, later continuation was self-check `:17066` |

For the three passed-gate runs, a branch-gap refusal followed a recorded repair
and a passing after-repair gate: that is evidence the refusal persisted despite
the gate pass, but does not prove the refusal had the same cause as the earlier
gate failure. The two failed after-repair gates show unresolved gate failures
before refusal. The unmeasured gate and seven missing repair sequences cannot
establish either persistence or resolution. Absence of a matching row in this
window is not evidence that no repair happened outside it or in an unscanned
ledger form.

## Limits and positive control

Positive control: the exact selector recovered the in-window production row
`run_id=W1-T15287-1796758470884`, `step=pr.open_refused`,
`ts=2026-12-08T21:07:17.109Z`, `refusal_class=branch-gap`, from
`ledger.2026-12-08T21-28-00-433Z.ndjson.gz:51131`. The matching `verdict` row
was recovered at line 51137 in that same file. This confirms the searched corpus
and time filter can return an expected in-window member of the target cohort.

Counts are physical matching rows, with run counts deduplicated by `run_id`;
duplicate rows across rotations were not observed for the 13 refusal events.
Source locations are snapshot-relative filenames and physical line numbers.
The scan parsed selected-step JSON rows and found zero malformed selected-step
rows. Identical rows were not deduplicated for the four-step row totals. The
positive control demonstrates selector sensitivity, not full coverage. The
nested superseded archive omission, backup/live distinction, timestamp bounds
limited to selected steps, and events whose supporting rows fall outside the
window constrain conclusions from unmatched runs.

## Follow-ups

research: Repeat against a complete live-host ledger union, including the
nested superseded archive if it is an authoritative source, to close the
seven unclassified run sequences and validate snapshot coverage.

## Coverage manifest

The authorized measurement uses the W1-T17559 staged rows and summary. I
filtered by `ts` to the exact half-open window
`[2026-12-02T02:04:14.993Z, 2026-12-16T02:04:14.993Z)`.

| Summary field | Staged value |
| --- | --- |
| `windowStart` (inclusive) | `2026-11-20T18:43:01.535Z` |
| `windowEnd` (exclusive) | `2026-12-20T18:43:01.535Z` |
| `newestTs` among selected rows | `2026-12-20T18:26:42.456Z` |
| `sourcesRead.live` | 1 |
| `sourcesRead.plain` | 0 |
| `sourcesRead.gzip` | 313 |
| `unreadArchives` count | 0 |

The staged totals come from `summary.byStep` after exact-line deduplication
by the union reader. I reconciled those totals to the extract before filtering.

| Step | Staged rows (`summary.byStep`) | Rows in the exact window |
| --- | ---: | ---: |
| `pr.open_refused` | 136 | 44 |
| `verdict` | 1,351 | 495 |
| `implement.preopen_gate` | 1,401 | 519 |
| `implement.preopen_continued` | 340 | 166 |
| **Total** | **3,228** | **1,224** |

## Window coverage verdict

**Covered within the authorized staged union.** The staged start precedes the
target start, `newestTs` extends beyond the target end, and `unreadArchives`
is empty. The reader counts successful reads by form and reports eligible
archive read failures. The zero plain count alongside zero unread archives
means no plain rotation was eligible for this scan. The manifest describes
the scan's eligible sources. The coverage rule treats a staged start later
than the target start, any unread archive, or zero reads for a form known to
be present in the window as insufficient coverage and withholds classification.

## Authorized union positive control

The exact-window cohort selector recovered both rows for
`W1-T15287-1796758470884` with `refusal_class=branch-gap`. Physical line 1451
of the staged extract is `pr.open_refused` at `2026-12-08T21:07:17.109Z`.
Line 1452 is the matching `verdict` with `stage=pr_open.refused` at
`2026-12-08T21:07:18.967Z`. Both are inside the target window. The measurement
requires both rows before using the extract.

## Authorized union classification

The 44 in-window `pr.open_refused` rows span all refusal classes. Filtering
to `refusal_class=branch-gap` yields **13 refusal rows** and **13 matching
terminal verdict rows** with `stage=pr_open.refused` across **13 distinct
runs**. The join uses exact `run_id` and the matching refusal class.

The initial gate is `implement.preopen_gate` without `after_repair`. An
ordered repair sequence requires `implement.preopen_continued` with no
`continued_by` field, followed by an `implement.preopen_gate` with
`after_repair=true` before the refusal, all ordered by `ts` within the window.

| Class | Runs | Count |
| --- | --- | ---: |
| Ordered after-repair gate passed | `W1-T13973-1796227038505`, `W1-T13973-1796249897800`, `W1-T13973-1796351063369` | 3 |
| Ordered after-repair gate failed | `W1-T11060-1796351064109`, `W1-T13973-1796321427200` | 2 |
| Ordered after-repair gate was unmeasured | `W1-T13119-1796436513374` | 1 |
| Missing an ordered repair sequence | The seven runs below | 7 |

The seven cases left unclassified by the backup still fall in the missing
sequence class. Each has a matching refusal and terminal verdict. The line
numbers below refer to supporting rows in the staged extract.

| Run | Initial gate | Continuation present | Missing rows in the window |
| --- | --- | --- | --- |
| `W1-T13782-1796951079804` | Pass (1618) | None | Repair continuation and after-repair gate |
| `W1-T14553-1796377285111` | Pass (1133) | Self-check (1138) | Repair continuation and after-repair gate |
| `W1-T15287-1796758470884` | Pass (1450) | None | Repair continuation and after-repair gate |
| `W1-T16028-1796405286868` | Unmeasured (1170) | Self-check (1173) | Repair continuation and after-repair gate |
| `W1-T16028-1796433926967` | Unmeasured (1215) | Self-check (1217) | Repair continuation and after-repair gate |
| `W1-T16175-1796551895224` | Unmeasured (1340) | Self-check (1342) | Repair continuation and after-repair gate |
| `W1-T16449-1797378330439` | Unmeasured (2093) | Self-check (2095) | Repair continuation and after-repair gate |

## Superseded store residual

The union reader enumerates the top-level live ledger and eligible plain and
gzip rotations. It did not read `ledger-superseded/`. The results establish
coverage only for the staged union and support no completeness claim about
that store or about repair events outside the target window.
