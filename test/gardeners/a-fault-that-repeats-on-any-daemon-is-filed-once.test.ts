// W1-T18568: a fault that repeats without progress on any daemon is noticed and filed once per cause. The tests answer the
// `repeats` log request from a real ledger, carry it over an in-memory GitHub, and drive the scout's own pass over the rows.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import type { GardenCheckout, GardenerDeps } from "#src/lib/gardener.js";
import { createLogRequestPass, LOG_REQUEST_BRANCH, LOG_REQUEST_POLL_MS, LOG_REQUEST_START_BYTES } from "#src/lib/log-request-answers.js";
import { logRequestGuide, parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { SUCCESS_VERDICTS } from "#src/lib/repo-dashboard-route.js";
import { scoutGardenSpec } from "#src/lib/scout-gardener.js";
import { dueRepeatRequests, exchangeRepeats, liveRepeatPorts, readRepeatAnswer, repeatFaults, REPEATS_EXCHANGE_FAILED_STEP, REPEATS_READ_STEP, type RepeatPorts } from "#src/lib/scout-repeats.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-23T13:00:00Z");
const DAY = 24 * 3_600_000;
const at = (hour: number, minute = 0): string => new Date(Date.UTC(2026, 11, 23, hour, minute)).toISOString();
const times = (n: number, row: Row): Row[] => Array.from({ length: n }, (_, i) => ({ ts: at(1, i), run_id: `r-${i}`, ...row }));

const NO_REPRODUCTION = { step: "fix.done", fix_outcome: "NEEDS_REPRODUCTION", subtype: "success", pr_number: 112 };
const GAVE_WAY = { step: "verdict", verdict: "handed_off", reason: "freshness_yield" };
/** One product's day: what stopped without progress, and the ordinary ends beside it. */
const PRODUCT: Row[] = [
  ...times(6, NO_REPRODUCTION),
  ...times(4, { ...NO_REPRODUCTION, pr_number: 113 }),
  ...times(9, { step: "fix.done", fix_outcome: "FIXED", subtype: "success", pr_number: 114 }),
  ...times(5, { step: "fix.done", fix_outcome: "NOT_LANDED", subtype: "commit_refused", pr_number: 115 }),
  ...times(4, { ...GAVE_WAY, task_id: "SITE-T1" }),
  { ts: at(2), ...GAVE_WAY, task_id: "SITE-T2" },
  ...["SITE-T3", "SITE-T4", "SITE-T5"].map((task_id, i) => ({ ts: at(3, i), step: "verdict", verdict: "failed", task_id, reason: `openPullRequestChecked: ${task_id} proof did not pass (unit test: title ${i})` })),
  ...times(2, { step: "dispatch_hold.release", outcome: "refused", hold_task: "W1-T5", reason: "the plan preflight refused it" }),
  ...[...SUCCESS_VERDICTS].flatMap((verdict, i) => times(6, { step: "verdict", verdict, task_id: `SITE-T${10 + i}` })),
  ...times(8, { step: "dispatch_hold.release", outcome: "waiting", hold_task: "W1-T6" }),
];

async function answerFrom(t: TestContext, rows: Row[], request: string): Promise<string> {
  const parsed = parseLogRequest(request);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const [answer] = await answerLogRequests(writeLedger(rows, { scope: t }).dir, [parsed.request]);
  return renderLogAnswer("x", request, answer!, at(13));
}
const REQUEST = JSON.stringify({ instance: "site", form: "repeats", since: at(0), until: at(12) });

