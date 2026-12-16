# ISO-stamped JSON fixtures and their test consumers

Four tracked JSON fixtures contain 60 ISO timestamp occurrences; none exposes a test to a wall-clock expiry transition.

## Scope and measurement

Measured at `bd107823e96475d117223dd2b3b7903f2a9e443f`, before any census widening.
The tracked JSON total is **62** for this exact command:

```sh
git ls-files 'test/**/*.json' 'contracts/*-fixtures.json'
```

That is **61 test/ files + 1 contract fixture**, not 61 files in the combined
population. This count comes from git's tracked paths, not a filesystem glob or
the earlier harvest. Other contract JSON, including the manifest itself, is
outside that fixture glob. All 62 files were opened and searched; 58 contain no
match and four contain matches. Each scope has a positive control: the REST
fixture under `test/` and the automation fixture under `contracts/`.

Counts below are textual occurrences of
`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}` using Python's regex engine. They include
repeated values and timestamps embedded in strings, not just distinct instants
or JSON date fields. Reproduce the inventory without modifying files:

```sh
python3 - <<'PY'
import pathlib, re, subprocess
paths = subprocess.check_output(
    ['git', 'ls-files', 'test/**/*.json', 'contracts/*-fixtures.json'],
    text=True,
).splitlines()
print('tracked JSON total:', len(paths))
for path in paths:
    count = len(re.findall(
        r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}',
        pathlib.Path(path).read_text(),
    ))
    if count:
        print(count, path)
PY
```

## Complete ISO-bearing file map

Each file has exactly one classification. A file is threshold-live when its
loaded ISO stamps can age against a progressing clock and change an asserted
outcome. Exempt-by-design covers intentional staleness/expiry cases with a
controlled clock or assertions independent of the disposition. Inert means the
loaded ISO stamps are not compared with a clock by these consumers.

| Tracked fixture | ISO occurrences | Test loader and runtime use | Classification | Wall-clock date it goes red |
| --- | ---: | --- | --- | --- |
| `test/fixtures/rest-pulls-list/pulls-state-closed.json` | 19 | `test/rest-list-merged-at.test.ts:39–40` resolves the fixture path and parses it; `:113–128` supplies the rows through `mapBoardPr` to `buildBatchedGithub` and checks merge credit. | inert | None: no clock comparison of these stamps. |
| `test/fixtures/account-usage/claude-json.json` | 2 | Seven test consumers listed below read, copy or project the fixture. The two ISO values are `resets_at`, copied as `resetsAt`; they are not the numeric cache-age timestamp. | inert | None for the ISO stamps. |
| `test/fixtures/onboard/expected-inventory.json` | 1 | `test/onboard-inventory.test.ts:34–39` resolves the path and defines `FIXED_NOW`; `:85–97` generates with that clock, reads the expectation and compares bytes and the returned object. | inert | None: `generatedAt` is an expected output string, not a deadline. |
| `contracts/automation-flow-v1-fixtures.json` | 38 | `test/contract-manifest-fixtures.test.ts:50–51`, `test/contract-manifest-source.test.ts:51`, and `test/contract-manifest-breaking.test.ts:39` load through `contracts/automation-flow-v1.json`; the engine replay uses each fixture's `input.now` at `test/contract-manifest-fixtures.test.ts:69–82`. | exempt-by-design | None: freshness and expiry outcomes are pinned to the fixture's clock. |

### REST list capture

The 19 occurrences comprise `created_at` (6), `updated_at` (6), `closed_at` (2),
`merged_at` (1), and `pushed_at` (4), including nested repository metadata.
`src/lib/open-prs-rest.ts:349–352` checks the presence of `merged_at`, not its
age. `mapBoardPr` at `:654–667` copies timestamps; the test's gateway only needs
state, branch and trailer for merge credit. Its merged index sorts by PR number
at `src/lib/status.ts:5694`, not age. These tests never send the captured
`updated_at` through the sweep's staleness policy. The fact that another
production path can age the same wire field does not make this loader do so.

### Account usage capture: all seven test consumers

| Test file | Fixture loading evidence | What happens to time |
| --- | --- | --- |
| `test/account-usage.test.ts` | Path at `:40`; `readAccountUsageFile(FIXTURE)` at `:186`; copy into a temporary home at `:404`. | `CAPTURED_AT` at `:43` anchors projections; route tests inject it or an explicit stale offset at `:322`, `:367`, `:434`. Reset strings are asserted as values at `:373`, `:381–382`. |
| `test/account-identity-is-readable.test.ts` | Path at `:44`; copied to a mounted-file stand-in at `:139`; projected at `:164`, `:206`. | Route clock at `:148` uses `CAPTURED_AT`; identity-preservation checks deliberately exercise stale cache age at `:167`. |
| `test/host-view.test.ts` | Path at `:42`; `world().setState` reads it at `:65` and writes a temporary account file. | `:68` replaces numeric `fetchedAtMs` with `NOW - 60_000`; `pinned` at `:90–92` supplies `NOW` to account routes. |
| `test/every-view-body-matches-its-schema.test.ts` | Copies the fixture to `accountFilePath` at `:183`. | `NOW` and the clock at `:55–60`, ticker clock at `:210`, and system-clock mock at `:264` control the view; the old cache may be withheld, but reset instants are not aged. |
| `test/a-credit-edge-is-ledgered-with-no-reader.test.ts` | Path at `:16`; `world().setState` reads and copies the fixture at `:25–28`. | Slow-lane and GET tests can use real time, but assert credit-state transitions and read purity. Credit state is derived independently of usage-cache freshness. |
| `test/the-capacity-read-cannot-say-which-account-it-measured.test.ts` | Path at `:13`; label read/fixture parse at `:101`; parse at `:141` and label read at `:148`. | Reads account identity. The capacity example at `:154` uses a separate snapshot, not the fixture's reset stamps. |
| `test/the-fleet-cannot-tell-it-has-crossed-into-credits.test.ts` | Path at `:28`; parses at `:70`, `:98`; `readAccountUsageFile(CAPTURED)` at `:86`, `:256`. | Projections/routes use explicit September clocks (`:86`, `:102`, `:117`, `:255`). They test credit availability and preservation across usage states. |

