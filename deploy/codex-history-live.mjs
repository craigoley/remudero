#!/usr/bin/env node
// codex-history-live — bound the shared Codex thread history while fleet containers run.
//
// WHY. The recycle's own prune (W1-T14397) deletes a thread's rows only when no running container mounts the
// Codex home. Every instance mounts the one home, so on a host with more than one instance a sibling
// always holds it and nothing was ever deleted: 15.3 GiB on 2026-12-21, about 85% of its rows past the
// age rule. That step stays as it is. This one runs on the nightly `host-update.sh --reclaim-only` rung.
//
// THE RULE IS THE SAME. A thread goes only when its `threads` row was not updated for
// RMD_CODEX_HISTORY_MAX_AGE_DAYS (14) days AND its rollout file is gone from every place it could be. A
// path that cannot be read counts as present. The places are every sessions folder a container that mounts
// this home writes to, running or stopped, as Docker reports its mounts, plus each --sessions folder. A
// run that cannot name them all deletes nothing.
//
// INVARIANT live-thread-keeps-its-rows. SQLite's own write lock, not a container check, is the guard. One
// transaction holds the write lock of the state database and of every history database, re-reads each
// thread's row and rollout file under that lock, and deletes only what still qualifies. A Codex process
// that touched the thread first is seen (its row is young: kept). One that comes later waits for the lock.
//
// NEVER WAITS LONG, NEVER MAKES CODEX WAIT LONG. Codex gives up on a locked database after 5 seconds. A batch adapts to
// about BATCH_TARGET_MS and also ends there: its size comes from the one before, and the next threads can be far larger
// (on 2026-12-23 one batch held the lock for 8.9 s). The threads ahead are read first, with no lock, so the disk's slow
// part is over when the lock is taken. The lock is then free for at least as long as it was held. A delete that would scan a table of more than SCAN_MAX_ROWS rows
// is refused, before it starts and again under each lock (Codex has tables that cascade from `threads` with
// no index on the reference).
// The write-ahead log is checkpointed as it goes, and a log that readers keep from being checkpointed
// ends the run.
//
// THE SPACE. No VACUUM: it copies the whole file and holds the write lock throughout. Deleted rows leave
// free pages that Codex fills before the file grows again. Where the database is in incremental
// auto-vacuum mode, they are given back to the disk in small steps, after each batch and not at the end:
// SQLite searches the whole list of free pages for each page it gives back, so on a copy of the fleet's
// 16 GiB, with 13 GiB free, that ran at 1 MiB/s and one step held the lock for 2 s. Otherwise the report
// says how much is free for reuse.
//
// ONE AT A TIME. The nightly rung and scripts/disk-relief.mjs both run it, so a run that finds another one's lock deletes
// nothing and says so. A lock whose owner is gone is taken over.
//
// It opens only state_<n>.sqlite and thread_history_<n>.sqlite, never a login or config file.
//
// USAGE  node codex-history-live.mjs <codex-dir> [--dry-run] [--sessions <dir>]...
// It always prints what it would delete before it deletes. Exit 0: done, partial or dry run. Exit 1: failed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { takeLock } from "../scripts/disk-relief.mjs";

const MOUNT = "/home/node/.codex";
const HISTORY_TABLES = ["thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state"];
const BATCH_TARGET_MS = 200;
const BATCH_MAX = 100;
const LOCK_WAIT_MS = 1000;
const LOCK_TRIES = 30;
const WAL_LIMIT_BYTES = 256 * 1024 * 1024;
const VACUUM_MAX_PAGES = 4000;
const SCAN_MAX_ROWS = 1000;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const extraSessions = args.flatMap((a, i) => (args[i - 1] === "--sessions" ? [a] : []));
const tree = path.resolve(args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--sessions") ?? "");
const positive = (v, fallback) => (/^[1-9]\d*$/.test(v ?? "") ? Number(v) : fallback);
const maxAgeDays = positive(process.env.RMD_CODEX_HISTORY_MAX_AGE_DAYS, 14);
const deadline = Date.now() + positive(process.env.RMD_CODEX_HISTORY_LIVE_BUDGET_S, 1200) * 1000;
const cutoff = Math.floor(Date.now() / 1000) - maxAgeDays * 86400;

const say = (s) => console.log(`codex-history-live${dryRun ? " (DRY RUN)" : ""} — ${tree}: ${s}`);
const mib = (b) => `${(b / 1048576).toFixed(1)}MiB`;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.ceil(ms)));
const isBusy = (e) => e?.errcode === 5 || e?.errcode === 6 || /database (?:table )?is locked|database is busy/i.test(String(e?.message));
const files = (re) => fs.readdirSync(tree).filter((n) => re.test(n)).sort().map((n) => path.join(tree, n));

