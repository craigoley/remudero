import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import type { IssueGateway, OpenIssue } from "#src/lib/escalate.js";
import { appendLedger } from "#src/lib/ledger.js";
import { createReadModelTicker, type ReadModelTicker } from "#src/lib/read-model-worker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { viewShadowPath } from "#src/lib/view-shadow.js";
import { readShadowCounters } from "#src/lib/view-shadow-store.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { closeReadModelFixture, readModelFixtureDir } from "#test/helpers/read-model-fixture.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

const HOUR = 60 * 60_000;
const START = Date.parse("2026-12-25T01:49:43Z");
const VIEW = "sample";

function fixture(t: TestContext, enabled = true) {
  const stateDir = readModelFixtureDir(t, "shadow-held");
  const ledger = writeLedger([], { dir: stateDir });
  let now = START;
  const clock = clockFromMillisFn(() => now);
  const opened: OpenIssue[] = [];
  const issues: IssueGateway = {
    listOpen: () => opened,
    create: (title, body) => {
      const number = opened.length + 1;
      const url = `https://github.com/acme/ops/issues/${number}`;
      opened.push({ number, url, title, body });
      return url;
    },
  };
  let ticker: ReadModelTicker | undefined;
  let generation = 0;
  function start() {
    ticker?.release();
    ticker = createReadModelTicker({
      stateDir, instances: [{ name: "core", ledgerDir: stateDir }], clock, holder: `shadow-held-${++generation}`, oracle: "off",
      escalation: { issues, ledgerPath: ledger.path, runId: "read-model", clock },
      views: [{ name: VIEW, version: 1, materialize: () => [{ key: "", data: 1, sources: [] }] }],
      post: (message) => {
        if (message.type === "log") appendLedger(ledger.path, { run_id: "read-model", task_id: "W1-T18975", step: message.step, ...message.extra }, { clock });
      },
    });
    ticker.start();
    ticker.tick();
  }
  const enable = () => switchViewsOn(stateDir, [VIEW], "shadow");
  if (enabled) enable();
  closeReadModelFixture(t, () => ticker?.release());
  start();
  return {
    start, enable,
    get opened(): OpenIssue[] { return opened; },
    advance(ms: number) { now += ms; ticker!.tick(); },
    sample: (unready?: string) => ticker!.shadow({ view: VIEW, key: "", requests: 0, legacy: { data: 1, asOfMs: now, unready } }),
    state: () => readShadowCounters(viewShadowPath(stateDir), false)?.states[VIEW],
    held: () => readLedgerLines(ledger.path).filter(row => row.step === "view.shadow_held")
      .map(({ view, sinceMs, skipped, reason }) => ({ view, sinceMs, skipped, reason })),
  };
}

test("W1-T18975 criterion 1: two hours of skips produce one row and one issue", (t) => {
  const f = fixture(t);
  // `deepEqual(f.opened, [])` asserts `f.opened` is `never[]`; checking it inside this function
  // keeps that narrowing here, so `f.opened[0]` below is still an `OpenIssue`.
  const nothingYet = () => {
    assert.deepEqual(f.held(), []);
    assert.deepEqual(f.opened, []);
  };
  assert.equal(f.sample("warming"), true);
  f.advance(2 * HOUR - 1);
  assert.equal(f.sample("catching up"), true);
  nothingYet();

  f.advance(1);
  assert.equal(f.sample("waiting for source"), true);
  f.advance(HOUR);
  assert.equal(f.sample("still waiting"), true);
  assert.deepEqual(f.held(), [{ view: VIEW, sinceMs: START, skipped: 3, reason: "legacy waiting for source" }]);
  assert.equal(f.opened.length, 1);
  assert.match(f.opened[0]!.body!, /2026-12-25T01:49:43\.000Z.*3 samples.*legacy waiting for source/);
  assert.equal(f.state()?.samples, 0);
  assert.equal(f.state()?.skipped, 4);
});

test("W1-T18975 criterion 2: the wait and its one alert survive a restart", (t) => {
  const f = fixture(t);
  assert.equal(f.sample("warming"), true);
  f.advance(HOUR);
  f.start();
  f.advance(HOUR);
  assert.equal(f.sample("warming"), true);
  assert.deepEqual(f.held(), [{ view: VIEW, sinceMs: START, skipped: 2, reason: "legacy warming" }]);
  assert.equal(f.opened.length, 1);

  f.start();
  f.advance(2 * HOUR);
  assert.equal(f.sample("warming"), true);
  f.advance(2 * HOUR);
  assert.equal(f.sample("warming"), true);
  assert.equal(f.held().length, 1);
  assert.equal(f.opened.length, 1);
});

test("W1-T18975 criterion 3: a counted comparison clears the episode and later skips alert again", (t) => {
  const f = fixture(t);
  assert.equal(f.sample("warming"), true);
  f.advance(2 * HOUR);
  assert.equal(f.sample("warming"), true);
  assert.equal(f.held().length, 1);
  assert.equal(f.sample(), true);
  assert.equal(f.state()?.samples, 1);
  f.start();
  f.advance(HOUR);
  assert.equal(f.sample("catching up"), true);
  assert.equal(f.held().length, 1);
  f.advance(2 * HOUR);
  assert.equal(f.sample("catching up"), true);
  assert.deepEqual(f.held().at(-1), { view: VIEW, sinceMs: START + 3 * HOUR, skipped: 2, reason: "legacy catching up" });
  assert.equal(f.held().length, 2);
  assert.equal(f.opened.length, 2, "the previous issue can still be open");
});

test("W1-T18975 criterion 4: an off view and a gap with no samples cannot start the wait", (t) => {
  const f = fixture(t, false);
  f.advance(3 * HOUR);
  assert.equal(f.sample("off"), false);
  assert.equal(f.state(), undefined);
  assert.deepEqual(f.held(), []);
  assert.deepEqual(f.opened, []);

  f.enable();
  f.advance(HOUR);
  assert.equal(f.sample(), true);
  f.advance(3 * HOUR);
  assert.deepEqual(f.held(), []);
  assert.equal(f.sample("warming"), true);
  assert.deepEqual(f.held(), []);
  assert.deepEqual(f.opened, []);
  f.advance(2 * HOUR);
  assert.deepEqual(f.held(), [], "elapsed time alone cannot prove the episode");
  assert.deepEqual(f.opened, []);
  assert.equal(f.sample("warming"), true);
  assert.deepEqual(f.held(), [{ view: VIEW, sinceMs: START + 7 * HOUR, skipped: 2, reason: "legacy warming" }]);
  assert.equal(f.opened.length, 1);
});
