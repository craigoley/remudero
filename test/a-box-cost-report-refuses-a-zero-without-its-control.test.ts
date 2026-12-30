import { test } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { boxCostReport } from "#scripts/box-cost-report.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const before = { sinceMs: Date.parse("2026-01-01T00:00:00Z"), untilMs: Date.parse("2026-01-02T00:00:00Z") };
const after = { sinceMs: before.untilMs, untilMs: Date.parse("2026-01-03T00:00:00Z") };
const control = (ts: string, ms = 10) => ({ ts, step: "read_model.view_builds", view: "now@core", lane: "heavy", ms, cpuMs: ms / 2,
  body: "PRIVATE PAYLOAD", path: "/private/outside/state", reason: "PRIVATE REASON" });
const rows = [control("2026-01-01T12:00:00Z"), control("2026-01-02T12:00:00Z", 30)];
const proof = "test/a-box-cost-report-refuses-a-zero-without-its-control.test.ts";

test(`${proof}: refuses empty and uncontrolled windows`, async (t) => {
  const empty = writeLedger([], { scope: t });
  await assert.rejects(boxCostReport(empty.dir, before, after), /positive control is zero/);
  empty.append([rows[0]]);
  await assert.rejects(boxCostReport(empty.dir, before, after), /positive control is zero/);
  await assert.rejects(boxCostReport(empty.dir, { sinceMs: NaN, untilMs: 1 }, after), /invalid window/);
  await assert.rejects(boxCostReport(join(empty.dir, "absent"), before, after), /incomplete ledger read/);
});

test(`${proof}: combines gzip, plain and live, carries controls and payload-free deltas`, async (t) => {
  const ledger = writeLedger([rows[1], control("2026-01-03T00:00:00Z", 1000)], { scope: t, rotations: [
    { at: "2026-01-02T00:00:00.000Z", rows: [rows[0]], gz: true },
    { at: "2026-01-03T00:00:00.000Z", rows: [{ ts: "2026-01-02T13:00:00Z", step: "serve.memory", rss_bytes: 100,
      holders: [{ name: "plan-parses", approx_bytes: 70, load_ms: 2, body: "PRIVATE HOLDER" }] }] },
  ] });
  const report = await boxCostReport(ledger.dir, before, after);
  assert.equal(report.before.positiveControl, 1);
  assert.equal(report.after.positiveControl, 1);
  assert.equal(report.before.aggregates[0].fields.ms.sum, 10);
  assert.equal(report.after.aggregates.find((a) => a.holder === "plan-parses")?.fields.load_ms.sum, 2);
  assert.equal(report.deltas.find((a) => a.step === "read_model.view_builds")?.fields.ms.sum, 20);
  for (const group of [...report.before.aggregates, ...report.after.aggregates]) assert.equal(group.positiveControl, 1);
  const output = JSON.stringify(report);
  assert.doesNotMatch(output, /PRIVATE|\/private|body|reason|path/);
  const cli = spawnSync(process.execPath, ["--import", "tsx", "scripts/box-cost-report.ts", ledger.dir,
    ...[before.sinceMs, before.untilMs, after.sinceMs, after.untilMs].map((ms) => new Date(ms).toISOString())],
  { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), report);
});

test(`${proof}: refuses corrupt archives and missing live reads without leaking errors`, async (t) => {
  const ledger = writeLedger(rows, { scope: t });
  const archive = join(ledger.dir, "ledger.2026-01-02T00-00-00-000Z.ndjson.gz");
  writeFileSync(archive, "PRIVATE CORRUPT ARCHIVE");
  await assert.rejects(boxCostReport(ledger.dir, before, after), /incomplete ledger read/);
  unlinkSync(archive);
  unlinkSync(ledger.path);
  await assert.rejects(boxCostReport(ledger.dir, before, after), /incomplete ledger read/);
  const cli = spawnSync(process.execPath, ["--import", "tsx", "scripts/box-cost-report.ts", ledger.dir,
    ...[before.sinceMs, before.untilMs, after.sinceMs, after.untilMs].map((ms) => new Date(ms).toISOString())],
  { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout, "");
  assert.doesNotMatch(cli.stderr, /PRIVATE|ledger\.|\/tmp/);
});