function present(p) {
  try { fs.statSync(p); return true; } catch (e) { return !(e?.code === "ENOENT" || e?.code === "ENOTDIR"); }
}
/** The sessions folder of every container, running or stopped, that mounts this Codex home. Short-lived containers
 *  come and go all day, so one that Docker no longer knows between the listing and its inspect is gone: the listing is
 *  read again, which also sees whatever replaced it. Docker lists a container it is removing without its name, and that
 *  one is skipped. A named container that stays listed and unknown is an error, like every other Docker error. */
function containerSessions() {
  for (let pass = 1; ; pass++) {
    try { return listedSessions(); } catch (e) {
      if (!/no such (?:object|container)/i.test(String(e?.stderr ?? "")) || pass === 5) throw e;
      sleep(200);
    }
  }
}
function listedSessions() {
  const docker = (...a) => execFileSync(process.env.RMD_CODEX_HISTORY_DOCKER || "docker", a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const home = real(tree);
  const found = [];
  for (const line of docker("ps", "-a", "--no-trunc", "--format", "{{.ID}} {{.Names}}").split("\n").filter(Boolean)) {
    const [id, name] = line.split(" ");
    let mounts;
    try { mounts = JSON.parse(docker("inspect", "--format", "{{json .Mounts}}", id)) ?? []; } catch (e) {
      if (!name && /no such (?:object|container)/i.test(String(e?.stderr ?? ""))) continue;
      throw e;
    }
    for (const m of mounts) {
      const source = real(m.Source ?? "");
      if (home !== source && !home.startsWith(source === "/" ? "/" : `${source}/`)) continue;
      const inside = path.posix.join(m.Destination, path.relative(source, home), "sessions");
      found.push({ name: name || id, dir: mounts.find((x) => path.posix.normalize(x.Destination) === inside)?.Source ?? path.join(tree, "sessions") });
    }
  }
  return found;
}
let sessionsDirs = extraSessions;
/** Why the places a rollout can be are not all known, or "" when they are. Sets {@link sessionsDirs}. */
function findSessions() {
  let found = [];
  try { found = containerSessions(); } catch (e) { return `docker could not be read (${String(e?.message ?? e).split("\n")[0]})`; }
  if (found.length === 0) return "no container mounts this Codex home";
  sessionsDirs = [...new Set([...extraSessions, ...found.map((c) => c.dir)])];
  const missing = [...found, ...extraSessions.map((dir) => ({ name: "--sessions", dir }))]
    .find((c) => !fs.statSync(c.dir, { throwIfNoEntry: false })?.isDirectory());
  return missing ? `the sessions folder of ${missing.name}, ${missing.dir}, is not a directory` : "";
}

// A relative or empty path names no file this step can prove gone: it is kept.
function rolloutExists(p) {
  if (!path.isAbsolute(p)) return true;
  const at = [p];
  if (p.startsWith(`${MOUNT}/`)) {
    const rel = p.slice(MOUNT.length + 1);
    at.push(path.join(tree, rel));
    if (rel.startsWith("sessions/")) for (const d of sessionsDirs) at.push(path.join(d, rel.slice("sessions/".length)));
  }
  return at.some(present);
}

const pragma = (db, schema, name) => Number(Object.values(db.prepare(`PRAGMA ${schema}.${name}`).get())[0]);

class Stop extends Error {}

/** Run `fn` with the write lock of every attached database. A busy database is waited for in short tries. `fn` gets a
 *  function that says when the lock has been held for BATCH_TARGET_MS, and it ends its work then. */
function locked(db, fn) {
  for (let tries = 1; ; tries++) {
    try { db.exec("BEGIN IMMEDIATE"); break; } catch (e) {
      if (!isBusy(e)) throw e;
      if (tries >= LOCK_TRIES || Date.now() >= deadline) throw new Stop("a writer kept the database busy");
      sleep(LOCK_WAIT_MS);
    }
  }
  const from = Date.now();
  try {
    const value = fn(() => Date.now() - from >= BATCH_TARGET_MS);
    db.exec("COMMIT");
    return { value, heldMs: Date.now() - from };
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
}

function boundOne(stateDb, historyDbs) {
  const db = new DatabaseSync(stateDb, { readOnly: dryRun });
  try {
    db.exec(`PRAGMA busy_timeout=${LOCK_WAIT_MS}; PRAGMA foreign_keys=ON; PRAGMA secure_delete=OFF`);
    const schemas = [["main", stateDb], ...historyDbs.map((f, i) => [`h${i}`, f])];
    for (const [schema, f] of schemas.slice(1)) db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(f);
    const has = (schema, table) => db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type='table' AND name=?`).get(table) !== undefined;
    if (!has("main", "threads")) return;
    const history = schemas.slice(1).flatMap(([s]) => HISTORY_TABLES.filter((t) => has(s, t)).map((t) => `${s}.${t}`));
    // The report comes first, from reads that hold no write lock.
    const old = db.prepare("SELECT id, rollout_path FROM main.threads WHERE updated_at < ?").all(cutoff);
    const gone = old.filter((r) => !rolloutExists(String(r.rollout_path))).map((r) => String(r.id));
    const total = Number(db.prepare("SELECT count(*) AS n FROM main.threads").get().n);
    say(`would delete ${gone.length} of ${total} thread(s) in ${path.basename(stateDb)}, with their history rows: older than ${maxAgeDays}d and the rollout file is gone; keeps ${old.length - gone.length} older thread(s) whose rollout file exists`);
    for (const [schema, f] of schemas) {
      const size = pragma(db, schema, "page_size");
      say(`${path.basename(f)}: ${mib(size * pragma(db, schema, "page_count"))}, ${mib(size * pragma(db, schema, "freelist_count"))} free pages, auto_vacuum=${pragma(db, schema, "auto_vacuum")}`);
    }
    // Every table a delete, or its cascade, reads whole: allowed only while that table is small.
    const scans = [...history.map((t) => [t, "thread_id"]), ["main.threads", "id"]].flatMap(([t, key]) =>
      db.prepare(`EXPLAIN QUERY PLAN DELETE FROM ${t} WHERE ${key} = ?`).all("x")
        .flatMap((row) => (/^SCAN "?([^" ]+)/.exec(String(row.detail)) ?? []).slice(1)).map((name) => `${t.split(".")[0]}."${name.split(".").pop()}"`));
    const counts = [...new Set(scans)].map((t) => ({ t, read: db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM ${t} LIMIT ${SCAN_MAX_ROWS + 1})`) }));
    const large = () => counts.find((c) => Number(c.read.get().n) > SCAN_MAX_ROWS)?.t;
    // One reading decides here, so the row count in the report is the one that was judged; each batch reads again.
    const found = counts.map((c) => ({ t: c.t, n: Number(c.read.get().n) }));
    for (const c of found) say(`a delete reads all of ${c.t}, which has no index for it: ${c.n} row(s), up to ${SCAN_MAX_ROWS} allowed`);
    const over = found.find((c) => c.n > SCAN_MAX_ROWS)?.t;
    if (over !== undefined) {
      if (!dryRun) throw new Error(`refused: a delete would scan ${over}, which has more than ${SCAN_MAX_ROWS} rows`);
      say(`a real run would refuse: ${over} has more than ${SCAN_MAX_ROWS} rows`);
    }
    if (dryRun) return;

    const read = db.prepare("SELECT rollout_path FROM main.threads WHERE id = ? AND updated_at < ?");
    const rowsOf = history.map((t) => db.prepare(`SELECT * FROM ${t} WHERE thread_id = ?`));
    /** The next threads, as many as can be read in BATCH_TARGET_MS, and one at least. Reading brings their pages into memory. */
    const readAhead = () => {
      const from = Date.now(), ids = [];
      while (ids.length < batch && next + ids.length < gone.length && (ids.length === 0 || Date.now() - from < BATCH_TARGET_MS)) {
        const id = gone[next + ids.length];
        for (const rows of rowsOf) for (const _row of rows.iterate(id));
        ids.push(id);
      }
      return ids;
    };
    const drop = [...history.map((t) => db.prepare(`DELETE FROM ${t} WHERE thread_id = ?`))];
    const dropThread = db.prepare("DELETE FROM main.threads WHERE id = ? AND updated_at < ?");
    const shrinks = schemas.map(([schema]) => schema).filter((schema) => pragma(db, schema, "auto_vacuum") === 2);
    let batch = 5, pages = 50, next = 0, threads = 0, rows = 0, kept = 0, longest = 0, why = "";
    const giveBack = () => {
      for (const schema of shrinks) {
        for (let free = pragma(db, schema, "freelist_count"), before = Infinity; free > 0 && free < before; before = free, free = pragma(db, schema, "freelist_count")) {
          if (Date.now() >= deadline) throw new Stop("the time budget is spent");
          const { heldMs } = locked(db, (late) => {
            // SQLite gives back one page for each row that is read, so the step can end after any of them.
            for (const _page of db.prepare(`PRAGMA ${schema}.incremental_vacuum(${pages})`).iterate()) if (late()) break;
          });
          longest = Math.max(longest, heldMs);
          pages = Math.max(10, Math.min(VACUUM_MAX_PAGES, heldMs > BATCH_TARGET_MS ? Math.floor(pages / 2) : pages * 2));
          checkpoint(db, schemas);
          sleep(Math.max(20, heldMs));
        }
      }
    };
    try {
      giveBack();
      while (next < gone.length) {
        if (Date.now() >= deadline) throw new Stop("the time budget is spent");
        const ids = readAhead();
        const { value, heldMs } = locked(db, (late) => {
          const grown = large();
          if (grown !== undefined) throw new Stop(`${grown}, which a delete scans, grew past ${SCAN_MAX_ROWS} rows`);
          const n = { seen: 0, threads: 0, rows: 0, kept: 0 };
          for (const id of ids) {
            if (n.seen > 0 && late()) break;
            n.seen++;
            const row = read.get(id, cutoff);
            if (row === undefined || rolloutExists(String(row.rollout_path))) { n.kept++; continue; }
            for (const d of drop) n.rows += Number(d.run(id).changes);
            n.threads += Number(dropThread.run(id, cutoff).changes);
          }
          return n;
        });
        next += value.seen;
        threads += value.threads; rows += value.rows; kept += value.kept;
        longest = Math.max(longest, heldMs);
        batch = Math.max(1, Math.min(BATCH_MAX, heldMs > BATCH_TARGET_MS ? Math.floor(value.seen / 2) : batch * 2));
        checkpoint(db, schemas);
        sleep(Math.max(20, heldMs));
        giveBack();
      }
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      why = e.message;
    }
    say(`deleted ${threads} thread(s) and ${rows} history row(s); kept ${kept} that came back into use since the report; longest lock ${longest}ms`);
    if (why) say(`stopped early — ${why}; ${gone.length - next} thread(s) wait for the next night`);
    for (const [schema, f] of schemas) {
      const size = pragma(db, schema, "page_size");
      say(`${path.basename(f)} now: ${mib(size * pragma(db, schema, "page_count"))}, of which ${mib(size * pragma(db, schema, "freelist_count"))} is free for Codex to fill before the file grows`);
    }
  } finally {
    db.close();
  }
}

