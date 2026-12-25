import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AFTER_CHECK_SCORECARD_STEP, AFTER_CHECK_SHARED_STEP, AFTER_CHECK_VERDICT_STEP, afterCheckDueMs, afterCheckPass, judgeAfterCheck, readStepHours, taskMergeTimes, type MergedRecord, type StepHours } from "#src/lib/after-check.js";
import { fixedClock } from "#src/lib/clock.js";
import { LEDGER_STEPS } from "#src/lib/ledger-steps.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { parseTasksFromYaml, type AfterCheckSpec, type Task } from "#src/lib/plan.js";
import { lintTask } from "#src/lib/task-linter.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MERGED = Date.parse("2026-12-10T00:00:00Z");
const DUE = afterCheckDueMs(MERGED);
const iso = (ms: number): string => fixedClock(ms).iso();
type Row = Record<string, unknown>;

/** `before` rows spread over the 7 days before the merge, and `after` rows over the 7 days that start 12 hours after it. */
function rows(step: string, before: number, after: number, fields: Row = {}, merged = MERGED): Row[] {
  const spread = (from: number, n: number): Row[] => Array.from({ length: n }, (_, i) => ({ ts: iso(from + Math.floor(((i + 0.5) * 7 * DAY) / n)), step, ...fields }));
  return [...spread(merged - 7 * DAY, before), ...spread(merged + 12 * HOUR, after)];
}
/** Steps of a similar size to compare with; the first `falling` of them fall as far as the named step. */
const others = (falling = 0, n = 24, merged = MERGED): Row[] => Array.from({ length: n }, (_, i) => rows(`other.step_${i}`, 20, i < falling ? 1 : 20, {}, merged)).flat();
const inOrder = (all: Row[]): Row[] => [...all].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

/** One daily pass over a made-up ledger, records and merges. */
function harness(t: TestContext, ledger: Row[], checks: Record<string, AfterCheckSpec | undefined>, opts: { merges?: Record<string, string>; credited?: string[]; tasks?: () => Promise<Task[]>; cuts?: number[] } = {}) {
  const all = inOrder(ledger);
  const cuts = opts.cuts ?? [];
  // Each rotation also carries the newest rows of the file before it, as the real one does.
  const rotations = cuts.map((cut, i) => ({ at: iso(cut), gz: i % 2 === 0, rows: all.filter((r) => Date.parse(String(r.ts)) <= cut && Date.parse(String(r.ts)) > (cuts[i - 1] ?? -Infinity) - 2 * DAY) }));
  const live = all.filter((r) => Date.parse(String(r.ts)) > (cuts.at(-1) ?? -Infinity) - 2 * DAY);
  const { dir } = writeLedger(live, { scope: t, rotations });
  const written: Row[] = [];
  const merges: Record<string, string> = opts.merges ?? Object.fromEntries(Object.keys(checks).map((id) => [id, iso(MERGED)]));
  const at = (now: number) => afterCheckPass({
    stateDir: dir, clock: fixedClock(now),
    tasks: opts.tasks ?? (async () => Object.entries(checks).map(([id, after_check]) => ({ id, ...(after_check === undefined ? {} : { after_check }) }) as Task)),
    credited: () => new Set(opts.credited ?? []),
    mergeLog: async () => Object.entries(merges).map(([id, when]) => `\x1e${when}\nfix: a thing\n\nRemudero-Task: ${id}\n\x1d\n\nsrc/lib/a.ts\n`).join(""),
    record: (step, fields) => void written.push({ step, ...fields }),
    handoff: () => { throw new Error("a check for a rarer failure hands nothing over"); },
  });
  return { dir, at, written, merges, verdicts: () => written.filter((r) => r.step === AFTER_CHECK_VERDICT_STEP), scorecard: () => written.filter((r) => r.step === AFTER_CHECK_SCORECARD_STEP).at(-1)! };
}

const byStep = (all: Row[]): StepHours => {
  const steps = new Map<string, Map<number, number>>();
  for (const row of all) {
    const hour = Math.floor(Date.parse(String(row.ts)) / HOUR);
    const held = steps.get(String(row.step)) ?? new Map<number, number>();
    steps.set(String(row.step), held.set(hour, (held.get(hour) ?? 0) + 1));
  }
  return { steps, matched: new Map(), appeared: new Map(), unread: [] };
};
const merged = (id: string, step = "build.refused", mergedMs: number | undefined = MERGED): MergedRecord => ({ id, mergedMs, check: { step } });

