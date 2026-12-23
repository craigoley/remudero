/**
 * W1-T18450 — A REVIEW STARTED BY HAND KEEPS ITS PLACE IN THE LINE FOR CPU. OBSERVED 2026-12-23: a review the sweep admits
 * takes every proof's turn from its admission. A review started by hand has no admission, so each of its proofs counted
 * from its own arrival and went behind every review in line. The hand review of #23486 waited more than 20 minutes that way.
 */
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { defaultAsyncProofSpawner, reviewAdmissionEnv, reviewLanePr, underHandedReviewAdmission } from "#src/lib/review.js";
import { proofCpuLine } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** 90% stalled leaves room for one proof, and without CPU counters nothing widens that. */
const HOST_FILES: Record<string, string> = { "/proc/pressure/cpu": "some avg10=90.00 avg60=90.00 avg300=90.00 total=1\n", "/proc/stat": "" };

/** A host whose CPU has one place for a proof, taken by a peer until `free()`; the real proof spawner reads it. */
function fullHost(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "hand-review-cpu-turn");
  const slots = join(dir, "slots"), leases = join(slots, "proof-cpu"), queue = `${leases}.queue`, peer = join(leases, "peer.json");
  mkdirSync(leases, { recursive: true });
  const before = { RMD_TEST_SLOT_DIR: process.env.RMD_TEST_SLOT_DIR, RMD_TEST_SLOT_PARENT: process.env.RMD_TEST_SLOT_PARENT, HOME: process.env.HOME };
  Object.assign(process.env, { RMD_TEST_SLOT_DIR: slots, HOME: dir });
  delete process.env.RMD_TEST_SLOT_PARENT; // A run that holds a test slot ignores this fixture's own slot folder.
  const real = fs.readFileSync;
  const read = t.mock.method(fs, "readFileSync", ((path: fs.PathOrFileDescriptor, ...rest: [never]) =>
    HOST_FILES[String(path)] ?? real(path, ...rest)) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => {
    read.mock.restore();
    syncBuiltinESMExports();
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  const tickets = (): Array<{ arrivedAt: string; turnAt?: string }> => (existsSync(queue) ? readdirSync(queue) : [])
    .map(name => JSON.parse(readFileSync(join(queue, name), "utf8")) as { arrivedAt: string; turnAt?: string });
  return {
    leases,
    take: () => { writeFileSync(peer, JSON.stringify({ pid: 4242, pidNs: "pid:[peer]", host: "peer" })); const now = new Date(); utimesSync(peer, now, now); },
    free: () => rmSync(peer),
    /** The tickets in line, once there are `count` of them. */
    waiting: async (count: number) => {
      for (let i = 0; i < 400; i++) { if (tickets().length === count) return tickets(); await sleep(25); }
      throw new Error(`the line never held ${count} proof(s): ${JSON.stringify(tickets())}`);
    },
  };
}

const proof = (cwd: string): Promise<string> => defaultAsyncProofSpawner(process.execPath, ["-e", ""], cwd, 30_000);

test("W1-T18450 criterion 1: a hand review's later proof goes ahead of a review that came after it", async (t) => {
  const host = fullHost(t), beganMs = Date.now();
  await underHandedReviewAdmission(async () => {
    host.take();
    const first = proof(host.leases);
    const [ticket] = await host.waiting(1);
    const turnMs = Date.parse(ticket!.turnAt!);
    assert.ok(turnMs >= beganMs && turnMs <= Date.parse(ticket!.arrivedAt), "the turn counts from the review's start");
    host.free();
    await first;

    host.take();
    const newer = proofCpuLine({ turnAtMs: Date.now() });
    t.after(() => newer.leave());
    assert.equal(newer.tryTake(), undefined);
    await sleep(20);
    const second = proof(host.leases);
    const line = await host.waiting(2);
    assert.ok(line.some(waiter => waiter.turnAt === ticket!.turnAt), "its second proof has the turn of its first");
    host.free();
    assert.equal(newer.tryTake(), undefined, "the review that came later leaves the free place to it");
    await second;
    const place = newer.tryTake();
    assert.ok(place, "then the later review starts");
    place.release();
  }, {});
});

test("W1-T18450 criterion 1: an admission this process cannot read counts as none", () => {
  const beganMs = Date.now(), env = { RMD_REVIEW_ADMITTED_AT_MS: "abc" };
  const turn = underHandedReviewAdmission(() => reviewLanePr.turnAtMs(), env);
  assert.ok(turn !== undefined && turn >= beganMs);
  assert.equal("RMD_REVIEW_ADMITTED_AT_MS" in env, false);
});

test("W1-T18450 criterion 2: invariant:an-admitted-review-keeps-its-turn", () => {
  const admittedAtMs = Date.now() - 40 * 60_000;
  assert.equal(underHandedReviewAdmission(() => reviewLanePr.admittedAtMs(), { RMD_REVIEW_ADMITTED_AT_MS: String(admittedAtMs) }), admittedAtMs);
  assert.equal(reviewLanePr.admitted({}, admittedAtMs, () => underHandedReviewAdmission(() => reviewLanePr.admittedAtMs(), {})), admittedAtMs);
  // A hand review gets a turn and no admission: its proofs keep the default wait for a test slot, and its child is handed none.
  underHandedReviewAdmission(() => {
    assert.deepEqual([reviewLanePr.admittedAtMs(), reviewLanePr.startedAtMs()], [undefined, undefined]);
    assert.equal(reviewAdmissionEnv({}).RMD_REVIEW_ADMITTED_AT_MS, undefined);
  }, {});
});
