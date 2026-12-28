import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import {
  MACHINE_JUDGE_STATE_FILE, machineJudgeFoundWork, renderRuledShard, runMachineFilingJudge,
  type MachineJudgePorts,
} from "#src/lib/machine-filing-judge.js";
import { loadPlan, parseTasksFromYaml } from "#src/lib/plan.js";
import { taskRulingPin } from "#src/lib/task-linter.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const START = Date.parse("2026-12-20T12:00:00Z"), MINUTE = 60_000, HOUR = 60 * MINUTE;
const FILE = "docs/remedies.md";
const path = (id: string) => `plan/tasks.d/${id}.yaml`;
const record = (id: string) => [
  `- id: ${id}`, `  title: record the remedy for ${id}`, "  repo: remudero", "  depends_on: []", "  type: implement",
  ...machineShardHeaderLines([FILE]), `  origin: ci-friction:${id}`, `  files: [${FILE}]`, "  acceptance:",
  `    - claim: the remedy for ${id} is recorded`, `      proof: 'grep: ${id} in ${FILE}'`, "",
].join("\n");

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "judge-batches").dir;
  const publicRoot = join(root, "public"), opsRoot = join(root, "ops"), stateDir = join(root, "state");
  mkdirSync(stateDir);
  for (const tree of [publicRoot, opsRoot]) {
    mkdirSync(join(tree, "plan/tasks.d"), { recursive: true });
    mkdirSync(join(tree, "docs"));
    writeFileSync(join(tree, "plan/tasks.yaml"), "[]\n");
    writeFileSync(join(tree, FILE), "remedies\n");
  }
  let now = START, opened = 0;
  const opsIds = new Set<string>(), asked: string[] = [], proposals: string[] = [];
  const logs: { step: string; fields?: Record<string, unknown> }[] = [];
  const landings: { ops: boolean; paths: string[]; contents: string[] }[] = [];
  const workspace = (ops: boolean): NonNullable<MachineJudgePorts["openWorkspace"]> => () => {
    const tree = join(root, `landing-${++opened}`);
    cpSync(ops ? opsRoot : publicRoot, tree, { recursive: true });
    return { root: tree, land: ({ paths }) => {
      landings.push({ ops, paths, contents: paths.map(p => readFileSync(join(tree, p), "utf8")) });
      for (const p of paths) writeFileSync(join(ops ? opsRoot : publicRoot, p), readFileSync(join(tree, p)));
      return `https://github.com/fixture/${ops ? "ops" : "public"}/pull/${landings.length}`;
    }, dispose: () => rmSync(tree, { recursive: true, force: true }) };
  };
  const ports: MachineJudgePorts = {
    stateDir, clock: clockFromMillisFn(() => now),
    plan: () => {
      const tasks = [publicRoot, opsRoot].flatMap(tree => loadPlan(join(tree, "plan/tasks.yaml")).tasks);
      return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
    },
    ops: () => ({ ids: opsIds }), codeRoot: publicRoot,
    riskJudge: async input => {
      asked.push(input.planContext.taskId!);
      return { verdict: "low", confidence: 0.99, reasons: ["a docs remedy"] };
    },
    isMerged: () => false, prState: () => "merged", operatorRulings: () => () => undefined,
    stageProposal: proposal => { proposals.push(proposal.id); }, log: (step, fields) => { logs.push({ step, fields }); },
    openWorkspace: workspace(false), openOpsWorkspace: workspace(true),
  };
  const add = (id: string, ops = false, text = record(id)) => {
    if (ops) opsIds.add(id);
    writeFileSync(join(ops ? opsRoot : publicRoot, path(id)), text);
  };
  return {
    ports, publicRoot, opsRoot, stateDir, asked, proposals, landings, add, logs,
    at: (time: number) => { now = time; }, opened: () => opened,
    run: () => runMachineFilingJudge(ports),
    saved: () => JSON.parse(readFileSync(join(stateDir, MACHINE_JUDGE_STATE_FILE), "utf8")),
  };
}

test("W1-T9054: the judge holds fewer than five due rulings until the oldest has waited six hours", async t => {
  const f = fixture(t), first = "W1-T990001", second = "W1-T990002";
  f.add(first);
  assert.equal(machineJudgeFoundWork(await f.run()), false);
  f.at(START + 10 * MINUTE);
  f.add(second);
  await f.run();
  assert.equal(f.opened(), 0, "held rulings cost no landing workspace or PR");
  assert.deepEqual(Object.keys(f.saved().rulings).sort(), [first, second], "both real judge answers are durable");
  assert.equal(f.saved().landingDue[first].since, fixedClock(START).iso());
  f.at(START + 6 * HOUR - 1);
  await f.run();
  assert.equal(f.landings.length, 0, "the six-hour boundary is exact");
  f.at(START + 6 * HOUR);
  const report = await f.run();
  assert.deepEqual(report.proceeded.sort(), [first, second]);
  assert.deepEqual(f.asked, [first, second], "later passes reuse the saved rulings");
  assert.deepEqual(f.landings.map(l => l.paths.sort()), [[path(first), path(second)]]);
  assert.equal(f.opened(), 1);
  assert.equal(f.saved().pending.ids.length, 2);
});

