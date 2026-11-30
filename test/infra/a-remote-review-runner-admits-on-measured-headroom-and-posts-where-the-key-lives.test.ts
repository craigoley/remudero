// W1-T15440: the remote review runner (the Mac agent account) judges with --record-only, ships the record, and posts it
// with --post-record inside the container that holds the App key. Admission follows measured headroom, never a count.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  AZURE_POST_TARGET, admitRemoteReview, initialRemoteReviewRunnerState, learnedReviewCost, listReviewCandidates, parseMacCapacity,
  parseTimeUsage, readMacCapacity, checkoutGit, refreshReviewerCode, remoteReviewTick, reviewCandidates, reviewOnce, runCommand,
  type CheckoutGit, type CommandResult, type ReviewCandidate, type RunCommand,
} from "#src/lib/remote-review-runner.js";

const SHA = (c: string) => c.repeat(40);
const READING = { cpus: 10, load1: 3, memTotalMib: 16384, memFreePct: 66, diskFreeMib: 24000 };
const COST = { cpuCores: 2, memMib: 2000, diskMib: 1500 };
const ok = (stdout = "", stderr = ""): CommandResult => ({ code: 0, stdout, stderr });

test("W1-T15440 with nothing in flight one review starts whatever the readings say", () => {
  assert.equal(admitRemoteReview({ reading: {}, cost: {}, inFlight: 0, startedSinceReading: 0 }).admit, true);
});

test("W1-T15440 beside a running review an unread reading or an unmeasured cost starts nothing", () => {
  const unread = admitRemoteReview({ reading: { ...READING, memFreePct: undefined }, cost: COST, inFlight: 1, startedSinceReading: 0 });
  assert.deepEqual(unread, { admit: false, reason: "unread memFreePct" });
  const unlearned = admitRemoteReview({ reading: READING, cost: {}, inFlight: 1, startedSinceReading: 0 });
  assert.deepEqual(unlearned, { admit: false, reason: "no review cost measured yet" });
});

test("W1-T15440 one more review starts only when free cpu, memory and disk each cover its measured cost", () => {
  assert.equal(admitRemoteReview({ reading: READING, cost: COST, inFlight: 3, startedSinceReading: 0 }).admit, true);
  const cpu = admitRemoteReview({ reading: { ...READING, load1: 8.5 }, cost: COST, inFlight: 1, startedSinceReading: 0 });
  assert.match(cpu.admit ? "" : cpu.reason, /^cpu: 1\.50 free cores < 2\.00/);
  const mem = admitRemoteReview({ reading: { ...READING, memFreePct: 10 }, cost: COST, inFlight: 1, startedSinceReading: 0 });
  assert.match(mem.admit ? "" : mem.reason, /^memory: 1638 MiB free < 2000/);
  const disk = admitRemoteReview({ reading: { ...READING, diskFreeMib: 1000 }, cost: COST, inFlight: 1, startedSinceReading: 0 });
  assert.match(disk.admit ? "" : disk.reason, /^disk: 1000 MiB free < 1500/);
});

test("W1-T15440 a review started since the reading is charged against headroom the reading has not shown", () => {
  // 7 free cores cover three more 2-core reviews, not four.
  assert.equal(admitRemoteReview({ reading: READING, cost: COST, inFlight: 3, startedSinceReading: 2 }).admit, true);
  const fourth = admitRemoteReview({ reading: READING, cost: COST, inFlight: 4, startedSinceReading: 3 });
  assert.match(fourth.admit ? "" : fourth.reason, /^cpu: 1\.00 free cores/);
});

test("W1-T15440 the learned cost is the median of every measured review", () => {
  assert.deepEqual(learnedReviewCost([]), { cpuCores: undefined, memMib: undefined, diskMib: undefined });
  assert.deepEqual(learnedReviewCost([{ cpuCores: 1, memMib: 100, diskMib: 10 }, { cpuCores: 9, memMib: 300, diskMib: 30 }, { cpuCores: 2, memMib: 200, diskMib: 20 }]),
    { cpuCores: 2, memMib: 200, diskMib: 20 });
  assert.equal(learnedReviewCost([{ cpuCores: 1, memMib: 100, diskMib: 10 }, { cpuCores: 3, memMib: 300, diskMib: 30 }]).cpuCores, 2);
});

