import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runDaemon, type StarvationCensus } from "#src/lib/daemon.js";
import { nextRunnable, tallyDispatchFilters } from "#src/lib/drain.js";
import { requestStop, stopDetail } from "#src/lib/fleet-control.js";
import { frontierFilterReason } from "#src/lib/panel-graph.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const HELD = "- id: HELD\n  title: waits on purpose\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  dispatch_hold: true\n";
const BLOCKED = "- id: BLOCKED\n  title: blocked by a fault\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: blocked\n";

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-held-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function planFrom(dir: string, yaml: string): Plan {
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, yaml);
  return loadPlan(file);
}

/** Every starvation notice a daemon raises while it idles on this plan for six polls. */
async function noticesFor(t: TestContext, yaml: string): Promise<{ notices: StarvationCensus[]; polls: number }> {
  const root = scratch(t);
  const notices: StarvationCensus[] = [];
  let polls = 0;
  await runDaemon(planFrom(root, yaml), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    onStarvation: (census) => { notices.push(census); },
    runOne: async (id) => { throw new Error(`${id} was dispatched; nothing in this plan is eligible`); },
    checkStop: () => stopDetail(root),
    sleep: async () => { if (++polls >= 6) requestStop(root, "test done polling"); },
  });
  return { notices, polls };
}

test("W1-T14015 criterion 1: a task on a deliberate hold is counted as held, not as blocked", (t) => {
  const plan = planFrom(scratch(t), HELD + BLOCKED);
  const tally = tallyDispatchFilters();
  assert.equal(nextRunnable(plan, () => false, { onFiltered: tally.onFiltered }), undefined);
  assert.deepEqual(tally.snapshot().held, { count: 1, ids: ["HELD"], truncated: 0 });
  assert.deepEqual(tally.snapshot().blocked, { count: 1, ids: ["BLOCKED"], truncated: 0 });

  const task = plan.byId.get("HELD")!;
  assert.match(frontierFilterReason(plan, task, "held", () => false)!.reason, /deliberate dispatch hold/);
  assert.match(frontierFilterReason(plan, { ...task, note: "after W1-T1" }, "held", () => false)!.reason, /hold — after W1-T1$/);
});

test("W1-T14015 criterion 2: a queue whose only undispatchable tasks are held raises no starvation notice", async (t) => {
  const { notices, polls } = await noticesFor(t, HELD);
  assert.ok(polls >= 6, "the daemon idled on this queue");
  assert.deepEqual(notices, []);
});

test("W1-T14015 criterion 3: a blocked task beside a held one still raises the starvation notice, and the notice names only it", async (t) => {
  const { notices } = await noticesFor(t, HELD + BLOCKED);
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0]!.blocked, { count: 1, ids: ["BLOCKED"], truncated: 0 });
});
