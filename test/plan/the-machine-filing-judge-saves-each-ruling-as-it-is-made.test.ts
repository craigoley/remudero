/**
 * W1-T17676: the machine-filing judge saves each ruling to its state file as it is made, so a pass that a daemon
 * handoff ends before landing loses none of them, and the next pass reuses them instead of asking the risk judge again.
 * On 2026-12-21 two passes of about 11 minutes died at the 15:42Z and 16:37Z handoffs with 75 rulings made and none saved:
 * the state file is written only after the whole judging loop.
 *
 * The handoff is modelled by ending the pass: criterion 1 at its landing, criterion 2 inside its judging loop.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { MACHINE_JUDGE_STATE_FILE, runMachineFilingJudge, type MachineJudgePorts } from "#src/lib/machine-filing-judge.js";
import { loadPlanFromYaml, type Plan } from "#src/lib/plan.js";
import type { RiskJudgeInput, RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const CLOCK = fixedClock(1791100000000);
const FILE = "docs/ci-friction-remedies.md";
const FIRST = "W1-T966401", SECOND = "W1-T966402";

/** A machine-filed `verify: human` record no judge has ruled on: the machine-filing judge's to route. */
const record = (id: string): string => [
  `- id: ${id}`, `  title: ${JSON.stringify(`record the remedy for ${id}`)}`, "  repo: remudero", "  depends_on: []", "  type: implement",
  ...machineShardHeaderLines([FILE]), `  origin: ${JSON.stringify(`ci-friction:${id}`)}`,
  "  files:", `    - ${FILE}`, "  acceptance:", `    - claim: "the remedy for ${id} is recorded"`, `      proof: "grep: ${id} in ${FILE}"`, "",
].join("\n");

function world() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}machine-judge-saves-`));
  const checkout = join(root, "checkout"), stateDir = join(root, "state");
  mkdirSync(join(checkout, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(checkout, "docs"), { recursive: true });
  mkdirSync(stateDir);
  writeFileSync(join(checkout, FILE), "remedies\n");
  for (const id of [FIRST, SECOND]) writeFileSync(join(checkout, "plan", "tasks.d", `${id}.yaml`), record(id));
  const base = loadPlanFromYaml([record(FIRST), record(SECOND)].join("\n"), "fixture");
  const tasks = base.tasks.map(task => ({ ...task, sourcePath: join(checkout, "plan", "tasks.d", `${task.id}.yaml`) }));
  const plan: Plan = { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
  return { root, checkout, stateDir, plan };
}

const savedRulings = (stateDir: string): string[] => {
  const path = join(stateDir, MACHINE_JUDGE_STATE_FILE);
  return existsSync(path) ? Object.keys((JSON.parse(readFileSync(path, "utf8")) as { rulings?: Record<string, unknown> }).rulings ?? {}).sort() : [];
};

function ports(fx: ReturnType<typeof world>, onJudge: (id: string) => void, openWorkspace: MachineJudgePorts["openWorkspace"]): MachineJudgePorts {
  return {
    stateDir: fx.stateDir, plan: () => fx.plan, isMerged: () => false, stageProposal: () => undefined, log: () => undefined, clock: CLOCK,
    riskJudge: async (input: RiskJudgeInput): Promise<RiskJudgeVerdict> => {
      onJudge(input.planContext.taskId ?? "");
      return { verdict: "low", confidence: 0.95, reasons: ["a docs remedy"] };
    },
    openWorkspace, prState: () => "merged",
  };
}

test("W1-T17676 criterion 1: each ruling is in the judge's state file before the next record is judged", async () => {
  const fx = world();
  const onDiskWhenJudged = new Map<string, string[]>();
  const handoff = async (): Promise<never> => { throw new Error("handoff: the pass ends before landing"); };
  await assert.rejects(runMachineFilingJudge(ports(fx, id => void onDiskWhenJudged.set(id, savedRulings(fx.stateDir)), handoff)), /handoff/,
    "positive control: the pass dies before it lands");
  assert.deepEqual([...onDiskWhenJudged.keys()].sort(), [FIRST, SECOND].sort(), "positive control: both records were judged");
  const [earlier, later] = [...onDiskWhenJudged.keys()];
  assert.deepEqual(onDiskWhenJudged.get(earlier!), [], "nothing is saved before the first ruling");
  assert.deepEqual(onDiskWhenJudged.get(later!), [earlier!], "THE CLAIM: the first ruling is on disk while the second is judged");
  assert.deepEqual(savedRulings(fx.stateDir), [FIRST, SECOND].sort(), "both rulings survive the pass that died");
});

test("W1-T17676 criterion 2: the pass after a handoff reuses the saved rulings, asks the risk judge nothing, and lands them", async () => {
  const fx = world();
  // The handoff ends the pass mid-loop, right after its last ruling is made: before the loop's end and before landing.
  const noWorkspace = async (): Promise<never> => { throw new Error("no landing is reached in the pass that dies"); };
  let rulings = 0;
  const dying: MachineJudgePorts = { ...ports(fx, () => undefined, noWorkspace), log: step => {
    if (step === "machine_judge.ruled" && ++rulings === 2) throw new Error("handoff: the daemon ends the pass");
  } };
  await assert.rejects(runMachineFilingJudge(dying), /handoff/, "positive control: the pass dies inside its judging loop");

  const asked: string[] = [], landed: string[][] = [];
  const workspace: MachineJudgePorts["openWorkspace"] = async () => {
    const root = mkdtempSync(join(fx.root, "ws-"));
    mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, FILE), "remedies\n");
    for (const id of [FIRST, SECOND]) writeFileSync(join(root, "plan", "tasks.d", `${id}.yaml`), record(id));
    return { root, branch: "ws", land: async (landing: { paths: string[] }) => { landed.push(landing.paths); return "https://github.com/acme/remudero/pull/1"; }, dispose: async () => undefined };
  };
  const report = await runMachineFilingJudge(ports(fx, id => void asked.push(id), workspace));
  assert.deepEqual(asked, [], "THE CLAIM: no record is judged again");
  assert.deepEqual(report.proceeded.sort(), [FIRST, SECOND].sort(), "both saved rulings are released");
  assert.deepEqual(landed.map(paths => [...paths].sort()), [[`plan/tasks.d/${FIRST}.yaml`, `plan/tasks.d/${SECOND}.yaml`]], "and land in one PR");
});