test("W1-T18568: a repeats request counts how often one task or pull request ended the same way without success", async (t) => {
  const read = readRepeatAnswer(await answerFrom(t, PRODUCT, REQUEST))!;
  assert.deepEqual(read.endings.map((e) => [e.step, e.ending, e.rows, e.subjects, e.most, e.subject]), [
    ["fix.done", "NEEDS_REPRODUCTION", 10, 2, 6, "112"],
    ["fix.done", "commit_refused", 5, 1, 5, "115"],
    ["verdict", "handed_off: freshness_yield", 5, 2, 4, "SITE-T1"],
    ["dispatch_hold.release", "refused", 2, 1, 2, "W1-T5"],
    ["verdict", "failed: openPullRequestChecked: <task> proof did not pass", 3, 3, 1, "SITE-T3"],
  ], "a success is no ending, and one cause is not split by the task or the proof its reason names");
  assert.deepEqual(read.ends, { verdict: 26, "fix.done": 24, "dispatch_hold.release": 10 });
  assert.equal(read.incomplete, false);
  assert.equal(readRepeatAnswer("# No answer to x\n"), undefined);
  const refused = parseLogRequest(JSON.stringify({ instance: "site", form: "repeats", since: at(0), steps: ["verdict"] }));
  assert.match(refused.ok ? "" : refused.why, /the repeats form has no field "steps"/);
  assert.match(logRequestGuide(), /\| repeats \|/);
});

test("W1-T18568: a reason class too rare to print is counted, not shown", async (t) => {
  const page = await answerFrom(t, [{ ts: at(1), step: "verdict", verdict: "failed", task_id: "SITE-T9", reason: "a private sentence" },
    { ts: at(2), step: "verdict", verdict: "blocked", task_id: "SITE-T9" }, { ts: at(3), step: "verdict", task_id: "SITE-T9" }], REQUEST);
  assert.doesNotMatch(page, /private sentence/);
  assert.match(page, /too rare to print: 1$/m);
  assert.deepEqual(readRepeatAnswer(page)!.endings.map((e) => e.ending), ["blocked"]);
});

function world(instances: string[] = ["core", "site"]) {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: LOG_REQUEST_BRANCH });
  const clock = { ms: NOW };
  const rows: Row[] = [];
  const ports: RepeatPorts = { destination: () => ({ owner: "acme", repo: "remudero-ops" }), api: gh.api, instances: () => instances,
    log: (step, extra) => { rows.push({ step, ts: new Date(clock.ms).toISOString(), ...extra }); }, clock: clockFromMillisFn(() => clock.ms) };
  const daemon = (name: string, ledgerDir: string) => {
    const pass = createLogRequestPass({ destination: ports.destination, api: gh.api, instance: [name], primary: name === "core", headroom: () => LOG_REQUEST_START_BYTES,
      run: async (texts) => ({ outcome: "answered", answers: await answerLogRequests(ledgerDir, texts.map((text) => { const p = parseLogRequest(text); assert.ok(p.ok); return p.request; })) }),
      log: () => {}, clock: ports.clock });
    return async () => { clock.ms += LOG_REQUEST_POLL_MS; return pass(); };
  };
  const recorded = () => new Set(rows.map((r) => String(r.request)));
  return { gh, clock, rows, ports, daemon, recorded };
}

