import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createHostHeadroomPage } from "#src/lib/escalation-catalogue.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const MINUTE = 60_000;
const REPOSITORY = "test/remudero";
const HOLD = { reason: "dispatch.lane_target (host)", freeLanes: 5, dispatchable: 216, evidence: {} };
const ESCALATED = "dispatch.host_headroom.escalated";
const RECOVERED = "dispatch.host_headroom.recovered";
const iso = (at: number) => new Date(at).toISOString();

function heldPage(t: TestContext) {
  const now = Date.now();
  const ledger = writeLedger(Array.from({ length: 5 }, (_, index) => ({
    step: RECOVERED, repository: REPOSITORY, ts: iso(now - (index + 1) * MINUTE), duration_ms: 15 * MINUTE,
  })), { scope: t });
  const issues: string[] = [];
  const page = createHostHeadroomPage({ repository: REPOSITORY, ledgerPath: ledger.path }, {
    issues: {
      listOpen: async () => [],
      create: async (_title, body) => {
        issues.push(body);
        return "https://github.com/test/remudero/issues/1";
      },
    },
    readHost: () => ({}),
    readProcesses: async () => [],
  });
  const breakRotation = (at: number) => {
    const stamp = iso(at).replace(/[:.]/g, "-");
    writeFileSync(join(ledger.dir, `ledger.${stamp}.ndjson.gz`), "unreadable gzip");
  };
  const start = (at: number, repo = "remudero") => ledger.append([{
    step: "run.start", ts: iso(at), lane: "run-task", repo, actor: "run_child", run_id: "build-1", task_id: "W1-T1",
  }]);
  const rows = (step: string): Record<string, unknown>[] => readFileSync(ledger.path, "utf8").trimEnd().split("\n")
    .map(line => JSON.parse(line)).filter(row => row.step === step);
  return { now, page, issues, breakRotation, start, rows };
}

test("W1-T20601: dispatch.host_headroom.escalated no longer recurs", async (t) => {
  const { now, page, issues, breakRotation, start, rows } = heldPage(t);
  await page.observe(now, HOLD);
  breakRotation(now + 9 * MINUTE);
  start(now + 10 * MINUTE);
  await (await page.observe(now + 16 * MINUTE, HOLD)).delivering;

  assert.deepEqual(issues, []);
  assert.deepEqual(rows(ESCALATED), []);
  assert.deepEqual(rows(RECOVERED).filter(row => row.started_run_id === "build-1").map(row => row.duration_ms), [10 * MINUTE]);
});

test("W1-T20601: the symptom is still recorded when its failure occurs", async (t) => {
  const { now, page, issues, breakRotation, start, rows } = heldPage(t);
  await page.observe(now, HOLD);
  breakRotation(now + 9 * MINUTE);
  start(now + 10 * MINUTE);
  await (await page.observe(now + 16 * MINUTE, HOLD)).delivering;

  const since = now + 17 * MINUTE;
  await page.observe(since, HOLD);
  breakRotation(since + 9 * MINUTE);
  start(since + 10 * MINUTE, "other-repo");
  await (await page.observe(since + 16 * MINUTE, HOLD)).delivering;

  assert.deepEqual(rows(ESCALATED).map(row => ({
    since: row.hold_started_at_ms, reason: row.reason, duration: row.duration_ms,
    bound: row.bound_ms, source: row.bound_source, delivered: row.delivered,
  })), [{ since, reason: HOLD.reason, duration: 16 * MINUTE, bound: 15 * MINUTE, source: "p90", delivered: true }]);
  assert.equal(issues.length, 1);
  assert.match(issues[0]!, /Build starts since the hold began could not be verified/);
});
