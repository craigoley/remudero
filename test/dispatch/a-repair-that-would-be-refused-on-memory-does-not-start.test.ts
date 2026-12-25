// W1-T18968 — a repair that would be refused on memory does not start.
//
// OBSERVED 2026-12-24/25 (core): 18 of 65 hosted fix children in one day were let in by the host memory line, started, and
// were then refused by their own capacity claim. Each had already used its start, its memory and its turn. The numbers
// below are those of one of them, 2026-12-25T15:41Z: 4,263 MiB over the floor, eight live children, 7,446 MiB kept for them
// to grow, and a fix estimate of 1,322 MiB.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";

import { fixRoundReaderFor } from "#src/lib/adaptive-wip.js";
import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { createDetachedWorkHost, spawnRunChild } from "#src/lib/run-child.js";
import * as sweep from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = { step: string } & Record<string, unknown>;
const HEAD = "a".repeat(40);
const FLOOR = 3_072;
const FIX_MIB = 1_322;

afterEach(() => { sweep.installDetachedWorkHost(undefined); sweep.resetChildWork(); });

/** One real sweep pass over one red pull request whose fix child the host memory line has just let in. `availableMib` is
 *  what the container has free: the pass's own claim is granted, so only the check before the start can hold the child. */
async function admittedPass(t: TestContext, availableMib: number, hold: { inFlight?: string; precedence?: true } = {}) {
  const { dir: root } = ownedFixtureDir(t, "w1-t18968");
  const stateRoot = join(root, "state");
  const engineHash = "d".repeat(64);
  const engine = join(stateRoot, "engines", engineHash);
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha: HEAD, sourceHash: engineHash, builtAt: Date.now() }));
  const entry = join(engine, "entry.cjs");
  writeFileSync(entry, 'process.stdout.write("detached-work-v1:" + process.argv[3]);\n');
  const rows: Row[] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  const seen = { asked: [] as string[], starts: 0, inProcess: 0, releases: 0 };
  const host = createDetachedWorkHost({
    stateRoot, root, repoDir: root, repo: "fixture", log, readMode: () => "on",
    readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 9_000,
      waited_on: [{ what: "detached", kind: "fix-dispatch", settled_after_ms: 6_000 }] }],
    spawn: (input) => spawnRunChild({ ...input,
      reviewInFlight: () => { seen.asked.push("review in flight"); return hold.inFlight; },
      reviewPrecedence: () => { seen.asked.push("reviews first"); return hold.precedence && "reviews go first"; },
      fixCapacity: (id) => { seen.asked.push(`memory for ${id}`); return input.fixCapacity!(id); },
    }, {
      mainSha: async () => HEAD, engine: { isCurrent: () => true },
      launch: () => ({ kind: "bundle", argv: [entry], cwd: root, engineRoot: engine, reason: "fixture" }),
      reserve: async () => ({ id: "granted", releaseOccupancy: () => { seen.releases++; } }) as LearnedReservation,
      spawn: () => { seen.starts++; throw new Error("fixture stops at the child's start"); },
    }),
  });
  sweep.installDetachedWorkHost(host);
  const pr = { prNumber: 18968, prUrl: "https://github.com/o/fixture/pull/18968", taskId: "W1-T18968X", headSha: HEAD, checksState: "red",
    mergeState: "clean", reviewState: "none", unmetCriteria: [], priorStrikes: 0, ciFailures: [{ name: "ci", logTail: "red" }] } as unknown as sweep.OpenPrView;
  const deps = {
    ledgerPath: join(stateRoot, "ledger.ndjson"), runId: "SWEEP-T18968", detachFixWait: true,
    readLedger: () => rows, appendLine: (_path: string, row: Row) => { rows.push(row); }, log,
    arm: () => {}, close: () => assert.fail("a red PR cannot merge"), escalate: () => {},
    dispatchFix: () => { seen.inProcess++; },
    fixAdmissionLockDir: join(stateRoot, "fix-admission"), claimFixAdmission: () => ({ admitted: true }),
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib, floorMib: FLOOR }),
  } as unknown as sweep.SweepDeps;
  await withLiveWritesAllowed(async () => { await sweep.runSweep([pr], deps); await sweep.drainDetachedSweepActions(); });
  return { rows, seen, stateRoot, held: rows.filter((row) => row.step === sweep.FIX_CLAIM_YIELDED_STEP) };
}

test("W1-T18968 criterion 1: a repair that would be refused on memory is held before its child starts", async (t) => {
  const short = await admittedPass(t, FLOOR + 100);
  assert.equal(short.seen.starts, 0, "no child starts");
  assert.equal(short.seen.inProcess, 0, "and the round does not fall back into the daemon's own process");
  assert.equal(existsSync(join(short.stateRoot, "runs")), false, "no run is prepared");
  assert.equal(short.rows.some((row) => row.step === "sweep.fix.dispatch_failed"), false, "a held round is not a failed one");

  const room = await admittedPass(t, FLOOR + 64 * 1024);
  assert.equal(room.seen.starts, 1, "the same round starts when it fits");
  assert.deepEqual(room.held, []);
});

test("W1-T18968 criterion 2: a held repair gives its granted memory back at once, after reviews had their turn", async (t) => {
  const short = await admittedPass(t, FLOOR + 100);
  assert.equal(short.seen.releases, 1, "so no smaller start behind it waits on a round that does not run");
  assert.deepEqual(short.seen.asked, ["review in flight", "reviews first", "memory for granted"], "reviews are asked about first");
  assert.equal(existsSync(join(short.stateRoot, "admission-waits")), false, "it keeps no older place in the line, so it never outranks a review there");

  const yields = await admittedPass(t, FLOOR + 100, { precedence: true });
  assert.deepEqual(yields.held.map((row) => row.cause), ["review_precedence"], "a waiting review is the reason that is named");
});

