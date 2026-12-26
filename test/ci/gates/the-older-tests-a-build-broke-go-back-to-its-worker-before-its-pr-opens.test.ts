/**
 * The host reads what the hosted run's suite parts found, and hands the older tests a build broke back to its worker.
 *
 * Each case drives the real runPreopenGate against a GitHub that knows only what the harness pushed and sent. The reports are
 * the ones `runPlan` writes for the runs given here, so a change of their format is seen here first.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { emptyReport, HOSTED_LIMITS, readSuiteReport, runPlan, type PlannedSuite, type SuiteChild, type SuiteReport } from "#src/lib/nearby-suites.js";
import { BROKEN_SUITE_STEP, hostedGateStanding, hostedSuitesWaitMs, preopenGateHealth } from "#src/lib/preopen-gate-health.js";
import { HOSTED_GATE_ARTIFACT_MAX_BYTES, startHostedGate } from "#src/lib/preopen-gate-hosted.js";
import {
  classifyHostedGate, GATE_DETAIL_MAX_BYTES, gateDetailTail, preopenGateLedgerFields, PREOPEN_GATE_STEP, renderPreopenGatePrompt, runPreopenGate,
  updatePreopenGateAlert, type GateRun, type PreopenGateOptions, type PreopenGateResult,
} from "#src/lib/preopen-gate.js";
import { at, failedAt, HOST_FAIL, HOST_PASS, hostedWorld, KEY, NOW, OTHER_HEAD, passed, storedZip, suiteJob, zipOf, type Files, type World } from "#test/helpers/hosted-gate-world.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const MINUTE = 60_000;
const HEAD = OTHER_HEAD;
const GOOD: SuiteChild = { status: 0, output: "ℹ fail 0\n" };
const CUT: SuiteChild = { status: 124, output: "" };
/** What node prints for one failing test. */
const red = (title: string, message = "AssertionError"): SuiteChild =>
  ({ status: 1, output: `ℹ fail 1\n\n✖ failing tests:\n\ntest at test/x.test.ts:1:1\n✖ ${title} (1.5ms)\n  ${message}\n` });

interface Answer { head: SuiteChild; base?: SuiteChild }
const BROKEN = "test/older.test.ts";
const OLDER: Record<string, Answer> = { [BROKEN]: { head: red("the marker stays", "expected keptMarker, password=hunter2hunter2"), base: GOOD } };

/** The report of one part, written by the code that writes it on GitHub's runner but not redacted there, and then changed by `over`. */
async function report(gateId: string, part: string, answers: Record<string, Answer>, over: Row = {}): Promise<SuiteReport> {
  const suites: PlannedSuite[] = Object.entries(answers).map(([suite, { base }]) => ({ suite, source: "ranked", ms: 1, at_base: base !== undefined }));
  return { ...await runPlan(gateId, { head_sha: HEAD, base_sha: KEY.base, part, predicted_ms: 1, suites, left_out: [] }, {
    now: () => 0, save: () => {}, tail: gateDetailTail,
    pool: async (list, run) => { for (const suite of list) await run(suite); },
    runSuite: async (suite, where) => answers[suite]![where]!,
  }), ...over };
}
const zipped = async (made: SuiteReport | Promise<SuiteReport>) => storedZip({ "suites.json": JSON.stringify(await made) });
/** The three parts, the first with these runs. */
const parts = (answers: Record<string, Answer> = {}, over: Row = {}): World["suites"] => ({
  "1/3": (id) => zipped(report(id, "1/3", answers, over)), "2/3": (id) => zipped(report(id, "2/3", { "test/b.test.ts": { head: GOOD } })), "3/3": (id) => zipped(report(id, "3/3", {})),
});

const onHead = (make: (id: string) => Files = passed) => (id: string) => {
  const files = make(id);
  return zipOf({ ...files, receipt: { ...files.receipt, head_sha: HEAD }, summary: { ...files.summary, headSha: HEAD } });
};
/** One earlier row with a comparison, which lets the hosted answer decide. */
const earlier = (minutesAgo: number, fields: Row = {}): Row => ({
  ts: at(-60 * minutesAgo), step: PREOPEN_GATE_STEP, result: "pass", duration_ms: 10 * MINUTE,
  hosted_outcome: "answered", hosted_agrees: true, hosted_queue_ms: 20_000, hosted_run_ms: 180_000, ...fields,
});
const HOSTED_DECIDES = [earlier(30)];

