import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { DraftRefusedError, fileMeasuredShardVia } from "#src/lib/efficiency-gardener.js";
import type { Escalation } from "#src/lib/escalate.js";
import { machineSplitChildJudge } from "#src/lib/machine-filing-judge.js";
import { MEMORY_DECISIONS, type MemoryDecision } from "#src/lib/memory-decisions.js";
import { gitMemoryHistory, MEMORY_WASTE_OFF, memoryShard, runMemoryWaste, type MemoryFinding, type MemoryHistory, type MemoryWastePorts, type OpenTaskText } from "#src/lib/memory-waste.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const DAY = 86_400_000;
const MIB = 1024 * 1024;
const FIRST = Date.UTC(2026, 11, 1);
/** One day of the fleet, in MiB of one process. */
interface Day { closed?: number; other?: number; unnamed?: number; waitHeap?: number; waitAdded?: number; builds?: number; sha?: string; engine?: string; free?: number; buffers?: number; thread?: number }

function fleet(t: TestContext, decisions: MemoryDecision[] = []) {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-memory-waste-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const rows: Row[] = [];
  const events: Array<{ step: string; fields: Row }> = [];
  const filed: MemoryFinding[] = [];
  const raised: Escalation[] = [];
  const tasks = new Map<string, { id: string; state: "open" | "closed" | "withdrawn" }>();
  let days = 0;
  let unread = false;
  const history: MemoryHistory = { changed: async () => false, cut: async () => undefined, task: async () => undefined };
  const ports: MemoryWastePorts = {
    stateDir, history, decisions, filesTasks: true, log: (step, fields) => void events.push({ step, fields }), tasks: async () => tasks,
    file: async (finding) => {
      filed.push(finding);
      tasks.set(finding.origin, { id: `W1-T${filed.length}`, state: "open" });
      return `https://github.com/o/r/pull/${filed.length}`;
    },
    escalate: (e) => { raised.push(e); return "https://github.com/o/r/issues/1"; },
    clock: { now: () => FIRST + days * DAY + 3_600_000 },
    rows: async function* (_dir, since, onUnread) {
      if (unread) onUnread("ledger.1.ndjson.gz");
      yield* rows.filter((row) => String(row.ts) >= since);
    },
  };
  const addDay = (day: Day = {}): void => {
    const start = FIRST + days * DAY;
    const row = (minute: number, step: string, fields: Row): void => void rows.push({ ts: new Date(start + minute * 60_000).toISOString(), step, ...fields });
    const { closed = 20, other = 10, unnamed = 30, waitHeap = 5, waitAdded = 1, builds = 24, sha = `sha${days}`, engine = sha, free = 7000, buffers, thread = 1 } = day;
    for (let i = 0; i < 24; i++) {
      const uptime = i % 4 === 0 ? 300 : 7200; // One reading in four comes from a young daemon, which holds little.
      const holders = [{ name: "board-snapshot.closed", bytes: closed * MIB }, { name: "plan-copies", bytes: other * MIB }];
      const live = (closed + other + unnamed) * MIB;
      row(i * 60, "daemon.memory", { boot_head_sha: sha, uptime_s: uptime, live_after_gc_bytes: uptime < 1800 ? MIB : live, unattributed_live_bytes: unnamed * MIB,
        ...(buffers === undefined ? {} : { array_buffers_bytes: buffers * MIB, external_bytes: (buffers + 5) * MIB }), holders: uptime < 1800 ? [] : holders });
      for (const minute of [1, 2]) row(i * 60 + minute, "daemon.alive", { worker_heaps: { threads: [{ role: "board-reader", state: "fresh", used_heap_bytes: 4 * MIB }, { role: "board-reader", state: "stale", used_heap_bytes: 3 * MIB },
        { role: "unmapped", site: "x:y", state: "fresh", used_heap_bytes: thread * MIB }, { role: "board-reader", state: "exited", used_heap_bytes: 90 * MIB }] } });
      row(i * 60 + 1, "host_memory.shared", { measured_mib: i === 5 ? free - 4000 : free });
    }
    row(1400, "daemon.heap_profile", { top: [{ frame: "parse file:///app/x.js:1:2", live_bytes: 90 * MIB, callers: ["readRows file:///app/y.js:3:4"] }] });
    for (let i = 0; i < builds; i++) {
      const at = Math.floor(i * 1320 / builds), task_id = `W1-T${days}${String(i).padStart(3, "0")}`;
      row(at - 5, "run_child.spawned", { task_id, engine_sha: engine });
      row(at, "run.agent_wait_heap", { task_id, lane: "run-task", waiting_on: "implementing", heap_used_after_bytes: waitHeap * MIB });
      row(at + 10, "run.agent_wait_memory", { task_id, heap_used_bytes: (waitHeap + waitAdded) * MIB, heap_total_bytes: (waitHeap + waitAdded) * MIB, malloc_bytes: 2 * MIB, other_private_bytes: (waitHeap + waitAdded + 1) * MIB });
      row(at + 110, "run_child.settled", { task_id });
    }
    rows.sort((a, b) => String(a.ts) < String(b.ts) ? -1 : 1);
    days += 1;
  };
  /** The rows a web server writes on the coming day: `starts` processes of two hours, one row every three minutes. */
  const addServe = (row: (age: number, start: number) => Row, starts = 3): void => {
    for (let start = 0; start < starts; start++) for (let age = 3; age <= 120; age += 3) {
      rows.push({ ts: new Date(FIRST + days * DAY + (start * 180 + age) * 60_000).toISOString(), step: "serve.memory", uptime_s: age * 60, boot_head_sha: `web${days}`, ...row(age, start) });
    }
  };
  const next = async (day?: Day): Promise<void> => { addDay(day); await runMemoryWaste(ports); };
  const steps = (step: string): Row[] => events.filter((e) => e.step === step).map((e) => e.fields);
  return { stateDir, ports, rows, addDay, addServe, next, steps, filed, raised, tasks, decisions, events, history, setUnread: (value: boolean) => { unread = value; } };
}
const finding = (over: Partial<MemoryFinding> = {}): MemoryFinding => ({ reason: "steady", kind: "daemon", part: "unnamed", origin: "memory:daemon:unnamed", bytes: 1400 * MIB,
  level: 0, hostBytes: 1400 * MIB, alive: 1, day: "2026-12-24", frames: ["90 MiB parse file:///app/x.js:1:2 < readRows file:///app/y.js:3:4"], ...over });

