// @census-reads: .github/workflows/preopen-gate.yml — the hosted gate's own workflow file.
/**
 * W1-T17962: THE PRE-OPEN GATE ALSO RUNS ON GITHUB'S FREE RUNNER, AND ONE ROW COMPARES BOTH ANSWERS.
 *
 * The fixture is a GitHub that knows only what the harness pushed and sent: each case drives the real runPreopenGate
 * and reads the fields of the `implement.preopen_gate` row it would write.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

import { hostedPreopenGateRun } from "#src/cli/commands/run-task-verb.js";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  HOSTED_GATE_ARTIFACT_MAX_BYTES, HOSTED_GATE_EVENT, HOSTED_GATE_JOB, HOSTED_GATE_REF_MAX_AGE_MS, HOSTED_GATE_REF_PREFIX, HOSTED_GATE_WORKFLOW,
  findSecretInNewCommits, hostedGateLedgerFields, hostedGateTarget, hostedSuitesArtifact, leakGrepPatterns, startHostedGate, type HostedGatePorts,
} from "#src/lib/preopen-gate-hosted.js";
import { emptyReport, HOSTED_LIMITS } from "#src/lib/nearby-suites.js";
import { hostedGateStanding } from "#src/lib/preopen-gate-health.js";
import { classifyHostedGate, PREOPEN_GATE_STEP, preopenGateLedgerFields, runPreopenGate, type GateRun, type PreopenGateOptions, type PreopenGateResult } from "#src/lib/preopen-gate.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import {
  at, failedAt, HEAD, HOST_FAIL, HOST_PASS, hostedWorld, KEY, NOW, OTHER_HEAD, passed, storedZip, suiteJob, TARGET, zipOf, type Files, type World,
} from "#test/helpers/hosted-gate-world.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function gateDeps(host: GateRun, extra: PreopenGateOptions = {}): PreopenGateOptions {
  return {
    clock: fixedClock(NOW), runGate: async () => host, scanProcfsWrites: () => [],
    runPushGate: async (_cwd, onScanned) => { onScanned?.(KEY); return { kind: "pass", reused: true, key: KEY }; }, ...extra,
  };
}

const settled = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** The host's gate with a hosted run beside it; the host's child ends once the event is out, as minutes later it has. */
async function gateBeside(world: World = {}, host: GateRun = HOST_PASS, extra: PreopenGateOptions = {}) {
  const hosted = hostedWorld(world);
  const result = await runPreopenGate("/nowhere", gateDeps(host, {
    runGate: async () => { await settled(); hosted.events.push("host gate ended"); return host; }, hosted: async () => hosted.run, ...extra,
  }));
  return { ...hosted, result, row: preopenGateLedgerFields(result) };
}

/** A result with what only the hosted run adds taken away. */
const hostOnly = ({ hosted: _hosted, ...rest }: PreopenGateResult) => rest;

test("W1-T17962 criterion 1: one gate row carries the hosted verdict, its queue time and its run time beside the host's, for one head", async () => {
  const { row, result, gateId } = await gateBeside();
  assert.equal(result.kind, "pass");
  assert.equal(row.head, HEAD, "the head the host's gate keyed");
  assert.deepEqual(Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith("hosted_"))), {
    hosted_outcome: "answered", hosted_gate_id: gateId(), hosted_head: HEAD, hosted_run_id: 7,
    hosted_result: "pass", hosted_failed: [], hosted_host_result: "pass", hosted_agrees: true,
    hosted_gate_ms: 90_000, hosted_queue_ms: 12_000, hosted_run_ms: 120_000, hosted_total_ms: 132_000, hosted_ref: "deleted", hosted_held_ms: 0,
  });
  assert.match(gateId(), /^\d{13}-[0-9a-f]{12}$/, "the id the workflow's own check admits");
});

test("W1-T17962 criterion 1: a disagreement is recorded, whichever side is red, and an unmeasured side compares with nothing", async () => {
  const hostedRed = await gateBeside({ zip: (id) => zipOf(failedAt(id)) });
  assert.deepEqual([hostedRed.result.kind, hostedRed.row.hosted_result, hostedRed.row.hosted_failed, hostedRed.row.hosted_agrees], ["pass", "fail", ["rule-checks"], false]);
  const hostRed = await gateBeside({}, HOST_FAIL);
  assert.deepEqual([hostRed.result.kind, hostRed.row.hosted_result, hostRed.row.hosted_agrees], ["fail", "pass", false]);
  const cutOff = await gateBeside({}, { ...HOST_PASS, exitCode: null, error: "cut off" });
  assert.deepEqual([cutOff.row.hosted_host_result, cutOff.row.hosted_result, "hosted_agrees" in cutOff.row], ["unmeasured", "pass", false]);
  const noVerdict = await gateBeside({ zip: (id) => zipOf({ ...passed(id), receipt: { gate_id: id, head_sha: HEAD, exit_code: null } }) });
  assert.deepEqual([noVerdict.row.hosted_result, noVerdict.row.hosted_reason, "hosted_agrees" in noVerdict.row], ["unmeasured", "the fast gate exited null", false]);
});

