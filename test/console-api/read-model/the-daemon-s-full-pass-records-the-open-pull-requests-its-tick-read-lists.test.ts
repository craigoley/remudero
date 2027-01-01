/**
 * W1-T20056 — THE DAEMON'S FULL PASS RECORDS THE OPEN PULL REQUESTS ITS TICK READ LISTS.
 *
 * W1-T15477 keeps every decision row of an open pull request through a rotation, by the newest `sweep.open_prs` row of
 * its repository. A full pass wrote that row only when it read the list itself. In core every full pass is served by the
 * tick read: from 12:14Z to 14:20Z on 2026-12-30 twelve passes ran on code that has the rule, and none wrote a row. The passes
 * here take their list the way the daemon does: `servedTickRead` over `onePassPerGeneration`.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { appendLedger, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { freezeReadGeneration, keepLastServe, onePassPerGeneration, type ReadGeneration } from "#src/lib/read-plane.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { TickReadFacts } from "#src/lib/tick-read-worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { buildSweepHook, servedTickRead } from "#test/helpers/run-task-test.js";
import { settlePassUpkeep } from "#test/helpers/sweep-test.js";

const DECISION = "review.replay_input";
const url = (number: number) => `https://github.com/o/r/pull/${number}`;

function published(generation: number, open: number[] | undefined, whole?: true): ReadGeneration<TickReadFacts> {
  const readStartedAtMs = Date.now() - 1_000;
  const facts = {
    plan: { tasks: [], byId: new Map() }, openPrViews: [], openPrRows: open?.map((number) => ({ number, html_url: url(number) })), openPrRowsWhole: whole,
    projection: [], creditUpdates: [], creditCandidates: [], escalationCandidates: [], boardItems: [],
    staleGateWorkflowsByPr: new Map(), behindMainByPr: new Map(), baseChangedFilesByPr: new Map(), mergedFixPrNumbers: [],
    postFixCiFailuresByPr: new Map(), closedPrs: [],
  } as unknown as TickReadFacts;
  return freezeReadGeneration({ generation, source: "worker", readStartedAtMs, settledAtMs: readStartedAtMs, facts });
}

/** The daemon's wiring over one ledger: each call publishes a tick read with these open numbers and runs a full pass. */
function daemonPasses(t: TestContext, rows: Array<Record<string, unknown>>) {
  const { dir: root, path } = writeLedger(rows, { scope: t });
  const shim = ghShim([{ when: "", stdout: "[]" }], { parent: root });
  const before = process.env.PATH;
  process.env.PATH = `${shim.dir}:${before ?? ""}`;
  t.after(() => { process.env.PATH = before; });
  let current: ReadGeneration<TickReadFacts> | undefined;
  const sources: unknown[] = [];
  const tickReadFor = keepLastServe(
    onePassPerGeneration<TickReadFacts, TickReadFacts>(() => current, undefined, () => { throw new Error("no read of its own"); }),
    (serve) => servedTickRead(serve, () => current));
  const hook = buildSweepHook("o", "r", { root, claudeBin: "/bin/true" } as Config, join(root, "ledger.ndjson"), "DAEMON-T20056",
    { tasks: [], byId: new Map() }, (step, fields = {}) => {
      if (step === "sweep.full_prelude") sources.push(fields.tick_read_source);
      appendLedger(path, { run_id: "DAEMON-T20056", task_id: "SWEEP", step, ...fields });
    }, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, tickReadFor as never);
  let generation = 0;
  return {
    path, sources,
    pass: async (open: number[] | undefined, whole?: true) => {
      current = published(++generation, open, whole);
      await hook();
      await settlePassUpkeep(join(root, "ledger.ndjson"));
    },
    lists: () => readLedgerLines(path).filter((row) => row.step === "sweep.open_prs").map((row) => row.open_prs),
  };
}

test("W1-T20056: a full pass served by the tick read records its open pull requests once per change", async (t) => {
  const daemon = daemonPasses(t, []);
  await daemon.pass([9, 7]);
  await daemon.pass([7, 9]);
  assert.deepEqual(daemon.lists(), [["o/r#7", "o/r#9"]]);
  await daemon.pass([9]);
  await daemon.pass([]);
  assert.deepEqual(daemon.lists(), [["o/r#7", "o/r#9"], ["o/r#9"], []]);
  assert.deepEqual(daemon.sources, ["served", "served", "served", "served"], "control: no pass read the list itself");
});

test("W1-T20056: after a daemon pass a rotation keeps every decision row of an open pull request", async (t) => {
  const count = MAX_RETAINED_LINES_PER_STEP + 20;
  const decisions = (number: number) => Array.from({ length: count }, (_, index) => ({ step: DECISION, index, pr_url: url(number) }));
  const daemon = daemonPasses(t, [...decisions(7), ...decisions(8), { step: "ci.polling", pad: "x".repeat(300_000) }]);
  await daemon.pass([7]);
  assert.equal(rotateLedger(daemon.path, { ceilingBytes: 200_000, smoothingWindowMs: 0 }).rotated, true);
  const kept = (number: number) => readLedgerLines(daemon.path).filter((row) => row.step === DECISION && row.pr_url === url(number)).length;
  assert.deepEqual([kept(7), kept(8)], [count, MAX_RETAINED_LINES_PER_STEP]);
});

test("W1-T20452: a full pass marks the list whole only when its tick read says so", async (t) => {
  const daemon = daemonPasses(t, []);
  await daemon.pass([7]);
  await daemon.pass([7], true);
  await daemon.pass([7], true);
  await daemon.pass([7]);
  await daemon.pass([9]);
  const marks = readLedgerLines(daemon.path).filter((row) => row.step === "sweep.open_prs").map((row) => [row.open_prs, row.whole]);
  assert.deepEqual(marks, [[["o/r#7"], undefined], [["o/r#7"], true], [["o/r#9"], undefined]], "the same list is written again only to say that it is whole");
});

test("W1-T20056: a tick read without a list records nothing", async (t) => {
  const known = { step: "sweep.open_prs", repo: "o/r", open_prs: ["o/r#7"] };
  const daemon = daemonPasses(t, [known]);
  await daemon.pass(undefined);
  assert.deepEqual(daemon.lists(), [known.open_prs]);
  assert.deepEqual(daemon.sources, ["served"], "control: the pass ran");
});
