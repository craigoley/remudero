/**
 * W1-T15246: the machine judge's plan is the dispatch composition's plan, and an ops-only record in it is held:
 * never a candidate, never sent to the risk judge, never landed, and carrying no sourcePath to derive a root from.
 * With an absent, stale, refused or malformed ops snapshot the plan is the public plan and one refusal row says why.
 *
 * Fixtures are real where they can be: the public plan is read by the production port from a cloned origin's main,
 * and the ops snapshot is the shape the pinned reader answers (each record labelled `tasks.d/<file>`).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { machineJudgeComposedPlan, runMachineFilingJudge, type MachineJudgePorts } from "#src/lib/machine-filing-judge.js";
import type { OpsCatalogOutcome, OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { loadPlanFromYaml, parseTasksFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { composeSecondaryPlan } from "#src/lib/task-lookup.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { RiskJudgeInput, RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { productionMachineFilingJudgePorts } from "#test/helpers/run-task-machine-judge-ports-seam.js";

const CLOCK = fixedClock(1790900000000);
const FILE = "docs/ci-friction-remedies.md";
const PUBLIC_ID = "W1-T965701", OTHER_PUBLIC = "W1-T965702", OPS_ID = "W1-T965703", OPS_TWO = "W1-T965704";

/** A machine-filed `verify: human` record no judge has ruled on: the machine-filing judge's to route. */
const record = (id: string, extra: string[] = []): string => [
  `- id: ${id}`, `  title: ${JSON.stringify(`record the remedy for ${id}`)}`, "  repo: remudero", "  depends_on: []", "  type: implement",
  ...machineShardHeaderLines([FILE]), `  origin: ${JSON.stringify(`ci-friction:${id}`)}`,
  "  files:", `    - ${FILE}`, ...extra, "  acceptance:", `    - claim: "the remedy for ${id} is recorded"`, `      proof: "grep: ${id} in ${FILE}"`, "",
].join("\n");

const planOf = (texts: string[], label: (id: string) => string): Plan => {
  const base = loadPlanFromYaml(texts.length === 0 ? "[]\n" : texts.join("\n"), "fixture");
  const tasks = base.tasks.map(task => ({ ...task, sourcePath: label(task.id) }));
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
};
const publicPlan = (ids: string[]): Plan => planOf(ids.map(id => record(id)), id => `/checkout/plan/tasks.d/${id}.yaml`);
const opsPlan = (ids: string[]): Plan => planOf(ids.map(id => record(id)), id => `tasks.d/${id}.yaml`);
const snapshot = (outcome: OpsCatalogOutcome, plan?: Plan): OpsCatalogSnapshot => ({
  outcome, ...(plan === undefined ? {} : { plan }),
  counts: { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 },
});
const ids = (tasks: readonly Task[]) => tasks.map(task => task.id).sort();

test("W1-T15246 criterion 1: the judge plan holds the task ids that the dispatch composition of the same two plans holds", async () => {
  const pub = publicPlan([PUBLIC_ID, OTHER_PUBLIC]);
  const ops = opsPlan([OPS_ID, OPS_TWO]);
  const dispatch = composeSecondaryPlan(pub, ops);
  assert.equal(dispatch.outcome, "ok");
  const judged = await machineJudgeComposedPlan(pub, { opsSnapshot: () => snapshot("ok", ops) });
  assert.equal(judged.refusal, undefined);
  assert.deepEqual(ids(judged.plan.tasks), ids((dispatch as { plan: Plan }).plan.tasks), "THE CLAIM: the same task ids as dispatch");
  assert.deepEqual([...judged.opsIds].sort(), [OPS_ID, OPS_TWO], "the ops-only records are named");
  assert.equal(judged.plan.byId.size, 4, "positive control: the ops records are in the plan, not merely named");

  // A public record that names an ops id is held by the composition, so it is absent from the judge's plan as from dispatch.
  const naming = parseTasksFromYaml([record(PUBLIC_ID), record(OTHER_PUBLIC).replace("depends_on: []", `depends_on: [${OPS_ID}]`)].join("\n"), "fixture");
  const heldPlan: Plan = { tasks: naming.map(t => ({ ...t, sourcePath: `/c/${t.id}` })), byId: new Map() };
  heldPlan.byId = new Map(heldPlan.tasks.map(t => [t.id, t]));
  const held = await machineJudgeComposedPlan(heldPlan, { opsSnapshot: () => snapshot("ok", opsPlan([OPS_ID])) });
  const heldDispatch = composeSecondaryPlan(heldPlan, opsPlan([OPS_ID]));
  assert.deepEqual(ids(held.plan.tasks), ids((heldDispatch as { plan: Plan }).plan.tasks));
  assert.equal(held.plan.byId.has(OTHER_PUBLIC), false, "the held public record is absent");
  assert.equal(held.heldPublic, 1, "only its count is reported");
});

