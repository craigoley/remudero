/**
 * W1-T16866 — the gateway's liveness watch reads each watched instance's live ledger from where its last
 * check stopped, and parses an in-window rotation once, with the verdicts a whole re-read gives.
 *
 * Every fixture is shaped like a fleet instance's state directory: a live `ledger.ndjson` where the few
 * liveness rows (`sweep.summary`, `cli.invoked` verb daemon, `daemon.start`) sit among larger rows of other
 * steps, and a rotation cut by the real `rotateLedger`, so the new live file opens with its carried rows.
 */
import { escalateIntoPrivate } from "#test/helpers/private-escalation-route.js";
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import * as liveness from "#src/lib/fleet-liveness.js";
import { LIVENESS_WINDOW_MS, evaluateFleetLiveness, readLivenessRows, type LivenessInstance, type LivenessRow, type ReadLastRows } from "#src/lib/fleet-liveness.js";
import { livenessInstances, watchInstanceLiveness } from "#src/lib/instance-gateway.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { realLedgerFs } from "#src/lib/ledger-union.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { withTempDir } from "#src/lib/tmp.js";

// An escalation files in the host's escalation repository; this suite's gh fixture answers for any.
escalateIntoPrivate("craigoley/remudero-ops");

// A fixed instant well before the real clock, so the real rotation never heals its archive's name.
const T0 = Date.parse("2026-10-01T12:00:00.000Z");
const MINUTE = 60_000;
// live-ledger-tail.ts re-checks and re-records a 64-byte head and a 64-byte anchor around each read.
const ANCHOR_READ_BYTES = 4 * 64;
const HOST = "e659b22b855c";

const iso = (ms: number): string => new Date(ms).toISOString();

/** A sweep's closing row, as sweep.ts's summary log writes it through the daemon's ledger envelope. */
function sweepRow(ms: number, pid: number, pollIntervalMs?: number): LivenessRow {
  return {
    ts: iso(ms), host: HOST, actor: "daemon", actor_pid: pid, run_id: `DAEMON-${pid}`, task_id: "DAEMON", step: "sweep.summary", lane: "daemon",
    merge: 0, wait: 3, fix: 1, review: 1, none: 4, total: 9, actions_taken: 1, actions_failed: 0, head_reads: 12, head_reads_skipped: 31,
    ...(pollIntervalMs === undefined ? {} : { poll_interval_ms: pollIntervalMs }),
  };
}

/** A healthy boot: the operator CLI's `cli.invoked` (verb daemon), then the same process's `daemon.start`. */
function bootPair(ms: number, pid: number): LivenessRow[] {
  return [
    { ts: iso(ms), host: HOST, actor: "operator", actor_pid: pid, run_id: `CLI-${ms}`, task_id: "CLI", step: "cli.invoked", verb: "daemon", argv_shape: ["--repo", "<arg>", "--allow-self-target"] },
    { ts: iso(ms + 900), host: HOST, actor: "daemon", actor_pid: pid, run_id: `DAEMON-${pid}`, task_id: "DAEMON", step: "daemon.start", lane: "daemon", poll_interval_ms: 60_000, repo: "remudero-ops" },
  ];
}

/** A boot that died before `daemon.start`, as the 2026-09-23 crash loop's boots did. */
function crashBoot(ms: number, pid: number): LivenessRow {
  return { ts: iso(ms), host: HOST, actor: "operator", actor_pid: pid, run_id: `CLI-${ms}`, task_id: "CLI", step: "cli.invoked", verb: "daemon", argv_shape: ["--repo", "<arg>"] };
}

const FRAMES = ["checkInstanceLiveness", "evaluateFleetLiveness", "readLedgerUnionRecordsSync", "commitClosed", "runStepsSync", "scanLedgerBuffer"];
/** One of the ~1.3 KB rows of other steps that make up most of a live ledger's bytes. */
function otherRow(ms: number, i: number, pid: number): LivenessRow {
  const step = ["runtime.loop_stall_profile", "dispatch.pick_scored", "github.read"][i % 3];
  return {
    ts: iso(ms), host: HOST, actor: "daemon", actor_pid: pid, run_id: `DAEMON-${pid}`, task_id: `W1-T${16000 + (i % 700)}`, step, lane: "daemon",
    frames: Array.from({ length: 14 }, (_, k) => ({ name: FRAMES[(i + k) % FRAMES.length], url: `file:///app/dist/src/lib/module-${k}.js`, self_ms: (i * 7 + k) % 97 })),
  };
}

