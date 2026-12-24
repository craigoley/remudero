/**
 * W1-T18601: the memory budget charges another instance's daemon its measured growth, read from the samples that daemon
 * publishes in the shared host-memory directory. Unreadable, old or too few samples keep the unmeasured allowance.
 *
 * OBSERVED 2026-12-24 on core: 3.4 unmeasured daemons per verdict, 1 GiB each, while each of them samples itself about
 * once a minute. The daemons here write through the real store and the real io, into one shared directory.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { createDaemonFootprint, daemonFootprintIo, daemonFootprintPath } from "#src/lib/daemon-footprint.js";
import type { ReadingEntry } from "#src/lib/host-memory-ledger.js";
import {
  defaultShadowMemoryPorts,
  evaluateShadowMemory,
  gatherShadowInputs,
  type HostMemoryBudgetPolicy,
} from "#src/lib/host-memory-shadow.js";
import { publishingFootprintIo, sharedDaemonFootprintPath } from "#src/lib/shared-daemon-footprint.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MIB = 1024 * 1024;
const MIN = 60_000;
const NOW = Date.parse("2026-12-24T05:30:00Z");
const POLICY: HostMemoryBudgetPolicy = {
  mode: "shadow", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2, serveColdStartReserveMib: 6144, uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6, staleReadingMs: 10 * MIN,
};

function sharedDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}shared-footprint-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const io = { ...daemonFootprintIo, observeCalibration: undefined };

/** A daemon of `instance` that samples itself once a minute, its last sample `endedAgoMs` before NOW. */
function publish(dir: string, instance: string, mib: readonly number[], endedAgoMs = MIN, boot = NOW - 5 * 60 * MIN): void {
  const store = createDaemonFootprint(daemonFootprintPath(join(dir, "state", instance)),
    publishingFootprintIo(() => sharedDaemonFootprintPath(dir, instance), io), { boot });
  mib.forEach((size, i) => {
    assert.deepEqual(store.record({ at: NOW - endedAgoMs - (mib.length - 1 - i) * MIN, bytes: size * MIB, pid: 123 }), { persisted: true });
  });
}

/** Core's verdict beside one running worker of `instance`. */
function beside(dir: string, instance = "remudero-console-state") {
  const entry: ReadingEntry = {
    id: "foreign", owner: `${instance}@c9`, workerClass: "implement", estimateMib: 1000, estimateSource: { kind: "measured", samples: 30 },
    status: "owner-verified", ageMs: MIN, sinceVerifiedMs: 1000, walkComplete: true, path: join(dir, "foreign.json"), rootPids: [],
  } as ReadingEntry;
  const ports = {
    ...defaultShadowMemoryPorts(), clock: fixedClock(NOW), instance: () => "state2", daemonPid: () => undefined, readTail: () => "",
    readLedger: () => ({ state: "present" as const, scope: "host" as const, dir, entries: [entry], reservedMib: 1000,
      counts: { live: 1, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 } }),
    policy: () => POLICY, estimate: () => 900, typical: () => 600, listStateDir: () => [], writeFile: () => {}, write: () => {},
  };
  const inputs = gatherShadowInputs({ workerClass: "implement", root: join(dir, "core"), estimateMib: 0 }, ports, POLICY);
  const verdict = evaluateShadowMemory(inputs, POLICY);
  return {
    growth: inputs.daemonGrowth.find((g) => g.instance === instance)!,
    unmeasured: verdict.uncertainty.find((u) => u.kind === "daemon-growth-unmeasured")?.detail?.filter((d) => d.startsWith(`${instance}:`)) ?? [],
    available: verdict.numbers.marginMib + (verdict.numbers.daemonGrowthMib ?? 0),
  };
}