/** The production port over a cloned origin whose main holds `publicIds`, its ops snapshot given by `getter`. */
async function productionPort(t: TestContext, getter: (() => Promise<OpsCatalogSnapshot | undefined> | OpsCatalogSnapshot | undefined) | undefined) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}machine-judge-ops-only-`));
  const seed: Record<string, string> = { "plan/tasks.yaml": "[]\n", [`plan/tasks.d/${PUBLIC_ID}.yaml`]: record(PUBLIC_ID) };
  const { clone } = originWithClone(join(root, "clone"), { scope: t, seed });
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const rows: { step: string; extra?: Record<string, unknown> }[] = [];
  const ports = productionMachineFilingJudgePorts({ repoRoot: clone.dir, stateDir, worktreesRoot: join(root, "wt"), owner: "acme", repo: "remudero",
    log: (step, extra) => void rows.push({ step, extra }), mainFailures: () => [], ...(getter === undefined ? {} : { opsSnapshot: getter }) });
  return { ports, rows, clone, stateDir };
}

test("W1-T15246 criterion 2: a refused ops snapshot leaves the judge plan equal to the public plan and writes one refusal row with its outcome code", async t => {
  const base = await productionPort(t, () => snapshot("ok", opsPlan([])));
  const publicOnly = await base.ports.plan();
  assert.deepEqual(ids(publicOnly.tasks), [PUBLIC_ID], "positive control: the public plan is read from main");
  assert.equal(base.rows.filter(r => r.step === "machine_judge.ops_composition_refused").length, 0, "an ok snapshot refuses nothing");

  const stale = await productionPort(t, () => snapshot("stale"));
  const plan = await stale.ports.plan();
  assert.deepEqual(ids(plan.tasks), ids(publicOnly.tasks), "THE CLAIM: the public plan, unchanged");
  assert.equal(plan.tasks[0]!.sourcePath, join(stale.clone.dir, "plan", "tasks.d", `${PUBLIC_ID}.yaml`), "a public record is anchored as before");
  await stale.ports.plan();
  const refusals = stale.rows.filter(r => r.step === "machine_judge.ops_composition_refused");
  assert.equal(refusals.length, 1, "one refusal row, not one per read");
  assert.deepEqual(refusals[0]!.extra, { outcome: "stale" }, "it carries only its outcome code");
  assert.deepEqual(stale.ports.ops?.().refusal, "stale");
});

test("W1-T15246 criterion 3: an ops-only record is never a candidate, never reaches the risk judge and never lands", async t => {
  const fx = await productionPort(t, () => snapshot("ok", opsPlan([OPS_ID])));
  const plan = await fx.ports.plan();
  assert.deepEqual(ids(plan.tasks), [PUBLIC_ID, OPS_ID].sort(), "positive control: the plan holds the ops-only record");
  assert.deepEqual([...fx.ports.opsHeld!()], [OPS_ID]);

  const judged: string[] = [], landed: string[][] = [], logs: string[] = [];
  const ports: MachineJudgePorts = {
    stateDir: fx.stateDir, plan: () => fx.ports.plan(), opsHeld: () => fx.ports.opsHeld!(),
    riskJudge: async (input: RiskJudgeInput): Promise<RiskJudgeVerdict> => {
      judged.push(input.planContext.taskId ?? "");
      return { verdict: "low", confidence: 0.95, reasons: ["a docs remedy"] };
    },
    isMerged: () => false, stageProposal: () => undefined, log: step => void logs.push(step), clock: CLOCK,
    openWorkspace: async () => {
      const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}machine-judge-ws-`));
      mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
      writeFileSync(join(root, "plan", "tasks.d", `${PUBLIC_ID}.yaml`), record(PUBLIC_ID));
      writeFileSync(join(root, "plan", "tasks.d", `${OPS_ID}.yaml`), record(OPS_ID));
      return { root, branch: "ws", land: async (landing: { paths: string[] }) => { landed.push(landing.paths); return "https://github.com/acme/remudero/pull/1"; }, dispose: async () => undefined };
    },
    prState: () => "merged",
  };
  const report = await runMachineFilingJudge(ports);
  assert.deepEqual(judged, [PUBLIC_ID], "only the public record reaches the risk judge");
  assert.deepEqual(report.proceeded, [PUBLIC_ID]);
  assert.deepEqual(landed, [[`plan/tasks.d/${PUBLIC_ID}.yaml`]], "only the public record lands");
  assert.equal(report.opsHeld, 1, "the report counts the held record");
  assert.equal(JSON.stringify(report).includes(OPS_ID), false, "and never names it");
  assert.equal(logs.some(step => step === "machine_judge.ruled"), true, "positive control: the pass ruled on the public record");
});

