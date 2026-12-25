/**
 * W1-T18857: THE HOSTED GATE'S ANSWER DECIDES A BUILD, AND THE HOST RUNS ITS OWN GATE ONLY WHEN THERE IS NONE.
 *
 * Each case drives the real runPreopenGate against a GitHub that knows only what the harness pushed and sent, with a history of
 * `implement.preopen_gate` rows like the ones on the ledger. The host's own gate is counted: a build that a hosted answer
 * decides starts none.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { runPreflightFast } from "#src/lib/ci-parity.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { hostedGateStanding, preopenGateHealth } from "#src/lib/preopen-gate-health.js";
import { GATE_STOPPED_EARLY, HOSTED_GATE_COMPARE_ONE_IN, preopenGateLedgerFields, PREOPEN_GATE_STEP, runPreopenGate, type GateRun, type PreopenGateOptions } from "#src/lib/preopen-gate.js";
import {
  at, failedAt, HEAD, HOST_FAIL, HOST_PASS, hostedWorld, KEY, NOW, OTHER_HEAD, passed, zipOf, type Files, type World,
} from "#test/helpers/hosted-gate-world.js";

type Row = Record<string, unknown>;
const MINUTE = 60_000;

/** One row of an earlier gate, `minutesAgo` before this one, whose hosted run took 200 s from its event to its end. */
const earlier = (minutesAgo: number, fields: Row = {}): Row => ({
  ts: at(-60 * minutesAgo), step: PREOPEN_GATE_STEP, result: "pass", duration_ms: 10 * MINUTE,
  hosted_outcome: "answered", hosted_agrees: true, hosted_queue_ms: 20_000, hosted_run_ms: 180_000, ...fields,
});
const AGREED = [earlier(50), earlier(40), earlier(30)];

/** The artifact of a gate on `head` rather than on the shared world's own. */
const onHead = (head: string, make: (id: string) => Files = passed) => (id: string) => {
  const files = make(id);
  return zipOf({ ...files, receipt: { ...files.receipt, head_sha: head }, summary: { ...files.summary, headSha: head } });
};

interface Given { world?: World; rows?: Row[]; host?: GateRun; head?: string; extra?: PreopenGateOptions }

/** One gate. The clock moves on by `tick` at each reading, so a wait ends by the clock and not by real time. */
async function gate({ world = {}, rows = AGREED, host = HOST_PASS, head = OTHER_HEAD, extra = {} }: Given = {}) {
  const hosted = hostedWorld({ zip: onHead(head), ...world });
  let now = NOW;
  let hostRuns = 0;
  const result = await runPreopenGate("/nowhere", {
    clock: clockFromMillisFn(() => (now += 1_000)), scanProcfsWrites: () => [], env: {},
    runPushGate: async (_cwd, onScanned) => { onScanned?.({ ...KEY, head }); return { kind: "pass", reused: true, key: { ...KEY, head } }; },
    history: { stateDir: "/nowhere", readRows: () => rows },
    hosted: async () => hosted.run, hostedLooks: { firstLookMs: 0, lookEveryMs: 0 },
    runGate: async () => { hostRuns += 1; return host; }, ...extra,
  });
  return { ...hosted, result, row: preopenGateLedgerFields(result), hostRuns: () => hostRuns, looks: () => hosted.events.filter((event) => event.startsWith("read workflows/")).length };
}

test("W1-T18857 criterion 1: a hosted pass decides the build, and the host starts no gate of its own", async () => {
  const { result, row, hostRuns, refs, looks } = await gate({ host: HOST_FAIL });
  assert.deepEqual([result.kind, hostRuns()], ["pass", 0]);
  assert.deepEqual([row.decided_by, row.hosted_outcome, row.hosted_result, row.gate_mode], ["hosted", "answered", "pass", "light"]);
  assert.ok(!("hosted_agrees" in row) && !("host_decides" in row), "nothing was compared, and no reason for the host is claimed");
  assert.equal(typeof row.decision_wait_ms, "number");
  assert.deepEqual([looks(), refs.size, row.hosted_ref], [1, 0, "deleted"], "the answer is read once, and the scratch ref goes");
});

test("W1-T18857 criterion 1: a hosted failure decides the build, with the failed steps and what each said", async () => {
  const { result, hostRuns, row } = await gate({ world: { zip: onHead(OTHER_HEAD, failedAt) } });
  assert.ok(result.kind === "fail");
  assert.deepEqual([result.failedSteps, result.failedDetail, hostRuns(), row.decided_by], [["rule-checks"], { "rule-checks": "refused" }, 0, "hosted"]);
});

