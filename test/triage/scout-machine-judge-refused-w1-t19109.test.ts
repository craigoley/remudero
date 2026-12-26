/**
 * W1-T19109: the plan-PR preflight refused a rule 3 release the judge had rendered (W1-T18298, 2026-12-23). The
 * judge's admission check excused a declared path that exists nowhere, because the parked record already carried that
 * reason; lint-plan excuses none. The release row was written before the refusal, so the record stayed released.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { runMachineFilingJudge, type MachineJudgePorts } from "#src/lib/machine-filing-judge.js";
import { loadPlan, machineFilingAdmissionViolations } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = 1790800000000;
const PRESENT = "docs/present.md";
const MISSING = "docs/recon/not-written-yet.md";
const UNLANDABLE = "W1-T9801";
const SOUND = "W1-T9802";
const path = (id: string): string => `plan/tasks.d/${id}-record.yaml`;

/** A parked scout record: its last file is the new test its shape admits, so `file` is the one path judged. */
function shard(id: string, file: string): string {
  const files = [file, `test/triage/scout-${id.toLowerCase()}.test.ts`];
  return [
    `- id: ${id}`, '  title: "stop the recurring failure"', "  repo: remudero", "  depends_on: []", "  type: implement",
    ...machineShardHeaderLines(files), `  origin: scout:${id}.failed`, "  files:", ...files.map((f) => `    - ${f}`),
    "  acceptance:", "    - claim: the failure stops", `      proof: 'grep: stop in ${file}'`, "",
  ].join("\n");
}

/** Two records rule 3 releases, landed through a workspace that judges admission as lint-plan does: all of it. */
async function pass(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}judge-refused-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, PRESENT), "stop\n");
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(root, path(UNLANDABLE)), shard(UNLANDABLE, MISSING));
  writeFileSync(join(root, path(SOUND)), shard(SOUND, PRESENT));
  const readPlan = () => loadPlan(join(root, "plan", "tasks.yaml"));

  const logs: { step: string; extra?: Record<string, unknown> }[] = [];
  const landed: string[] = [];
  const released: string[] = [];
  const ports: MachineJudgePorts = {
    stateDir: root,
    plan: readPlan,
    riskJudge: async () => assert.fail("a rule decides these records, so no model is asked"),
    mechanical: {
      read: () => ({ symptom: () => ({ count: 6, windowMs: 604_800_000, lastSeen: fixedClock(NOW).iso() }), declined: () => false }),
      release: (task) => (released.push(task.id), { code: 0, message: "released", released: true }),
    },
    openWorkspace: async () => ({
      root,
      land: async ({ paths }: { paths: string[] }) => {
        landed.push(...paths);
        const plan = readPlan();
        const refused = plan.tasks.filter((task) => paths.includes(path(task.id)) && machineFilingAdmissionViolations(task, {
          plan, releasedIds: new Set(), pathExists: (f) => f === PRESENT,
        }).length > 0).map((task) => ({ path: path(task.id), reason: `the plan-PR preflight refused ${task.id}` }));
        return refused.length === 0 ? "https://github.test/pull/1" : { opened: undefined, refused };
      },
      dispose: async () => undefined,
    }),
    stageProposal: () => undefined,
    log: (step, extra) => void logs.push({ step, extra }),
    clock: fixedClock(NOW),
  };
  const report = await runMachineFilingJudge(ports);
  const refusals = logs.filter((l) => l.step === "machine_judge.refused").map((l) => l.extra!);
  return { root, report, landed, released, refusals };
}

// Scope: the recurrence this covers is the landing preflight refusing a rule 3 release.
test("W1-T19109: machine_judge.refused no longer recurs", async (t) => {
  const f = await pass(t);
  assert.deepEqual(f.refusals.filter((r) => r.by_preflight === true), []);
  assert.deepEqual(f.released, [SOUND], "no release row for a rewrite that cannot land");
  assert.deepEqual(f.landed, [path(SOUND)]);
  assert.equal(f.report.prUrl, "https://github.test/pull/1", "the sound record lands in the same pass");
  assert.equal(readFileSync(join(f.root, path(UNLANDABLE)), "utf8"), shard(UNLANDABLE, MISSING));
});

test("W1-T19109: the symptom is still recorded when its failure occurs", async (t) => {
  const f = await pass(t);
  assert.deepEqual(f.report.refused, [UNLANDABLE]);
  assert.equal(f.refusals.length, 1);
  assert.equal(f.refusals[0]!.task_id, UNLANDABLE);
  assert.match(String(f.refusals[0]!.reason), /admission refuses it .*exist in neither.*not-written-yet\.md/);
});
