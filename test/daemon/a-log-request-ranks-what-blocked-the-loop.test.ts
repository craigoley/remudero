// The `loop_blockers` log request: each loop stall leaves a row that names who held the loop, and this form ranks them. The
// tests ask it of a real ledger on disk through the child's own read. The rows come from the profiler's own fold and summary.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { automationRedactionViolation } from "#src/lib/automation-action.js";
import { RUNTIME_LOOP_STALL_PROFILE_STEP } from "#src/lib/incident-invariants.js";
import { LOOP_BLOCKER_FRAMES, logRequestGuide, parseLogRequest, renderLogAnswer, type LogRequestAnswer } from "#src/lib/log-request.js";
import { DAEMON_LOOP_STALL_STEPS, foldStallChunk, LOOP_STALL_FORWARDING_FRAMES, LOOP_STALL_TOP_FRAMES, summarizeStallFold,
  type CpuProfile } from "#src/lib/loop-stall-profiler.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type Site = { fn: string; module?: string; url?: string; nth?: number };
const DAEMON = DAEMON_LOOP_STALL_STEPS.profile;
const SERVE = RUNTIME_LOOP_STALL_PROFILE_STEP;
const SINCE = "2026-12-20T00:00:00.000Z";
const BUNDLE = "file:///srv/PRIVATE-HOST/dist/child-entries/run-task.mjs";
const at = (hour: number, minute = 0): string => new Date(Date.UTC(2026, 11, 20, hour, minute)).toISOString();
const sum = (ns: readonly number[]): number => ns.reduce((a, b) => a + b, 0);

/** The row one stall leaves, folded and summed up by the profiler itself. A site with a `module` ran inside the bundle. */
function stall(ts: string, stacks: ReadonlyArray<{ stack: Site[]; ms: number }>, more: Row = {}): Row {
  const nodes: CpuProfile["nodes"] = [{ id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [] }];
  /** One bundle line for each different function, as in a real bundle. */
  const lines = new Map<string, number>();
  const modules = new Map<number, string>();
  const samples = stacks.map(({ stack }) => stack.reduce((parent, { fn, module, url, nth }) => {
    const id = nodes.length + 1;
    const site = `${fn} ${module} ${url} ${nth}`;
    const line = lines.get(site) ?? lines.size + 1;
    lines.set(site, line);
    if (module !== undefined) modules.set(line, module);
    nodes.push({ id, callFrame: { functionName: fn, url: url ?? (module === undefined ? "" : BUNDLE), lineNumber: line - 1 }, children: [] });
    nodes[parent - 1]!.children!.push(id);
    return id;
  }, 1));
  const total = sum(stacks.map((s) => s.ms));
  const chunk: CpuProfile = { nodes, startTime: 0, endTime: total * 1_000, samples, timeDeltas: stacks.map((_, i) => (i === 0 ? 0 : stacks[i - 1]!.ms * 1_000)) };
  const fold = foldStallChunk(undefined, chunk, LOOP_STALL_FORWARDING_FRAMES, (url, line) => (url === BUNDLE ? modules.get(line) : undefined));
  return { step: DAEMON, ts, lag_ms: total + 100, sync_spawn_ms: 0, unattributed_ms: 100, unprofiled_ms: 100, ...summarizeStallFold(fold), ...more };
}

const TICK: Site = { fn: "tick", module: "src/lib/daemon.ts" };
const SWEEP: Site = { fn: "sweepFleet", module: "src/lib/sweep.ts" };
const PARSE: Site = { fn: "parsePlan", module: "src/lib/plan.ts" };
const GIT: Site[] = [{ fn: "gitHead", module: "scripts/lib/git.mjs" }, { fn: "execFileSync", url: "node:child_process" }, { fn: "spawn" }];

