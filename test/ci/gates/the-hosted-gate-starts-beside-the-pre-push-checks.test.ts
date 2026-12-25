/**
 * A build's head goes to GitHub's runner as soon as its new commits have passed the secret scan, and the other pre-push checks run
 * beside the hosted gate. Each case drives the real runPreopenGate and holds the checks open until the event it is about has
 * happened, so the order is proven and nothing sleeps. One runs the real checks on a real checkout.
 */
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import { PUSH_GATE_RAN_STEP, runPushGate, type PushGateKeyFields, type PushGateOutcome } from "#src/lib/git-push.js";
import { GATE_STOPPED_EARLY, preopenGateLedgerFields, PREOPEN_GATE_STEP, runPreopenGate, type PreopenGateOptions } from "#src/lib/preopen-gate.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { at, failedAt, HEAD, HOST_PASS, hostedWorld, KEY, NOW, OTHER_HEAD, passed, TARGET, zipOf, type Files, type World } from "#test/helpers/hosted-gate-world.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const earlier = (fields: Row = {}): Row => ({
  ts: at(-3600), step: PREOPEN_GATE_STEP, result: "pass", duration_ms: 600_000, hosted_outcome: "answered", hosted_agrees: true, hosted_run_ms: 180_000, ...fields,
});
/** A history in which the hosted gate was compared and agreed, so its answer decides. */
const TRUSTED = [earlier()];
/** A history whose last pass is long followed by failures: the host's own gate is on trial. */
const ON_TRIAL = [...Array.from({ length: 20 }, () => earlier({ ts: at(-7200) })), ...Array.from({ length: 5 }, () => earlier({ result: "fail" }))];

const onHead = (head: string, make: (id: string) => Files = passed) => (id: string) => {
  const files = make(id);
  return zipOf({ ...files, receipt: { ...files.receipt, head_sha: head }, summary: { ...files.summary, headSha: head } });
};
const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const settled = async () => { for (let i = 0; i < 20; i++) await tick(); };
/** Until `happened`, by turns of the event loop; given up after many, so that an order that never comes fails and does not hang. */
const until = async (happened: () => boolean) => { for (let i = 0; i < 2_000 && !happened(); i++) await tick(); };

type Checks = (events: string[], key: PushGateKeyFields) => Promise<PushGateOutcome>;
interface Given { checks?: Checks; world?: World; rows?: Row[]; head?: string; stateDir?: string; extra?: PreopenGateOptions }

/** One gate. Its pre-push checks pass the secret scan at once, and `checks` says when and how the rest of them end. */
function start({ checks = async (_events, key) => ({ kind: "pass", reused: false, key }), world = {}, rows = TRUSTED, head = OTHER_HEAD, stateDir = "/nowhere", extra = {} }: Given = {}) {
  const hosted = hostedWorld({ zip: onHead(head), ...world });
  const { events } = hosted;
  const key = { ...KEY, head };
  let asks = 0;
  const running = runPreopenGate("/nowhere", {
    clock: fixedClock(NOW), scanProcfsWrites: () => [], env: {}, history: { stateDir, readRows: () => rows },
    hosted: async () => hosted.run, hostedLooks: { firstLookMs: 0, lookEveryMs: 0 },
    runPushGate: async (_cwd, onScanned) => {
      asks += 1;
      onScanned?.(key);
      const answer = await checks(events, key);
      events.push("checks ended");
      return answer;
    },
    runGate: async () => { events.push("host gate"); return HOST_PASS; }, ...extra,
  }).then((result) => ({ result, row: preopenGateLedgerFields(result) }));
  return { ...hosted, running, asks: () => asks };
}
const isRead = (event: string) => event.startsWith("read ") && event.endsWith("/artifacts");
const refusedWhen = (happened: (event: string) => boolean): Checks => async (events, key) => {
  await until(() => events.some(happened));
  return { kind: "refused", detail: "rule15", key };
};

test("the head goes to the hosted gate while the other pre-push checks still run, and the build waits for both", async () => {
  for (const last of ["checks", "answer"]) {
    // The one that is not last ends first, and the build is still undecided then.
    let open = (): void => {};
    const held = new Promise<void>((resolve) => { open = resolve; });
    const run = { status: "completed" };
    const { events, running, asks } = start({
      world: { run }, checks: async (events, key) => {
        await (last === "checks" ? held : until(() => events.some((event) => event.startsWith("event "))));
        return { kind: "pass", reused: false, key };
      },
    });
    if (last === "answer") run.status = "in_progress";
    let done = false;
    void running.then(() => { done = true; });
    await until(() => events.some(last === "checks" ? isRead : (event) => event === "checks ended"));
    await settled();
    assert.deepEqual([events.slice(0, 2), done], [[`push ${OTHER_HEAD}`, `event ${OTHER_HEAD} ${TARGET.branch}`], false], `${last} last`);
    if (last === "checks") open();
    else run.status = "completed";
    const { result, row } = await running;
    assert.deepEqual([result.kind, row.decided_by, row.push_gate, asks(), events.includes("host gate")], ["pass", "hosted", "pass", 1, false], `${last} last`);
  }
});

