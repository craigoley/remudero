import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { gardenStatePath } from "#src/lib/gardener.js";
import { runGardenerOverseer, type GardenerOverseerPorts } from "#src/lib/gardener-overseer.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-29T00:00:00Z");
type Row = Record<string, unknown>;

/** Five hourly passes of `name`, each with its registry row unless the loop never was a registered garden. */
function passes(name: string, registry: boolean): Row[] {
  return Array.from({ length: 5 }, (_, i) => T0 + i * HOUR).flatMap((at) => [
    { step: `${name}.scorecard`, name, ts: fixedClock(at).iso() },
    ...(registry ? [{ step: "garden.pass", name, exit: 0, ts: fixedClock(at).iso() }] : []),
  ]);
}

function world(t: TestContext, rows: Row[], registry: { names: readonly string[] | undefined }) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}removed-gardener-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let now = T0;
  const logs: Row[] = [];
  const closes: Array<{ url: string; comment: string }> = [];
  const deps: GardenerOverseerPorts = {
    stateDir,
    clock: { now: () => now, date: () => fixedClock(now).date(), iso: () => fixedClock(now).iso() },
    readRows: () => rows,
    registeredGardenNames: () => registry.names,
    log: (step, extra) => logs.push({ step, ts: fixedClock(now).iso(), ...extra }),
    escalate: () => "https://github.com/o/r/issues/1",
    stateMtime: () => undefined,
    closeIssue: (url, comment) => { closes.push({ url, comment }); },
    readEscalationRows: () => logs,
  };
  return {
    stateDir, closes,
    passAt: (hour: number) => { now = T0 + hour * HOUR; runGardenerOverseer(deps); },
    told: (name: string) => logs.filter((row) => row.gardener === name && /\.(noticed|escalated)$/.test(String(row.step))).map((row) => row.step),
  };
}

test("a gardener the registry no longer lists is never reported as silent", (t) => {
  const w = world(t, [...passes("alpha", true), ...passes("beta", true)], { names: ["beta"] });
  writeFileSync(gardenStatePath(w.stateDir, "alpha"), JSON.stringify({ classes: {}, lastCheap: "c" }));
  for (const hour of [12, 13, 16]) w.passAt(hour);
  assert.deepEqual(w.told("beta"), ["gardener_overseer.noticed", "gardener_overseer.escalated"], "control: a listed gardener's silence is told");
  assert.deepEqual(w.told("alpha"), []);
});

test("the open page of a gardener that was removed is closed and says why", (t) => {
  const registry: { names: readonly string[] } = { names: ["alpha", "beta"] };
  const rows = passes("alpha", true);
  const w = world(t, rows, registry);
  for (const hour of [12, 13, 16]) w.passAt(hour);
  assert.deepEqual(w.told("alpha"), ["gardener_overseer.noticed", "gardener_overseer.escalated"]);
  assert.equal(w.closes.length, 0, "a gardener that is still listed keeps its page");

  registry.names = ["beta"];
  w.passAt(17);
  assert.equal(w.closes.length, 1);
  assert.equal(w.closes[0]!.url, "https://github.com/o/r/issues/1");
  assert.match(w.closes[0]!.comment, /^The alpha gardener is no longer one of the gardens this daemon runs/);
  w.passAt(18);
  assert.equal(w.closes.length, 1, "its page is closed once");
});

test("a removed gardener whose last pass failed is not reported either", (t) => {
  const failed = { step: "alpha.gardener_failed", error: "boom" };
  const w = world(t, [...passes("alpha", true), { ...failed, ts: fixedClock(T0 + 5 * HOUR).iso() }, { ...failed, ts: fixedClock(T0 + 6 * HOUR).iso() }], { names: ["beta"] });
  for (const hour of [7, 8, 9]) w.passAt(hour);
  assert.deepEqual(w.told("alpha"), []);
});

test("a loop that never was a registered garden is still reported when it goes silent", (t) => {
  const w = world(t, passes("gamma", false), { names: ["beta"] });
  for (const hour of [12, 13, 16]) w.passAt(hour);
  assert.deepEqual(w.told("gamma"), ["gardener_overseer.noticed", "gardener_overseer.escalated"]);
});

for (const [said, names] of [["unreadable", undefined], ["empty", []]] as const) {
  test(`an ${said} registry removes no gardener`, (t) => {
    const w = world(t, passes("alpha", true), { names });
    for (const hour of [12, 13, 16]) w.passAt(hour);
    // An empty registry admits no pass row, so its scorecards alone carry the cadence here.
    assert.deepEqual(w.told("alpha"), ["gardener_overseer.noticed", "gardener_overseer.escalated"]);
  });
}