async function ask(dir: string, request: Row = {}): Promise<LogRequestAnswer> {
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "loop_blockers", since: SINCE, ...request }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  return (await answerLogRequests(dir, [parsed.request]))[0]!;
}
const askRows = (t: TestContext, rows: Row[], request?: Row): Promise<LogRequestAnswer> => ask(writeLedger(rows, { scope: t }).dir, request);
const page = (answer: LogRequestAnswer): string => renderLogAnswer("q-1", "{}", answer, at(23));
const LOOPS = "Stalls of each loop, in seconds";
const HELD = "Functions that held the loop, with the builtins they called";
const INCLUSIVE = "Functions with everything they called";
const CHILDREN = "Functions that waited for a synchronous child process";
const rowsOf = (answer: LogRequestAnswer, title: string): string[][] => answer.tables.find((x) => x.title === title)?.rows ?? [];

test("loop blockers: the functions that held the loop are ranked by their time over the archives and the live file", async (t) => {
  const repeated = stall(at(3), [{ stack: [TICK, SWEEP], ms: 2_000 }, { stack: [TICK, SWEEP, PARSE], ms: 1_000 }]);
  const { dir } = writeLedger([
    stall(at(6), [{ stack: [TICK, PARSE], ms: 4_000 }]),
    stall(at(7), [{ stack: [TICK, SWEEP, ...GIT], ms: 1_500 }], { sync_spawn_ms: 1_500 }),
    stall(at(8), [{ stack: [{ fn: "render", module: "src/lib/serve.ts" }], ms: 900 }], { step: SERVE }),
  ], { scope: t, rotations: [
    { at: "2026-12-20T02:00:00.000Z", gz: true, rows: [stall(at(1), [{ stack: [TICK, SWEEP], ms: 1_000 }]), { step: "noise", ts: at(1) }] },
    { at: "2026-12-20T04:00:00.000Z", rows: [repeated, repeated] },
  ] });
  const answer = await ask(dir);
  assert.deepEqual([answer.read.files, answer.read.rows, answer.read.replayed], [3, 5, 1]);
  assert.deepEqual(rowsOf(answer, LOOPS), [[DAEMON, "4", "4.1", "9.9", "9.5", "1.5", "0.4", "0.4"], [SERVE, "1", "1.0", "1.0", "0.9", "0.0", "0.1", "0.1"]]);
  assert.deepEqual(rowsOf(answer, HELD), [
    [DAEMON, "parsePlan", "src/lib/plan.ts", "2", "5.0", "50.5%", "4.0"],
    [DAEMON, "sweepFleet", "src/lib/sweep.ts", "2", "3.0", "30.3%", "2.0"],
    [DAEMON, "gitHead", "scripts/lib/git.mjs", "1", "1.5", "15.2%", "1.5"],
    [SERVE, "render", "src/lib/serve.ts", "1", "0.9", "90.0%", "0.9"],
  ], "a bundled frame is named by its module, and each share is of its own loop");
  assert.deepEqual(rowsOf(answer, INCLUSIVE).slice(0, 3).map((r) => [r[1], r[3], r[4]]), [["tick", "4", "9.5"], ["sweepFleet", "3", "5.5"], ["parsePlan", "2", "5.0"]]);
  assert.deepEqual(rowsOf(answer, CHILDREN), [[DAEMON, "gitHead", "scripts/lib/git.mjs", "1", "1.5", "15.2%", "1.5"]]);
  assert.ok(answer.facts.some((f) => f.includes(`only its ${LOOP_STALL_TOP_FRAMES} longest`) && f.includes("lower bound")), "the page says what its times leave out");
  assert.deepEqual(rowsOf(await ask(dir, { until: at(3) }), HELD).map((r) => [r[1], r[4]]), [["sweepFleet", "1.0"]], "until ends the window");
  const serve = await ask(dir, { where: { step: SERVE } });
  assert.deepEqual(serve.tables.map((x) => [x.title, x.rows.length]), [[LOOPS, 1], [HELD, 1], [INCLUSIVE, 1]], "one loop can be asked for, and no child process means no table");
});

