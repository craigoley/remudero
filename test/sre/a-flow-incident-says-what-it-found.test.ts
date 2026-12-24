import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { listFeedback } from "#src/lib/feedback.js";
import { evaluateFleetFlowDetectors, type FleetFlowFinding } from "#src/lib/fleet-flow-detectors.js";
import { ALL_PAUSE_POPULATION, AUTOMATION_PAUSE_POPULATION, FOREIGN_PAUSE_FINDING, SETTER_CLASSES } from "#src/lib/foreign-pause-detector.js";
import { ALL_CAUSE_IDLE_POPULATION } from "#src/lib/idle-capacity-detector.js";
import { IDLE_LANE_CAUSES } from "#src/lib/idle-lane-accounting.js";
import {
  FLOW_IDLE_CAUSES, FLOW_POPULATIONS, FLOW_SETTER_CLASSES, FLOW_STRANDED_CAUSES, publishableFlowFinding, publishableFlowSubject,
} from "#src/lib/incident-templates.js";
import { PROOF_COLLECTED_NOTHING, PROOF_INCONCLUSIVE, PUSH_AUTH_REFUSED } from "#src/lib/non-worker-verdict.js";
import { incidentEventFromLedgerRow, runSreLanePass } from "#src/lib/sre-lane.js";
import { PASSED_OVER_POPULATION, STRANDED_SPAN_POPULATION, STRANDED_TASK_FINDING } from "#src/lib/stranded-task-detector.js";
import { SWEEP_STAGE_DETECTOR_ID, SWEEP_STAGE_POPULATION } from "#src/lib/sweep-stage-regression-detector.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const MIN = 60_000;
const SINCE = "2026-12-23T09:00:00.000Z";
const iso = (ms: number) => fixedClock(ms).iso();

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}flow-body-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  return root;
}

/** The ledger row the shared evaluator itself writes for one finding above its history. */
async function flowRow(t: TestContext, finding: Partial<FleetFlowFinding> & { name: string; subject: string }, atMs: number): Promise<Record<string, unknown>> {
  const stateDir = join(scratch(t), "state");
  let pass = 0;
  const full: FleetFlowFinding = { measured: 181.256, bound: undefined, population: STRANDED_SPAN_POPULATION, message: `${finding.subject} text`, ...finding };
  const detector = {
    id: "fixture", inputs: ["fixture"], policy: { minSamples: 1, maxSamples: 5, longMs: 60 * MIN },
    evaluate: () => [pass === 0 ? { ...full, measured: 12.5 } : full],
  };
  const written: Array<Record<string, unknown>> = [];
  const run = (nowMs: number) => evaluateFleetFlowDetectors({ stateDir, detectors: [detector], nowMs, readRows: () => [], writeEvent: (row) => void written.push(row) });
  await run(atMs - MIN);
  pass += 1;
  await run(atMs);
  assert.equal(written.length, 1, "control: the evaluator reports the finding once it is above its own history");
  return { ...written[0], ts: iso(atMs) };
}

/** Files the incident these rows make, through one real lane pass, and returns the filed body. */
async function filedBody(t: TestContext, rows: ReadonlyArray<Record<string, unknown>>): Promise<string> {
  const root = scratch(t);
  const events = rows.map((row) => incidentEventFromLedgerRow(row, "core")!);
  await runSreLanePass({
    stateDir: join(root, "state"), root, clock: fixedClock(NOW), detectors: [], readFlowRows: () => [], writeFlowEvent: () => {},
    readRoutingHistory: async () => [], readEvents: () => events, hasOpenTask: () => false, framesFor: () => [], mergedPrsSince: () => [],
    readLandedEntry: () => null, mergedLastDay: () => 10, log: () => {},
  });
  const entries = listFeedback(root);
  assert.equal(entries.length, 1, "control: the pass files exactly one incident");
  return entries[0].raw;
}

const messageOf = (body: string) => body.split("\n").find((line) => line.startsWith("Message: ")) ?? "";

test("W1-T18463 criterion 1: a flow incident names its finding, its subject and its numbers", async (t) => {
  const subject = `task=W1-T17668 since=${SINCE} causes=claim_race:1,yield:2 breaker=tripped passed_over=7`;
  const at = NOW - 30 * MIN;
  const body = await filedBody(t, [await flowRow(t, { name: STRANDED_TASK_FINDING, subject }, at)]);
  assert.ok(messageOf(body).startsWith("Message: finding=stranded-task subject=task=W1-T17668 causes=claim_race:1,yield:2 breaker=tripped passed_over=7 " +
    `since=${SINCE} population=stranded-span measured=181.26 bound=12.5 `), body);
  assert.ok(!/\{[a-z_]+\}/.test(body), "no placeholder is left unfilled");
  assert.deepEqual(body.split("\n").slice(body.split("\n").indexOf("Sample events:") + 1),
    [`  - ${iso(at)} finding=stranded-task subject=task=W1-T17668 causes=claim_race:1,yield:2 breaker=tripped passed_over=7 since=${SINCE} measured=181.26`]);
});