test("W1-T15440 macOS readings parse, and a reading that does not parse stays unread", () => {
  const reading = parseMacCapacity({
    ncpu: "10\n", loadavg: "{ 3.01 2.87 3.53 }\n", memsize: "17179869184\n",
    memoryPressure: "System-wide memory free percentage: 66%\n",
    df: "Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on\n/dev/disk3s5 228509716 180000000 24576000 88% 1 2 0% /System/Volumes/Data\n",
  });
  assert.deepEqual(reading, { cpus: 10, load1: 3.01, memTotalMib: 16384, memFreePct: 66, diskFreeMib: 24000 });
  assert.deepEqual(parseMacCapacity({ ncpu: "", loadavg: "nope", memoryPressure: "x", df: "only a header" }),
    { cpus: undefined, load1: undefined, memTotalMib: undefined, memFreePct: undefined, diskFreeMib: undefined });
  assert.deepEqual(parseTimeUsage("        10.00 real         15.00 user         5.00 sys\n  2147483648  maximum resident set size\n"), { cpuCores: 2, memMib: 2048 });
  assert.equal(parseTimeUsage("no usage"), undefined);
  assert.equal(parseTimeUsage("0.00 real 0.00 user 0.00 sys\n1 maximum resident set size"), undefined);
});

test("W1-T15440 a PR is a candidate only when its head carries no remudero-review status, oldest first", () => {
  const pulls = [
    { number: 3, created_at: "2026-11-30T03:00:00Z", head: { sha: SHA("3") } },
    { number: 1, created_at: "2026-11-30T01:00:00Z", head: { sha: SHA("1") } },
    { number: 2, created_at: "2026-11-30T02:00:00Z", head: { sha: SHA("2") } },
    { number: 4, created_at: "2026-11-30T00:00:00Z", head: { sha: SHA("4") }, draft: true },
    { number: 5, created_at: "2026-11-30T00:30:00Z", head: { sha: SHA("5") } },
    { number: 6, created_at: "2026-11-30T00:10:00Z", head: { sha: SHA("6") } },
  ];
  const status: Record<string, string> = { [SHA("2")]: "pending", [SHA("5")]: "success" };
  const skip = new Set([`o/r#6@${SHA("6")}`]);
  assert.deepEqual(reviewCandidates(pulls, (sha) => status[sha], { owner: "o", repo: "r" }, skip).map((c) => c.number), [1, 3]);
});

function recorder(results: Record<string, CommandResult>): { run: RunCommand; calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> } {
  const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
  return { calls, run: async (file, args, options) => { calls.push({ file, args, env: options?.env }); return results[file] ?? ok(); } };
}
const CANDIDATE: ReviewCandidate = { owner: "craigoley", repo: "remudero", number: 21376, headSha: SHA("a"), createdAt: "t" };
const TIME = "  100.00 real  150.00 user  50.00 sys\n  1073741824  maximum resident set size\n";

test("W1-T15440 a postable record is judged here, copied to the spool and posted inside the container that holds the key", async () => {
  const fake = recorder({ "/usr/bin/time": ok("", TIME) });
  const result = await reviewOnce({ candidate: CANDIDATE, rmd: ["./bin/rmd"], cwd: "/co", localSpoolDir: "/spool", target: AZURE_POST_TARGET,
    env: { PATH: "/bin" }, claudeTokenFile: "/tok", readToken: () => "secret-token\n", run: fake.run });
  assert.equal(result.outcome, "posted");
  assert.deepEqual(result.usage, { cpuCores: 2, memMib: 1024 });
  const name = `craigoley-remudero-21376-${SHA("a")}.json`;
  assert.deepEqual(fake.calls.map((c) => [c.file, ...c.args]), [
    ["/usr/bin/time", "-l", "./bin/rmd", "review", "21376", "--repo", "craigoley/remudero", "--record-only", `/spool/${name}`],
    ["scp", "-q", `/spool/${name}`, `remudero:/mnt/scratch/rmd/rmd-state2/read-model/review-spool/${name}`],
    ["ssh", "remudero", "docker", "exec", "-w", "/home/node/Remudero/remudero", "remudero-daemon", "./bin/rmd", "review", "21376",
      "--repo", "craigoley/remudero", "--post-record", `/home/node/rmd-scratch/read-model/review-spool/${name}`],
  ]);
  assert.equal(fake.calls[0]!.env?.CLAUDE_CODE_OAUTH_TOKEN, "secret-token");
  assert.equal(fake.calls.some((c) => c.args.some((arg) => arg.includes("secret-token"))), false, "the token is never an argument");
});

