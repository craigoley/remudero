/**
 * W1-T17635: with a named ops destination, the production machine judge rules on an ops-only record again and lands its
 * rewrite through the ops workspace (W1-T14656's path). W1-T15246 held every ops-only record out of judgement; since core's
 * catalog closed (W1-T14343) every machine filing lands in ops, so from 2026-12-11 no gardener remedy was judged, released
 * or dispatched. Without a named destination there is no ops checkout to land in, and the record is still held.
 *
 * Fixtures are real where they can be: the public plan is read by the production port from a cloned origin's main, the
 * ops snapshot has the shape the pinned reader answers (each record labelled `tasks.d/<file>`), and the ops workspace is a
 * directory copy of the ops checkout, which is what a garden worktree is to the judge.
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { runMachineFilingJudge, type MachineJudgePorts } from "#src/lib/machine-filing-judge.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { loadPlanFromYaml, type Plan } from "#src/lib/plan.js";
import type { RiskJudgeInput, RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { productionMachineFilingJudgePorts } from "#test/helpers/run-task-machine-judge-ports-seam.js";

const CLOCK = fixedClock(1791000000000);
const FILE = "docs/ci-friction-remedies.md";
const OPS_REPO = "fixture-private/ops-catalog";
const PUBLIC_ID = "W1-T966301", OPS_ID = "W1-T966302";

/** A machine-filed `verify: human` record no judge has ruled on: the machine-filing judge's to route. */
const record = (id: string): string => [
  `- id: ${id}`, `  title: ${JSON.stringify(`record the remedy for ${id}`)}`, "  repo: remudero", "  depends_on: []", "  type: implement",
  ...machineShardHeaderLines([FILE]), `  origin: ${JSON.stringify(`ci-friction:${id}`)}`,
  "  files:", `    - ${FILE}`, "  acceptance:", `    - claim: "the remedy for ${id} is recorded"`, `      proof: "grep: ${id} in ${FILE}"`, "",
].join("\n");

const opsPlan = (): Plan => {
  const base = loadPlanFromYaml(record(OPS_ID), "fixture");
  const tasks = base.tasks.map(task => ({ ...task, sourcePath: `tasks.d/${task.id}.yaml` }));
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
};
const okSnapshot = (): OpsCatalogSnapshot => ({
  outcome: "ok", plan: opsPlan(), counts: { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 },
});

/** The fleet shape: `<root>/state` names the ops destination (or not), whose checkout is `<root>/repos/<name>`. */
async function fixture(t: TestContext, named: boolean) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}machine-judge-ops-again-`));
  const { clone } = originWithClone(join(root, "clone"), { scope: t, seed: { "plan/tasks.yaml": "[]\n", [`plan/tasks.d/${PUBLIC_ID}.yaml`]: record(PUBLIC_ID) } });
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const opsDir = join(root, "repos", "ops-catalog");
  mkdirSync(join(opsDir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(opsDir, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(opsDir, "plan", "tasks.d", `${OPS_ID}.yaml`), record(OPS_ID));
  if (named) writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPO, kinds: ["task"] }));
  const ports = productionMachineFilingJudgePorts({ repoRoot: clone.dir, stateDir, worktreesRoot: join(root, "wt"), owner: "acme", repo: "remudero",
    log: () => undefined, mainFailures: () => [], opsSnapshot: okSnapshot });
  return { root, stateDir, opsDir, clone, ports };
}

test("W1-T17635 criterion 1: with a named destination an ops-only record is anchored in the ops checkout and is not held", async t => {
  const fx = await fixture(t, true);
  const plan = await fx.ports.plan();
  assert.deepEqual(plan.tasks.map(task => task.id).sort(), [PUBLIC_ID, OPS_ID].sort(), "positive control: the composed plan holds both records");
  assert.equal(plan.byId.get(OPS_ID)!.sourcePath, join(fx.opsDir, "plan", "tasks.d", `${OPS_ID}.yaml`), "THE CLAIM: anchored in the ops checkout");
  assert.deepEqual([...fx.ports.opsHeld!()], [], "no ops-only record is held");
  assert.deepEqual([...fx.ports.ops!().ids], [OPS_ID], "the ops record is named, so its rewrite lands in the ops repository");
});

test("W1-T17635 criterion 2: the judge rules on an ops-only record and lands its rewrite through the ops workspace", async t => {
  const fx = await fixture(t, true);
  const judged: string[] = [], landed: string[][] = [];
  let opsOpened = 0;
  const ports: MachineJudgePorts = {
    stateDir: fx.stateDir, plan: () => fx.ports.plan(), ops: () => fx.ports.ops!(), opsHeld: () => fx.ports.opsHeld!(), codeRoot: fx.clone.dir,
    riskJudge: async (input: RiskJudgeInput): Promise<RiskJudgeVerdict> => {
      judged.push(input.planContext.taskId ?? "");
      return { verdict: "low", confidence: 0.95, reasons: ["a docs remedy"] };
    },
    isMerged: () => false, stageProposal: () => undefined, log: () => undefined, clock: CLOCK,
    // Core's catalog is closed, so the public record is already ruled on: a public landing is not this pass's work.
    openWorkspace: async () => { throw new Error("no public rewrite is due in this fixture"); },
    openOpsWorkspace: async () => {
      opsOpened++;
      const root = join(fx.root, `ops-ws-${opsOpened}`);
      cpSync(fx.opsDir, root, { recursive: true });
      return { root, branch: "ops-ws", land: async (landing: { paths: string[] }) => { landed.push(landing.paths); return "https://github.com/fixture-private/ops-catalog/pull/1"; }, dispose: async () => undefined };
    },
    prState: () => "merged",
  };
  // The public record carries a current ruling, as every record in the closed public catalog does.
  const plan = await fx.ports.plan();
  const pub = plan.byId.get(PUBLIC_ID)!;
  const wrapped: MachineJudgePorts = { ...ports, plan: async () => {
    const p = await fx.ports.plan();
    const tasks = p.tasks.filter(task => task.id !== pub.id);
    return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
  } };
  const report = await runMachineFilingJudge(wrapped);
  assert.deepEqual(judged, [OPS_ID], "THE CLAIM: the ops-only record reaches the risk judge");
  assert.deepEqual(report.proceeded, [OPS_ID]);
  assert.equal(report.opsHeld, undefined, "nothing is held");
  assert.deepEqual(landed, [[`plan/tasks.d/${OPS_ID}.yaml`]], "it lands in the ops workspace under its own path");
  assert.match(readFileSync(join(fx.root, "ops-ws-1", "plan", "tasks.d", `${OPS_ID}.yaml`), "utf8"), /^ {2}verify: auto$/m, "released to verify: auto in the ops tree");
  assert.equal(readFileSync(join(fx.opsDir, "plan", "tasks.d", `${OPS_ID}.yaml`), "utf8"), record(OPS_ID), "the checkout itself is not written");
});

test("W1-T17635 criterion 3: invariant:no-checkout-still-held — without a named destination an ops-only record is held as before", async t => {
  const fx = await fixture(t, false);
  const plan = await fx.ports.plan();
  assert.equal(plan.byId.has(OPS_ID), true, "positive control: the ops record is in the composed plan");
  assert.equal("sourcePath" in plan.byId.get(OPS_ID)!, false, "it carries no sourcePath");
  assert.deepEqual([...fx.ports.opsHeld!()], [OPS_ID], "THE CLAIM: it is held");
  assert.deepEqual([...fx.ports.ops!().ids], [], "and never named for an ops landing");
});
