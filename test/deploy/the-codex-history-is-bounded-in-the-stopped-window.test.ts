// W1-T14397 — deploy/codex-history-bound.sh bounds the Codex thread history in the recycle's stopped window: it
// deletes an old thread whose rollout file is gone, with its history rows, only when nothing holds the databases,
// compacts only with twice the file's size free, and never touches the Codex login or config. Drives the real
// library against real SQLite files, with a fake `docker` and `df` on its seams.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const LIB = join(REPO_ROOT, "deploy", "codex-history-bound.sh");
const MOUNT = "/home/node/.codex";
const DAY = 86_400;
const HISTORY_TABLES = ["thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state"] as const;

interface Thread { id: string; ageDays: number; rollout: string }

interface Fixture {
  root: string;
  codex: string;
  state: string;
  dataDisk: string;
  env: Record<string, string>;
  stateDb: string;
  historyDb: string;
}

/** A Codex home with the two databases in the shape Codex 0.172.0 writes, a fake docker that lists FAKE_PS
 *  containers with FAKE_MOUNTS, and a fake df that reports FAKE_DF_KB available. */
function fixture(t: TestContext, threads: Thread[]): Fixture {
  const root = ownedFixtureDir(t, "codex-history-bound").dir;
  const codex = join(root, "codex");
  const state = join(root, "state");
  const dataDisk = join(root, "data-disk", "codex-sessions");
  const bin = join(root, "bin");
  for (const d of [codex, state, dataDisk, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(state, "codex-sessions.ready"), `${dataDisk}\n`);
  writeFileSync(join(bin, "docker"), [
    "#!/usr/bin/env bash",
    '[ -z "${FAKE_DOCKER_FAILS:-}" ] || exit 1',
    'if [ "$1" = ps ]; then printf "%s\\n" ${FAKE_PS:-}; exit 0; fi',
    'printf "%s" "${FAKE_MOUNTS:-}"',
  ].join("\n"));
  writeFileSync(join(bin, "df"), [
    "#!/usr/bin/env bash",
    'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"',
    'echo "/dev/fake 999999999 1 ${FAKE_DF_KB:-99999999} 1% /"',
  ].join("\n"));
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "df"), 0o755);

  const stateDb = join(codex, "state_5.sqlite");
  const historyDb = join(codex, "thread_history_1.sqlite");
  const now = Math.floor(Date.now() / 1000);
  const s = new DatabaseSync(stateDb);
  s.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE thread_dynamic_tools (thread_id TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL,
      PRIMARY KEY(thread_id, position), FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE);`);
  const h = new DatabaseSync(historyDb);
  h.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (thread_id, turn_id));
    CREATE TABLE thread_items (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL, item_json TEXT NOT NULL,
      PRIMARY KEY (thread_id, turn_id, item_id));
    CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_ordinal INTEGER NOT NULL);
    CREATE TABLE thread_realtime_items (thread_id TEXT NOT NULL, item_id TEXT NOT NULL, item_json TEXT NOT NULL, PRIMARY KEY (thread_id, item_id));`);
  const big = "x".repeat(32 * 1024);
  for (const th of threads) {
    const at = now - th.ageDays * DAY;
    s.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run(th.id, th.rollout, at, at);
    s.prepare("INSERT INTO thread_dynamic_tools VALUES (?, 0, 'tool')").run(th.id);
    h.prepare("INSERT INTO thread_turns VALUES (?, 't1', 'completed')").run(th.id);
    for (let i = 0; i < 8; i++) h.prepare("INSERT INTO thread_items VALUES (?, 't1', ?, ?)").run(th.id, `i${i}`, big);
    h.prepare("INSERT INTO thread_history_projection_state VALUES (?, 9)").run(th.id);
    h.prepare("INSERT INTO thread_realtime_items VALUES (?, 'r1', ?)").run(th.id, big);
  }
  s.close();
  h.close();
  return {
    root, codex, state, dataDisk, stateDb, historyDb,
    env: {
      RMD_CODEX_DIR: codex,
      RMD_CODEX_HISTORY_DOCKER: join(bin, "docker"),
      RMD_CODEX_HISTORY_DF: join(bin, "df"),
      RMD_CODEX_SESSIONS_DIR: join(root, "no-default-data-disk"),
    },
  };
}

