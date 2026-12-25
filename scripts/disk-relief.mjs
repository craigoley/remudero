#!/usr/bin/env node
// disk-relief — run every store's own cleanup as soon as a watched disk runs short, without anyone asking.
//
// WHY. On 2026-12-22 the host's data disk stood above the janitor's 85% mark for pass after pass and nothing was
// freed. deploy/rmd-host-cleanup.sh has no rule for the stores that filled it, runs every six hours, and only logs a
// failure past its mark. Each store cleans itself when something new is added or once a night; none looks at the disk.
//
// WHO CALLS IT. scripts/fleet-heartbeat.sh, every five minutes, from the checkout the launcher keeps on main, so a
// merge reaches the host with no install. The beat reads the free space and starts this only when a disk is short.
//
// WHAT IT DOES. The steps below, cheapest to rebuild first, each only on a short disk that holds the store. After each
// step the disks are read again, and it stops once all are back below RELIEVED_PCT. A disk that a pass leaves above that
// is unfinished: the next pass takes it on below SHORT_PCT too, or the cleanup would only ever shave off the top.
//
// INVARIANT owner-decides: what may go is each store's own rule (idle time, liveness, open files), never the disk's need.
// This file adds one rule, for a store with no cleanup of its own: a digest folder nothing has written for
// DIGEST_IDLE_MS. Digests are derived from the ledger's archives and are built again on the next read.
// It never touches a backup, a ledger file, an instance's state or a checkout.
//
// ONE AT A TIME. A lock file holds the owner's pid and start time; a second run leaves at once. A pass that freed less
// than WORTHWHILE_BYTES makes the next one wait RETRY_IDLE_MS, so a disk full of kept things costs one pass an hour.
// A pass whose Codex prune ran out of time has more to free, so the next one doesn't wait.
// Each pass writes one host_cleanup.disk_relief row to the ledger, and a verdict that the beat carries to the gardener.
//
// USAGE  node disk-relief.mjs [--dry-run]     Exit 0: done, or nothing to do. Exit 1: a step failed; the row names it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appendLiveLedgerRow } from "./lib/append-live-ledger-row.mjs";

/** A cleanup starts at this share used and goes on, over as many passes as it takes, until the disk is below the second.
 *  INVARIANT cleanup-before-page: the start comes before the gardener's low-disk page (evaluateReserve), which opens at 77%
 *  on the host's data disk. At 80% the page of 2026-12-23 asked a person for room that this was about to make. */
export const SHORT_PCT = 76;
export const RELIEVED_PCT = 75;
export const DIGEST_IDLE_MS = 3 * 24 * 60 * 60 * 1000;
export const RETRY_IDLE_MS = 60 * 60 * 1000;
export const WORTHWHILE_BYTES = 1024 ** 3;
const CODEX_BUDGET_S = 600;
const STEP_TIMEOUT_MS = 30 * 60 * 1000;

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const list = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
};
/** What a folder's own files take on the disk. A file with a second hard link stays when this folder goes, so it isn't counted. */
const ownBytes = (at) => {
  const stat = fs.lstatSync(at, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return stat?.nlink === 1 ? stat.blocks * 512 : 0;
  return list(at).reduce((sum, entry) => sum + ownBytes(path.join(at, entry.name)), 0);
};
const folders = (dir) => list(dir).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name));

/** Used share as `df` prints it: the blocks reserved for root count as neither used nor free. */
export function readDisk(at) {
  const { blocks, bfree, bavail, bsize } = fs.statfsSync(at);
  const used = blocks - bfree;
  return { usedPct: Math.ceil((used * 100) / (used + bavail)), freeBytes: bavail * bsize };
}

const processStart = (pid) => {
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)\s+/s, "").split(" ")[19];
  } catch {
    return undefined; // no such process, or a host without /proc: the caller compares, and undefined never matches
  }
};

/** Take the lock, or return false while its owner still runs. Only a lock whose owner is gone is replaced; without /proc
 *  (macOS) nobody can tell, so any lock is replaced, as before there was one. */
