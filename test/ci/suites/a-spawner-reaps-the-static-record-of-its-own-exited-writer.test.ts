// W1-T15732: a spawner that observes its sandboxed static writer exit removes that writer's exact record. The kernel's
// wait is the proof, so no namespace is judged and W1-T15112 (only an initial-namespace waiter judges another
// namespace ended) stays as it is. A record whose writer this process did not spawn, or whose writer has not exited,
// is counted as before and left byte-identical.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import {
  admitStaticWork, spawnStaticWriter, spawnWithStaticRecordName, STATIC_RECORD_NAME_ENV,
  type StaticAdmission, type TestSlotHolder, type TestSlotOptions,
} from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const GiB = 1024 ** 3;
const HOST = "95745ddf2241";
const NS = "pid:[4026532406]";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type StaticRecord = TestSlotHolder & { admittedAt?: string };
/** A sandbox typecheck's record. No `processStart`: the record is judged by its pid alone, which each test injects. */
const record = (extra: Partial<StaticRecord> = {}): StaticRecord => ({
  pid: 424_242, host: HOST, bootId: "boot", pidNs: NS, startedAt: ago(0), heartbeatAt: ago(0), admittedAt: ago(0),
  label: "typecheck:npm", memoryBytes: GiB, ...extra,
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15732-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows: Record<string, unknown>[] = [];
  const log = (line: string) => rows.push(JSON.parse(line));
  const plant = (name: string, held: StaticRecord = record()) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(held), { mode: 0o644 });
    return { path, text: readFileSync(path, "utf8") };
  };
  const admit = (extra: Partial<TestSlotOptions> = {}): StaticAdmission => {
    const admission = admitStaticWork("typecheck:preflight", {
      dir, platform: "linux", memoryBytes: GiB, memoryHeadroom: () => 64 * GiB, waitBoundMs: 0,
      sleep: () => { throw new Error("a zero wait bound never sleeps"); }, log,
      hostname: () => HOST, bootId: () => "boot", pidNamespace: () => NS, isPidAlive: () => true, ...extra,
    });
    t.after(() => admission.release());
    return admission;
  };
  return { dir, rows, log, plant, admit };
}
const removals = (rows: Record<string, unknown>[]) => rows.filter(row => row.step === "test_slot.static_record_removed");
const EXITED = { status: 0, signal: null } as const;

test("W1-T15732 criterion 1: a spawner reaps the static record of its own exited writer", (t) => {
  const { dir, rows, log } = fixture(t);
  // A real writer: a child process that admits through admitStaticWork under the name its spawner chose, then dies
  // by SIGKILL, so neither its release nor its exit hook runs and only the spawner can remove the record.
  const script = `
    import { existsSync } from "node:fs";
    import { join } from "node:path";
    const { admitStaticWork } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/test-slot.ts")).href)});
    const admission = admitStaticWork("typecheck:npm", { dir: ${JSON.stringify(dir)}, memoryBytes: 1024, memoryHeadroom: () => 64 * 1024 ** 3, waitBoundMs: 0 });
    const name = process.env.WRITER_EXPECTS;
    process.stdout.write(JSON.stringify({ outcome: admission.outcome, there: existsSync(join(${JSON.stringify(dir)}, name)) }));
    process.kill(process.pid, "SIGKILL");
  `;
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.NODE_V8_COVERAGE = "";
  let chosen = "";
  const res = spawnWithStaticRecordName(env, (childEnv) => {
    chosen = childEnv![STATIC_RECORD_NAME_ENV]!;
    return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script],
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...childEnv, WRITER_EXPECTS: chosen } });
  }, { dir, log });
  assert.equal(res.signal, "SIGKILL", `the writer ended without releasing: ${res.stderr}`);
  assert.deepEqual(JSON.parse(res.stdout), { outcome: "admitted", there: true }, "the writer recorded itself under the spawner's name");
  assert.match(chosen, /^static-[0-9a-f-]{36}\.json$/);
  assert.equal(existsSync(join(dir, chosen)), false, "the spawner removed its writer's record");
  const [removed] = removals(rows);
  assert.equal(removals(rows).length, 1);
  assert.equal(removed!.name, chosen);
  assert.equal(removed!.rung, "spawner-child-exit");
  assert.equal(removed!.label, "typecheck:npm");
});

test("W1-T15732 criterion 1: admitStaticWork keeps its random name unless the spawner's name is a static record name", (t) => {
  const { dir, admit } = fixture(t);
  const name = `static-${"a".repeat(8)}-aaaa-aaaa-aaaa-${"b".repeat(12)}.json`;
  process.env[STATIC_RECORD_NAME_ENV] = name;
  t.after(() => { delete process.env[STATIC_RECORD_NAME_ENV]; });
  const first = admit();
  assert.equal(existsSync(join(dir, name)), true, "the record bears the spawner's name");
  assert.equal(process.env[STATIC_RECORD_NAME_ENV], undefined, "the name is withdrawn, so a descendant never reuses it");
  first.release();
  assert.equal(existsSync(join(dir, name)), false, "the writer still releases its own record");
  for (const bad of ["../static-x.json", "static-nope.json", ""]) {
    process.env[STATIC_RECORD_NAME_ENV] = bad;
    const second = admit();
    assert.equal(existsSync(join(dir, name)), false);
    assert.equal(process.env[STATIC_RECORD_NAME_ENV], undefined);
    second.release();
  }
});