interface Given { world?: World; rows?: Row[]; host?: GateRun; extra?: PreopenGateOptions }
async function gate({ world = {}, rows = HOSTED_DECIDES, host = HOST_PASS, extra = {} }: Given = {}) {
  const hosted = hostedWorld({ zip: onHead(), ...world });
  let now = NOW;
  const result = await runPreopenGate("/nowhere", {
    clock: clockFromMillisFn(() => (now += 1_000)), scanProcfsWrites: () => [], env: {},
    runPushGate: async (_cwd, onScanned) => { const key = { ...KEY, head: HEAD }; onScanned?.(key); return { kind: "pass", reused: true, key }; },
    history: { stateDir: "/nowhere", readRows: () => rows }, hosted: async () => hosted.run, hostedLooks: { firstLookMs: 0, lookEveryMs: 0 },
    runGate: async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); return host; }, ...extra,
  });
  return { ...hosted, result, row: preopenGateLedgerFields(result) as Row, elapsed: () => now - NOW };
}
const steps = (result: PreopenGateResult) => (result.kind === "fail" ? result.failedSteps : []);
const suitesOf = (row: Row) => Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith("suites_") && key !== "suites_wait_ms"));

async function handsTheBrokenTestBack(decides: string, rows: Row[]): Promise<void> {
  const { result, row } = await gate({ rows, world: { suites: parts(OLDER) } });
  assert.ok(result.kind === "fail");
  assert.deepEqual([row.decided_by, result.failedSteps], [decides, [`${BROKEN_SUITE_STEP}${BROKEN}`]]);
  assert.deepEqual(suitesOf(row), { suites_outcome: "failed", suites_failed: [BROKEN], suites_ms: 300_000 });
  assert.equal(typeof row.suites_wait_ms, "number");
  const prompt = renderPreopenGatePrompt(result.failedSteps, false, result.failedDetail);
  for (const said of [`  - ${BROKEN}\n`, "✖ the marker stays", "expected keptMarker, password=<redacted>"]) assert.ok(prompt.includes(said), said);
  assert.doesNotMatch(prompt, /hunter2|these steps FAILED/, "nothing is said of a fast gate that passed");

  const both = await gate({ rows, host: HOST_FAIL, world: { zip: onHead(failedAt), suites: parts(OLDER) } });
  assert.deepEqual(steps(both.result), ["rule-checks", `${BROKEN_SUITE_STEP}${BROKEN}`], "a failed step and a broken test share one repair turn");
  const repaired = await gate({ rows, world: { suites: parts({ [BROKEN]: { head: GOOD, base: GOOD } }) } });
  assert.deepEqual([repaired.result.kind, suitesOf(repaired.row)], ["pass", { suites_outcome: "passed", suites_ms: 300_000 }], "the row after the repair shows the cure");
}

test("hosted suites: an older test the build broke goes back to its worker with what it said (the hosted gate decides)", () => handsTheBrokenTestBack("hosted", HOSTED_DECIDES));

test("hosted suites: an older test the build broke goes back to its worker with what it said (the host gate decides)", () => handsTheBrokenTestBack("host", []));

