import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { realWriteAtomicIo } from "#src/lib/fs-race-safe.js";
import { openMemoryReservation } from "#src/lib/host-memory-ledger.js";
import { publishReviewDemand, REVIEW_DEMAND_SUBDIR } from "#src/lib/host-memory-priority.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

function slotDirectory(t: TestContext): string {
  const slot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}host-memory-permissions-`));
  t.after(() => rmSync(slot, { recursive: true, force: true }));
  return join(slot, "host-memory");
}

const demand = { eligible: 0, laneReady: 0, oldestEligibleSince: null };
const writers = [
  {
    name: "reservation",
    directories: (dir: string) => [dir],
    write: (dir: string, log?: (event: Record<string, unknown>) => void) =>
      openMemoryReservation({ workerClass: "test" }, { location: () => ({ dir, scope: "host" }), log }).published,
  },
  {
    name: "review demand",
    directories: (dir: string) => [dir, join(dir, REVIEW_DEMAND_SUBDIR)],
    write: (dir: string, log?: (event: Record<string, unknown>) => void) =>
      Boolean(publishReviewDemand(demand, { location: () => ({ dir, scope: "host" }), log })),
  },
];

for (const writer of writers) {
  test(`test/ci/suites/the-shared-host-memory-slot-dir-is-writable-by-every-user.test.ts: ${writer.name} creates shared directories under umask 022`, (t) => {
    const dir = slotDirectory(t);
    const previousUmask = process.umask(0o022);
    try {
      assert.equal(writer.write(dir), true);
    } finally {
      process.umask(previousUmask);
    }
    for (const path of writer.directories(dir)) assert.equal(statSync(path).mode & 0o777, 0o777, path);
  });

  test(`W1-T11292 criterion 2: the ${writer.name} owner's next write widens existing directories`, (t) => {
    const dir = slotDirectory(t);
    assert.equal(writer.write(dir), true);
    for (const path of writer.directories(dir)) chmodSync(path, 0o755);

    assert.equal(writer.write(dir), true);
    for (const path of writer.directories(dir)) assert.equal(statSync(path).mode & 0o777, 0o777, path);
  });

  test(`W1-T11292 criterion 2: ${writer.name} reports a non-owner's EACCES without throwing`, (t) => {
    const dir = slotDirectory(t);
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const nonOwnerUid = statSync(dir).uid + 1;
    t.mock.method(process as typeof process & { getuid: () => number }, "getuid", () => nonOwnerUid);
    const deniedWrite = t.mock.method(realWriteAtomicIo, "writeFileSync", (path: string) => {
      throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
    });
    const diagnostics: Record<string, unknown>[] = [];

    assert.equal(writer.write(dir, (event) => diagnostics.push(event)), false);
    assert.equal(deniedWrite.mock.callCount(), 1);
    assert.ok(diagnostics.some((event) => String(event.reason).includes("EACCES")));
    assert.equal(statSync(dir).mode & 0o777, 0o755);
  });
}