test("W1-T18929: each ended day is measured once, from settled daemons and waiting children, with the low points of free memory", async (t) => {
  const f = fleet(t);
  await f.next({ closed: 21, unnamed: 31 });
  await runMemoryWaste(f.ports);
  const [day, ...more] = f.steps("memory_waste.day");
  assert.equal(more.length, 0);
  assert.deepEqual([day!.day, day!.free_min_mib, day!.free_p5_mib, day!.load], ["2026-12-01", 3000, 7000, 24]);
  const kinds = day!.kinds as Record<string, { alive: number; readings: number; parts: Record<string, number>; shas: string[] }>;
  assert.deepEqual(kinds.daemon, { readings: 18, alive: 1, parts: { total: 62 * MIB, unnamed: 31 * MIB, "board-snapshot.closed": 21 * MIB, "plan-copies": 10 * MIB, "thread: board-reader": 7 * MIB, "thread: x:y": MIB }, shas: ["sha0"] });
  // 24 builds of 110 minutes: nearly two alive at any time.
  assert.equal(kinds.build!.alive, 1.8);
  assert.deepEqual(kinds.build!.parts, { total: 9 * MIB, "heap at the agent's start": 5 * MIB, "C allocator": 2 * MIB, "heap added while the agent works": MIB, unnamed: MIB });
  assert.deepEqual(kinds.build!.shas, ["sha0"]);
  assert.deepEqual(f.filed, []);
});

test("W1-T18929: a part that stays above its past for two days is filed once, with the commits between", async (t) => {
  const f = fleet(t);
  for (const closed of [20, 22, 21, 20, 22, 21]) await f.next({ closed });
  await f.next({ closed: 120 });
  assert.deepEqual(f.filed, [], "one day is not a growth");
  await f.next({ closed: 122 });
  assert.equal(f.filed.length, 1);
  const { reason, kind, part, origin, commits } = f.filed[0]!;
  assert.deepEqual([reason, kind, part, origin, commits], ["growth", "daemon", "board-snapshot.closed", "memory:daemon:board-snapshot-closed", "sha5..sha7"]);
  await f.next({ closed: 125 });
  assert.equal(f.filed.length, 1, "its task is open");

  // Main moved while the daemon waited for its restart: a child's growth is between the engines the children ran.
  const g = fleet(t);
  for (let day = 0; day < 6; day++) await g.next({ waitHeap: 5, builds: 48, sha: "daemon", engine: `engine${day}` });
  for (let day = 6; day < 8; day++) await g.next({ waitHeap: 105, builds: 48, sha: "daemon", engine: `engine${day}` });
  assert.deepEqual(g.filed.map((x) => [x.kind, x.part, x.commits]), [["build", "heap at the agent's start", "engine5..engine7"]]);
});

test("W1-T18929: a slow rise that lifts the recent days with it is still seen against the best week", async (t) => {
  const f = fleet(t, [{ task: "W1-T1", kind: "daemon", part: "board-snapshot.closed", outcome: "accepted", bytes: 200 * MIB, reason: "needed" }]);
  for (let day = 0; day < 25; day++) await f.next({ closed: 200 + day * 4 });
  assert.equal(f.filed.length, 1);
  assert.deepEqual([f.filed[0]!.reason, f.filed[0]!.part], ["growth", "board-snapshot.closed"]);
  assert.ok(f.filed[0]!.level < 220 * MIB, "measured against the best week or the accepted size, not the days that rose with it");
});

test("W1-T18929: days in their own spread, few days, few readings and a small rise file nothing", async (t) => {
  const f = fleet(t);
  for (const closed of [20, 40, 25, 45]) await f.next({ closed });
  for (const closed of [44, 45, 47, 48]) await f.next({ closed, builds: 3 });
  assert.deepEqual(f.filed, []);
  assert.equal((f.steps("memory_waste.day").at(-1)!.kinds as Row).build, undefined);
});

test("W1-T18929: the part that costs the host most is filed though it never grew, one at a time", async (t) => {
  // What the fleet's own days held: the closed pull requests in the daemon, and the worker-state rows in each waiting build.
  const f = fleet(t);
  await f.next({ closed: 226, waitAdded: 95, builds: 48 });
  assert.equal(f.filed.length, 0, "one day may be a burst");
  await f.next({ closed: 226, waitAdded: 95, builds: 48 });
  assert.equal(f.filed.length, 1);
  assert.deepEqual([f.filed[0]!.reason, f.filed[0]!.kind, f.filed[0]!.part], ["steady", "build", "heap added while the agent works"]);
  assert.deepEqual(f.steps("memory_waste.filed")[0]!.next, ["daemon: board-snapshot.closed, 226 MiB"]);
  await f.next({ closed: 226, waitAdded: 95, builds: 48 });
  assert.equal(f.filed.length, 1, "none while one is open");
  f.tasks.set(f.filed[0]!.origin, { id: "W1-T1", state: "closed" });
  await f.next({ closed: 226, waitAdded: 95, builds: 48, sha: "old" });
  assert.equal(f.steps("memory_waste.checked").length, 0, "the day it closed says nothing");
  await f.next({ closed: 226, waitAdded: 2, builds: 48, sha: "old" });
  assert.equal(f.steps("memory_waste.checked").length, 0, "nor a day that still ran the old code");
  await f.next({ closed: 226, waitAdded: 2, builds: 20 });
  assert.equal(f.steps("memory_waste.checked").length, 0, "nor a day with a load no earlier day had");
  await f.next({ closed: 226, waitAdded: 2, builds: 48 });
  assert.deepEqual(f.steps("memory_waste.checked").map((e) => [e.verdict, e.after_bytes]), [["saved", 2 * MIB]]);
  assert.deepEqual([f.filed.length, f.filed[1]!.part], [2, "board-snapshot.closed"]);

  // A child's saving is judged on the children's new code: a daemon that restarted is not it, and one that did not is no reason to wait.
  const g = fleet(t);
  const day = { builds: 48, sha: "daemon", engine: "engine1" };
  for (let i = 0; i < 2; i++) await g.next({ ...day, waitAdded: 95 });
  g.tasks.set(g.filed[0]!.origin, { id: "W1-T1", state: "closed" });
  await g.next({ ...day, waitAdded: 95 });
  await g.next({ ...day, waitAdded: 95, sha: "daemon2" });
  assert.equal(g.steps("memory_waste.checked").length, 0, "the children still ran the old engine");
  await g.next({ ...day, waitAdded: 2, engine: "engine2" });
  assert.deepEqual(g.steps("memory_waste.checked").map((e) => [e.verdict, e.after_bytes]), [["saved", 2 * MIB]]);
});