test("hosted suites: only a test that passes at the merge base is handed back, and the row says why not the others", async () => {
  const others: Record<string, Answer> = {
    "test/new.test.ts": { head: red("new") }, "test/mains.test.ts": { head: red("old"), base: red("old") }, "test/cut.test.ts": { head: CUT, base: GOOD },
  };
  const said = ["test/new.test.ts: not on main", "test/mains.test.ts: main fails it too"];
  const { "test/cut.test.ts": _cut, ...judged } = others;
  const quiet = await gate({ world: { suites: parts(judged) } });
  assert.deepEqual([quiet.result.kind, suitesOf(quiet.row)], ["pass", { suites_outcome: "recorded", suites_recorded: said, suites_ms: 300_000 }]);
  const cut = await gate({ world: { suites: parts(others) } });
  assert.deepEqual([cut.result.kind, cut.row.suites_outcome, cut.row.suites_reason, cut.row.suites_recorded],
    ["pass", "incomplete", "part 1/3: 0 suites were not reached and 1 could not be judged", [...said, "test/cut.test.ts: not judged: ran out of time"]]);
  const none = await gate({ world: { suites: { ...parts(), "1/3": (id) => zipped(emptyReport(id, { head_sha: HEAD, base_sha: "", part: "1/3", predicted_ms: 0, left_out: [] }, "git merge-base failed")) } } });
  assert.deepEqual([none.result.kind, none.row.suites_outcome, none.row.suites_reason], ["pass", "incomplete", "part 1/3: git merge-base failed"], "a part that measured nothing is no pass");
  const mixed = await gate({ world: { suites: parts({ ...others, ...OLDER }) } });
  assert.deepEqual([steps(mixed.result), mixed.row.suites_failed], [[`${BROKEN_SUITE_STEP}${BROKEN}`], [BROKEN]]);
  const many = await gate({ world: { suites: parts(Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`test/n${i}.test.ts`, { head: red("new") }]))) } });
  assert.deepEqual([(many.row.suites_recorded as string[]).length, (many.row.suites_recorded as string[]).at(-1)], [21, "and 3 more"]);
});

test("hosted suites: a report that is not this gate's, or cannot be read, hands back nothing and is named on the row", async () => {
  const one = (made: (id: string) => Buffer | Promise<Buffer>): World => ({ suites: { ...parts(), "1/3": made } });
  const changed = (over: Row): World => ({ suites: parts(OLDER, over) });
  const failing = async (over: Row) => [{ ...(await report("x", "1/3", OLDER)).failing[0]!, ...over }];
  const cases: Array<[string, World, RegExp]> = [
    ["another head", changed({ head_sha: KEY.head }), /^part 1\/3: its report has head_sha a+$/],
    ["another gate", changed({ gate_id: "1-a" }), /^part 1\/3: its report has gate_id 1-a$/],
    ["another part", changed({ part: "2/3" }), /^part 1\/3: its report has part 2\/3$/],
    ["another format", changed({ version: 2 }), /has another format$/],
    ["no known result", changed({ result: "red" }), /is malformed$/],
    ["a reason that is no text", changed({ reason: 1 }), /is malformed$/],
    ["no list", changed({ failing: {} }), /is malformed$/],
    ["a list that is too long", changed({ failing: Array(1_001).fill((await failing({}))[0]) }), /is malformed$/],
    ["a suite that is no test file", changed({ failing: await failing({ suite: "src/lib/gate.ts" }) }), /is malformed$/],
    ["a name of two lines", changed({ failing: await failing({ suite: "test/a.test.ts\ntest/b.test.ts" }) }), /is malformed$/],
    ["a name that is too long", changed({ failing: await failing({ suite: `test/${"a".repeat(300)}.test.ts` }) }), /is malformed$/],
    ["titles that are no text", changed({ failing: await failing({ titles: [1] }) }), /is malformed$/],
    ["an unknown merge base", changed({ failing: await failing({ base: "maybe" }) }), /is malformed$/],
    ["no detail", changed({ failing: await failing({ detail: undefined }) }), /is malformed$/],
    ["a main failure without titles", changed({ main_failing: [{ suite: BROKEN }] }), /is malformed$/],
    ["an unjudged suite without a reason", changed({ unjudged: [{ suite: BROKEN }] }), /is malformed$/],
    ["a report that is too large", changed({ failing: await failing({ detail: "x".repeat(1024 * 1024) }) }), /its report is \d+ characters$/],
    ["no report in the artifact", one(() => storedZip({ "other.json": "{}" })), /has no suites\.json$/],
    ["no JSON", one(() => storedZip({ "suites.json": "{cut" })), /^part 1\/3: .*JSON/],
    ["null", one(() => storedZip({ "suites.json": "null" })), /has another format$/],
    ["no zip", one(() => Buffer.from("not a zip, but long enough to be looked at")), /not a zip/],
    ["a download that fails", one(async () => { throw new Error("HTTP 502"); }), /^part 1\/3: HTTP 502$/],
  ];
  for (const [name, world, reason] of cases) {
    const { result, row } = await gate({ world });
    assert.deepEqual([result.kind, row.suites_outcome, "suites_failed" in row, row.suites_ms], ["pass", "incomplete", false, 300_000], name);
    assert.match(String(row.suites_reason), reason, name);
  }
  const whole: Array<[Row, RegExp]> = [
    [{ size_in_bytes: HOSTED_GATE_ARTIFACT_MAX_BYTES + 1 }, /^part 1\/3: its artifact is 262145 bytes; part 2\/3: /], [{ size_in_bytes: undefined }, /is undefined bytes/],
    [{ expired: true }, /^part 1\/3: it uploaded no report; /], [{ name: "another" }, /uploaded no report/],
  ];
  for (const [suiteArtifact, reason] of whole) {
    const { result, row, events } = await gate({ world: { suites: parts(OLDER), suiteArtifact } });
    assert.deepEqual([result.kind, row.suites_outcome], ["pass", "incomplete"]);
    assert.match(String(row.suites_reason), reason);
    assert.ok(!events.some((event) => event.startsWith("read suites")), "and nothing is downloaded");
  }
  assert.throws(() => readSuiteReport("[]", { gate_id: "", head_sha: "", part: "" }), /another format/);
});

