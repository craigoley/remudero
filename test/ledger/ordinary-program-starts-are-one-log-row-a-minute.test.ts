// Core starts about 19,000 short programs an hour, and a log row for each was 13% of all it wrote. These tests hold that the
// ordinary ones are one row a minute, that a start with anything unusual keeps its own, and that no start goes uncounted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import {
  bootSpawnHelper, execFileRouted, installedSpawnHelper, installSpawnHelper, routedStarts, startSpawnHelper, stopBootedSpawnHelper,
  summarizeRoutedStarts,
} from "#src/lib/spawn-helper.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const STEP = "spawn.routed";

function captured(): { rows: Row[]; log: (step: string, extra?: Row) => void } {
  const rows: Row[] = [];
  return { rows, log: (step, extra) => void rows.push({ step, ...extra }) };
}
const start = (command: string, sync_ms: number, more: Row = {}): Row => ({ via: "helper", sync_ms, command, ...more });

test("W1-T19727: ordinary starts are written as one row once the minute is over", async () => {
  const { rows, log } = captured();
  const summary = summarizeRoutedStarts(log, 30);
  summary.log(STEP, start("git", 1.5, { kind: "git fetch", asked_by: "asks" }));
  summary.log(STEP, start("git", 0.5, { kind: "git fetch" }));
  summary.log(STEP, start("git", 2.5, { kind: "git fetch" }));
  summary.log(STEP, start("ps", 1));
  summary.log("daemon.alive", { rss: 1 });
  assert.deepEqual(rows, [{ step: "daemon.alive", rss: 1 }], "another step passes at once, and no start is written yet");
  while (rows.length < 2) await delay(5);
  const { window_ms, ...row } = rows[1] as Row;
  assert.ok(Number(window_ms) >= 25, String(window_ms));
  assert.deepEqual(row, { step: STEP, via: "helper", starts: 4, sync_ms: 5.5,
    by: [["git", "git fetch", null, 2, 3, 2.5], ["git", "git fetch", "asks", 1, 1.5, 1.5], ["ps", null, null, 1, 1, 1]] });
  summary.flush();
  assert.equal(rows.length, 2, "a minute without a start writes nothing");
});

/** What the process logs while `work` runs through the helper it started at boot. */
async function bootRows(t: TestContext, work: () => Promise<unknown>): Promise<Row[]> {
  const before = installedSpawnHelper();
  installSpawnHelper(undefined);
  t.after(() => installSpawnHelper(before));
  const { rows, log } = captured();
  const helper = bootSpawnHelper(log, {}, "test.spawn_helper", startSpawnHelper);
  assert.ok(helper);
  try { await work(); } finally { stopBootedSpawnHelper(helper); }
  return rows.filter((row) => row.step === STEP);
}
const options = { encoding: "utf8" as const };
const settles = (call: Promise<unknown>): Promise<unknown> => call.then(() => "ok", () => "failed");

test("W1-T19727: a start that failed or took another way keeps its own row", async (t) => {
  const rows = await bootRows(t, async () => {
    await execFileRouted("true", [], options);
    assert.equal(await settles(execFileRouted("w1-t19727-no-such-program", [], options)), "failed");
    assert.equal(await settles(execFileRouted("sleep", ["5"], { ...options, timeout: 50 })), "failed");
    await execFileRouted("true", [], { ...options, shell: false });
  });
  const own = rows.filter((row) => row.by === undefined).map(({ via, command, reason, error, timed_out }) => ({ via, command, reason, error, timed_out }));
  assert.deepEqual(own, [
    { via: "helper", command: "w1-t19727-no-such-program", reason: undefined, error: "ENOENT", timed_out: undefined },
    { via: "helper", command: "sleep", reason: undefined, error: undefined, timed_out: true },
    { via: "direct", command: "true", reason: "unsupported_option: shell", error: undefined, timed_out: undefined },
  ]);
});

test("W1-T19727: the rows of a process add up to every start it made", async (t) => {
  const rows = await bootRows(t, async () => {
    for (let i = 0; i < 5; i++) await execFileRouted("git", ["--version"], options);
    await settles(execFileRouted("sh", ["-c", "exit 3"], options));
    await execFileRouted("true", [], { ...options, shell: false });
  });
  assert.equal(rows.length, 2, "one summary, written at the stop, and the direct start");
  assert.equal(rows.flatMap(routedStarts).length, 7);
  assert.equal(rows.find((row) => row.by !== undefined)?.starts, 6);
});

test("W1-T19727: a log request counts a summary row as the starts it stands for", async (t) => {
  const { rows, log } = captured();
  const summary = summarizeRoutedStarts(log);
  for (const ms of [1, 2, 6]) summary.log(STEP, start("git", ms, { kind: "git fetch" }));
  summary.log(STEP, start("ps", 4, { asked_by: "asks" }));
  summary.flush();
  const at = "2026-12-27T00:00:00.000Z";
  const old = { step: STEP, ...start("git", 7, { kind: "git fetch" }) };
  const { dir } = writeLedger([old, ...rows].map((row) => ({ ts: at, run_id: "r", task_id: "t", ...row })), { scope: t });
  const ask = async (more: Row): Promise<string> => {
    const text = JSON.stringify({ instance: "core", since: "2026-12-26T23:00:00Z", steps: [STEP], ...more });
    const parsed = parseLogRequest(text);
    assert.ok(parsed.ok);
    return renderLogAnswer("r", text, (await answerLogRequests(dir, [parsed.request]))[0]!, at);
  };
  assert.match(await ask({ form: "count_by", by: ["kind"] }), /\| git fetch \| 4 \|/);
  assert.match(await ask({ form: "count_by", by: ["kind"], where: { asked_by: ["asks"] } }), /\| \(none\) \| 1 \|/);
  assert.match(await ask({ form: "numbers", field: "sync_ms", by: ["kind"] }), /\| git fetch \| 4 \| 16 \|.*\| 7 \|/);
});

test("W1-T19727: a logger that throws costs neither the process nor a later row", () => {
  let broken = true;
  const rows: Row[] = [];
  const summary = summarizeRoutedStarts((step, extra) => { if (broken) throw new Error("disk full"); rows.push({ step, ...extra }); });
  summary.log(STEP, start("git", 1));
  assert.doesNotThrow(summary.flush);
  broken = false;
  summary.log(STEP, start("git", 1));
  summary.flush();
  assert.equal(rows[0]?.starts, 1);
});

test("W1-T19727: a process that ends before its minute is over still writes its starts and adds no exit hook of its own", () => {
  const program = `
    import { bootSpawnHelper, execFileRouted } from "#src/lib/spawn-helper.js";
    const hooks = process.listenerCount("exit");
    bootSpawnHelper((step, extra) => console.log(JSON.stringify({ step, ...extra })), {}, "test.spawn_helper");
    await execFileRouted("true", [], { encoding: "utf8" });
    console.log(JSON.stringify({ step: "hooks", added: process.listenerCount("exit") - hooks }));
    process.exit(0);`;
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const rows = run.stdout.trim().split("\n").map((line) => JSON.parse(line) as Row);
  assert.deepEqual(rows.map((row) => [row.step, row.added ?? row.starts]), [["test.spawn_helper", undefined], ["hooks", 0], [STEP, 1]]);
});
