# Compare the three census-timeout incident logs for a shared cause

Shared-cause verdict: UNRESOLVED. The available records establish recurring census-child
timeouts followed by author-preflight refusal, but do not establish why all three children
exceeded their bounds. The original logs and their incident-specific run/job links were not
recovered; this is a comparison of attributed evidence, not a primary-log capture.

## Evidence boundary

Investigated on 2026-12-18 at checkout `56ede5f8103725f1b82d25910cd6e4213f6737e7`.
The local `origin/main` was one commit ahead when checked. The requested report did not
exist in that reference (`git ls-tree origin/main <report-path>`); GitHub's main contents
endpoint also returned 404. Thus none of the four report grep proofs already passed there.
The supplied task contract has no file:line citations to revalidate and no task shard in
this checkout. The historical evidence below was read independently from repository blobs
and GitHub PR bodies.

The only explicit three-incident cohort found is in the
[W1-T9919 record](https://github.com/craigoley/remudero/blob/56ede5f8103725f1b82d25910cd6e4213f6737e7/plan/tasks.d/W1-T9919-a-suite-child-timeout-on-a-loaded-host-does-not-refuse-the-author-run.yaml#L20-L43).
Its rationale identifies `logs-8864` as the original corpus. No original incident file is
tracked in this checkout. A bounded directory search of the accessible operator checkout,
research, recovery, aside and handoff roots found no `logs-8864` directory. This does not
establish that the logs no longer exist elsewhere. GitHub code search for
`9722-round5.log` returned the historical task record, a positive control for reference
visibility; exact filename search for `preflight-9071.txt` returned no file. Neither query
searches untracked host artifacts or proves their absence from the host.

QUESTION: Does the requested cohort mean exactly the three files named by W1-T9919?
CURRENT_ASSUMPTION: Yes; that record is the explicit trio available in the checked evidence.
IMPACT_IF_WRONG: med

## Incident 1 — `9722-round5.log`

- Identity recorded by W1-T9919: W1-T9722 builder, 2026-10-16 at 16:31Z,
  `logs-8864/9722-round5.log`.
- Primary log: unavailable in the inspected sources. Incident run link: unknown.
  Incident job link: unknown. These are local author-preflight logs; no Actions run/job
  identifier is recorded for this attempt.
- Corroborating builder account: [PR #12390](https://github.com/craigoley/remudero/pull/12390),
  whose Evidence section describes two earlier preflight refusals under load 11–14.
  GitHub's PR API confirms it merged on 2026-10-17 at 06:01:38Z; merge success is not a
  measurement of this failed local attempt.
- Excerpts attributed by the historical record to the two W1-T9722 logs:

  ```text
  census-precheck: census suites NOT MEASURED - the census suite child could not run to completion: spawnSync /usr/bin/ionice ETIMEDOUT
  author preflight REFUSED: census precheck could not measure the author tree; expensive validation was not started
  ```

Finding: the recorded failure is an incomplete child measurement and downstream refusal,
not a reported census assertion failure. Load 11–14 is a builder report for the pair;
an exact round-5 load sample, elapsed duration, child PID, suite list, CPU use and I/O wait
cannot be extracted without the original log. The executable named in the spawn error is
the priority wrapper; it does not identify which underlying test or import was slow.

## Incident 2 — `9722-round6.log`

- Identity recorded by W1-T9919: W1-T9722 builder, 2026-10-16 at 16:58Z,
  `logs-8864/9722-round6.log`, 27 minutes after incident 1.
- Primary log: unavailable in the inspected sources. Incident run link: unknown.
  Incident job link: unknown. [PR #12390](https://github.com/craigoley/remudero/pull/12390)
  supplies the same builder corroboration as for incident 1, rather than an independent
  primary capture of this round.
- Relevant attributed excerpts: the same `spawnSync /usr/bin/ionice ETIMEDOUT` and
  `author preflight REFUSED` lines reproduced above; the historical record groups the
  two rounds and does not provide separate timing or resource traces.

Finding: a second refusal is recorded with the same failure signature. The historical
record reports a standalone `9722-census-precheck.log` exit 0 in 70 seconds with load
`10.32 12.85 13.89`, followed by a successful census within the 17:09Z author preflight.
PR #12390 independently says the precheck passed standalone and inside the later run.
These support eventual completion of the W1-T9722 census. Without original captures and
per-attempt SHAs, identical child inputs and scheduling conditions remain unverified.
The 70-second duration belongs to the successful rerun, not either timed-out attempt.

## Incident 3 — `preflight-9071.txt`

- Identity recorded by W1-T9919: W1-T9071 builder, 2026-10-13,
  `logs-8864/preflight-9071.txt`; exact start time is not recorded there.
- Primary log: unavailable in the inspected sources. Incident run link: unknown.
  Incident job link: unknown. No incident-specific Actions identifiers were recovered.
- Corroborating builder account: [PR #11374](https://github.com/craigoley/remudero/pull/11374),
  Evidence on `20f729800`, reports `ionice ETIMEDOUT` and host load about 24.
  GitHub's PR API confirms merge on 2026-10-13 at 15:37:51Z.
- The historical record describes “the same ETIMEDOUT refusal on a full-fallback run.”
  This is a secondary summary, not a recovered verbatim refusal line from the log.

Finding: this is a different build and day with a reported timeout during full fallback,
at higher reported load than incidents 1 and 2. PR #11374 explicitly labels the author
preflight not measured. Its 259 passing census tests across 19 files were a separate
scoped run; they cannot be counted as successful completion of the timed-out child.
W1-T9919 says all three trees passed on rerun, but does not identify a dated W1-T9071
successful child capture. Its exact child selection and rerun equivalence remain unknown.

## Comparison and causal limits

| Dimension | Incident 1 | Incident 2 | Incident 3 |
| --- | --- | --- | --- |
| Attempt | W1-T9722 round 5 | W1-T9722 round 6 | W1-T9071 full fallback |
| Date/time, UTC | Oct 16, 16:31 | Oct 16, 16:58 | Oct 13, time unknown |
| Recorded signature | ionice ETIMEDOUT, refusal | same, grouped attribution | same, secondary summary |
| Reported host load | 11–14 for pair | 11–14 for pair | about 24 |
| Exact child command/suite set | not recovered | not recovered | not recovered |
| Per-attempt elapsed/resource trace | not recovered | not recovered | not recovered |
| Primary run/job links | not recovered | not recovered | not recovered |

The historical source does establish a plausible common refusal mechanism. Reading
`fb566039c:scripts/census-precheck.mjs` in this checkout verifies
`CENSUS_SUITE_CHILD_TIME_BOUND_MS = 60_000` at line 473, `childOptions` at 482–483,
`assertChildFinished` at 487–489, and `runCensusSuitesViaChild` at 580–588: the priority
wrapper launches one Node test child with the bound, and a spawn error throws.
`fb566039c:scripts/preflight-author.mjs:339` contains the refusal message. This verifies
the recorded code path at the historical reference; it does not prove that every incident
ran precisely that revision. Today's fallback is 120,000 ms in
`scripts/census-precheck.mjs`, with history-based sizing also present. Today's value must
not be substituted into the October incident analysis.

Host contention and priority scheduling are plausible contributors. W1-T9919 explicitly
labels cold tsx transformation under `taskset -c 4-7 nice -n 19` plus the child priority
wrapper as INFERRED. No recovered per-process trace measures transformation, CPU starvation,
I/O delay or a particular hanging suite in any of the three attempts. The record's control
of 104 files containing census PASS/OK and three timeout refusals is also an attributed
historical sweep, not a newly reproduced count. Its file count cannot be treated as an
attempt count, nor its lack of observed hangs as proof that no child could hang.

The evidence therefore supports a shared *symptom* and a common timeout-to-refusal code
path. It does not distinguish one shared underlying performance cause from several
causes that exceeded the same backstop. A documented successful 70-second rerun also
shows why a 60-second backstop alone cannot diagnose a hung child. The cause remains
unresolved; this report does not justify a bound, scheduling or refusal-policy change.