test("W1-T18929: memory V8 counts outside the heap is a part too, and its task says where to look", async (t) => {
  const f = fleet(t);
  await f.next({ buffers: 94 });
  await f.next({ buffers: 94 });
  assert.equal((f.steps("memory_waste.day")[0]!.kinds as Record<string, { parts: Row }>).daemon!.parts["other memory outside the heap"], 5 * MIB);
  assert.deepEqual([f.filed[0]!.part, f.filed[0]!.bytes], ["buffers outside the heap", 94 * MIB]);
  assert.match(String(memoryShard(f.filed[0]!, REPO_ROOT).record("W1-T1", "2026-12-25").design), /heap census and the heap profile do not show it/);
});

test("W1-T18929: a part with a share nothing names counts as a holder, and an accepted part does not", async (t) => {
  const accepted: MemoryDecision = { task: "W1-T1", kind: "daemon", part: "unnamed", outcome: "accepted", bytes: 900 * MIB, reason: "needed" };
  const f = fleet(t);
  await f.next({ unnamed: 900 });
  await f.next({ unnamed: 900 });
  assert.deepEqual([f.filed[0]!.part, f.filed[0]!.frames], ["unnamed", ["90 MiB parse file:///app/x.js:1:2 < readRows file:///app/y.js:3:4"]]);
  f.decisions.push(accepted);
  f.tasks.set(f.filed[0]!.origin, { id: "W1-T1", state: "closed" });
  await f.next({ unnamed: 900 });
  assert.equal(f.steps("memory_waste.checked")[0]!.verdict, "accepted");
  await f.next({ unnamed: 910 });
  assert.equal(f.filed.length, 1);
});

test("W1-T18929: no saving files one more task that names the first, and then goes to the operator", async (t) => {
  const f = fleet(t);
  const day = { closed: 226 };
  await f.next(day);
  await f.next(day);
  for (const n of [1, 2]) {
    f.tasks.set(f.filed[n - 1]!.origin, { id: `W1-T${n}`, state: "closed" });
    await f.next(day);
    await f.next(day);
    assert.equal(f.steps("memory_waste.checked").at(-1)!.verdict, "no-saving");
  }
  assert.deepEqual(f.filed.map((x) => [x.origin, x.previous]), [["memory:daemon:board-snapshot-closed", undefined], ["memory:daemon:board-snapshot-closed:2", "https://github.com/o/r/pull/1"]]);
  assert.equal(f.raised.length, 1);
  assert.match(f.raised[0]!.detail, /226 MiB.*pull\/1 and https:\/\/github\.com\/o\/r\/pull\/2/);
  for (let i = 0; i < 3; i++) await f.next(day);
  assert.equal(f.filed.length, 2, "never a third");
});

test("W1-T18929: a withdrawn task is a ruling, a filing that never landed is dropped, and a day never comparable is unmeasured", async (t) => {
  const f = fleet(t);
  await f.next({ closed: 226 });
  await f.next({ closed: 226 });
  f.tasks.set(f.filed[0]!.origin, { id: "W1-T1", state: "withdrawn" });
  await f.next({ closed: 226 });
  await f.next({ closed: 226 });
  assert.deepEqual([f.steps("memory_waste.checked").map((e) => e.verdict), f.filed.length], [["withdrawn"], 1]);

  const g = fleet(t);
  await g.next({ closed: 226 });
  await g.next({ closed: 226 });
  g.tasks.clear();
  for (let i = 0; i < 6; i++) await g.next({ closed: 226 });
  assert.equal(g.filed.length, 1);
  await g.next({ closed: 226 });
  assert.deepEqual([g.steps("memory_waste.checked").map((e) => e.verdict), g.filed.length, g.filed[1]!.previous], [["not-landed"], 2, undefined]);

  const h = fleet(t);
  await h.next({ closed: 226 });
  await h.next({ closed: 226 });
  h.tasks.set(h.filed[0]!.origin, { id: "W1-T1", state: "closed" });
  for (let i = 0; i < 8; i++) await h.next({ closed: 226, builds: 40 });
  assert.deepEqual(h.steps("memory_waste.checked").map((e) => e.verdict), ["unmeasured"]);
  assert.deepEqual([h.filed.length, h.raised.length], [1, 0], "nothing was measured, so there is no second task and nobody is asked");
  await h.next({ closed: 226, unnamed: 400, builds: 40 });
  await h.next({ closed: 226, unnamed: 400, builds: 40 });
  assert.deepEqual([h.filed.length, h.filed[1]!.part], [2, "unnamed"], "another part no longer waits for it");
  await h.next({ closed: 226, unnamed: 400 });
  assert.deepEqual(h.steps("memory_waste.checked").map((e) => [e.verdict, e.part]), [["unmeasured", "board-snapshot.closed"], ["no-saving", "board-snapshot.closed"]], "a comparable day still settles it");
});

test("W1-T18929: while the loop only records, it names what it would file and files nothing", async (t) => {
  const f = fleet(t);
  f.ports.filesTasks = false;
  for (let i = 0; i < 3; i++) await f.next({ closed: 226 });
  const found = f.steps("memory_waste.found");
  assert.equal(found.length, 3);
  assert.match(String((found.at(-1)!.would_file as string[])[0]), /^\S+ daemon: /);
  assert.ok((found.at(-1)!.steady as string[]).length > 0);
  assert.deepEqual([f.filed.length, f.steps("memory_waste.filed").length, f.steps("memory_waste.raised").length], [0, 0, 0]);
});