test("W1-T17962 criterion 1: the hosted files are judged by the host's own light-gate rules", () => {
  const { summary, steps } = passed("x");
  const files = { exitCode: 0, summary: JSON.stringify(summary), stepLog: steps.map((row) => JSON.stringify(row)).join("\n") };
  assert.deepEqual(classifyHostedGate(files), { result: "pass", failedSteps: [] });
  assert.equal(classifyHostedGate({ ...files, stepLog: undefined }).result, "unmeasured", "exit 0 without a step log is not a pass");
});

test("W1-T17962 criterion 1: the row keeps what the pre-push checks cost, although a hosted run asks for them first", async () => {
  /** The real checks: the first ask of a tree runs them, and a later one reuses the verdict. `known` is a tree already judged. */
  const measured = async (hosted: boolean, known: boolean) => {
    let at = NOW;
    let judged = known;
    const extra: PreopenGateOptions = {
      clock: clockFromMillisFn(() => at),
      runPushGate: async (_cwd, onScanned) => { onScanned?.(KEY); const reused = judged; judged = true; at += reused ? 5 : 40_000; return { kind: "pass", reused, key: KEY }; },
    };
    const row = hosted ? (await gateBeside({}, HOST_PASS, extra)).row : preopenGateLedgerFields(await runPreopenGate("/nowhere", gateDeps(HOST_PASS, extra)));
    return [row.push_gate, row.push_gate_reused, row.push_gate_ms];
  };
  assert.deepEqual(await measured(false, false), ["pass", false, 40_000], "without a hosted run");
  assert.deepEqual(await measured(true, false), ["pass", false, 40_000], "they are asked once");
  assert.deepEqual(await measured(false, true), ["pass", true, 5]);
  assert.deepEqual(await measured(true, true), ["pass", true, 5]);
});

const refuse = (message: string) => async () => { throw new Error(message); };
const NO_ANSWER: Array<{ name: string; world: World; outcome: string; reason: RegExp }> = [
  { name: "a refused push", world: { ports: { push: refuse("remote: denied") } }, outcome: "push_failed", reason: /denied/ },
  { name: "a refused event", world: { ports: { sendEvent: refuse("HTTP 403: Resource not accessible") } }, outcome: "event_refused", reason: /403/ },
  { name: "a workflow main does not have yet", world: { ports: { readJson: refuse("gh: Not Found (HTTP 404)") } }, outcome: "never_started", reason: /no hosted gate workflow yet/ },
  { name: "a run that never starts", world: { run: { display_title: "preopen-gate someone-else" } }, outcome: "never_started", reason: /no run holds this gate id/ },
  { name: "a queued run", world: { run: { status: "queued" } }, outcome: "unfinished", reason: /queued/ },
  { name: "an unfinished run", world: { run: { status: "in_progress" } }, outcome: "unfinished", reason: /in_progress/ },
  { name: "a run with no artifact", world: { artifact: { name: "other" }, run: { conclusion: "cancelled" } }, outcome: "no_summary", reason: /cancelled with no artifact/ },
  { name: "an artifact with no summary", world: { zip: (id) => storedZip({ "receipt.json": JSON.stringify(passed(id).receipt) }) }, outcome: "no_summary", reason: /before it wrote its summary/ },
  { name: "an unreadable summary", world: { zip: (id) => storedZip({ "receipt.json": JSON.stringify(passed(id).receipt), "summary.json": "{cut" }) }, outcome: "unreadable_summary", reason: /JSON/ },
  { name: "bytes that are no zip", world: { zip: () => Buffer.from("not a zip, but long enough to be looked at") }, outcome: "unreadable_summary", reason: /not a zip/ },
  { name: "an artifact too large to unpack", world: { artifact: { size_in_bytes: HOSTED_GATE_ARTIFACT_MAX_BYTES + 1 } }, outcome: "unreadable_summary", reason: /bytes/ },
  { name: "a GitHub that cannot be read", world: { ports: { readJson: refuse("HTTP 502") } }, outcome: "unread", reason: /502/ },
];

for (const host of [HOST_PASS, HOST_FAIL]) {
  test(`W1-T17962 criterion 2: each way to have no hosted answer is recorded by name and none changes the build's result (host ${host.exitCode === 0 ? "pass" : "fail"})`, async () => {
    const alone = await runPreopenGate("/nowhere", gateDeps(host));
    for (const { name, world, outcome, reason } of NO_ANSWER) {
      const { result, row } = await gateBeside(world, host);
      assert.equal(row.hosted_outcome, outcome, name);
      assert.match(String(row.hosted_reason), reason, name);
      assert.ok(!("hosted_result" in row) && !("hosted_agrees" in row), `${name}: no verdict is claimed`);
      assert.deepEqual(hostOnly(result), alone, `${name}: the build's result is the host's own`);
    }
  });
}

test("W1-T17962 criterion 2: an unfinished run is named on the row, and is looked at once and never waited for", async () => {
  const { row, events } = await gateBeside({ run: { status: "in_progress" } });
  assert.equal(row.hosted_run_id, 7);
  assert.deepEqual(events.filter((event) => event.startsWith("read ")), [`read workflows/${HOSTED_GATE_WORKFLOW}/runs`, "read runs/7/jobs"]);
});