test("W1-T18568: the scout asks every daemon about the finished day and the running one, and records each answer once", async (t) => {
  assert.deepEqual([...dueRepeatRequests(NOW, ["core", "site"]).keys()],
    ["repeats-20261222-24-core", "repeats-20261222-24-site", "repeats-20261223-12-core", "repeats-20261223-12-site"]);
  assert.deepEqual([...dueRepeatRequests(Date.parse("2026-12-23T05:59:00Z"), ["core"]).keys()], ["repeats-20261222-24-core"]);
  assert.deepEqual(JSON.parse(dueRepeatRequests(NOW, ["core"]).get("repeats-20261223-12-core")!),
    { instance: "core", form: "repeats", since: "2026-12-23T00:00:00.000Z", until: "2026-12-23T12:00:00.000Z" });

  const w = world();
  await exchangeRepeats(w.ports, w.recorded());
  assert.equal(w.gh.refs.has(LOG_REQUEST_BRANCH), false, "the scout never creates the branch");
  const core = w.daemon("core", writeLedger(times(3, NO_REPRODUCTION), { scope: t }).dir);
  const site = w.daemon("site", writeLedger(PRODUCT, { scope: t }).dir);
  await core();
  await exchangeRepeats(w.ports, w.recorded());
  await exchangeRepeats(w.ports, w.recorded());
  assert.equal(w.gh.calls.filter(({ args }) => args.includes("PATCH")).length, 1, "what was asked is not asked again");
  await core();
  await site();
  await exchangeRepeats(w.ports, w.recorded());
  await exchangeRepeats(w.ports, w.recorded());
  assert.deepEqual(w.rows.map((r) => [r.step, r.request, r.day, r.through_hour, r.instance, r.answered]).sort(), [
    [REPEATS_READ_STEP, "repeats-20261222-24-core", "2026-12-22", 24, "core", true], [REPEATS_READ_STEP, "repeats-20261222-24-site", "2026-12-22", 24, "site", true],
    [REPEATS_READ_STEP, "repeats-20261223-12-core", "2026-12-23", 12, "core", true], [REPEATS_READ_STEP, "repeats-20261223-12-site", "2026-12-23", 12, "site", true],
  ]);
  const faults = repeatFaults(w.rows);
  assert.deepEqual(faults.map((f) => f.cause), ["repeat.fix-done.needs-reproduction", "repeat.fix-done.commit-refused", "repeat.dispatch-hold-release.refused"]);
  assert.deepEqual(faults[0]!.days.map((d) => [d.instance, d.rows, d.ends, d.most, d.subject]), [["site", 10, 24, 6, "112"], ["core", 3, 3, 3, "112"]],
    "a daemon under the limit is shown beside the one over it");
  assert.deepEqual(faults[1]!.days.map((d) => [d.instance, d.rows, d.ends]), [["site", 5, 24], ["core", 0, 3]], "and so is one with none");
});

test("W1-T18568: a daemon that never answers and a GitHub that fails leave one row and no throw", async () => {
  const w = world(["core", "gone"]);
  await w.daemon("core", "/nowhere")();
  await exchangeRepeats({ ...w.ports, instances: () => ["gone"] }, w.recorded());
  const core = w.daemon("core", "/nowhere");
  await core();
  w.clock.ms += 61 * 60_000;
  await core();
  await exchangeRepeats({ ...w.ports, instances: () => ["gone"] }, w.recorded());
  assert.deepEqual(w.rows.map((r) => [r.instance, r.answered]), [["gone", false], ["gone", false]]);
  assert.deepEqual(repeatFaults(w.rows), []);
  w.rows.length = 0;
  await exchangeRepeats({ ...w.ports, api: async () => { throw new Error("HTTP 502"); } }, new Set());
  assert.deepEqual(w.rows.map((r) => [r.step, r.error]), [[REPEATS_EXCHANGE_FAILED_STEP, "HTTP 502"]]);
  w.rows.length = 0;
  await exchangeRepeats({ ...w.ports, destination: () => ({ off: "none named" }) }, new Set());
  assert.deepEqual(w.rows, []);
});

test("W1-T18568: the live ports ask the instances the registry names, and nobody without a private repository", (t) => {
  const { dir } = writeLedger([], { scope: t });
  const ports = liveRepeatPorts({ stateDir: dir, owner: "acme", repo: "engine", gh: async () => ({}), clock: clockFromMillisFn(() => NOW), log: () => {},
    registry: () => "instances:\n  core:\n    repo: engine\n  site:\n    repo: site\n" });
  assert.deepEqual(ports.instances(), ["core", "site"]);
  assert.ok("off" in ports.destination());
});

const task = (id: string, fields: Partial<Task>): Task => ({ id, title: `task ${id}`, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low",
  status: "queued", attempts: 0, files: ["src/a.ts"], priority: 3, ...fields });
const answerRow = (instance: string, most: number, ts = at(12, 5), day = "2026-12-23"): Row => ({ step: REPEATS_READ_STEP, ts, request: `repeats-${day}-${instance}`, day, through_hour: 12, instance,
  answered: true, ends: { "fix.done": 20 }, endings: most === 0 ? [] : [{ step: "fix.done", ending: "NEEDS_REPRODUCTION", rows: most + 1, subjects: 2, most, subject: "112" }] });