/** Parts of a run that goes on; those named here have ended. */
const going = (...ended: string[]): World => ({
  run: { status: "in_progress" }, job: { status: "completed", completed_at: at(132) },
  suiteJobs: ["1/3", "2/3", "3/3"].map((part) => suiteJob(part, ended.includes(part) ? {} : { status: "in_progress", completed_at: null })),
});

test("hosted suites: the wait ends after the longest recent time of the parts, and the first time when a part would end itself", async () => {
  const late = async (rows: Row[], world: World = going()) => {
    const ran = await gate({ rows, world: { ...world, suites: parts(OLDER) } });
    return { ...ran, waited: Number(ran.row.suites_wait_ms) };
  };
  const first = await late(HOSTED_DECIDES);
  assert.deepEqual([first.result.kind, suitesOf(first.row)], ["pass", { suites_outcome: "late", suites_reason: "part 1/3 was still going; part 2/3 was still going; part 3/3 was still going" }]);
  assert.ok(first.elapsed() >= HOSTED_LIMITS.endMs && first.elapsed() < HOSTED_LIMITS.endMs + 30_000, String(first.elapsed()));
  assert.ok(first.waited > HOSTED_LIMITS.endMs - 60_000 && first.waited < first.elapsed());
  const learned = await late([earlier(30, { suites_ms: 240_000 }), earlier(20, { suites_ms: 200_000 })]);
  assert.ok(learned.elapsed() >= 240_000 && learned.elapsed() < 270_000, String(learned.elapsed()));
  assert.ok(!learned.events.some((event) => event.startsWith("read suites") || event === "read runs/7/artifacts" && learned.row.decided_by === "host"), "no report of a part that goes on is read");

  const one = await late(HOSTED_DECIDES, going("1/3"));
  assert.deepEqual([steps(one.result), one.row.suites_outcome, one.row.suites_reason], [[`${BROKEN_SUITE_STEP}${BROKEN}`], "failed", "part 2/3 was still going; part 3/3 was still going"]);
  assert.ok(!("suites_ms" in one.row), "how long the parts take is not known yet");

  const recent = [earlier(5, { suites_ms: 0 }), earlier(10, { suites_ms: "9" }), earlier(8 * 24 * 60, { suites_ms: 900_000 })];
  assert.deepEqual([hostedSuitesWaitMs(recent, NOW), hostedSuitesWaitMs([...recent, earlier(9, { suites_ms: 7 })], NOW)], [undefined, 7]);
});