export function takeLock(file) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, `${process.pid} ${processStart(process.pid)}\n`, { flag: "wx" });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const [pid, start] = fs.readFileSync(file, "utf8").trim().split(" ");
    if (!pid || processStart(pid) === start) return false;
    fs.rmSync(file, { force: true });
  }
  return false;
}

/** Every instance's folder on the data disk. `lost+found` is the file system's own and only root reads it. */
const instancesOn = (base) => folders(base).filter((dir) => path.basename(dir) !== "lost+found");

/** Checkouts whose compiled build the store must keep: each instance's own, and the ones on the scratch disk. */
export function liveCheckouts(base, scratch) {
  const trees = instancesOn(base).flatMap((root) => ["daemon-install", "remudero", "repos/remudero"].map((name) => path.join(root, name)));
  // A folder that can't be read is passed over: a running process has its own copy, so a build missed here is only built again.
  const inside = (dir) => {
    try {
      return folders(dir);
    } catch {
      return [];
    }
  };
  let level = inside(scratch);
  for (let depth = 0; depth < 4 && level.length; depth++) {
    trees.push(...level);
    level = level.filter((dir) => !fs.existsSync(path.join(dir, "package.json"))).flatMap(inside);
  }
  return trees;
}

/** The checkouts whose build can be named, and the ones that refuse to be read: one of those must not stop a cleanup. */
function readableCheckouts(trees) {
  const skipped = [];
  const readable = trees.filter((tree) => {
    try {
      fs.readFileSync(path.join(tree, "dist/child-entries/manifest.json"));
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") skipped.push(`${tree}: ${error.code}`);
      return false;
    }
    return true;
  });
  return { readable, skipped };
}

/** The Codex databases' size on the disk, and the part of it that Codex can fill again before they grow. */
function codexSize(dir) {
  const size = { bytes: 0, free_in_file: 0 };
  for (const { name } of list(dir).filter((entry) => /^(state|thread_history)_\d+\.sqlite$/.test(entry.name))) {
    const db = new DatabaseSync(path.join(dir, name), { readOnly: true });
    try {
      const read = (pragma) => Number(Object.values(db.prepare(`PRAGMA ${pragma}`).get())[0]);
      size.bytes += fs.statSync(path.join(dir, name)).size;
      size.free_in_file += read("freelist_count") * read("page_size");
    } finally {
      db.close();
    }
  }
  return size;
}

async function childEntryStore() {
  registerHooks({
    resolve(specifier, context, next) {
      const typed = specifier.replace(/\.js$/, ".ts");
      const local = specifier.startsWith("./") && context.parentURL?.endsWith(".ts") && fs.existsSync(new URL(typed, context.parentURL));
      return next(local ? typed : specifier, context);
    },
  });
  return import(pathToFileURL(path.join(repo, "src/lib/child-entry-store.ts")).href);
}

const node = (script, args, env) =>
  execFileSync(process.execPath, ["--no-warnings", path.join(repo, script), ...args], {
    encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: STEP_TIMEOUT_MS,
  });

/** The cleanups, in order of what they cost to undo. `at` names the folders a step cleans. `run` returns how many entries
 *  went, or that with the bytes it freed itself: the fleet writes all the time, so the disk's own change can hide them.
 *  `skipped` names what it couldn't read; `more` says that its time ran out first. */