test("W1-T18047 criterion 1: a merged record with an after_check gets one verdict row after seven full days", async (t) => {
  const box = harness(t, [...rows("build.refused", 40, 4, { reason: "stale" }), ...rows("build.refused", 30, 30, { reason: "other" }), ...others()],
    { "W1-T1": { step: "build.refused", match: { reason: "stale" } }, "W1-T2": { step: "other.step_3" } },
    { cuts: [MERGED - 3 * DAY, MERGED + 2 * DAY, MERGED + 5 * DAY] });

  await box.at(DUE - 1).run();
  assert.deepEqual(box.verdicts(), [], "the second window is not complete");
  assert.equal(box.scorecard().waiting, 2);

  await box.at(DUE + DAY).run();
  assert.equal(box.verdicts().length, 2);
  const [first, second] = box.verdicts();
  assert.deepEqual({ ...first, compared: undefined }, { step: AFTER_CHECK_VERDICT_STEP, checked_task: "W1-T1", checked_step: "build.refused", match: { reason: "stale" },
    merged_at: iso(MERGED), verdict: "fell", before: 40, after: 4, compared: undefined, fell_as_far: 0, shared_with: [] }, "rows that rotation carried forward count once");
  assert.equal(second!.verdict, "did_not_fall");
  assert.deepEqual([second!.before, second!.after], [20, 20]);
  assert.deepEqual(readdirSync(box.dir).filter((f) => f === "after-checks.json"), ["after-checks.json"]);

  const again = box.at(DUE + 2 * DAY);
  await again.run();
  assert.equal(box.verdicts().length, 2, "each record is judged once");
  assert.equal(again.due(), false);
  const rowsSoFar = box.written.length;
  await again.run();
  assert.equal(box.written.length, rowsSoFar, "a second pass on the same day writes nothing");
});

test("W1-T18047 criterion 2: a fall that other steps of its size share is not called fell", () => {
  const judge = (falling: number, after = 2) => judgeAfterCheck(merged("W1-T1"), [], byStep([...rows("build.refused", 20, after), ...others(falling), ...rows("huge.step", 900, 9), ...rows("tiny.step", 3, 0)]));
  assert.deepEqual(judge(2), { verdict: "fell", before: 20, after: 2, compared: 24, fell_as_far: 2, shared_with: [] }, "steps of another size are not compared");
  assert.deepEqual([judge(3).verdict, judge(3).fell_as_far], ["did_not_fall", 3], "3 of 24 is more than one in ten");
  assert.equal(judge(0, 10).verdict, "fell", "exactly half");
  assert.equal(judge(0, 11).verdict, "did_not_fall", "less than a halving, though nothing else fell");
});

test("W1-T18047 criterion 3: every gap in the evidence is not measured, with its reason", async (t) => {
  const why = (all: Row[], record: Parameters<typeof judgeAfterCheck>[0] = merged("W1-T1")) => {
    const { verdict, why: reason } = judgeAfterCheck(record, [], byStep(all));
    assert.equal(verdict, "not_measured");
    return reason;
  };
  assert.equal(why([...rows("build.refused", 9, 0), ...others()]), "too-few-rows-before");
  assert.equal(why([...rows("build.refused", 20, 0), ...others(0, 19)]), "too-few-steps-to-compare");
  assert.equal(why(others(), { id: "W1-T1", mergedMs: undefined, check: { step: "build.refused" } }), "no-merge-time");
  assert.equal(why([...rows("build.refused", 20, 2), ...others()], { id: "W1-T4", mergedMs: MERGED, check: undefined }), "no-step-named");
  const day = MERGED + 3 * DAY + 12 * HOUR;
  assert.equal(why([...rows("build.refused", 20, 2), ...others()].filter(({ ts }) => Date.parse(String(ts)) < day || Date.parse(String(ts)) >= day + DAY)), "logs-missing");

  const checks = { "W1-T1": { step: "build.refused" }, "W1-T2": { step: "build.refused" }, "W1-T3": { step: "build.refused" }, "W1-T4": undefined };
  const box = harness(t, [...rows("build.refused", 20, 2), ...others()], checks, { credited: ["W1-T2"], cuts: [MERGED - DAY],
    merges: { "W1-T1": iso(MERGED), "W1-T3": iso(MERGED - 60 * DAY), "W1-T4": iso(MERGED) } });
  const archive = readdirSync(box.dir).find((f) => f.endsWith(".gz"))!;
  writeFileSync(join(box.dir, archive), "not gzip");
  await box.at(DUE).run();
  assert.deepEqual(box.verdicts().map((v) => [v.checked_task, v.verdict, v.why]), [
    ["W1-T1", "not_measured", "logs-missing"], ["W1-T2", "not_measured", "no-merge-time"], ["W1-T3", "not_measured", "windows-too-old"],
  ], "a record that names no step has no counts to put in a row of its own; the scorecard says that it is not measured, and why");
  assert.deepEqual([box.scorecard().unnamed, box.scorecard().not_measured, box.scorecard().not_measured_why], [1, 2, { "logs-missing": 1, "no-step-named": 1 }]);

  const failing = harness(t, [], {}, { tasks: async () => { throw new Error("the ops catalog could not be read"); } });
  const pass = failing.at(DUE);
  await pass.run();
  assert.deepEqual(failing.written, [{ step: AFTER_CHECK_SCORECARD_STEP, day: iso(DUE).slice(0, 10), window_days: 30, error: "the ops catalog could not be read" }]);
  assert.equal(pass.due(), false, "a failing pass is tried again tomorrow, not at once");
});