test("hosted suites: the build waits while the parts go on, and takes their reports when the last has ended", async () => {
  const suiteJobs = [suiteJob("1/3", { status: "queued", completed_at: null }), suiteJob("2/3"), suiteJob("3/3", { completed_at: at(310) })];
  const hosted = hostedWorld({ zip: onHead(), ...going(), suiteJobs, suites: parts(OLDER) });
  const read = hosted.run.readJson;
  let looks = 0;
  const { result, row } = await gate({ extra: { hosted: async () => ({ ...hosted.run, readJson: async (args) => {
    if (args[1]!.includes("/jobs") && (looks += 1) === 4) suiteJobs[0] = suiteJob("1/3", { completed_at: at(400) });
    if (looks === 3 && args[1]!.includes("/jobs")) throw new Error("HTTP 502");
    return read(args);
  } }) } });
  assert.deepEqual([steps(result), row.suites_ms, looks], [[`${BROKEN_SUITE_STEP}${BROKEN}`], 400_000, 4], "one failed look does not end the wait");
  assert.equal(hosted.events.filter((event) => event.startsWith("read workflows/")).length, 1, "the run is looked up once");
});

test("hosted suites: a run that has ended costs one download for each part and no other read", async () => {
  const reads = (events: string[]) => events.filter((event) => event.startsWith("read "));
  for (const rows of [HOSTED_DECIDES, []]) {
    const { events } = await gate({ rows, world: { suites: parts() } });
    assert.deepEqual(reads(events), ["read workflows/preopen-gate.yml/runs", "read runs/7/jobs", "read runs/7/artifacts", "read suites 1/3", "read suites 2/3", "read suites 3/3"]);
  }
});

test("hosted suites: a run without suite parts is read and waited for exactly as before", async () => {
  for (const [rows, world, reads] of [
    [HOSTED_DECIDES, {}, 3], [[], {}, 3], [[], { run: { status: "in_progress" } }, 2],
  ] as Array<[Row[], World, number]>) {
    const { result, row, events, elapsed } = await gate({ rows, world });
    assert.deepEqual([result.kind, suitesOf(row), "suites_wait_ms" in row, events.filter((event) => event.startsWith("read ")).length], ["pass", {}, false, reads]);
    assert.ok(elapsed() < 30_000, "the clock was read a few times, and no wait ran out");
  }
});

test("hosted suites: a stopped build ends the wait at once and keeps the fast gate's answer", async () => {
  const stop = new AbortController();
  const world = hostedWorld({ zip: onHead(), ...going(), suites: parts(OLDER) });
  const read = world.run.readJson;
  const { result, row } = await gate({ extra: { signal: stop.signal, hostedLooks: { firstLookMs: 0, lookEveryMs: 60 * MINUTE },
    hosted: async () => ({ ...world.run, readJson: async (args) => { if (args[1]!.includes("/artifacts")) setImmediate(() => setImmediate(() => stop.abort())); return read(args); } }) } });
  assert.deepEqual([result.kind, suitesOf(row), world.refs.size], ["pass", { suites_outcome: "stopped", suites_reason: "the build was stopped" }, 0]);
  const during = new AbortController();
  const slow = hostedWorld({ zip: onHead(), ...going(), suites: parts(OLDER) });
  let looks = 0;
  const cut = await gate({ extra: { signal: during.signal, hosted: async () => ({ ...slow.run, readJson: async (args) => {
    if (!args[1]!.includes("/jobs") || (looks += 1) < 2) return slow.run.readJson(args);
    during.abort();
    return new Promise(() => {});
  } }) } });
  assert.deepEqual([cut.result.kind, cut.row.suites_outcome], ["pass", "stopped"], "a read that does not end is not waited for");
  const before = await gate({ rows: [], world: { suites: parts(OLDER) }, extra: { signal: AbortSignal.abort(), hosted: async () => world.run } });
  assert.deepEqual([before.result.kind, "suites_outcome" in before.row], ["pass", false], "nothing was sent, so nothing is waited for");
});

test("hosted suites: a gate that throws leaves no wait behind it", async () => {
  const world = hostedWorld({ zip: onHead(), ...going(), suites: parts() });
  let asked = 0;
  await assert.rejects(gate({ extra: { hosted: async () => world.run,
    runPushGate: async (_cwd, onScanned) => { asked += 1; onScanned?.({ ...KEY, head: HEAD }); throw new Error("no push gate"); } } }), /no push gate/);
  assert.equal(asked, 2, "checks that threw are asked again, and the gate throws with them");
  // A read that had begun may still end; no other begins.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const left = world.events.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(world.events.length, left);
});