export function reliefSteps({ base, home, root, scratch, now = Date.now(), env = process.env }) {
  const instances = instancesOn(base);
  const seeds = path.join(home, ".local/share/remudero/dependencies");
  const codex = env.RMD_CODEX_DIR || path.join(home, ".codex");
  const digestStores = instances.map((instance) => path.join(instance, "state/cache/rotation-digests"));
  return [
    {
      name: "compiled_builds",
      at: instances.map((instance) => path.join(instance, "child-entries")),
      async run(stores) {
        const { pruneChildEntryStore, storeIdleMs } = await childEntryStore();
        const { readable: liveTrees, skipped } = readableCheckouts(liveCheckouts(base, scratch));
        let entries = 0;
        let bytes = 0;
        let refused;
        for (const store of stores) {
          try {
            const sizes = new Map(list(store).map(({ name }) => [name, ownBytes(path.join(store, name))]));
            const removed = pruneChildEntryStore(store, { liveTrees, idleMs: storeIdleMs(store) });
            entries += removed.length;
            bytes += removed.reduce((sum, name) => sum + (sizes.get(name) ?? 0), 0);
          } catch (error) {
            refused = error; // the store's own daemon may be pruning it now; the other stores still get their turn
          }
        }
        if (refused) throw refused;
        return { entries, bytes, skipped };
      },
    },
    {
      name: "package_store",
      at: [seeds],
      run: () => JSON.parse(node("scripts/dependency-seeds.mjs", ["sweep", "--root", seeds, "--apply"], env)).filter(({ action }) => action !== "keep").length,
    },
    {
      name: "rotation_digests",
      at: digestStores,
      run(stores) {
        const idle = stores.flatMap(folders).filter((holder) => {
          const written = [holder, ...list(holder).map((entry) => path.join(holder, entry.name))].map((file) => fs.lstatSync(file).mtimeMs);
          return now - written.reduce((a, b) => Math.max(a, b)) > DIGEST_IDLE_MS;
        });
        const bytes = idle.reduce((sum, holder) => sum + ownBytes(holder), 0);
        for (const holder of idle) fs.rmSync(holder, { recursive: true, force: true });
        return { entries: idle.length, bytes };
      },
    },
    {
      name: "codex_history",
      at: [codex],
      run([dir]) {
        const known = [env.RMD_CODEX_SESSIONS_DIR || path.join(base, "codex-sessions")];
        const ready = path.join(root, "codex-sessions.ready");
        if (fs.existsSync(ready)) known.push(fs.readFileSync(ready, "utf8").split("\n")[0]);
        const sessions = known.filter((at) => fs.existsSync(at)).flatMap((at) => ["--sessions", at]);
        const before = codexSize(dir);
        const said = node("deploy/codex-history-live.mjs", [dir, ...sessions], { ...env, RMD_CODEX_HISTORY_LIVE_BUDGET_S: String(CODEX_BUDGET_S) });
        const after = codexSize(dir);
        const note = said.split("\n").map((line) => line.replace(/^.*?: /, "")).filter((line) => /^(deleted|stopped early)/.test(line)).join("; ");
        return { bytes: Math.max(0, before.bytes - after.bytes), free_in_file: after.free_in_file, note, ...(note.includes("time budget") ? { more: true } : {}) };
      },
    },
  ];
}

/** Run the steps until every disk in `watched` is relieved. Returns the row's fields, or undefined when no disk is short.
 *  `unfinished` names the disks that the last pass left above RELIEVED_PCT. */
