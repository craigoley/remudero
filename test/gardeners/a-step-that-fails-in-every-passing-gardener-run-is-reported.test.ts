// OBSERVED 2026-12-25 to 12-28 on the fleet host: the config gardener's mount check ran out of memory in 46 of 46 passes and nobody
// noticed, because each pass went on without the answer and exited 0. Four more steps failed the same quiet way.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { quietFailureText, readQuietFailures } from "#src/lib/gardener-quiet-failures.js";
import { overseerStatePath, productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const HOUR = 3_600_000, START = Date.parse("2026-12-25T00:00:00.000Z");
const STEP = "config.mount_recommendations_unread";
const at = (hours: number): string => new Date(START + hours * HOUR).toISOString();

/** The rows of one pass at `hours`: what it logged, then its scorecard unless it stopped early. */
function pass(gardener: string, hours: number, said: Row[], complete = true): Row[] {
  const gardener_origin = { state: "linked", version: 1, name: gardener, passId: `${gardener}-${hours}` };
  return [...said, ...(complete ? [{ step: `${gardener}.scorecard`, pr_url: null }] : [])].map((row) => ({ ts: at(hours), ...row, gardener_origin }));
}
const oom = (n = 0): Row => ({ step: STEP, error: `Worker ${n} terminated due to reaching memory limit` });
const every = (hours: number[], gardener: string, said: (i: number) => Row[], complete?: (i: number) => boolean): Row[] =>
  hours.flatMap((h, i) => pass(gardener, h, said(i), complete?.(i)));
const hourly = (n: number, step = 1): number[] => Array.from({ length: n }, (_, i) => i * step);

function overseer(t: TestContext) {
  const { dir: stateDir } = ownedFixtureDir(t, "quiet-failure");
  const world = { rows: [] as Row[], now: START, raised: [] as Escalation[], closed: [] as string[], log: [] as Row[], refuseClose: false };
  const run = (hours: number): void => {
    world.now = START + hours * HOUR;
    runGardenerOverseer({ stateDir, clock: clockFromMillisFn(() => world.now), readRows: () => world.rows, stateMtime: () => world.now,
      log: (step, extra) => { world.log.push({ step, ...extra }); },
      escalate: (e) => { world.raised.push(e); return `https://github.com/o/r/issues/${world.raised.length}`; },
      closeIssue: (url) => { if (world.refuseClose) throw new Error("HTTP 502"); world.closed.push(url); } });
  };
  return { stateDir, world, run };
}

test("W1-T19801: a step that fails the same way in every pass for a day is reported once and closed by the first pass without it", (t) => {
  const { stateDir, world, run } = overseer(t);
  world.rows = every(hourly(20), "config", (i) => [oom(i)]);
  run(20);
  assert.equal(world.raised.length, 0, "twenty hours could still be an outage");
  world.rows = every(hourly(26), "config", (i) => [oom(i)]);
  run(26);
  const [told, ...more] = world.raised.slice();
  assert.ok(told !== undefined && more.length === 0);
  assert.match(told.summary, /config gardener writes `config\.mount_recommendations_unread` in every pass/);
  assert.match(told.detail, /26 passes in a row since 2026-12-25T00:00:00\.000Z[\s\S]*reaching memory limit/);
  run(28);
  assert.equal(world.raised.length, 1, "an open finding is not told again");
  assert.ok(JSON.parse(readFileSync(overseerStatePath(stateDir), "utf8")).quietFailures.config[STEP]);

  world.rows.push(...pass("config", 29, [], false));
  run(29);
  assert.deepEqual(world.closed, [], "a pass that stopped early recovered nothing");
  world.rows.push(...pass("config", 30, []));
  world.refuseClose = true;
  run(30);
  world.refuseClose = false;
  assert.equal(world.log.filter((row) => row.step === "gardener_overseer.clear_failed").length, 1, "a close that fails keeps the finding");
  run(32);
  assert.deepEqual(world.closed, ["https://github.com/o/r/issues/1"]);
  assert.deepEqual(JSON.parse(readFileSync(overseerStatePath(stateDir), "utf8")).quietFailures, {});

  // The step's name says nothing here; its own reason or error does. The first pass where it says something else recovers.
  for (const said of [{ reason: "ops-merge-credit-unreadable" }, { reason: "Failed to ask" }, { reason: "the catalog could not be read" }, { error: "HTTP 502" }]) {
    const second = overseer(t);
    const row = { step: "flow.credit_lookup", ...said };
    second.world.rows = every(hourly(6, 6), "flow", () => [row]);
    second.run(31);
    assert.deepEqual(second.world.raised.map((e) => e.taskId), ["gardener-quiet-failure:flow:flow.credit_lookup"]);
    second.world.rows.push(...pass("flow", 36, [{ step: "flow.credit_lookup", reason: "nothing to look up", error: null }]));
    second.run(36);
    assert.equal(second.world.closed.length, 1);
  }
});

test("W1-T19801: other work each time, a short outage and one good pass in between are no finding", () => {
  const found = (rows: Row[]) => readQuietFailures(rows, (step) => step.endsWith(".scorecard"), () => false).findings;
  assert.equal(found(every(hourly(30), "gate", () => [oom()])).length, 1, "the control: the same rows without a change are one");
  const shas = "abcdefghijklmnopqrstuvwxyzABCDEF";
  assert.deepEqual(found(every(hourly(30), "gate", (i) => [{ step: "gate.repair_evidence_unavailable", red_sha: `f${shas[i]}d`, reason: "no-actions-job" }])), []);
  assert.deepEqual(found(every(hourly(30, 0.5), "gate", () => [oom()])), [], "fifteen hours");
  assert.deepEqual(found(every(hourly(4, 12), "gate", () => [oom()])), [], "four passes");
  assert.deepEqual(found(every(hourly(30), "gate", (i) => (i === 20 ? [] : [oom()]))), [], "the series starts again after a pass that read it");
  assert.equal(found(every(hourly(30), "gate", (i) => (i === 20 ? [] : [oom()]), (i) => i !== 20)).length, 1, "a pass that stopped early ends no series");
  assert.deepEqual(found(every(hourly(30), "machine-judge", () => [oom()], () => false)), [], "a gardener that never says it finished can't show a recovery");
});

test("W1-T19801: a finding stays open while the step keeps failing, also when no pass finishes any more", (t) => {
  const { world, run } = overseer(t);
  world.rows = [...pass("gate", 0, []), ...every(hourly(30).map((h) => h + 1), "gate", () => [oom()], () => false)];
  for (const hours of [31, 33, 35]) {
    run(hours);
    world.rows.push(...pass("gate", hours + 1, [oom()], false));
  }
  assert.equal(world.raised.length, 1);
  assert.deepEqual(world.closed, [], "the good pass before the series is no recovery");
});

test("W1-T19801: two different texts of one step are one finding, and a step another check judges is none", () => {
  const rows = every(hourly(30), "overseer", () => ["askthebot", "console"].map((instance) => ({ step: "improvement_effects.repository_unavailable", error: `no state of ${instance}` })));
  const { findings } = readQuietFailures(rows, (step) => step.endsWith(".scorecard"), () => false);
  assert.deepEqual(findings.map((f) => [f.gardener, f.step, f.passes, f.texts]), [["overseer", "improvement_effects.repository_unavailable", 30, ["no state of askthebot", "no state of console"]]]);
  assert.deepEqual(readQuietFailures(rows, (step) => step.endsWith(".scorecard"), (step) => step.startsWith("improvement_effects.")).findings, []);
  for (const said of [{}, { reason: "unavailability is measured later" }, { reason: "no work", error: "" }, { error: null }]) {
    assert.equal(quietFailureText({ step: "config.scorecard", ...said }), undefined, JSON.stringify(said));
  }
  assert.equal(quietFailureText({ step: "flow.origins_degraded", reason: "destination-absent" })?.shown, "destination-absent");
  assert.equal(quietFailureText({ step: "flow.input_unreadable", files: 3 })?.shown, '{"files":3}', "a row without an error or a reason shows its fields");
});

test("W1-T19801: the log reader the daemon uses finds the rows in a real log, and drops those written outside a gardener", (t) => {
  const { dir: root } = ownedFixtureDir(t, "quiet-failure-log");
  const effects = every(hourly(26), "overseer", () => [{ step: "improvement_effects.repository_unavailable", error: "no state" }, { step: "improvement_effects.pass" }], () => false);
  const credits = every(hourly(26), "flow", () => [{ step: "flow.credit_lookup", reason: 'the \\"ops\\" lookup is unreadable' }, { step: "flow.stage_kept", reason: "no work" }]);
  const lookups = every(hourly(26), "gate", () => [{ step: "gate.lookup", error: "HTTP 502" }]);
  const rows = [...every(hourly(26), "config", (i) => [oom(i)]), ...effects, ...credits, ...lookups, { ts: at(3), step: "review.head_unreadable", error: "no gardener wrote this" }];
  writeLedger(rows, { dir: root, rotations: [{ at: at(25), rows: rows.slice(0, 40) }] });
  const ports = productionGardenerOverseerPorts({ stateDir: root, repoRoot: root, owner: "o", repo: "r", clock: clockFromMillisFn(() => START + 26 * HOUR), log: () => {},
    escalate: () => "", fetch: () => assert.fail("reading the log asks GitHub nothing") });
  const read = ports.readRows();
  assert.equal(read.some((row) => row.step === "review.head_unreadable"), false);
  assert.deepEqual(readQuietFailures(read, (step) => /\.(scorecard|pass)$/.test(step), () => false).findings.map((f) => [f.gardener, f.step, f.passes]),
    [["config", STEP, 26], ["flow", "flow.credit_lookup", 26], ["gate", "gate.lookup", 26], ["overseer", "improvement_effects.repository_unavailable", 26]]);
  assert.equal(read.some((row) => row.step === "flow.stage_kept"), false, "a reason that names no failure is not read");
  assert.equal(read.filter((row) => row.step === "improvement_effects.pass").length, 26, "a pass without a scorecard is known by its `.pass` row");
});

test("W1-T19801: a saved finding with a broken field refuses the pass instead of losing what it reported", (t) => {
  const { stateDir, run } = overseer(t);
  writeFileSync(overseerStatePath(stateDir), JSON.stringify({ episodes: {}, prs: {}, verdicts: [], churnEscalated: {}, quietFailures: { config: { [STEP]: { since: "yesterday" } } } }));
  assert.throws(() => run(1), /malformed/);
});
