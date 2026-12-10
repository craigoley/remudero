import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { compactRotations, rotateLedger } from "#src/lib/ledger.js";
import {
  ACTIVITY_RING_ROWS,
  DIR_GATE_RELIST_MS,
  DIR_GATE_SETTLE_MS,
  FUTURE_ROW_TOLERANCE_MS,
  createLedgerProjector,
  isFactStep,
  ledgerLineIdentity,
  openProjectorReadModel as rawOpenProjectorReadModel,
  readModelDigest,
  readTaskActivity,
  RUN_WORKER_PROJECTION,
  runWorkerRow,
  type LedgerProjectorOptions,
} from "#src/lib/ledger-projector.js";
import { acquireLease, ReadModelError, type ReadModelDb } from "#src/lib/read-model-db.js";
import { flushReadModelTransactions } from "#src/lib/read-model-db.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { retainFixture } from "#test/setup/retained-fixtures.js";

const T0 = Date.parse("2026-09-30T12:00:00.000Z");
const LIVE = "ledger.ndjson";

type TestCtx = { after: (fn: () => unknown) => void };
type Retirement = { roots: string[]; releases: Array<() => void> };
const retirements = new WeakMap<TestCtx, Retirement>();
const fixtureOwners = new Map<string, Retirement>();

async function retireFixture(owned: Retirement, settle = flushReadModelTransactions): Promise<void> {
  try {
    const errors: unknown[] = [];
    for (const release of [...owned.releases].reverse()) {
      try { release(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "projector fixture release failed; directories preserved");
    await settle();
  } catch (error) {
    for (const root of owned.roots) retainFixture(root, `projector fixture retirement failed: ${String(error)}`);
    throw error;
  }
  for (const root of owned.roots) {
    rmSync(root, { recursive: true, force: true });
    fixtureOwners.delete(root);
  }
}

function retirement(t: TestCtx): Retirement {
  const existing = retirements.get(t);
  if (existing) return existing;
  const owned: Retirement = { roots: [], releases: [] };
  retirements.set(t, owned);
  t.after(() => retireFixture(owned));
  return owned;
}

function openProjectorReadModel(...args: Parameters<typeof rawOpenProjectorReadModel>): ReadModelDb {
  const owned = fixtureOwners.get(args[0]);
  if (!owned) throw new Error(`projector fixture does not own ${args[0]}`);
  const db = rawOpenProjectorReadModel(...args);
  let released = false;
  owned.releases.push(() => { if (!released) { db.close(); released = true; } });
  return db;
}

function scratch(t: TestCtx, kind: string): string {
  const dir = makeTempDir(kind);
  const owned = retirement(t);
  owned.roots.push(dir);
  fixtureOwners.set(dir, owned);
  return dir;
}

function line(ms: number, step: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ts: new Date(ms).toISOString(), host: "h1", step, ...extra });
}

function body(lines: string[]): string {
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function archiveName(ms: number, suffix = ""): string {
  return `ledger.${new Date(ms).toISOString().replace(/[:.]/g, "-")}${suffix}.ndjson`;
}

interface Store {
  db: ReadModelDb;
  tick: () => ReturnType<ReturnType<typeof createLedgerProjector>["tick"]>;
}

function store(t: TestCtx, ledgerDir: string, clock: Clock, extra: Partial<LedgerProjectorOptions> = {}, stateDir = scratch(t, "projector-state")): Store {
  const db = openProjectorReadModel(stateDir, "core", clock);
  const got = acquireLease(db, { clock });
  if (!got.ok) throw new Error(`lease held by ${got.heldBy}`);
  const projector = createLedgerProjector({ ledgerDir, db, lease: got.lease, clock, ...extra });
  return { db, tick: () => projector.tick() };
}

function count(db: ReadModelDb, table: string): number {
  return Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
}

function rebuildDigest(t: TestCtx, ledgerDir: string, clock: Clock, extra: Partial<LedgerProjectorOptions> = {}): { digest: string; seen: number; transactions: number } {
  const clean = store(t, ledgerDir, clock, extra);
  const { transactions } = clean.tick();
  return { digest: readModelDigest(clean.db), seen: count(clean.db, "seen"), transactions };
}

/** Every distinct line in the three rotation forms, read without the projector: the oracle. */
function distinctUnionLines(ledgerDir: string): Set<string> {
  const out = new Set<string>();
  for (const name of readdirSync(ledgerDir)) {
    if (!/^ledger\.(.+\.)?ndjson(\.gz)?$/.test(name)) continue; // the live file, then both archive forms
    const raw = readFileSync(join(ledgerDir, name));
    const text = (name.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
    for (const l of text.split("\n")) if (l.trim()) out.add(l.trim());
  }
  return out;
}

test("the fact store keeps decision render and panel steps and a line's identity is keyed on its own ts", () => {
  assert.equal(isFactStep("run.start"), true);
  assert.equal(isFactStep("implement.done"), true);
  assert.equal(isFactStep("worker.assignment"), true);
  assert.equal(isFactStep("worker.state"), true, "the now view carries workerState from it");
  assert.equal(isFactStep("panel.operator_agent_proposal"), true);
  assert.equal(isFactStep("worker.activity"), false);
  const a = ledgerLineIdentity(line(T0, "run.start"));
  assert.equal(a.tsMs, T0);
  assert.equal(ledgerLineIdentity('{"step":"no.ts"}').tsMs, 0);
  assert.equal(ledgerLineIdentity('{"ts":"not a time","step":"x"}').tsMs, 0);
  assert.notEqual(a.h, ledgerLineIdentity(line(T0, "run.start", { task_id: "W1-T1" })).h);
});

test("duplicate lines across every rotation form land once", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const shared = [line(T0, "run.start", { task_id: "W1-T1", run_id: "r1" }), line(T0 + 1, "worker.activity", { task_id: "W1-T1" })];
  const own = (n: number) => line(T0 + 100 + n, "verdict", { task_id: `W1-T${n}`, verdict: "merged" });
  writeFileSync(join(ledgerDir, `${archiveName(T0 + 10)}.gz`), gzipSync(body([...shared, own(1)])));
  writeFileSync(join(ledgerDir, archiveName(T0 + 20)), body([...shared, own(2)]));
  writeFileSync(join(ledgerDir, `${archiveName(T0 + 30, "-part-000001")}.gz`), gzipSync(body([...shared, own(3), own(3)])));
  writeFileSync(join(ledgerDir, LIVE), body([...shared, own(4)]));
  mkdirSync(join(ledgerDir, "ledger-superseded"));
  writeFileSync(join(ledgerDir, "ledger-superseded", `${archiveName(T0 - 1)}.gz`), gzipSync(body([own(9)])));

  const s = store(t, ledgerDir, fixedClock(T0 + 60_000));
  const r = s.tick();
  assert.equal(r.archivesRead, 3, "the gz, plain and part-numbered archives were all read");
  assert.ok(r.liveBytes > 0, "and the live file");
  assert.equal(r.lines, 13);
  assert.equal(r.fresh, 6, "2 shared + 4 own lines are distinct; the cold store is never read");
  assert.equal(r.duplicates, 7);
  assert.equal(count(s.db, "seen"), 6);
  assert.equal(count(s.db, "fact"), 5, "worker.activity is identity-only");
  assert.equal(Number(s.db.prepare("SELECT count(*) AS n FROM fact WHERE step = 'run.start'").get()?.n), 1);
  assert.equal(s.tick().fresh, 0, "a second tick over unchanged files adds nothing");
});

test("a row stamped past ingest time plus five minutes is quarantined and counted", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const future = line(T0 + FUTURE_ROW_TOLERANCE_MS + 60_000, "run.start", { task_id: "CLI" });
  const nearFuture = line(T0 + FUTURE_ROW_TOLERANCE_MS - 60_000, "run.start", { task_id: "CLI" });
  writeFileSync(join(ledgerDir, LIVE), body([line(T0 - 1_000, "run.start", { task_id: "CLI" }), future, nearFuture]));

  const s = store(t, ledgerDir, fixedClock(T0));
  const r = s.tick();
  assert.equal(r.quarantined, 1);
  assert.equal(count(s.db, "quarantine"), 1);
  const held = s.db.prepare("SELECT step, ingested_ms, body FROM quarantine").get();
  assert.deepEqual([held?.step, held?.ingested_ms, held?.body], ["run.start", T0, future]);
  assert.equal(count(s.db, "fact"), 2, "the quarantined row is never applied");
  const newest = s.db.prepare("SELECT max(ts_ms) AS m FROM fact").get()?.m;
  assert.equal(newest, T0 + FUTURE_ROW_TOLERANCE_MS - 60_000, "max(ts) is not poisoned by the future row");
  appendFileSync(join(ledgerDir, LIVE), `${future}\n`);
  assert.equal(s.tick().duplicates, 1, "a quarantined row is still deduplicated");
});

