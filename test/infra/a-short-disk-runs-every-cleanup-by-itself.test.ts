/** W1-T17939: a short disk starts every store's own cleanup by itself (scripts/disk-relief.mjs, from the heartbeat). */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { STORE_IDLE_MS, storeIdleMs } from "#src/lib/child-entry-store.js";
import { evaluateReserve } from "#src/lib/host-resource-gardener.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Disk = { usedPct: number; freeBytes: number };
type Step = { name: string; at: string[]; run: (at: string[]) => number | void | { entries?: number; bytes: number; more?: boolean } | Promise<number | void> };
type Row = { step: string; skipped?: string[]; freed: Record<string, { entries?: number; bytes: number; free_in_file?: number; note?: string }>; freed_bytes: number; failed?: Record<string, string>; relieved: boolean };
// @ts-expect-error The executable .mjs module has no declarations.
const relief = (await import("#scripts/disk-relief.mjs")) as {
  main: (opts: { env: NodeJS.ProcessEnv; argv: string[]; now?: number; read?: (at: string) => Disk; steps?: Step[] }) => Promise<number>;
  relieve: (opts: { watched: string[]; steps: Step[]; unfinished?: string[]; read: (at: string) => Disk; device: (at: string) => number }) => Promise<Omit<Row, "step"> | undefined>;
  readDisk: (at: string) => Disk;
  takeLock: (file: string) => boolean;
  RETRY_IDLE_MS: number;
  SHORT_PCT: number;
  RELIEVED_PCT: number;
};

const HOUR = 3_600_000;
const GIB = 1024 ** 3;
const put = (file: string, text = "x"): string => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, text), file);
const age = (path: string, hours: number): void => {
  const at = Date.now() / 1000 - hours * 3600;
  utimesSync(path, at, at);
};

function bed(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-disk-relief-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root");
  const base = join(dir, "data");
  for (const folder of [join(root, "state"), base, join(dir, "home")]) mkdirSync(folder, { recursive: true });
  const env = { HOME: join(dir, "home"), RMD_ROOT: root, RMD_DISK_RELIEF_BASE: base, RMD_DISK_RELIEF_SCRATCH: join(dir, "scratch") };
  const rows = (): Row[] => {
    const ledger = join(root, "state", "ledger.ndjson");
    return existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row) : [];
  };
  return { dir, root, base, env, rows };
}

test("W1-T17939: a short disk loses its unused builds and dead digests and nothing else", async (t) => {
  const { base, env, rows } = bed(t);
  const instance = join(base, "state2");
  const build = (hash: string, hours: number): string => {
    const folder = dirname(put(join(instance, "child-entries", hash, "manifest.json"), JSON.stringify({ sourceHash: hash })));
    age(folder, hours);
    return folder;
  };
  const unused = build("a".repeat(64), 30);
  const fresh = build("b".repeat(64), 0);
  const running = build("c".repeat(64), 30);
  put(join(instance, "daemon-install", "dist", "child-entries", "manifest.json"), JSON.stringify({ sourceHash: "c".repeat(64) }));
  const digests = join(instance, "state", "cache", "rotation-digests");
  const dead = put(join(digests, "ladder%2Eold", "ledger.1.json"));
  const used = put(join(digests, "queue-judge", "ledger.1.json"));
  const mixed = put(join(digests, "steps", "ledger.1.json"));
  put(join(digests, "steps", "ledger.2.json"));
  for (const path of [dead, dirname(dead), mixed, dirname(mixed)]) age(path, 100);
  const kept = [put(join(instance, "state-backups", "one.tar")), put(join(instance, "state", "ledger.1.ndjson.gz"))];
  for (const path of kept) age(path, 9000);

  assert.equal(await relief.main({ env, argv: [], read: () => ({ usedPct: 90, freeBytes: GIB }) }), 0);

  assert.deepEqual([unused, dirname(dead)].map(existsSync), [false, false]);
  assert.deepEqual([fresh, running, used, mixed, ...kept].map(existsSync), [true, true, true, true, true, true]);
  const [row] = rows();
  assert.equal(row!.step, "host_cleanup.disk_relief");
  assert.equal(row!.freed["compiled_builds"]!.entries, 1);
  assert.equal(row!.freed["rotation_digests"]!.entries, 1);
  assert.equal(row!.relieved, false);
});