test("W1-T18857 criterion 1: a build waits while the hosted run goes on, and takes its answer when it ends", async () => {
  const run: Record<string, unknown> = { status: "queued" };
  const statuses = ["queued", "in_progress", "completed"];
  const hosted = hostedWorld({ run, zip: onHead(OTHER_HEAD) });
  const read = hosted.run.readJson;
  const { result, row, hostRuns } = await gate({ extra: { hosted: async () => ({ ...hosted.run, readJson: async (args) => {
    if (args[1]!.includes("/workflows/")) run.status = statuses.shift() ?? "completed";
    return read(args);
  } }) } });
  assert.deepEqual([result.kind, row.decided_by, hostRuns(), statuses], ["pass", "hosted", 0, []]);
});

const refuse = (message: string) => async () => { throw new Error(message); };
const step = (detail: string) => (id: string): Files => ({ ...failedAt(id), summary: { ...failedAt(id).summary, steps: [{ name: "a-new-census", ok: false, detail }, { name: "rule-checks", ok: false, detail: "refused" }] } });
const MISSING = runPreflightFast("/nowhere", { packageJsonText: '{"scripts":{}}', steps: [{ job: "a-new-census", script: "census:new", reason: "fixture" }] }).steps[0]!;

test("W1-T18857 criterion 2: without a usable answer the host's own gate decides, and the row says why", async () => {
  const cases: { name: string; world: World; because: RegExp }[] = [
    { name: "a refused push", world: { ports: { push: refuse("remote: denied") } }, because: /^no hosted answer: push_failed: remote: denied$/ },
    { name: "a refused event", world: { ports: { sendEvent: refuse("HTTP 403") } }, because: /^no hosted answer: event_refused: / },
    { name: "a secret in a new commit", world: { ports: { findSecret: async () => "the diff of abc" } }, because: /^no hosted answer: not_pushed: a secret pattern/ },
    { name: "a run that never starts", world: { run: { display_title: "preopen-gate another" } }, because: /^no hosted answer: never_started: / },
    { name: "a run that does not end", world: { run: { status: "in_progress" } }, because: /^no hosted answer: unfinished: / },
    { name: "a GitHub that cannot be read", world: { ports: { readJson: refuse("HTTP 502") } }, because: /^no hosted answer: unread: HTTP 502$/ },
    { name: "a run with no artifact", world: { artifact: { name: "other" } }, because: /^no hosted answer: no_summary: / },
    { name: "an answer about another head", world: { zip: onHead(HEAD) }, because: /^no hosted answer: wrong_head: / },
    { name: "a gate that was cut off", world: { zip: (id) => onHead(OTHER_HEAD, () => ({ ...passed(id), receipt: { gate_id: id, exit_code: null } }))(id) }, because: /^the hosted gate measured nothing: / },
  ];
  for (const { name, world, because } of cases) {
    for (const host of [HOST_PASS, HOST_FAIL]) {
      const { result, row, hostRuns, refs } = await gate({ world, host });
      assert.deepEqual([result.kind, hostRuns(), row.decided_by], [host.exitCode === 0 ? "pass" : "fail", 1, "host"], name);
      assert.match(String(row.host_decides), because, name);
      assert.equal(typeof row.decision_wait_ms, "number", name);
      assert.equal(refs.size, 0, name);
    }
  }
});

test("W1-T18857 criterion 2: a check that the head does not have yet is no failure of the head", async () => {
  assert.equal(MISSING.ok, false);
  const { result, row, hostRuns } = await gate({ world: { zip: onHead(OTHER_HEAD, step(MISSING.detail)) } });
  assert.deepEqual([result.kind, hostRuns(), row.decided_by], ["pass", 1, "host"]);
  assert.equal(row.host_decides, "the hosted gate measured nothing: this head does not have the script of a-new-census");
  assert.ok(!("hosted_agrees" in row), "and it does not count as a disagreement");
  const real = await gate({ world: { zip: onHead(OTHER_HEAD, step("census: FAIL")) } });
  assert.deepEqual([real.result.kind, real.hostRuns()], ["fail", 0], "a check that ran and failed is one");
});

test("W1-T18857 criterion 2: the wait ends after the longest time an earlier hosted run took", async () => {
  const waited = async (rows: Row[]) => Number((await gate({ rows, world: { run: { status: "in_progress" } } })).row.decision_wait_ms);
  const short = await waited(AGREED);
  assert.ok(short >= 200_000 && short < 215_000, String(short));
  const long = await waited([...AGREED, earlier(20, { hosted_run_ms: 400_000 })]);
  assert.ok(long >= 420_000 && long < 435_000, String(long));
});