test("W1-T15440 a withheld or unwritten record is never shipped, and an unshipped one is never posted", async () => {
  for (const [code, outcome] of [[2, "withheld"], [1, "unrecorded"]] as const) {
    const fake = recorder({ "/usr/bin/time": { code, stdout: "", stderr: TIME } });
    const result = await reviewOnce({ candidate: CANDIDATE, rmd: ["./bin/rmd"], cwd: "/co", localSpoolDir: "/spool", target: AZURE_POST_TARGET, env: {}, run: fake.run });
    assert.equal(result.outcome, outcome);
    assert.deepEqual(fake.calls.map((c) => c.file), ["/usr/bin/time"]);
  }
  const unshipped = recorder({ scp: { code: 1, stdout: "", stderr: "denied" } });
  assert.equal((await reviewOnce({ candidate: CANDIDATE, rmd: ["./bin/rmd"], cwd: "/co", localSpoolDir: "/spool", target: AZURE_POST_TARGET, env: {}, run: unshipped.run })).outcome, "unshipped");
  assert.deepEqual(unshipped.calls.map((c) => c.file), ["/usr/bin/time", "scp"]);
  const refused = recorder({ ssh: { code: 2, stdout: "", stderr: "" } });
  assert.equal((await reviewOnce({ candidate: CANDIDATE, rmd: ["./bin/rmd"], cwd: "/co", localSpoolDir: "/spool", target: AZURE_POST_TARGET, env: {}, run: refused.run })).outcome, "post-refused");
});

/** A fake host behind the one command port: macOS readings, a git checkout, gh reads, and reviews that wait on `gate`. */
function fakeHost(opts: { prs: number[]; load1?: number; gate?: Promise<void>; mainMoves?: boolean; failPulls?: boolean; reviewThrows?: boolean }) {
  const calls: string[] = [];
  let head = SHA("h");
  const run: RunCommand = async (file, args) => {
    calls.push([file, ...args].join(" "));
    if (file === "sysctl") return ok(args[1] === "hw.ncpu" ? "10" : args[1] === "vm.loadavg" ? `{ ${opts.load1 ?? 3} 2 2 }` : "17179869184");
    if (file === "memory_pressure") return ok("System-wide memory free percentage: 66%");
    if (file === "df") return ok("h\n/dev/x 1 1 24576000 88% /\n");
    if (file === "git" && args[0] === "rev-parse") return ok(args[1] === "HEAD" ? head : opts.mainMoves ? SHA("m") : head);
    if (file === "git" && args[0] === "checkout") { head = String(args[3]); return ok(); }
    if (file === "git") return ok();
    if (file === "gh" && args[2]?.includes("/pulls")) {
      if (opts.failPulls) return { code: 1, stdout: "", stderr: "gh down" };
      return ok(opts.prs.map((n) => JSON.stringify({ number: n, created_at: `t${n}`, head: { sha: SHA(String(n)) } })).join("\n"));
    }
    if (file === "gh") return ok("");
    if (file === "/usr/bin/time") {
      if (opts.reviewThrows) throw new Error("spawn died");
      await opts.gate;
      return ok("", "  10.00 real  25.00 user  5.00 sys\n  1048576000  maximum resident set size\n");
    }
    return ok();
  };
  return { run, calls };
}

/** The fakes answer git through `run`, so a test's git goes there too. */
const viaRun = (run: RunCommand): CheckoutGit => (checkout, args) => run("git", args, { cwd: checkout });

function runnerConfig(run: RunCommand, rows: Array<{ step: string } & Record<string, unknown>>) {
  return { repos: [{ owner: "craigoley", repo: "remudero" }], checkout: "/co", rmd: ["./bin/rmd"], localSpoolDir: "/spool",
    target: AZURE_POST_TARGET, env: {}, run, git: viaRun(run), log: (step: string, extra: Record<string, unknown> = {}) => { rows.push({ step, ...extra }); }, nowMs: () => 0 };
}