test("W1-T18929: an unread log, a failed filing, a busy lock and the off switch are named, and lose no day", async (t) => {
  const f = fleet(t);
  f.setUnread(true);
  await f.next({ closed: 226 });
  assert.deepEqual([f.steps("memory_waste.day").length, f.steps("memory_waste.declined")[0]!.reason], [0, "ledger read incomplete"]);
  f.setUnread(false);
  const file = f.ports.file;
  f.ports.file = async () => { throw new Error("the judge was not reached"); };
  await f.next({ closed: 226 });
  assert.deepEqual([f.steps("memory_waste.day").length, f.steps("memory_waste.declined")[1]!.reason], [2, "Error: the judge was not reached"]);
  f.ports.file = file;
  f.ports.tasks = async () => { throw new Error("no ops catalog"); };
  await f.next({ closed: 226 });
  assert.equal(f.steps("memory_waste.declined").at(-1)!.reason, "Error: no ops catalog");
  f.ports.tasks = async () => f.tasks;
  await f.next({ closed: 226 });
  assert.equal(f.filed.length, 1);
  writeFileSync(join(f.stateDir, MEMORY_WASTE_OFF), "");
  const before = f.events.length;
  await f.next({ closed: 226 });
  assert.equal(f.events.length, before);
});

test("W1-T18929: the default reader takes the days from the ledger's own files", async (t) => {
  const f = fleet(t);
  const at = (hour: number): string => new Date(FIRST + hour * 3_600_000).toISOString();
  writeFileSync(join(f.stateDir, "ledger.ndjson"), Array.from({ length: 20 }, (_, i) => JSON.stringify({ ts: at(i), step: "host_memory.shared", measured_mib: 5000 + i }) + "\n").join(""));
  await runMemoryWaste({ ...f.ports, rows: undefined, clock: { now: () => FIRST + DAY + 1 } });
  assert.deepEqual(f.steps("memory_waste.day").map((d) => [d.day, d.free_min_mib, d.free_p5_mib]), [["2026-12-01", 5000, 5001]]);
});

test("W1-T18929: a finding becomes a task the fleet can build, judged before it lands", async (t) => {
  const findings = [finding(), finding({ part: "board-snapshot.closed" }), finding({ part: "incremental-union:sweep.repair-history" }), finding({ kind: "review", part: "total" }), finding({ part: "thread: board-reader" }),
    finding({ kind: "build", part: "heap added while the agent works", reason: "growth", level: 40 * MIB, commits: "aaa..bbb", previous: "https://github.com/o/r/pull/1", frames: [] })];
  const root = mkdtempSync(join(tmpdir(), "rmd-memory-shard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const each of findings) {
    const shard = memoryShard(each, REPO_ROOT);
    const files = shard.record("W1-T900001", "x").files as string[];
    assert.ok(files.length >= 3 && files.every((file) => existsSync(join(REPO_ROOT, file))), files.join());
    for (const path of files) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "");
    }
  }
  let shard = "";
  const gate = machineSplitChildJudge({ clock: systemClock, log: () => {}, riskJudge: async () => ({ verdict: "low", confidence: 1, reasons: ["It changes what is kept in memory"] }) });
  const file = fileMeasuredShardVia(() => ({ root, branch: "memory-fixture", dispose: () => {}, land: ({ paths, body }) => {
    shard = readFileSync(join(root, paths[0]!), "utf8");
    assert.match(body, /proof: grep: memory:/);
    return "https://github.com/o/r/pull/9";
  } }), () => "W1-T900001", gate, () => {}, root, "memory");
  for (const each of findings) {
    assert.equal(await file(() => memoryShard(each, REPO_ROOT)), "https://github.com/o/r/pull/9");
    const task = loadPlanFromYaml(shard, "shard.yaml").tasks[0]!;
    assert.deepEqual([task.verify, task.origin, task.risk_ruling?.action], ["auto", each.origin, "proceed"]);
  }
  assert.match(shard, /grew from 40 MiB to 1,400 MiB/);
  assert.match(shard, /aaa\.\.\.?bbb/);
  assert.match(shard, /no measured saving: https:\/\/github\.com\/o\/r\/pull\/1/);
});

/** A repository whose origin/main moves with each commit. */
function mainline(kind: string) {
  const { dir: root, git } = gitRepo({ kind });
  const commit = (path: string, message: string): string => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), message);
    git("add", ".");
    git("commit", "-qm", message);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    return git("rev-parse", "HEAD").trim();
  };
  return { root, commit };
}

/** Two sha names as days: whether the measuring code changed between them. */
const recountAt = (first: number) => async (from: string, to: string): Promise<boolean> =>
  [from, to].map((sha) => Number(sha.replace(/\D/g, "")) >= first).filter(Boolean).length === 1;

test("W1-T18963: a new way to count a part is no growth, and the days before it no longer compare", async (t) => {
  // The plan copies of 2026-12-25: 146 MiB, then 348 when each plan counted whole. The memory itself did not grow.
  const f = fleet(t);
  f.history.changed = recountAt(7);
  for (let day = 0; day < 7; day++) await f.next({ other: 146, closed: 5, unnamed: 5 });
  const before = f.filed.length;
  for (let day = 7; day < 9; day++) await f.next({ other: 348, closed: 5, unnamed: 5 });
  assert.deepEqual(f.filed.slice(before).filter((x) => x.reason === "growth"), []);
  assert.deepEqual(f.steps("memory_waste.found")[7]!.recounted, ["build to 2026-12-07: total, heap at the agent's start, C allocator, heap added while the agent works, unnamed",
    "daemon to 2026-12-07: total, plan-copies, thread: board-reader, unnamed, board-snapshot.closed, thread: x:y"]);
  assert.deepEqual(f.steps("memory_waste.found")[8]!.recounted, [], "the days that remain were all counted one way");

  const g = fleet(t, [{ task: "W1-T1", kind: "daemon", part: "plan-copies", outcome: "accepted", bytes: 146 * MIB, reason: "needed" }]);
  for (let day = 0; day < 7; day++) await g.next({ other: 146, closed: 5, unnamed: 5 });
  for (let day = 7; day < 9; day++) await g.next({ other: 348, closed: 5, unnamed: 5 });
  assert.deepEqual(g.filed.map((x) => [x.reason, x.part]), [["growth", "plan-copies"]], "without the change of the count it is one");

  // Each part has its own counting code, so a change of one count leaves the other parts' days alone.
  const h = fleet(t);
  const threads = recountAt(7);
  h.history.changed = async (from, to, by) => by.files.includes("src/lib/daemon-memory-telemetry.ts") && await threads(from, to);
  for (let day = 0; day < 7; day++) await h.next({ closed: 20, unnamed: 5 });
  for (let day = 7; day < 9; day++) await h.next({ closed: 300, unnamed: 5 });
  assert.deepEqual(h.steps("memory_waste.found")[7]!.recounted, ["daemon to 2026-12-07: thread: board-reader, thread: x:y"]);
  assert.deepEqual(h.filed.map((x) => [x.reason, x.part]), [["growth", "board-snapshot.closed"]]);

  // Against real commits: the daemon's threads are counted in worker-heaps.ts, not in the census.
  const { root, commit } = mainline("memory-thread-count");
  const old = commit("src/lib/worker-heaps.ts", "feat: the first count"), recount = commit("src/lib/worker-heaps.ts", "feat: each thread counts whole");
  for (const [sha, growth] of [[recount, []], [old, ["thread: x:y"]]] as const) {
    const k = fleet(t);
    k.ports.history = { ...k.history, changed: gitMemoryHistory(root, async () => []).changed };
    for (let day = 0; day < 7; day++) await k.next({ closed: 5, unnamed: 5, sha: old });
    for (let day = 7; day < 9; day++) await k.next({ closed: 5, unnamed: 5, thread: 300, sha });
    assert.deepEqual(k.filed.filter((x) => x.reason === "growth").map((x) => x.part), growth);
  }
});

