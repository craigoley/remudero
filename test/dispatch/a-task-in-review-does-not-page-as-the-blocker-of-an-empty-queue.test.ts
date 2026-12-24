import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon, type DaemonDeps, type StarvationCensus } from "#src/lib/daemon.js";
import { requestStop, stopDetail } from "#src/lib/fleet-control.js";
import { loadPlanFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const HELD = "W1-T1";
const OTHER = "W1-T2";

const planOf = (...tasks: Array<Partial<Task> & { id: string }>): Plan => loadPlanFromYaml(JSON.stringify(tasks.map((task) => ({
  title: "Return a named widget", repo: "remudero", type: "implement", verify: "auto", origin: "architect", status: "queued",
  files: ["src/lib/widget.ts"], acceptance: [{ claim: "Returns the widget", proof: "unit test: returns the widget" }], ...task,
}))), "held-task fixture");

const inReview = (id: string) => id === HELD ? 193 : undefined;

/** The starvation pages and the idle rows of a daemon whose queue offers nothing to start. */
async function idleDaemon(plan: Plan, guards: Pick<DaemonDeps, "isCircuitTripped" | "isIndependentFailureBlocked" | "isOpenPr">) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}task-in-review-`));
  const pages: StarvationCensus[] = [];
  const idle: unknown[] = [];
  let polls = 0;
  await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    ...guards,
    onStarvation: (census) => void pages.push(census),
    runOne: async (id) => { throw new Error(`${id} was started; nothing here may start`); },
    log: (step, extra) => { if (step === "daemon.idle_reasons") idle.push(extra); },
    checkStop: () => stopDetail(root),
    sleep: async () => { if (++polls >= 3) requestStop(root, "test done polling"); },
  });
  return { pages, idle };
}

test("W1-T18488: a held task whose own pull request is open does not page as the blocker of an empty queue", async () => {
  const holds: Array<[bucket: "circuitBroken" | "blocked" | "unmetDeps", plan: Plan, guards: Parameters<typeof idleDaemon>[1]]> = [
    ["circuitBroken", planOf({ id: HELD }), { isCircuitTripped: () => true }],
    ["blocked", planOf({ id: HELD }), { isIndependentFailureBlocked: () => true }],
    // It waits for a task that only a person can start.
    ["unmetDeps", planOf({ id: HELD, depends_on: [OTHER] }, { id: OTHER, verify: "human" }), {}],
  ];
  for (const [bucket, plan, guards] of holds) {
    const without = await idleDaemon(plan, { ...guards, isOpenPr: () => undefined });
    assert.deepEqual(without.pages.map((page) => page[bucket].ids), [[HELD]], `${bucket}: with no pull request it still pages`);
    const reviewed = await idleDaemon(plan, { ...guards, isOpenPr: inReview });
    assert.deepEqual(reviewed.pages, [], `${bucket}: in review it holds nothing back`);
    assert.deepEqual(reviewed.idle, without.idle, `${bucket}: the idle row still names it`);
  }
});

test("W1-T18488: another held task still pages beside one that is in review", async () => {
  const { pages } = await idleDaemon(planOf({ id: HELD }, { id: OTHER }), { isIndependentFailureBlocked: () => true, isOpenPr: inReview });
  assert.deepEqual(pages.map((page) => page.blocked), [{ count: 1, ids: [OTHER], truncated: 0 }]);
});