test("W1-T15440 a tick starts reviews while measured headroom admits, holds naming why, and learns each finished review's cost", async () => {
  const state = initialRemoteReviewRunnerState();
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const host = fakeHost({ prs: [1, 2, 3, 4], gate, mainMoves: true });
  const config = runnerConfig(host.run, rows);
  // Nothing measured yet: one review starts, the next is held until a cost is learned.
  const first = await remoteReviewTick(state, config);
  assert.equal(first.started.length, 1);
  assert.equal(first.held, "no review cost measured yet");
  assert.ok(host.calls.includes(`git checkout -q --detach ${SHA("m")}`), "the reviewer code is refreshed while nothing is in flight");
  const fetches = () => host.calls.filter((call) => call.startsWith("git fetch")).length;
  assert.equal(fetches(), 1);
  const second = await remoteReviewTick(state, config);
  assert.equal(second.started.length, 0);
  assert.equal(fetches(), 1, "never while a review is in flight");
  release();
  await Promise.all(first.started);
  // /usr/bin/time measured 3 cores and 1000 MiB.
  assert.equal(state.samples.length, 1);
  assert.equal(state.samples[0]!.cpuCores, 3);
  assert.ok(rows.some((row) => row.step === "remote_review.finished" && row.outcome === "posted"));
  // Learned 3 cores a review with 7 free: two start, a third would leave 1 free core.
  state.samples.push({ cpuCores: 3, memMib: 1000, diskMib: 0 });
  const stuck = fakeHost({ prs: [2, 3, 4], gate: new Promise<void>(() => {}) });
  state.inFlight.set("someone", { startedAtMs: 0, peakInFlight: 1 });
  const third = await remoteReviewTick(state, runnerConfig(stuck.run, rows));
  assert.equal(third.started.length, 2);
  assert.match(third.held ?? "", /^cpu: 1\.00 free cores < 3\.00/);
  assert.equal(rows.filter((row) => row.step === "remote_review.started").length, 3);
  assert.ok(rows.some((row) => row.step === "remote_review.held" && row.reason === "no review cost measured yet"));
});

test("W1-T15440 a tick whose candidate read fails starts nothing and says so", async () => {
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const result = await remoteReviewTick(initialRemoteReviewRunnerState(), runnerConfig(fakeHost({ prs: [], failPulls: true }).run, rows));
  assert.deepEqual(result, { started: [], held: "candidates unread" });
  assert.deepEqual(rows.map((row) => row.step), ["remote_review.candidates_unread"]);
});

test("W1-T15440 a review that throws is logged and leaves the runner free", async () => {
  const state = initialRemoteReviewRunnerState();
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const { started } = await remoteReviewTick(state, runnerConfig(fakeHost({ prs: [21376], reviewThrows: true }).run, rows));
  await Promise.all(started);
  assert.equal(state.inFlight.size, 0);
  assert.deepEqual([...state.done], [`craigoley/remudero#21376@${SHA("21376")}`]);
  assert.ok(rows.some((row) => row.step === "remote_review.failed"));
});

test("W1-T15440 the reviewer code refresh says when the checkout could not move", async () => {
  const rows: Array<Record<string, unknown>> = [];
  const run: RunCommand = async (file, args) => file === "git" && args[0] === "rev-parse" ? ok(args[1] === "HEAD" ? SHA("h") : SHA("m"))
    : file === "git" && args[0] === "checkout" ? { code: 1, stdout: "", stderr: "dirty tree" } : file === "git" && args[0] === "diff" ? { code: 1, stdout: "", stderr: "" } : ok();
  await refreshReviewerCode({ checkout: "/co", run, git: viaRun(run), log: (step, extra = {}) => { rows.push({ step, ...extra }); } });
  assert.deepEqual(rows.slice(), [{ step: "remote_review.reviewer_code_unmoved", from: SHA("h"), to: SHA("m"), error: "dirty tree" }]);
  rows.length = 0;
  const calls: string[] = [];
  const counting: RunCommand = async (file, args) => { calls.push(file); return file === "git" && args[0] === "rev-parse" ? ok(args[1] === "HEAD" ? SHA("h") : SHA("m")) : file === "git" && args[0] === "diff" ? { code: 1, stdout: "", stderr: "" } : ok(); };
  await refreshReviewerCode({ checkout: "/co", run: counting, git: viaRun(counting),
    log: (step, extra = {}) => { rows.push({ step, ...extra }); } });
  assert.deepEqual(rows.slice(), [{ step: "remote_review.reviewer_code", from: SHA("h"), to: SHA("m"), npm_ci: "ok" }]);
  assert.ok(calls.includes("npm"), "a moved lockfile reinstalls");
});