test("W1-T15732 criterion 2: a static record whose writer this process did not spawn is counted and left byte-identical", (t) => {
  const { dir, rows, log, plant, admit } = fixture(t);
  const foreign = plant(`static-${"c".repeat(8)}-cccc-cccc-cccc-${"d".repeat(12)}.json`);
  const mine = spawnStaticWriter({ dir, log })!;
  assert.notEqual(mine.name, "static-cccccccc-cccc-cccc-cccc-dddddddddddd.json");
  assert.equal(mine.reap(EXITED), "absent", "its own writer wrote nothing");
  assert.equal(readFileSync(foreign.path, "utf8"), foreign.text, "a spawner never touches a record it did not name");
  const admission = admit();
  assert.match(admission.note, /1 live holder\(s\)/, "the foreign record is counted as today");
  assert.equal(readFileSync(foreign.path, "utf8"), foreign.text);
  assert.deepEqual(removals(rows), []);
});

test("W1-T15732 criterion 3: a record whose spawned writer is still running is counted and left byte-identical", (t) => {
  const { dir, rows, log, plant, admit } = fixture(t);
  const writer = spawnStaticWriter({ dir, log })!;
  const planted = plant(writer.name);
  assert.equal(writer.reap({ status: null, signal: null }), "running", "no exit was observed");
  assert.equal(writer.reap({ status: null, signal: null, pid: 424_242 }), "running");
  assert.equal(readFileSync(planted.path, "utf8"), planted.text);
  const admission = admit();
  assert.match(admission.note, /1 live holder\(s\)/, "a live writer's record is counted");
  assert.equal(readFileSync(planted.path, "utf8"), planted.text);
  assert.deepEqual(removals(rows), []);
});

test("W1-T15732 criterion 4: a spawner leaves a record that changed after its writer exited", (t) => {
  const { dir, rows, log, plant } = fixture(t);
  const writer = spawnStaticWriter({ dir, log, afterRead: () => {
    // The name is reused by a newer writer between the spawner's read and its unlink.
    writeFileSync(join(dir, writer.name), JSON.stringify(record({ pid: 777_777, label: "typecheck:replacement" })));
  } })!;
  plant(writer.name);
  assert.equal(writer.reap(EXITED), "kept");
  const now = JSON.parse(readFileSync(join(dir, writer.name), "utf8")) as StaticRecord;
  assert.equal(now.label, "typecheck:replacement", "the changed record is still there");
  assert.deepEqual(removals(rows), []);
});

test("a spawner's reap says what it kept and why, and a missing directory hands no name", (t) => {
  const { dir, rows, log, plant } = fixture(t);
  const bad = spawnStaticWriter({ dir, log })!;
  plant(bad.name).path;
  writeFileSync(join(dir, bad.name), "not json");
  assert.equal(bad.reap({ status: 1, signal: null }), "kept", "bytes that are no record are not removed");
  const killed = spawnStaticWriter({ dir, log })!;
  plant(killed.name);
  assert.equal(killed.reap({ status: null, signal: "SIGKILL" }), "removed", "a signal is an observed exit");
  assert.equal(removals(rows).length, 1);
  assert.match(String(removals(rows)[0]!.reason), /signal SIGKILL/);
  // A directory that is a file: the read fails with something other than ENOENT, which is said, and the record stays.
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "");
  const unreadable = spawnStaticWriter({ dir: blocker, log })!;
  assert.equal(unreadable.reap(EXITED), "kept");
  assert.equal(rows.filter(row => row.step === "test_slot.static_record_read_failed").length, 1);
  const unresolved = spawnStaticWriter({ resolveDir: () => { throw new Error("no slot dir"); }, log });
  assert.equal(unresolved, undefined);
  assert.equal(rows.filter(row => row.step === "test_slot.static_record_name_unavailable").length, 1);
  const seen: (NodeJS.ProcessEnv | undefined)[] = [];
  const result = spawnWithStaticRecordName<typeof EXITED>({ A: "1" } as NodeJS.ProcessEnv, (env) => { seen.push(env); return EXITED; }, { resolveDir: () => { throw new Error("no slot dir"); }, log });
  assert.equal(result, EXITED);
  assert.deepEqual(seen.slice(), [{ A: "1" }], "the child's environment is untouched when no name is handed");
  spawnWithStaticRecordName(undefined, (env) => { seen.push(env); return EXITED; }, { dir, log });
  assert.equal(seen[1]![STATIC_RECORD_NAME_ENV] !== undefined && seen[1]!.PATH === process.env.PATH, true, "the child inherits this environment and the name");
});