/** One minute of a healthy daemon's writes: three larger rows of other steps and the minute's sweep. */
function minuteRows(ms: number, pid: number): LivenessRow[] {
  const minute = Math.floor(ms / MINUTE);
  return [otherRow(ms + 5_000, minute, pid), otherRow(ms + 20_000, minute + 1, pid), otherRow(ms + 35_000, minute + 2, pid),
    sweepRow(ms + 50_000, pid, minute % 10 === 0 ? 60_000 : undefined)];
}

const ndjson = (rows: readonly LivenessRow[]): string => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

function minutes(fromMs: number, toMs: number, pid: number): LivenessRow[] {
  const rows: LivenessRow[] = [];
  for (let ms = fromMs; ms < toMs; ms += MINUTE) rows.push(...minuteRows(ms, pid));
  return rows;
}

interface Fleet { stateBase: string; registryPath: string; ledgerPath: string; live: (name: string) => string; state: (name: string) => string }

/** A registry naming core and the watched instances, a state directory for each, and the gateway's own ledger. */
function fleet(dir: string, names: readonly string[]): Fleet {
  const stateBase = join(dir, "instances");
  const state = (name: string): string => join(stateBase, name, "state");
  for (const name of ["core", ...names]) {
    mkdirSync(state(name), { recursive: true });
    writeFileSync(join(state(name), "ledger.ndjson"), "");
  }
  const registryPath = join(dir, "daemon-instances.yaml");
  const entry = (name: string, repo: string) => [`  ${name}:`, `    repo: ${repo}`, `    project: remudero`, `    github_repo: craigoley/${repo}`, `    state_dir: /host/${name}-state`];
  writeFileSync(registryPath, ["instances:", ...entry("core", "remudero"), ...names.flatMap((name) => entry(name, `remudero-${name}`)), ""].join("\n"));
  const ledgerPath = join(dir, "gateway-ledger.ndjson");
  writeFileSync(ledgerPath, "");
  return { stateBase, registryPath, ledgerPath, state, live: (name) => join(state(name), "ledger.ndjson") };
}

/** Cut a rotation with the real rotator, which archives the live bytes and writes back the carried rows. */
function rotate(livePath: string, atMs: number): string {
  const before = new Set(readdirSync(join(livePath, "..")));
  assert.equal(rotateLedger(livePath, { ceilingBytes: 100_000, smoothingWindowMs: 0, now: () => new Date(atMs) }).rotated, true, "positive control: the real rotation ran");
  const archives = readdirSync(join(livePath, "..")).filter((name) => !before.has(name) && name.endsWith(".ndjson.gz"));
  assert.equal(archives.length, 1, `one new gzip rotation: ${JSON.stringify(archives)}`);
  return join(livePath, "..", archives[0]);
}

/** A recording `gh`: an empty open-issue list and a created issue URL. */
function fakeGh(): { calls: string[][]; gh: (args: string[]) => string } {
  const calls: string[][] = [];
  return {
    calls,
    gh(args) {
      calls.push(args);
      if (args[0] === "api") return "[]";
      if (args[0] === "issue" && args[1] === "create") return "https://github.com/craigoley/remudero-ops/issues/9001\n";
      return "";
    },
  };
}

/** The watch on a captured timer and an injected clock; each `tickAt` is one minute-timer firing. */
function watch(f: Fleet, gh: (args: string[]) => string, log: (step: string, extra?: Record<string, unknown>) => void) {
  let nowMs = T0;
  let run: (() => void) | undefined;
  const stop = watchInstanceLiveness({
    registryPath: f.registryPath,
    stateBase: f.stateBase,
    ledgerPath: f.ledgerPath,
    gh,
    log,
    clock: { now: () => nowMs, date: () => new Date(nowMs), iso: () => iso(nowMs) },
    every: (fn) => {
      run = fn;
      return () => {};
    },
  });
  return {
    stop,
    tickAt(atMs: number): void {
      nowMs = atMs;
      withLiveWritesAllowed(() => run!());
    },
  };
}

