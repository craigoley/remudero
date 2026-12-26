/**
 * A fix child's memory entry is found without parsing the contract of every kept run.
 *
 * OBSERVED 2026-12-26 on core: `fixChildEntryId` parsed and validated each contract under state/runs for every hand-off it
 * paired, on the daemon's loop, and held it for 4.3 s in half an hour.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { HostMemoryReading } from "#src/lib/host-memory-ledger.js";
import { RUN_CHILD_SCHEMA, writeSpec, type RunChildSpec } from "#src/lib/run-child-contract.js";
import { buildFixDispatchEnvelope, productionFixAdmissionResidents, type OpenPrView } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const RUNS = 60;
/** Holders a contract's JSON has to escape are found too. */
const HOLDERS = ["SWEEP-41", 'SWEEP-"quoted"\\holder'];

test("a fix child's memory entry is found by parsing only the contract that names its holder", (t) => {
  const { dir: root } = ownedFixtureDir(t, "fix-child-entry");
  const pr = { prNumber: 1, prUrl: "https://github.com/acme/remudero/pull/1", headSha: "46d78d6d", unmetCriteria: [] } as unknown as OpenPrView;
  const contract = (runId: string, holder: string): void => {
    const dir = join(root, "state", "runs", runId);
    mkdirSync(dir, { recursive: true });
    const envelope = buildFixDispatchEnvelope(pr, { unmetCriteria: [] } as never, { fixKey: "fix:1", decidedAtMs: 1,
      fixAdmissionOwner: { run_id: holder, pid: 7, host: "sweep-host", startedAt: "2026-12-26T00:00:00.000Z" } });
    writeSpec(dir, { schema: RUN_CHILD_SCHEMA, taskId: "W1-T1", runId, instance: "test", engine: { sourceHash: "test", sha: "test" },
      planSnapshotPath: "unused", reservationId: `entry-of-${runId}`, options: {},
      work: { kind: "fix-dispatch", inputs: { envelope } } } as RunChildSpec);
  };
  for (let run = 0; run < RUNS; run++) contract(`RUN-${run}`, `SWEEP-other-${run}`);
  HOLDERS.forEach((holder, k) => contract(`RUN-wanted-${k}`, holder));
  const reading: HostMemoryReading = { state: "present", scope: "local", dir: "/store", entries: [], reservedMib: 0,
    counts: { live: 0, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 } };
  const residents = productionFixAdmissionResidents(root, () => reading, () => { throw new Error("no entry is read"); },
    () => ({ estimateMib: 828, samples: 50 }), () => ({ factor: 0.2, samples: 50 }), () => false) as
    { childEntryOf?: (ownerRunId: string) => string | undefined } | undefined;

  let parsed = 0;
  const real = JSON.parse;
  t.mock.method(JSON, "parse", (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (text.includes('"fix-dispatch"')) parsed += 1;
    return real(text, reviver);
  });
  assert.deepEqual(HOLDERS.map((holder) => residents?.childEntryOf?.(holder)), ["entry-of-RUN-wanted-0", "entry-of-RUN-wanted-1"]);
  assert.equal(parsed, HOLDERS.length, `contracts parsed out of ${RUNS + HOLDERS.length}`);
  assert.equal(residents?.childEntryOf?.("SWEEP-4"), undefined, "a holder that only begins like another names no child");
  assert.equal(parsed, HOLDERS.length);
});
