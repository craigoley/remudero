# Census scan extension: baseline and manifest impact

Measured on 2026-12-28 at `00316984a82dfddd8f9083fadbf2489bf528ea85`.
The locally available `origin/main` was `a71d6b88b90957ccc8526787dd0b1bcf76987937`,
one commit ahead; the measurement inputs below are identical at those two commits.
No live GitHub state or CI duration artifacts were consulted.

The JSON-fixture scan is already installed at this HEAD. Its production producer is
`main` in `scripts/expiring-fixture-census.mjs:1606`: tracked `test/*.test.ts`
paths from Git are unioned with `listJsonFixtureFiles()`'s recursive filesystem
enumeration of `test/fixtures/**/*.json`, then passed to `censusExpiringFixtures`.
Git's pathspec already includes nested test suites. Fixture files and test-suite
paths are different populations: finding another JSON fixture does not create a
test-suite or CI-script row.

A read-only replay of `censusExpiringFixtures` used those production file lists,
`loadDefaultPolicy().values.sweep.staleDays` (14), and a clock pinned to
`2026-12-28T00:00:00Z`: 7,413 TypeScript suites produce 687 stamp/threshold
matches; adding all 61 JSON fixtures produces 693. The six extra matches all
belong to `test/fixtures/rest-pulls-list/pulls-state-closed.json`.
The complete TypeScript `populationByFile` mapping is identical in both runs.
That JSON path was asserted present in both the input list and the measured
output as a positive control. These are scan-population counts, not test timings.

The local history confirms that `60502071e2d8e6b4afeabfd1dfa195dbb1b4b9de`
extended JSON recognition to all aged fields and added
`test/ci/the-expiring-fixture-scan-reads-the-json-fixtures-a-test-loads-not-only-ts-files.test.ts`.
Its diff changes none of the parity baseline, the two duration manifests, or
`scripts/census-precheck.mjs`. JSON enumeration itself predates that commit.
This records the installed scan's row impact for subsequent extensions; it is
not evidence that this measurement preceded the already committed extension.

## ciOnly rows

**No growth is needed. Add: none. Remove: none. Stale: none.**
The baseline has 78 `ciOnly` rows. `listCiRuleSuites` selects 152 suites;
`ciCensusPopulation` adds four extras for 156 distinct members.
`precheckParityVerdict` returns empty `unasked`, `stale`, and `grown` arrays.
`censusParityViolations`, explicitly triggered for `scripts/census-precheck.mjs`
with real file readers and the current population, also returns no violations.

The scan's behavior test, `test/expiring-fixture-census.test.ts`, explicitly
declares `@not-a-rule-suite: tests fixture census behavior.` Its JSON-scan
regression suite is outside `test/rules/`, has no census/ratchet/baseline basename,
and is not rostered. Neither is a member of the rule-suite parity population;
both still belong to the ordinary test population. Their absence from `ciOnly`
and `PRECHECK_PARITY` is therefore not an unasked-census defect.

An extension that introduces a new rule-suite member must supply its pre-push
verdict in `PRECHECK_PARITY`; an unasked member is a defect to model there,
never a row to add to this shrink-only baseline. If precheck starts asking an
existing baselined member, that member's row must leave `ciOnly`.

## ciOnlyScripts rows

**Add: none. Remove: none. Stale: none.**
`ciScriptRatchetPopulation` reads 13 distinct script keys from
`.github/workflows/ci.yml` and `package.json`; three have
`PRECHECK_SCRIPT_PARITY` entries and ten have `ciOnlyScripts` rows.
`scriptRatchetParityVerdict` returns empty `unasked`, `stale`, and `grown` arrays.

The affected scan remains the existing `script:expiring-fixture-census` key
(`scripts/census-precheck-parity-baseline.json:89`). Widening its input does
not introduce another script key or change its CI-only status. The precheck's
`census:near-fixture-crossing` regression proof is not execution of the full
expiring-fixture script, so it does not make this baseline row stale.
If a later change actually runs or models that script before push, its existing
row must be removed and its verdict represented in `PRECHECK_SCRIPT_PARITY`.
A newly discovered script gate needs a modeled/run verdict rather than growth
of `ciOnlyScripts`.

## test-tier-manifest rows

**Required additions: none. Removals: none. Path-stale rows: none.**
The recursive `listTestFiles` reader finds 7,413 suites; the ordinary manifest
has 7,278 rows and `findGhostRows` returns none. Missing rows are permitted:
`tierFiles` uses a missing duration as zero for fast/slow classification;
`weightedDurationMs` uses the measured median for unmeasured allocation weight.
An additional scanned JSON file never needs a duration row of its own.

The existing rows directly associated with this scan are:

| Test-suite path | Recorded duration (ms) | Ordinary tier | Row action |
| --- | ---: | --- | --- |
| `test/expiring-fixture-census.test.ts` | 34000 | slow | Retain |
| `test/ci/the-expiring-fixture-scan-reads-the-json-fixtures-a-test-loads-not-only-ts-files.test.ts` | 390 | fast | Retain |