/** What one tick read: bytes `node:fs` readSync returned per file, and every path read through the reader's fs seam. */
function readDuring(t: TestContext, fn: () => void): { bytes: Map<string, number>; seamPaths: string[]; gunzips: number } {
  const bytes = new Map<string, number>();
  const opened = new Map<number, string>();
  const seamPaths: string[] = [];
  let gunzips = 0;
  const realOpen = fs.openSync;
  const realRead = fs.readSync;
  const open = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = (realOpen as (...a: unknown[]) => number)(...args);
    opened.set(fd, String(args[0]));
    return fd;
  });
  const read = t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
    const n = (realRead as (...a: unknown[]) => number)(...args);
    const path = opened.get(args[0]) ?? `fd:${args[0]}`;
    bytes.set(path, (bytes.get(path) ?? 0) + n);
    return n;
  });
  const readFile = realLedgerFs.readFileSync;
  const gunzip = realLedgerFs.gunzipSync;
  const seamRead = t.mock.method(realLedgerFs, "readFileSync", (path: string) => {
    seamPaths.push(path);
    return readFile(path);
  });
  const seamGunzip = t.mock.method(realLedgerFs, "gunzipSync", (buf: Buffer) => {
    gunzips++;
    return gunzip(buf);
  });
  syncBuiltinESMExports();
  try {
    fn();
  } finally {
    for (const mock of [open, read, seamRead, seamGunzip]) mock.mock.restore();
    syncBuiltinESMExports();
  }
  return { bytes, seamPaths, gunzips };
}

/** The rotator's sidecars, which the union's listing reads to classify the directory, are not ledger rows. */
const isSidecar = (path: string): boolean => /\.ndjson\.(carried|retained-steps)\.json$/.test(path);
const rowFileBytes = (bytes: Map<string, number>): Record<string, number> =>
  Object.fromEntries([...bytes].filter(([path]) => !isSidecar(path)));

test("W1-T16866 criterion 1: the watch's second tick reads no ledger byte it already read and no byte of an in-window rotation, and a later tick reads only what was appended", async (t) => {
  await withTempDir("liveness-watch-incremental", async (dir) => {
    const f = fleet(dir, ["ops", "console"]);
    writeFileSync(f.live("ops"), ndjson([...bootPair(T0 - 100 * MINUTE, 88), ...minutes(T0 - 100 * MINUTE, T0 - 20 * MINUTE, 88)]));
    const rotation = rotate(f.live("ops"), T0 - 20 * MINUTE);
    appendFileSync(f.live("ops"), ndjson(minutes(T0 - 20 * MINUTE, T0, 88)));
    writeFileSync(f.live("console"), ndjson([...bootPair(T0 - 90 * MINUTE, 88), ...minutes(T0 - 90 * MINUTE, T0, 88)]));
    const liveBytes = statSync(f.live("ops")).size + statSync(f.live("console")).size;
    const logged: string[] = [];
    const { calls, gh } = fakeGh();
    const w = watch(f, gh, (step) => logged.push(step));
    try {
      const first = readDuring(t, () => w.tickAt(T0));
      const firstTotal = [...first.bytes.values()].reduce((a, b) => a + b, 0);
      assert.ok(firstTotal >= liveBytes + statSync(rotation).size,
        `positive control: the first tick reads both live ledgers and the rotation: ${firstTotal} of ${liveBytes} + ${statSync(rotation).size} bytes`);
      assert.equal(first.bytes.get(rotation), statSync(rotation).size, "positive control: the byte count sees the rotation's file");
      assert.ok(first.seamPaths.includes(rotation), `positive control: the first tick parses the in-window rotation through the reader's fs seam: ${JSON.stringify(first.seamPaths)}`);
      assert.equal(first.gunzips, 1);

      const idle = readDuring(t, () => w.tickAt(T0 + MINUTE));
      assert.deepEqual(rowFileBytes(idle.bytes), {}, "a tick over no appended byte reads no byte of either live ledger or of the rotation");
      assert.deepEqual(idle.seamPaths.filter((path) => !isSidecar(path)), [], "nor any ledger file through the reader's fs seam");
      assert.equal(idle.gunzips, 0, "nor decompresses the rotation again");

      const appended = ndjson(minuteRows(T0 + MINUTE, 88));
      appendFileSync(f.live("ops"), appended);
      const added = Buffer.byteLength(appended);
      const next = readDuring(t, () => w.tickAt(T0 + 2 * MINUTE));
      const opsRead = next.bytes.get(f.live("ops")) ?? 0;
      assert.ok(opsRead >= added && opsRead <= added + ANCHOR_READ_BYTES,
        `the tick after an append reads the ${added} appended bytes plus the tail's anchor: ${opsRead} bytes of ${statSync(f.live("ops")).size}`);
      assert.deepEqual(rowFileBytes(next.bytes), { [f.live("ops")]: opsRead }, "and no byte of the other live ledger or of the rotation");
      assert.deepEqual(next.seamPaths.filter((path) => !isSidecar(path)), []);
      assert.equal(next.gunzips, 0);
      await new Promise((resolve) => setImmediate(resolve)); // The async gateway confirms the repository before it lists.
      assert.deepEqual(calls.map((args) => args[0]), ["api", "api"], "both instances judged healthy: one read of each one's open pages at the start (W1-T17725), nothing escalated");
      assert.deepEqual(logged, [], "and none unreadable");
    } finally {
      w.stop();
    }
  });
});

