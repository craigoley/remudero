// A merge proves that the tests pass. The hosted pre-open gate (#23493) merged green and no build ever reached it: a person
// noticed. A record can now name the rows its new behaviour writes and the rows that show it had a chance to.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AFTER_CHECK_SCORECARD_STEP, AFTER_CHECK_VERDICT_STEP, afterCheckDueMs, afterCheckPass } from "#src/lib/after-check.js";
import { fixedClock } from "#src/lib/clock.js";
import { INBOX_DRAFT_FRAGMENT_SCHEMA, inboxDraftPrompt, type Proposal } from "#src/lib/inbox.js";
import { parseTasksFromYaml, type AfterCheckSpec, type Task } from "#src/lib/plan.js";
import { lintTask } from "#src/lib/task-linter.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MERGED = Date.parse("2026-12-10T00:00:00Z");
const iso = (ms: number): string => fixedClock(ms).iso();
type Row = Record<string, unknown>;

/** The check the hosted gate's record could have carried. */
const HOSTED: AfterCheckSpec = { step: "build.gate", has: ["hosted_outcome"], appears_when: { step: "build.gate" } };
/** One row an hour from `from` to `to`, so that no day is empty. */
const hourly = (step: string, from: number, to: number, fields: Row = {}): Row[] =>
  Array.from({ length: Math.floor((to - from) / HOUR) }, (_, i) => ({ ts: iso(from + i * HOUR + 60_000), step, ...fields }));
const beat = hourly("daemon.beat", MERGED - 8 * DAY, MERGED + 9 * DAY);

function harness(t: TestContext, ledger: Row[], check: AfterCheckSpec = HOSTED, handoff?: () => void, merged = MERGED) {
  const { dir } = writeLedger([...ledger].sort((a, b) => String(a.ts).localeCompare(String(b.ts))), { scope: t });
  const written: Row[] = [];
  const incidents: Array<{ id: string; raw: string; origin: string }> = [];
  const pass = (now: number) => afterCheckPass({
    stateDir: dir, clock: fixedClock(now),
    tasks: async () => [{ id: "W1-T1", after_check: check } as Task],
    credited: () => new Set(),
    mergeLog: async () => `\x1e${iso(merged)}\nfeat: a thing\n\nRemudero-Task: W1-T1\n\x1d\n\nsrc/lib/a.ts\n`,
    record: (step, fields) => void written.push({ step, ...fields }),
    handoff: (incident) => { handoff?.(); incidents.push(incident); },
  }).run();
  return { pass, incidents, verdicts: () => written.filter((r) => r.step === AFTER_CHECK_VERDICT_STEP), scorecard: () => written.filter((r) => r.step === AFTER_CHECK_SCORECARD_STEP).at(-1)! };
}

