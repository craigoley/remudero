# W1-T16099 original executor timeout: command and output recovery

The original command and raw output of the 60-second executor timeout in run
`W1-T16099-1796489914993` were not recovered. No transcript was supplied to
this investigation, and the supplied ledger rows hold only the worker's summary.

## TRANSCRIPT-SHA256

**No transcript was supplied**, so this investigation read none and names no
hash of its own.

The ledger's `transcript.archived` row (`2026-12-05T18:21:08.484Z`) shows that
an implement transcript of 7,822 bytes was archived for this run. That file was
not supplied as an extract and was not used here. The SHA-256 recorded for a
backup copy in [the W1-T16194 findings](w1-t16194-record-and-failure.md) is
therefore not re-verified.

## ORIGINAL-COMMAND

**Unrecovered.** No searched source holds the command line of the timed-out run.

| Source searched | What it holds |
| --- | --- |
| `worker.activity` rows of the original run | Tool call indexes 0-113 with no gap. No tool signature names `check-proof-executor-parity.test.ts`. |
| `fallback_push.cause` (`2026-12-05T18:51:12.960Z`) | The worker's report and narrative: the timeout is described, and the test file is named. No command line is visible in the retained text. |
| `report.followups` (`2026-12-05T18:59:25.588Z`) and `followup.harvested` (`2026-12-06T01:24:31.555Z`) | A request to investigate the timeout in that test file. No command. |
| Every other row in the extract | A text search for the test file name, `ETIMEDOUT`, `60-second`, `NODE_TEST_CONTEXT` and `elapsed_ms` found no further record of the original command or output. |

The report's sentence about the failure reads:

> Census selection: 725 passed, 4 failed—three disk/index mismatches pending harness staging, plus an existing 60-second executor timeout reproduced in isolation.

Two limits apply to the tool-call rows:

- Shell signatures are shortened (for example `Bash:rg` or `Bash:node`), so a
  signature that does not name the test does not show that the call did not run
  it.
- All 105 rows that carry `tool_duration_ms` record `0`, so no call can be
  picked out by a 60-second duration.

## OUTPUT-COMPARISON

The December 16 E1 line, from
[the reproduction log](check-proof-executor-parity-timeout.md) of run
`W1-T16194-1797421928149`:

```text
E1: L2 baseline proof spawn: timeout=60000, elapsed_ms=60293, code=ETIMEDOUT, status=null, signal=SIGKILL, final_summary=absent, parent_NODE_TEST_CONTEXT=absent, child_NODE_TEST_CONTEXT=absent.
```

The original raw output was not recovered, so no field can be marked matched or
differing.

| Field | December 16 E1 | Original raw output, December 5 | Mark |
| --- | --- | --- | --- |
| timeout | 60000 | none | unrecovered |
| elapsed_ms | 60293 | none | unrecovered |
| code | `ETIMEDOUT` | none | unrecovered |
| signal | `SIGKILL` | none | unrecovered |
| NODE_TEST_CONTEXT | absent in parent and child | none | unrecovered |

The worker's phrase "60-second executor timeout" is consistent with E1's
`timeout=60000`. It is a summary written by the worker, not raw output, so it
does not raise that field to matched.

## TRUNCATION-MARKER

**Undetermined.** Whether the marker falls inside the failing output cannot be
established, and there is no transcript line to cite because no transcript was
supplied.

What the ledger does show:

- `worker.output_truncated` (`2026-12-05T18:21:01.733Z`) records
  `limitBytes=1048576`, `retainedBytes=7509`, `droppedBytes=760945` and
  `spilledBytes=1088625`.
- The worker text in the `fallback_push.cause` row contains the marker
  `[Codex output truncated: 760945 bytes omitted]`. It sits between the
  worker's opening note about keeping to three files and its next statement,
  that the script used the checkout `HEAD`.
- No raw failing output appears on either side of the marker in that text. The
  row's own copy is also cut short (`4567 more chars`).

The ledger does not show what the omitted bytes contained.

## VERDICT

**UNRECOVERABLE** from the sources of this investigation, because no transcript
was supplied and the ledger rows do not contain the command or the raw output.

This verdict is limited to those sources. It does not establish that the data no
longer exists. The archived transcript file, and any provider session log for
the implement session named in the `implement.done` row
(`01a24730-77d0-7fc0-a06b-e9fdaf41c026`), were not examined here.

The comparison therefore neither confirms nor refutes that the December 5
timeout had the cause measured on December 16.

### Ledger source checked

One host ledger extract, `.rmd-evidence/W1-T18545.ledger.ndjson` (not
committed): 1,288 rows from 1 live and 284 gzip sources, with 0 unread archives.
Its window runs from `2026-12-04T02:03:18.458Z` (inclusive) to
`2026-12-24T02:03:18.458Z` (exclusive), and its newest row is
`2026-12-18T19:54:51.848Z`.

### Run ids checked

The extract selects rows that name `W1-T16099-1796489914993` (the original run)
or `W1-T16194-1797421928149` (the later reproduction). Those rows were written
under these 31 run ids:

```text
W1-T16099-1796489914993
W1-T16194-1797421928149
W1-T17364-1797612729819
APPROVE-followup:W1-T16099-1796489914993:2026-12-05T17:11:07.426Z:0-1796542998305
APPROVE-followup:W1-T16099-1796489914993:2026-12-05T18:59:25.588Z:1-1796544844836
APPROVE-followup:W1-T16194-1797421928149:2026-12-16T11:55:15.151Z:0-1797606347277
APPROVE-followup:W1-T16194-1797421928149:2026-12-16T11:55:15.151Z:1-1797606541632
APPROVE-followup:W1-T16194-1797421928149:2026-12-16T11:55:15.151Z:1-1797607748318
DAEMON-1796514690563
DAEMON-1796518703292
DAEMON-1797436522826
RETRO-1796519845465
PANEL-1796542971105
PANEL-1796542976556
PANEL-1796543300427
PANEL-1796544807671
PANEL-1796544813927
PANEL-1796545127229
PANEL-1797606326591
PANEL-1797606330515
PANEL-1797606508330
PANEL-1797606523292
PANEL-1797606527516
PANEL-1797606695205
PANEL-1797607722400
PANEL-1797607727400
PANEL-1797608415149
PUSH-GATE-74956
PUSH-GATE-458971
PUSH-GATE-583076
PUSH-GATE-3188243
```