test("W1-T9054: the fifth ruling lands the batch before six hours", async t => {
  const f = fixture(t), ids = Array.from({ length: 5 }, (_, i) => `W1-T${990010 + i}`);
  for (const id of ids.slice(0, 4)) f.add(id);
  await f.run();
  assert.equal(f.opened(), 0);
  f.at(START + 10 * MINUTE);
  f.add(ids[4]!);
  assert.deepEqual((await f.run()).proceeded.sort(), ids);
  assert.deepEqual(f.landings.map(l => l.paths.sort()), [ids.map(path)]);
  assert.deepEqual(f.asked.sort(), ids);
});

test("W1-T9054: unavailable decisions do not fill a batch", async t => {
  const f = fixture(t), judge = f.ports.riskJudge;
  const ids = Array.from({ length: 5 }, (_, i) => `W1-T${990020 + i}`);
  for (const id of ids) f.add(id);
  f.ports.riskJudge = async input => input.planContext.taskId === ids[4]
    ? { verdict: "high", confidence: 0, reasons: ["worker unavailable"], availability: "unavailable" }
    : judge(input);
  assert.deepEqual((await f.run()).unavailable, [ids[4]]);
  assert.equal(f.opened(), 0);
  f.ports.riskJudge = judge;
  assert.equal((await f.run()).proceeded.length, 5);
  assert.equal(f.landings.length, 1);
});

test("W1-T9054: changing a held record starts a new wait at its new pin", async t => {
  const f = fixture(t), id = "W1-T990030";
  f.add(id);
  await f.run();
  const pin = f.saved().landingDue[id].pin;
  f.at(START + 5 * HOUR);
  f.add(id, false, record(id).replace("title: record", "title: document"));
  await f.run();
  assert.notEqual(f.saved().landingDue[id].pin, pin);
  assert.equal(f.saved().landingDue[id].since, fixedClock(START + 5 * HOUR).iso());
  f.at(START + 6 * HOUR);
  await f.run();
  assert.equal(f.opened(), 0);
  f.at(START + 11 * HOUR);
  assert.deepEqual((await f.run()).proceeded, [id]);
  assert.equal(f.asked.length, 2);
});

test("W1-T9054: a ready ops batch lands while a smaller public batch waits", async t => {
  const f = fixture(t), pub = "W1-T990040";
  const ops = Array.from({ length: 5 }, (_, i) => `W1-T${990041 + i}`);
  f.add(pub);
  for (const id of ops) f.add(id, true);
  assert.deepEqual((await f.run()).proceeded.sort(), ops);
  assert.deepEqual(f.landings.map(l => ({ ops: l.ops, paths: l.paths.sort() })), [{ ops: true, paths: ops.map(path) }]);
  assert.equal(readFileSync(join(f.publicRoot, path(pub)), "utf8"), record(pub));
  f.at(START + 6 * HOUR);
  assert.deepEqual((await f.run()).proceeded, [pub]);
  assert.equal(f.landings[1]!.ops, false);
});

test("W1-T9054: records in different repositories do not fill one another's batch", async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) f.add(`W1-T${990050 + i}`, i >= 2);
  await f.run();
  assert.equal(f.opened(), 0);
  f.at(START + 6 * HOUR);
  assert.equal((await f.run()).proceeded.length, 2);
  assert.equal((await f.run()).proceeded.length, 3);
  assert.deepEqual(f.landings.map(l => l.ops), [false, true]);
});

test("W1-T9054: a silence-policy withdrawal is never held behind a public batch", async t => {
  const f = fixture(t), old = "W1-T990060";
  for (let i = 0; i < 5; i++) f.add(`W1-T${990061 + i}`);
  const text = record(old), task = parseTasksFromYaml(text, path(old))[0]!;
  const escalation = renderRuledShard(text, path(old), taskRulingPin({ ...task, verify: "auto" }), {
    verdict: "high", confidence: 0.99, action: "escalate", reasons: ["requires an operator decision"],
    judgedAt: fixedClock(START - 30 * 24 * HOUR).iso(),
  });
  assert.ok("contents" in escalation);
  f.add(old, true, escalation.contents);
  const report = await f.run();
  assert.deepEqual(report.withdrawn, [old]);
  assert.deepEqual(report.proceeded, []);
  assert.equal(f.landings[0]!.ops, true);
  assert.deepEqual(f.landings[0]!.paths, [path(old)]);
  assert.equal(parseTasksFromYaml(f.landings[0]!.contents[0]!, path(old))[0]!.retirement, "withdrawn");
});

