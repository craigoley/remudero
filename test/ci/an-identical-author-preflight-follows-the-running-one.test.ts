// W1-T11850: two sessions that preflight one commit at the same time ran the same census twice. Each case below starts REAL
// author runs in their own processes; the census is a stub that counts its starts and waits until the test releases it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-ignore the executable .mjs module has no declaration file.
import * as flightModule from "#scripts/lib/author-single-flight.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { CENSUS_TIME_BOUND_LINE, reusableAuthorStages } from "#scripts/preflight-author.mjs";

type Leader = { pid: number; host: string; startedAt: string; key: unknown; diagnosticsDir: string; pidNamespace: string | null };
type Flight = { role: string; keyDigest: string; leader: Leader | null; reason?: string; takenOverFrom?: Partial<Leader>; terminal?: { verdict: string } };
type Finish = { written: boolean; reason?: string };
type KeyInput = { root: string; headSha: string; baseSha: string; headRef?: string; runtimeProfile?: string; authorProfile?: string;
  run: (file: string, args: string[]) => unknown };
const flight = flightModule as unknown as {
  joinAuthorFlight: (opts: Record<string, unknown>) => Flight;
  finishAuthorFlight: (flight: Flight, outcome: Record<string, unknown>) => Finish;
  authorFlightKey: (input: KeyInput) => { key?: Record<string, unknown>; unknown?: string };
  normalizedRepository: (url: string, root: string) => string;
  defaultAuthorFlightRoot: (home?: string) => string;
};
type Step = { name: string; ok: boolean; notMeasured?: string };
type Receipt = { verdict: string; error?: string; steps: Step[]; diagnosticsDir: string; pushEligible: boolean; pushEligibleReason: string;
  censusNotMeasured?: { reason: string; checkedBy: string };
  singleFlight: { role: string; reason?: string; keyDigest?: string; leader?: Partial<Leader>; consumedReceipt?: string; waitedMs?: number; takenOverFrom?: Partial<Leader> } };