test("W1-T15440 the macOS reader and the candidate reader drive the commands they name, and an unread status skips the head", async () => {
  const calls: string[] = [];
  const run: RunCommand = async (file, args) => {
    calls.push([file, ...args].join(" "));
    if (file === "sysctl") return ok(args[1] === "hw.ncpu" ? "10" : args[1] === "vm.loadavg" ? "{ 3.01 2.87 3.53 }" : "17179869184");
    if (file === "memory_pressure") return { code: 1, stdout: "", stderr: "" };
    if (file === "df") return ok("h\n/dev/x 1 1 24576000 88% /\n");
    if (args[2]?.includes("/pulls")) return ok([1, 2, 3].map((n) => JSON.stringify({ number: n, created_at: `t${n}`, head: { sha: SHA(String(n)) } })).join("\n"));
    if (args[1]?.includes(SHA("2"))) return { code: 1, stdout: "", stderr: "502" };
    if (args[1]?.includes(SHA("3"))) return ok("pending\n");
    return ok("");
  };
  assert.deepEqual(await readMacCapacity("/co", run), { cpus: 10, load1: 3.01, memTotalMib: 16384, memFreePct: undefined, diskFreeMib: 24000 });
  assert.ok(calls.includes("df -k /co"));
  assert.deepEqual((await listReviewCandidates({ owner: "o", repo: "r" }, new Set(), run)).map((c) => c.number), [1]);
  await assert.rejects(listReviewCandidates({ owner: "o", repo: "r" }, new Set(), async () => ({ code: 1, stdout: "", stderr: "401" })), /gh pulls read failed: 401/);
});

test("W1-T15440 the real command seam shells out, and a failure is an exit code, never a throw", async () => {
  assert.deepEqual(await runCommand("sh", ["-c", "printf out; printf err >&2"]), { code: 0, stdout: "out", stderr: "err" });
  assert.equal((await runCommand("sh", ["-c", "exit 3"])).code, 3);
  const missing = await runCommand("/nonexistent/rmd-no-such-binary", []);
  assert.equal(missing.code, 127);
  assert.match(missing.stderr, /ENOENT/);
});

test("W1-T15440 the real checkout git moves a clone to origin/main through the hardened leaf, and folds every failure to a result", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-remote-review-git-"));
  try {
    // CI has no git identity: the fixture sets its own.
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, env, encoding: "utf8" }).trim();
    const origin = join(root, "origin");
    execFileSync("git", ["init", "-q", "-b", "main", origin], { env });
    writeFileSync(join(origin, "package-lock.json"), "{}\n");
    sh(origin, "add", "-A");
    sh(origin, "commit", "-q", "-m", "one");
    const clone = join(root, "clone");
    execFileSync("git", ["clone", "-q", origin, clone], { env });
    writeFileSync(join(origin, "a.txt"), "two\n");
    sh(origin, "add", "-A");
    sh(origin, "commit", "-q", "-m", "two");
    const before = sh(clone, "rev-parse", "HEAD");
    const after = sh(origin, "rev-parse", "HEAD");
    const rows: Array<Record<string, unknown>> = [];
    const spawned: string[] = [];
    const run: RunCommand = async (file) => { spawned.push(file); return ok(); };
    const log = (step: string, extra: Record<string, unknown> = {}) => { rows.push({ step, ...extra }); };
    await refreshReviewerCode({ checkout: clone, run, log });
    assert.deepEqual(rows.slice(), [{ step: "remote_review.reviewer_code", from: before, to: after, npm_ci: "skipped" }]);
    assert.equal(sh(clone, "rev-parse", "HEAD"), after);
    assert.deepEqual(spawned, [], "git never goes through the command port, and an unmoved lockfile skips npm ci");
    rows.length = 0;
    await refreshReviewerCode({ checkout: clone, run, log });
    assert.deepEqual(rows.slice(), [], "a checkout already at origin/main does nothing");
    // A git that runs and fails keeps its exit status; a tree the leaf refuses to pin is exit 1. Neither throws.
    const failed = await checkoutGit(clone, ["rev-parse", "--verify", "-q", "no-such-ref"]);
    assert.ok(failed.code !== 0 && failed.stdout === "");
    const refused = await checkoutGit(join(root, "not-a-repo"), ["rev-parse", "HEAD"]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /no \.git entry/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