const CAUSE = "repeat.fix-done.needs-reproduction";

function scout(o: { rows: Row[]; open?: Task[]; all?: Task[]; merged?: Record<string, number>; repeats?: RepeatPorts }) {
  const deps: GardenerDeps = { repoRoot: "/unused", stateDir: "/unused", clock: clockFromMillisFn(() => NOW), log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } };
  let next = 9000;
  return scoutGardenSpec(deps, {
    ledger: (since, steps) => o.rows.filter((r) => (steps === undefined || steps.includes(r.step as string)) && String(r.ts) >= since),
    plan: () => ({ open: o.open ?? [], all: o.all ?? o.open ?? [], shards: new Map() }), mergedTasks: () => new Map(Object.entries(o.merged ?? {})), mergedLastDay: () => 5,
    pricedSteps: () => new Set(), fileExists: () => false, mintTaskId: () => `W1-T${++next}`, ...(o.repeats ? { repeats: o.repeats } : {}),
  });
}

test("W1-T18568: a repeated ending is filed once with every daemon's count, and one below its limit is not", (t) => {
  const repo = gitRepo({ scope: t, kind: "scout-repeats" });
  const root = repo.dir;
  mkdirSync(join(root, "src/lib"), { recursive: true });
  writeFileSync(join(root, "src/lib/reader.ts"), 'export const lost = (row: { fix_outcome?: string }) => row.fix_outcome === "NEEDS_REPRODUCTION" || row.fix_outcome !== "NEEDS_REPRODUCTION";\n');
  writeFileSync(join(root, "src/lib/writer.ts"), 'log("fix.done", { step: "NEEDS_REPRODUCTION" });\n');
  repo.git("add", "-A");

  const quiet = scout({ rows: [answerRow("site", 4), answerRow("core", 0)] }).inventory();
  assert.deepEqual([quiet.symptoms, quiet.repeats], [[], []]);

  const spec = scout({ rows: [answerRow("site", 7), answerRow("wreck", 12), answerRow("core", 0)] });
  const inv = spec.inventory();
  assert.deepEqual(inv.selected.map((s) => [s.step, s.total]), [[CAUSE, 21]], "two products, one cause");
  const landed = spec.apply({ root, branch: "scout-1" } as unknown as GardenCheckout, { actions: spec.candidates(inv, () => 0), acting: ["file-uncovered-symptom"] }, {});
  assert.equal(landed!.paths.length, 1);
  const text = readFileSync(join(root, landed!.paths[0]!), "utf8");
  const filed = loadPlanFromYaml(text, "filed.yaml").tasks[0]!;
  assert.equal(filed.origin, `scout:${CAUSE}`);
  assert.equal(filed.verify, "human");
  assert.equal(filed.files![0], "src/lib/writer.ts", "the file that writes the ending comes first");
  assert.match(filed.rationale!.replace(/\s+/g, " "), /2026-12-23: wreck 13 of 20 ends, at most 12 for one \(112\); site 8 of 20 ends, at most 7 for one \(112\); core 0 of 20 ends\./);
  assert.doesNotMatch(`${filed.title}${JSON.stringify(filed.acceptance)}`, /wreck|site|112/, "what a public pull request quotes names no product");

  const names = ["core", "site", "console", "ops", "arcade", "wreck", "ask", "words"];
  const week = ["17", "18", "19", "20", "21", "22", "23"].map((d) => `2026-12-${d}`);
  const long = scout({ rows: week.flatMap((day) => names.map((name) => answerRow(name, name === "site" ? 7 : 0, `${day}T12:05:00.000Z`, day))) });
  const wide = long.apply({ root, branch: "scout-2" } as unknown as GardenCheckout, { actions: long.candidates(long.inventory(), () => 0), acting: ["file-uncovered-symptom"] }, {});
  const said = loadPlanFromYaml(readFileSync(join(root, wide!.paths[0]!), "utf8"), "wide.yaml").tasks[0]!.rationale!.replace(/\s+/g, " ");
  for (const day of week) {
    const line = said.slice(said.indexOf(`${day}: `)).split(".")[0]!;
    assert.deepEqual(names.filter((name) => !line.includes(`${name} ${name === "site" ? 8 : 0} of 20 ends`)), [], `${day} names every daemon`);
  }

  const again = scout({ rows: [answerRow("site", 7)], open: [filed] }).inventory();
  assert.deepEqual([again.selected, again.repeats], [[], [{ cause: CAUSE, covered_by: [filed.id] }]]);
});