test("hosted gate: the light gate's answer is taken while the run's suites go on, with the light gate's own times", async () => {
  const suite = (n: number, fields: Record<string, unknown>) => suiteJob(`${n}/3`, fields);
  // The build now waits for those suites until their limit, so this clock moves on at each reading.
  let ms = NOW;
  const ticking: PreopenGateOptions = { clock: clockFromMillisFn(() => (ms += 60_000)), hostedLooks: { firstLookMs: 0, lookEveryMs: 0 } };
  const suiteJobs = [suite(1, {}), suite(2, { status: "in_progress", completed_at: null })];
  const times = (row: Record<string, unknown>) => [row.hosted_outcome, row.hosted_result, row.hosted_queue_ms, row.hosted_run_ms, row.hosted_total_ms];
  const going = await gateBeside({ run: { status: "in_progress" }, job: { status: "completed", completed_at: at(132) }, suiteJobs }, HOST_PASS, ticking);
  assert.deepEqual(times(going.row), ["answered", "pass", 12_000, 120_000, undefined], "a run that goes on has no total yet");
  assert.equal(hostedGateStanding([{ ts: at(0), step: PREOPEN_GATE_STEP, ...going.row }], NOW).waitMs, 132_000, "the next build waits no longer than the light gate takes");
  const ended = await gateBeside({ suiteJobs: [suite(1, {}), suite(2, { completed_at: at(310) })] });
  assert.deepEqual(times(ended.row), ["answered", "pass", 12_000, 120_000, 310_000]);
  for (const world of [
    { suiteJobs, run: { status: "in_progress" } },
    { suiteJobs: [suite(1, {})], run: { status: "in_progress" }, job: { name: "another job", status: "completed" } },
    { suiteJobs, run: { status: "in_progress" }, job: { status: "completed", completed_at: at(132) }, artifact: { name: `${HOSTED_GATE_EVENT}-another` } },
  ] satisfies World[]) {
    const { row } = await gateBeside(world, HOST_PASS, ticking);
    assert.deepEqual([row.hosted_outcome, row.hosted_reason], ["unfinished", "the run is in_progress"], "the light gate still runs, or its artifact is not listed yet");
  }
});

test("W1-T17962 criterion 2: a read or a deletion that does not end is given up at the limit", async () => {
  const world = hostedWorld({ ports: { readJson: () => new Promise(() => {}), listRefs: () => new Promise(() => {}) } });
  const gate = startHostedGate(world.run, KEY, classifyHostedGate, fixedClock(NOW), 20);
  const record = await gate.finish();
  assert.equal(record.outcome, "unread");
  assert.equal(record.reason, "no answer from GitHub in 20 ms");
  assert.match(record.ref!, /^not deleted in 20 ms/);
});

test("W1-T17962 criterion 2: a hosted run that cannot be prepared is named, and the gate runs as before", async () => {
  const { result, row } = await gateBeside({}, HOST_PASS, { hosted: refuse("no origin remote") });
  assert.equal(result.kind, "pass");
  assert.deepEqual([row.hosted_outcome, row.hosted_reason], ["not_pushed", "the hosted run could not be prepared: no origin remote"]);
});

test("W1-T17962 criterion 2: the scratch ref is deleted whatever happened, with refs a killed builder left", async () => {
  const old = `${HOSTED_GATE_REF_PREFIX}${NOW - HOSTED_GATE_REF_MAX_AGE_MS - 1}-0123456789ab`;
  const live = `${HOSTED_GATE_REF_PREFIX}${NOW - 1000}-0123456789ab`;
  for (const { name, world } of [{ name: "an answer", world: {} as World }, ...NO_ANSWER.filter(({ outcome }) => outcome !== "push_failed")]) {
    const { refs, row } = await gateBeside({ ...world, leftRefs: [old, live] });
    assert.deepEqual([row.hosted_ref, [...refs]], ["deleted", [live]], `${name}: its own ref and the abandoned one go, another builder's stays`);
  }
  const threw = hostedWorld();
  await assert.rejects(runPreopenGate("/nowhere", gateDeps(HOST_PASS, { hosted: async () => threw.run, runGate: async () => { await settled(); throw new Error("no child"); } })), /no child/);
  assert.deepEqual([[...threw.refs], threw.events.some((event) => event.startsWith("read "))], [[], false], "a gate that threw reads nothing and still cleans up");
  const during = new AbortController();
  const stopped = await gateBeside({}, HOST_PASS, { signal: during.signal, runGate: async () => { await settled(); during.abort(); return HOST_PASS; } });
  assert.deepEqual([stopped.row.hosted_outcome, stopped.row.hosted_reason, stopped.refs.size], ["unread", "the build was stopped", 0]);
});

test("W1-T17962 criterion 7: a stopped build does not wait for the pre-push checks its hosted run asked for", async () => {
  const stop = new AbortController();
  const endless = () => { setImmediate(() => stop.abort()); return new Promise<never>(() => {}); };
  const STOPPED: GateRun = { exitCode: null, error: "stopped early", gateMode: "light" };
  for (const signal of [stop.signal, AbortSignal.abort()]) {
    const { row, result, events } = await gateBeside({}, STOPPED, { signal, runPushGate: endless });
    assert.equal(result.kind, "unmeasured", "the build yields on this result");
    assert.deepEqual([row.hosted_outcome, row.hosted_reason, events], ["not_pushed", "the build was stopped", ["host gate ended"]]);
  }
});