test("a SIGKILL after any transaction resumes to the digest of a clean rebuild even between its rows and its checkpoint", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => line(T0 + from + i, i % 3 ? "worker.activity" : "run.start", { task_id: `W1-T${from + i}` }));
  writeFileSync(join(ledgerDir, `${archiveName(T0 + 1_000)}.gz`), gzipSync(body(rows(0, 30))));
  writeFileSync(join(ledgerDir, `${archiveName(T0 + 2_000)}.gz`), gzipSync(body(rows(20, 30))));
  writeFileSync(join(ledgerDir, LIVE), body(rows(40, 40)));
  const chunkBytes = 1_024;
  const expected = rebuildDigest(t, ledgerDir, fixedClock(T0 + 60_000), { chunkBytes });
  assert.ok(expected.transactions >= 6, `two archives and a chunked live file take ${expected.transactions} transactions`);
  const child = join(scratch(t, "projector-child"), "crash.mts");
  const src = (m: string) => JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "lib", m)).href);
  writeFileSync(child, [
    `import { fixedClock } from ${src("clock.ts")};`,
    `import { acquireLease } from ${src("read-model-db.ts")};`,
    `import { createLedgerProjector, openProjectorReadModel } from ${src("ledger-projector.ts")};`,
    "const [ledgerDir, stateDir, killAt, chunkBytes, t0] = process.argv.slice(2);",
    "const clock = fixedClock(Number(t0));",
    "const db = openProjectorReadModel(stateDir, 'core', clock);",
    "const got = acquireLease(db, { clock });",
    "if (!got.ok) process.exit(3);",
    "let n = 0;",
    "const beforeCheckpoint = () => { if (++n === Number(killAt)) process.kill(process.pid, 'SIGKILL'); };",
    "createLedgerProjector({ ledgerDir, db, lease: got.lease, clock, chunkBytes: Number(chunkBytes), beforeCheckpoint }).tick();",
    "process.exit(4);",
  ].join("\n"));

  let killed = 0;
  const killPoints = [1, Math.ceil(expected.transactions / 2), expected.transactions];
  for (const killAt of killPoints) {
    const stateDir = scratch(t, "projector-state");
    const run = spawnSync(process.execPath, ["--no-warnings", "--import", "tsx", child, ledgerDir, stateDir, String(killAt), String(chunkBytes), String(T0 + 60_000)], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(run.signal, "SIGKILL", `the child died mid-transaction ${killAt} (status ${run.status}, stderr ${run.stderr})`);
    killed++;
    const resumed = store(t, ledgerDir, fixedClock(T0 + 120_000), { chunkBytes }, stateDir);
    const before = count(resumed.db, "seen");
    assert.ok(before < expected.seen, `the killed transaction ${killAt} committed nothing (${before} of ${expected.seen})`);
    resumed.tick();
    assert.equal(readModelDigest(resumed.db), expected.digest, `resume after a kill in transaction ${killAt}`);
  }
  assert.equal(killed, killPoints.length);
});