test("W1-T18568: a task that names the ending covers it while it is open and for a week after its merge", () => {
  const rows = [answerRow("site", 7)];
  const byHand = task("W1-T1", { rationale: "OBSERVED: rounds end NEEDS_REPRODUCTION\n    on products." });
  const covered = (o: Parameters<typeof scout>[0]) => scout(o).inventory().repeats[0]!.covered_by;
  assert.deepEqual(covered({ rows, open: [byHand] }), ["W1-T1"]);
  assert.deepEqual(covered({ rows, all: [byHand], merged: { "W1-T1": NOW - 2 * DAY } }), ["W1-T1"]);
  assert.deepEqual(covered({ rows, all: [byHand], merged: { "W1-T1": NOW - 8 * DAY } }), [], "a fix that merged and did not end it is no cover");
});

test("W1-T18568: a filing is credited when its repeated ending stops", () => {
  const merged = NOW - 10 * DAY;
  const day = (offset: number): Row => { const ts = new Date(merged + offset * DAY).toISOString(); return answerRow("site", 7, ts, ts.slice(0, 10)); };
  const filed = task("W1-T2", { origin: `scout:${CAUSE}`, status: "done" as Task["status"] });
  const verdict = (rows: Row[]) => scout({ rows, all: [filed], merged: { "W1-T2": merged } }).inventory().tracked[0];
  assert.deepEqual(verdict([day(-3), day(-2), day(1)]), { step: CAUSE, task: "W1-T2", verdict: "credit", before: 2, after: 1 });
  assert.equal(verdict([day(-2), day(1), day(2)])!.verdict, "debit");
});

test("W1-T18568: the scout's own pass asks the daemons before it reads its inventory", async () => {
  const w = world(["core"]);
  await w.daemon("core", "/nowhere")();
  const spec = scout({ rows: w.rows, repeats: w.ports });
  await spec.inventoryAsync!();
  assert.ok(w.gh.file("requests/repeats-20261223-12-core.json"));
  const card = scout({ rows: [answerRow("site", 7)] });
  assert.deepEqual((card.scorecard!(card.inventory(), {} as never) as Row).repeats, [{ cause: CAUSE, covered_by: [] }]);
  assert.equal("repeats" in (spec.scorecard!(spec.inventory(), {} as never) as Row), false);
});

const slice = (instance: string, day: string, hour: number, rows: number, ends: number, over: Row = {}): Row => ({ ...answerRow(instance, 0, `${day}T18:05:00.000Z`, day),
  request: `repeats-${day}-${hour}-${instance}`, through_hour: hour, ends: { "fix.done": ends }, endings: rows === 0 ? [] : [{ step: "fix.done", ending: "NEEDS_REPRODUCTION", rows, subjects: 1, most: rows, subject: "112" }], ...over });
const judged = (rows: Row[]) => { const inv = scout({ rows }).inventory(); return [inv.selected.map((s) => s.step), inv.repeats.map((r) => r.held)]; };

