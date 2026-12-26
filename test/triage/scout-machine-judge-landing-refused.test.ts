// W1-T19111. machine_judge.landing_refused recurred because a preflight refusal that named one record left every
// other ruling of the pass unlanded. The checkout's land answer stands in for the preflight here.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenCheckout, GardenLandResult } from "#src/lib/gardener.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { readOperatorReleaseRecords, runMachineFilingJudge } from "#src/lib/machine-filing-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";

const DOC = "docs/ci-friction-remedies.md";
const GOOD = "W1-T9701";
const BAD = "W1-T9702";
const WORSE = "W1-T9703";
const PR = "https://github.com/acme/remudero/pull/97";
const CLOCK = fixedClock(Date.parse("2026-12-26T00:30:00Z"));
const shardOf = (id: string) => `plan/tasks.d/${id}-x.yaml`;

function shard(id: string, claim = "is recorded"): string {
  return [
    `- id: ${id}`, `  title: "record the remedy for ${id}"`, "  repo: remudero", "  depends_on: []", "  type: implement",
    ...machineShardHeaderLines([DOC]), `  origin: "ci-friction:${id}"`, "  files:", `    - ${DOC}`, "  acceptance:",
    `    - claim: "the remedy for ${id} ${claim}"`, `      proof: "grep: ${id} in ${DOC}"`, "",
  ].join("\n");
}

const refusal = (id: string) => ({ path: shardOf(id), reason: `the plan-PR preflight refused ${id}`, task_ids: [id] });

/** Machine records due for a ruling; `answer` is what each landing came back with, by the ids it carried. */
function world(ids: string[], answer: (carried: string[]) => GardenLandResult, onOpen?: (root: string, opened: number) => void) {
  const plan = makeTempDir("w1-t19111-plan");
  const stateDir = makeTempDir("w1-t19111-state");
  mkdirSync(join(plan, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(plan, "plan", "tasks.yaml"), "[]\n");
  for (const id of ids) writeFileSync(join(plan, shardOf(id)), shard(id));
  const lands: { ids: string[]; root: string; contents: string[] }[] = [];
  const disposed: string[] = [];
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  let opened = 0;
  const pass = () => runMachineFilingJudge({
    stateDir,
    plan: () => loadPlan(join(plan, "plan", "tasks.yaml")),
    riskJudge: async () => ({ verdict: "low", confidence: 0.95, reasons: ["a docs remedy for a measured gate cost"] }),
    openWorkspace: (): GardenCheckout => {
      const root = makeTempDir("w1-t19111-landing");
      cpSync(join(plan, "plan"), join(root, "plan"), { recursive: true });
      mkdirSync(join(root, "docs"));
      writeFileSync(join(root, DOC), "# remedies\n");
      onOpen?.(root, ++opened);
      return {
        root,
        land: ({ paths }) => {
          const carried = paths.map((p) => /(W1-T\d+)-/.exec(p)![1]!).sort();
          lands.push({ ids: carried, root, contents: paths.map((p) => readFileSync(join(root, p), "utf8")) });
          return answer(carried) as string | undefined;
        },
        dispose: () => void disposed.push(root),
      };
    },
    prState: () => "open",
    operatorReleases: () => readOperatorReleaseRecords(stateDir),
    stageProposal: () => {},
    log: (step, extra = {}) => void rows.push({ ...extra, step }),
    clock: CLOCK,
  });
  const step = (name: string) => rows.filter((r) => r.step === name);
  return { pass, lands, disposed, step };
}

/** A preflight that names one of `bad` at a time, then opens the PR. */
const refuses = (...bad: string[]) => (carried: string[]): GardenLandResult => {
  const named = bad.find((id) => carried.includes(id));
  return named ? { refused: [refusal(named)] } : PR;
};

test("W1-T19111: machine_judge.landing_refused no longer recurs", async () => {
  const w = world([GOOD, BAD, WORSE], refuses(BAD, WORSE));
  const report = await w.pass();
  assert.deepEqual(w.lands.map((l) => l.ids), [[GOOD, BAD, WORSE], [GOOD, WORSE], [GOOD]]);
  assert.equal(report.prUrl, PR);
  assert.equal(report.unlanded, undefined);
  assert.deepEqual(report.proceeded, [GOOD]);
  assert.deepEqual(report.refused, [BAD, WORSE]);
  assert.deepEqual(w.step("machine_judge.landing_refused"), []);
  assert.deepEqual(w.step("machine_judge.landed").map((r) => r.ids), [[GOOD]]);
  assert.equal(new Set(w.lands.map((l) => l.root)).size, 3, "each landing has its own workspace");
  assert.deepEqual(w.disposed, w.lands.map((l) => l.root));
  assert.deepEqual(w.lands.at(-1)!.contents, [w.lands[0]!.contents[w.lands[0]!.ids.indexOf(GOOD)]], "the same ruling is what lands");
});

test("W1-T19111: the symptom is still recorded when its failure occurs", async () => {
  const unnamed = world([GOOD, BAD], () => undefined);
  await unnamed.pass();
  assert.equal(unnamed.lands.length, 1, "a refusal that names no record is not retried");
  assert.deepEqual(unnamed.step("machine_judge.landing_refused").map((r) => [r.ids, r.held]), [[[GOOD, BAD], []]]);

  const again = world([GOOD, BAD], (carried) => (carried.includes(BAD) ? { refused: [refusal(BAD)] } : undefined));
  await again.pass();
  assert.deepEqual(again.step("machine_judge.landing_refused").map((r) => [r.ids, r.held]), [[[GOOD], [BAD]]]);

  const all = world([GOOD, BAD], refuses(GOOD, BAD));
  await all.pass();
  assert.deepEqual(all.step("machine_judge.landing_refused").map((r) => [r.ids, r.held]), [[[], [GOOD, BAD]]]);
});

test("W1-T19111: a second landing that throws keeps the hold and ledgers the refusal with why", async () => {
  const w = world([GOOD, BAD], (carried) => {
    if (carried.includes(BAD)) return { refused: [refusal(BAD)] };
    throw new Error("push refused");
  });
  const report = await w.pass();
  assert.deepEqual(report.unlanded, [GOOD]);
  assert.deepEqual(w.step("machine_judge.landing_refused").map((r) => [r.ids, r.held, r.reland_error]), [[[GOOD], [BAD], "push refused"]]);
  assert.equal(w.disposed.length, 2);
});

test("W1-T19111: a record main changed during the first landing is not landed again", async () => {
  const w = world([GOOD, BAD], refuses(BAD), (root, opened) => {
    if (opened === 2) writeFileSync(join(root, shardOf(GOOD)), shard(GOOD, "changed on main"));
  });
  const report = await w.pass();
  assert.deepEqual(w.lands.map((l) => l.ids), [[GOOD, BAD]]);
  assert.deepEqual(w.step("machine_judge.pin_stale").map((r) => r.task_id), [GOOD]);
  assert.deepEqual(report.proceeded, []);
});