The material source of both ISO strings is the committed captured usage block.
`readAccountUsageFile` passes its windows to `windowOf`
(`src/lib/account-usage.ts:624–627`); `windowOf` copies `resets_at` as `resetsAt`
at `:580–587`, and `deriveAccountUsage` copies the windows at `:340–341`.
The age guard at `:346–353` instead subtracts **numeric** `cacheFetchedAtMs`
from `nowMs`. Credit state is computed before that guard at `:286–297` and
survives an old cache. Do not count that separate numeric timestamp as one of
this file's two ISO occurrences or infer an ISO expiry from it.

### Onboarding expectation

Its single ISO occurrence is `generatedAt`. The producer
`src/lib/onboard/inventory.ts:394–405` obtains the supplied `now` and emits its
ISO string. The loader's `FIXED_NOW` is `2026-07-23T00:00:00.000Z`; the fixture
is an output oracle, not clock input. No staleness decision consumes it.

### Contract fixture: indirect loading and controlled thresholds

This fixture is loaded, despite consumers generally naming the manifest rather
than the fixture path. `contracts/automation-flow-v1.json:18` supplies
`manifest.fixtures`. `scripts/validate-contract-manifest.mjs:314–320` reads the
manifest, resolves that field, then reads/parses the fixture and OpenAPI files.
`openapi/daemon.yaml:58–62` links both manifest and fixture as a compatibility
declaration; it is not itself an engine execution or clock source. The source
and breaking-change suites validate the loaded corpus's shape and compatibility.

The 38 occurrences comprise `createdAt` (1), `expiresAt` (3), `now` (11),
`observedAt` (13), `evaluatedAt` (7), `at` (2), and an expiry instant embedded in
`detail` (1). The engine replay test builds the action and observations from
this corpus, constructs `fixedClock(Date.parse(input.now))` at `:70`, passes it
to both automation engines at `:74–76`, and supplies a date callback derived
from that same `input.now` to reconciliation at `:80`.

These are real threshold comparisons, intentionally exercised: observation age
at `src/lib/automation-action.ts:1013–1019`, action expiry at `:1043–1044`,
external observation freshness at `src/lib/action-reconciliation.ts:229–237`,
and retry authority expiry at `:175`. Ready, stale and expired records are
compared with engine output at `test/contract-manifest-fixtures.test.ts:82`.
The corpus supplies the runtime clock value all the way through these callers;
the wall-clock fallback in reconciliation is not used by this replay.

## Size and implication for scan widening

| Classification | Files | ISO occurrences |
| --- | ---: | ---: |
| threshold-live | 0 | 0 |
| exempt-by-design | 1 | 38 |
| inert | 3 | 22 |
| Total ISO-bearing | 4 | 60 |

**Threshold-live rows: none.** The set of newly discovered wall-clock expiry
risks is empty, so there is no computed calendar date at which these loaded ISO
stamps would make a test go red. This is a consumer trace, not a claim that the
entire test suite has been proved independent of time.

The **false-positive set** for an unconditional “ISO-bearing JSON means an
expiring fixture” scan is **all four mapped files (60 occurrences)**: the three
inert rows plus the controlled contract corpus. Equivalently, filtering these
four candidates down to threshold-live leaves **0 files / 0 occurrences**.
This names both sets explicitly: threshold-live rows are actionable positives,
not false positives. A narrower prospective scanner's exact warning count
depends on its field, loader and exemption rules; no such count is inferred
from the raw ISO count alone.

The current `scripts/expiring-fixture-census.mjs` remains unchanged. It selects
tracked `test/*.test.ts` paths at `:1088`, parses source with SWC at `:294` and
`:412`, and associates aged fields with consumers. Its `.mjs` implementation is
not a JSON reader; the policy JSON subprocess at `:1090` does not load fixture
JSON. Widening file selection alone would neither parse these fixtures as
source nor establish the clock provenance documented here.

## Validation

The existing contract-fixture replay, REST-list and onboarding suites ran
serially: **38 tests passed, 0 failed**. The census selector was called with
the two actual edited paths (its default committed diff cannot see this new,
uncommitted document). Its selected knowledge-gardener suite and the two named
documentation readers, `test/docs-index.test.ts` and
`test/worker/a-harness-commit-that-changes-a-doc-carries-a-fresh-docs-index.test.ts`,
ran serially: **40 tests passed, 0 failed**. The seven account-loader traces
above are static inspection; their suites were not included in these runs.
The regenerated docs index passes `npm run --silent docs-index:check`.