test("W1-T17962 criterion 2: a ref list or a deletion that fails never hides this gate's own ref", async () => {
  const unlisted = await gateBeside({ ports: { listRefs: refuse("ls-remote failed") } });
  assert.deepEqual([unlisted.row.hosted_ref, unlisted.refs.size], ["deleted", 0], "without a list its own ref is still deleted");
  const world = hostedWorld({ leftRefs: [`${HOSTED_GATE_REF_PREFIX}1-0123456789ab`] });
  const push = world.run.push;
  const raced = await gateBeside({}, HOST_PASS, { hosted: async () => ({ ...world.run, push: (specs) => (specs[0]!.startsWith(`:${HOSTED_GATE_REF_PREFIX}1-`) ? refuse("already gone")() : push(specs)) }) });
  assert.equal(raced.row.hosted_ref, "deleted", "a leftover another gate deleted first does not fail this one");
  const denied = await gateBeside({}, HOST_PASS, { hosted: async () => { const { run } = hostedWorld(); return { ...run, push: (specs) => (specs[0]!.startsWith(":") ? refuse("denied")() : run.push(specs)) }; } });
  assert.deepEqual([denied.result.kind, denied.row.hosted_ref], ["pass", "not deleted: denied"]);
  const absent = await gateBeside({ ports: { listRefs: async () => [] } });
  assert.equal(absent.row.hosted_ref, "absent");
});

test("W1-T17962 criterion 3: nothing is pushed until the host's own secret scan passed on that head", async () => {
  const world = hostedWorld();
  const result = await runPreopenGate("/nowhere", gateDeps(HOST_PASS, {
    hosted: async () => world.run, runGate: async () => { await settled(); world.events.push("host gate ended"); return HOST_PASS; },
    runPushGate: async (_cwd, onScanned) => {
      await settled();
      world.events.push("secret scan passed");
      onScanned?.(KEY);
      await settled();
      world.events.push("pre-push passed");
      return { kind: "pass", reused: false, key: KEY };
    },
  }));
  assert.equal(result.kind, "pass");
  assert.deepEqual(world.events.slice(0, 5), ["secret scan passed", `push ${HEAD}`, `event ${HEAD} ${TARGET.branch}`, "pre-push passed", "host gate ended"]);

  const outcomes = [
    { asked: { kind: "refused" as const, detail: "pre-push: a private name", key: KEY }, reason: "the pre-push checks did not pass: refused", calls: 1, result: "fail" },
    { asked: { kind: "skipped" as const, reason: "the worktree is dirty" }, reason: "the pre-push checks did not pass: the worktree is dirty", calls: 2, result: "pass" },
    { asked: { kind: "pass" as const, reused: false }, reason: "the pre-push checks did not pass: pass", calls: 1, result: "pass" },
  ];
  for (const { asked: answer, reason, calls, result: kind } of outcomes) {
    let count = 0;
    const runPushGate = async () => { count += 1; return answer; };
    const beside = await gateBeside({}, HOST_PASS, { runPushGate });
    assert.deepEqual(beside.events, ["host gate ended"], `${reason}: no push, no event, no read`);
    assert.deepEqual([beside.row.hosted_outcome, beside.row.hosted_reason, beside.result.kind], ["not_pushed", reason, kind]);
    assert.equal(count, calls, "a verdict already in hand is not asked for twice");
    assert.deepEqual(hostOnly(beside.result), await runPreopenGate("/nowhere", gateDeps(HOST_PASS, { runPushGate })));
  }
});

test("W1-T17962 criterion 3: a secret in the new commits, or a scan that fails, pushes nothing and leaves the host's gate as it is", async () => {
  const alone = await runPreopenGate("/nowhere", gateDeps(HOST_PASS));
  const cases: Array<[HostedGatePorts["findSecret"], string]> = [
    [async () => `the diff of ${OTHER_HEAD}`, `a secret pattern matches the diff of ${OTHER_HEAD}`],
    [refuse("fatal: bad revision"), "the new commits could not be scanned for secrets: fatal: bad revision"],
  ];
  for (const [findSecret, reason] of cases) {
    const { row, result, events } = await gateBeside({ ports: { findSecret } });
    assert.deepEqual([row.hosted_outcome, row.hosted_reason, row.hosted_ref], ["not_pushed", reason, "absent"]);
    assert.deepEqual(events, ["host gate ended"], "no push, no event, no read");
    assert.deepEqual(hostOnly(result), alone);
  }
  const scanned: unknown[] = [];
  const clean = await gateBeside({ ports: { findSecret: async (commits) => { scanned.push(commits.base, commits.head); return undefined; } } });
  assert.deepEqual([scanned, clean.events[0]], [[KEY.base, HEAD], `push ${HEAD}`], "the scan reads the very head that is pushed");
});