test("W1-T18968 criterion 3: each held repair writes one row with the numbers it was held on", async (t) => {
  const { held } = await admittedPass(t, FLOOR + 100);
  assert.equal(held.length, 1);
  const { surface, cause, pr_number, head_sha, headroom_mib, live_child_charge_mib, live_child_count, pressure_floor_mib, reason } = held[0]!;
  assert.deepEqual({ surface, cause, pr_number, head_sha, headroom_mib, live_child_charge_mib, live_child_count, pressure_floor_mib },
    { surface: "child-admission", cause: "memory", pr_number: 18968, head_sha: HEAD, headroom_mib: 100, live_child_charge_mib: 0,
      live_child_count: 0, pressure_floor_mib: FLOOR });
  assert.equal(typeof held[0]!.fix_estimate_mib, "number");
  assert.match(String(reason), /would not fit: 100 MiB free over the floor, 0 MiB kept for 0 running workers to grow/);
  const ts = new Date().toISOString();
  const causes = (row: Row) => fixRoundReaderFor([{ ts, run_id: "DAEMON-1", ...row }])(0)?.refusedCauses;
  assert.deepEqual(causes(held[0]!), { capacity: 1 }, "the flow reader counts it as a memory refusal");
  assert.deepEqual(causes({ ...held[0]!, cause: "review_precedence" }), { review_precedence: 1 });
});

/** The memory store of a container with `count` other live children, each at `mib`, and the reservation just granted. */
function store(count: number, mib: number) {
  const ids = ["granted", ...Array.from({ length: count }, (_, n) => `other-${n}`)];
  const entries = ids.map((id): ReadingEntry => ({ id, owner: "core@c1", workerClass: "fix", estimateMib: FIX_MIB,
    estimateSource: { kind: "measured", samples: 50 }, status: "owned", ageMs: 60_000, sinceVerifiedMs: 1, walkComplete: true, path: `/store/${id}.json` }));
  const reading: HostMemoryReading = { state: "present", scope: "local", dir: "/store", entries, reservedMib: 0,
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: entries.length, unreadable: 0 } };
  const read = (path: string): string => {
    // A reservation without a child yet names the daemon, here this process.
    if (path === "/store/granted.json" || path === "/store/other-0.json") return JSON.stringify({ roots: [{ pid: process.pid, start: "proc:1" }], tree: [] });
    const n = Number(/other-(\d+)\.json$/.exec(path)?.[1] ?? /^\/proc\/50000(\d+)\//.exec(path)?.[1] ?? NaN);
    const pid = 5_000_000 + n;
    if (path.startsWith("/store/")) return JSON.stringify({ roots: [{ pid, start: `proc:${pid}0` }], tree: [] });
    if (path === `/proc/${pid}/stat`) return `${pid} (node) S 1 ${Array(17).fill("0").join(" ")} ${pid}0 0`;
    if (path === `/proc/${pid}/status`) return `VmRSS:\t${mib * 1024} kB\nVmSwap:\t0 kB\n`;
    throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
  };
  return (own: string | undefined, selfPid: number) => sweep.productionFixAdmissionResidents("/no-such-root", () => reading, read,
    () => ({ estimateMib: 173, samples: 50 }), () => ({ factor: 0.2, samples: 50 }), () => false, undefined, selfPid, own);
}

test("W1-T18968 criterion 4: the check before the start charges what the child's own check charges", () => {
  const residents = store(3, 322);
  const before = residents("granted", -1)!;
  assert.deepEqual(before.live!.map((child) => child.id), ["other-0", "other-1", "other-2"], "its own reservation is not another worker");
  assert.deepEqual(residents("granted", 5_999_999)!.live, before.live, "the child, a process of its own, reads the same list");
  assert.deepEqual(residents("granted", process.pid)!.live!.map((child) => child.id), ["other-1", "other-2"],
    "control: read as the daemon, a reservation it has not started yet would go uncharged");

  let asked: string | undefined;
  const held = sweep.fixStartCapacityHold({ ledgerPath: "/no-such-root/state/ledger.ndjson", fixProgressJudge: (() => undefined) as never },
    sweep.DEFAULT_SWEEP_POLICY, "granted", (own) => { asked = own; return before; });
  assert.equal(asked, "granted", "the granted reservation is named to the reader");
  if (held !== undefined) assert.equal(held.numbers.live_child_count, 3);
});

test("a process with no capacity reading starts the child, which asks for itself", () => {
  const deps = { ledgerPath: "/no-such-root/state/ledger.ndjson" };
  assert.equal(sweep.fixStartCapacityHold(deps, sweep.DEFAULT_SWEEP_POLICY, "granted"), undefined, "no readings at all");
  assert.equal(sweep.fixStartCapacityHold({ ...deps, readFixPressure: () => { throw new Error("no cgroup"); } }, sweep.DEFAULT_SWEEP_POLICY, "granted"),
    undefined, "readings that fail");
  assert.match(sweep.fixStartCapacityHold({ ...deps, readFixPressure: () => ({ availableMib: 0, floorMib: FLOOR, reason: "meminfo unreadable" }) },
    sweep.DEFAULT_SWEEP_POLICY, "granted")!.detail, /could not be read \(meminfo unreadable\)/, "an unreadable pressure is refused, as in the child");
});
