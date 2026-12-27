/**
 * A fix child's memory entry is found without parsing the contract of every kept run.
 *
 * OBSERVED 2026-12-26 on core: `fixChildEntryId` parsed and validated each contract under state/runs for every hand-off it
 * paired, on the daemon's loop, and held it for 4.3 s in half an hour.
 * OBSERVED 2026-12-27 on core: reading them all for each lookup still held it for 10.4 s in 2.4 hours.
 */
import assert from "node:assert/strict";
import fs, { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { HostMemoryReading } from "#src/lib/host-memory-ledger.js";
import { RUN_CHILD_SCHEMA, writeSpec, type RunChildSpec } from "#src/lib/run-child-contract.js";
import { buildFixDispatchEnvelope, productionFixAdmissionResidents, type OpenPrView } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const RUNS = 60;
/** Holders a contract's JSON has to escape are found too. */
const HOLDERS = ["SWEEP-41", 'SWEEP-"quoted"\\holder'];

/** A state root whose runs hold contracts, and the production lookup over it. */
function keptRuns(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "fix-child-entry");
  const pr = { prNumber: 1, prUrl: "https://github.com/acme/remudero/pull/1", headSha: "46d78d6d", unmetCriteria: [] } as unknown as OpenPrView;
  const specPath = (runId: string): string => join(root, "state", "runs", runId, "spec.json");
  const contract = (runId: string, holder?: string, unmetCriteria: string[] = []): void => {
    const dir = join(root, "state", "runs", runId);
    mkdirSync(dir, { recursive: true });
    const envelope = buildFixDispatchEnvelope(pr, { unmetCriteria } as never, { fixKey: "fix:1", decidedAtMs: 1,
      ...(holder === undefined ? {} : { fixAdmissionOwner: { run_id: holder, pid: 7, host: "sweep-host", startedAt: "2026-12-26T00:00:00.000Z" } }) });
    writeSpec(dir, { schema: RUN_CHILD_SCHEMA, taskId: "W1-T1", runId, instance: "test", engine: { sourceHash: "test", sha: "test" },
      planSnapshotPath: "unused", reservationId: `entry-of-${runId}`, options: {},
      work: { kind: "fix-dispatch", inputs: { envelope } } } as RunChildSpec);
  };
  mkdirSync(join(root, "state", "runs"), { recursive: true });
  const reading: HostMemoryReading = { state: "present", scope: "local", dir: "/store", entries: [], reservedMib: 0,
    counts: { live: 0, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 } };
  const residents = productionFixAdmissionResidents(root, () => reading, () => { throw new Error("no entry is read"); },
    () => ({ estimateMib: 828, samples: 50 }), () => ({ factor: 0.2, samples: 50 }), () => false) as
    { childEntryOf?: (ownerRunId: string) => string | undefined } | undefined;
  return { contract, specPath, entryOf: (holder: string) => residents!.childEntryOf!(holder) };
}

/** The runs whose contract `act` reads, sorted. */
function contractsRead(t: TestContext, act: () => void): string[] {
  const read: string[] = [];
  const real = fs.readFileSync;
  const spy = t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof real>) => {
    const run = /runs\/([^/]+)\/spec\.json$/.exec(String(args[0]))?.[1];
    if (run !== undefined) read.push(run);
    return real(...args);
  }) as typeof real);
  syncBuiltinESMExports();
  try {
    act();
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  return read.sort();
}

test("a fix child's memory entry is found by parsing only the contract that names its holder", (t) => {
  const { contract, entryOf } = keptRuns(t);
  for (let run = 0; run < RUNS; run++) contract(`RUN-${run}`, `SWEEP-other-${run}`);
  HOLDERS.forEach((holder, k) => contract(`RUN-wanted-${k}`, holder));

  let parsed = 0;
  const real = JSON.parse;
  t.mock.method(JSON, "parse", (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (text.includes('"fix-dispatch"')) parsed += 1;
    return real(text, reviver);
  });
  assert.deepEqual(HOLDERS.map((holder) => entryOf(holder)), ["entry-of-RUN-wanted-0", "entry-of-RUN-wanted-1"]);
  assert.equal(parsed, HOLDERS.length, `contracts parsed out of ${RUNS + HOLDERS.length}`);
  assert.equal(entryOf("SWEEP-4"), undefined, "a holder that only begins like another names no child");
  assert.equal(parsed, HOLDERS.length);
});

test("a later fix child lookup reads only the contracts whose holder is not known yet", (t) => {
  const { contract, entryOf } = keptRuns(t);
  contract("RUN-plain");
  for (let run = 0; run < 3; run++) contract(`RUN-${run}`, `SWEEP-other-${run}`);
  assert.equal(contractsRead(t, () => assert.equal(entryOf("SWEEP-late"), undefined)).length, 4, "positive control: the first lookup reads them all");
  contract("RUN-late", "SWEEP-late");
  assert.deepEqual(contractsRead(t, () => assert.equal(entryOf("SWEEP-late"), "entry-of-RUN-late")), ["RUN-late"]);
  assert.deepEqual(contractsRead(t, () => assert.equal(entryOf("SWEEP-other-1"), "entry-of-RUN-1")), ["RUN-1"]);
});

test("a contract that does not settle its holder is read again on every fix child lookup", (t) => {
  const { contract, specPath, entryOf } = keptRuns(t);
  contract("RUN-quotes", "SWEEP-real", ['a criterion that mentions "fixAdmissionOwner":{"run_id":"SWEEP-fake"}']);
  contract("RUN-torn", "SWEEP-torn");
  writeFileSync(specPath("RUN-torn"), '{"schema":');
  const all = ["RUN-quotes", "RUN-torn"];
  assert.deepEqual(contractsRead(t, () => assert.equal(entryOf("SWEEP-none"), undefined)), all);
  assert.deepEqual(contractsRead(t, () => assert.equal(entryOf("SWEEP-real"), "entry-of-RUN-quotes")), ["RUN-quotes"]);
  contract("RUN-torn", "SWEEP-torn");
  assert.deepEqual(contractsRead(t, () => assert.equal(entryOf("SWEEP-torn"), "entry-of-RUN-torn")), all, "the whole contract is found once it is there");
  assert.equal(entryOf("SWEEP-fake"), undefined);
});

test("a run folder made again under the same name is read again by a fix child lookup", (t) => {
  const { contract, specPath, entryOf } = keptRuns(t);
  contract("RUN-again", "SWEEP-first");
  assert.equal(entryOf("SWEEP-first"), "entry-of-RUN-again");
  rmSync(join(specPath("RUN-again"), ".."), { recursive: true });
  assert.equal(entryOf("SWEEP-first"), undefined);
  contract("RUN-again", "SWEEP-second");
  assert.equal(entryOf("SWEEP-second"), "entry-of-RUN-again");
});