// Built at run time, so this file holds no line that CI's own leak-grep would refuse.
const SECRETS = ["AKIA" + "A".repeat(16), "-----BEGIN " + "RSA PRIVATE KEY-----", "ghp" + "_" + "A".repeat(36), "xoxb" + "-" + "1".repeat(10),
  "AIza" + "A".repeat(35), "sk_live" + "_" + "A".repeat(24), "npm" + "_" + "A".repeat(36), "sk-ant" + "-" + "A".repeat(12)];

test("W1-T17962 criterion 3: the scan reads every new commit's diff and message, with leak-grep's own patterns", async () => {
  const core = gitRepo();
  core.addRemote("origin", "https://github.com/acme/core.git");
  const run = async (dir: string) => (await hostedPreopenGateRun({ repo: TARGET.repo }, TARGET, core.dir)(dir))!;
  /** A branch of one ordinary commit, then `build`'s; answers what the scan finds in it. */
  const scan = async (build: (repo: ReturnType<typeof gitRepo>, commit: (message: string, files: Record<string, string | Buffer>) => string) => string | void) => {
    const repo = gitRepo();
    const commit = (message: string, files: Record<string, string | Buffer>) => {
      for (const [name, text] of Object.entries(files)) writeFileSync(join(repo.dir, name), text);
      repo.git("add", "-A");
      repo.git("commit", "-q", "--allow-empty", "-m", message);
      return repo.git("rev-parse", "HEAD");
    };
    const base = repo.git("rev-parse", "HEAD");
    commit("feat: ordinary", { "a.txt": "ordinary\n" });
    const expected = build(repo, commit);
    assert.equal(await (await run(repo.dir)).findSecret({ base, head: repo.git("rev-parse", "HEAD") }), expected ?? undefined);
  };

  await scan(() => {});
  for (const secret of SECRETS) {
    await scan((_repo, commit) => `the diff of ${commit("feat: a key", { "a.txt": `x ${secret}\n` })}`);
    await scan((_repo, commit) => `the message of ${commit(`feat: a message\n\nused ${secret}`, {})}`);
  }
  const secret = SECRETS[0]!;
  await scan((repo, commit) => {
    const added = commit("feat: a key", { "k.txt": `${secret}\n` });
    repo.git("rm", "-q", "k.txt");
    // Removing it matches too, and the newest match is the one named.
    const removed = commit("fix: no key", {});
    assert.notEqual(added, removed);
    return `the diff of ${removed}`;
  });
  await scan((_repo, commit) => `the diff of ${commit("feat: binary", { "k.bin": Buffer.from(`\0\0${secret}\n`) })}`);
  await scan((_repo, commit) => `the diff of ${commit("feat: attributes", { ".gitattributes": "*.env -diff\n", "k.env": `${secret}\n` })}`);
  await scan((repo, commit) => {
    const branch = repo.git("rev-parse", "--abbrev-ref", "HEAD");
    repo.git("checkout", "-q", "-b", "side", "HEAD~1");
    commit("feat: side", { "b.txt": "side\n" });
    repo.git("checkout", "-q", branch);
    repo.git("merge", "-q", "--no-ff", "--no-commit", "side");
    return `the diff of ${commit("merge side", { "b.txt": `side ${secret}\n` })}`;
  });
  await scan((repo, commit) => {
    const real = commit("feat: a key", { "k.txt": `${secret}\n` });
    const shown = repo.git("commit-tree", "HEAD~1^{tree}", "-p", "HEAD~1", "-m", "feat: harmless");
    repo.git("replace", real, shown);
    return `the diff of ${real}`;
  });

  const repo = gitRepo();
  await assert.rejects((await run(repo.dir)).findSecret({ base: OTHER_HEAD, head: HEAD }), "commits git cannot read are not clean");
});