test("W1-T17939: the cleanups run until the disk has room and a failed one stops nothing", async (t) => {
  const { base, env, rows } = bed(t);
  let used = 90;
  const ran: string[] = [];
  const step = (name: string, frees: number): Step => ({
    name, at: [base],
    run: () => {
      ran.push(name);
      if (!frees) throw new Error("Command failed\nthe store said no");
      used -= frees;
      return 1;
    },
  });
  // The temp folder may be on a disk of its own (it is on the fleet's host); then `/` is a second disk, and it has room.
  const alone = statSync(base).dev !== statSync("/").dev;
  const read = (at: string): Disk => (at === "/" && alone ? { usedPct: 10, freeBytes: 90 * GIB } : { usedPct: used, freeBytes: (100 - used) * GIB });
  assert.equal(await relief.main({ env, argv: [], read, steps: [step("first", 6), step("broken", 0), step("second", 10), step("third", 5)] }), 1);
  assert.deepEqual(ran, ["first", "broken", "second"]);
  const [row] = rows();
  assert.deepEqual([row!.relieved, row!.freed_bytes, row!.failed], [true, 16 * GIB, { broken: "the store said no" }]);

  // Two disks, one short: a store on the disk with room is left alone, and only the short disk is counted.
  used = 90;
  ran.length = 0;
  const twoDisks = await relief.relieve({
    watched: ["/", base], steps: [{ ...step("elsewhere", 5), at: ["/"] }, step("here", 20)],
    read: (at) => (at === "/" ? { usedPct: 10, freeBytes: 90 * GIB } : { usedPct: used, freeBytes: (100 - used) * GIB }),
    device: (at) => (at === "/" ? 1 : 2),
  });
  assert.deepEqual([ran, twoDisks?.freed_bytes, twoDisks?.relieved], [["here"], 20 * GIB, true]);
});

test("W1-T17939: no cleanup starts on a disk with room or beside a running one", async (t) => {
  const { root, base, env, rows } = bed(t);
  let ran = 0;
  const steps: Step[] = [{ name: "store", at: [base], run: () => void ran++ }];
  const full = (): Disk => ({ usedPct: 90, freeBytes: GIB });
  const go = (now: number, read = full, argv: string[] = []): Promise<number> => relief.main({ env, argv, now, read, steps });
  const start = Date.now();

  await go(start, () => ({ usedPct: relief.SHORT_PCT - 1, freeBytes: 30 * GIB }));
  t.mock.method(console, "log", () => {});
  await go(start, full, ["--dry-run"]);
  assert.deepEqual([ran, rows().length], [0, 0]);

  const lock = join(root, "state", "disk-relief.lock");
  assert.equal(relief.takeLock(lock), true);
  await go(start);
  assert.equal(ran, 0, "a live owner holds the lock");
  writeFileSync(lock, "2147483646 1\n");
  await go(start);
  assert.equal(ran, 1, "a dead owner's lock is taken over");
  assert.equal(existsSync(lock), false);

  await go(start + relief.RETRY_IDLE_MS - 1);
  assert.equal(ran, 1, "the last pass freed nothing, so the next one waits");
  await go(start + relief.RETRY_IDLE_MS);
  assert.equal(ran, 2);
});