test("W1-T18857 criterion 3: the hosted gate decides only while the comparisons bear it out", async () => {
  const many = (agreed: number, disagreed: number) => [
    ...Array.from({ length: disagreed }, () => earlier(500, { hosted_agrees: false })), ...Array.from({ length: agreed }, () => earlier(400))];
  const because = async (rows: Row[], extra: PreopenGateOptions = {}) => {
    const { row, hostRuns } = await gate({ rows, extra });
    assert.equal(hostRuns(), row.decided_by === "host" ? 1 : 0);
    return row.host_decides;
  };
  assert.equal(await because([]), "no comparison in seven days");
  assert.equal(await because([earlier(8 * 24 * 60)]), "no comparison in seven days");
  assert.equal(await because(many(78, 2)), undefined, "the record it starts with: 2 of 80 is what one in fifty explains");
  assert.equal(await because(many(74, 6)), "the two gates disagreed on 6 of 80 heads");
  assert.equal(await because(many(3, 2)), "the two gates disagreed on 2 of 5 heads");
  assert.equal(await because([...AGREED, earlier(5, { hosted_outcome: "never_started", hosted_agrees: undefined })]), "the newest hosted run was never_started");
  assert.equal(await because([...AGREED, earlier(5, { hosted_outcome: "not_pushed", hosted_agrees: undefined })]), undefined, "a head that was never sent says nothing about GitHub");
  assert.equal(await because(AGREED, { env: { RMD_PREOPEN_GATE: "full" } }), "RMD_PREOPEN_GATE=full asks for the full gate");
});

test("W1-T18857 criterion 3: when the host decides, both gates still run and are compared", async () => {
  const beside = await gate({ rows: [] });
  assert.deepEqual([beside.row.hosted_host_result, beside.row.hosted_agrees, beside.hostRuns()], ["pass", true, 1]);
  assert.equal(hostedGateStanding([{ ts: at(0), step: PREOPEN_GATE_STEP, ...beside.row }], NOW + MINUTE).decides, true, "that comparison lets the next answer decide");
  const compared = await gate({ head: HEAD, world: { zip: onHead(HEAD, failedAt) } });
  assert.equal(Number.parseInt(HEAD.slice(0, 8), 16) % HOSTED_GATE_COMPARE_ONE_IN, 0);
  assert.deepEqual([compared.result.kind, compared.row.host_decides, compared.row.hosted_agrees], ["pass", "this head compares the two gates", false]);
});

test("W1-T18857 criterion 4: the checks that run on the host only still judge a build that a hosted pass decided", async () => {
  const procfs = await gate({ extra: { scanProcfsWrites: () => ["test/x.test.ts:3"] } });
  assert.ok(procfs.result.kind === "fail" && procfs.result.failedSteps[0]!.startsWith("procfs-write: "));
  const refused = await gate({ extra: { runPushGate: async (_cwd, onScanned) => {
    onScanned?.({ ...KEY, head: OTHER_HEAD });
    return { kind: "refused", detail: "rule15", key: { ...KEY, head: OTHER_HEAD } };
  } } });
  assert.ok(refused.result.kind === "fail");
  assert.deepEqual([refused.result.failedSteps, refused.hostRuns()], [["push-gate: rule15"], 0]);
  const never = await gate({ extra: { runPushGate: async () => ({ kind: "refused", detail: "rule15", key: { ...KEY, head: OTHER_HEAD } }) } });
  assert.deepEqual([never.result.kind, never.events, never.row.host_decides], ["fail", [], "nothing was sent"], "a head whose secret scan did not pass is not published");
});

test("W1-T18857 criterion 4: a build that is stopped while it waits yields at once, starts no gate and leaves no ref", async () => {
  const stop = new AbortController();
  const waiting = await gate({ world: { run: { status: "in_progress" } }, extra: { signal: stop.signal, hostedLooks: { firstLookMs: 0, lookEveryMs: 60 * MINUTE }, hosted: undefined } });
  assert.equal(waiting.result.kind, "pass", "control: without a hosted run nothing waits");
  const world = hostedWorld({ run: { status: "in_progress" } });
  const read = world.run.readJson;
  const stopped = await gate({ extra: { signal: stop.signal, hostedLooks: { firstLookMs: 0, lookEveryMs: 60 * MINUTE },
    hosted: async () => ({ ...world.run, readJson: async (args) => { setImmediate(() => stop.abort()); return read(args); } }) } });
  assert.deepEqual([stopped.result.kind, stopped.result.kind === "unmeasured" && stopped.result.reason, stopped.hostRuns(), world.refs.size], ["unmeasured", GATE_STOPPED_EARLY, 0, 0]);
  assert.ok(!("decided_by" in stopped.row));
});

test("W1-T18857 criterion 5: the time a hosted answer took never sets the limit of the host's own gate", () => {
  const own = Array.from({ length: 20 }, (_, i) => earlier(100 + i, { duration_ms: (10 + i % 5) * MINUTE, decided_by: "host" }));
  const quick = Array.from({ length: 60 }, (_, i) => earlier(10 + i, { duration_ms: 3 * MINUTE, decided_by: "hosted" }));
  const slow = [earlier(5, { duration_ms: 90 * MINUTE, decided_by: "hosted" })];
  const limit = (rows: Row[]) => preopenGateHealth(rows, NOW).backstopMs;
  assert.deepEqual([limit([...own, ...quick]), limit([...own, ...slow])], [limit(own), limit(own)]);
});
