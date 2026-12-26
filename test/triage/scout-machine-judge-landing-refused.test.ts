// W1-T19111. machine_judge.landing_refused recurred because the judge landed records that declare a file nothing
// holds: the plan-PR preflight refused one by name and every ruling in the landing was lost with it. The checkout's
// land answer stands in for the preflight here.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenCheckout, GardenLandResult } from "#src/lib/gardener.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { readOperatorReleaseRecords, renderRuledShard, runMachineFilingJudge } from "#src/lib/machine-filing-judge.js";
import { loadPlan, loadPlanFromYaml, parseTasksFromYaml } from "#src/lib/plan.js";
import { taskRulingPin } from "#src/lib/task-linter.js";
import { makeTempDir } from "#src/lib/tmp.js";

const DOC = "docs/ci-friction-remedies.md";
const GOOD = "W1-T9701";
const BAD = "W1-T9702";
const MISSING = "docs/recon/never-written.md";
const PR = "https://github.com/acme/remudero/pull/97";
const CLOCK = fixedClock(Date.parse("2026-12-26T00:30:00Z"));
const shardOf = (id: string) => `plan/tasks.d/${id}-x.yaml`;

function shard(id: string, file = DOC): string {
  return [
    `- id: ${id}`, `  title: "record the remedy for ${id}"`, "  repo: remudero", "  depends_on: []", "  type: implement",
    ...machineShardHeaderLines([file]), `  origin: "ci-friction:${id}"`, "  files:", `    - ${file}`, "  acceptance:",
    `    - claim: "the remedy for ${id} is recorded"`, `      proof: "grep: ${id} in ${file}"`, "",
  ].join("\n");
}

const refusal = (id: string) => ({ path: shardOf(id), reason: `the plan-PR preflight refused ${id}`, task_ids: [id] });

/** GOOD and BAD, both due for a ruling; BAD declares `badFile`. `answer` is what a landing came back with. */
function world(badFile: string, answer: (carried: string[]) => GardenLandResult) {
  const plan = makeTempDir("w1-t19111-plan");
  const stateDir = makeTempDir("w1-t19111-state");
  mkdirSync(join(plan, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(plan, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(plan, shardOf(GOOD)), shard(GOOD));
  writeFileSync(join(plan, shardOf(BAD)), shard(BAD, badFile));
  const lands: string[][] = [];
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const pass = () => runMachineFilingJudge({
    stateDir,
    plan: () => loadPlan(join(plan, "plan", "tasks.yaml")),
    riskJudge: async () => ({ verdict: "low", confidence: 0.95, reasons: ["a docs remedy for a measured gate cost"] }),
    openWorkspace: (): GardenCheckout => {
      const root = makeTempDir("w1-t19111-landing");
      cpSync(join(plan, "plan"), join(root, "plan"), { recursive: true });
      mkdirSync(join(root, "docs"));
      writeFileSync(join(root, "package.json"), "{}\n");
      writeFileSync(join(root, DOC), "# remedies\n");
      return {
        root,
        land: ({ paths }) => {
          const carried = paths.map((p) => /(W1-T\d+)-/.exec(p)![1]!).sort();
          lands.push(carried);
          return answer(carried) as string | undefined;
        },
        dispose: () => {},
      };
    },
    prState: () => "open",
    operatorReleases: () => readOperatorReleaseRecords(stateDir),
    stageProposal: () => {},
    log: (step, extra = {}) => void rows.push({ ...extra, step }),
    clock: CLOCK,
  });
  const step = (name: string) => rows.filter((r) => r.step === name);
  return { pass, lands, step };
}

/** The preflight's own answer: it names a landed record whose declared file nothing holds. */
const preflight = (carried: string[]): GardenLandResult => (carried.includes(BAD) ? { refused: [refusal(BAD)] } : PR);

test("W1-T19111: machine_judge.landing_refused no longer recurs", async () => {
  const w = world(MISSING, preflight);
  const report = await w.pass();
  assert.deepEqual(w.lands, [[GOOD]], "the record the preflight would refuse is not offered to it");
  assert.equal(report.prUrl, PR);
  assert.deepEqual(report.proceeded, [GOOD]);
  assert.deepEqual(report.refused, [BAD]);
  assert.deepEqual(w.step("machine_judge.landing_refused"), []);
  assert.deepEqual(w.step("machine_judge.landed").map((r) => r.ids), [[GOOD]]);
  const refused = w.step("machine_judge.refused");
  assert.deepEqual(refused.map((r) => r.task_id), [BAD]);
  assert.match(String(refused[0]!.reason), /docs\/recon\/never-written\.md/);
});

test("W1-T19111: the symptom is still recorded when its failure occurs", async () => {
  const unnamed = world(DOC, () => undefined);
  await unnamed.pass();
  assert.deepEqual(unnamed.step("machine_judge.landing_refused").map((r) => [r.ids, r.held]), [[[GOOD, BAD], []]]);

  const named = world(DOC, preflight);
  await named.pass();
  assert.deepEqual(named.step("machine_judge.landing_refused").map((r) => [r.ids, r.held]), [[[GOOD], [BAD]]]);

  const besideHeld = world(MISSING, () => undefined);
  await besideHeld.pass();
  assert.deepEqual(besideHeld.step("machine_judge.landing_refused").map((r) => r.ids), [[GOOD]]);
});

test("W1-T19111: a missing path under a named new-path approval is left to lint-plan", () => {
  const text = shard(BAD, MISSING).replace("  files:", '  new_path_approval_ref: "approval-1"\n  files:');
  const task = parseTasksFromYaml(text, "s.yaml")[0]!;
  const out = renderRuledShard(
    text, "s.yaml", taskRulingPin({ ...task, verify: "auto" }),
    { verdict: "low", confidence: 0.95, reasons: ["docs only"], action: "proceed", judgedAt: CLOCK.iso() },
    new Set<string>(),
    { plan: loadPlanFromYaml(text, "s.yaml"), isMerged: () => false, pathExists: (p) => p === "package.json" },
  );
  assert.ok("contents" in out, JSON.stringify(out));
});