test("W1-T16866 criterion 2: across appends, a real rotation, a torn final line and rows ageing out, every verdict equals the whole-union read's, a row stamped exactly at the window's start included", async (t) => {
  t.mock.method(console, "error", () => {});
  await withTempDir("liveness-reader-verdicts", (dir) => {
    const f = fleet(dir, ["ops", "console"]);
    const instances: LivenessInstance[] = livenessInstances({ registryPath: f.registryPath, stateBase: f.stateBase });
    assert.deepEqual(instances.map((i) => i.name), ["ops", "console"]);
    // The boundary row: a crash boot the tick at T0 + 4 min sees exactly at its window's start.
    const boundaryMs = T0 + 4 * MINUTE - LIVENESS_WINDOW_MS;
    writeFileSync(f.live("ops"), ndjson([
      ...bootPair(T0 - 85 * MINUTE, 88), ...minutes(T0 - 85 * MINUTE, boundaryMs, 88), crashBoot(boundaryMs, 89),
      ...minutes(boundaryMs, T0 - 10 * MINUTE, 88), ...bootPair(T0 - 10 * MINUTE, 90), ...minutes(T0 - 10 * MINUTE, T0, 90),
    ]));
    writeFileSync(f.live("console"), ndjson([...bootPair(T0 - 70 * MINUTE, 88), ...minutes(T0 - 70 * MINUTE, T0, 88)]));
    const reader: ReadLastRows = liveness.createLivenessRowReader();
    const judged: string[] = [];
    const tick = (nowMs: number, label: string) => {
      const whole = evaluateFleetLiveness(instances, readLivenessRows, nowMs);
      assert.deepEqual(evaluateFleetLiveness(instances, reader, nowMs), whole, `${label}: every instance's verdict`);
      judged.push(`${label}:${whole.map((r) => `${r.state}/${r.bootsLastHour}`).join(",")}`);
      return whole;
    };
    const append = (atMs: number) => {
      appendFileSync(f.live("ops"), ndjson(minuteRows(atMs, 90)));
      appendFileSync(f.live("console"), ndjson(minuteRows(atMs, 88)));
    };

    tick(T0, "first read");
    append(T0);
    tick(T0 + MINUTE, "appended");
    append(T0 + MINUTE);
    const torn = JSON.stringify(sweepRow(T0 + 2 * MINUTE - 1_000, 90));
    appendFileSync(f.live("ops"), torn.slice(0, 70));
    tick(T0 + 2 * MINUTE, "torn final line");
    appendFileSync(f.live("ops"), `${torn.slice(70)}\n`);
    append(T0 + 2 * MINUTE);
    tick(T0 + 3 * MINUTE, "torn line completed");
    append(T0 + 3 * MINUTE);
    const atBoundary = T0 + 4 * MINUTE;
    const [ops] = tick(atBoundary, "boundary");
    const sinceMs = atBoundary - LIVENESS_WINDOW_MS;
    const rows = readLivenessRows(instances[0], sinceMs);
    assert.ok(rows.some((row) => row.ts === iso(sinceMs)), "positive control: the whole read keeps a row stamped exactly at the window's start");
    assert.notDeepEqual(liveness.judgeInstanceLiveness(instances[0], rows.filter((row) => row.ts !== iso(sinceMs)), atBoundary), ops,
      "positive control: that row changes the verdict");

    const rotation = rotate(f.live("ops"), T0 + 5 * MINUTE);
    assert.match(readFileSync(f.live("ops"), "utf8"), /"step":"daemon\.start"/, "positive control: the new live file opens with carried rows");
    append(T0 + 5 * MINUTE);
    tick(T0 + 6 * MINUTE, "rotated");
    append(T0 + 6 * MINUTE);
    tick(T0 + 7 * MINUTE, "appended after the rotation");
    append(T0 + 30 * MINUTE);
    tick(T0 + 31 * MINUTE, "older rows aged out");
    tick(T0 + 66 * MINUTE, "the rotation left the window");
    assert.ok(statSync(rotation).size > 0);
    assert.deepEqual(judged.at(-1), "the rotation left the window:down/0,down/0", "positive control: a silent fleet is judged down");
  });
});