test("an incremental run across many rotations is identical to a clean rebuild", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const livePath = join(ledgerDir, LIVE);
  const clock = fixedClock(T0 + 3_600_000);
  const s = store(t, ledgerDir, clock);
  let at = T0;
  let restarts = 0;
  let duplicates = 0;
  for (let round = 0; round < 8; round++) {
    for (let i = 0; i < 12; i++) {
      at += 1_000;
      const task = { task_id: `W1-T${round}`, run_id: `run-${round}-${i}` };
      appendFileSync(livePath, `${line(at, i % 4 === 0 ? "run.start" : "worker.activity", task)}\n`);
      if (i % 5 === 0) appendFileSync(livePath, `${line(at, "worker.activity", task)}\n`);
      if (i === 6) duplicates += s.tick().duplicates;
    }
    const rotated = rotateLedger(livePath, { ceilingBytes: 1_000, smoothingWindowMs: 0, now: () => new Date(at) });
    assert.equal(rotated.rotated, true, `round ${round} rotated`);
    const r = s.tick();
    duplicates += r.duplicates;
    if (r.liveRestarted) restarts++;
  }
  const archives = readdirSync(ledgerDir).filter((n) => /^ledger\..+\.ndjson(\.gz)?$/.test(n));
  assert.ok(archives.length >= 8, `8 rotations left ${archives.length} archives`);
  assert.equal(restarts, 8, "every rotation replaced the live file and the projector restarted it");
  assert.ok(duplicates > 0, "the carried core and the twins were seen again and dropped");
  const oracle = distinctUnionLines(ledgerDir);
  assert.equal(count(s.db, "seen"), oracle.size, "every distinct union line is held once");
  const rebuilt = rebuildDigest(t, ledgerDir, clock);
  assert.equal(rebuilt.seen, oracle.size);
  assert.equal(readModelDigest(s.db), rebuilt.digest);
});

test("a second writer is refused by the lease and commits nothing", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const stateDir = scratch(t, "projector-state");
  const clock = fixedClock(T0);
  writeFileSync(join(ledgerDir, LIVE), body([line(T0 - 10, "run.start")]));
  const first = store(t, ledgerDir, clock, {}, stateDir);
  first.tick();
  const digest = readModelDigest(first.db);

  const second = openProjectorReadModel(stateDir, "core", clock);
  const refused = acquireLease(second, { holder: "second-writer", clock });
  assert.equal(refused.ok, false, "the lease is held");
  appendFileSync(join(ledgerDir, LIVE), `${line(T0 - 5, "run.start", { task_id: "W1-T2" })}\n`);
  const forged = createLedgerProjector({ ledgerDir, db: second, lease: { name: "projector", holder: "second-writer", ttlMs: 20_000, clock }, clock });
  assert.throws(() => forged.tick(), (e: unknown) => e instanceof ReadModelError && e.reason === "lease_lost");
  assert.equal(readModelDigest(first.db), digest, "the refused writer's rows never committed");
  assert.equal(first.tick().fresh, 1, "the holder still projects the new row");
});

test("the directory gate skips the rotation listing until a rename moves the directory mtime", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  writeFileSync(join(ledgerDir, `${archiveName(T0)}.gz`), gzipSync(body([line(T0, "run.start")])));
  writeFileSync(join(ledgerDir, LIVE), body([line(T0 + 1, "run.start")]));
  const s = store(t, ledgerDir, fixedClock(Date.now() + 60_000));
  assert.equal(s.tick().listed, true);
  const quiet = s.tick();
  assert.equal(quiet.listed, false, "an unchanged directory is not listed");
  appendFileSync(join(ledgerDir, LIVE), `${line(T0 + 2, "run.start")}\n`);
  assert.equal(s.tick().fresh, 1, "the live file is still tailed while the gate is shut");
  writeFileSync(join(ledgerDir, `${archiveName(T0 + 5)}.gz`), gzipSync(body([line(T0 + 3, "run.start")])));
  const after = s.tick();
  assert.equal(after.listed, true);
  assert.equal(after.archivesRead, 1);
});

test("an unreadable archive is retried on the next tick even when the directory did not change", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const archive = join(ledgerDir, `${archiveName(T0)}.gz`);
  writeFileSync(archive, "not gzip at all");
  const s = store(t, ledgerDir, fixedClock(Date.now() + 60_000));
  const first = s.tick();
  assert.equal(first.unread.length, 1);
  assert.match(first.unread[0] ?? "", /incorrect header check|unexpected end/);
  writeFileSync(archive, gzipSync(body([line(T0, "run.start")])));
  const second = s.tick();
  assert.equal(second.listed, true, "an unread archive keeps the gate open");
  assert.deepEqual([second.unread, second.archivesRead, second.fresh], [[], 1, 1]);
});

/**
 * A state dir as the fleet host's core one is: its mtime moves on every tick (the live ledger's sidecars are
 * written several times a second), so the directory gate never settles. `tick` returns the projector's result
 * and how many times it opened a rotation archive, counted on the real `fs.openSync` the projector imports.
 */
