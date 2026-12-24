// deploy/codex-history-live.mjs deletes the Codex threads the 14-day rule names while Codex processes hold the
// databases open. Drives the real script against real WAL databases with a second connection held open.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "deploy", "codex-history-live.mjs");
const MOUNT = "/home/node/.codex";
const DAY = 86_400;
const TABLES = ["thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state"] as const;
const nowS = () => Math.floor(Date.now() / 1000);

interface Home { root: string; codex: string; docker: string; state: DatabaseSync; history: DatabaseSync }

/** A Codex home whose two WAL databases stay open in this process, as a live Codex keeps them. */
function home(t: TestContext, opts: { autoVacuum?: number; indexed?: boolean } = {}): Home {
  const root = ownedFixtureDir(t, "codex-history-live").dir;
  const codex = join(root, "codex");
  mkdirSync(join(codex, "sessions"), { recursive: true });
  const state = new DatabaseSync(join(codex, "state_5.sqlite"));
  const history = new DatabaseSync(join(codex, "thread_history_1.sqlite"));
  for (const db of [state, history]) db.exec(`PRAGMA auto_vacuum=${opts.autoVacuum ?? 0}; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000`);
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  for (const table of TABLES) {
    history.exec(`CREATE TABLE ${table} (thread_id TEXT NOT NULL, n INTEGER NOT NULL, body TEXT NOT NULL${opts.indexed === false ? "" : ", PRIMARY KEY (thread_id, n)"})`);
  }
  t.after(() => { for (const db of [state, history]) if (db.isOpen) db.close(); });
  const h = { root, codex, docker: join(root, "docker"), state, history };
  containers(h, { "remudero-daemon": [{ Source: codex, Destination: MOUNT }] });
  return h;
}

/** A `docker` that lists these containers (stopped ones only under `ps -a`) with these mounts. */
function containers(h: Home, all: Record<string, Array<{ Source: string; Destination: string }>>): void {
  const cases = Object.entries(all).map(([name, mounts]) => `  *" id-${name}") echo '${JSON.stringify(mounts)}' ;;`);
  writeFileSync(h.docker, ["#!/usr/bin/env bash", `if [ "$1" = ps ]; then [ "$2" = -a ] && printf '%s\\n' ${Object.keys(all).map((name) => `"id-${name} ${name}"`).join(" ")}; exit 0; fi`,
    'case "$*" in', ...cases, "  *) exit 1 ;;", "esac", ""].join("\n"));
  chmodSync(h.docker, 0o755);
}

