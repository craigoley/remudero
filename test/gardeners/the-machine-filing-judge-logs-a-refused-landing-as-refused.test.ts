// W1-T17745. On 2026-12-22T00:29:37Z the plan-PR preflight refused the judge's landing of W1-T17772 and W1-T17433 and
// named W1-T17433 alone. The judge ignored the name: neither ruling landed, the next pass offered the same pair again,
// and the ledger said `machine_judge.landed` for both. The checkout's land answer stands in for the preflight here.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenCheckout, GardenLandRefusal, GardenLandResult } from "#src/lib/gardener.js";
import type { Proposal } from "#src/lib/inbox.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { machineJudgeFoundWork, readOperatorReleaseRecords, recordOperatorRelease, runMachineFilingJudge } from "#src/lib/machine-filing-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";

const DOC = "docs/ci-friction-remedies.md";
const GOOD = "W1-T9701";
const BAD = "W1-T9702";
const PR = "https://github.com/acme/remudero/pull/97";
const CLOCK = fixedClock(Date.parse("2026-12-22T00:30:00Z"));
const shardOf = (id: string) => `plan/tasks.d/${id}-x.yaml`;

function shard(id: string, claim = "is recorded"): string {
  return [
    `- id: ${id}`, `  title: "record the remedy for ${id}"`, "  repo: remudero", "  depends_on: []", "  type: implement",
    ...machineShardHeaderLines([DOC]), `  origin: "ci-friction:${id}"`, "  files:", `    - ${DOC}`, "  acceptance:",
    `    - claim: "the remedy for ${id} ${claim}"`, `      proof: "grep: ${id} in ${DOC}"`, "",
  ].join("\n");
}

const refusal = (id: string): GardenLandRefusal => ({ path: shardOf(id), reason: `the plan-PR preflight refused ${id}`, task_ids: [id] });