test("W1-T18742: a repeated fault that has stopped is not filed", () => {
  const night = slice("site", "2026-12-23", 6, 7, 9);
  assert.deepEqual(judged([night, slice("site", "2026-12-23", 12, 9, 14)]), [[CAUSE], [undefined]], "still going");
  assert.deepEqual(judged([night, slice("site", "2026-12-23", 12, 7, 14)]), [[], ["stopped"]], "the day's count is high, but nothing was added");
  assert.deepEqual(judged([slice("site", "2026-12-22", 24, 7, 9), slice("site", "2026-12-23", 6, 0, 5)]), [[], ["stopped"]], "it ended with the day before");
  assert.deepEqual(judged([slice("site", "2026-12-23", 18, 7, 9)]), [[], ["no-newer-ends"]], "a stretch of 18 hours may hold a fault that ended early in it");
  assert.deepEqual(judged([night, slice("site", "2026-12-23", 12, 7, 14), slice("wreck", "2026-12-23", 12, 6, 8)]), [[CAUSE], [undefined]], "one daemon where it goes on is enough");
  assert.deepEqual(judged([night, slice("site", "2026-12-23", 12, 7, 14), slice("wreck", "2026-12-23", 12, 2, 8)]), [[], ["stopped"]], "a few below the limit elsewhere are not");
});

test("W1-T18742: a daemon without newer work leaves its fault waiting, not stopped", () => {
  const night = slice("site", "2026-12-23", 6, 7, 9);
  assert.deepEqual(judged([night, slice("site", "2026-12-23", 12, 7, 9)]), [[], ["no-newer-ends"]], "parked since");
  assert.deepEqual(judged([slice("site", "2026-12-22", 24, 7, 9), slice("site", "2026-12-23", 6, 0, 0)]), [[], ["no-newer-ends"]], "idle overnight");
  assert.deepEqual(judged([night, slice("site", "2026-12-23", 12, 7, 9), slice("site", "2026-12-23", 18, 8, 11)]), [[CAUSE], [undefined]], "it is filed once the daemon works again and it is still there");
  assert.deepEqual(judged([night, slice("site", "2026-12-23", 12, 7, 9), slice("wreck", "2026-12-23", 6, 7, 9), slice("wreck", "2026-12-23", 12, 7, 14)]), [[], ["no-newer-ends"]], "stopped on one daemon, unknown on the other");
});

test("W1-T18742: a task covers a one-word ending only when it names the step too", () => {
  const rows = [slice("core", "2026-12-23", 12, 0, 0, { ends: { "dispatch_hold.release": 9 }, endings: [{ step: "dispatch_hold.release", ending: "refused", rows: 2, subjects: 1, most: 2, subject: "W1-T5" }] })];
  const covered = (rationale: string) => scout({ rows, open: [task("W1-T1", { rationale })] }).inventory().repeats.map((r) => r.covered_by);
  assert.deepEqual(covered("A push was refused."), [[]]);
  assert.deepEqual(covered("dispatch_hold.release ends refused twice a day."), [["W1-T1"]]);
});

/** `n` rows of an error step, spread over the first `hours` hours of the day. */
const spread = (n: number, hours: number, row: Row): Row[] => Array.from({ length: n }, (_, i) => ({ ts: at(i % hours, Math.floor(i / hours) % 60), run_id: `e-${i}`, ...row }));
const NOT_FILED = { step: "escalation.not_filed", task_id: "HARNESS", reason: "no private repository is named" };