/** Move the write-ahead log into the databases without waiting for anyone; stop when readers hold it back. */
function checkpoint(db, schemas) {
  for (const [schema, f] of schemas) {
    const { log, checkpointed } = db.prepare(`PRAGMA ${schema}.wal_checkpoint(PASSIVE)`).get();
    const pending = (Number(log) - Number(checkpointed)) * pragma(db, schema, "page_size");
    if (pending > WAL_LIMIT_BYTES) throw new Stop(`${path.basename(f)}'s write-ahead log holds ${mib(pending)} that readers keep from being checkpointed`);
  }
}

const lock = path.join(tree, ".codex-history-live.lock");
let holds = false;
try {
  const states = files(/^state_\d+\.sqlite$/);
  const unknown = findSessions();
  if (states.length === 0) say("deleted nothing — no Codex state database (state_*.sqlite) in this tree");
  else if (unknown && !dryRun) say(`deleted nothing — ${unknown}, so no rollout was proved gone`);
  else if (!dryRun && !(holds = takeLock(lock))) say("deleted nothing — another run is pruning this tree now");
  else {
    say(unknown ? `an upper limit only — ${unknown}, and a real run would delete nothing` : `rollouts looked for in ${sessionsDirs.join(", ")}`);
    for (const f of states) boundOne(f, files(/^thread_history_\d+\.sqlite$/));
  }
} catch (e) {
  say(`failed — ${String(e?.message ?? e).split("\n")[0]}; each committed batch stays`);
  process.exitCode = 1;
} finally {
  if (holds) fs.rmSync(lock, { force: true });
}