function busyStateDir(t: TestCtx, archives: number) {
  const ledgerDir = scratch(t, "projector-busy");
  for (let i = 0; i < archives; i++) {
    writeFileSync(join(ledgerDir, `${archiveName(T0 + i * 1_000)}.gz`), gzipSync(body([line(T0 + i * 1_000, "run.start", { run_id: `r${i}` })])));
  }
  writeFileSync(join(ledgerDir, LIVE), body([line(T0 + archives * 1_000, "run.start")]));
  let ms = Date.now();
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const s = store(t, ledgerDir, clock);
  const tick = (): { r: ReturnType<Store["tick"]>; opens: number } => {
    ms += 250;
    const unsettled = (ms - DIR_GATE_SETTLE_MS / 4) / 1000;
    utimesSync(ledgerDir, unsettled, unsettled); // a sidecar was just written: never settled, never the same
    const real = fs.openSync;
    let opens = 0;
    fs.openSync = ((path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
      if (basename(String(path)) !== LIVE) opens++;
      return real(path, flags, mode);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      return { r: s.tick(), opens };
    } finally {
      fs.openSync = real;
      syncBuiltinESMExports();
    }
  };
  return { ledgerDir, s, tick, advance: (by: number) => void (ms += by) };
}

test("on a state dir whose mtime moves every tick an applied archive is not opened again", (t) => {
  const busy = busyStateDir(t, 40);
  const first = busy.tick();
  assert.deepEqual([first.r.archivesRead, first.opens], [40, 40], "the first listing reads every archive once");
  const seen = count(busy.s.db, "seen");
  for (let i = 0; i < 20; i++) {
    const { r, opens } = busy.tick();
    assert.equal(r.listed, true, "the gate never closes on a directory that keeps changing");
    assert.equal(opens, 0, `tick ${i}: ${opens} applied archives were opened again though none changed`);
  }
  assert.equal(count(busy.s.db, "seen"), seen);
});

test("on a busy state dir a new rotation is read on the next tick", (t) => {
  const busy = busyStateDir(t, 10);
  busy.tick();
  writeFileSync(join(busy.ledgerDir, `${archiveName(T0 + 60_000)}.gz`), gzipSync(body([line(T0 + 60_000, "run.start", { run_id: "new" })])));
  const { r, opens } = busy.tick();
  assert.deepEqual([r.archivesRead, opens, r.fresh], [1, 1, 1], "only the new archive is opened, and its row applied");
});

test("on a busy state dir an archive replaced or rewritten under its name is read again by its content", (t) => {
  const busy = busyStateDir(t, 10);
  busy.tick();
  const renamed = join(busy.ledgerDir, `${archiveName(T0)}.gz`);
  const next = `${renamed}.tmp`;
  writeFileSync(next, gzipSync(body([line(T0 + 70_000, "run.start", { run_id: "renamed-over" })])));
  renameSync(next, renamed); // a new inode under an applied name
  const replaced = busy.tick();
  assert.deepEqual([replaced.r.archivesRead, replaced.opens, replaced.r.fresh], [1, 1, 1]);

  const rewritten = join(busy.ledgerDir, `${archiveName(T0 + 1_000)}.gz`);
  const sameSize = gzipSync(body([line(T0 + 1_000, "run.start", { run_id: "r9" })]));
  assert.equal(sameSize.length, readFileSync(rewritten).length, "the fixture keeps the archive's size");
  writeFileSync(rewritten, sameSize); // the same inode and size, other bytes
  utimesSync(rewritten, (T0 + 90_000) / 1000, (T0 + 90_000) / 1000); // its mtime moves, as a write's does
  const inPlace = busy.tick();
  assert.deepEqual([inPlace.r.archivesRead, inPlace.opens, inPlace.r.fresh], [1, 1, 1]);
  assert.equal(busy.tick().opens, 0, "each is skipped again once applied");
});

test("on a busy state dir every archive's head is re-read once per relist interval", (t) => {
  const busy = busyStateDir(t, 12);
  busy.tick();
  assert.equal(busy.tick().opens, 0);
  busy.advance(DIR_GATE_RELIST_MS);
  const relist = busy.tick();
  assert.deepEqual([relist.opens, relist.r.archivesRead, relist.r.fresh], [12, 0, 0], "a recycled inode with an unchanged stat is still caught by its head");
  assert.equal(busy.tick().opens, 0, "the interval restarts");
});

test("on a busy state dir an applied archive that stat cannot see is opened and named unread", (t) => {
  const busy = busyStateDir(t, 3);
  busy.tick();
  const name = `${archiveName(T0)}.gz`;
  rmSync(join(busy.ledgerDir, name));
  symlinkSync("absent-target", join(busy.ledgerDir, name));
  const { r, opens } = busy.tick();
  assert.equal(opens, 1, "the archive is opened, not skipped");
  assert.equal(r.unread.length, 1);
  assert.match(r.unread[0] ?? "", new RegExp(`^${name.replace(/\./g, "\\.")}: ENOENT`));
});

test("an archive read stays on its opened file when its name is replaced", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const archive = join(ledgerDir, `${archiveName(T0)}.gz`);
  const openedContents = body([line(T0, "run.start", { task_id: "opened-file" })]);
  const replacementContents = body([line(T0 + 1, "run.start", { task_id: "replacement-file" })]);
  writeFileSync(archive, gzipSync(openedContents));

  const s = store(t, ledgerDir, fixedClock(Date.now() + 60_000), {
    beforeArchiveRead: (path) => {
      assert.equal(path, archive);
      renameSync(path, `${path}.opened`);
      writeFileSync(path, gzipSync(replacementContents));
    },
  });
  const r = s.tick();

  assert.deepEqual(r.unread, []);
  assert.equal(r.archivesRead, 1);
  assert.deepEqual(s.db.prepare("SELECT task_id FROM fact ORDER BY seq").all().map((row) => row.task_id), ["opened-file"]);
});

test("a torn final line is applied only once its newline lands", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const livePath = join(ledgerDir, LIVE);
  const whole = line(T0, "run.start", { task_id: "W1-T7", note: "x".repeat(80) });
  writeFileSync(livePath, `${line(T0 - 1, "run.start")}\n${whole.slice(0, 40)}`);
  const s = store(t, ledgerDir, fixedClock(T0), { chunkBytes: 16 });
  assert.equal(s.tick().fresh, 1, "only the complete line is applied");
  appendFileSync(livePath, `${whole.slice(40)}\n`);
  const r = s.tick();
  assert.equal(r.fresh, 1);
  assert.equal(r.liveRestarted, false, "the tail resumed at its checkpoint");
  assert.equal(count(s.db, "fact"), 2);
});