test("W1-T15246 criterion 4: an ops-only task in the judge plan carries no source path", async t => {
  const fx = await productionPort(t, () => snapshot("ok", opsPlan([OPS_ID, OPS_TWO])));
  const plan = await fx.ports.plan();
  assert.equal(plan.byId.get(OPS_ID)!.title.length > 0, true, "positive control: the ops-only record is in the plan");
  for (const id of [OPS_ID, OPS_TWO]) assert.equal("sourcePath" in plan.byId.get(id)!, false, `${id} has no sourcePath key`);
  assert.equal(typeof plan.byId.get(PUBLIC_ID)!.sourcePath, "string", "a public record keeps its anchored path");
});

test("W1-T15246 criterion 5: an absent or malformed ops snapshot leaves the judge plan equal to the public plan for every refusal outcome", async () => {
  const pub = publicPlan([PUBLIC_ID]);
  const malformedPlan: Plan = { tasks: [...opsPlan([OPS_ID]).tasks], byId: new Map() };
  const cases: [string, () => OpsCatalogSnapshot | undefined][] = [
    ["absent", () => undefined],
    ["stale", () => snapshot("stale")],
    ["unreadable", () => snapshot("unreadable")],
    ["auth_missing", () => snapshot("auth_missing")],
    ["source_absent", () => snapshot("source_absent")],
    ["ref_moved", () => snapshot("ref_moved")],
    ["malformed", () => snapshot("malformed")],
    ["duplicate_task_id", () => snapshot("duplicate_task_id")],
    ["unreadable", () => snapshot("ok")],
    ["compose-malformed", () => snapshot("ok", malformedPlan)],
  ];
  for (const [code, read] of cases) {
    const judged = await machineJudgeComposedPlan(pub, { opsSnapshot: read });
    assert.equal(judged.plan, pub, `${code}: the plan is the public plan itself`);
    assert.equal(judged.opsIds.size, 0);
    assert.equal(judged.refusal, code);
  }
});

test("an ops-named ruling lands only through the public workspace, never through an ops checkout", async t => {
  const fx = await productionPort(t, () => snapshot("ok", opsPlan([OPS_ID])));
  writeFileSync(join(fx.stateDir, "plan-destination.json"), JSON.stringify({ repository: "fixture-private/ops-catalog", kinds: ["task"] }));
  const opsRoot = join(fx.stateDir, "..", "repos", "ops-catalog");
  const publicRoot = join(fx.stateDir, "..", "public-workspace");
  const relPath = `plan/tasks.d/${OPS_ID}.yaml`;
  mkdirSync(join(opsRoot, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(publicRoot, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(opsRoot, relPath), record(OPS_ID));
  writeFileSync(join(publicRoot, relPath), record(OPS_ID));
  const plan = await fx.ports.plan();
  assert.deepEqual([...fx.ports.ops!().ids], [OPS_ID], "the production composition names the ops record");
  assert.deepEqual([...fx.ports.opsHeld!()], [], "the named destination lets the record reach judgement");
  const task = plan.byId.get(OPS_ID)!;
  const opened: string[] = [], landed: string[][] = [];
  const ports = {
    stateDir: fx.stateDir, plan: () => ({ tasks: [task], byId: new Map([[OPS_ID, task]]) }),
    ops: fx.ports.ops, opsHeld: fx.ports.opsHeld, codeRoot: fx.clone.dir,
    riskJudge: async (): Promise<RiskJudgeVerdict> => ({ verdict: "low", confidence: 0.95, reasons: ["a docs remedy"] }),
    isMerged: () => false, stageProposal: () => undefined, log: () => undefined, clock: CLOCK,
    openWorkspace: () => {
      opened.push("public");
      return { root: publicRoot, branch: "public", land: (input: { paths: string[] }) => {
        landed.push(input.paths);
        return "https://github.com/acme/remudero/pull/1";
      }, dispose: () => undefined };
    },
    openOpsWorkspace: () => {
      opened.push("ops");
      throw new Error("the removed ops landing port must never be called");
    },
    prState: () => "merged" as const,
  };
  const report = await runMachineFilingJudge(ports);
  assert.deepEqual(opened, ["public"]);
  assert.deepEqual(report.proceeded, [OPS_ID], "a ruling actually lands through the public workspace");
  assert.deepEqual(landed, [[relPath]]);
  assert.match(readFileSync(join(publicRoot, relPath), "utf8"), /^ {2}verify: auto$/m);
  assert.equal(readFileSync(join(opsRoot, relPath), "utf8"), record(OPS_ID));
});

test("productionMachineFilingJudgePorts wires no ops landing checkout", async t => {
  const fx = await productionPort(t, () => snapshot("stale"));
  await fx.ports.plan();
  assert.equal(typeof fx.ports.openWorkspace, "function", "the production public landing is still wired");
  assert.equal(fx.ports.ops!().refusal, "stale", "the ops refusal port remains available");
  assert.equal("openOpsWorkspace" in fx.ports, false);
});