test("W1-T18033: a cleanup that ran out of time makes the next pass start without the hour's wait", async (t) => {
  const { base, env } = bed(t);
  const more = [true, false, false];
  let ran = 0;
  const steps: Step[] = [{ name: "store", at: [base], run: () => ({ bytes: 5, ...(more[ran++] ? { more: true } : {}) }) }];
  const start = Date.now();
  for (const wait of [0, 1, 2]) await relief.main({ env, argv: [], now: start + wait, read: () => ({ usedPct: 90, freeBytes: GIB }), steps });
  assert.equal(ran, 2, "the second pass had time left, so the third waits");
});

test("W1-T18131: a cleanup goes on below the start mark until the disk has room", async (t) => {
  const { root, base, env, rows } = bed(t);
  const last = (): { unfinished: string[] } => JSON.parse(readFileSync(join(root, "state", "disk-relief-last.json"), "utf8")) as { unfinished: string[] };
  const below = relief.SHORT_PCT - 1;
  let used = below;
  let frees = 3;
  let ran = 0;
  const steps: Step[] = [{ name: "store", at: [base], run: () => (ran++, (used -= frees), { bytes: frees * GIB }) }];
  const read = (): Disk => ({ usedPct: used, freeBytes: (100 - used) * GIB });
  let now = Date.now();
  const pass = (): Promise<number> => relief.main({ env, argv: [], now: (now += 5 * 60_000), read, steps });

  await pass();
  assert.equal(ran, 0, "a disk just below the start mark starts no cleanup");
  used = 81;
  await pass();
  assert.deepEqual([used, last().unfinished.length > 0], [78, true]);
  frees = 0;
  await pass();
  await pass();
  assert.equal(ran, 2, "the second pass had nothing to remove, so the third waits its hour");
  now += relief.RETRY_IDLE_MS;
  frees = 4;
  await pass();
  assert.deepEqual([used, last().unfinished, rows().at(-1)!.relieved], [74, [], true]);
  used = below;
  await pass();
  assert.equal(ran, 3, "the cleanup is over, so the next one starts at the start mark again");

  used = 81;
  frees = 3;
  await pass();
  used = 70; // something else made room
  await pass();
  used = below;
  await pass();
  assert.deepEqual([ran, last().unfinished], [4, []]);
});

test("W1-T18131: only the disk that a cleanup left unfinished is taken on below the start mark", async (t) => {
  const { dir, base } = bed(t);
  const cleaned: string[] = [];
  const step = (at: string): Step => ({ name: at, at: [at], run: () => void cleaned.push(at) });
  const row = await relief.relieve({ watched: [dir, base], unfinished: [base], steps: [step(dir), step(base)], device: (at) => (at === base ? 2 : 1), read: () => ({ usedPct: relief.SHORT_PCT - 1, freeBytes: GIB }) });
  assert.deepEqual([cleaned, row?.relieved], [[base], false]);
});

/** A Codex home with one 1970 thread, and a stand-in Docker that lists one container mounting it. */
function codexHome(t: TestContext, dir: string, padding = 0) {
  const codex = join(dir, "codex");
  mkdirSync(join(codex, "sessions"), { recursive: true });
  const state = new DatabaseSync(join(codex, "state_5.sqlite"));
  t.after(() => state.close());
  state.exec("PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL");
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, updated_at INTEGER NOT NULL, title TEXT)");
  state.prepare("INSERT INTO threads VALUES ('old', '/home/node/.codex/sessions/old.jsonl', 1000, ?)").run("x".repeat(padding));
  state.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const docker = join(dir, "docker");
  writeFileSync(docker, `#!/bin/sh\n[ "$1" = ps ] && echo "id-1 remudero-daemon" || echo '${JSON.stringify([{ Source: codex, Destination: "/home/node/.codex" }])}'\n`, { mode: 0o755 });
  return { codex, docker, threads: (): number => state.prepare("SELECT id FROM threads").all().length };
}