function thread(h: Home, id: string, ageDays: number, rollout = `${MOUNT}/sessions/${id}.jsonl`): void {
  h.state.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(id, rollout, nowS() - ageDays * DAY);
  for (const table of TABLES) for (let n = 0; n < 4; n++) h.history.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`).run(id, n, "x".repeat(8192));
}

const ids = (h: Home) => h.state.prepare("SELECT id FROM threads ORDER BY id").all().map((r) => String((r as { id: string }).id));
const historyIds = (h: Home, table: string) => h.history.prepare(`SELECT DISTINCT thread_id AS id FROM ${table} ORDER BY 1`).all().map((r) => String((r as { id: string }).id));
const prune = (h: Home, args: string[] = [], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["--no-warnings", SCRIPT, h.codex, ...args], { encoding: "utf8", env: { ...process.env, RMD_CODEX_HISTORY_DOCKER: h.docker, ...env } });

test("an old thread whose rollout file is gone is deleted with its history rows while another process holds both databases open", (t) => {
  const h = home(t);
  for (let i = 0; i < 30; i++) thread(h, `gone-${i}`, 30);
  thread(h, "young", 2);
  thread(h, "old-in-home", 30);
  thread(h, "old-elsewhere", 30);
  const data = join(h.root, "data-disk");
  for (const p of [join(h.codex, "sessions", "old-in-home.jsonl"), join(data, "old-elsewhere.jsonl")]) {
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, "{}\n");
  }
  const kept = ["old-elsewhere", "old-in-home", "young"];
  const r = prune(h, ["--sessions", data]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(ids(h), kept);
  for (const table of TABLES) assert.deepEqual(historyIds(h, table), kept, table);
  const lines = r.stdout.split("\n");
  const report = lines.findIndex((l) => /would delete 30 of 33 thread\(s\)/.test(l));
  const done = lines.findIndex((l) => /deleted 30 thread\(s\) and 480 history row\(s\); kept 0 /.test(l));
  assert.ok(report >= 0 && done > report, `the report comes before the deletion:\n${r.stdout}`);
  assert.match(r.stdout, /MiB is free for Codex to fill before the file grows/);
});

test("a dry run reports the same threads and changes no row", (t) => {
  const h = home(t);
  thread(h, "gone", 30);
  thread(h, "young", 2);
  const r = prune(h, ["--dry-run"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /DRY RUN.*would delete 1 of 2 thread\(s\)/);
  assert.doesNotMatch(r.stdout, /: deleted /);
  assert.deepEqual(ids(h), ["gone", "young"]);
  assert.deepEqual(historyIds(h, "thread_items"), ["gone", "young"]);
});

test("invariant:live-thread-keeps-its-rows: a thread a Codex process updates or whose rollout file returns after the report keeps every row", async (t) => {
  const h = home(t);
  for (const id of ["gone", "rollout-returns", "touched"]) thread(h, id, 30);
  // A Codex writer holds the lock, so the prune prints its report and then waits.
  h.state.exec("BEGIN IMMEDIATE");
  const child = spawn(process.execPath, ["--no-warnings", SCRIPT, h.codex], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, RMD_CODEX_HISTORY_DOCKER: h.docker } });
  let out = "";
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  await new Promise<void>((resolve) => child.stdout.on("data", (d) => { out += String(d); if (/thread_history_1\.sqlite: /.test(out)) resolve(); }));
  assert.match(out, /would delete 3 of 3 thread\(s\)/);
  h.state.prepare("UPDATE threads SET updated_at = ? WHERE id = 'touched'").run(nowS());
  mkdirSync(join(h.codex, "sessions"), { recursive: true });
  writeFileSync(join(h.codex, "sessions", "rollout-returns.jsonl"), "{}\n");
  h.state.exec("COMMIT");
  assert.equal(await exited, 0, out);
  assert.match(out, /deleted 1 thread\(s\) and 16 history row\(s\); kept 2 that came back into use/);
  assert.deepEqual(ids(h), ["rollout-returns", "touched"]);
  for (const table of TABLES) assert.deepEqual(historyIds(h, table), ["rollout-returns", "touched"], table);
});

test("a Codex writer that shares the databases never fails while a large backlog is pruned", async (t) => {
  const h = home(t);
  h.state.exec("BEGIN"); h.history.exec("BEGIN");
  for (let i = 0; i < 1500; i++) thread(h, `gone-${i}`, 30);
  h.state.exec("COMMIT"); h.history.exec("COMMIT");
  const child = spawn(process.execPath, ["--no-warnings", SCRIPT, h.codex], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, RMD_CODEX_HISTORY_DOCKER: h.docker } });
  let out = "";
  child.stdout.on("data", (d) => { out += String(d); });
  let running = true;
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => { running = false; resolve(code); }));
  let writes = 0;
  while (running) {
    thread(h, `live-${writes++}`, 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(await exited, 0, out);
  assert.ok(writes > 10, `the writer ran beside the prune (${writes} writes)`);
  assert.equal(ids(h).length, writes, "every live thread is there and every old one is gone");
  assert.equal(historyIds(h, "thread_items").length, writes);
  assert.match(out, /deleted 1500 thread\(s\)/);
});

test("a batch ends when its time is up, also when its threads take far longer to delete than the batch before", (t) => {
  const h = home(t);
  // Quick threads first, so the batch grows to its full 100. Then 100 threads that each keep SQLite counting for a while,
  // one of them alone for longer than a batch may take.
  h.state.exec(`CREATE TRIGGER slow AFTER DELETE ON threads WHEN old.id LIKE 'slow-%' BEGIN
    SELECT (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < iif(old.id = 'slow-50', 2000000, 200000)) SELECT count(*) FROM c); END`);
  h.state.exec("BEGIN"); h.history.exec("BEGIN");
  for (let i = 0; i < 155; i++) thread(h, `quick-${i}`, 30);
  for (let i = 0; i < 100; i++) thread(h, `slow-${i}`, 30);
  h.state.exec("COMMIT"); h.history.exec("COMMIT");
  const from = Date.now();
  const r = prune(h);
  const took = Date.now() - from;
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(ids(h), [], "a batch that ended early leaves its other threads to the next one");
  const longest = Number(/longest lock (\d+)ms/.exec(r.stdout)?.[1]);
  // Compared with the run itself, so that a slow machine changes both. One batch for all 100 takes about half of the run.
  assert.ok(longest < took / 5, `the longest lock took ${longest} of ${took} ms`);
});

test("free pages are given back in steps where the database is in incremental auto-vacuum mode", (t) => {
  const h = home(t, { autoVacuum: 2 });
  for (let i = 0; i < 200; i++) thread(h, `gone-${i}`, 30);
  h.history.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const file = join(h.codex, "thread_history_1.sqlite");
  const before = statSync(file).size;
  const r = prune(h);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /thread_history_1\.sqlite: .*auto_vacuum=2/);
  h.history.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.ok(statSync(file).size < before / 10, `${before} -> ${statSync(file).size}`);
});

test("a step that gives free pages back ends when its time is up, and every page still goes back", (t) => {
  const h = home(t, { autoVacuum: 2 });
  h.state.exec("BEGIN"); h.history.exec("BEGIN");
  for (let i = 0; i < 155; i++) thread(h, `gone-${i}`, 30);
  h.state.exec("COMMIT"); h.history.exec("COMMIT");
  h.history.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  // The disk is quick while the steps grow, and then every page takes 0.5 ms, as on a busy host.
  const slowDisk = join(h.root, "slow-disk.mjs");
  writeFileSync(slowDisk, `import { DatabaseSync } from "node:sqlite";
    const prepare = DatabaseSync.prototype.prepare;
    let pages = 0;
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (!sql.includes("incremental_vacuum")) return statement;
      const iterate = function* () {
        for (const row of statement.iterate()) {
          if (++pages > 3700) for (const until = performance.now() + 0.5; performance.now() < until;);
          yield row;
        }
      };
      return { iterate, all: () => [...iterate()] };
    };`);
  const file = join(h.codex, "thread_history_1.sqlite");
  const before = statSync(file).size;
  const from = Date.now();
  const r = prune(h, [], { NODE_OPTIONS: `--import ${slowDisk}` });
  const took = Date.now() - from;
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /thread_history_1\.sqlite now: .* of which 0\.0MiB is free/);
  h.history.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.ok(statSync(file).size < before / 10, `${before} -> ${statSync(file).size}`);
  const longest = Number(/longest lock (\d+)ms/.exec(r.stdout)?.[1]);
  assert.ok(longest < took / 5, `the longest lock took ${longest} of ${took} ms`);
});

/** `count` old threads with one small history row each: a batch waits 20 ms at least, so 20,000 outlast 4 seconds. */
function backlog(h: Home, count: number): void {
  h.state.exec("BEGIN"); h.history.exec("BEGIN");
  const row = h.state.prepare("INSERT INTO threads VALUES (?, ?, ?)");
  const item = h.history.prepare("INSERT INTO thread_items VALUES (?, 0, ?)");
  for (let i = 0; i < count; i++) { row.run(`gone-${i}`, `${MOUNT}/sessions/gone-${i}.jsonl`, nowS() - 30 * DAY); item.run(`gone-${i}`, "x".repeat(2048)); }
  h.state.exec("COMMIT"); h.history.exec("COMMIT");
  h.history.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

test("a run too short for the whole backlog still hands back the space of what it deleted", (t) => {
  const h = home(t, { autoVacuum: 2 });
  backlog(h, 20_000);
  const file = join(h.codex, "thread_history_1.sqlite");
  const before = statSync(file).size;
  const r = prune(h, [], { RMD_CODEX_HISTORY_LIVE_BUDGET_S: "7" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const left = ids(h).length;
  assert.ok(left > 0 && left < 20_000, `${left} thread(s) left`);
  assert.match(r.stdout, new RegExp(`stopped early — .*; ${left} thread\\(s\\) wait for the next night`));
  h.history.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.ok(statSync(file).size < before, `${before} -> ${statSync(file).size}`);
});

test("where no space can be handed back, deleting uses the whole time budget", (t) => {
  const h = home(t);
  backlog(h, 20_000);
  const r = prune(h, [], { RMD_CODEX_HISTORY_LIVE_BUDGET_S: "4" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /stopped early — the time budget is spent; \d+ thread\(s\) wait for the next night/);
});

test("a run whose time is spent, and one a writer blocks, stop early and leave the rest for the next night", (t) => {
  const h = home(t);
  for (let i = 0; i < 4; i++) thread(h, `gone-${i}`, 30);
  h.state.exec("BEGIN IMMEDIATE");
  const r = prune(h, [], { RMD_CODEX_HISTORY_LIVE_BUDGET_S: "1" });
  h.state.exec("COMMIT");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /stopped early — a writer kept the database busy; 4 thread\(s\) wait for the next night/);
  assert.equal(ids(h).length, 4);
});

test("a delete that would scan a large table is refused before anything is deleted, and a dry run still prints its counts", (t) => {
  const h = home(t, { indexed: false });
  thread(h, "gone", 30);
  h.history.exec("WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 1001) INSERT INTO thread_turns SELECT 'other', n, '' FROM c");
  const dry = prune(h, ["--dry-run"]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /would delete 1 of 1 thread\(s\)/);
  assert.match(dry.stdout, /a real run would refuse: h0\."thread_turns" has more than 1000 rows/);
  const scan = prune(h);
  assert.equal(scan.status, 1);
  assert.match(scan.stdout, /failed — refused: a delete would scan h0\."thread_turns"/);
  assert.deepEqual(ids(h), ["gone"]);
});

test("a small table that cascades from threads with no index is allowed, and a run stops when it grows large", async (t) => {
  const h = home(t);
  h.state.exec("CREATE TABLE guardian_review_feedback (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE)");
  for (const id of ["first", "young"]) thread(h, id, id === "young" ? 1 : 30);
  h.state.exec("INSERT INTO guardian_review_feedback VALUES ('a', 'first'), ('b', 'young')");
  const small = prune(h);
  assert.equal(small.status, 0, small.stdout + small.stderr);
  assert.match(small.stdout, /a delete reads all of main\."guardian_review_feedback", which has no index for it: 2 row\(s\)/);
  assert.deepEqual(ids(h), ["young"]);
  assert.deepEqual(h.state.prepare("SELECT id FROM guardian_review_feedback").all().map((r) => (r as { id: string }).id), ["b"], "the cascade still runs");

  thread(h, "second", 30);
  h.state.exec("BEGIN IMMEDIATE");
  const child = spawn(process.execPath, ["--no-warnings", SCRIPT, h.codex], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, RMD_CODEX_HISTORY_DOCKER: h.docker } });
  let out = "";
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  await new Promise<void>((resolve) => child.stdout.on("data", (d) => { out += String(d); if (/a delete reads all of/.test(out)) resolve(); }));
  h.state.exec("WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 1001) INSERT INTO guardian_review_feedback SELECT 'n' || n, 'young' FROM c");
  h.state.exec("COMMIT");
  assert.equal(await exited, 0, out);
  assert.match(out, /deleted 0 thread\(s\)[^\n]*\n[^\n]*stopped early — main\."guardian_review_feedback", which a delete scans, grew past 1000 rows; 1 thread\(s\) wait/);
  assert.deepEqual(ids(h), ["second", "young"]);
});

test("a thread whose rollout file is in any container's sessions folder is kept, and a folder that can't be named deletes nothing", (t) => {
  const h = home(t);
  for (const id of ["gone", "in-running", "in-stopped"]) thread(h, id, 30);
  const own = (name: string) => {
    const dir = join(h.root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, `in-${name}.jsonl`), "{}\n");
    return [{ Source: h.codex, Destination: MOUNT }, { Source: dir, Destination: `${MOUNT}/sessions` }];
  };
  const running = own("running"), stopped = own("stopped");
  const lost = [running[0]!, { Source: join(h.root, "nowhere"), Destination: `${MOUNT}/sessions` }];
  const nothing = (why: RegExp) => {
    const r = prune(h);
    assert.match(r.stdout, why);
    assert.match(r.stdout, /deleted nothing — .*, so no rollout was proved gone/);
    assert.equal(ids(h).length, 3);
    const dry = prune(h, ["--dry-run"]);
    assert.match(dry.stdout, /an upper limit only — .*a real run would delete nothing/);
  };
  containers(h, { running, stopped: lost });
  nothing(/the sessions folder of stopped, .*nowhere, is not a directory/);
  containers(h, { other: [{ Source: h.root + "-elsewhere", Destination: "/data" }] });
  nothing(/no container mounts this Codex home/);
  writeFileSync(h.docker, "#!/usr/bin/env bash\nexit 1\n");
  nothing(/docker could not be read/);
  containers(h, { running, stopped });
  assert.match(prune(h, ["--sessions", join(h.root, "nowhere")]).stdout, /the sessions folder of --sessions, .*nowhere, is not a directory/);
  assert.equal(ids(h).length, 3);
  const r = prune(h);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(ids(h), ["in-running", "in-stopped"]);
});

test("a container that is gone before its inspect does not stop the prune, and one Docker keeps listing does", (t) => {
  const h = home(t);
  thread(h, "gone", 30);
  thread(h, "in-late", 30);
  const late = join(h.root, "late");
  mkdirSync(late);
  writeFileSync(join(late, "in-late.jsonl"), "{}\n");
  const seen = join(h.root, "listed-once");
  /** Lists `first`, then `rest` from the second listing on. Only `id-late` can be inspected. */
  const docker = (first: string[], rest: string[], error = "Error: No such object: x") => {
    const print = (lines: string[]) => `printf '%s\\n' ${lines.map((l) => `"${l}"`).join(" ")}`;
    const mounts = JSON.stringify([{ Source: h.codex, Destination: MOUNT }, { Source: late, Destination: `${MOUNT}/sessions` }]);
    rmSync(seen, { force: true });
    writeFileSync(h.docker, ["#!/usr/bin/env bash",
      `if [ "$1" = ps ]; then if [ -e ${seen} ]; then ${print(rest)}; else touch ${seen}; ${print(first)}; fi; exit 0; fi`,
      `case "$*" in *" id-late") echo '${mounts}' ;; *) echo '${error}' >&2; exit 1 ;; esac`, ""].join("\n"));
  };
  for (const [first, rest, error] of [
    [["id-late late", "id-stuck stuck"], ["id-late late", "id-stuck stuck"], undefined],
    [["id-late late", "id-brief brief"], ["id-late late"], "Error: permission denied"],
    [["id-late late", "id-nameless "], ["id-late late"], "Error: permission denied"],
  ] as const) {
    docker([...first], [...rest], error);
    assert.match(prune(h).stdout, /deleted nothing — docker could not be read/);
    assert.equal(ids(h).length, 2);
  }
  // The first listing names a brief container and one being removed; the second also sees the container that replaced it.
  docker(["id-brief brief", "id-nameless "], ["id-nameless ", "id-late late"]);
  const r = prune(h);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(ids(h), ["in-late"], "the replacement's sessions folder was found");
});

test("a Codex home with no state database is left alone", (t) => {
  const h = home(t);
  const empty = join(h.root, "empty");
  mkdirSync(empty);
  assert.match(prune({ ...h, codex: empty }).stdout, /no Codex state database/);
});

test("the nightly reclaim rung runs the live prune on the Codex home, and a dry run of the rung deletes nothing", (t) => {
  const h = home(t);
  thread(h, "gone", 30);
  thread(h, "gone-but-mounted", 30);
  const mounted = join(h.root, "sibling-sessions");
  mkdirSync(mounted);
  writeFileSync(join(mounted, "gone-but-mounted.jsonl"), "{}\n");
  containers(h, { "remudero-site-daemon": [{ Source: h.codex, Destination: MOUNT }, { Source: mounted, Destination: `${MOUNT}/sessions` }] });
  // The rung's own step, cut from the script between its heading and the next section's.
  const script = readFileSync(join(REPO_ROOT, "deploy", "host-update.sh"), "utf8");
  const step = script.slice(script.indexOf("# ── 4-0. CODEX THREAD HISTORY"), script.indexOf("# ── 4a. GIT OBJECT RECLAIM"));
  const rung = (dry: string) => spawnSync("bash", ["-c", `set -euo pipefail\n${step}`, join(REPO_ROOT, "deploy", "host-update.sh")], { encoding: "utf8",
    env: { ...process.env, PATH: `${h.root}:${join(process.execPath, "..")}:${process.env.PATH}`, RECLAIM_ONLY: "1", DRY_RUN: dry, RMD_CODEX_DIR: h.codex, CODEX_DIR: h.codex,
      STATE_DIR: join(h.root, "state"), RMD_CODEX_SESSIONS_DIR: join(h.root, "none") } });
  const dry = rung("1");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /DRY RUN.*would delete 1 of 2 thread\(s\)/);
  assert.equal(ids(h).length, 2);
  const live = rung("0");
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /deleted 1 thread\(s\)/);
  assert.deepEqual(ids(h), ["gone-but-mounted"]);
});