test("W1-T9054: an in-place judge pass keeps writing its ruling immediately", async t => {
  const f = fixture(t), id = "W1-T990070";
  f.add(id);
  f.ports.writeRoot = f.publicRoot;
  assert.deepEqual((await f.run()).proceeded, [id]);
  assert.equal(f.opened(), 0);
  assert.match(readFileSync(join(f.publicRoot, path(id)), "utf8"), /^  verify: auto$/m);
});

test("W1-T9054: a small batch still refuses a missing landing destination immediately", async t => {
  const f = fixture(t), id = "W1-T990071";
  f.add(id);
  delete f.ports.openWorkspace;
  await assert.rejects(f.run(), /neither a workspace nor a write root/);
  assert.deepEqual(f.asked, [id]);
  assert.equal(f.saved().rulings[id].ruling.action, "proceed", "the wiring error loses no judge answer");
  assert.equal(f.landings.length, 0);
});

test("W1-T9054: an escalation and its inbox proposal wait for the batch", async t => {
  const f = fixture(t), id = "W1-T990080";
  f.add(id);
  f.ports.riskJudge = async () => ({ verdict: "high", confidence: 0.99, reasons: ["requires an operator decision"] });
  await f.run();
  assert.deepEqual(f.proposals, []);
  f.at(START + 6 * HOUR);
  assert.deepEqual((await f.run()).escalated, [id], JSON.stringify(f.logs));
  assert.equal(f.proposals.length, 1);
  assert.equal(f.landings.length, 1);
});

test("W1-T9054: a changed re-ask keeps its first due time while waiting", async t => {
  const f = fixture(t), id = "W1-T990090", text = record(id);
  const task = parseTasksFromYaml(text, path(id))[0]!;
  const escalation = renderRuledShard(text, path(id), taskRulingPin({ ...task, verify: "auto" }), {
    verdict: "high", confidence: 0.99, action: "escalate", reasons: ["requires an operator decision"],
    judgedAt: fixedClock(START - 2 * 24 * HOUR).iso(),
  });
  assert.ok("contents" in escalation);
  f.add(id, false, escalation.contents);
  assert.deepEqual((await f.run()).reasked, [id]);
  assert.equal(f.opened(), 0);
  f.at(START + 5 * HOUR);
  await f.run();
  assert.equal(f.saved().landingDue[id].since, fixedClock(START).iso());
  f.at(START + 6 * HOUR);
  assert.deepEqual((await f.run()).proceeded, [id]);
  assert.equal(f.landings.length, 1);
});

test("W1-T9054: a reconsidered flake escalation remains due until it lands", async t => {
  const f = fixture(t), id = "W1-T990100";
  const text = record(id).replace(`origin: ci-friction:${id}`, "origin: flake-incident:test/remedy.test.ts")
    .replaceAll(FILE, "test/remedy.test.ts") +
    "  invariants:\n    none: the record changes a test alone\n";
  const task = parseTasksFromYaml(text, path(id))[0]!;
  const release = renderRuledShard(text, path(id), taskRulingPin({ ...task, verify: "auto" }), {
    verdict: "low", confidence: 0.99, action: "proceed", reasons: ["a docs remedy"], judgedAt: fixedClock(START - HOUR).iso(),
  });
  assert.ok("contents" in release, JSON.stringify(release));
  f.add(id, false, release.contents);
  f.ports.flakeEvidence = { retries: () => new Map([[id, {
    file: "test/remedy.test.ts", title: "remedy", prs: [1], recovered: 1, alsoFailed: 0,
    alsoFailedPrs: 0, baseShas: [], runs: [1],
  }]]) };
  f.ports.riskJudge = async () => ({ verdict: "high", confidence: 0.99, reasons: ["requires an operator decision"] });
  await f.run();
  assert.equal(f.opened(), 0);
  f.at(START + 5 * HOUR);
  await f.run();
  assert.equal(f.saved().landingDue[id].since, fixedClock(START).iso());
  f.at(START + 6 * HOUR);
  assert.deepEqual((await f.run()).escalated, [id], JSON.stringify(f.logs));
  assert.equal(f.landings.length, 1);
  assert.equal(typeof f.saved().flakeReleased[id], "string");
});