test("W1-T16866 criterion 3: an instance whose live ledger is missing is logged unreadable and judged nothing, and judged again once it reappears", async (t) => {
  await withTempDir("liveness-watch-unreadable", (dir) => {
    const f = fleet(dir, ["ops"]);
    const loop = Array.from({ length: 12 }, (_, i) => crashBoot(T0 - 40 * MINUTE + i * 150_000, 88 + (i % 2)));
    writeFileSync(f.live("ops"), ndjson([...minutes(T0 - 90 * MINUTE, T0 - 45 * MINUTE, 88), ...loop]));
    const logged: Array<[string, Record<string, unknown> | undefined]> = [];
    const { calls, gh } = fakeGh();
    const created = () => calls.filter((a) => a[0] === "issue" && a[1] === "create").length;
    const recovered = () => readFileSync(f.ledgerPath, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "fleet.instance_recovered");
    const w = watch(f, gh, (step, extra) => logged.push([step, extra]));
    try {
      w.tickAt(T0);
      assert.equal(created(), 1, "positive control: the crash-looping instance is judged down and escalated");
      assert.equal(logged.length, 0, "a readable instance is not logged unreadable");

      rmSync(f.live("ops"));
      w.tickAt(T0 + MINUTE);
      assert.deepEqual(logged.map(([step]) => step), ["fleet.instance_unreadable"]);
      assert.match(String(logged[0][1]?.reason), /no ledger is readable under .*ops/);
      assert.equal(logged[0][1]?.instance, "ops");
      assert.equal(created(), 1, "an unreadable instance opens nothing");
      assert.deepEqual(recovered(), [], "and is judged nothing, so it is not called recovered either");

      writeFileSync(f.live("ops"), ndjson([...bootPair(T0 - 3 * MINUTE, 91), ...minutes(T0 - 3 * MINUTE, T0 + MINUTE, 91)]));
      w.tickAt(T0 + 2 * MINUTE);
      assert.equal(logged.length, 1, "the reappeared ledger reads");
      assert.deepEqual(recovered().map((row) => [row.instance, row.last_sweep_age_ms, row.boots_last_hour]), [["ops", 70_000, 1]],
        "and is judged from its own rows");
    } finally {
      w.stop();
    }
  });
});