test("hosted suites: when GitHub cannot be asked, or holds no run, the fast gate's answer stands and the row says why", async () => {
  const jobsFail = (from: number): World => {
    let looks = 0;
    const inner = hostedWorld({ ...going(), suites: parts(OLDER) });
    return { ports: { ...inner.run, readJson: async (args) => {
      if (args[1]!.includes("/jobs") && (looks += 1) >= from) throw new Error("HTTP 502");
      return inner.run.readJson(args);
    } } };
  };
  const queued = hostedWorld({ run: { status: "queued" }, suites: parts(OLDER) });
  const deaf = await gate({ rows: [], extra: { hosted: async () => ({ ...queued.run, readJson: async (args) => { if (args[1]!.includes("/jobs")) throw new Error("HTTP 502"); return queued.run.readJson(args); } }) } });
  assert.deepEqual([deaf.result.kind, deaf.row.suites_outcome, deaf.row.suites_reason], ["pass", "unread", "HTTP 502"]);
  const kept = await gate({ rows: [], world: jobsFail(2) });
  assert.deepEqual([kept.result.kind, kept.row.suites_outcome], ["pass", "late"], "what an earlier look saw is kept");
  const unlisted = hostedWorld({ run: { status: "queued" }, suites: parts(OLDER) });
  const noList = await gate({ rows: [], extra: { hosted: async () => ({ ...unlisted.run, readJson: async (args) => { if (args[1]!.includes("/artifacts")) throw new Error("HTTP 500"); return unlisted.run.readJson(args); } }) } });
  assert.deepEqual([noList.result.kind, noList.row.suites_outcome, noList.row.suites_reason], ["pass", "unread", "HTTP 500"]);
  const none = await gate({ rows: [], world: { run: { display_title: "preopen-gate another" }, suites: parts(OLDER) } });
  assert.deepEqual([none.result.kind, none.row.suites_outcome, none.row.suites_reason], ["pass", "no_run", "never_started: no run holds this gate id"]);
  assert.ok(none.elapsed() < 30_000, "a run that is not there is not waited for");

  const silent = hostedWorld({ zip: onHead(), run: { status: "queued" }, ports: {} });
  const read = silent.run.readJson;
  let ms = NOW;
  const hung = startHostedGate({ ...silent.run, readJson: (args) => (args[1]!.includes("/jobs") ? new Promise(() => {}) : read(args)) }, { base: KEY.base, head: HEAD }, classifyHostedGate, clockFromMillisFn(() => (ms += 1_000)), 20);
  assert.deepEqual(await hung.suites({ waitMs: 0 }), { outcome: "unread", reason: "no answer from GitHub in 20 ms" });
});

test("hosted suites: a gate whose fast part measured nothing stays unmeasured and waits for no suite", async () => {
  const { result, row, events } = await gate({ rows: [], host: { exitCode: null, error: "cut off" }, world: { suites: parts(OLDER) } });
  assert.deepEqual([result.kind, "suites_outcome" in row, events.some((event) => event.startsWith("read suites"))], ["unmeasured", false, false]);
});

