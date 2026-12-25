import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { test, type TestContext } from "node:test";

import { createHostHeadroomPage } from "#src/lib/escalation-catalogue.js";

const MIN = 60_000;
const NOW = Date.now();
const HOLD = { reason: "daemon.memory_governor", freeLanes: 2, dispatchable: 1, evidence: {} };

test("W1-T18728: the symptom is still recorded when its failure occurs", async (t) => {
  for (const delivered of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t18728-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.ndjson");
    writeFileSync(ledgerPath, "");
    const page = createHostHeadroomPage({ repository: "test/remudero", ledgerPath }, {
      issues: {
        listOpen: async () => [],
        create: async () => {
          if (!delivered) throw new Error("GitHub refused the issue");
          return "https://github.com/test/remudero/issues/1";
        },
      },
      readHost: () => ({}),
      readProcesses: async () => [],
    });
    const rows = (): Array<Record<string, unknown>> => readFileSync(ledgerPath, "utf8").split("\n")
      .filter((line) => line.includes('"dispatch.host_headroom.escalated"')).map((line) => JSON.parse(line));

    // With no history the bound is the 60 minute fallback: a hold at the bound is no failure.
    await page.observe(NOW, HOLD);
    assert.equal((await page.observe(NOW + 60 * MIN, HOLD)).delivering, undefined);
    assert.deepEqual(rows(), []);

    await (await page.observe(NOW + 61 * MIN, HOLD)).delivering;
    assert.equal(rows().length, 1, `delivered=${delivered}`);
    const [row] = rows();
    assert.equal(row!.reason, HOLD.reason);
    assert.equal(row!.duration_ms, 61 * MIN);
    assert.equal(row!.bound_ms, 60 * MIN);
    assert.equal(row!.delivered, delivered);
  }
});

const START = { run_id: "run-1", task_id: "W1-T1", step: "run.start", lane: "run-task", repo: "remudero", actor: "run_child" };
const startLine = (at: number): string => `${JSON.stringify({ ts: new Date(at).toISOString(), ...START })}\n`;
const archiveName = (at: number): string => `ledger.${new Date(at).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`;

/** A page with a filed-issue count and its ledger. No scan calls `recover`, as when the daemon's scan missed the start. */
function heldPage(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t18728-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const bodies: string[] = [];
  const page = createHostHeadroomPage({ repository: "test/remudero", ledgerPath }, {
    issues: {
      listOpen: async () => [],
      create: async (_title, body) => {
        bodies.push(body);
        return "https://github.com/test/remudero/issues/1";
      },
    },
    readHost: () => ({}),
    readProcesses: async () => [],
  });
  const steps = (step: string): Array<Record<string, unknown>> => readFileSync(ledgerPath, "utf8").split("\n")
    .filter((line) => line.includes(`"${step}"`)).map((line) => JSON.parse(line));
  const start = (at: number): void => appendFileSync(ledgerPath, startLine(at));
  return { page, bodies, steps, start, dir };
}

test("W1-T18728: dispatch.host_headroom.escalated no longer recurs", async (t) => {
  const { page, bodies, steps, start } = heldPage(t);
  await page.observe(NOW, HOLD);
  start(NOW + 40 * MIN);
  await (await page.observe(NOW + 61 * MIN, HOLD)).delivering;

  assert.deepEqual(steps("dispatch.host_headroom.escalated"), []);
  assert.equal(bodies.length, 0);
  assert.deepEqual(steps("dispatch.host_headroom.recovered").map((row) => row.duration_ms), [40 * MIN]);

  // The next held observation begins a new hold, which pages once it really outlasts the bound.
  await page.observe(NOW + 62 * MIN, HOLD);
  await (await page.observe(NOW + 123 * MIN, HOLD)).delivering;
  assert.deepEqual(steps("dispatch.host_headroom.escalated").map((row) => row.duration_ms), [61 * MIN]);
  assert.equal(bodies.length, 1);
});

test("W1-T18728: a build start after the judged observation does not withdraw its page", async (t) => {
  const { page, steps, start, dir } = heldPage(t);
  await page.observe(NOW, HOLD);
  appendFileSync(join(dir, "ledger.ndjson"), '{"step":"run.start"\n'); // a torn row is no evidence of a start
  start(NOW + 62 * MIN);
  await (await page.observe(NOW + 61 * MIN, HOLD)).delivering;
  assert.equal(steps("dispatch.host_headroom.escalated").length, 1);
});

test("W1-T18728: a start that rotated out of the live ledger still ends the hold", async (t) => {
  const { page, bodies, steps, dir } = heldPage(t);
  await page.observe(NOW, HOLD);
  writeFileSync(join(dir, archiveName(NOW + 45 * MIN)), gzipSync(startLine(NOW + 40 * MIN)));
  await (await page.observe(NOW + 61 * MIN, HOLD)).delivering;
  assert.equal(bodies.length, 0);
  assert.equal(steps("dispatch.host_headroom.recovered").length, 1);
});

test("W1-T18728: an unreadable ledger still pages and names what was not checked", async (t) => {
  const { page, bodies, steps, dir } = heldPage(t);
  await page.observe(NOW, HOLD);
  writeFileSync(join(dir, archiveName(NOW + 45 * MIN)), "not gzip");
  await (await page.observe(NOW + 61 * MIN, HOLD)).delivering;
  assert.equal(steps("dispatch.host_headroom.escalated").length, 1);
  assert.match(bodies[0]!, /could not be verified \(1 ledger source\(s\) unread\)/);
});