test("W1-T19001: a repeats answer names an error step that came back all day, and no other step", async (t) => {
  const rows = [
    ...spread(60, 12, NOT_FILED),
    ...spread(60, 3, { step: "github.read_error", error: "HTTP 502" }),
    ...spread(49, 12, { step: "main.health.error", error: "HTTP 502" }),
    ...spread(90, 12, { step: "dispatch.refused", reason: "open-pr" }),
    ...spread(90, 12, { step: "not_an_errorfailed", reason: "x" }),
    ...spread(30, 12, { step: "fix.gate_read_error", error: "HTTP 404" }), ...spread(40, 12, { step: "fix.gate_read_error", error: "HTTP 502", run_id: "other" }),
    ...times(6, NO_REPRODUCTION),
  ];
  const read = readRepeatAnswer(await answerFrom(t, rows, REQUEST))!;
  assert.deepEqual(read.endings.map((e) => [e.step, e.ending, e.rows, e.subjects, e.subject]), [
    ["fix.done", "NEEDS_REPRODUCTION", 6, 1, "112"],
    ["escalation.not_filed", "no private repository is named", 60, 12, "2026-12-23T11"],
    ["fix.gate_read_error", "HTTP <n> [HTTP 502]", 70, 12, "2026-12-23T11"],
  ], "an outage of three hours, a rare error, a refusal and a step that only looks like one are left out; a step is one row whatever it says");
  assert.equal(read.ends["escalation.not_filed"], 60);

  const other = JSON.stringify({ instance: "site", form: "count_by", since: at(0), until: at(12), steps: ["verdict"], by: ["step"] });
  assert.match(await answerFrom(t, rows, other), /Rows used: 0/, "other questions still read only the steps they name");
});

const errors = (instance: string, rows: number, newest: number, over: Row = {}): Row => ({ ...answerRow(instance, 0), ends: { "escalation.not_filed": rows },
  endings: rows === 0 ? [] : [{ step: "escalation.not_filed", ending: `no private repository for ${instance}`, rows, subjects: 12, most: 9, subject: `2026-12-23T${String(newest).padStart(2, "0")}` }], ...over });