test("W1-T17939: a short disk prunes the Codex history even when a store before it can't be cleaned", async (t) => {
  const { dir, root, base, env, rows } = bed(t);
  const { codex, docker, threads } = codexHome(t, dir);
  // A build that vanishes while its store is read, as when that store's own daemon prunes it at the same time.
  mkdirSync(join(base, "one", "child-entries"), { recursive: true });
  symlinkSync(join(dir, "gone"), join(base, "one", "child-entries", "d".repeat(64)));
  const other = dirname(put(join(base, "two", "child-entries", "e".repeat(64), "manifest.json")));
  age(other, 30);
  put(join(root, "codex-sessions.ready"), `${join(codex, "sessions")}\n`);
  put(join(env.HOME, ".local/share/remudero/dependencies/.rmd-dependency-seed-root.json"), "{}");
  const unreadable = join(dir, "x".repeat(300));

  const status = await relief.main({
    env: { ...env, RMD_CODEX_DIR: codex, RMD_CODEX_HISTORY_DOCKER: docker, RMD_DISK_RELIEF_SCRATCH: unreadable }, argv: [],
    read: () => ({ usedPct: 90, freeBytes: GIB }),
  });

  const [row] = rows();
  assert.equal(status, 1);
  assert.deepEqual(Object.keys(row!.failed ?? {}), ["compiled_builds"]);
  assert.match(row!.failed!["compiled_builds"]!, /ENOENT/);
  assert.equal(existsSync(other), false, "the store after the failing one is still cleaned");
  assert.deepEqual(Object.keys(row!.freed), ["package_store", "codex_history"]);
  assert.equal(threads(), 0);
});

test("W1-T18033: a folder a pass can't read is passed over and named, and lost+found is never searched", async (t) => {
  const { base, env, rows } = bed(t);
  // Reading a folder as a file fails for every account; a folder without read permission would still open for root.
  mkdirSync(join(base, "one", "daemon-install", "dist", "child-entries", "manifest.json"), { recursive: true });
  const old = (instance: string): string => {
    const folder = dirname(put(join(base, instance, "child-entries", "a".repeat(64), "manifest.json"), "x".repeat(9000)));
    age(folder, 30);
    return folder;
  };
  const [unused, foreign] = [old("one"), old("lost+found")];

  assert.equal(await relief.main({ env, argv: [], read: () => ({ usedPct: 90, freeBytes: GIB }) }), 0);

  const [row] = rows();
  assert.deepEqual(row!.skipped, [`${join(base, "one", "daemon-install")}: EISDIR`]);
  assert.deepEqual([existsSync(unused), existsSync(foreign)], [false, true]);
  assert.equal(row!.freed["compiled_builds"]!.entries, 1);
  assert.ok(row!.freed["compiled_builds"]!.bytes >= 9000, "its own count, though the disk's free space never moved");
});

test("W1-T18033: the row says what the Codex prune gave back to the disk and what is left inside the files", async (t) => {
  const { dir, env, rows } = bed(t);
  const { codex, docker, threads } = codexHome(t, dir, 4_000_000);
  const file = join(codex, "state_5.sqlite");
  const before = statSync(file).size;

  await relief.main({
    env: { ...env, RMD_CODEX_DIR: codex, RMD_CODEX_HISTORY_DOCKER: docker }, argv: [], read: () => ({ usedPct: 90, freeBytes: GIB }),
  });

  const freed = rows()[0]!.freed["codex_history"]!;
  assert.equal(threads(), 0);
  assert.equal(freed.bytes, before - statSync(file).size);
  assert.ok(freed.bytes > 3_000_000, `the file shrank by ${freed.bytes}`);
  assert.equal(freed.free_in_file, 0);
  assert.match(freed.note!, /^deleted 1 thread\(s\)/);
});