export async function relieve({ watched, steps, unfinished = [], read = readDisk, device = (at) => fs.statSync(at).dev, dryRun = false }) {
  const disks = watched.filter((at) => fs.existsSync(at)).map((at) => ({ at, dev: device(at), before: read(at) }));
  const distinct = disks.filter((disk, i) => disks.findIndex(({ dev }) => dev === disk.dev) === i);
  const targets = distinct.filter(({ at, before }) => before.usedPct >= (unfinished.includes(at) ? RELIEVED_PCT : SHORT_PCT));
  if (!targets.length) return undefined;
  const freed = {};
  const failed = {};
  const passedOver = [];
  for (const step of steps) {
    const short = targets.filter(({ at }) => read(at).usedPct >= RELIEVED_PCT);
    if (!short.length) break;
    const at = step.at.filter((dir) => fs.existsSync(dir) && short.some(({ dev }) => dev === device(dir)));
    if (!at.length) continue;
    const before = short.map((disk) => read(disk.at).freeBytes);
    try {
      const result = dryRun ? 0 : await step.run(at);
      const { skipped = [], ...counts } = typeof result === "object" ? result : result === undefined ? {} : { entries: result };
      const bytes = short.reduce((sum, disk, i) => sum + Math.max(0, read(disk.at).freeBytes - before[i]), 0);
      freed[step.name] = { bytes, ...counts };
      passedOver.push(...skipped);
    } catch (error) {
      failed[step.name] = String(error.stderr || error.message || error).trim().split("\n").at(-1).slice(0, 300);
    }
  }
  const after = targets.map(({ at, before }) => ({ at, used_pct_before: before.usedPct, used_pct: read(at).usedPct, free_bytes: read(at).freeBytes }));
  return {
    disks: after,
    freed,
    freed_bytes: Object.values(freed).reduce((sum, { bytes }) => sum + bytes, 0),
    ...(Object.keys(failed).length ? { failed } : {}),
    ...(passedOver.length ? { skipped: passedOver.slice(0, 10) } : {}),
    relieved: after.every((disk) => disk.used_pct < RELIEVED_PCT),
  };
}

export async function main({ env = process.env, argv = process.argv.slice(2), now = Date.now(), read, steps } = {}) {
  const home = env.HOME || os.homedir();
  const root = env.RMD_ROOT || path.join(home, "Remudero");
  const base = env.RMD_DISK_RELIEF_BASE || "/mnt/rmd";
  const scratch = env.RMD_DISK_RELIEF_SCRATCH || "/mnt/scratch/rmd";
  const state = path.join(root, "state");
  const lock = path.join(state, "disk-relief.lock");
  const last = path.join(state, "disk-relief-last.json");
  const dryRun = argv.includes("--dry-run");
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(last, "utf8"));
  } catch {
    previous = undefined; // no pass yet, or an unreadable record: run, which writes a new one
  }
  if (!dryRun && !previous?.more && previous?.freed_bytes < WORTHWHILE_BYTES && now - previous.at_ms < RETRY_IDLE_MS && now >= previous.at_ms) return 0;
  if (!takeLock(lock)) return 0;
  try {
    const unfinished = previous?.unfinished ?? [];
    const result = await relieve({ watched: ["/", base], steps: steps ?? reliefSteps({ base, home, root, scratch, now, env }), unfinished, read, dryRun });
    if (!result) {
      // The disk got its room some other way, so this cleanup is over: the next one starts at SHORT_PCT again.
      if (!dryRun && unfinished.length) fs.writeFileSync(last, `${JSON.stringify({ ...previous, unfinished: [] })}\n`);
      return 0;
    }
    const ts = new Date().toISOString();
    const row = { ts, run_id: `disk-relief-${now}`, task_id: "-", step: "host_cleanup.disk_relief", lane: "deploy", pid: process.pid, dry_run: dryRun, ...result };
    if (dryRun) console.log(JSON.stringify(row));
    else {
      appendLiveLedgerRow(path.join(state, "ledger.ndjson"), `${JSON.stringify(row)}\n`);
      // A failure once is often a busy file; the beat pages on this verdict only from the second pass in a row.
      const failing = Object.fromEntries(Object.keys(result.failed ?? {}).map((name) => [name, (previous?.failing?.[name] ?? 0) + 1]));
      const stuck = Object.entries(failing).filter(([, passes]) => passes > 1).map(([name, passes]) => `${name} failed in ${passes} passes in a row`);
      const verdict = stuck.length ? `FAILED: ${stuck.join(", ")}` : "ok";
      fs.writeFileSync(last, `${JSON.stringify({ at_ms: now, freed_bytes: result.freed_bytes, more: Object.values(result.freed).some(({ more }) => more), unfinished: result.disks.filter((disk) => disk.used_pct >= RELIEVED_PCT).map(({ at }) => at), failing, verdict })}\n`);
    }
    return result.failed ? 1 : 0;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