test("a live file rewritten in place is re-read from its first byte", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const livePath = join(ledgerDir, LIVE);
  writeFileSync(livePath, body([line(T0, "run.start", { task_id: "W1-T1" })]));
  const s = store(t, ledgerDir, fixedClock(T0));
  s.tick();
  writeFileSync(livePath, body([line(T0 + 1, "run.start", { task_id: "W1-T2" }), line(T0 + 2, "run.start", { task_id: "W1-T3" })]));
  const r = s.tick();
  assert.equal(r.liveRestarted, true);
  assert.equal(r.fresh, 2, "the replaced file's first row is not skipped");
});

test("malformed ambiguous and untimed rows are counted and classified by their top-level step", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const nested = JSON.stringify({ ts: new Date(T0).toISOString(), detail: { step: "worker.activity" }, step: "run.start" });
  const nestedOnly = JSON.stringify({ ts: new Date(T0 + 1).toISOString(), detail: { step: "run.start" }, step: "worker.activity" });
  const torn = `{"ts":"${new Date(T0 + 2).toISOString()}","step":"run.start",`;
  writeFileSync(join(ledgerDir, LIVE), body([nested, nestedOnly, torn, '{"step":"run.start","task":"W1-T9"}', "[]", '{"ts":"x"}']));
  const s = store(t, ledgerDir, fixedClock(T0));
  const r = s.tick();
  assert.equal(r.torn, 1, "a complete but malformed fact-step line is counted torn");
  const facts = s.db.prepare("SELECT step, task_id, ts_ms FROM fact ORDER BY seq").all().map((f) => `${f.step}:${f.task_id}:${f.ts_ms}`);
  assert.deepEqual(facts, [`run.start:null:${T0}`, "run.start:W1-T9:0"]);
});

test("a vanished archive's checkpoint is forgotten and its rows are not counted again", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const name = `${archiveName(T0)}.gz`;
  writeFileSync(join(ledgerDir, name), gzipSync(body([line(T0, "run.start")])));
  const s = store(t, ledgerDir, fixedClock(T0 + 60_000));
  s.tick();
  mkdirSync(join(ledgerDir, "ledger-superseded"));
  renameSync(join(ledgerDir, name), join(ledgerDir, "ledger-superseded", name));
  const r = s.tick();
  assert.equal(r.listed, true);
  assert.equal(count(s.db, "source_file"), 0);
  assert.equal(count(s.db, "seen"), 1);
});

test("a live file that fails to open for any reason but absence is thrown instead of skipped", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  symlinkSync(LIVE, join(ledgerDir, LIVE));
  const s = store(t, ledgerDir, fixedClock(T0));
  assert.throws(() => s.tick(), /ELOOP/);
});

test("a rotation's carried core adds no row", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const livePath = join(ledgerDir, LIVE);
  const rows = Array.from({ length: 12 }, (_, i) => line(T0 + i * 1_000, i % 3 === 0 ? "run.start" : "worker.activity", { task_id: `W1-T${i}` }));
  writeFileSync(livePath, body(rows));
  const s = store(t, ledgerDir, fixedClock(T0 + 3_600_000));
  assert.equal(s.tick().fresh, 12);
  const rotated = rotateLedger(livePath, { ceilingBytes: 500, smoothingWindowMs: 0, now: () => new Date(T0 + 12_000) });
  assert.equal(rotated.retainedLineCount, 4, "the rotation carried the four run.start rows");
  const carried = readFileSync(livePath, "utf8").split("\n").filter(Boolean);
  assert.deepEqual(carried, rows.filter((_, i) => i % 3 === 0), "the new live file is exactly the carried core");
  const r = s.tick();
  assert.equal(r.liveRestarted, true);
  assert.equal(r.archivesRead, 1);
  assert.equal(r.fresh, 0, "the archive and the carried core are all duplicates");
  assert.equal(r.duplicates, 12 + 4);
});

test("a compacted day archive adds no row", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const day = (from: number) => Array.from({ length: 6 }, (_, i) => line(T0 + (from + i) * 1_000, "run.start", { task_id: `W1-T${from + i}` }));
  const sources = [join(ledgerDir, `${archiveName(T0 + 3_600_000)}.gz`), join(ledgerDir, `${archiveName(T0 + 7_200_000)}.gz`)];
  writeFileSync(sources[0]!, gzipSync(body(day(0))));
  writeFileSync(sources[1]!, gzipSync(body([...day(3), ...day(0).slice(0, 2)])));
  const s = store(t, ledgerDir, fixedClock(T0 + 86_400_000));
  assert.equal(s.tick().fresh, 9);
  mkdirSync(join(ledgerDir, "ledger-superseded"));
  const compacted = compactRotations(sources, {
    readRows: (path) => gunzipSync(readFileSync(path)).toString("utf8").split("\n"),
    write: (name, text) => writeFileSync(join(ledgerDir, name), gzipSync(text)),
    remove: (path) => renameSync(path, join(ledgerDir, "ledger-superseded", basename(path))),
    clock: fixedClock(T0 + 86_400_000),
  });
  assert.equal(compacted.rowsWritten, 9, "the compaction rewrote every distinct row into a new day file");
  const r = s.tick();
  assert.equal(r.archivesRead, compacted.archiveNames.length);
  assert.equal(r.fresh, 0);
  assert.equal(r.duplicates, 9);
  assert.deepEqual(s.db.prepare("SELECT name FROM source_file ORDER BY name").all().map((row) => row.name), [...compacted.archiveNames].sort());
});

test("an external effect reconciled row is kept in the fact store", (t) => {
  assert.equal(isFactStep("external_effect.reconciled"), true);
  const ledgerDir = scratch(t, "projector-ledger");
  writeFileSync(join(ledgerDir, LIVE), body([line(T0, "external_effect.reconciled", { task_id: "W1-T7" }), line(T0 + 1, "worker.activity")]));
  const s = store(t, ledgerDir, fixedClock(T0));
  s.tick();
  assert.deepEqual(s.db.prepare("SELECT step, task_id FROM fact").all().map((row) => ({ ...row })), [{ step: "external_effect.reconciled", task_id: "W1-T7" }]);
});