test("W1-T18047 criterion 4: two fixes aimed at one step share the verdict", async (t) => {
  const checks = { "W1-T1": { step: "build.refused" }, "W1-T2": { step: "build.refused" }, "W1-T3": { step: "other.step_0" } };
  const box = harness(t, [...rows("build.refused", 20, 1), ...others()], checks, { merges: { "W1-T1": iso(MERGED), "W1-T2": iso(MERGED - DAY), "W1-T3": iso(MERGED) } });
  await box.at(DUE).run();
  assert.deepEqual(box.verdicts().map((v) => [v.checked_task, v.shared_with]), [["W1-T1", ["W1-T2"]], ["W1-T2", ["W1-T1"]], ["W1-T3", []]]);
  assert.equal(box.scorecard().fell, 0, "neither is counted as its own success");
  assert.equal(box.scorecard().fell_shared, box.verdicts().filter((v) => v.verdict === "fell").length);
  assert.ok(Number(box.scorecard().fell_shared) > 0);
  assert.equal(box.verdicts()[0]!.compared, 23, "a step that another record aims at is no comparison");
  assert.deepEqual(judgeAfterCheck(merged("W1-T1"), [merged("W1-T9", "build.refused", MERGED - 40 * DAY)], byStep(others())).shared_with, [], "windows that do not overlap");

  // The second fix is merged after the first was judged alone, and its window before the merge still reaches into the first one's.
  const later = MERGED + 8 * DAY;
  const pair = harness(t, [...rows("build.refused", 20, 1), ...others()], { "W1-T1": { step: "build.refused" }, "W1-T2": { step: "build.refused" }, "W1-T3": { step: "other.step_0" } },
    { merges: { "W1-T1": iso(MERGED), "W1-T3": iso(MERGED) } });
  await pair.at(DUE).run();
  assert.deepEqual([pair.scorecard().fell, pair.scorecard().fell_shared], [1, 0]);
  pair.merges["W1-T2"] = iso(later);
  await pair.at(later + DAY).run();
  const shared = () => pair.written.filter((r) => r.step === AFTER_CHECK_SHARED_STEP);
  assert.deepEqual(shared(), [{ step: AFTER_CHECK_SHARED_STEP, checked_task: "W1-T1", checked_step: "build.refused", verdict: "fell", shared_with: ["W1-T2"] }]);
  assert.deepEqual([pair.scorecard().fell, pair.scorecard().fell_shared], [0, 1], "the first is no longer credited alone");
  await pair.at(afterCheckDueMs(later)).run();
  assert.deepEqual(pair.verdicts().map((v) => [v.checked_task, v.shared_with]), [["W1-T1", []], ["W1-T3", []], ["W1-T2", ["W1-T1"]]]);
  assert.equal(shared().length, 1, "said once");
});

