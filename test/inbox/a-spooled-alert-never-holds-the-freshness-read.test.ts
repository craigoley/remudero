/**
 * W1-T18107: the daemon's freshness read waited for the escalation spool's drain, and the drain waits
 * for a worker to judge each alert. On 2026-12-23 that held the restart decision for 384 s and 1,182 s.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { configureEscalationTriage, type AsyncIssueGateway, type Escalation, type EscalationJudgeVerdict } from "#src/lib/escalate.js";
import {
  ESCALATION_SPOOL_DRAIN_PASS,
  escalationSpoolDir,
  escalationSpoolDrain,
  spoolEscalation,
  withEscalationSpoolDrain,
} from "#src/lib/host-escalation-spool.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

process.env.RMD_ESCALATION_REPOSITORY ??= "o/r";
const clock = fixedClock(Date.parse("2026-12-23T00:58:00Z"));
const DELIVER: EscalationJudgeVerdict = { decision: "deliver", reason: "the operator should see it" };
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Three spooled alerts, a fleet that records what it opened, and the daemon's freshness read over them. */
function spooledAlerts(t: TestContext, judge: (e: Escalation) => Promise<EscalationJudgeVerdict>) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}spool-freshness-`));
  configureEscalationTriage(() => ({ judge }));
  t.after(() => {
    configureEscalationTriage(undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  for (const name of ["ONE", "TWO", "THREE"]) {
    spoolEscalation(dir, {
      class: "BLOCKED", taskId: `HOST-ALERT-${name}`, summary: `alert ${name}`, detail: `detail ${name}`,
      options: [{ label: "free memory", detail: "stop a container" }], recommendation: "free memory",
    }, { source: "deploy-run", host: "fleet-host", clock });
  }
  const opened: string[] = [];
  const issues: AsyncIssueGateway = {
    create: (title) => { opened.push(/HOST-ALERT-[A-Z]+/.exec(title)![0]); return `https://github.com/o/r/issues/${opened.length}`; },
    listOpen: async () => [],
    comment: async () => {},
  };
  const pending = (): string[] => readdirSync(escalationSpoolDir(dir)).filter((n) => n.endsWith(".json")).sort();
  const passEnded = async (): Promise<void> => {
    while (!existsSync(join(escalationSpoolDir(dir), ESCALATION_SPOOL_DRAIN_PASS))) await turn();
  };
  const read = withEscalationSpoolDrain(async () => "restart due", escalationSpoolDrain({ stateDir: dir, ledgerPath: join(dir, "ledger.ndjson"), issues: () => issues, clock }));
  return { read, opened, pending, passEnded };
}

test("W1-T18107: the freshness read answers while a spooled alert is still being delivered", async (t) => {
  let judged = 0;
  let release: (v: EscalationJudgeVerdict) => void = () => {};
  const slow = new Promise<EscalationJudgeVerdict>((resolve) => (release = resolve));
  const spool = spooledAlerts(t, () => { judged += 1; return slow; });
  let answer = "none";
  void spool.read().then((value) => { answer = value; });
  while (judged === 0) await turn();
  await turn();
  assert.equal(answer, "restart due", "the read did not wait for the judge");
  assert.equal(await spool.read(), "restart due");
  await turn();
  assert.equal(judged, 1, "the next read starts no second pass");
  assert.equal(spool.pending().length, 3, "nothing leaves the spool before it is delivered");
  release(DELIVER);
  await spool.passEnded();
  assert.equal(spool.opened.length, 3);
});

test("W1-T18107: every alert is delivered in order past a slow judge and a failed one", async (t) => {
  const asked: string[] = [];
  const spool = spooledAlerts(t, async (e) => {
    asked.push(e.taskId);
    if (asked.length === 1) for (let i = 0; i < 20; i += 1) await turn();
    if (asked.length === 2) throw new Error("the judge's worker died");
    return DELIVER;
  });
  assert.equal(spool.pending().length, 3);
  void spool.read();
  await spool.passEnded();
  assert.equal(new Set(asked).size, 3, "each alert is judged once");
  assert.deepEqual(spool.opened, asked, "each is delivered before the next is judged");
  assert.deepEqual(spool.pending(), [], "the spool is empty after one pass");
});

test("W1-T18107: a drain that fails never fails the read or the process", async () => {
  let passes = 0;
  const read = withEscalationSpoolDrain(async () => 7, async () => { passes += 1; throw new Error("EROFS"); });
  assert.equal(await read(), 7);
  await turn();
  assert.equal(await read(), 7);
  assert.equal(passes, 2, "the next read tries again");
});
