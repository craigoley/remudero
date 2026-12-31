import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import {
  SELECTOR_SHADOW_CHECKS_FILE,
  SELECTOR_SHADOW_CHECK_TTL_MS,
  runSelectorShadowGardener,
  type SelectorShadowReplay,
  type SelectorShadowRun,
} from "#src/lib/selector-shadow-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const FILE = "test/missed.test.ts";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const pull = { number: 7, state: "open", merged_at: null, base: { sha: BASE } };
const selected: NonNullable<SelectorShadowReplay["selectAtMain"]> = async (_run, files) => ({
  record: { fullRun: false, floorSize: 10, narrowSize: 3,
    failures: files.map((file) => ({ file, floor: "selected", narrow: "selected" })) },
  reasons: [],
});

function harness(t: TestContext) {
  const root = ownedFixtureDir(t, "stored-selector-base").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "test"));
  let nowMs = Date.parse("2026-12-29T00:00:00Z");
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const deps = {
    stateDir, repoRoot: root, clock: clockFromMillisFn(() => nowMs),
    openWorkspace: (): never => { throw new Error("injected selection needs no checkout"); },
    log: (step: string, extra?: Record<string, unknown>) => {
      events.push({ step, extra });
      appendLedger(join(stateDir, "ledger.ndjson"), { run_id: "GARDEN-test", task_id: "DAEMON", step, ...extra });
    },
  };
  const pass = (runs: SelectorShadowRun[] = [], replay?: SelectorShadowReplay) =>
    runSelectorShadowGardener(deps, () => runs, () => { throw new Error("changed paths unavailable in this repair fixture"); }, () => "W1-T1",
      () => [], undefined, undefined, { replay });
  const run: SelectorShadowRun = {
    id: 1, headSha: HEAD,
    log: Array.from({ length: 8 }, (_, i) => [
      `coverage-shard (${i + 1}/8)\tAFFECTED-SUITES-SHADOW: ${JSON.stringify({ fullRun: false, floorSize: 10, narrowSize: 3,
        failures: i === 0 ? [{ file: FILE, floor: "selected", narrow: "missed", retry: "failed" }] : [] })}`,
      `coverage-shard (${i + 1}/8)\tSELECTOR-SHADOW-JOB: conclusion=${i === 0 ? "failure" : "success"}`,
    ].join("\n")).join("\n"),
  };
  return { pass, run,
    expire: () => { nowMs += SELECTOR_SHADOW_CHECK_TTL_MS; },
    rows: (step: string) => events.filter((e) => e.step === step).map((e) => e.extra),
    checks: () => JSON.parse(readFileSync(join(stateDir, SELECTOR_SHADOW_CHECKS_FILE), "utf8")),
  };
}

test("W1-T19805: the repair check of a miss without a base takes the base from its head commit", async (t) => {
  const h = harness(t);
  assert.equal((await h.pass([h.run])).narrow.missed, 1, "store the miss before enabling repair checks");
  const calls: string[][] = [];
  const report = await h.pass([], {
    owner: "o", repo: "r",
    readJson: async (args) => {
      calls.push(args);
      return args[1] === `repos/o/r/commits/${HEAD}/pulls` ? [pull] : { workflow_runs: [] };
    },
    selectAtMain: async (run, failed) => {
      assert.deepEqual(run, { id: 1, headSha: HEAD, baseSha: BASE, prNumber: 7 });
      assert.deepEqual(failed, [FILE]);
      return selected(run, failed);
    },
  });
  assert.equal(calls.filter((args) => args[1] === `repos/o/r/commits/${HEAD}/pulls`).length, 1);
  assert.equal(report.narrow.missed, 0);
  assert.equal(report.observations.repaired, 1);
  assert.deepEqual(h.rows("selector-shadow.repair_unchecked"), []);
});

test("W1-T19805: a miss whose base cannot be found stays charged and is recorded once", async (t) => {
  for (const pulls of [[], [{ ...pull, state: "closed" }], [pull, { ...pull, number: 8 }], [{ ...pull, base: {} }]]) {
    const h = harness(t);
    await h.pass([h.run]);
    let reads = 0;
    let selections = 0;
    const replay: SelectorShadowReplay = {
      owner: "o", repo: "r",
      readJson: async (args) => {
        if (args[1] === `repos/o/r/commits/${HEAD}/pulls`) { reads++; return pulls; }
        return { workflow_runs: [] };
      },
      selectAtMain: async (run, files) => { selections++; return selected(run, files); },
    };
    for (let pass = 0; pass < 3; pass++) {
      const report = await h.pass([], replay);
      assert.equal(report.narrow.missed, 1);
      assert.equal(report.observations.repaired, 0);
      assert.equal(report.verdict, "misses");
      h.expire();
    }
    assert.equal(reads, 1, "a definitive answer survives later passes and the repair-answer TTL");
    assert.equal(selections, 0, "no selection is attempted without an exact base");
    const rows = h.rows("selector-shadow.repair_unchecked");
    assert.equal(rows.length, 1);
    assert.equal(typeof rows[0]!.reason, "string");
    assert.ok(String(rows[0]!.reason).includes(HEAD));
    assert.deepEqual(h.checks().unresolvedBases, { "1": rows[0]!.reason }, "the miss keeps the resolver's reason");
    assert.deepEqual(h.checks().repaired, {}, "an unresolved base is never a repair answer");
  }
});

test("a failed stored-miss base read is retried, including a malformed GitHub response", async (t) => {
  for (const failure of [new Error("GitHub unavailable"), { message: "Not Found" }]) {
    const h = harness(t);
    await h.pass([h.run]);
    let reads = 0;
    const replay: SelectorShadowReplay = {
      owner: "o", repo: "r",
      readJson: async (args) => {
        if (args[1] !== `repos/o/r/commits/${HEAD}/pulls`) return { workflow_runs: [] };
        reads++;
        if (reads > 1) return [pull];
        if (failure instanceof Error) throw failure;
        return failure;
      },
      selectAtMain: async (run, files) => {
        assert.equal(run.baseSha, BASE);
        return selected(run, files);
      },
    };
    assert.equal((await h.pass([], replay)).narrow.missed, 1);
    assert.deepEqual(h.checks().unresolvedBases, {});
    assert.match(String(h.rows("selector-shadow.repair_unchecked")[0]!.error), /GitHub unavailable|no pull request list/);
    assert.equal((await h.pass([], replay)).narrow.missed, 0);
    assert.equal(reads, 2, "a failed read is not an answer and is retried next pass");
  }
});

test("a stored miss with its own base needs no head-to-pull lookup", async (t) => {
  const h = harness(t);
  await h.pass([{ ...h.run, baseSha: BASE, prNumber: 7 }]);
  const report = await h.pass([], {
    owner: "o", repo: "r",
    readJson: async (args) => {
      assert.ok(args[1]!.includes("/actions/workflows/"));
      return { workflow_runs: [] };
    },
    selectAtMain: async (run, files) => {
      assert.equal(run.baseSha, BASE);
      return selected(run, files);
    },
  });
  assert.equal(report.narrow.missed, 0);
});