test("W1-T18963: a task whose part is counted anew is neither a saving nor a failure", async (t) => {
  const f = fleet(t);
  f.history.changed = recountAt(3);
  await f.next({ closed: 226 });
  await f.next({ closed: 226 });
  f.tasks.set(f.filed[0]!.origin, { id: "W1-T1", state: "closed" });
  await f.next({ closed: 226 });
  await f.next({ closed: 400 });
  assert.deepEqual(f.steps("memory_waste.checked").map((e) => e.verdict), ["recounted"]);
  assert.deepEqual([f.filed.length, f.raised.length], [1, 0]);

  const { root, commit } = mainline("memory-thread-recount");
  const old = commit("src/lib/daemon-memory-telemetry.ts", "feat: the first count"), recount = commit("src/lib/daemon-memory-telemetry.ts", "feat: each thread counts whole");
  const g = fleet(t);
  g.ports.history = { ...g.history, changed: gitMemoryHistory(root, async () => []).changed };
  for (let day = 0; day < 2; day++) await g.next({ thread: 300, sha: old });
  assert.deepEqual(g.filed.map((x) => x.part), ["thread: x:y"]);
  g.tasks.set(g.filed[0]!.origin, { id: "W1-T1", state: "closed" });
  await g.next({ thread: 300, sha: old });
  await g.next({ thread: 500, sha: recount });
  assert.deepEqual(g.steps("memory_waste.checked").map((e) => e.verdict), ["recounted"], "a thread's task too, against real commits");
});