test("W1-T17939: two prunes of the Codex history never overlap", (t) => {
  const { dir } = bed(t);
  const { codex, docker, threads } = codexHome(t, dir);
  const prune = () => spawnSync(process.execPath, ["--no-warnings", join(REPO_ROOT, "deploy", "codex-history-live.mjs"), codex, "--sessions", join(codex, "sessions")], {
    encoding: "utf8", env: { ...process.env, RMD_CODEX_HISTORY_DOCKER: docker },
  });
  const lock = join(codex, ".codex-history-live.lock");

  assert.equal(relief.takeLock(lock), true);
  const second = prune();
  assert.equal(second.status, 0);
  assert.match(second.stdout, /deleted nothing — another run is pruning this tree now/);
  assert.deepEqual([threads(), existsSync(lock)], [1, true], "the running prune keeps its lock");

  writeFileSync(lock, "2147483646 1\n");
  const third = prune();
  assert.match(third.stdout, /deleted 1 thread/, third.stdout + third.stderr);
  assert.deepEqual([threads(), existsSync(lock)], [0, false]);
});

test("W1-T17939: the used share is the one df prints", () => {
  const out = spawnSync("df", ["-Pk", tmpdir()], { encoding: "utf8" }).stdout.trim().split("\n").at(-1)!;
  const { usedPct, freeBytes } = relief.readDisk(tmpdir());
  assert.ok(Math.abs(usedPct - Number(/(\d+)%/.exec(out)![1])) <= 1);
  assert.ok(freeBytes > 0);
});

test("W1-T18528: a filling data disk is cleaned before the low-disk page opens", () => {
  // The host's data disk as df printed it on 2026-12-22: 1K blocks in all, and those that are used or free for users.
  const total = 131_460_100;
  const usable = 101_206_388 + 23_529_720;
  const reserve = Math.floor((total * 15) / 100); // the janitor's 85% mark, as the heartbeat publishes it
  const at = (freeKb: number) => ({
    usedPct: Math.ceil(((usable - freeKb) * 100) / usable),
    paged: evaluateReserve("azure", [{ host: "azure", beatTs: "", tsMs: 0, consumers: {}, values: { state_free_kb: freeKb, state_reserve_kb: reserve } }]).length > 0,
    shortWindow: storeIdleMs("/", () => freeKb / total) < STORE_IDLE_MS,
  });
  const falling = Array.from({ length: 400 }, (_, i) => at(usable * 0.4 - i * 104_857)); // 0.1 GiB a step
  const started = falling.findIndex(({ usedPct }) => usedPct >= relief.SHORT_PCT);
  const paged = falling.findIndex((disk) => disk.paged);
  assert.ok(started > 0 && paged > 0, "the fall passes both marks");
  assert.ok(paged - started >= 10, `the cleanup has at least 1 GiB to work with before the page, not ${(paged - started) / 10}`);
  assert.deepEqual(falling.filter((disk) => disk.usedPct >= relief.RELIEVED_PCT && !disk.shortWindow), [], "above the goal, builds go after the short window");
  assert.equal(falling[0].shortWindow, false, "a disk with room keeps builds for the long window");
});