test("a store built before the fact set bump is re-read in place and gains its new facts", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  writeFileSync(join(ledgerDir, LIVE), body([line(T0, "run.start"), line(T0 + 1, "external_effect.reconciled")]));
  const clock = fixedClock(T0);
  const db = openProjectorReadModel(scratch(t, "projector-state"), "core", clock);
  const got = acquireLease(db, { clock });
  assert.ok(got.ok);
  createLedgerProjector({ ledgerDir, db, lease: got.lease, clock, factStep: (step) => step === "run.start" }).tick();
  db.exec("UPDATE meta SET v = '1' WHERE k = 'projection:fact'");
  assert.equal(count(db, "fact"), 1, "the old store never kept the reconciled row");
  const reread = createLedgerProjector({ ledgerDir, db, lease: got.lease, clock }).tick();
  assert.equal(reread.fresh, 2, "every row is read again");
  assert.deepEqual(db.prepare("SELECT step FROM fact ORDER BY ts_ms").all().map((row) => row.step), ["run.start", "external_effect.reconciled"]);
  assert.equal(createLedgerProjector({ ledgerDir, db, lease: got.lease, clock }).tick().fresh, 0, "a built fact set is not re-read");
});

test("the activity ring keeps the newest rows of any step and drops the oldest", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const total = ACTIVITY_RING_ROWS + 100;
  const rows = Array.from({ length: total }, (_, i) => line(T0 + i * 1_000, i % 2 === 0 ? "worker.activity" : "run.start", { n: i }));
  writeFileSync(join(ledgerDir, archiveName(T0 - 1_000)), body(rows.slice(0, 300)));
  writeFileSync(join(ledgerDir, LIVE), body(rows.slice(300, 450)));
  const clock = fixedClock(T0 + total * 1_000);
  const s = store(t, ledgerDir, clock);
  s.tick();
  appendFileSync(join(ledgerDir, LIVE), body(rows.slice(450)));
  s.tick();
  const ring = (db: ReadModelDb) => db.prepare("SELECT body FROM activity_ring ORDER BY ts_ms, h").all().map((row) => String(row.body));
  assert.deepEqual(ring(s.db), rows.slice(total - ACTIVITY_RING_ROWS), "the newest rows of every step are kept and the oldest dropped");
  assert.ok(ring(s.db).some((row) => row.includes('"worker.activity"')), "a step the fact store skips is still in the ring");
  const clean = store(t, ledgerDir, clock);
  clean.tick();
  assert.deepEqual(ring(clean.db), ring(s.db), "a clean rebuild keeps the same ring");
});

test("the activity ring places a row whose ts is not its first key by its parsed ts", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const late = JSON.stringify({ step: "worker.activity", ts: new Date(T0 + 5_000).toISOString() });
  const untimed = JSON.stringify({ step: "worker.activity", ts: "not a time" });
  writeFileSync(join(ledgerDir, LIVE), body([line(T0, "run.start"), late, untimed]));
  const s = store(t, ledgerDir, fixedClock(T0 + 10_000));
  s.tick();
  const placed = new Map(s.db.prepare("SELECT ts_ms, body FROM activity_ring").all().map((row) => [String(row.body), Number(row.ts_ms)]));
  assert.equal(placed.get(late), T0 + 5_000, "ranked by its ts, as the route ranks it, not at epoch 0");
  assert.equal(placed.get(untimed), 0, "a ts that does not parse keeps the identity's epoch 0");
  assert.equal(placed.get(line(T0, "run.start")), T0);
});

test("a version-1 activity ring, ordered by hash, is rebuilt in place with the applied order", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const rows = [line(T0, "run.start", { n: 1 }), line(T0, "worker.activity", { n: 2 }), line(T0, "daemon.tick", { n: 3 })];
  writeFileSync(join(ledgerDir, LIVE), body(rows));
  const clock = fixedClock(T0 + 10_000);
  const db = openProjectorReadModel(scratch(t, "projector-state"), "core", clock);
  const got = acquireLease(db, { clock });
  assert.ok(got.ok);
  createLedgerProjector({ ledgerDir, db, lease: got.lease, clock }).tick();
  db.exec(`DROP TABLE activity_ring;
    CREATE TABLE activity_ring(ts_ms INTEGER NOT NULL, h INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ts_ms, h)) WITHOUT ROWID;
    UPDATE meta SET v = '1' WHERE k = 'projection:activity_ring';`);
  assert.equal(createLedgerProjector({ ledgerDir, db, lease: got.lease, clock }).tick().fresh, rows.length, "the store re-reads the ledger in place");
  assert.deepEqual(db.prepare("SELECT body FROM activity_ring ORDER BY ts_ms, seq").all().map((row) => String(row.body)), rows, "same-millisecond rows keep the file's order");
});

test("the task activity projection keeps each task's newest row of any step", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  writeFileSync(join(ledgerDir, LIVE), body([
    line(T0 + 2_000, "machine_judge.ruled", { task_id: "W1-T1" }),
    line(T0 + 1_000, "run.start", { task_id: "W1-T1", run_id: "r1" }),
    line(T0, "worker.activity", { task_id: "W1-T2" }),
    line(T0 + 3_000, "worker.activity", { detail: { task_id: "W1-T9" } }),
    JSON.stringify({ ts: "not a time", host: "h1", step: "worker.activity", task_id: "W1-T3" }),
  ]));
  const clock = fixedClock(T0 + 10_000);
  assert.deepEqual([...readTaskActivity(openProjectorReadModel(scratch(t, "projector-state"), "core", clock))], [], "a store that never built the table reads empty");
  const s = store(t, ledgerDir, clock);
  s.tick();
  const want = [["W1-T1", new Date(T0 + 2_000).toISOString()], ["W1-T2", new Date(T0).toISOString()]];
  assert.deepEqual([...readTaskActivity(s.db)].sort(), want, "a step the fact store skips still dates its task, and an older row read later does not");
  const clean = store(t, ledgerDir, clock);
  clean.tick();
  assert.deepEqual([...readTaskActivity(clean.db)].sort(), want, "a clean rebuild keeps the same rows");
});