test("hosted suites: neither the comparison of the two gates nor the host's own health counts a broken test", async (t) => {
  const hostedFields = (row: Row) => Object.fromEntries(Object.entries(row).filter(([key]) => /^hosted_(result|failed|host_result|agrees|outcome|run_ms)$/.test(key)));
  const [broken, clean] = [await gate({ rows: [], world: { suites: parts(OLDER) } }), await gate({ rows: [], world: { suites: parts() } })];
  assert.deepEqual([broken.result.kind, hostedFields(broken.row)], ["fail", hostedFields(clean.row)]);
  assert.deepEqual([broken.row.hosted_agrees, broken.row.hosted_failed], [true, []]);
  const asRow = ({ result, row }: { result: PreopenGateResult; row: Row }, minutesAgo: number): Row =>
    ({ ts: at(-60 * minutesAgo), step: PREOPEN_GATE_STEP, result: result.kind, failed: steps(result), duration_ms: 10 * MINUTE, ...row });
  const read = (one: Parameters<typeof asRow>[0]) => {
    const rows = [...Array.from({ length: 12 }, (_, i) => earlier(200 + i)), ...Array.from({ length: 12 }, (_, i) => asRow(one, 60 - i))];
    return { rows, health: preopenGateHealth(rows, NOW), standing: hostedGateStanding(rows, NOW) };
  };
  assert.deepEqual([read(broken).health, read(broken).standing], [read(clean).health, read(clean).standing]);
  assert.equal(read(broken).health.state, "healthy");

  const host = await gate({ rows: [], host: HOST_FAIL, world: { suites: parts(OLDER) } });
  const failing = preopenGateHealth([...read(clean).rows, ...Array.from({ length: 3 }, (_, i) => asRow(host, 5 - i))], NOW);
  assert.deepEqual([failing.nonPassStreak, failing.failedSteps.map(({ name }) => name)], [3, ["rule-checks"]], "positive control: a step of the host's own gate is counted, without the test beside it");

  // An alert about the host's gate ends with a gate that failed for a broken test only.
  const logged: Row[] = [];
  const raised: Row = { ts: at(-60), step: `${PREOPEN_GATE_STEP}.alert`, action: "raised", health_state: "unhealthy" };
  updatePreopenGateAlert({ stateDir: ownedFixtureDir(t, "suites").dir, clock: clockFromMillisFn(() => NOW), readRows: () => [earlier(30), raised, asRow(broken, 0.5)], log: (_step, fields) => logged.push(fields ?? {}) });
  assert.deepEqual(logged.map(({ action }) => action), ["cleared"]);
});

test("hosted suites: many broken tests are all named, and what they said stays within the prompt's bound", async () => {
  const titles = Array.from({ length: 15 }, (_, i) => `a title that the cut text lost ${i}`);
  const long: SuiteChild = { status: 1, output: `ℹ fail 15\n\n✖ failing tests:\n${titles.map((title) => `\n✖ ${title} (1ms)\n  ${"x".repeat(400)}`).join("\n")}\n` };
  const names = Array.from({ length: 12 }, (_, i) => `test/older-${i + 10}.test.ts`);
  const { result } = await gate({ world: { suites: parts(Object.fromEntries(names.map((name) => [name, { head: long, base: GOOD }]))) } });
  assert.ok(result.kind === "fail");
  assert.deepEqual(result.failedSteps, names.map((name) => `${BROKEN_SUITE_STEP}${name}`));
  const details = Object.values(result.failedDetail!);
  assert.equal(details.length, 10);
  for (const detail of details) {
    assert.ok(Buffer.byteLength(detail) <= GATE_DETAIL_MAX_BYTES);
    for (const title of titles) assert.ok(detail.includes(title), title);
  }
});

test("hosted suites: the worker is told to fix its change or make the smallest edit, and never to weaken a test", () => {
  const step = `${BROKEN_SUITE_STEP}${BROKEN}`;
  for (const harnessOwnsGit of [true, false]) {
    const prompt = renderPreopenGatePrompt(["rule-checks", step], harnessOwnsGit, { [step]: "✖ the marker stays" });
    assert.match(prompt, /these steps FAILED:\n {2}- rule-checks\n\nIt also ran the older tests .* passed on main and FAIL with your change:\n {2}- test\/older\.test\.ts\n/);
    assert.match(prompt, /Fix your change\.\n.*smallest edit to it that matches the new behaviour, and keep every assertion that still applies\.\nNever delete, skip or weaken a test/);
    assert.match(prompt, harnessOwnsGit ? /The harness commits only the files your task declares\. If it does not declare that test file, / : /If your task does not declare that test file, leave it as it is: /);
    assert.match(prompt, /name the test file and what needs it in your REPORT, so the task's `files:` can be corrected\./);
    assert.doesNotMatch(prompt, new RegExp(BROKEN_SUITE_STEP), "the worker reads a path, not the step's name");
  }
  assert.doesNotMatch(renderPreopenGatePrompt(["rule-checks"], true), /older test|merge base|REPORT/, "a gate without a broken test says what it said");
});