test("W1-T18528: the heartbeat starts the cleanup at its start mark and the clock of its verdict at 80%", { skip: process.platform !== "linux" }, (t) => {
  const { dir, root, base, env } = bed(t);
  const bin = join(dir, "bin");
  writeFileSync(put(join(bin, "git")), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  // Only the reading of both disks is answered here; every other df is the real one.
  writeFileSync(put(join(bin, "df")), `#!/bin/sh\n[ "$3" = "${base}" ] || exec /usr/bin/env PATH=/usr/bin:/bin df "$@"\necho head\necho "disk 100 $USED 0 $USED% /"\n`);
  spawnSync("chmod", ["+x", join(bin, "git"), join(bin, "df")]);
  const done = join(dir, "done");
  const tool = put(join(dir, "tool.mjs"), `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(done)}, "x");`);
  const beat = (used: number): { started: boolean; clock: boolean } => {
    rmSync(done, { force: true });
    spawnSync("bash", [join(REPO_ROOT, "scripts", "fleet-heartbeat.sh")], {
      encoding: "utf8", timeout: 60_000,
      env: { ...env, USED: String(used), PATH: `${bin}:${process.env["PATH"]}`, RMD_HEARTBEAT_CONTAINER: "none", RMD_HEARTBEAT_DATA_DISK: base, RMD_HEARTBEAT_RELIEF_TOOL: tool },
    });
    for (let i = 0; i < 80 && !existsSync(done); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    return { started: existsSync(done), clock: existsSync(join(root, "state", "disk-relief-short-since")) };
  };
  assert.deepEqual(beat(relief.SHORT_PCT - 1), { started: false, clock: false });
  assert.deepEqual(beat(relief.SHORT_PCT), { started: true, clock: false });
  assert.deepEqual(beat(80), { started: true, clock: true });
  assert.deepEqual(beat(79), { started: true, clock: false }, "a disk back under 80% stops the clock");
});

test("W1-T17939: the heartbeat starts the cleanup beside itself on a short disk and for an unfinished one", { skip: process.platform !== "linux" }, (t) => {
  const { dir, root, base, env } = bed(t);
  const bin = join(dir, "bin");
  // The beat's own pushes fail at once: this checks that the cleanup starts first and doesn't hold the beat's lock.
  writeFileSync(put(join(bin, "git")), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  spawnSync("chmod", ["+x", join(bin, "git")]);
  const done = join(dir, "done");
  const tool = put(join(dir, "tool.mjs"), `import fs from "node:fs"; import { execFileSync } from "node:child_process";
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(${JSON.stringify(join(dir, "go"))})) Atomics.wait(wait, 0, 0, 20);
    fs.writeFileSync(${JSON.stringify(`${done}.part`)}, JSON.stringify({ root: process.env.RMD_ROOT, base: process.env.RMD_DISK_RELIEF_BASE, nice: execFileSync("ps", ["-o", "ni=", "-p", String(process.pid)], { encoding: "utf8" }).trim() }));
    fs.renameSync(${JSON.stringify(`${done}.part`)}, ${JSON.stringify(done)});`);
  const beat = (pct: string) =>
    spawnSync("bash", [join(REPO_ROOT, "scripts", "fleet-heartbeat.sh")], {
      encoding: "utf8", timeout: 60_000,
      env: { ...env, PATH: `${bin}:${process.env["PATH"]}`, RMD_HEARTBEAT_CONTAINER: "none", RMD_HEARTBEAT_DATA_DISK: base, RMD_HEARTBEAT_RELIEF_TOOL: tool, RMD_HEARTBEAT_RELIEF_PCT: pct },
    });
  const wait = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  beat("101");
  assert.equal(existsSync(join(root, "state", "disk-relief.log")), false, "a disk with room starts nothing");
  beat("0");
  const lock = spawnSync("flock", ["-n", join(root, "state", "heartbeat.lock"), "true"]);
  assert.equal(existsSync(done), false, "the cleanup is still running");
  assert.equal(lock.status, 0, "the next beat can take its lock while the cleanup runs");
  put(join(dir, "go"));
  for (let i = 0; i < 400 && !existsSync(done); i++) wait(25);
  assert.deepEqual(JSON.parse(readFileSync(done, "utf8")), { root, base, nice: "19" });

  // W1-T18131: below the start mark, only what the last pass left unfinished starts it.
  const last = join(root, "state", "disk-relief-last.json");
  const startsAfter = (record: string): boolean => {
    rmSync(done);
    writeFileSync(last, record);
    beat("101");
    for (let i = 0; i < 80 && !existsSync(done); i++) wait(25);
    const started = existsSync(done);
    if (!started) writeFileSync(done, "");
    return started;
  };
  assert.equal(startsAfter('{"at_ms":1,"unfinished":[]}'), false, "the last cleanup reached its goal");
  assert.equal(startsAfter('{"at_ms":1,"unfinished":["/mnt/rmd"]}'), true, "the last cleanup didn't");
});
