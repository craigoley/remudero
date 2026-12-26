/**
 * W1-T19073 — a risk judge's stop that was only recorded had no reader. These drive the real sweep read, the real check and the
 * real ledger writer; only the second judge's words, GitHub and the feedback queue are faked.
 */
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { type Config } from "#src/lib/config.js";
import { MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { newRiskStopCheckLane, parseRiskStopReply, RISK_STOP_RETRY_MS, startRiskStopCheck, type MergedRiskStop } from "#src/lib/risk-stop-check.js";
import { mergedRiskStops, type ClosedPrFact } from "#src/lib/sweep.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { checkMergedRiskStops } from "#test/helpers/run-task-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-26T18:00:00Z");
const HEAD = "d4".repeat(20);
const MAIN = "a1".repeat(20);
const url = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
const stopRow = (n: number, over: Row = {}): Row => ({ ts: "2026-12-26T17:00:00.000Z", run_id: "R", task_id: "SWEEP", step: "risk_judge.recorded", action: "escalate",
  handoff: "opened_outside_a_run", pr_url: url(n), pr_number: n, head_sha: HEAD, reasons: ["the retry never ends"], reason: "high risk", ...over });
const merged = (n: number, over: Partial<ClosedPrFact> = {}): ClosedPrFact =>
  ({ prNumber: n, prUrl: url(n), state: "merged", at: "2026-12-26T16:30:00Z", headSha: HEAD, ...over }) as ClosedPrFact;
const LOOP = "  while (true) retry();";
const real = (over: Row = {}): string => `Checked.\nSTOP_CHECK ${JSON.stringify({ answers: [{ finding: 1, real: true, why: "it retries for good", path: "src/a.ts", quote: LOOP, ...over }] })}`;
const WRONG = `STOP_CHECK ${JSON.stringify({ answers: [{ finding: 1, real: false, why: "the caller stops it" }] })}`;

/** The live wiring over one ledger file: `replies` are the second judge's answers in turn. */
function checker(t: TestContext, rows: Row[], replies: Array<string | Error>, files: Record<string, string> = { "src/a.ts": `function a() {\n${LOOP}\n}\n` }) {
  const root = ownedFixtureDir(t, "stop-check-").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  writeFileSync(ledgerPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const prompts: string[] = [];
  const entries = new Map<string, string>();
  const labels: Row[] = [];
  let held = true;
  const lane = newRiskStopCheckLane();
  const pass = async (closed: ClosedPrFact[], at = NOW): Promise<void> => {
    checkMergedRiskStops(closed, { root, installRoot: process.cwd() } as unknown as Config, ledgerPath, "SWEEP-19073", (step, extra) => {
      const row = { ts: new Date(at).toISOString(), run_id: "S", task_id: "SWEEP", step, ...extra };
      labels.push(row);
      appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`);
    }, {
      lane, clock: fixedClock(at),
      github: async () => [{ filename: "src/a.ts", additions: 1, deletions: 0, patch: `@@ -1 +1,2 @@\n+${LOOP}` }],
      spawn: (async (args: SpawnWorkerArgs) => {
        prompts.push(args.prompt);
        assert.deepEqual(args.tools, [], "the judge reads what it is given and touches nothing");
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return { text: reply, costUsd: 0.02 } as unknown as WorkerResult;
      }) as never,
      ports: {
        covers: () => true, mainHoldsMerge: async () => held,
        main: { commit: async () => MAIN, read: async (paths) => new Map(paths.flatMap((p) => (files[p] === undefined ? [] : [[p, files[p]!] as const]))) },
        ports: { read: (id) => (entries.has(id) ? { raw: entries.get(id)!, status: "new" } : undefined), stage: async (id, raw) => { entries.set(id, raw); } },
      },
    });
    await lane.flight;
  };
  return { pass, prompts, entries, labels, ledgerPath, behind: (value: boolean) => { held = !value; } };
}

test("W1-T19073 criterion 1: a stop whose fault main still holds becomes one fix item that names the place", async (t) => {
  const f = checker(t, [stopRow(1), stopRow(2)], [real(), real()]);
  await f.pass([merged(1), merged(2)]);
  assert.equal(f.prompts.length, 1, "one stop at a time");
  assert.match(f.prompts[0]!, /the retry never ends[\s\S]*while \(true\) retry/);
  assert.equal(f.entries.size, 1);
  const [[id, raw]] = [...f.entries] as [[string, string]];
  assert.match(raw, /src\/a\.ts:2: it retries for good[\s\S]*finding: the retry never ends/);
  assert.deepEqual([f.labels[0]!.step, f.labels[0]!.label, f.labels[0]!.feedback_ids, f.labels[0]!.cost_usd], ["risk_judge.stop_checked", "confirmed", [id], 0.02]);
  assert.deepEqual([f.labels[0]!.decided_by, f.labels[0]!.evidence_sha, f.labels[0]!.findings, f.labels[0]!.places], ["main_check", MAIN, ["the retry never ends"], ["src/a.ts:2"]]);

  await f.pass([merged(1), merged(2)]);
  assert.deepEqual(f.labels.map((row) => [row.pr_number, row.label]), [[1, "confirmed"], [2, "confirmed"]]);
  assert.equal(f.entries.size, 1, "a second pull request stopped for the same line files nothing new");

  await f.pass([merged(1), merged(2)]);
  assert.equal(f.prompts.length, 2, "a labelled stop is not checked again");
});

test("W1-T19073 criterion 1: two stops that share one fault still file each fault that only one of them names", async (t) => {
  const NO_CAP = "  const cap = undefined;", NO_LOG = "  catch (e) { return; }";
  const answers = (...quotes: string[]): string => `STOP_CHECK ${JSON.stringify({ answers: quotes.map((quote, i) =>
    ({ finding: i + 1, real: true, why: `fault ${i + 1}`, path: "src/a.ts", quote })) })}`;
  const two = { reasons: ["the retry never ends", "another fault"] };
  const f = checker(t, [stopRow(1, two), stopRow(2, two)], [answers(LOOP, NO_CAP), answers(LOOP, NO_LOG)], { "src/a.ts": `${LOOP}\n${NO_CAP}\n${NO_LOG}\n` });
  await f.pass([merged(1), merged(2)]);
  await f.pass([merged(1), merged(2)]);
  assert.equal(f.entries.size, 3, "the shared fault once, and each of the other two");
  for (const place of [1, 2, 3]) assert.equal([...f.entries.values()].filter((raw) => raw.includes(`src/a.ts:${place}: `)).length, 1);
  assert.deepEqual(f.labels.map((row) => [(row.feedback_ids as string[]).length, row.places]), [[2, ["src/a.ts:1", "src/a.ts:2"]], [2, ["src/a.ts:1", "src/a.ts:3"]]]);
});

test("W1-T19073 criterion 2: a stop that main disproves is a false alarm and files nothing", async (t) => {
  const f = checker(t, [stopRow(1)], [WRONG]);
  await f.pass([merged(1)]);
  assert.deepEqual(f.labels.map((row) => row.label), ["false_alarm"]);
  assert.equal(f.entries.size, 0);
});

test("W1-T19073 criterion 3: a fault the judge cannot show on main files nothing and is no false alarm", async (t) => {
  const f = checker(t, [stopRow(1)], [real({ quote: "a line main does not hold" }), "no marked line", real({ path: "src/gone.ts" })]);
  await f.pass([merged(1)]);
  assert.match(f.prompts[1]!, /was refused: main does not hold the quoted line, whole and word for word, at src\/a\.ts/);
  assert.match(f.prompts[2]!, /was refused: the answer has no STOP_CHECK line/);
  assert.deepEqual(f.labels.map((row) => [row.label, row.asks]), [["unproven", 3]]);
  assert.equal(f.entries.size, 0);
});

test("W1-T19073 criterion 3: a fragment of a line is no place, and a fault without its place is asked for again", async (t) => {
  const main = { "src/a.ts": `function a() {\n  if (guard) return true;\n${LOOP}\n}\n` };
  const fragment = real({ quote: "return true;" });
  const f = checker(t, [stopRow(1)], [fragment, fragment, fragment], main);
  await f.pass([merged(1)]);
  assert.deepEqual([f.labels[0]!.label, f.entries.size], ["unproven", 0]);

  const both = `STOP_CHECK ${JSON.stringify({ answers: [{ finding: 1, real: true, why: "it retries for good", path: "src/a.ts", quote: LOOP },
    { finding: 2, real: true, why: "it says yes", path: "src/a.ts", quote: "return true;" }] })}`;
  const g = checker(t, [stopRow(1, { reasons: ["the retry never ends", "it says yes"] })], [both, both, "no marked line"], main);
  await g.pass([merged(1)]);
  assert.match(g.prompts[1]!, /was refused: main does not hold the quoted line, whole and word for word, at src\/a\.ts\./);
  assert.deepEqual([g.labels[0]!.label, g.labels[0]!.places, g.entries.size], ["confirmed", ["src/a.ts:3"], 1]);
});

test("W1-T19073 criterion 4: the judge gets the part of main that it asks for", async (t) => {
  const long = `${"// filler line\n".repeat(6000)}export const LIMIT = 3;\n${"// more filler\n".repeat(6000)}`;
  const need = `STOP_CHECK ${JSON.stringify({ need: [{ path: "src/b.ts", find: "LIMIT = " }, { path: "src/b.ts" }, { path: "src/none.ts" }, { path: "src/a.ts" }] })}`;
  const f = checker(t, [stopRow(1)], [need, WRONG], { "src/b.ts": long, "src/a.ts": "short file\n" });
  await f.pass([merged(1)]);
  const second = f.prompts[1]!;
  assert.match(second, /lines 5941 to 6061:[\s\S]*export const LIMIT = 3;/);
  assert.match(second, /Too long to show whole/);
  assert.match(second, /src\/none\.ts\nThe tree holds no such file/);
  assert.match(second, /src\/a\.ts, whole\nshort file/);
  assert.equal(f.labels[0]!.label, "false_alarm");
});

test("W1-T19073 criterion 5: a judge that cannot be asked or a main without the merge leaves the stop for a later pass", async (t) => {
  const f = checker(t, [stopRow(1)], [new Error("no capacity"), WRONG]);
  f.behind(true);
  await f.pass([merged(1)]);
  assert.equal(f.prompts.length, 0, "main does not hold the merge yet");
  f.behind(false);
  await f.pass([merged(1)], NOW + RISK_STOP_RETRY_MS - 1);
  assert.equal(f.prompts.length, 0, "not before the retry time");
  await f.pass([merged(1)], NOW + RISK_STOP_RETRY_MS);
  assert.deepEqual([f.prompts.length, f.labels.length], [1, 0], "the judge threw, so nothing is labelled");
  await f.pass([merged(1)], NOW + 2 * RISK_STOP_RETRY_MS);
  assert.equal(f.labels[0]!.label, "false_alarm");
});

test("W1-T19073: the live wiring asks only about this repository, and only once its main holds the merge", async (t) => {
  const f = checker(t, [stopRow(1), stopRow(2), { ...stopRow(3), pr_url: "https://github.com/craigoley/elsewhere/pull/3" }], []);
  const config = { root: f.ledgerPath, installRoot: process.cwd() } as unknown as Config;
  const lane = newRiskStopCheckLane();
  const asked: string[] = [];
  const merges: Row[] = [{}, { merge_commit_sha: "0".repeat(40) }];
  const over = { lane, clock: fixedClock(NOW), github: async (args: string[]) => { asked.push(args.join(" ")); return merges.shift(); },
    spawn: (async () => { throw new Error("no judge may start"); }) as never };
  const closed = [merged(3, { prUrl: "https://github.com/craigoley/elsewhere/pull/3" }), merged(1), merged(2)];
  for (let pass = 0; pass < 3; pass++) {
    checkMergedRiskStops(closed, config, f.ledgerPath, "SWEEP-19073", () => assert.fail("nothing is labelled"), over);
    await lane.flight;
  }
  assert.deepEqual(asked.map((args) => /pulls\/\d+/.exec(args)?.[0]), ["pulls/1", "pulls/2"]);
  checkMergedRiskStops(closed, config, f.ledgerPath, "SWEEP-19073", () => {}, { lane: newRiskStopCheckLane(), github: async () => assert.fail("a test without a judge of its own asks nothing") });
});

test("W1-T19073 criterion 6: only recent merges with a real stop are due and a pass never waits for a check", async (t) => {
  const f = checker(t, [stopRow(1), stopRow(2, { action: "proceed" }), stopRow(3, { availability: "unavailable" }), stopRow(4), stopRow(5),
    stopRow(6, { step: "risk_judge.decision", handoff: "pr_open_yield", reasons: [] })], []);
  const due = mergedRiskStops([merged(1), merged(2), merged(3), merged(4, { state: "closed" }), merged(5, { at: "2026-12-25T17:00:00Z" }), merged(6)], f.ledgerPath, fixedClock(NOW));
  assert.deepEqual(due.map((stop) => [stop.prNumber, stop.findings]), [[1, ["the retry never ends"]], [6, ["high risk"]]]);

  const lane = newRiskStopCheckLane();
  let release!: () => void;
  const settled: string[] = [];
  const ports = { covers: (prUrl: string) => prUrl !== url(1), mainHoldsMerge: async () => true,
    settle: (stop: MergedRiskStop) => new Promise<void>((resolve) => { settled.push(stop.key); release = resolve; }) };
  startRiskStopCheck(due, ports, lane, fixedClock(NOW));
  startRiskStopCheck(due, ports, lane, fixedClock(NOW));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(settled, ["craigoley/remudero#6"], "one check at a time, and only where the code on disk is the repository's own");
  release();
  await lane.flight;
  assert.equal(lane.flight, undefined);
});

test("W1-T19073: an answer that skips a finding, gives no reason or is not JSON is refused", () => {
  assert.deepEqual(parseRiskStopReply(WRONG, 2), { kind: "refused", why: "finding 2 has no answer" });
  assert.deepEqual(parseRiskStopReply('STOP_CHECK {"answers":[{"finding":1,"real":false}]}', 1), { kind: "refused", why: "finding 1 is answered without a reason" });
  assert.match((parseRiskStopReply("STOP_CHECK {nope", 1) as { why: string }).why, /is not JSON/);
});

test("W1-T19073 criterion 7: a label outlives a ledger rotation", (t) => {
  const f = checker(t, [], []);
  const label = { ...stopRow(9), step: "risk_judge.stop_checked", pr_url: undefined, pull_request: "craigoley/remudero#9", label: "false_alarm" };
  const noise = Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 50 }, (_, i) => ({ ts: "2026-12-26T17:30:00.000Z", run_id: "R", task_id: "T", step: "daemon.tick_noise", i }));
  writeFileSync(f.ledgerPath, [stopRow(9), label, ...noise].map((row) => `${JSON.stringify(row)}\n`).join(""));
  assert.equal(mergedRiskStops([merged(9)], f.ledgerPath, fixedClock(NOW)).length, 0);
  assert.equal(rotateLedger(f.ledgerPath, { ceilingBytes: 10_000, now: () => new Date(NOW) }).rotated, true);
  assert.equal(mergedRiskStops([merged(9)], f.ledgerPath, fixedClock(NOW)).length, 0);
});