/** The census stub: one line per start, then it waits for the release file, whose text says how it ends. */
const CENSUS = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const dir = process.env.T11850_CONTROL;
appendFileSync(dir + '/census', process.cwd() + '\\n');
const until = Date.now() + 120_000;
const timer = setInterval(() => {
  if (!existsSync(dir + '/release') && Date.now() < until) return;
  clearInterval(timer);
  const how = existsSync(dir + '/release') ? readFileSync(dir + '/release', 'utf8') : 'never released';
  if (how === 'time-bound') { console.error(${JSON.stringify(`${CENSUS_TIME_BOUND_LINE}CI runs them`)}); process.exitCode = 2; }
  else if (how !== 'pass') { console.error('red: ' + how); process.exitCode = 1; }
}, 20);
`;

function fixture(t: TestContext) {
  const repo = gitRepo({ kind: "author-flight", seedCommit: false });
  const scratch = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}author-flight-`));
  const children: { child: ReturnType<typeof spawn>; closed: Promise<unknown> }[] = [];
  t.after(async () => {
    writeFileSync(join(scratch, "release"), "pass"); // An orphaned census stub ends too.
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
    rmSync(scratch, { recursive: true, force: true });
    repo.cleanup();
  });
  const write = (root: string, path: string, text: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write(repo.dir, ".nvmrc", `${process.versions.node}\n`);
  write(repo.dir, ".gitignore", "node_modules\ncoverage\n");
  write(repo.dir, "package-lock.json", readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8"));
  write(repo.dir, "scripts/census-precheck.mjs", CENSUS);
  write(repo.dir, "scripts/lint-plan-offline.mjs", "");
  write(repo.dir, "src/run-task.ts", "");
  write(repo.dir, "src/leaf.ts", "export const leaf = 1;\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  repo.git("add", ".");
  repo.git("commit", "-m", "test: baseline");
  repo.addRemote("origin", repo.dir);
  repo.git("fetch", "origin", "main");
  repo.git("checkout", "-b", "run-unfiled-1798709621131");
  write(repo.dir, "src/leaf.ts", "export const leaf = 2;\n");
  repo.git("commit", "-am", "fix: change the leaf");
  const entry = join(scratch, "entry.mjs"), recordRoot = join(scratch, "records");
  // The fixture entry: production's main() with the record root handed in, so the account's own records are never touched.
  writeFileSync(entry, `import { main } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "scripts/preflight-author.mjs")).href)};
const [root, ...argv] = process.argv.slice(2);
process.exitCode = main(argv, { root, singleFlight: { recordRoot: ${JSON.stringify(recordRoot)}, pollMs: 50 },
  select: () => ({ fullRun: false, planOnly: true, suites: [], reasons: ['fixture'] }),
  host: () => ({ cores: 4, load1: 0, headroomBytes: 32 * 1024 ** 3 }),
  testSlot: { dir: ${JSON.stringify(join(scratch, "slots"))}, memoryHeadroom: () => 32 * 1024 ** 3, log() {} } });
`);
  const checkouts: GitRepo[] = [repo];
  return {
    repo, scratch, recordRoot, write,
    /** Another checkout of the same head: what a second session has. */
    checkout(): GitRepo {
      const other = repo.addWorktree(join(scratch, `checkout-${checkouts.length}`), `run-unfiled-179870962114${checkouts.length}`);
      symlinkSync(join(REPO_ROOT, "node_modules"), join(other.dir, "node_modules"));
      checkouts.push(other);
      return other;
    },
    start(checkout: GitRepo, argv: string[] = []) {
      const child = spawn(process.execPath, ["--import", "tsx", entry, checkout.dir, ...argv],
        { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, T11850_CONTROL: scratch } });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
      const closed = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
      children.push({ child, closed });
      return { child, pid: child.pid!, output: () => output,
        end: async () => ({ exit: await closed, receipt: JSON.parse(readFileSync(join(checkout.dir, "coverage/preflight-author.json"), "utf8")) as Receipt }) };
    },
    census: () => (existsSync(join(scratch, "census")) ? readFileSync(join(scratch, "census"), "utf8").split("\n").filter(Boolean).length : 0),
    release: (how: string) => writeFileSync(join(scratch, "release"), how),
    leaders: () => (existsSync(recordRoot) ? readdirSync(recordRoot) : []).map((name) => join(recordRoot, name, "leader.json")).filter((path) => existsSync(path)),
  };
}
type Fixture = ReturnType<typeof fixture>;
type Run = ReturnType<Fixture["start"]>;

async function until(what: string, runs: Run[], done: () => boolean): Promise<void> {
  const limit = Date.now() + 90_000;
  while (!done()) {
    assert.ok(Date.now() < limit, `never saw: ${what}\n${runs.map((run) => run.output()).join("\n---\n")}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const following = (run: Run) => /the same run is already in flight as pid (\d+)/.exec(run.output())?.[1];

/** One leader held inside its census, and a second checkout's run that follows it. */
async function leaderAndFollower(f: Fixture) {
  const leader = f.start(f.repo);
  await until("the leader's census", [leader], () => f.census() === 1);
  const follower = f.start(f.checkout());
  await until("the follower", [leader, follower], () => following(follower) !== undefined);
  assert.equal(following(follower), String(leader.pid));
  return { leader, follower };
}
const assertNotMeasured = ({ exit, receipt }: { exit: number | null; receipt: Receipt }, reason: RegExp) => {
  assert.notEqual(exit, 0);
  assert.equal(receipt.verdict, "refused");
  assert.match(receipt.error ?? "", /^NOT_MEASURED: /);
  assert.equal(receipt.pushEligible, false);
  assert.deepEqual(receipt.censusNotMeasured, { reason: "single-flight", checkedBy: "CI" });
  assert.equal(receipt.singleFlight.role, "follower");
  assert.match(receipt.singleFlight.reason ?? "", reason);
  assert.deepEqual(receipt.steps, [], "no census, static or test child ran");
};
const step = (receipt: Receipt) => receipt.steps.map(({ name, ok, notMeasured }) => ({ name, ok, ...(notMeasured ? { notMeasured } : {}) }));

// The title names this file: the harness's unit-test proof of criterion 1 matches it.
test("W1-T11850 criterion 1: test/ci/an-identical-author-preflight-follows-the-running-one.test.ts runs one census for two simultaneous identical requests", async (t) => {
  const f = fixture(t), first = f.repo, second = f.checkout();
  const runs = [f.start(first), f.start(second)];
  await until("one leader and one follower", runs, () => f.census() > 0 && runs.some((run) => following(run) !== undefined));
  f.release("pass");
  const ends = await Promise.all(runs.map((run) => run.end()));
  assert.equal(f.census(), 1);
  const [follower, leader] = [...ends].sort((a, b) => a.receipt.singleFlight.role.localeCompare(b.receipt.singleFlight.role));
  assert.deepEqual([leader!.receipt.singleFlight.role, follower!.receipt.singleFlight.role], ["leader", "follower"]);
  assert.deepEqual([leader!.exit, follower!.exit, leader!.receipt.verdict, follower!.receipt.verdict], [0, 0, "passed", "passed"]);
  assert.equal(follower!.receipt.singleFlight.keyDigest, leader!.receipt.singleFlight.keyDigest);
  const leaderRoot = ends[0] === leader ? first.dir : second.dir;
  const consumed = follower!.receipt.singleFlight.consumedReceipt!;
  assert.equal(consumed, join(leaderRoot, leader!.receipt.diagnosticsDir, "receipt.json"));
  assert.deepEqual(JSON.parse(readFileSync(consumed, "utf8")), leader!.receipt);
  assert.deepEqual(step(follower!.receipt), [{ name: "single-flight-follow", ok: true }]);
  assert.deepEqual([follower!.receipt.pushEligible, follower!.receipt.pushEligibleReason],
    [true, `the identical run it followed: ${leader!.receipt.pushEligibleReason}`]);
  assert.deepEqual(f.leaders(), [], "the leader released its record");
  assert.match((reusableAuthorStages(follower!.receipt, {}) as { reason: string }).reason, /followed another run/);
  // Not a cache: with no leader live, the same key measures again although a finished record is still there.
  const later = await f.start(ends[0] === leader ? second : first).end();
  assert.deepEqual([later.exit, later.receipt.singleFlight.role, f.census()], [0, "leader", 2]);
});

test("W1-T11850 criterion 2: a changed head or a changed profile runs its own census while the first run is still in flight", async (t) => {
  const f = fixture(t), profiled = f.checkout(), moved = f.checkout();
  f.write(moved.dir, "src/leaf.ts", "export const leaf = 3;\n");
  moved.git("commit", "-am", "fix: change the leaf again");
  const [profileA, profileB] = ["a", "b"].map((name) => {
    const path = join(f.scratch, `profile-${name}.json`);
    writeFileSync(path, JSON.stringify({ name }));
    return `--author-profile=${path}`;
  });
  const runs = [f.start(f.repo, [profileA!])];
  await until("the first census", runs, () => f.census() === 1);
  runs.push(f.start(profiled, [profileB!]));
  await until("the changed profile's census", runs, () => f.census() === 2);
  runs.push(f.start(moved, [profileA!]));
  await until("the changed head's census", runs, () => f.census() === 3);
  assert.equal(f.leaders().length, 3);
  assert.ok(runs.every((run) => run.child.exitCode === null && following(run) === undefined), "all three were in flight together");
  f.release("pass");
  for (const run of runs) assert.deepEqual([(await run.end()).receipt].map((r) => [r.verdict, r.singleFlight.role]), [["passed", "leader"]]);
  assert.equal(f.census(), 3);
});

test("W1-T11850 criterion 3: a killed leader is taken over by exactly one of two followers", async (t) => {
  const f = fixture(t);
  const { leader, follower } = await leaderAndFollower(f);
  const another = f.start(f.checkout());
  await until("the second follower", [another], () => following(another) !== undefined);
  leader.child.kill("SIGKILL");
  await until("the takeover's census", [follower, another], () => f.census() === 2);
  f.release("pass");
  const ends = [await follower.end(), await another.end()];
  assert.equal(f.census(), 2, "one census per proven leader");
  assert.deepEqual(ends.map(({ exit, receipt }) => [exit, receipt.verdict]), [[0, "passed"], [0, "passed"]]);
  const winner = ends.find(({ receipt }) => receipt.singleFlight.role === "leader")!, loser = ends.find((end) => end !== winner)!;
  assert.equal(winner.receipt.singleFlight.takenOverFrom?.pid, leader.pid);
  assert.equal(winner.receipt.singleFlight.takenOverFrom?.host, hostname());
  assert.equal(loser.receipt.singleFlight.role, "follower");
  assert.notEqual(loser.receipt.singleFlight.leader?.pid, leader.pid, "the loser followed the winner");
});

/** A record directory holding `leader` (or raw bytes), and the options to join it in this process. */
function forged(t: TestContext, leader: Partial<Leader> | string | undefined, key: unknown = { head: "a" }) {
  const scratch = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}author-flight-record-`));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  const recordRoot = join(scratch, "records"), dir = join(recordRoot, createHash("sha256").update(JSON.stringify(key)).digest("hex"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pidNamespace = "pid:[1]";
  const whole = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), key, diagnosticsDir: scratch, pidNamespace };
  if (leader !== undefined) writeFileSync(join(dir, "leader.json"), typeof leader === "string" ? leader : JSON.stringify({ ...whole, ...leader }));
  return { dir, recordRoot, whole, join: (opts: Record<string, unknown> = {}) =>
    flight.joinAuthorFlight({ recordRoot, key, diagnosticsDir: scratch, pollMs: 5, pidNamespace, ...opts }) };
}
/** A pid that named a process of this host and no longer does. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

test("W1-T11850 criterion 3: a leader on another host is never taken over, and its follower ends NOT_MEASURED at the deadline", async (t) => {
  const f = fixture(t), profile = join(f.scratch, "runtime.json");
  writeFileSync(profile, "{}");
  const { key } = flight.authorFlightKey({ root: f.repo.dir, headSha: f.repo.git("rev-parse", "HEAD"), baseSha: f.repo.git("rev-parse", "origin/main"),
    runtimeProfile: profile, run: (file, args) => spawnSync(file, args, { cwd: f.repo.dir, encoding: "utf8" }) });
  const dir = join(f.recordRoot, createHash("sha256").update(JSON.stringify(key)).digest("hex")), path = join(dir, "leader.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = JSON.stringify({ pid: deadPid(), host: "another-host.invalid", startedAt: new Date().toISOString(), key, diagnosticsDir: "/elsewhere" });
  writeFileSync(path, record);
  const deadline = Date.now() + 45_000; // The run keeps the last 30 s for its shutdown, so it waits until about 15 s from now.
  const end = await f.start(f.repo, ["--runtime-profile", profile, "--deadline", new Date(deadline).toISOString()]).end();
  assertNotMeasured(end, /^leader-unproven: it runs on another host/);
  assert.ok(Date.now() >= deadline - 30_000, "it waited until its deadline allowed no more");
  assert.equal(f.census(), 0);
  assert.equal(readFileSync(path, "utf8"), record, "the unproven leader keeps its record");
});

test("W1-T11850 criterion 3: a leader is taken over when its pid is dead or reused, and never on any weaker reading", (t) => {
  const reused = forged(t, { startedAt: new Date(performance.timeOrigin - 3_600_000).toISOString() });
  for (const [name, record] of [["dead", forged(t, { pid: deadPid() })], ["reused", reused]] as const) {
    const joined = record.join();
    assert.deepEqual([name, joined.role, joined.takenOverFrom?.host], [name, "leader", hostname()]);
    assert.equal((JSON.parse(readFileSync(join(record.dir, "leader.json"), "utf8")) as Leader).pid, process.pid);
  }
  const dead = deadPid();
  const cases: [string, Partial<Leader> | string, Record<string, unknown>, RegExp][] = [
    ["foreign host shaped like a container id", { pid: dead, host: "0123456789ab" }, {}, /^leader-unproven: it runs on another host/],
    ["another pid namespace", { pid: dead, pidNamespace: "pid:[2]" }, {}, /^leader-unproven: its pid belongs/],
    ["this run's own namespace unreadable", { pid: dead, pidNamespace: null }, { pidNamespace: null }, /^leader-unproven: its pid belongs/],
    ["recorded start time unreadable", { pid: dead, startedAt: "unknown" }, {}, /^leader-record-malformed$/],
    ["process start time unreadable", {}, { getProcessStartTime: () => null }, /^leader-unproven: the start time/],
    ["not JSON", "{", {}, /^leader-record-malformed$/],
    ["another key's record", { pid: dead, key: { head: "b" } }, {}, /^leader-record-malformed$/],
    ["live at the deadline", {}, { deadline: Date.now() }, /^leader-still-running/],
  ];
  for (const [name, leader, opts, reason] of cases) {
    const record = forged(t, leader), path = join(record.dir, "leader.json"), before = readFileSync(path, "utf8");
    const joined = record.join(opts);
    assert.deepEqual([name, joined.role, joined.terminal], [name, "follower", undefined]);
    assert.match(joined.reason ?? "", reason, name);
    assert.equal(readFileSync(path, "utf8"), before, `${name}: the record is left as it was`);
  }
  const directory = forged(t, undefined);
  mkdirSync(join(directory.dir, "leader.json"));
  assert.match(directory.join().reason ?? "", /^leader-record-unusable: EISDIR/);
});

test("W1-T11850 criterion 3: a leader that finished before it ended is consumed, not taken over", (t) => {
  const record = forged(t, { pid: deadPid() }), leader = JSON.parse(readFileSync(join(record.dir, "leader.json"), "utf8")) as Leader;
  writeFileSync(join(record.dir, "terminal.json"), JSON.stringify({ key: leader.key, leader, verdict: "failed", exitCode: 1, receiptPath: "/r" }));
  const joined = record.join();
  assert.deepEqual([joined.role, joined.terminal?.verdict], ["follower", "failed"]);
});

test("W1-T11850 criterion 4: a failed leader is consumed as failed and a time-bound leader as NOT_MEASURED", async (t) => {
  for (const [how, exit, verdict, expected] of [
    ["broken", 1, "failed", { name: "single-flight-follow", ok: false }],
    ["time-bound", 0, "passed", { name: "single-flight-follow", ok: true, notMeasured: "time-bound" }],
  ] as const) {
    const f = fixture(t), { leader, follower } = await leaderAndFollower(f);
    f.release(how);
    const [led, copied] = [await leader.end(), await follower.end()];
    assert.deepEqual([led.exit, led.receipt.verdict], [exit, verdict], `positive control: the ${how} leader`);
    assert.deepEqual([copied.exit, copied.receipt.verdict, copied.receipt.pushEligible], [exit, verdict, led.receipt.pushEligible]);
    assert.deepEqual(copied.receipt.censusNotMeasured, led.receipt.censusNotMeasured);
    assert.deepEqual(step(copied.receipt), [expected]);
    assert.equal(f.census(), 1);
  }
});

test("W1-T11850 criterion 4: an unreadable terminal record reads NOT_MEASURED", async (t) => {
  const f = fixture(t), { leader, follower } = await leaderAndFollower(f);
  writeFileSync(join(f.leaders()[0]!, "../terminal.json"), "{ torn");
  assertNotMeasured(await follower.end(), /^terminal-malformed$/);
  assert.equal(f.census(), 1, "a follower that cannot read the result never runs its own census");
  f.release("pass");
  assert.equal((await leader.end()).exit, 0, "the leader's own verdict is untouched");

  const outcome = { verdict: "passed", exitCode: 0, receiptPath: "/r" };
  for (const [name, terminal, reason] of [
    ["another key", { ...outcome, key: { head: "b" } }, /^terminal-key-mismatch$/],
    ["a verdict its exit code denies", { ...outcome, exitCode: 1 }, /^terminal-malformed$/],
    ["a pass that names no receipt", { ...outcome, receiptPath: null }, /^terminal-malformed$/],
    ["an unknown verdict", { ...outcome, verdict: "running", exitCode: 1 }, /^terminal-malformed$/],
  ] as const) {
    const record = forged(t, {}), leading = JSON.parse(readFileSync(join(record.dir, "leader.json"), "utf8")) as Leader;
    writeFileSync(join(record.dir, "terminal.json"), JSON.stringify({ key: leading.key, leader: leading, ...terminal }));
    assert.match(record.join().reason ?? "", reason, name);
  }
  const directory = forged(t, {});
  mkdirSync(join(directory.dir, "terminal.json"));
  assert.match(directory.join().reason ?? "", /^terminal-unreadable: EISDIR/);
});

test("W1-T11850: a record root that is not this account's own 0700 directory ends the run unmeasured", (t) => {
  const record = forged(t, undefined);
  chmodSync(record.recordRoot, 0o755);
  assert.match(record.join().reason ?? "", /^record-root-unusable: .* mode 0700$/);
  chmodSync(record.recordRoot, 0o700);
  assert.equal(record.join().role, "leader", "positive control: the same root at 0700");
  assert.equal(statSync(join(record.dir, "leader.json")).mode & 0o777, 0o600);
  assert.equal(flight.defaultAuthorFlightRoot("/home/author"), "/home/author/.cache/remudero/author-single-flight");
});

test("W1-T11850: a leader releases only its own record, and keeps it when its end cannot be published", (t) => {
  const outcome = { verdict: "passed", exitCode: 0, receiptPath: "/r" };
  const kept = forged(t, undefined), blocked = kept.join();
  mkdirSync(join(kept.dir, "terminal.json"));
  assert.equal(flight.finishAuthorFlight(blocked, outcome).written, false);
  assert.ok(existsSync(join(kept.dir, "leader.json")));
  const replaced = forged(t, undefined), leading = replaced.join();
  const other = JSON.stringify({ ...replaced.whole, pid: process.pid + 1 });
  writeFileSync(join(replaced.dir, "leader.json"), other);
  assert.equal(flight.finishAuthorFlight(leading, outcome).written, true);
  assert.equal(readFileSync(join(replaced.dir, "leader.json"), "utf8"), other);
  assert.equal(flight.finishAuthorFlight({ ...leading, role: "follower" }, outcome).written, false);
});

test("W1-T11850: the key holds the repository without credentials, and an unreadable part never shares", (t) => {
  const userinfo = ["name", "made-up"].join(":");
  for (const [url, expected] of [
    [`https://${userinfo}@GitHub.com/o/R.git`, "https://github.com/o/R"], ["ssh://git@GitHub.com:22/o/r.git/", "ssh://github.com:22/o/r"],
    ["git@GitHub.com:o/r.git", "github.com:o/r"], ["../r.git", "/repos/r"],
  ] as const) assert.equal(flight.normalizedRepository(url, "/repos/checkout"), expected);
  const repo = gitRepo({ kind: "author-flight-key" });
  t.after(() => repo.cleanup());
  const sha = repo.git("rev-parse", "HEAD");
  const read = (over: Partial<KeyInput> = {}) => flight.authorFlightKey({ root: repo.dir, headSha: sha, baseSha: sha,
    run: (file, args) => spawnSync(file, args, { cwd: repo.dir, encoding: "utf8" }), ...over });
  assert.equal(read().unknown, "toolchain", "a checkout with no installed packages");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  assert.match(String(read().key?.repository), /\/\.git$/, "no origin: the shared git directory names the repository");
  assert.equal(read().key?.task, "none");
  assert.equal(read({ headRef: "run-W1-T11850-1798709621131" }).key?.task, "W1-T11850");
  repo.git("commit", "--allow-empty", "-m", "fix: x\n\nRemudero-Task: W1-T7");
  assert.equal(read({ headSha: repo.git("rev-parse", "HEAD") }).key?.task, "W1-T7");
  assert.equal(read({ authorProfile: "absent.json" }).unknown, "profile");
  assert.equal(read({ headSha: "0".repeat(40) }).unknown, "task");
  assert.equal(read({ run: () => ({ status: 1, stdout: "", stderr: "" }) }).unknown, "repository");
});