test("the task activity projection skips a sweep.disposed row repeating its pull request's last disposition", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  const sweep = (ms: number, taskId: string | undefined, disposition: string, pr = 7): string =>
    line(ms, "sweep.disposed", { pr_number: pr, disposition, ...(taskId ? { task_id: taskId } : {}) });
  writeFileSync(join(ledgerDir, LIVE), body([
    sweep(T0, "W1-T1", "blocked"),
    line(T0 + 1_000, "implement.done", { task_id: "W1-T1" }),
    sweep(T0 + 5_000, "W1-T1", "blocked"),
    // A row naming no task still sets its PR's last disposition: the next row of that PR is its repeat.
    sweep(T0 + 1_000, undefined, "merged", 8),
    sweep(T0 + 6_000, "W1-T2", "merged", 8),
    sweep(T0 + 2_000, "W1-T3", "blocked", 9),
    sweep(T0 + 7_000, "W1-T3", "merged", 9),
  ]));
  const clock = fixedClock(T0 + 10_000);
  const s = store(t, ledgerDir, clock);
  s.tick();
  const at = (ms: number): string => new Date(ms).toISOString();
  const want = [["W1-T1", at(T0 + 1_000)], ["W1-T3", at(T0 + 7_000)]];
  assert.deepEqual([...readTaskActivity(s.db)].sort(), want, "a repeat dates no task; a changed disposition does");
  assert.equal(s.db.meta("projection:task_activity"), "2", "the projection is versioned past the one that counted repeats");
});

test("the run activity projection keeps each run's newest row of any step and orders its changes", (t) => {
  const ledgerDir = scratch(t, "projector-ledger");
  writeFileSync(join(ledgerDir, LIVE), body([
    line(T0 + 1_000, "run.start", { task_id: "W1-T1", run_id: "r1" }),
    line(T0 + 3_000, "worker.activity", { task_id: "W1-T1", run_id: "r1" }),
    line(T0 + 2_000, "worker.state", { task_id: "W1-T1", run_id: "r1", state: "working" }),
    line(T0, "worker.activity", { task_id: "W1-T2", run_id: "r2" }),
    line(T0 + 4_000, "worker.activity", { run_id: "r9" }),
    JSON.stringify({ ts: "not a time", host: "h1", step: "worker.activity", task_id: "W1-T3", run_id: "r3" }),
  ]));
  const clock = fixedClock(T0 + 10_000);
  const s = store(t, ledgerDir, clock);
  s.tick();
  const runs = (db: ReadModelDb) => db.prepare("SELECT task_id, run_id, ts, seq FROM run_activity ORDER BY seq").all().map((row) => [row.task_id, row.run_id, row.ts]);
  const want = [["W1-T1", "r1", new Date(T0 + 3_000).toISOString()], ["W1-T2", "r2", new Date(T0).toISOString()]];
  assert.deepEqual(runs(s.db), want, "a step the fact store skips still dates its run, and an older row read later does not");
  appendFileSync(join(ledgerDir, LIVE), body([line(T0 + 5_000, "worker.activity", { task_id: "W1-T2", run_id: "r2" })]));
  s.tick();
  assert.deepEqual(runs(s.db).at(-1), ["W1-T2", "r2", new Date(T0 + 5_000).toISOString()], "a moved run is the newest change");
  const clean = store(t, ledgerDir, clock);
  clean.tick();
  assert.deepEqual(runs(clean.db).sort(), runs(s.db).sort(), "a clean rebuild keeps the same rows");
});

test("the run worker projection keeps each worker field's newest value per run in any read order", (t) => {
  // 2026-10-02T15:46:54Z: W1-T1289's worker.activity rows moved it from sonnet to opus mid-run, and no fact row says so.
  const run = { task_id: "W1-T1", run_id: "r1" };
  const lines = [
    line(T0 + 1_000, "worker.activity", { ...run, event_kind: "message", provider: "codex", requested_model: "sonnet", worker_role: "implementer" }),
    line(T0 + 3_000, "worker.activity", { ...run, event_kind: "message", provider: "claude", requested_model: "opus" }),
    line(T0 + 4_000, "worker.activity", { ...run, event_kind: "working", tool_name: "Edit" }),
    line(T0 + 2_000, "worker.activity", { ...run, event_kind: "message", requested_model: "haiku", served_model: "claude-haiku" }),
    line(T0 + 5_000, "worker.activity", { ...run, event_kind: "not-a-kind", requested_model: "ignored" }),
    line(T0 + 6_000, "worker.state", { ...run, state: "working", requested_model: "ignored" }),
    line(T0, "worker.activity", { task_id: "W1-T2", run_id: "r2", event_kind: "message", requested_model: "sonnet" }),
  ];
  const clock = fixedClock(T0 + 10_000);
  const read = (db: ReadModelDb) => db.prepare("SELECT task_id, run_id, ts, body, fields FROM run_worker ORDER BY task_id").all()
    .map((row) => [row.task_id, row.run_id, row.ts, runWorkerRow(String(row.body), String(row.fields))]);
  const forward = scratch(t, "projector-ledger");
  writeFileSync(join(forward, LIVE), body(lines));
  const s = store(t, forward, clock);
  s.tick();
  const got = read(s.db);
  const newest = JSON.parse(lines[2]!) as Record<string, unknown>;
  assert.deepEqual(got[0], ["W1-T1", "r1", new Date(T0 + 4_000).toISOString(),
    { ...newest, provider: "claude", requested_model: "opus", served_model: "claude-haiku", worker_role: "implementer" }],
    "the newest row's time and body with each field's newest value; a bad kind or another step moves nothing");
  assert.equal(got.length, 2);
  const reversed = scratch(t, "projector-ledger");
  writeFileSync(join(reversed, LIVE), body([...lines].reverse()));
  const r = store(t, reversed, clock);
  r.tick();
  assert.deepEqual(read(r.db), got, "any read order leaves the same rows");
  const seqs = () => s.db.prepare("SELECT seq FROM run_worker ORDER BY task_id").all().map((row) => row.seq);
  const before = seqs();
  for (const text of lines) RUN_WORKER_PROJECTION.apply(s.db, text, ledgerLineIdentity(text), () => JSON.parse(text) as Record<string, unknown>);
  assert.deepEqual(seqs(), before, "a line applied twice changes nothing, so the consistency oracle reads no drift");
});