/** Two machine records due for a ruling; `answer` is what each landing's preflight and PR came back with. */
function world(answer: (ids: string[]) => GardenLandResult) {
  const plan = makeTempDir("w1-t17745-plan");
  const stateDir = makeTempDir("w1-t17745-state");
  mkdirSync(join(plan, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(plan, "plan", "tasks.yaml"), "[]\n");
  const write = (id: string, claim?: string) => writeFileSync(join(plan, shardOf(id)), shard(id, claim));
  write(GOOD);
  write(BAD);
  const load = () => loadPlan(join(plan, "plan", "tasks.yaml"));
  const lands: string[][] = [];
  const judged: string[] = [];
  const proposals: Proposal[] = [];
  const pass = async () => {
    const rows: Array<Record<string, unknown> & { step: string }> = [];
    const report = await runMachineFilingJudge({
      stateDir,
      plan: load,
      riskJudge: async (input) => {
        judged.push(JSON.stringify(input).includes(BAD) ? BAD : GOOD);
        return { verdict: "low", confidence: 0.95, reasons: ["a docs remedy for a measured gate cost"] };
      },
      openWorkspace: (): GardenCheckout => {
        const root = makeTempDir("w1-t17745-landing");
        cpSync(join(plan, "plan"), join(root, "plan"), { recursive: true });
        mkdirSync(join(root, "docs"));
        writeFileSync(join(root, DOC), "# remedies\n");
        return {
          root,
          land: ({ paths }) => {
            const ids = paths.map((p) => /(W1-T\d+)-/.exec(p)![1]!).sort();
            lands.push(ids);
            return answer(ids) as string | undefined;
          },
          dispose: () => {},
        };
      },
      prState: () => "open",
      operatorReleases: () => readOperatorReleaseRecords(stateDir),
      stageProposal: (p) => void proposals.push(p),
      log: (step, extra = {}) => void rows.push({ ...extra, step }),
      clock: CLOCK,
    });
    return { report, step: (name: string) => rows.filter((r) => r.step === name) };
  };
  const approve = (id: string) => recordOperatorRelease(stateDir, load().byId.get(id)!, CLOCK.iso());
  return { pass, lands, judged, proposals, write, approve };
}

const refusesBad = (ids: string[]): GardenLandResult => (ids.includes(BAD) ? { refused: [refusal(BAD)] } : PR);

test("W1-T17745 a judge landing that opened no PR is ledgered as refused with its ids", async () => {
  const w = world(() => undefined);
  const { report, step } = await w.pass();
  assert.deepEqual(report.unlanded, [GOOD, BAD]);
  assert.deepEqual(step("machine_judge.landing_refused").map((r) => [r.ids, r.held]), [[[GOOD, BAD], []]]);
  assert.deepEqual(step("machine_judge.landed"), [], "nothing landed, so no row says so");
});

test("W1-T17745 the pass after a refused landing reuses the saved rulings", async () => {
  const w = world(() => undefined);
  await w.pass();
  assert.deepEqual(w.judged.sort(), [GOOD, BAD]);
  const second = await w.pass();
  assert.equal(w.judged.length, 2, "the risk judge is asked nothing again");
  assert.deepEqual(w.lands, [[GOOD, BAD], [GOOD, BAD]], "a refusal that names no record holds none of them");
  assert.deepEqual(second.report.refused, []);
});

test("W1-T17745 a record the preflight names is held back and the next pass lands the others without it", async () => {
  const w = world(refusesBad);
  const first = await w.pass();
  assert.deepEqual(first.report.refused, [BAD]);
  assert.deepEqual(first.report.unlanded, [GOOD]);
  assert.deepEqual(first.report.proceeded, [GOOD], "the held record is not reported as released");
  assert.equal(machineJudgeFoundWork(first.report), true, "the pass moved something, so the next one is not backed off");
  assert.deepEqual(first.step("machine_judge.refused").map((r) => [r.task_id, r.reason, r.by_preflight]), [[BAD, `the plan-PR preflight refused ${BAD}`, true]]);
  assert.deepEqual(first.step("machine_judge.landing_refused").map((r) => [r.ids, r.held]), [[[GOOD], [BAD]]]);

  const second = await w.pass();
  assert.deepEqual(w.lands, [[GOOD, BAD], [GOOD]]);
  assert.equal(second.report.prUrl, PR);
  assert.equal(w.judged.length, 2, "the ruling that lands is the saved one");
  assert.deepEqual(second.step("machine_judge.landed").map((r) => [r.pr_url, r.ids]), [[PR, [GOOD]]]);
});

test("W1-T17745 a held record is judged again once it changes", async () => {
  const w = world((ids) => (ids.includes(BAD) ? { refused: [refusal(BAD)] } : undefined));
  await w.pass();
  await w.pass();
  assert.deepEqual(w.lands.at(-1), [GOOD]);
  w.write(BAD, "is written down");
  await w.pass();
  assert.deepEqual(w.lands.at(-1), [GOOD, BAD]);
  assert.deepEqual(w.judged.filter((id) => id === BAD).length, 2);
});

test("W1-T17745 a landing that opened or waits without the refused record counts only the records it carries", async () => {
  const opened = world(() => ({ opened: PR, refused: [refusal(BAD)] }));
  const a = await opened.pass();
  assert.equal(a.report.prUrl, PR);
  assert.deepEqual(a.report.refused, [BAD]);
  assert.deepEqual(a.step("machine_judge.landed").map((r) => r.ids), [[GOOD]]);

  const waits = world(() => ({ waiting: { paths: [shardOf(GOOD)], stateRoot: "/nowhere" }, refused: [refusal(BAD)] }));
  const b = await waits.pass();
  assert.deepEqual(b.report.waiting, [GOOD]);
  assert.deepEqual(b.step("machine_judge.landed").map((r) => [r.ids, r.waiting]), [[[GOOD], true]]);
  assert.deepEqual(b.step("machine_judge.landing_refused"), []);
});

test("W1-T17745 an operator release the preflight refuses is told to the operator once and not offered again", async () => {
  const w = world(refusesBad);
  w.approve(BAD);
  const first = await w.pass();
  assert.deepEqual(first.step("machine_judge.refused").map((r) => [r.task_id, r.operator_release]), [[BAD, true]]);
  assert.deepEqual(w.proposals.map((p) => p.id), [`machine-judge-release:${BAD}`]);
  await w.pass();
  assert.deepEqual(w.lands, [[GOOD, BAD], [GOOD]]);
  assert.equal(w.proposals.length, 1);
});