test("W1-T18963: a part whose code was just cut, or that an open task names, is held and the next part is filed", async (t) => {
  const f = fleet(t);
  const asked: string[] = [];
  f.history.cut = async (since, files) => { asked.push(since); return files.includes("src/lib/board-snapshot-cache.ts") ? "perf(board): keep one copy (#1)" : undefined; };
  f.history.task = async (_kind, part) => part === "incremental-union:x" ? "W1-T9" : undefined;
  for (let day = 0; day < 2; day++) await f.next({ closed: 300, unnamed: 200 });
  assert.deepEqual(f.filed.map((x) => x.part), ["unnamed"]);
  assert.match(String((f.steps("memory_waste.found")[1]!.held as string[])[0]), /^steady daemon: board-snapshot\.closed, .*held by perf\(board\): keep one copy \(#1\)$/);
  assert.equal(asked[0], "sha1", "counted from the first code of the measured day");

  const g = fleet(t);
  g.history.task = async (_kind, part) => part === "board-snapshot.closed" ? "W1-T9" : undefined;
  for (let day = 0; day < 6; day++) await g.next({ closed: 20 });
  for (let day = 0; day < 2; day++) await g.next({ closed: 300 });
  assert.deepEqual(g.filed, []);
  assert.match(String(g.steps("memory_waste.found").at(-1)!.held), /^growth daemon: board-snapshot\.closed, .*held by W1-T9,steady .*held by W1-T9$/);

  const j = fleet(t);
  j.history.task = async (kind) => kind === "build" ? "W1-T9" : undefined;
  for (let day = 0; day < 2; day++) await j.next({ closed: 1, unnamed: 1, waitHeap: 900 });
  assert.ok(j.filed.every((x) => x.kind !== "build"), "a part of a run child is held as a daemon's is");
  assert.match(String(j.steps("memory_waste.found")[1]!.held), /steady build: heap at the agent's start, .*held by W1-T9/);

  const h = fleet(t);
  for (let day = 0; day < 2; day++) await h.next({ closed: 300, sha: "" });
  assert.match(String(h.steps("memory_waste.found")[1]!.held), /held by a day whose rows name no commit/);

  const i = fleet(t);
  i.history.cut = async () => { throw new Error("git did not answer"); };
  for (let day = 0; day < 2; day++) await i.next({ closed: 300 });
  assert.deepEqual([i.filed.length, i.steps("memory_waste.declined")[0]!.reason], [0, "Error: git did not answer"], "an unread history files nothing");
});

test("W1-T18963: main's history says what changed, what was cut and which task is still open", async () => {
  const { root, commit } = mainline("memory-history");
  const a = commit("a.ts", "feat: a (W1-T1)");
  const b = commit("b.ts", "fix(b): no performance change of b");
  const c = commit("b.ts", "perf(b): b holds less (#7)\n\nRemudero-Task: W1-T2");
  const open: OpenTaskText[] = [{ id: "W1-T1", title: "x", design: "cuts plan-copies" }, { id: "W1-T2", title: "plan-copies hold less" }, { id: "W1-T3", title: "x", origin: "memory:daemon:plan-copies", rationale: "plan-copies" }];
  const history = gitMemoryHistory(root, async () => open);
  const changed = (from: string, to: string, file: string): Promise<boolean> => history.changed(from, to, { files: [file] });
  assert.deepEqual([await changed(a, b, "b.ts"), await changed(c, a, "b.ts"), await changed(a, c, "a.ts")], [true, true, false]);
  assert.deepEqual([await history.cut(a, ["b.ts"]), await history.cut(a, ["a.ts"]), await history.cut(c, ["b.ts"])], ["perf(b): b holds less (#7)", undefined, undefined]);
  assert.equal(await history.task("daemon", "plan-copies"), undefined, "both landed, and the loop's own task is no other work");
  open.push({ id: "W1-T4", title: "x", rationale: "plan-copies counts twice" });
  assert.equal(await history.task("daemon", "plan-copies"), "W1-T4");
  await assert.rejects(() => changed("0".repeat(40), c, "b.ts"));

  // A cut can land as a fix: its message then says how much memory. A fix without a size is none.
  const d = commit("b.ts", "fix(b): forget the rows behind the bound (#8)\n\nA build held them until it ended: over 90 MB after a full collection.");
  assert.equal(await history.cut(c, ["b.ts"]), "fix(b): forget the rows behind the bound (#8)");
  assert.equal(await history.cut(d, ["b.ts"]), undefined);
  commit("b.ts", "feat(b): keep 90 MB of rows");
  assert.equal(await history.cut(d, ["b.ts"]), undefined, "a feature that gives a size may add memory");

  // A size kept beside the rows it counts: only a commit on such a line changes the count.
  const e = commit("src/memo.ts", "const approx_bytes = 1;"), other = commit("src/other.ts", "export {};");
  const memo = { files: ["src/census.ts"], word: "approx_bytes|enterKeptRead" };
  assert.deepEqual([await history.changed(d, e, memo), await history.changed(e, other, memo)], [true, false]);

  // The parts every process has: the task must name the kind too, and the whole is no part.
  open.push({ id: "W1-T5", title: "a waiting build", rationale: "the C allocator keeps freed memory" }, { id: "W1-T6", title: "less unnamed heap in the daemon" },
    { id: "W1-T7", title: "the read-plane thread holds less" }, { id: "W1-T8", title: "a daemon profile: 33% was unnamed, the total was not" });
  assert.deepEqual(await Promise.all(([["build", "C allocator"], ["fix-dispatch", "C allocator"], ["daemon", "unnamed"], ["review", "unnamed"], ["daemon", "thread: read-plane"], ["daemon", "total"]] as const)
    .map(([kind, part]) => history.task(kind, part))), ["W1-T5", undefined, "W1-T6", undefined, "W1-T7", undefined]);
});

test("W1-T19699: what core's loaded plans hold is one task for the loop, and their own spread is no second one", async (t) => {
  // Medians of whole days on core, 2026-12-26 to 28: an old allowance of 350 MiB, from a wrong count, hid them.
  const f = fleet(t, [...MEMORY_DECISIONS]);
  for (const other of [189, 140, 196]) await f.next({ other });
  assert.deepEqual(f.filed.map((x) => [x.reason, x.kind, x.part, x.level]), [["steady", "daemon", "plan-copies", 0]]);

  // Once a task settled the size, the usual days file nothing and a real rise does.
  const g = fleet(t, [...MEMORY_DECISIONS, { task: "W1-T1", kind: "daemon", part: "plan-copies", outcome: "accepted", bytes: 200 * MIB, reason: "needed" }]);
  for (const other of [189, 140, 196, 145, 193, 150, 196, 189]) await g.next({ other });
  assert.equal(g.filed.length, 0);
  for (const other of [360, 370]) await g.next({ other });
  assert.deepEqual(g.filed.map((x) => [x.reason, x.part]), [["growth", "plan-copies"]]);
});

/** One `serve.memory` row, in MiB: a holder, a thread, and what serve's main heap and its child process hold. */
const web = ({ heap = 100, board = 10, thread = 40, child = 60, childThread = 30 }: { heap?: number; board?: number; thread?: number; child?: number; childThread?: number } = {}): Row => ({
  rss_bytes: 300 * MIB, swap_bytes: 20 * MIB, heap_used_bytes: heap * MIB, external_bytes: 12 * MIB, array_buffers_bytes: 8 * MIB,
  holders: [{ name: "board-snapshot", kind: "measured", bytes: board * MIB }, { name: "worker-heap:board-worker:Object.start", kind: "worker-heap", bytes: 2 * thread * MIB, used_bytes: thread * MIB }],
  child_processes: [{ name: "read-model", pid: 7, rss_bytes: 200 * MIB, swap_bytes: 5 * MIB,
    heaps: [{ name: "worker-heap:main", bytes: 90 * MIB, used_bytes: child * MIB }, { name: "worker-heap:read-model-worker:spawnViews", bytes: 50 * MIB, used_bytes: childThread * MIB }] }],
});
const kindsOf = (day: Row): Record<string, { readings: number; alive: number; parts: Record<string, number>; shas: string[] }> => day.kinds as never;

test("W1-T19768: the web server and its child process are measured at one age, and a part that grew is filed", async (t) => {
  const f = fleet(t);
  // Young, then settled, then old: only the middle hour is measured, so more old readings make no growth.
  const byAge = (age: number): Row => web({ heap: age < 30 ? 900 : age > 90 ? 700 : 100 });
  f.addServe(byAge);
  f.rows.push({ ts: new Date(FIRST + 1).toISOString(), step: "serve.memory", ...web({ heap: 5000 }) });
  await f.next();
  const kinds = kindsOf(f.steps("memory_waste.day")[0]!);
  assert.deepEqual(kinds.serve, { readings: 63, alive: 1, shas: ["web0"], parts: { total: 320 * MIB, unnamed: 90 * MIB, "thread: board-worker:Object.start": 40 * MIB,
    "board-snapshot": 10 * MIB, "buffers outside the heap": 8 * MIB, "other memory outside the heap": 4 * MIB } });
  assert.deepEqual(kinds["read-model"], { readings: 63, alive: 1, shas: ["web0"], parts: { total: 205 * MIB, unnamed: 60 * MIB, "thread: read-model-worker:spawnViews": 30 * MIB } });

  const quiet = (kind: string, part: string): MemoryDecision => ({ task: "W1-T1", kind, part, outcome: "accepted", bytes: 95 * MIB, reason: "needed" });
  const g = fleet(t, [quiet("serve", "unnamed"), quiet("read-model", "unnamed")]);
  for (let day = 0; day < 6; day++) { g.addServe(byAge, day % 2 === 0 ? 7 : 2); await g.next(); }
  assert.equal(g.filed.length, 0, "the size at one age is the same whether a day had many starts or few");
  for (let day = 0; day < 2; day++) { g.addServe((age) => ({ ...byAge(age), ...(age >= 30 && age <= 90 ? web({ board: 160, heap: 250, childThread: 230 }) : {}) })); await g.next(); }
  assert.deepEqual(g.filed.map((x) => [x.reason, x.kind, x.part, x.commits]).sort(), [["growth", "read-model", "thread: read-model-worker:spawnViews", "web5..web7"], ["growth", "serve", "board-snapshot", "web5..web7"]]);
});

test("W1-T19768: a web server thread that could not be read is unknown, and one that is not running holds nothing", async (t) => {
  const f = fleet(t);
  const holders = (age: number, start: number): Row[] => [
    { name: "worker-heap:busy:start", kind: "worker-heap", bytes: 0, ...(age % 2 === 0 ? { error: "no answer within 1000ms" } : { used_bytes: 70 * MIB }) },
    ...(start === 0 ? [{ name: "worker-heap:short:start", kind: "worker-heap", bytes: 90 * MIB, used_bytes: 85 * MIB }] : []),
    { name: "analytics", kind: "refreshable", bytes: 0, ...(start === 0 ? { error: "gone" } : {}) },
  ];
  f.addServe((age, start) => ({ ...web(), holders: holders(age, start), child_processes: [{ name: "read-model", pid: 7, rss_bytes: 200 * MIB, error: "no thread heaps within 1000ms" }] }));
  await f.next();
  const kinds = kindsOf(f.steps("memory_waste.day")[0]!);
  assert.equal(kinds.serve!.parts["thread: busy:start"], 70 * MIB, "half its readings failed, and none of them reads as zero");
  assert.equal(kinds.serve!.parts["thread: short:start"], 0, "it ran in one process of three");
  assert.equal(kinds.serve!.parts.unnamed, 100 * MIB, "a row with an unsized holder does not call that holder unnamed");
  assert.equal(kinds["read-model"], undefined, "a child that names no heap is not measured");
});

test("W1-T19768: a task about the web server names its own code, files and heap profile", async (t) => {
  const f = fleet(t);
  const profile = { ts: "", step: "serve.heap_profile", top: [{ function: "parseRow", module: "src/lib/x.ts", url: "file:///app/dist/serve.js", live_bytes: 300 * MIB, callers: [{ function: "readAll", url: "file:///app/y.js" }] }] };
  for (let day = 0; day < 2; day++) {
    f.addServe(() => web({ heap: 1000 }));
    f.rows.push({ ...profile, ts: new Date(FIRST + day * DAY + 1000).toISOString() });
    await f.next();
  }
  assert.deepEqual(f.filed.map((x) => [x.kind, x.part, x.frames]), [["serve", "unnamed", ["300 MiB parseRow src/lib/x.ts < readAll file:///app/y.js"]]]);
  const task = (over: Partial<MemoryFinding>): Row => memoryShard(finding({ kind: "serve", frames: [], ...over }), REPO_ROOT).record("W1-T1", "x");
  assert.match(String(task({ frames: f.filed[0]!.frames }).rationale), /most of the serve process's live heap that day .*parseRow/);
  assert.match(String(task({}).design), /serve's own heap profile/);
  assert.match(String(task({ part: "buffers outside the heap" }).design), /what the web server keeps/);
  assert.match(String(task({ kind: "read-model" }).design), /main heap of the child process/);
  const rows = "test/serve-memory-names-where-rss-lives.test.ts", decisions = "src/lib/memory-decisions.ts";
  assert.deepEqual([task({}), task({ part: "board-snapshot" }), task({ part: "thread: analytics-route:spawn" }), task({ kind: "read-model" })].map((x) => x.files), [
    [decisions, "src/lib/serve.ts", "src/lib/serve-memory.ts", rows], [decisions, "src/lib/board-snapshot-cache.ts", "src/lib/serve.ts", rows],
    [decisions, "src/lib/analytics-route.ts", "src/lib/serve.ts", rows], [decisions, "src/lib/read-model-worker.ts", rows]]);

  // Main's history: serve's cuts and counts are its own, and a task holds a part only when it names this process too.
  const cuts: string[][] = [], counts: Array<{ files: readonly string[]; word?: string }> = [];
  const g = fleet(t);
  g.history.cut = async (_since, files) => { cuts.push([...files]); return "perf(serve): less (#1)"; };
  g.history.changed = async (_from, _to, by) => { counts.push(by); return false; };
  for (let day = 0; day < 2; day++) { g.addServe(() => web({ heap: 1000, board: 300, thread: 200, child: 100 })); await g.next({ closed: 1, unnamed: 1 }); }
  assert.deepEqual(cuts, [["src"], ["src/lib/board-snapshot-cache.ts", "src/lib/serve.ts"], ["src/lib/board-worker.ts", "src/lib/serve.ts"], ["src/lib/read-model-worker.ts"]]);
  assert.ok(["src/lib/serve-memory.ts", "src/lib/worker-heaps.ts"].every((file) => counts.some((by) => by.files.length === 1 && by.files[0] === file)));
  assert.ok(counts.some((by) => by.word !== undefined && new RegExp(by.word).test("  memory.add(snapshotHolder(")));
  const { root, commit } = mainline("memory-serve-task");
  commit("a.ts", "feat: a");
  const open: OpenTaskText[] = [{ id: "W1-T1", title: "less unnamed heap in the daemon" }, { id: "W1-T2", title: "less unnamed memory in the web server" }, { id: "W1-T3", title: "the read model's unnamed heap" }];
  const history = gitMemoryHistory(root, async () => open);
  assert.deepEqual([await history.task("serve", "unnamed"), await history.task("read-model", "unnamed")], ["W1-T2", "W1-T3"]);
});

test("W1-T20805: a refused draft lets the next part have its turn, and the refused part waits three days", async (t) => {
  const f = fleet(t);
  const file = f.ports.file, offered: string[] = [];
  const refusing = (parts: readonly string[], error: () => Error) => async (found: MemoryFinding): Promise<string | undefined> => {
    offered.push(found.part);
    if (parts.includes(found.part)) throw error();
    return await file(found);
  };
  const day = { closed: 226, waitAdded: 95, builds: 48 };
  const costliest = "heap added while the agent works";

  // A filing that nobody read says nothing about the draft: the same part comes again the next day, and no other instead of it.
  f.ports.file = refusing([costliest], () => new Error("the judge was not reached"));
  for (let i = 0; i < 3; i++) await f.next(day);
  assert.deepEqual(offered.splice(0), [costliest, costliest]);

  f.ports.file = refusing([costliest], () => new DraftRefusedError("the finding cannot be verified"));
  await f.next(day);
  assert.deepEqual(offered.splice(0), [costliest, "board-snapshot.closed"]);
  assert.deepEqual(f.filed.map((x) => x.part), ["board-snapshot.closed"]);
  f.tasks.set(f.filed[0]!.origin, { id: "W1-T1", state: "withdrawn" });
  f.ports.file = refusing([], () => new Error("unused"));
  for (let i = 0; i < 2; i++) await f.next(day);
  assert.deepEqual(offered.splice(0), [], "the refused part waits, and the other one was ruled on");
  assert.deepEqual(f.steps("memory_waste.found").at(-1)!.refused, [`build:${costliest} on 2026-12-04`]);
  await f.next(day);
  assert.deepEqual(offered, [costliest], "after three days it is offered again");
  assert.deepEqual(f.steps("memory_waste.found").at(-1)!.refused, []);
});

test("W1-T20823 criterion 1: a refusal is saved when the off switch interrupts the filing loop", async (t) => {
  const f = fleet(t);
  const off = join(f.stateDir, MEMORY_WASTE_OFF), offered: string[] = [];
  f.ports.file = async (found) => {
    offered.push(found.part);
    writeFileSync(off, "");
    throw new DraftRefusedError("the finding cannot be verified");
  };
  const day = { closed: 226, waitAdded: 95, builds: 48 };
  for (let i = 0; i < 2; i++) await f.next(day);
  const costliest = "heap added while the agent works";
  assert.deepEqual(offered, [costliest], "the switch stops the pass before the next part's turn");
  assert.equal(f.steps("memory_waste.declined").at(-1)!.reason, MEMORY_WASTE_OFF);
  const saved = JSON.parse(readFileSync(join(f.stateDir, "memory-waste-state.json"), "utf8")) as { refused?: Record<string, string> };
  assert.deepEqual(saved.refused, { [`build:${costliest}`]: "2026-12-02" });
});

test("W1-T20805: a growth whose draft was refused waits too, and a day offers at most three drafts", async (t) => {
  const f = fleet(t, [{ task: "W1-T1", kind: "daemon", part: "board-snapshot.closed", outcome: "accepted", bytes: 20 * MIB, reason: "needed" }]);
  const offered: string[] = [];
  f.ports.file = async (found) => { offered.push(`${found.reason} ${found.part}`); throw new DraftRefusedError("no"); };
  for (let i = 0; i < 6; i++) await f.next({ closed: 20 });
  for (let i = 0; i < 3; i++) await f.next({ closed: 120 });
  assert.deepEqual(offered.splice(0), ["growth board-snapshot.closed"]);

  const g = fleet(t);
  g.ports.file = f.ports.file;
  for (let i = 0; i < 2; i++) await g.next({ closed: 226, other: 200, unnamed: 300, waitAdded: 95, builds: 48 });
  assert.equal(offered.length, 3);
  assert.deepEqual([new Set(offered).size, g.filed.length], [3, 0]);
});

test("W1-T20805: a draft shows its own part's readings, and asks for a test beside the recorded decision", async (t) => {
  const f = fleet(t);
  for (let day = 0; day < 2; day++) await f.next({ closed: 1, other: 1, unnamed: 1, waitHeap: 1, thread: 300 });
  const found = f.filed[0]!;
  assert.deepEqual([found.part, found.frames], ["thread: x:y", []], "the heap profile of the main heap says nothing about a thread");
  assert.deepEqual(found.measured, ["2026-12-01", "2026-12-02"].map((day) => ({ day, bytes: 300 * MIB, readings: 18 })));
  const text = (over: Partial<MemoryFinding>): Row => memoryShard(finding({ measured: found.measured!, ...over }), REPO_ROOT).record("W1-T1", "x");
  assert.match(String(text(found).rationale), /"thread: x:y" alone, in one daemon process, day by day: 2026-12-01 300 MiB \(18 readings\), 2026-12-02 300 MiB .*daemon\.alive row .*this one thread/);
  assert.match(String(text({}).rationale), /from one daemon\.memory row of the ledger\./);
  assert.match(String(text({ kind: "serve" }).rationale), /from one serve\.memory row of the ledger\./);
  assert.match(String(text({ kind: "build" }).rationale), /from one run\.agent_wait_heap or run\.agent_wait_memory row of the ledger\./);
  assert.match(String(text({}).rationale), /compares a day of like load with 1,400 MiB/);
  assert.deepEqual((text({}).acceptance as Array<{ proof: string }>).map((c) => c.proof), [
    'grep: task: "W1-T1" in src/lib/memory-decisions.ts', "unit test: W1-T1: the memory decision rests on a measured size"]);
});

test("W1-T20805: a judge's no and a draft the plan check refuses are told from a judge that gave no answer", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-memory-refused-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fileWith = (verdict: "low" | "high", availability?: "unavailable") => fileMeasuredShardVia(() => ({ root, branch: "memory-fixture", dispose: () => {}, land: () => "https://github.com/o/r/pull/9" }),
    () => "W1-T900001", machineSplitChildJudge({ clock: systemClock, log: () => {}, riskJudge: async () => ({ verdict, confidence: 1, reasons: ["it cannot be verified"], ...(availability ? { availability } : {}) }) }), () => {}, root, "memory");
  const draft = (over: Row = {}) => () => { const shard = memoryShard(finding(), REPO_ROOT); return { ...shard, record: (id: string) => ({ ...shard.record(id, "x"), ...over }) }; };
  await assert.rejects(fileWith("high")(draft()), (error) => error instanceof DraftRefusedError && /cannot be verified/.test(error.message));
  await assert.rejects(fileWith("low")(draft({ acceptance: [] })), (error) => error instanceof DraftRefusedError);
  await assert.rejects(fileWith("low")(draft()), (error) => error instanceof DraftRefusedError, "its files are not in this checkout");
  await assert.rejects(fileWith("high", "unavailable")(draft()), (error) => error instanceof Error && !(error instanceof DraftRefusedError));
});