test("after-check: new behaviour that had its chances and never ran is handed to triage once", async (t) => {
  const box = harness(t, [...beat, ...hourly("build.gate", MERGED - 2 * DAY, MERGED + 9 * DAY)]);
  await box.pass(MERGED + 2 * DAY - 1);
  assert.deepEqual([box.verdicts().length, box.scorecard().waiting], [0, 1], "a daemon can still be on the old code");

  await box.pass(MERGED + 2 * DAY);
  const [verdict] = box.verdicts();
  assert.deepEqual([verdict!.verdict, verdict!.after, verdict!.chances, verdict!.appears_when], ["never_ran", 0, 24, { step: "build.gate" }]);
  assert.equal(box.incidents.length, 1);
  const { id, raw, origin } = box.incidents[0]!;
  assert.match(origin, /^incident#[0-9a-f]{64}$/, "the one origin shape that triage takes from a sensor");
  assert.match(id, /^after-check-[0-9a-f]{16}$/);
  assert.match(raw, /W1-T1 merged and has never run/);
  assert.match(raw, /`build\.gate` rows that carry hosted_outcome/);
  assert.match(raw, /24 `build\.gate` rows/);

  await box.pass(MERGED + 3 * DAY);
  assert.deepEqual([box.verdicts().length, box.incidents.length, box.scorecard().never_ran], [1, 1, 1], "said once");
});

test("after-check: a behaviour that ran is appeared, and hands nothing over", async (t) => {
  const box = harness(t, [...beat, ...hourly("build.gate", MERGED - 2 * DAY, MERGED + 9 * DAY), { ts: iso(MERGED + 30 * HOUR), step: "build.gate", hosted_outcome: "passed" }]);
  await box.pass(MERGED + 2 * DAY);
  assert.deepEqual([box.verdicts()[0]!.verdict, box.verdicts()[0]!.after, box.scorecard().appeared, box.incidents.length], ["appeared", 1, 1, 0]);

  const matched = harness(t, [...beat, { ts: iso(MERGED + 30 * HOUR), step: "claim.released", after: "mine" }],
    { step: "claim.released", match: { after: "mine" }, appears_when: { step: "daemon.beat", match: { kind: "none" } } });
  await matched.pass(MERGED + 2 * DAY);
  assert.equal(matched.verdicts()[0]!.verdict, "appeared", "one row is enough, however few chances there were");

  // A merge falls inside a clock hour, and so does the pass that judges it. The one row can share either hour.
  const merged = MERGED + 10 * 60_000, look = MERGED + 2 * DAY + 90 * 60_000;
  for (const at of [merged, MERGED + 20 * 60_000, look - 60_000]) {
    const edge = harness(t, [...beat, ...hourly("build.gate", MERGED - 2 * DAY, look), { ts: iso(at), step: "build.gate", hosted_outcome: "passed" }], HOSTED, undefined, merged);
    await edge.pass(look);
    assert.deepEqual([edge.verdicts()[0]!.verdict, edge.verdicts()[0]!.before, edge.verdicts()[0]!.after, edge.incidents.length], ["appeared", 0, 1, 0], iso(at));
  }
});

test("after-check: silence is never called a failure without enough chances and whole logs", async (t) => {
  const ends = async (ledger: Row[]) => {
    const box = harness(t, ledger);
    await box.pass(MERGED + 2 * DAY);
    assert.deepEqual(box.verdicts(), [], "asked again until the week is over");
    await box.pass(afterCheckDueMs(MERGED));
    assert.deepEqual([box.verdicts().length, box.incidents.length], [1, 0]);
    return [box.verdicts()[0]!.verdict, box.verdicts()[0]!.why];
  };
  assert.deepEqual(await ends([...beat, ...hourly("build.gate", MERGED + 2 * DAY, MERGED + 2 * DAY + 9 * HOUR)]), ["not_measured", "too-few-chances"], "nine chances");
  assert.deepEqual(await ends([...beat, ...hourly("build.gate", MERGED, MERGED + DAY)]), ["not_measured", "too-few-chances"], "chances before the new code was surely live do not count");
  const gap = (r: Row): boolean => { const at = Date.parse(String(r.ts)); return at < MERGED || at >= MERGED + 26 * HOUR; };
  assert.deepEqual(await ends([...beat, ...hourly("build.gate", MERGED, MERGED + 9 * DAY)].filter(gap)), ["not_measured", "logs-missing"], "a day without rows hides an answer");

  const old = harness(t, [...beat, { ts: iso(MERGED - 5 * HOUR), step: "build.gate", hosted_outcome: "passed" }, ...hourly("build.gate", MERGED, MERGED + 9 * DAY)]);
  await old.pass(MERGED + 2 * DAY);
  assert.deepEqual([old.verdicts()[0]!.verdict, old.verdicts()[0]!.why, old.incidents.length], ["not_measured", "appeared-before-merge", 0], "rows older than the merge prove nothing about it");

  const merged = MERGED + 10 * 60_000, look = MERGED + 2 * DAY + HOUR;
  for (const at of [merged - 1, MERGED + 5 * 60_000, MERGED - 6 * DAY]) {
    const edge = harness(t, [...beat, ...hourly("build.gate", MERGED, look), { ts: iso(at), step: "build.gate", hosted_outcome: "passed" }], HOSTED, undefined, merged);
    await edge.pass(look);
    assert.deepEqual([edge.verdicts()[0]!.why, edge.verdicts()[0]!.before, edge.verdicts()[0]!.after, edge.incidents.length], ["appeared-before-merge", 1, 0, 0], iso(at));
  }
});

test("after-check: an incident that could not be handed over is tried again the next day", async (t) => {
  let refuse = true;
  const box = harness(t, [...beat, ...hourly("build.gate", MERGED, MERGED + 9 * DAY)], HOSTED, () => { if (refuse) throw new Error("the queue is full"); });
  await box.pass(MERGED + 2 * DAY);
  assert.deepEqual([box.verdicts().length, box.scorecard().waiting, box.scorecard().handoff_failed], [0, 1, ["W1-T1"]]);
  refuse = false;
  await box.pass(MERGED + 3 * DAY);
  assert.deepEqual([box.verdicts().length, box.incidents.length, "handoff_failed" in box.scorecard()], [1, 1, false]);
});

test("after-check: a record says which rows should appear, and one that says it only in words is warned", () => {
  const record = (extra: string) => parseTasksFromYaml(`- id: W1-T1\n  title: "A build has a hosted gate"\n  repo: remudero\n  depends_on: []\n  type: implement\n  status: queued\n  files: [src/a.ts]\n${extra}`, "test")[0]!;
  const warnings = (task: Task) => lintTask(task).violations.filter((v) => v.check === "after-check-missing");
  assert.deepEqual(record("  after_check: {step: build.gate, has: [hosted_outcome], appears_when: {step: build.gate, match: {ok: true}}}\n").after_check,
    { step: "build.gate", has: ["hosted_outcome"], appears_when: { step: "build.gate", match: { ok: true } } });
  for (const bad of ["{step: a.b, has: []}", "{step: a.b, has: hosted}", "{step: a.b, has: ['']}", "{step: a.b, appears_when: a.c}", "{step: a.b, appears_when: {match: {a: 1}}}",
    "{step: a.b, appears_when: {step: a.c, appears_when: {step: a.d}}}", "{step: a.b, appears_when: {step: a.c, days: 2}}"]) {
    assert.throws(() => record(`  after_check: ${bad}\n`), /W1-T1: after_check takes step/, bad);
  }
  const words = "  design: |\n    AFTER-CHECK, one day after the merge: build.gate rows carry hosted_outcome.\n";
  assert.deepEqual(warnings(record(words)).map((v) => v.severity), ["warn"], "a warning never blocks a filing");
  assert.match(warnings(record(words))[0]!.message, /in words, which nothing reads.*appears_when/);
  assert.deepEqual(warnings(record(`${words}  after_check: {step: build.gate, has: [hosted_outcome], appears_when: {step: build.gate}}\n`)), []);
  assert.deepEqual(warnings(record("  design: |\n    Run the check after the merge.\n")), []);
});

test("after-check: the drafting worker is told the form, and the schema holds it", () => {
  const prompt = inboxDraftPrompt({ id: "P-1", summary: "add a gate", reframeHistory: [] } as unknown as Proposal, "- id: W1-T1\n", "run-1");
  assert.match(prompt.slice(prompt.indexOf("=== OUTPUT"), prompt.indexOf("=== EXAMPLE FRAGMENT START")), /`after_check: \{step: .*appears_when: \{step: /);
  const field = (INBOX_DRAFT_FRAGMENT_SCHEMA.items.properties as Record<string, { properties?: object }>).after_check;
  assert.deepEqual(Object.keys(field?.properties ?? {}).sort(), ["appears_when", "has", "match", "step"]);
});
