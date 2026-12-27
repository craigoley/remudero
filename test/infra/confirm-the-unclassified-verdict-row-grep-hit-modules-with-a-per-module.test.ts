// @source-text-subject: the census is a claim about which src/ lines match a pattern, so the source text is the subject.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MANIFEST_PATH =
  "plan/verdict-row-census.yaml";

const CENSUS_PATTERN = /step === "(verdict|run\.start)"|verdictsByRun|verdictByRun/;

const CLASSES = ["unaffected", "needs-change", "needs-operator"];
const USES = ["state", "join", "lifecycle", "rate", "total", "other"];
const SOURCES = ["s13", "per-module-read"];

/** MASTER-PLAN §13's class and use for the fourteen modules it classified, all under src/lib/. */
const S13: Record<string, [string, string]> = {
  "analytics-breakdowns": ["needs-change", "rate"],
  "analytics-route": ["needs-change", "rate"],
  "analytics-timeseries": ["unaffected", "total"],
  "benchmark-cohort": ["unaffected", "join"],
  "cash-trial": ["needs-change", "total"],
  "cost-anomaly": ["needs-change", "total"],
  digest: ["needs-operator", "total"],
  "dispatch-value": ["needs-change", "rate"],
  "fix-round-economics": ["needs-change", "rate"],
  "knowledge-gaps": ["needs-change", "rate"],
  "knowledge-outcome": ["needs-change", "rate"],
  "mechanical-rulings": ["unaffected", "state"],
  "routing-policy-estimate": ["unaffected", "join"],
  "skill-workshop": ["needs-change", "total"],
};

/** The forty-four hit modules §13 had not classified when this census was filed. */
const UNCLASSIFIED = [
  "src/run-task.ts",
  "src/cli/commands/run-task-verb.ts",
  ...[
    "workstreams-projection-reuse", "work-integrity", "worker-home", "verify-human-release", "usage-telemetry", "trace",
    "task-card", "task-case-file", "sweep", "status", "status-stream-publisher", "routing-experiments",
    "routing-experiment-result", "review", "retro", "repo-dashboard-route", "report-commands", "remedy-effect",
    "refusal-amendment", "reader-agreement", "queue-judge-gardener", "onboarding-golive", "now-view",
    "non-worker-verdict", "luna-build-canary", "lifetime-identity-index", "ledger-day-rows", "ledger-carry", "goals",
    "fix-lane-gardener", "field-trials-flow", "field-trials-controlled-release", "evidence-coverage-gardener",
    "escalation-catalogue", "dispatch-starvation", "dispatch-claim", "daemon", "breaker-release", "board-projection",
    "benchmark-run", "benchmark-aa", "auto-triage",
  ].map((name) => `src/lib/${name}.ts`),
];

interface CensusRow {
  module: string;
  source: string;
  class: string;
  use: string;
  evidence: string[];
  reason: string;
}

function manifest(): { modules: CensusRow[]; outside_census: CensusRow[] } {
  return parseYaml(readFileSync(join(REPO_ROOT, MANIFEST_PATH), "utf8")) as ReturnType<typeof manifest>;
}

/** The rows the census grep governs: exactly its hit set. */
function manifestRows(): CensusRow[] {
  return manifest().modules;
}

/** Those, plus the reads of modules that use verdict rows in a form the grep does not match. */
function allRows(): CensusRow[] {
  return [...manifestRows(), ...manifest().outside_census];
}

/** Every file under src/ with a line matching the census pattern, as `grep -rEl` over src/ lists them. */
function censusHits(): Set<string> {
  const hits = new Set<string>();
  for (const entry of readdirSync(join(REPO_ROOT, "src"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if (readFileSync(path, "utf8").split("\n").some((line) => CENSUS_PATTERN.test(line))) {
      hits.add(relative(REPO_ROOT, path).split(sep).join("/"));
    }
  }
  return hits;
}

test("W1-T17074 criterion 1: manifest rows equal the census grep's src hit set", () => {
  const modules = manifestRows().map((row) => row.module);
  const hits = censusHits();
  assert.ok(hits.has("src/run-task.ts"), "positive control: the walk must see a known census hit");
  assert.deepEqual([...hits].filter((hit) => !modules.includes(hit)).sort(), [],
    `census hits with no row: read each module and classify it in ${MANIFEST_PATH}`);
  assert.deepEqual(modules.filter((module) => !hits.has(module)).sort(), [],
    `rows naming a module the census no longer hits: remove them from ${MANIFEST_PATH}`);
  const all = allRows().map((row) => row.module);
  assert.deepEqual(all.filter((module, i) => all.indexOf(module) !== i), [], "one row per module");
  assert.deepEqual(manifest().outside_census.filter((row) => hits.has(row.module)).map((row) => row.module), [],
    "a module the census hits belongs under modules:");
});

test("W1-T17074 criterion 2: every per-module row quotes a census-matching line from its own module", () => {
  const rows = manifestRows().filter((row) => row.source === "per-module-read");
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.ok(row.evidence.length > 0, `${row.module} quotes no evidence line`);
  }
  for (const row of manifestRows()) {
    const text = readFileSync(join(REPO_ROOT, row.module), "utf8");
    for (const line of row.evidence) {
      assert.match(line, CENSUS_PATTERN, `${row.module} evidence does not match the census pattern: ${line}`);
      assert.ok(text.includes(line), `${row.module} evidence is not in the module: ${line}`);
    }
  }
});

test("W1-T17074 criterion 3: a per-module-read rate or total use is never classed unaffected", () => {
  const counted = allRows().filter((row) => row.source === "per-module-read" && ["rate", "total"].includes(row.use));
  assert.ok(counted.length > 0);
  assert.deepEqual(counted.filter((row) => row.class === "unaffected").map((row) => row.module), []);
});

test("W1-T17074 criterion 4: the fourteen s13 rows keep their §13 class and the forty-four carry per-module-read rows", () => {
  const rows = new Map(allRows().map((row) => [row.module, row]));
  const s13Rows = [...rows.values()].filter((row) => row.source === "s13");
  assert.deepEqual(
    Object.fromEntries(s13Rows.map((row) => [row.module, [row.class, row.use]])),
    Object.fromEntries(Object.entries(S13).map(([name, held]) => [`src/lib/${name}.ts`, held])),
  );
  // A deleted module has nothing left to read; every other one of the forty-four carries its read.
  assert.deepEqual(UNCLASSIFIED.filter((module) =>
    existsSync(join(REPO_ROOT, module)) && rows.get(module)?.source !== "per-module-read"), []);
  for (const row of manifest().outside_census) {
    const text = readFileSync(join(REPO_ROOT, row.module), "utf8");
    assert.ok(row.evidence.some((line) => line.includes('"verdict')), `${row.module} quotes no verdict read`);
    for (const line of row.evidence) assert.ok(text.includes(line), `${row.module} evidence is not in the module: ${line}`);
  }
});

test("W1-T17074 criterion 5: every row has a closed-set class, a closed-set use and a non-empty reason", () => {
  const rows = allRows();
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.ok(SOURCES.includes(row.source), `${row.module} source: ${row.source}`);
    assert.ok(CLASSES.includes(row.class), `${row.module} class: ${row.class}`);
    assert.ok(USES.includes(row.use), `${row.module} use: ${row.use}`);
    assert.ok(Array.isArray(row.evidence), `${row.module} evidence must be a list`);
    assert.ok(typeof row.reason === "string" && row.reason.trim() !== "", `${row.module} has no reason`);
  }
});