test("W1-T18463 criterion 1: every detector's finding is named", async (t) => {
  const cases = [
    { finding: { name: "idle-capacity:governor", subject: `instance=core hold=quiet_hours setter=4242 since=${SINCE}`, population: "governor" },
      printed: `finding=idle-capacity:governor subject=since=${SINCE} population=governor` },
    { finding: { name: "idle-capacity:memory", subject: `instance=core hold=x setter=y since=${SINCE}`, population: ALL_CAUSE_IDLE_POPULATION },
      printed: `finding=idle-capacity:memory subject=since=${SINCE} population=all-cause` },
    { finding: { name: `${SWEEP_STAGE_DETECTOR_ID}:fan_out_start`, subject: `stage=fan_out_start since=${SINCE}`, population: SWEEP_STAGE_POPULATION },
      printed: `finding=sweep-stage-regression:fan_out_start subject=stage=fan_out_start since=${SINCE} population=sweep-stage` },
    { finding: { name: FOREIGN_PAUSE_FINDING, population: ALL_PAUSE_POPULATION,
      subject: `instance=core since=${SINCE} setter=a@b actor_class=agent-session session=s(claimed) reason=x expires=none` },
      printed: `finding=foreign-pause subject=actor_class=agent-session since=${SINCE} population=all-pause` },
  ];
  for (const { finding, printed } of cases) {
    const message = messageOf(await filedBody(t, [await flowRow(t, finding, NOW - 5 * MIN)]));
    assert.ok(message.includes(`${printed} measured=181.26 bound=12.5`), message);
  }
});

test("W1-T18463 criterion 2: free text in a finding changes no published byte", async (t) => {
  const planted = async (word: string) => (await filedBody(t, [
    await flowRow(t, { name: FOREIGN_PAUSE_FINDING, population: word, message: `${word} words`,
      subject: `instance=${word} since=${SINCE} setter=${word}@host actor_class=${word} session=${word}(claimed) reason=task=${word} expires=${word}` }, NOW - 5 * MIN),
  ])).split("\n").slice(1); // Line 1 holds the fingerprint, a hash.
  const [a, b] = [await planted("k9Zq2x"), await planted("acme-launch")];
  assert.deepEqual(a, b);
  assert.ok(a.some((line) => line.includes(`finding=foreign-pause subject=since=${SINCE} population=withheld`)), a.join("\n"));

  assert.equal(publishableFlowFinding("acme"), undefined);
  assert.equal(publishableFlowFinding("idle-capacity:acme"), "idle-capacity", "an unlisted second part is dropped, its family kept");
  assert.equal(publishableFlowFinding("sweep-stage-regression:acme"), "sweep-stage-regression");
  for (const subject of [
    "", "acme", "task=PORTAL-T1", "task=W1-T1;acme", "stage=acme", "causes=acme:1", "causes=yield:acme", "causes=yield", "causes=yield:1:2",
    "breaker=acme", "passed_over=acme", "passed_over=-1", "actor_class=acme", "since=acme", "task=W1-T1 task=W1-T2",
  ]) assert.equal(publishableFlowSubject(subject), undefined, subject);
});

test("W1-T18463 criterion 2: a value that is no number or no text is withheld", async (t) => {
  const row = await flowRow(t, { name: STRANDED_TASK_FINDING, subject: `task=W1-T1 since=${SINCE}` }, NOW - 5 * MIN);
  const torn = messageOf(await filedBody(t, [{ ...row, measured: "12 acme", bound: undefined, population: { acme: 1 } }]));
  assert.ok(torn.includes("population=withheld measured=withheld bound=withheld"), torn);
  assert.ok(messageOf(await filedBody(t, [{ ...row, measured: " ", subject: 7 }])).includes("subject=withheld"), "a subject that is no finding's is withheld");
});

test("W1-T18463 criterion 3: the lists the policies copy stay the detectors' own", () => {
  assert.deepEqual([...FLOW_IDLE_CAUSES].sort(), [...IDLE_LANE_CAUSES].sort());
  assert.deepEqual([...FLOW_SETTER_CLASSES].sort(), [...SETTER_CLASSES].sort());
  assert.deepEqual([...FLOW_POPULATIONS].sort(), [ALL_CAUSE_IDLE_POPULATION, STRANDED_SPAN_POPULATION, PASSED_OVER_POPULATION,
    AUTOMATION_PAUSE_POPULATION, ALL_PAUSE_POPULATION, SWEEP_STAGE_POPULATION].sort());
  for (const cause of [PROOF_INCONCLUSIVE, PROOF_COLLECTED_NOTHING, PUSH_AUTH_REFUSED]) assert.ok(FLOW_STRANDED_CAUSES.includes(cause), cause);
});