test("W1-T17962 criterion 3: a leak-grep list that cannot be read whole is no list", async () => {
  const script = readFileSync(join(REPO_ROOT, ".github/scripts/leak-grep.sh"), "utf8");
  assert.equal(leakGrepPatterns(script).length, script.split("\n").filter((row) => /^ {2}'.*' +#/.test(row)).length);
  assert.equal(leakGrepPatterns(script).length, SECRETS.length, "a format added to leak-grep gets a case above");
  assert.throws(() => leakGrepPatterns("no list here\n"), /names no pattern/);
  assert.throws(() => leakGrepPatterns("PATTERNS=(\n  'a'\n  \"$other\"\n)\n"), /could not be read/);
  await assert.rejects(findSecretInNewCommits(async () => "", { base: HEAD, head: OTHER_HEAD }, ""), /names no pattern/);
});

test("W1-T17962 criterion 4: a summary for another head or another gate id is refused", async () => {
  const cases: Array<[string, (id: string) => Files, string]> = [
    ["the receipt names another gate", (id) => ({ ...passed(id), receipt: { ...passed(id).receipt, gate_id: `${id}0` } }), "wrong_gate_id"],
    ["the receipt names no gate", (id) => ({ ...passed(id), receipt: {} }), "wrong_gate_id"],
    ["the receipt names another head", (id) => ({ ...passed(id), receipt: { ...passed(id).receipt, head_sha: OTHER_HEAD } }), "wrong_head"],
    ["the summary measured another head", (id) => ({ ...passed(id), summary: { ...passed(id).summary, headSha: OTHER_HEAD } }), "wrong_head"],
  ];
  for (const [name, files, outcome] of cases) {
    const { row, result } = await gateBeside({ zip: (id) => zipOf(files(id)) });
    assert.equal(row.hosted_outcome, outcome, name);
    assert.ok(!("hosted_result" in row), `${name}: its verdict is not recorded`);
    assert.equal(result.kind, "pass");
  }
});

test("W1-T17962 criterion 5: only a build of the public core repository sends the event", async () => {
  const core = { owner: "Acme", repo: "Core" };
  assert.deepEqual(hostedGateTarget(TARGET, core), TARGET, "GitHub names are compared without case");
  assert.equal(hostedGateTarget({ ...TARGET, repo: "site" }, core), undefined);
  assert.equal(hostedGateTarget({ ...TARGET, owner: "someone" }, core), undefined);

  const coreRoot = gitRepo();
  coreRoot.addRemote("origin", "https://github.com/acme/core.git");
  assert.equal(await hostedPreopenGateRun({ repo: "site" }, TARGET, coreRoot.dir)("/nowhere"), undefined);
  for (const task of [{ repo: "core", catalog: "ops" }, { repo: "core" }]) {
    const run = await hostedPreopenGateRun(task, TARGET, coreRoot.dir)("/nowhere");
    assert.deepEqual([run?.owner, run?.repo, run?.branch], [TARGET.owner, TARGET.repo, TARGET.branch], `a build of core has a hosted run, whichever catalog holds its task (${task.catalog ?? "core"})`);
  }
  const { result, row } = await gateBeside({}, HOST_PASS, { hosted: async () => undefined });
  assert.deepEqual(result, await runPreopenGate("/nowhere", gateDeps(HOST_PASS)), "another repository's gate is what it was");
  assert.deepEqual(Object.keys(row).filter((key) => key.startsWith("hosted_")), []);
});

test("W1-T17962 criterion 5: the build's own ports push, list and delete the ref with git and send one event through gh", { concurrency: false }, async (t) => {
  const coreRoot = gitRepo();
  coreRoot.addRemote("origin", "https://github.com/acme/core.git");
  const origin = gitRepo({ bare: true });
  const worktree = gitRepo();
  worktree.addRemote("origin", origin.dir);
  const head = worktree.git("rev-parse", "HEAD");
  const zip = storedZip({ "receipt.json": "\u00e9" });
  const shim = ghShim([
    { when: "/dispatches", stdout: "" },
    { when: "/actions/artifacts/9/zip", stdoutFile: join(coreRoot.dir, "artifact.zip") },
    { when: "/actions/runs/7/jobs", stdout: '{"jobs":[]}' },
  ]);
  writeFileSync(join(coreRoot.dir, "artifact.zip"), zip);
  const path = process.env.PATH;
  process.env.PATH = `${shim.dir}:${path}`;
  t.after(() => { process.env.PATH = path; });

  const run = await hostedPreopenGateRun({ repo: TARGET.repo }, TARGET, coreRoot.dir)(worktree.dir);
  assert.ok(run);
  const ref = `${HOSTED_GATE_REF_PREFIX}${NOW}-0123456789ab`;
  await run.push([`${head}:${ref}`]);
  assert.deepEqual(await run.listRefs(), [ref]);
  assert.equal(origin.git("rev-parse", ref), head);
  assert.equal(origin.git("for-each-ref", "refs/heads"), "", "the run branch is not touched");
  await run.push([`:${ref}`]);
  assert.deepEqual(await run.listRefs(), []);
  await assert.rejects(run.push([`${OTHER_HEAD}:${ref}`]), "a push git refuses rejects, so the row can name it");

  const payload = { gate_id: "1-a", head_sha: head, head_branch: TARGET.branch };
  await assert.rejects(run.sendEvent(payload), /live/i, "a test never sends a real event");
  await withLiveWritesAllowed(() => run.sendEvent(payload));
  assert.deepEqual(shim.calls().filter((call) => call.includes("dispatches")), [
    `api -X POST repos/acme/core/dispatches -f event_type=${HOSTED_GATE_EVENT} -f client_payload[gate_id]=1-a -f client_payload[head_sha]=${head} -f client_payload[head_branch]=${TARGET.branch}`,
  ]);
  assert.deepEqual(await run.readJson(["api", "repos/acme/core/actions/runs/7/jobs?per_page=100"]), { jobs: [] });
  assert.ok((await run.readZip(["api", "repos/acme/core/actions/artifacts/9/zip"])).equals(zip), "a binary body survives the transport byte for byte");
});

interface Step { id?: string; uses?: string; run?: string; if?: string; with?: Record<string, unknown>; "continue-on-error"?: boolean; "timeout-minutes"?: number; "working-directory"?: string }

test("W1-T17962 criterion 6: the workflow has a read-only token, names no secret and saves no cache", () => {
  const text = readFileSync(join(REPO_ROOT, ".github/workflows", HOSTED_GATE_WORKFLOW), "utf8");
  const workflow = parse(text) as { "run-name": string; on: unknown; permissions: unknown; jobs: Record<string, { name: string; strategy: { "fail-fast": boolean; matrix: { include: Array<{ part: string; check: string }> } }; permissions?: unknown; "timeout-minutes": number; if: string; steps: Step[] }> };
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.on, { repository_dispatch: { types: [HOSTED_GATE_EVENT] } }, "nothing but the harness's own event starts it");
  assert.equal(workflow["run-name"], `${HOSTED_GATE_EVENT} \${{ github.event.client_payload.gate_id }}`, "the name the harness finds the run by");
  const jobs = Object.values(workflow.jobs);
  assert.equal(jobs.length, 1);
  const job = jobs[0]!;
  assert.equal(job.permissions, undefined, "the job widens nothing");
  assert.equal(job["timeout-minutes"], 15);
  assert.match(job.if, /!github\.event\.repository\.private/);
  const code = text.split("\n").filter((row) => !row.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(code, /secrets\b|GITHUB_TOKEN|GH_TOKEN|github\.token/i);
  assert.doesNotMatch(code, /actions\/cache|cache-dependency-path|^\s*cache:/m);

  const uses = job.steps.filter((step) => step.uses);
  assert.ok(uses.length >= 4, "positive control: the action steps were read");
  for (const step of uses) assert.match(step.uses!, /@[0-9a-f]{40}$/, "every action is pinned by commit");
  const checkouts = uses.filter((step) => step.uses!.startsWith("actions/checkout@"));
  assert.deepEqual(checkouts.map((step) => step.with?.["persist-credentials"]), [false, false]);
  assert.equal(uses.find((step) => step.uses!.startsWith("actions/setup-node@"))?.with?.["package-manager-cache"], false);

  const scripts = job.steps.flatMap((step) => step.run ?? []);
  for (const script of scripts) assert.doesNotMatch(script, /\$\{\{/, "the payload reaches a script through the environment only");
  assert.match(scripts[0]!, /\[\[ "\$GATE_ID" =~ \^\[0-9\]\{13\}-\[0-9a-f\]\{12\}\$ \]\]/);
  assert.match(scripts[0]!, /\[\[ "\$HEAD_SHA" =~ \^\[0-9a-f\]\{40\}\$ \]\]/);
  // One part is the light gate, found by its job's name. The others never run its steps, nor it theirs.
  assert.deepEqual([job.name, job.strategy["fail-fast"]], ["${{ matrix.check }}", false]);
  assert.deepEqual(job.strategy.matrix.include.map(({ part, check }) => [part, check]), [
    ["gate", HOSTED_GATE_JOB], ...["1/6", "2/6", "3/6", "4/6", "5/6", "6/6"].map((part) => [part, `preopen-suites-hosted (${part})`]),
  ], "a harness that reads the first job reads the gate's");
  const only = (condition: string) => job.steps.filter((step) => step.if?.includes(`matrix.part ${condition} 'gate'`)).map((step) => step.id);
  assert.deepEqual([only("=="), only("!=")], [["gate", "collect"], ["plan", "suites", "report"]]);
  const suites = job.steps.find((step) => step.id === "suites")!.run!;
  const [before, after] = suites.split("node --import tsx scripts/nearby-suites.mjs");
  assert.match(before!, /::stop-commands::\$stop/);
  assert.match(before!, /as_nobody=\(sudo -u nobody env -i /);
  assert.match(after!, /-- "\$\{as_nobody\[@\]\}"\) \|\| code=\$\?\n/, "the suites run as nobody, and a red one leaves the step green");
  assert.equal(suites.match(/^ *(?!sudo |"\$\{as_nobody)\S.*\b(npm|git)\b.*$/m), null, "nothing of the head runs as the runner's own user");
  assert.deepEqual(uses.filter((step) => step.uses!.startsWith("actions/upload-artifact@")).map((step) => step.with?.name), [
    `${HOSTED_GATE_EVENT}-\${{ github.event.client_payload.gate_id }}`, `${HOSTED_GATE_EVENT}-\${{ github.event.client_payload.gate_id }}-suites-\${{ strategy.job-index }}`,
  ]);
  // The harness finds each part's report by the place of its job, which the workflow gives as strategy.job-index.
  assert.deepEqual(job.strategy.matrix.include.slice(1).map(({ part }) => hostedSuitesArtifact("id", part)), [1, 2, 3, 4, 5, 6].map((place) => `${HOSTED_GATE_EVENT}-id-suites-${place}`));
  for (const step of [scripts.find((script) => script.includes("receipt.json"))!, job.steps.find((step) => step.id === "report")!.run!]) {
    assert.match(step, /! -L "\$file" \] && \[ "\$\(stat -c %s "\$file"\)" -le 1048576 \]/, "no link and no large file is uploaded");
  }
  assert.ok(job.steps.find((step) => step.id === "suites")!["timeout-minutes"]! * 60_000 > HOSTED_LIMITS.endMs, "a part ends by itself, and writes its report");
  // The run belongs to main's newest commit, so a red step would read as a red main.
  for (const step of job.steps) assert.equal(step["continue-on-error"], true);
  for (const step of job.steps.slice(1)) assert.match(step.if ?? "", /steps\.\w+\.outcome == 'success'/, "no step runs past a failed one");
  assert.ok(job.steps.every((step) => (step["timeout-minutes"] ?? 0) < 15), "a gate cut off still uploads its step log");
});

const hostedSteps = (): Step[] => {
  const workflow = parse(readFileSync(join(REPO_ROOT, ".github/workflows", HOSTED_GATE_WORKFLOW), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  return Object.values(workflow.jobs)[0]!.steps;
};

test("the hosted pre-open run fetches every commit, but not the old versions of its files", () => {
  const head = hostedSteps().find((step) => step.id === "head")!;
  assert.deepEqual([head.with?.["fetch-depth"], head.with?.filter], [0, "blob:none"]);
});

test("the hosted pre-open run fetches the versions its checks compare with before a check needs them", (t) => {
  const origin = gitRepo({ scope: t, seedCommit: false, kind: "hosted-compared" });
  const commit = (path: string, text: string): string => {
    writeFileSync(join(origin.dir, path), text);
    origin.git("add", path);
    origin.git("commit", "-qm", `${path} is ${text}`);
    return origin.git("rev-parse", `HEAD:${path}`).trim();
  };
  const old = commit("shared.txt", "first");
  const atMergeBase = commit("shared.txt", "at the merge base");
  origin.git("switch", "-qc", "run-build");
  commit("shared.txt", "the build's");
  origin.git("switch", "-q", "main");
  const onMain = commit("later.txt", "main's own, after the branch");
  origin.git("config", "uploadpack.allowFilter", "true");

  const checkout = join(ownedFixtureDir(t, "hosted-compared-checkout").dir, "head");
  execFileSync("git", ["clone", "-q", "--filter=blob:none", "--branch", "run-build", `file://${origin.dir}`, checkout], { stdio: "pipe" });
  const isHere = (blob: string): boolean => execFileSync("git", ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], { cwd: checkout, encoding: "utf8" }).includes(blob);
  assert.deepEqual([old, atMergeBase, onMain].map(isHere), [false, false, false], "positive control: the light checkout lacks them all");
  const step = hostedSteps().find(({ id }) => id === "compared")!;
  assert.equal(step["working-directory"], "head");
  execFileSync("bash", ["-euo", "pipefail", "-c", step.run!], { cwd: checkout, stdio: "pipe" });
  assert.deepEqual([old, atMergeBase, onMain].map(isHere), [false, true, true], "what a check compares with is here, and nothing older");
});

test("the hosted pre-open run spreads its suites over six parts, and the harness reads every part's report", async () => {
  const workflow = parse(readFileSync(join(REPO_ROOT, ".github/workflows", HOSTED_GATE_WORKFLOW), "utf8")) as { jobs: Record<string, { strategy: { matrix: { include: Array<{ part: string; check: string }> } } }> };
  const parts = Object.values(workflow.jobs)[0]!.strategy.matrix.include.map(({ part }) => part).filter((part) => part !== "gate");
  assert.deepEqual(parts, ["1/6", "2/6", "3/6", "4/6", "5/6", "6/6"]);
  const reports = Object.fromEntries(parts.map((part) => [part, (id: string) =>
    storedZip({ "suites.json": JSON.stringify({ ...emptyReport(id, { head_sha: HEAD, base_sha: KEY.base, part, predicted_ms: 1, left_out: [] }, "x"), result: "pass", reason: undefined }) })]));
  const { row } = await gateBeside({ suites: reports, suiteJobs: parts.map((part) => suiteJob(part)) });
  assert.equal(row.suites_outcome, "passed", String(row.suites_reason));
  const oneMissing = await gateBeside({ suites: Object.fromEntries(Object.entries(reports).slice(0, 5)), suiteJobs: parts.map((part) => suiteJob(part)) });
  assert.match(String(oneMissing.row.suites_reason), /part 6\/6/);
});

test("W1-T17962 criterion 7: invariant:host-decides: every check the host runs today still runs and the host's answer alone decides", async () => {
  for (const host of [HOST_PASS, HOST_FAIL]) {
    for (const zip of [passed, failedAt]) {
      const calls: string[] = [];
      const recorded = (): PreopenGateOptions => ({
        runGate: async () => { await settled(); calls.push("gate"); return host; },
        scanProcfsWrites: () => { calls.push("procfs"); return []; },
        runPushGate: async (_cwd, onScanned) => { calls.push("push gate"); onScanned?.(KEY); return { kind: "pass", reused: true, key: KEY }; },
        auditProducers: async () => { calls.push("producers"); return { files: 0, flagged: [] } as never; },
      });
      const alone = await runPreopenGate("/nowhere", gateDeps(host, recorded()));
      const today = calls.splice(0);
      assert.deepEqual([...today].sort(), ["gate", "procfs", "producers", "push gate"], "positive control: the checks were seen");
      const beside = await gateBeside({ zip: (id) => zipOf(zip(id)) }, host, recorded());
      assert.deepEqual(calls, ["push gate", ...today.filter((call) => call !== "push gate")], "the same checks, the pre-push checks first and once");
      assert.equal(beside.row.hosted_outcome, "answered");
      assert.deepEqual(hostOnly(beside.result), alone);
    }
  }
  assert.deepEqual(hostedGateLedgerFields(undefined), {});
});
