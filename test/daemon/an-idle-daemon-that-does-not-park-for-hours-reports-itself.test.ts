import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { IDLE_LOOK_GAP_MS, IDLE_STAYS_UP_REPORT_MS, idleStaysUpWatch } from "#src/lib/idle-stays-up.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const LOOK = 5 * 60_000;
const START = 1_000_000_000_000;

function fixture(t: TestContext, gateway: Partial<IssueGateway> = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}idle-stays-up-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = START;
  const opened: Array<{ title: string; body: string }> = [];
  const closed: string[] = [];
  const issues: IssueGateway = {
    create: (title, body) => { opened.push({ title, body }); return `https://example.invalid/issues/${opened.length}`; },
    closeWithComment: (url) => { closed.push(url); },
    ...gateway,
  };
  const path = join(dir, "idle-stays-up.json"), ledgerPath = join(dir, "ledger.ndjson");
  /** A new watch each time, as after a restart. */
  const watch = () => idleStaysUpWatch({ path, clock: clockFromMillisFn(() => now), owner: "acme", repo: "shop", ledgerPath, runId: "RUN-1", issues });
  const rows = () => (existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").trim().split("\n") : [])
    .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => String(row.step).startsWith("daemon.idle_stays_up."));
  const looks = (forMs: number, reason = "pass_still_running") => {
    for (const end = now + forMs; now < end;) { now += LOOK; watch().staysUp(reason); }
  };
  return { dir, path, opened, closed, watch, rows, looks, wait: (ms: number) => { now += ms; } };
}

test("W1-T18351: an idle daemon that stays up past the bound files one report that names the reason, across restarts", (t) => {
  const f = fixture(t);
  f.watch().staysUp("plan_run");
  f.looks(IDLE_STAYS_UP_REPORT_MS - LOOK);
  assert.equal(f.opened.length, 0, "the control: one look short of the bound");
  f.looks(2 * LOOK);
  f.looks(IDLE_STAYS_UP_REPORT_MS);
  assert.equal(f.opened.length, 1);
  assert.match(f.opened[0]!.title, /the idle shop daemon does not park: pass_still_running/);
  assert.match(f.opened[0]!.body, /for 6 hours.*`pass_still_running` \(72\), `plan_run` \(1\)/s);
  assert.deepEqual(f.rows().map((row) => [row.step, row.delivered]), [["daemon.idle_stays_up.reported", true]]);
});

test("W1-T18351: parking or new work closes the report, and a later stretch files its own", (t) => {
  const f = fixture(t);
  f.watch().staysUp("plan_run");
  f.looks(IDLE_STAYS_UP_REPORT_MS);
  f.watch().ended();
  f.watch().ended();
  assert.deepEqual(f.closed, ["https://example.invalid/issues/1"]);
  assert.equal(existsSync(f.path), false);
  f.watch().staysUp("plan_run");
  f.looks(IDLE_STAYS_UP_REPORT_MS);
  assert.equal(f.opened.length, 2);
});

test("W1-T18351: time that nothing watched does not count, and a damaged record starts again", (t) => {
  const f = fixture(t);
  f.watch().staysUp("plan_run");
  f.looks(IDLE_STAYS_UP_REPORT_MS - LOOK);
  f.wait(IDLE_LOOK_GAP_MS + 1);
  f.looks(2 * LOOK);
  writeFileSync(f.path, "{");
  f.looks(IDLE_STAYS_UP_REPORT_MS - LOOK);
  writeFileSync(f.path, "{}");
  f.looks(2 * LOOK);
  assert.equal(f.opened.length, 0);
});

test("W1-T18351: a report that fails is tried again, less often each time, and files one issue", (t) => {
  let online = false, tries = 0;
  const f = fixture(t, { create: () => { tries++; if (!online) throw new Error("no network"); return "https://example.invalid/issues/7"; } });
  f.watch().staysUp("plan_run");
  f.looks(IDLE_STAYS_UP_REPORT_MS + 3 * IDLE_LOOK_GAP_MS);
  assert.equal(tries, 3, "at the bound, 30 minutes later, and an hour after that");
  online = true;
  f.looks(4 * IDLE_LOOK_GAP_MS - LOOK);
  assert.equal(tries, 3);
  f.looks(IDLE_STAYS_UP_REPORT_MS);
  assert.equal(tries, 4);
  assert.deepEqual(f.rows().map((row) => row.delivered), [false, false, false, true]);
  f.watch().ended();
  assert.deepEqual(f.closed, ["https://example.invalid/issues/7"]);
});

