/**
 * W1-T15596: the live-ledger append for a script that writes without src/lib/ledger.ts. It takes the append lock that
 * ledger.ts shares with rotation, so its row waits a rotation out. A row written after the wait ran out, and found
 * behind that rotation's seal, is on the unlinked file and is appended again. The shell form is `ledger_append` in deploy/.
 */
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";

const ROTATION_SEAL_MARK = '"step":"ledger.rotation_sealed"';
/** BACKSTOP: how long a row waits for the lock, and how old another host's holder may grow. */
const APPEND_LOCK_MAX_WAIT_MS = 60_000;
const APPEND_LOCK_POLL_MS = 10;

/** The lock's bytes, or undefined once its holder has removed it. */
function readHolder(lock) {
  try {
    return readFileSync(lock, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function isDeadPid(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH"; // any other refusal means the process is there
  }
}

/** A holder on this host is judged by its pid. Another host's, or an unreadable record, by the lock's age. */
function isStale(lock, held) {
  const holder = /^\{"pid":(\d+),"host":"([^"]*)"/.exec(held);
  if (holder && holder[2] === hostname()) return isDeadPid(Number(holder[1]));
  const written = statSync(lock, { throwIfNoEntry: false });
  return written !== undefined && Date.now() - written.mtimeMs > APPEND_LOCK_MAX_WAIT_MS;
}

/** Take `path`'s append lock, waiting for a live holder, and return its release. */
function acquireAppendLock(path) {
  const lock = join(dirname(path), `.${basename(path)}.append.lock`);
  const deadline = Date.now() + APPEND_LOCK_MAX_WAIT_MS;
  for (;;) {
    const mine = JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), owner: randomUUID() });
    try {
      writeFileSync(lock, mine, { flag: "wx" });
      return () => {
        if (readHolder(lock) === mine) rmSync(lock, { force: true });
      };
    } catch (error) {
      if (error.code !== "EEXIST") {
        console.error(`ledger: could not make ${lock} (${String(error)}); writing without it`);
        return () => {};
      }
    }
    const held = readHolder(lock);
    if (held === undefined) continue;
    if (isStale(lock, held)) {
      if (readHolder(lock) === held) rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      console.error(`ledger: ${lock} still held after ${APPEND_LOCK_MAX_WAIT_MS}ms; writing without it`);
      return () => {};
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, APPEND_LOCK_POLL_MS);
  }
}

/** Append `row`, a newline-terminated line, to the live ledger at `path`. `write` is a test's way into the rename window. */
export function appendLiveLedgerRow(path, row, write = writeFileSync) {
  for (;;) {
    const release = acquireAppendLock(path);
    let fd;
    try {
      fd = openSync(path, "a+");
      write(fd, row);
      const { nlink, size } = fstatSync(fd);
      if (nlink > 0) return;
      const replaced = Buffer.alloc(size);
      readSync(fd, replaced, 0, size, 0);
      const seal = replaced.indexOf(ROTATION_SEAL_MARK);
      if (seal < 0 || replaced.lastIndexOf(row) < seal) return;
    } finally {
      if (fd !== undefined) closeSync(fd);
      release();
    }
  }
}