test("W1-T19001: an error step that goes on is filed once for every daemon, and its public text names none", (t) => {
  const repo = gitRepo({ scope: t, kind: "scout-errors" });
  mkdirSync(join(repo.dir, "src/lib"), { recursive: true });
  writeFileSync(join(repo.dir, "src/lib/alerts.ts"), 'log("escalation.not_filed", { reason });\n');
  repo.git("add", "-A");
  const spec = scout({ rows: [errors("site", 80, 11), errors("wreck", 4000, 11), errors("core", 0, 0)] });
  const inv = spec.inventory();
  assert.deepEqual(inv.selected.map((s) => [s.step, s.total]), [["repeat.escalation-not-filed", 4080]]);
  const landed = spec.apply({ root: repo.dir, branch: "scout-3" } as unknown as GardenCheckout, { actions: spec.candidates(inv, () => 0), acting: ["file-uncovered-symptom"] }, {});
  const filed = loadPlanFromYaml(readFileSync(join(repo.dir, landed!.paths[0]!), "utf8"), "filed.yaml").tasks[0]!;
  assert.equal(filed.files![0], "src/lib/alerts.ts");
  assert.match(filed.title, /escalation\.not_filed came back all day/);
  assert.match(filed.rationale!.replace(/\s+/g, " "), /2026-12-23: wreck 4000 rows, the newest in hour 2026-12-23T11; site 80 rows, .*; core below the limit\. Most rows said: "no private repository for/);
  assert.doesNotMatch(`${filed.title}${JSON.stringify(filed.acceptance)}`, /wreck|site/, "what a public pull request quotes names no product");

  assert.deepEqual(scout({ rows: [errors("site", 80, 11)], open: [filed] }).inventory().repeats, [{ cause: "repeat.escalation-not-filed", covered_by: [filed.id] }]);
  const byHand = task("W1-T1", { rationale: "OBSERVED: escalation.not_filed lands\n once a minute." });
  assert.deepEqual(scout({ rows: [errors("site", 80, 11)], open: [byHand] }).inventory().selected, []);
});

test("W1-T19001: an error step that ended, or that core's own ledger already shows, is not filed again", () => {
  assert.deepEqual(judged([errors("site", 80, 10)]), [["repeat.escalation-not-filed"], [undefined]], "it landed in one of the last two hours");
  assert.deepEqual(judged([errors("site", 80, 9)]), [[], ["stopped"]]);
  const newDay = errors("site", 0, 0, { day: "2026-12-24", through_hour: 6 });
  assert.deepEqual(judged([errors("site", 80, 11), newDay]), [[], ["no-newer-ends"]], "a new day that has not reached the limit yet proves nothing");
  const failed = (instance: string): Row => errors(instance, 80, 11, { endings: [{ step: "deploy.failed", ending: "x", rows: 80, subjects: 12, most: 9, subject: "2026-12-23T11" }] });
  const own = [-6, -1].map((d) => ({ step: "deploy.failed", ts: new Date(NOW + d * DAY).toISOString() }));
  assert.deepEqual(judged([failed("site")])[0], ["repeat.deploy-failed"]);
  assert.deepEqual(judged([failed("site"), ...own])[0], ["deploy.failed"]);
});

test("an error step that a parked daemon saw last is not filed once another daemon answered later without it", () => {
  const parked = errors("wild", 135, 11);
  assert.deepEqual(judged([parked, errors("ops", 953, 11)]), [["repeat.escalation-not-filed"], [undefined]], "both still saw it");
  const later = (rows: number, newest: number) => errors("ops", rows, newest, { through_hour: 18 });
  assert.deepEqual(judged([parked, later(953, 11)]), [[], ["stopped"]], "it ended on the daemon that answered for later hours");
  assert.deepEqual(judged([parked, later(953, 17)]), [["repeat.escalation-not-filed"], [undefined]], "it goes on there");
  const newDay = errors("ops", 0, 0, { day: "2026-12-24", through_hour: 6 });
  assert.deepEqual(judged([parked, errors("ops", 953, 11), newDay]), [[], ["no-newer-ends"]], "the new day has not reached the limit");
  assert.deepEqual(judged([parked, errors("ops", 0, 0, { through_hour: 18 })]), [["repeat.escalation-not-filed"], [undefined]], "a daemon that never had it says nothing about it");
});

test("W1-T19772: a later incomplete answer cannot hide another daemon's recurring error", () => {
  const recurring = errors("wild", 135, 11);
  const without = (over: Row = {}) => ({ ...errors("ops", 0, 0, { day: "2026-12-24", through_hour: 6, ...over }), endings: [] });
  const cutShort = without({ incomplete: true });
  const filed = [["repeat.escalation-not-filed"], [undefined]];
  assert.deepEqual(judged([recurring, errors("ops", 953, 11), cutShort]), filed, "the answer that was cut short says nothing");
  assert.deepEqual(judged([recurring, errors("ops", 953, 17, { through_hour: 18 }), cutShort]), filed, "its last whole answer still saw it");
  assert.deepEqual(judged([recurring, errors("ops", 953, 11), without()]), [[], ["no-newer-ends"]], "a whole answer without it still counts");
  assert.deepEqual(judged([recurring, errors("ops", 953, 11, { through_hour: 18 }), cutShort]), [[], ["no-newer-ends"]], "an earlier whole answer saw it end");
});

test("a merged task that only mentions an error step covers it for a day, not for a week", () => {
  const rows = [errors("site", 80, 11)];
  const covered = (fields: Partial<Task>, ageMs: number, open = false) => {
    const byHand = task("W1-T1", fields);
    return scout({ rows, all: [byHand], ...(open ? { open: [byHand] } : { merged: { "W1-T1": NOW - ageMs } }) }).inventory().repeats[0]!.covered_by;
  };
  const mention = { rationale: "MEASURED: escalation.not_filed landed 4,028 times." };
  assert.deepEqual(covered(mention, DAY - 60_000), ["W1-T1"], "the daemons may not run the fix yet");
  assert.deepEqual(covered(mention, DAY + 60_000), [], "it still lands a day later, so that task was not about it");
  assert.deepEqual(covered(mention, 0, true), ["W1-T1"], "an open task covers it however old it is");
  assert.deepEqual(covered({ title: "escalation.not_filed names its route" }, 2 * DAY), ["W1-T1"]);
  assert.deepEqual(covered({ origin: "scout:repeat.escalation-not-filed" }, 2 * DAY), ["W1-T1"]);
});