/** Create a rollout file at the host location a container-side rollout path maps to. */
function rollout(dir: string, rel: string): void {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), "{}\n");
}

/** The library, sourced under the recycle's own `set -euo pipefail`, run once for the fixture's Codex home. */
function bound(f: Fixture, env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("bash", ["-c", `set -euo pipefail; . "${LIB}"; codex_history_bound "$1" "$2"; echo "carried on"`, "bash", f.codex, f.state],
    { encoding: "utf8", env: { ...process.env, ...f.env, ...env } });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function ids(db: string, sql: string): string[] {
  const d = new DatabaseSync(db, { readOnly: true });
  try {
    return d.prepare(sql).all().map((r) => String((r as { thread_id?: string; id?: string }).thread_id ?? (r as { id: string }).id)).sort();
  } finally {
    d.close();
  }
}

const historyThreads = (f: Fixture, table: string) => [...new Set(ids(f.historyDb, `SELECT thread_id FROM ${table}`))];
const sha = (p: string) => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "absent");
const fileBytes = (f: Fixture) => Object.fromEntries([f.stateDb, f.historyDb].flatMap((db) => [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]).map((p) => [p, sha(p)]));

const OLD_GONE = { id: "old-gone", ageDays: 30, rollout: `${MOUNT}/sessions/2026/10/01/rollout-old-gone.jsonl` };
const OLD_IN_HOME = { id: "old-in-home", ageDays: 30, rollout: `${MOUNT}/sessions/2026/10/01/rollout-old-in-home.jsonl` };
const OLD_ON_DATA_DISK = { id: "old-on-data-disk", ageDays: 400, rollout: `${MOUNT}/sessions/2026/10/02/rollout-old-on-data-disk.jsonl` };
const YOUNG_GONE = { id: "young-gone", ageDays: 2, rollout: `${MOUNT}/sessions/2026/12/01/rollout-young-gone.jsonl` };
const ALL = [OLD_GONE, OLD_IN_HOME, OLD_ON_DATA_DISK, YOUNG_GONE];

function populated(t: TestContext): Fixture {
  const f = fixture(t, ALL);
  rollout(f.codex, "sessions/2026/10/01/rollout-old-in-home.jsonl");
  rollout(f.dataDisk, "2026/10/02/rollout-old-on-data-disk.jsonl");
  return f;
}

test("W1-T14397 criterion 1: in the stopped window with no holder, an old thread whose rollout file is gone is deleted with its thread_items, thread_turns, thread_realtime_items and thread_history_projection_state rows, and the per-tree line names the bytes freed", (t) => {
  const f = populated(t);
  const before = statSync(f.historyDb).size;
  const r = bound(f);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^carried on$/m, "the step never fails the recycle");
  assert.ok(!ids(f.stateDb, "SELECT id FROM threads").includes("old-gone"), "the thread row is deleted");
  assert.ok(!ids(f.stateDb, "SELECT thread_id FROM thread_dynamic_tools").includes("old-gone"), "foreign_keys=ON cascades its state rows");
  for (const table of HISTORY_TABLES) assert.ok(!historyThreads(f, table).includes("old-gone"), `${table} keeps no row of the pruned thread`);
  const line = r.stdout.split("\n").find((l) => l.startsWith(`recycle-container: agent history reclaim — ${f.codex}: pruned `));
  assert.ok(line, r.stdout);
  assert.match(line, /pruned 1 thread\(s\) older than 14d whose rollout file is gone \(1 thread row\(s\), 11 history row\(s\)\)/);
  const freed = Number(/freed (\d+) bytes/.exec(line)?.[1]);
  assert.ok(freed > 0, `the line names the bytes freed: ${line}`);
  assert.ok(statSync(f.historyDb).size < before, "the history database was compacted");
});