test("a pre-push refusal beside a hosted pass fails the build and names the refusal", async () => {
  const { events, running, asks } = start({ checks: refusedWhen(isRead) });
  const { result, row } = await running;
  assert.ok(result.kind === "fail");
  assert.deepEqual([result.failedSteps, row.decided_by, row.hosted_result, row.push_gate], [["push-gate: rule15"], "hosted", "pass", "refused"]);
  assert.deepEqual([asks(), events.includes("host gate")], [1, false], "the refusal is asked for once, and the host runs no gate beside it");
});

test("a pre-push refusal beside a hosted failure names both to the builder", async () => {
  const { events, running } = start({ world: { zip: onHead(OTHER_HEAD, failedAt) }, checks: refusedWhen(isRead) });
  const { result } = await running;
  assert.ok(result.kind === "fail");
  assert.deepEqual([result.failedSteps, result.failedDetail, events.includes("host gate")], [["rule-checks", "push-gate: rule15"], { "rule-checks": "refused" }, false]);
});

test("a gate the host has to run starts only after the pre-push checks have ended", async (t) => {
  const stateDir = ownedFixtureDir(t, "rmd-hosted-beside-").dir; // a gate on trial takes its lock there
  const cases: { name: string; given: Given; because: RegExp }[] = [
    { name: "a head that compares the two gates", given: { head: HEAD }, because: /^this head compares the two gates$/ },
    { name: "a hosted gate that is not trusted", given: { rows: [] }, because: /^no comparison in seven days$/ },
    { name: "a host gate on trial", given: { rows: ON_TRIAL }, because: /^the host's gate is on trial$/ },
    { name: "the full gate", given: { extra: { env: { RMD_PREOPEN_GATE: "full" } } }, because: /asks for the full gate$/ },
    { name: "no hosted answer", given: { world: { artifact: { name: "other" } } }, because: /^no hosted answer: no_summary/ },
  ];
  for (const { name, given, because } of cases) {
    // The checks end late: long after the event, and, where a hosted answer is waited for, after that wait is over.
    const checks: Checks = async (events, key) => {
      await until(() => events.some(name === "no hosted answer" ? isRead : (event) => event.startsWith("event ")));
      await settled();
      return { kind: "pass", reused: false, key };
    };
    const { events, running, asks } = start({ ...given, checks, stateDir });
    const { row } = await running;
    const order = events.filter((event) => /^(event|checks|host)/.test(event)).map((event) => event.split(" ")[0]);
    assert.deepEqual([order, asks()], [["event", "checks", "host"], 1], name);
    assert.match(String(row.host_decides), because, name);
  }
});

test("a stop during the pre-push checks yields at once, takes the scratch ref down and leaves the checks to end alone", async () => {
  for (const head of [OTHER_HEAD, HEAD]) {
    const stop = new AbortController();
    let end = (_error: Error): void => {};
    const hostRuns: boolean[] = [];
    const { events, refs, running } = start({ head, checks: () => new Promise((_resolve, reject) => { end = reject; }), extra: { signal: stop.signal,
      // The default runner starts no child for a build that is already stopped.
      runGate: async () => { hostRuns.push(stop.signal.aborted); return { exitCode: null, error: GATE_STOPPED_EARLY }; } } });
    // The head whose hosted answer decides is stopped after that answer came.
    await until(() => events.some(head === OTHER_HEAD ? isRead : (event) => event.startsWith("event ")));
    await settled();
    stop.abort();
    const { result, row } = await running;
    assert.deepEqual([result.kind, result.kind === "unmeasured" && result.reason, refs.size, row.hosted_ref], ["unmeasured", GATE_STOPPED_EARLY, 0, "deleted"]);
    assert.deepEqual([hostRuns, "push_gate" in row, events.includes("checks ended")], [head === HEAD ? [true] : [], false, false]);
    end(new Error("the checks were killed"));
    await settled(); // node fails this test when a rejection has no handler
  }
});

test("a secret scan that ends after the stop sends nothing", async () => {
  const stop = new AbortController();
  let scanned = (): void => {};
  const { events, running } = start({ extra: { signal: stop.signal, runGate: async () => ({ exitCode: null, error: GATE_STOPPED_EARLY }),
    runPushGate: (_cwd, onScanned) => new Promise((resolve) => {
      scanned = () => { onScanned?.({ ...KEY, head: OTHER_HEAD }); resolve({ kind: "pass", reused: false, key: { ...KEY, head: OTHER_HEAD } }); };
      stop.abort();
    }) } });
  const { row } = await running;
  scanned();
  await settled();
  assert.deepEqual([row.hosted_reason, events], ["the build was stopped", []]);
});

test("pre-push checks that throw after the head was sent are asked again, and their second answer counts", async () => {
  let thrown = false;
  const { running, asks } = start({ checks: async (_events, key) => {
    if (!thrown) { thrown = true; throw new Error("no memory for the checks"); }
    return { kind: "refused", detail: "rule15", key };
  } });
  const { result, row } = await running;
  assert.ok(result.kind === "fail");
  assert.deepEqual([result.failedSteps, row.decided_by, asks()], [["push-gate: rule15"], "hosted", 2]);
});

test("the row keeps the two waits apart, whichever of them was the longer", async () => {
  for (const [checksMs, answerMs] of [[140_000, 211_000], [243_000, 100_000]] as const) {
    let now = NOW;
    const reach = (ms: number) => { now = Math.max(now, NOW + ms); };
    const longest = Math.max(checksMs, answerMs);
    const world = hostedWorld({ zip: (id) => { reach(answerMs); return onHead(OTHER_HEAD)(id); } });
    let ended = false;
    const { running } = start({
      checks: async (_events, key) => {
        if (checksMs === longest) await until(() => now === NOW + answerMs);
        await settled();
        reach(checksMs);
        ended = true;
        return { kind: "pass", reused: false, key };
      },
      extra: { clock: clockFromMillisFn(() => now), hosted: async () => ({ ...world.run, readZip: async (args) => {
        if (answerMs === longest) { await until(() => ended); await settled(); }
        return world.run.readZip(args);
      } }) },
    });
    const { row, result } = await running;
    assert.deepEqual([row.push_gate_ms, row.decision_wait_ms, result.durationMs, now - NOW], [checksMs, answerMs, answerMs, longest]);
  }
});

/** A checkout with one new commit of `text`, and the real pre-push checks on it: the host's secret scan, then a harness hook that passes. */
function builtHead(t: TestContext, text: string) {
  const root = ownedFixtureDir(t, "rmd-hosted-beside-").dir;
  writeFileSync(join(root, "pre-push"), "#!/bin/sh\ncat >/dev/null\n");
  chmodSync(join(root, "pre-push"), 0o755);
  const saved = process.env.RMD_HARNESS_HOOKS_DIR;
  process.env.RMD_HARNESS_HOOKS_DIR = root;
  t.after(() => { if (saved === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR; else process.env.RMD_HARNESS_HOOKS_DIR = saved; });
  const work = gitRepo({ scope: t });
  work.addRemote("origin", gitRepo({ bare: true, scope: t }).dir);
  work.git("push", "-q", "origin", "main");
  writeFileSync(join(work.dir, "k.txt"), text);
  work.git("add", "k.txt");
  work.git("commit", "-q", "-m", "feat: k");
  work.git("config", "core.hooksPath", "hooks"); // as in a run's worktree: without it a push runs no checks
  const steps: string[] = [];
  const verdicts = { dir: join(root, "verdicts"), log: (step: string) => { steps.push(step); }, recipe: () => "commit:r", audit: () => false, clock: fixedClock(1_000) };
  const { events, running } = start({ rows: [], extra: { runPushGate: (_cwd, onScanned) => runPushGate(work.dir, { verdicts, onScanned: (key) => { steps.push("scanned"); onScanned?.(key); } }) } });
  return { events, running, steps, head: work.git("rev-parse", "HEAD") };
}

test("the real secret scan decides whether a head is sent: a clean one goes before the other checks end, and a secret sends nothing", async (t) => {
  await t.test("a clean head is sent once it is scanned, before the harness's own hook has ended", async (t) => {
    const { events, running, steps, head } = builtHead(t, "ordinary\n");
    const { row } = await running;
    assert.deepEqual(steps, ["scanned", PUSH_GATE_RAN_STEP]);
    assert.deepEqual([events[0], row.push_gate, row.head], [`push ${head}`, "pass", head]);
  });
  await t.test("a head with a secret is not, and the pre-push refusal names the file", async (t) => {
    const secret = "ghp" + "_" + "A".repeat(36); // built here, so that this file holds none
    const { events, running, steps } = builtHead(t, `${secret}\n`);
    const { result, row } = await running;
    assert.ok(result.kind === "fail");
    assert.match(result.failedSteps.join("\n"), /^push-gate: [\s\S]*secret-scan REFUSED[\s\S]* in k\.txt/);
    assert.deepEqual([events, steps, row.hosted_outcome, row.host_decides], [["host gate"], [], "not_pushed", "nothing was sent"]);
    assert.ok(!JSON.stringify(row).includes(secret));
  });
});

test("a build whose pre-push checks are not stood in for asks the push leaf's own", async () => {
  const { running, events } = start({ extra: { runPushGate: undefined } });
  const { row } = await running;
  assert.deepEqual([row.push_gate, row.hosted_reason, events], ["skipped", "the pre-push checks did not pass: no verdict store outside the daemon", ["host gate"]]);
});