test("loop blockers: a frame's place is a file of this repository, a package or a builtin, and never a path of the host", async (t) => {
  const own = pathToFileURL(REPO_ROOT).href;
  const places: Array<[Row, string]> = [
    [{ url: `${own}/src/lib/plan.ts?x=PRIVATE` }, "src/lib/plan.ts"],
    [{ url: "file:///home/PRIVATE/app/node_modules/@scope/pkg/dist/index.js", module: "src/index.ts" }, "node_modules/@scope/pkg"],
    [{ url: BUNDLE, module: "../../node_modules/yaml/dist/index.js" }, "node_modules/yaml"],
    [{ url: "node:fs" }, "node:fs"], [{ url: "node:internal/PRIVATE" }, "node:internal"],
  ];
  const safe = await askRows(t, places.map(([frame], i) => stall(at(1, i), [], { top_callers: [{ function: `f${i}`, line: 7, self_ms: 1_000 - i, ...frame }] })));
  assert.deepEqual(rowsOf(safe, HELD).map((r) => r[2]), places.map(([, place]) => place));
  const other = ["file:///home/PRIVATE/src/lib/plan.ts", "/home/PRIVATE/x.ts", "evalmachine.<anonymous>", "data:text/javascript,PRIVATE", "https://host/a.js?token=PRIVATE",
    "node:PRIVATE", "src/../PRIVATE.ts", "src/lib/PRIVATE key.ts", "file:///x?/node_modules/private/", `${own}/state/PRIVATE.ts`, "", `src/${"a".repeat(900)}.ts`];
  const folded = await askRows(t, [stall(at(1), [], { top_callers: other.map((url) => ({ function: "PRIVATE", url, self_ms: 10 })) }),
    stall(at(2), [], { top_callers: [{ function: "PRIVATE", url: "src/lib/plan.ts", module: "/home/PRIVATE/src/x.ts", self_ms: 10 }, { self_ms: 10 }, "PRIVATE"] })]);
  assert.deepEqual(rowsOf(folded, HELD).map((r) => r.slice(1, 5)), [["(other code)", "-", "2", "0.1"]]);
  assert.doesNotMatch(page(safe) + page(folded), /PRIVATE|private|home|token/);
});

test("loop blockers: a function is named only when its name has the shape of one", async (t) => {
  const named = ["parsePlan", "Store.read", "o.lib.run", "get size", "async load", "#step", "(anonymous)", "$_1"];
  const odd = ["a | b", "a\n| x |", "<script>", "drop table", "x".repeat(81), "ghp_abcdefghijklmnopqrstuv", "", 7, null, "`rm`", "a..b", "/home/me"];
  const answer = await askRows(t, [...named, ...odd].map((name, i) => stall(at(1, i), [], { top_callers: [{ function: name, url: "src/lib/plan.ts", self_ms: 1_000 - i }] })));
  const rows = rowsOf(answer, HELD);
  assert.deepEqual(rows.map((r) => r[1]).sort(), [...named, "(unnamed)"].sort());
  assert.equal(rows.find((r) => r[1] === "(unnamed)")![3], String(odd.length));
  assert.equal(automationRedactionViolation(answer), undefined, "a name like a key does not make the whole answer unprintable");
  assert.equal(page(answer).split("\n").filter((line) => line.startsWith(`| ${DAEMON} |`)).length, 1 + 1 + rows.length - 1);
});