test("W1-T18047 criterion 5: a missing after_check warns and a malformed one is refused", () => {
  const record = (extra: string, title = "Builds stop writing judge_shadow.skipped rows") =>
    parseTasksFromYaml(`- id: W1-T1\n  title: "${title}"\n  repo: remudero\n  depends_on: []\n  type: implement\n  status: queued\n  files: [src/a.ts]\n${extra}`, "test")[0]!;
  const warnings = (task: Task) => lintTask(task).violations.filter((v) => v.check === "after-check-missing");
  assert.deepEqual(warnings(record("")).map((v) => v.severity), ["warn"]);
  assert.match(warnings(record(""))[0]!.message, /judge_shadow\.skipped/);
  assert.deepEqual(warnings(record("  after_check: {step: judge_shadow.skipped}\n")), []);
  assert.deepEqual(warnings(record("", "Builds stop failing")), []);
  const unread = LEDGER_STEPS.map((row) => row.step).filter((step) => step.includes(".") && warnings(record("", `Builds stop writing ${step} rows`)).length !== 1);
  assert.deepEqual(unread, [], "every dotted step the registry holds is read in a title");
  for (const title of ["Split src/lib/sweep.ts in two", "The rows of sweep.ts are counted", "app.remudero.com answers", "Move to 5.6", "e.g. this one"]) {
    assert.deepEqual(warnings(record("", title)), [], title);
  }
  assert.deepEqual(warnings({ ...record(""), title: undefined } as unknown as Task), [], "a record without a title is linted, not a crash");
  assert.equal("after_check" in record(""), false, "a record without the field reads exactly as before");
  assert.deepEqual(record("  after_check: {step: judge_shadow.skipped, match: {reason: stale, n: 2, ok: false}}\n").after_check, { step: "judge_shadow.skipped", match: { reason: "stale", n: 2, ok: false } });
  for (const bad of ["{step: ''}", "{}", "judge_shadow.skipped", "null", "[judge_shadow.skipped]", "{step: judge_shadow.skipped, window: 7}", "{step: judge_shadow.skipped, match: {}}", "{step: judge_shadow.skipped, match: stale}", "{step: judge_shadow.skipped, match: {reason: [a]}}"]) {
    assert.throws(() => record(`  after_check: ${bad}\n`), /W1-T1: after_check takes step/, bad);
  }
});

test("W1-T18047 criterion 7: a step that did not fall changes no task", async (t) => {
  const task = Object.freeze({ id: "W1-T1", after_check: Object.freeze({ step: "build.refused" }) }) as unknown as Task;
  const box = harness(t, [...rows("build.refused", 20, 20), ...others()], {}, { tasks: async () => [task], merges: { "W1-T1": iso(MERGED) } });
  const ledger = readFileSync(join(box.dir, LEDGER_FILENAME), "utf8");
  await box.at(DUE).run();
  assert.deepEqual(box.written.map((r) => r.step), [AFTER_CHECK_VERDICT_STEP, AFTER_CHECK_SCORECARD_STEP], "two rows are all it asks for");
  assert.equal(box.verdicts()[0]!.verdict, "did_not_fall");
  assert.equal(readFileSync(join(box.dir, LEDGER_FILENAME), "utf8"), ledger);
  assert.equal(existsSync(join(box.dir, "merge-credit.json")), false);
});

test("the counts read archives once, and merge times skip commits that only file a plan record", async (t) => {
  const { dir } = harness(t, [...rows("build.refused", 20, 2), ...others()], {}, { cuts: [MERGED, MERGED + 4 * DAY] });
  const since = MERGED - 7 * DAY;
  const first = await readStepHours(dir, since, []);
  assert.deepEqual(await readStepHours(dir, since, []), first, "the kept counts say the same");
  const log = "\x1e2026-12-11T00:00:00Z\nplan: amend\n\nRemudero-Task: W1-T1\n\x1d\n\n\"plan/tasks.d/a.yaml\"\n" +
    "\x1e2026-12-10T00:00:00Z\nfix\n\nRemudero-Task: W1-T1\n\x1d\n\nsrc/a.ts\nplan/x.yaml\n\x1e2026-12-09T00:00:00Z\nfix\n\nRemudero-Task: W1-T1\n\x1d\n\nsrc/a.ts\n";
  assert.deepEqual([...taskMergeTimes(log)], [["W1-T1", "2026-12-09T00:00:00Z"]]);
});