test("W1-T18601 criterion 1: another daemon's published samples are charged as its measured growth, not the allowance", (t) => {
  const dir = sharedDir(t);
  const before = beside(dir);
  assert.equal(before.growth.growthMib, undefined);
  assert.equal(before.unmeasured.length, 1, "the control: nothing published, so the allowance stands");

  publish(dir, "remudero-console-state", [600, 640, 900, 700, 620, 610, 600]);
  const after = beside(dir);
  assert.equal(after.growth.growthMib, 300, "its last hour's peak less its newest sample");
  assert.equal(after.growth.typicalMib, 20, "its median less its newest sample");
  assert.equal(after.growth.samples, 7);
  assert.deepEqual(after.unmeasured, []);
  assert.equal(before.available - after.available, 1024 - 300, "the budget sets aside the measured 300 MiB instead of 1,024");
});

test("W1-T18601 criterion 2: missing, torn, old or too few samples keep the allowance and name why", (t) => {
  const dir = sharedDir(t);
  const reasonOf = () => { const seen = beside(dir); assert.equal(seen.growth.growthMib, undefined); assert.equal(seen.unmeasured.length, 1); return seen.unmeasured[0]!; };
  assert.match(reasonOf(), /published footprint: ENOENT$/);

  const path = sharedDaemonFootprintPath(dir, "remudero-console-state");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{"samples":[');
  assert.match(reasonOf(), /published footprint: unparseable$/);
  writeFileSync(path, '{"samples":[]}');
  assert.match(reasonOf(), /published footprint: no sample$/);
  writeFileSync(path, '{"samples":[],"boots":7}');
  assert.match(reasonOf(), /published footprint: boots is not an array$/);

  publish(sharedDirInto(dir, "old"), "remudero-console-state", [600, 640, 900, 700, 620, 610, 600], 11 * MIN);
  writeFileSync(path, readFileSync(sharedDaemonFootprintPath(join(dir, "old"), "remudero-console-state")));
  assert.match(reasonOf(), /published footprint: stale: its newest sample is 660s old$/);

  publish(sharedDirInto(dir, "few"), "remudero-console-state", [600, 640, 610]);
  writeFileSync(path, readFileSync(sharedDaemonFootprintPath(join(dir, "few"), "remudero-console-state")));
  assert.match(reasonOf(), /published footprint: 3 daemon footprint sample\(s\) in the last hour$/);
});

function sharedDirInto(dir: string, name: string): string {
  mkdirSync(join(dir, name), { recursive: true });
  return join(dir, name);
}

test("W1-T18601 criterion 3: a daemon that just booted is charged what its earlier boots grew", (t) => {
  const dir = sharedDir(t);
  // The earlier boot grew by 500 MiB, 20 minutes in; this one is 3 minutes old and has grown by 100.
  publish(dir, "remudero-console-state", [400, 900], 40 * MIN, NOW - 61 * MIN);
  publish(dir, "remudero-console-state", [400, 500], MIN, NOW - 3 * MIN);
  const { growth, unmeasured } = beside(dir);
  assert.equal(growth.phase, "boot");
  assert.equal(growth.growthMib, 400);
  assert.deepEqual(unmeasured, []);
});

test("W1-T18601 criterion 4: a failed publish is named once and never costs the daemon its own samples", (t) => {
  const dir = sharedDir(t);
  const events: Array<Record<string, unknown>> = [];
  let open = false;
  const own = daemonFootprintPath(join(dir, "state"));
  const store = createDaemonFootprint(own, publishingFootprintIo(() => {
    if (!open) throw new Error("no shared directory");
    return sharedDaemonFootprintPath(dir, "site/state");
  }, io, (event) => { events.push(event); }), { boot: NOW });
  const record = (at: number) => assert.deepEqual(store.record({ at, bytes: MIB, pid: 1 }), { persisted: true });
  record(NOW); record(NOW + 1);
  assert.deepEqual(events, [{ event: "shared_daemon_footprint.publish_failed", reason: "no shared directory" }]);
  assert.equal(JSON.parse(readFileSync(own, "utf8")).samples.length, 2);
  open = true;
  record(NOW + 2);
  assert.equal(readFileSync(join(dir, "daemon-footprints", "site_state.json"), "utf8"), readFileSync(own, "utf8"), "the name stays one file name");
});