test("W1-T18351: a close that fails is tried again after the daemon parked, also while a new stretch runs", (t) => {
  let online = false;
  const closed: string[] = [];
  const f = fixture(t, { closeWithComment: (url) => { if (!online) throw new Error("no network"); closed.push(url); } });
  f.watch().staysUp("plan_run");
  f.looks(IDLE_STAYS_UP_REPORT_MS);
  f.watch().ended();
  f.watch().ended();
  assert.deepEqual(f.rows().map((row) => row.delivered), [true, false], "a failed close is not tried again at once");
  assert.match(String(f.rows()[1]!.failure), /no network/);
  online = true;
  f.watch().staysUp("plan_run");
  assert.deepEqual(closed, []);
  f.looks(IDLE_LOOK_GAP_MS);
  assert.deepEqual(closed, ["https://example.invalid/issues/1"]);
  f.watch().ended();
  assert.equal(existsSync(f.path), false);
  assert.equal(closed.length, 1);
});

test("W1-T18351: an issue gateway that cannot close is recorded, not thrown", (t) => {
  const f = fixture(t, { closeWithComment: undefined });
  f.watch().staysUp("plan_run");
  f.looks(IDLE_STAYS_UP_REPORT_MS);
  f.watch().ended();
  assert.match(String(f.rows()[1]!.failure), /cannot close/);
});

test("W1-T18351: a record that cannot be read is an error, not a new stretch", (t) => {
  const f = fixture(t);
  assert.throws(() => idleStaysUpWatch({ path: f.dir, clock: fixedClock(START), owner: "acme", repo: "shop", ledgerPath: join(f.dir, "l"), runId: "R" }).ended(), /EISDIR/);
});

/** What the real loop of an idle product daemon tells the watch. */
async function idle(t: TestContext, over: Partial<DaemonDeps>, merged = true) {
  const f = fixture(t);
  const file = join(f.dir, "tasks.yaml");
  writeFileSync(file, "- id: SITE-T1\n  title: One task\n  repo: remudero-site\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n");
  let slept = 0;
  const told: string[] = [], steps: string[] = [];
  await runDaemon(loadPlan(file), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => merged,
    runOne: async (id) => { throw new Error(`unexpected dispatch of ${id}`); },
    isCreditIndeterminate: () => false,
    readLedgerLines: () => [],
    confirmedOpenPrCount: () => 0,
    idleStarvedSupervised: true,
    targetRepo: "remudero-site",
    idleStaysUp: { staysUp: (reason) => { told.push(reason); }, ended: () => { told.push("ended"); } },
    checkStop: () => slept >= 2 ? "test stop" : undefined,
    sleep: async () => { slept++; },
    log: (step) => { steps.push(step); },
    ...over,
  });
  return { told, steps };
}

test("W1-T18351: the loop tells the watch each look that did not park, and that a park ended the stretch", async (t) => {
  assert.deepEqual((await idle(t, { drainedQueuePlan: async () => ({ instance: "site", outcome: "refused", reason: "a plan run is live", hold: true }) })).told, ["plan_run", "plan_run"]);
  assert.deepEqual((await idle(t, {})).told, ["ended"]);
  assert.deepEqual((await idle(t, { isCreditIndeterminate: undefined, confirmedOpenPrCount: () => { throw new Error("no board"); } })).told, ["unassessed", "unassessed"]);
});

test("W1-T18351: an open pull request is work, so it ends the stretch", async (t) => {
  assert.deepEqual((await idle(t, { confirmedOpenPrCount: () => 1 })).told, ["ended", "ended"]);
});

test("W1-T18351: a watch that fails costs a row and never the loop", async (t) => {
  const failing = () => { throw new Error("disk full"); };
  const run = await idle(t, { idleStaysUp: { staysUp: failing, ended: failing } });
  assert.ok(run.steps.includes("daemon.idle_stays_up.failed"));
  assert.ok(run.steps.includes("daemon.idle_starved.enter"));
});