test("W1-T14397 criterion 2: a thread whose rollout file still exists is kept at any age, and so are its history rows", (t) => {
  const f = populated(t);
  const r = bound(f);
  assert.equal(r.status, 0, r.stderr);
  const keep = ["old-in-home", "old-on-data-disk", "young-gone"];
  assert.deepEqual(ids(f.stateDb, "SELECT id FROM threads"), keep, "the Codex home's rollout, the data disk's rollout and a young thread all keep their row");
  for (const table of HISTORY_TABLES) assert.deepEqual(historyThreads(f, table), keep, `${table} keeps every kept thread's rows`);
  assert.match(r.stdout, /kept 2 older thread\(s\) whose rollout file exists/);

  // A ready file naming a missing sessions directory proves no rollout gone, so nothing is deleted.
  const g = populated(t);
  writeFileSync(join(g.state, "codex-sessions.ready"), `${join(g.root, "unmounted")}\n`);
  const bytes = fileBytes(g);
  const refused = bound(g);
  assert.match(refused.stdout, /deleted nothing — reason: sessions-unreachable/);
  assert.deepEqual(fileBytes(g), bytes);
});

test("W1-T14397 criterion 3: a window with a live holder deletes nothing and leaves both databases byte-identical, and no caller outside the stopped window deletes rows", (t) => {
  // A running container that mounts the Codex home.
  const f = populated(t);
  const bytes = fileBytes(f);
  const mounted = bound(f, { FAKE_PS: "remudero-site-daemon", FAKE_MOUNTS: `/srv/state;${f.codex};` });
  assert.equal(mounted.status, 0, mounted.stderr);
  assert.match(mounted.stdout, new RegExp(`agent history reclaim — ${f.codex}: deleted nothing — reason: held \\(running container remudero-site-daemon mounts`));
  assert.deepEqual(fileBytes(f), bytes, "both databases are byte-identical");

  // A container that binds a directory holding the Codex home mounts it too.
  const parent = bound(f, { FAKE_PS: "remudero-tunnel", FAKE_MOUNTS: `${f.root}/;` });
  assert.match(parent.stdout, /deleted nothing — reason: held \(running container remudero-tunnel mounts /);
  assert.deepEqual(fileBytes(f), bytes);

  // A docker that cannot be read proves no container stopped.
  const unread = bound(f, { FAKE_DOCKER_FAILS: "1" });
  assert.match(unread.stdout, /deleted nothing — reason: held \(docker could not be read/);
  assert.deepEqual(fileBytes(f), bytes);

  // A process holding an open write in the WAL.
  const holder = new DatabaseSync(f.historyDb);
  try {
    holder.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO thread_turns VALUES ('another', 't9', 'running')");
    const held = fileBytes(f);
    const r = bound(f);
    assert.match(r.stdout, /deleted nothing — reason: held \(.*thread_history_1\.sqlite-wal is not empty/);
    assert.deepEqual(fileBytes(f), held, "both databases are byte-identical under a live WAL holder");
  } finally {
    holder.close();
  }

  // The stopped window is the one caller. Markdown link destinations cite source without invoking it.
  // The recycle calls the library after `docker rm` and before `docker run`.
  const grep = (args: string[]) => spawnSync("git", ["grep", ...args], { cwd: REPO_ROOT, encoding: "utf8" }).stdout;
  const references = ["codex_history_bound", "codex-history-bound.sh"];
  const callers = grep(["-l", "-F", ...references.flatMap((reference) => ["-e", reference]), "--", ".", ":!test"])
    .split("\n").filter(Boolean).filter((path) => {
      if (!path.endsWith(".md")) return true;
      const text = readFileSync(join(REPO_ROOT, path), "utf8").replace(/\]\([^\s()]*\)/g, "]");
      return references.some((reference) => text.includes(reference));
    }).sort();
  assert.deepEqual(callers, ["deploy/codex-history-bound.sh", "deploy/recycle-container.sh"]);
  const line = (pattern: string) => Number(grep(["-n", "-F", "-e", pattern, "--", "deploy/recycle-container.sh"]).split("\n").filter(Boolean).at(-1)?.split(":")[1]);
  const call = line('codex_history_bound "${CODEX_DIR}" "${STATE_DIR}"');
  assert.ok(call > line("run_docker_control rm docker rm"), "after the container is removed");
  assert.ok(call < line('echo "recycle-container: docker run -d'), "before the next container starts");
});

test("W1-T14397 criterion 4: compaction is skipped, and the skip reported, when free space is less than twice the file's size", (t) => {
  const f = populated(t);
  const size = statSync(f.historyDb).size;
  // Free space of one-and-a-half times the history database: less than twice it.
  const r = bound(f, { FAKE_DF_KB: String(Math.floor((size * 1.5) / 1024)) });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!ids(f.stateDb, "SELECT id FROM threads").includes("old-gone"), "the rows are still pruned");
  assert.match(r.stdout, /could not reach the free pages — reason: insufficient-free-space; compaction skipped \(.*thread_history_1\.sqlite needs \d+ bytes free, \d+ available/);
  assert.ok(statSync(f.historyDb).size >= size, "the history database was not compacted");

  const unknown = populated(t);
  const u = bound(unknown, { RMD_CODEX_HISTORY_DF: join(unknown.root, "no-such-df") });
  assert.match(u.stdout, /compaction skipped \(.*needs \d+ bytes free, unreadable/);
});

test("W1-T14397 criterion 5: auth.json, config and credential files are byte-identical after the step", (t) => {
  const f = populated(t);
  const login = ["auth.json", "auth.json.lock", "config.toml", "rmd_registry_abc.config.toml", "installation_id", ".credentials.json"]
    .map((n) => join(f.codex, n));
  login.forEach((p, i) => writeFileSync(p, `login-or-config-${i}\n`));
  const before = login.map((p) => [sha(p), statSync(p).mtimeMs]);
  const r = bound(f);
  assert.match(r.stdout, /pruned 1 thread\(s\)/, "the step really ran");
  assert.deepEqual(login.map((p) => [sha(p), statSync(p).mtimeMs]), before);
});

test("a test process never prunes a Codex home it did not name", (t) => {
  const f = populated(t);
  const bytes = fileBytes(f);
  const r = bound(f, { RMD_CODEX_DIR: "", NODE_TEST_CONTEXT: "child-v8" });
  assert.match(r.stdout, /skipped — a test process never walks the agent history under HOME; set RMD_CODEX_DIR/);
  assert.deepEqual(fileBytes(f), bytes);
});

test("a Codex home with no state database asks no docker and deletes nothing", (t) => {
  const f = fixture(t, []);
  rmSync(f.stateDb);
  const r = bound(f, { FAKE_DOCKER_FAILS: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /deleted nothing — no Codex state database \(state_\*\.sqlite\) in this tree/);
  assert.doesNotMatch(r.stdout, /docker could not be read/, "docker was never consulted");
  assert.ok(existsSync(f.historyDb));
});

test("a window that spends its time budget leaves the remaining threads, and the compaction, for the next window", (t) => {
  const f = populated(t);
  const size = statSync(f.historyDb).size;
  const r = bound(f, { RMD_CODEX_HISTORY_BUDGET_S: "0" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /pruned 0 thread\(s\)/);
  assert.match(r.stdout, /could not reach 1 thread\(s\) — reason: time-budget \(0s spent\); they stay for the next stopped window/);
  assert.ok(ids(f.stateDb, "SELECT id FROM threads").includes("old-gone"));
  assert.equal(statSync(f.historyDb).size, size, "no compaction ran");
});