test("projector fixture retirement closes the real database through its one registered cleanup before removing roots", async (t) => {
  const hooks: Array<() => unknown> = [], ctx = { after: (fn: () => unknown) => { hooks.push(fn); } };
  const ledgerDir = scratch(ctx, "projector-close-control");
  writeFileSync(join(ledgerDir, LIVE), body([line(T0, "run.start", { task_id: "W1-T1" })]));
  const s = store(ctx, ledgerDir, fixedClock(T0)); s.tick();
  const owned = retirement(ctx);
  t.after(() => retireFixture(owned));
  assert.equal(hooks.length, 1, "all fixture resources share one ordered cleanup");
  await hooks[0]!();
  assert.throws(() => s.db.prepare("SELECT 1").get(), /closed|not open/i);
  assert.ok(owned.roots.every(root => !fs.existsSync(root)));
});

test("projector fixture retirement awaits diagnostics after release and preserves roots on release or barrier failure", async (t) => {
  const failureMode = process.env.RMD_PROJECTOR_RETIREMENT_MODE;
  if (failureMode) {
    assert.ok(failureMode === "release" || failureMode === "barrier");
    const ctx = { after: (_fn: () => unknown) => {} };
    const ledgerDir = scratch(ctx, "projector-exit-ledger");
    const stateDir = scratch(ctx, "projector-exit-state");
    const ledger = body([line(T0, "run.start", { task_id: "W1-T1" })]);
    writeFileSync(join(ledgerDir, LIVE), ledger);
    const s = store(ctx, ledgerDir, fixedClock(T0), {}, stateDir); s.tick();
    writeFileSync(join(stateDir, "fixture-evidence"), "projector state evidence\n");
    const control = makeTempDir("projector-unretained-control");
    writeFileSync(join(control, "control"), "exit sweep must remove this\n");
    writeFileSync(process.env.RMD_PROJECTOR_RETIREMENT_RECEIPT!, JSON.stringify({ ledgerDir, stateDir, dbPath: s.db.path, control }));
    if (failureMode === "release") s.db.close = () => { throw new Error("injected projector close failure"); };
    t.after(() => retireFixture(retirement(ctx), async () => {
      await flushReadModelTransactions();
      throw new Error("injected projector diagnostic failure");
    }));
    return;
  }
  for (const mode of ["release", "barrier"]) {
    await t.test(`${mode} failure preserves evidence after exit`, (childT) => {
      const childTmp = scratch(childT, `projector-exit-${mode}`), receipt = join(childTmp, "receipt.json");
      const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: childTmp, RMD_PROJECTOR_RETIREMENT_MODE: mode, RMD_PROJECTOR_RETIREMENT_RECEIPT: receipt };
      delete env.NODE_TEST_CONTEXT;
      env.NODE_V8_COVERAGE = undefined;
      const run = spawnSync(process.execPath, [
        "--test", "--test-reporter=tap", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
        "--test-name-pattern", `^${t.name}$`, "test/ledger-projector.test.ts",
      ], {
        cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000,
        env,
      });
      assert.equal(run.error, undefined, run.stderr);
      assert.equal(run.signal, null, run.stderr);
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.match(run.stdout, /^# fail 1$/m, "the child must fail its registered retirement hook");
      assert.match(run.stdout, mode === "release" ? /projector fixture release failed/ : /injected projector diagnostic failure/);
      const { ledgerDir, stateDir, dbPath, control } = JSON.parse(readFileSync(receipt, "utf8")) as { ledgerDir: string; stateDir: string; dbPath: string; control: string };
      assert.equal(fs.existsSync(control), false, "the standard exit sweep actually removed its unretained control");
      assert.equal(readFileSync(join(ledgerDir, LIVE), "utf8"), body([line(T0, "run.start", { task_id: "W1-T1" })]), `${mode} failure retains ledger evidence after process exit`);
      assert.equal(readFileSync(join(stateDir, "fixture-evidence"), "utf8"), "projector state evidence\n", `${mode} failure retains state evidence after process exit`);
      assert.equal(readFileSync(dbPath).subarray(0, 16).toString(), "SQLite format 3\0", "the actual database remains available for diagnosis");
    });
  }
  const ctx = { after: (_fn: () => unknown) => {} }, ledgerDir = scratch(ctx, "projector-barrier-control");
  writeFileSync(join(ledgerDir, LIVE), body([line(T0, "run.start", { task_id: "W1-T1" })]));
  const s = store(ctx, ledgerDir, fixedClock(T0)), owned = retirement(ctx); s.tick();
  t.after(() => retireFixture(owned));
  let settled = false;
  await retireFixture(owned, async () => {
    assert.throws(() => s.db.prepare("SELECT 1").get(), /closed|not open/i);
    await flushReadModelTransactions();
    await new Promise<void>(resolve => setImmediate(resolve));
    writeFileSync(join(ledgerDir, "last-diagnostic-write"), "settled\n");
    settled = true;
  });
  assert.equal(settled, true, "the barrier is load-bearing, never skipped to make cleanup green");
  assert.ok(owned.roots.every(root => !fs.existsSync(root)));
});
