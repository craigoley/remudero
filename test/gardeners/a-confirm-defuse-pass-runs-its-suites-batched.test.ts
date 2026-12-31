import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock, systemClock } from "#src/lib/clock.js";
import { gateGardenSpec, loadGateProbes, DEFUSE_CONTROL_SHIFT_DAYS, type GateDefuseSources, type ShiftedSuiteResult } from "#src/lib/gate-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const probes = await loadGateProbes(REPO_ROOT);
const now = systemClock.now();
const files = ["test/a-bomb.test.ts", "test/b-inert.test.ts", "test/c-red.test.ts", "test/d-error.test.ts", "test/e-later.test.ts"];
function fixture(t: TestContext) {
  const repo = gitRepo({ scope: t });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put("plan/tasks.yaml", "[]\n");
  put("scripts/source-size-baseline.json", "{}\n");
  put("scripts/comment-load-baseline.json", "{}\n");
  put("scripts/learnings-budget-baseline.json", '{"measuredChars":0,"measuredActiveEntries":0}\n');
  put(".github/workflows/ci-gate.yml", "jobs:\n  ci-gate:\n    env:\n      REQUIRED: '[]'\n      ADVISORY: '[]'\n");
  for (const file of files) put(file, `// ${file}\nconst row = { updated_at: "${new Date(now - (file.includes("later") ? 25 : 27) * 86_400_000).toISOString()}" };\n`);
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed confirm suites");
  mkdirSync(join(repo.dir, "state"));
  for (const kind of ["tighten", "refresh", "demote", "false-positive", "compress", "headroom"]) put(`state/GATE_OFF-${kind}`, "");
  const rows: unknown[] = [];
  const deps = { repoRoot: repo.dir, stateDir: join(repo.dir, "state"), clock: fixedClock(now), seed: 1,
    log: (step: string, extra?: unknown) => { if (step === "gate_garden.defuse_unconfirmed") rows.push(extra); },
    openWorkspace: () => { throw new Error("inventory only"); } };
  const inventory = (sources: GateDefuseSources) => gateGardenSpec(deps, probes, {
    thresholdDays: 30, openOrigins: () => [], ...sources,
  }).inventory().candidates.filter(a => a.class === "defuse");
  return { inventory, rows };
}
function answer(file: string, days: number): boolean {
  if (file.includes("error")) throw new Error("runner unavailable");
  return !file.includes("red") && (days === DEFUSE_CONTROL_SHIFT_DAYS || file.includes("inert"));
}
function batched(calls: Array<[readonly string[], number]>): NonNullable<GateDefuseSources["runSuites"]> {
  return (names, days) => {
    calls.push([names, days]);
    return new Map(names.map((file): [string, ShiftedSuiteResult] => {
      try { return [file, { passed: answer(file, days), tests: 1, pass: 0 }]; }
      catch (error) { return [file, { error: error as Error }]; }
    }));
  };
}
test("W1-T14590: a confirm pass runs one batch per clock offset", t => {
  const g = fixture(t);
  const calls: Array<[readonly string[], number]> = [];
  g.inventory({ runSuites: batched(calls) });
  assert.deepEqual(calls, [[files, DEFUSE_CONTROL_SHIFT_DAYS], [[files[0], files[1]], 4], [[files[4]], 6]]);
  calls.length = 0;
  g.inventory({ runSuites: batched(calls) });
  assert.deepEqual(calls, [[[files[3]], DEFUSE_CONTROL_SHIFT_DAYS]], "only unmeasured errors retry");
});
test("W1-T14590: batched confirm verdicts equal the serial ones", t => {
  const serial = fixture(t);
  const batch = fixture(t);
  const calls: Array<[readonly string[], number]> = [];
  const expected = serial.inventory({ runSuite: answer });
  const actual = batch.inventory({ runSuites: batched(calls) });
  assert.equal(calls.length, 3, "verdicts came from grouped runs");
  assert.deepEqual(actual, expected);
  assert.deepEqual(batch.rows, serial.rows);
  assert.deepEqual(actual.map(a => [a.file, a.edit.kind === "defuse" && a.edit.controlFailed]), [[files[0], undefined], [files[2], true], [files[4], undefined]]);
});
