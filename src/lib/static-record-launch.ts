import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync, unlinkSync, type Stats } from "node:fs";
import { constants as osConstants, hostname } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TEST_SLOT_DIR_ENV = "RMD_TEST_SLOT_DIR";
export const TEST_SLOT_PARENT_ENV = "RMD_TEST_SLOT_PARENT";
export const HOST_SCRATCH_RMD_DIR = "/mnt/scratch/rmd";
export const STATIC_RECORD = /^static-[0-9a-f-]{36}\.json$/;
const STATIC_RECORD_NAME_ENV = "RMD_STATIC_RECORD_NAME";
const stderr = (line: string): void => { process.stderr.write(`${line}\n`); };

/** A process-local test fixture has no shared directory for a launcher to inspect. */
export function sharedTestSlotDir(
  env: NodeJS.ProcessEnv,
  isDir: (path: string) => boolean = (path) => {
    try { return statSync(path).isDirectory(); }
    catch (error) {
      // Absent or unreadable falls through to local storage.
      void error;
      return false;
    }
  },
): { dir: string; scope: "configured" | "host-scratch" | "local" } | undefined {
  const configured = env.NODE_TEST_CONTEXT && env[TEST_SLOT_PARENT_ENV] ? undefined : env[TEST_SLOT_DIR_ENV];
  if (configured) return { dir: configured, scope: "configured" };
  if (env.NODE_TEST_CONTEXT) return undefined;
  if (isDir(HOST_SCRATCH_RMD_DIR)) return { dir: join(HOST_SCRATCH_RMD_DIR, "test-slots"), scope: "host-scratch" };
  return { dir: "/tmp/rmd-test-slots", scope: "local" };
}

/** Consume the launch name even when this stage inherits a reservation or falls back to a slot. */
export function staticRecordNameFromEnv(log: (line: string) => void = stderr): string | undefined {
  const name = process.env[STATIC_RECORD_NAME_ENV];
  delete process.env[STATIC_RECORD_NAME_ENV];
  if (name === undefined || STATIC_RECORD.test(name)) return name;
  log(JSON.stringify({ step: "test_slot.static_record_name_refused", name }));
  return undefined;
}

/** Open first, refuse links/devices, and read only the bounded original descriptor. */
export function readTestSlotRecordText(path: string, expected?: { dev: number; ino: number }): string | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const before = fstatSync(fd);
    if (expected && (before.dev !== expected.dev || before.ino !== expected.ino)) return null;
    if (!before.isFile() || before.size < 1 || before.size > 1024 * 1024) return null;
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n < 1) return null;
      offset += n;
    }
    const after = fstatSync(fd), current = lstatSync(path);
    if (!current.isFile() || before.dev !== current.dev || before.ino !== current.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return null;
    return bytes.toString("utf8");
  } finally { closeSync(fd); }
}

/** Reopen the same inode and compare the bytes that were judged. */
export function staticRecordUnchanged(path: string, st: Stats, text: string): boolean {
  const now = lstatSync(path);
  return now.isFile() && now.dev === st.dev && now.ino === st.ino && now.size === st.size &&
    now.mtimeMs === st.mtimeMs && readTestSlotRecordText(path, now) === text;
}

function releaseChildRecord(path: string, pid: number, host: string): void {
  const st = lstatSync(path);
  const text = st.isFile() ? readTestSlotRecordText(path, st) : null;
  if (text === null) return;
  const held: { pid?: unknown; host?: unknown } | null = JSON.parse(text);
  if (held?.pid === pid && held.host === host && staticRecordUnchanged(path, st, text)) unlinkSync(path);
}

interface StaticRecordLaunchOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

/** Run the writer directly and return its shell-style exit status after handling its reservation. */
export async function spawnWithStaticRecordName(
  file: string, args: readonly string[], { cwd, env = process.env, log = stderr }: StaticRecordLaunchOptions = {},
): Promise<number> {
  const name = `static-${randomUUID()}.json`;
  const host = hostname();
  const slots = sharedTestSlotDir(env);
  const dir = slots && resolve(cwd ?? process.cwd(), slots.dir);
  const childEnv = { ...env, ...(dir ? { [TEST_SLOT_DIR_ENV]: dir } : {}), [STATIC_RECORD_NAME_ENV]: name };
  try {
    const child = spawn(file, args, { cwd, env: childEnv, shell: false, stdio: "inherit" });
    const [status, signal] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
    if (signal !== null) {
      log(`static-record-launch: kept ${name} after child ${child.pid} died from ${signal}`);
      return 128 + osConstants.signals[signal];
    }
    if (dir && child.pid !== undefined && status !== null) {
      try { releaseChildRecord(join(dir, name), child.pid, host); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          log(JSON.stringify({ step: "test_slot.static_release_failed", name, error: String(error) }));
        }
      }
    }
    return status ?? 1;
  } catch (error) {
    log(`static-record-launch: could not start ${JSON.stringify(file)}: ${String(error)}`);
    return 127;
  }
}

async function main([separator, file, ...args]: string[]): Promise<number> {
  if (separator !== "--" || !file) {
    stderr("usage: static-record-launch -- <file> [args...]");
    return 2;
  }
  return spawnWithStaticRecordName(file, args);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main(process.argv.slice(2)).then(status => { process.exitCode = status; });
}
