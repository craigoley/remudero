import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenCheckout } from "#src/lib/gardener.js";
import { machineShardFilingRefusal } from "#src/lib/machine-filing.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { scoutGardenSpec } from "#src/lib/scout-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.UTC(2026, 11, 25, 12);
const HOUR = 3_600_000;
const STEP = "coverage_improvement.refused";
const PLAIN = "scout-coverage-improvement-refused";
const OWN = `${PLAIN}-w1-t9001`;

/** The record one pass writes for each step, over a checkout with `tests` and a plan whose old records name `claimed`. */
function filed(t: TestContext, { tests = [], claimed = [], steps = [STEP] }: { tests?: string[]; claimed?: string[]; steps?: string[] }) {
  const { dir: root } = ownedFixtureDir(t, "scout-test-names");
  for (const path of [...tests, "src/lib/widget.ts"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "export {};\n");
  }
  const old = claimed.map((path, i) => ({ id: `W1-T${i + 1}`, title: "an older fix", repo: "remudero", status: "queued", priority: 1, files: [path], depends_on: [], acceptance: [] }) as unknown as Task);
  const rows = steps.flatMap((step) => [120, 5].map((hours) => ({ step, file: "src/lib/widget.ts", ts: new Date(NOW - hours * HOUR).toISOString() })));
  const clock = fixedClock(NOW);
  let next = 9001;
  const spec = scoutGardenSpec({ repoRoot: root, stateDir: root, clock, log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
    clock, plan: () => ({ open: old, all: old, shards: new Map() }), mergedTasks: () => new Map(), mergedLastDay: () => 5, pricedSteps: () => new Set(),
    fileExists: () => true, mintTaskId: () => `W1-T${next++}`,
    ledger: (since, only) => rows.filter((row) => row.ts >= since && (only === undefined || only.includes(row.step))),
  });
  const ws: GardenCheckout = { root, branch: "scout-names", land: () => { throw new Error("unexpected landing"); }, dispose: () => {} };
  const landed = spec.apply(ws, { actions: spec.candidates(spec.inventory(), () => 0), acting: ["file-uncovered-symptom"] }, {});
  return (landed?.paths ?? []).map((path) => {
    const text = readFileSync(join(root, path), "utf8");
    const refused = machineShardFilingRefusal(text, path, { pathExists: (file) => file === "src/lib/widget.ts" });
    assert.equal(refused, undefined, "the record passes the filing lint under its own name");
    const task = loadPlanFromYaml(text, path).tasks[0]!;
    const testPath = task.files!.at(-1)!;
    assert.ok(task.acceptance!.every((a) => a.proof.endsWith(` in ${testPath}`)), "the proofs name the same test");
    return [basename(path, ".yaml"), basename(testPath, ".test.ts")];
  });
}

test("a second filing of a step gets a test name that main doesn't have", (t) => {
  assert.deepEqual(filed(t, { tests: [`test/${PLAIN}.test.ts`] }), [[`W1-T9001-${OWN}`, OWN]], "main has the name in another folder");
});

test("a filing never takes a test name that a task record has claimed", (t) => {
  assert.deepEqual(filed(t, { claimed: [`test/ci/coverage/${PLAIN}.test.ts`] }), [[`W1-T9001-${OWN}`, OWN]]);
});

test("two steps that shorten to one name get two test names in one pass", (t) => {
  assert.deepEqual(filed(t, { steps: ["widget.sync_failed", "widget_sync.failed"] }).map(([, name]) => name).sort(),
    ["scout-widget-sync-failed", "scout-widget-sync-failed-w1-t9002"]);
});

test("a first filing keeps the plain name", (t) => {
  assert.deepEqual(filed(t, { tests: [`test/${PLAIN}-other.test.ts`, `test/helpers/${PLAIN}.ts`], claimed: ["test/ci/another.test.ts"] }), [[`W1-T9001-${PLAIN}`, PLAIN]]);
});