test("loop blockers: broken numbers and missing lists are counted, and neither stop the answer nor swamp its sums", async (t) => {
  const good = stall(at(1), [{ stack: [PARSE], ms: 1_000 }]);
  const frame = { function: "parsePlan", url: "src/lib/plan.ts" };
  const broken = [Number.NaN, -5, "900", 1e300, null, undefined].map((self_ms, i) => stall(at(2, i), [], { lag_ms: self_ms, top_callers: [{ ...frame, self_ms }] }));
  const bare = { step: DAEMON, ts: at(3) };
  const shapes = [{ top_callers: "x", top_inclusive: { a: 1 }, sync_spawn_callers: 3 }, { top_callers: [null, 4, []] }].map((lists, i) => stall(at(4, i), [], lists));
  const answer = await askRows(t, [good, ...broken, bare, ...shapes]);
  assert.deepEqual(rowsOf(answer, LOOPS)[0]!.slice(0, 4), [DAEMON, "10", "1.1", "1.3"]);
  assert.deepEqual(rowsOf(answer, HELD).map((r) => r.slice(1, 5)), [["parsePlan", "src/lib/plan.ts", "7", "1.0"], ["(other code)", "-", "1", "0.0"]]);
  assert.ok(answer.facts.includes("Stalls whose row names no caller: 2"), answer.facts.join("\n"));
  assert.ok(answer.facts.includes("Times that were missing or unusable, counted as 0: 20"), answer.facts.join("\n"));
  const unknown = await askRows(t, [{ step: DAEMON, ts: at(1), top_callers: [{ ...frame, self_ms: 5 }] }]);
  assert.equal(rowsOf(unknown, HELD)[0]![5], "-", "no blocked time, no share");
});

test("loop blockers: two frames of one name in a stall count as one stall, and nested ones are not added up", async (t) => {
  const outer: Site = { fn: "", module: "src/lib/plan.ts" };
  const answer = await askRows(t, [stall(at(1), [{ stack: [outer], ms: 1_000 }, { stack: [outer, { ...outer, nth: 2 }], ms: 2_000 }])]);
  assert.deepEqual(rowsOf(answer, HELD).map((r) => r.slice(1, 5)), [["(anonymous)", "src/lib/plan.ts", "1", "3.0"]]);
  assert.deepEqual(rowsOf(answer, INCLUSIVE).map((r) => r.slice(3, 5)), [["1", "3.0"]]);
});

test("loop blockers: a ranking holds a limited number of frames, and the time of the others stays on the page", async (t) => {
  const frames = Array.from({ length: LOOP_BLOCKER_FRAMES + 3 }, (_, i) => ({ function: `f${i}`, url: "src/lib/plan.ts", self_ms: 1 }));
  const answer = await askRows(t, [stall(at(1), [], { top_callers: frames }), stall(at(2), [], { top_callers: [{ ...frames.at(-1)!, self_ms: 7_000 }, { ...frames[0]!, self_ms: 9_000 }] })]);
  const ranked = answer.tables.find((x) => x.title === HELD)!;
  assert.deepEqual(ranked.rows.slice(0, 2).map((r) => [r[1], r[3], r[4]]), [["f0", "2", "9.0"], [`(frames after the first ${LOOP_BLOCKER_FRAMES})`, "2", "7.0"]]);
  assert.deepEqual([ranked.rows.length, ranked.leftOut], [25, LOOP_BLOCKER_FRAMES + 1 - 25]);
  assert.match(page(answer), new RegExp(`${ranked.leftOut} more rows of this table are not printed`));
});

test("loop blockers: a window with no stall says so, the steps are fixed, and the guide names the form", async (t) => {
  const none = await askRows(t, [{ step: "noise", ts: at(1) }]);
  assert.match(page(none), /No loop stall is recorded in this window/);
  assert.deepEqual(none.tables, []);
  const refused = (more: Row): string => {
    const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, form: "loop_blockers", ...more }));
    return parsed.ok ? "accepted" : parsed.why;
  };
  assert.equal(refused({}), "accepted");
  assert.equal(refused({ steps: [DAEMON] }), 'the loop_blockers form has no field "steps"; it takes instance, form, since, until, where');
  assert.match(refused({ where: { reason: "x" } }), /cannot search reason/);
  assert.equal(refused({ form: "repeats", where: {} }), 'the repeats form has no field "where"; it takes instance, form, since, until');
  assert.equal(refused({ form: "first_last" }), "steps must name at least one ledger step");
  assert.match(logRequestGuide(), new RegExp(`\\| loop_blockers \\| .*${DAEMON}`));
});