Both resolve by exact path. These numbers are committed measurements, not new
timings of the wider scan. Changed fixture volume can justify remeasurement of
tests that scan it, but neither changed row identity nor a replacement duration
follows from the number of scanned files. No duration is invented or adopted here.

The recon's separate root-only/recursive comparison is reproducible: filtering
`listCiRuleSuites` to paths directly under `test/` gives 122 suites and 126
members including extras, versus 152/156 recursively. All 30 additional nested
members already have `PRECHECK_PARITY` entries and exact ordinary duration rows
(22 fast, eight slow); neither population has an unasked or stale parity row.
That selector already recurses, so this is a scope control, not the delta of the
JSON-field extension. It requires no manifest additions or removals.

## coverage manifest rows

**Scan-required additions: none. Scan-caused removals or path-stale rows: none.**
The committed coverage manifest has 2,399 rows. Its scan-related evidence is:

| Test-suite path | Recorded instrumented duration (ms) | Row action |
| --- | ---: | --- |
| `test/expiring-fixture-census.test.ts` | 3679 | Retain |
| `test/ci/the-expiring-fixture-scan-reads-the-json-fixtures-a-test-loads-not-only-ts-files.test.ts` | absent | Add only after reviewed instrumented measurement |

The absent row has no unique-basename fallback in the coverage manifest.
All 30 nested members of the separate selector comparison likewise lack
coverage rows and basename fallbacks. These are measurement gaps, not required
seed rows or proof that coverage execution excludes them. The ordinary-manifest
fallback in `withCoverageHangBound` can supply timeout pricing; this report does
not claim to have resolved a live CI coverage ledger or measured shard allocation.

The complete existing ghost-row list from `findGhostRows` is:

- `test/a-merged-fix-is-re-measured-against-its-symptom.test.ts`
- `test/the-census-admission-set-is-derived-not-enumerated.test.ts`
- `test/the-census-roster-is-named-not-numbered.test.ts`

These three rows already name absent paths at the measured HEAD. A wider fixture
scan neither creates them nor makes them valid; they are separate cleanup
candidates, left unchanged by this measurement. No other coverage ghost rows
were found against the full 7,413-suite filesystem population.

## Reproduction and controls

The measured APIs are `listCiRuleSuites` (census-precheck line 2413),
`ciCensusPopulation` (2378), `precheckParityVerdict` (2440),
`censusParityViolations` (2530), `ciScriptRatchetPopulation`, and
`scriptRatchetParityVerdict` (2661). The manifest readers are `listTestFiles`
(test-tier-manifest line 386), `loadManifest` (414), `manifestEntryFor` (453),
`findGhostRows` (508), and `tierFiles` (518).

Run from the repository root with `node --input-type=module`:

```js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as p from './scripts/census-precheck.mjs';
import * as t from './scripts/test-tier-manifest.mjs';
const read = f => readFileSync(f, 'utf8');
const baseline = JSON.parse(read(p.PRECHECK_PARITY_BASELINE));
const rules = p.listCiRuleSuites(process.cwd());
const population = p.ciCensusPopulation(rules);
const scripts = p.ciScriptRatchetPopulation(
  read('.github/workflows/ci.yml'), read('package.json'));
const files = t.listTestFiles(process.cwd());
assert(population.includes('test/clock-signature-census.test.ts'));
assert(scripts.includes('script:expiring-fixture-census'));
const victim = baseline.ciOnly[0];
assert(population.includes(victim));
assert.deepEqual(p.precheckParityVerdict({ population,
  baseline: baseline.ciOnly.filter(f => f !== victim) }).unasked, [victim]);
console.log(p.precheckParityVerdict({ population, baseline: baseline.ciOnly }));
console.log(p.censusParityViolations({ changed: ['scripts/census-precheck.mjs'],
  readHead: read, readBase: read,
  population: extras => p.ciCensusPopulation(rules, extras) }));
console.log(p.scriptRatchetParityVerdict({ population: scripts,
  baseline: baseline.ciOnlyScripts, baseBaseline: baseline.ciOnlyScripts }));
for (const path of ['scripts/test-tier-manifest.json',
  'scripts/test-tier-coverage-manifest.json']) {
  const manifest = t.loadManifest(path);
  const known = 'test/expiring-fixture-census.test.ts';
  assert(t.manifestEntryFor(manifest, known) > 0);
  const ghosts = t.findGhostRows(files, manifest);
  assert(!ghosts.includes(known));
  assert(t.findGhostRows(files.filter(f => f !== known), manifest).includes(known));
  console.log(path, Object.keys(manifest.files).length, ghosts);
  const nested = rules.filter(f => f.slice(5).includes('/'));
  console.log(nested.map(file => ({ file,
    parity: Object.hasOwn(p.PRECHECK_PARITY, file),
    exact: Object.hasOwn(manifest.files, file),
    durationMs: t.manifestEntryFor(manifest, file) ?? null })));
}
```

The known suite/script controls establish that the selectors saw their corpora.
Removing a real `ciOnly` member in memory produces that exact unasked member;
removing a real suite from the manifest comparison's file population produces
that exact ghost. These controls exercise detection without changing baselines.
