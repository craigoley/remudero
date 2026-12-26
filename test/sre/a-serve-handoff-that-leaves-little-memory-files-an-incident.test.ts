/**
 * W1-T19037: the supervisor writes the lowest free memory it read while two servers ran, and a handoff that left under an
 * eighth of the container's limit is an incident. OBSERVED 2026-12-25 22:47Z: free memory fell to 0.43 GiB between two
 * three-minute serve.memory rows, and nothing was filed. The falsifiers are the row without the reading and the rule without it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateIncidentInvariants, invariantFindingLedgerLine, SERVE_HANDOFF_MEMORY_DIP_RULE_ID, SERVE_MEMORY_STEP, type IncidentInvariantRow,
} from "#src/lib/incident-invariants.js";
import { GENERATION_MESSAGES, type GenerationMessage } from "#src/lib/serve-generation.js";
import { createServeSupervisor, type PreparedSlot, type ServeSupervisorOptions } from "#src/lib/serve-supervisor.js";

const GIB = 1024 ** 3;
const NEVER_MS = 60_000;
const LIMIT = 8_339_324_928;
const NOW = Date.parse("2026-12-25T22:49:00Z");

const at = (ms: number) => new Date(NOW - ms).toISOString();
const memoryRow = (limit: number | null = LIMIT): IncidentInvariantRow => ({ step: SERVE_MEMORY_STEP, ts: at(120_000), limit_bytes: limit });
const dips = (rows: IncidentInvariantRow[]) => evaluateIncidentInvariants(rows, NOW).filter((finding) => finding.ruleId === SERVE_HANDOFF_MEMORY_DIP_RULE_ID);

/** One real handoff between two fake generations: `lowest` is free only while the new one boots, 5 GiB at any other time. */
async function handoffRows(lowest: number, neverReady = false): Promise<IncidentInvariantRow[]> {
  const rows: IncidentInvariantRow[] = [];
  const shas: string[] = [];
  let booting = false;
  let bootReads = 0;
  let now = 0;
  const spawn: ServeSupervisorOptions["spawn"] = (command) => {
    const n = shas.push((JSON.parse(command.args[0]!) as PreparedSlot).sha);
    booting = n > 1;
    const messages: Array<(m: GenerationMessage) => void> = [];
    const exits: Array<(c: number | null, s: string | null) => void> = [];
    const reply = (type: string): void => queueMicrotask(() => messages.forEach((l) => l({ type })));
    return {
      pid: n,
      send: (m) => {
        if (m.type === GENERATION_MESSAGES.promote) reply(GENERATION_MESSAGES.promoted);
        if (m.type === GENERATION_MESSAGES.shed_workers) reply(GENERATION_MESSAGES.shed_workers_done);
        if (m.type === GENERATION_MESSAGES.restore_workers) reply(GENERATION_MESSAGES.restore_workers_done);
        if (m.type === GENERATION_MESSAGES.drain) queueMicrotask(() => exits.forEach((l) => l(0, null)));
      },
      onMessage: (l) => void messages.push(l),
      onExit: (l) => void exits.push(l),
      kill: () => exits.forEach((l) => l(null, "SIGKILL")),
    };
  };
  const supervisor = createServeSupervisor({
    coldSlot: { dir: "/cold", sha: "sha-1" },
    prepare: async () => ({ dir: "/slot-2", sha: "sha-2" }),
    spawn,
    get: async (socket, path) => {
      const n = Number(socket.split("/").pop());
      if (path.startsWith("/v1/ready") && n > 1 && (neverReady || bootReads < 3)) return { status: 503, body: "warming up" };
      if (path === "/v1/version") return { status: 200, body: JSON.stringify({ sha: shas[n - 1] }) };
      return { status: 200, body: JSON.stringify({ ready: true, criteria: [{ name: "read_model_warm", ok: true }] }) };
    },
    command: (slot) => ({ exec: "gen", execArgv: [], args: [JSON.stringify(slot)], cwd: slot.dir }),
    log: (step, extra) => void rows.push({ step, ts: at(60_000), ...extra }),
    exit: () => {},
    clock: { now: () => (now += 100), iso: () => new Date(now).toISOString() } as never,
    sleep: (ms) => (ms >= NEVER_MS ? new Promise<void>(() => {}) : Promise.resolve()),
    pollMs: 1, readyBoundMs: 5_000, drainBackstopMs: NEVER_MS, deferMs: NEVER_MS, shedBackstopMs: NEVER_MS,
    // The second reading of the boot is the low one; the last readings are high again.
    freeMemory: () => (booting && ++bootReads === 2 ? lowest : 5 * GIB),
    rss: () => 2 * GIB,
    peakRss: () => 2 * GIB,
    socketPathFor: (n) => `/sock/${n}`,
    hostPressure: async () => ({ memAvailableBytes: 64 * GIB, swapInPagesPerSec: 0, psiSomeAvg10: 0, psiFullAvg10: 0, unread: [], atMs: now }),
    upgradeThresholds: () => ({ hostReserveBytes: 2 * GIB, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10, psiFullAvg10Max: 2, staleMs: 600_000 }),
  });
  await supervisor.start();
  await supervisor.requestHandoff();
  await supervisor.shutdown("test");
  return rows;
}

test("W1-T19037 criterion 1: a handoff that briefly left 0.43 GiB files one incident that names the reading and the build", async () => {
  const lowest = Math.round(0.43 * GIB);
  const rows = await handoffRows(lowest);
  assert.equal(rows.find((row) => row.step === "serve.handoff_done")?.overlapLowestFreeBytes, lowest, "the lowest reading, not the last");
  const found = dips([memoryRow(), ...rows]);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.message, `serve's container was down to ${lowest} free bytes, limit ${LIMIT}, while two servers ran; ended with serve.handoff_done for sha-2`);
});

test("W1-T19037 criterion 2: a handoff that failed while memory was low files the incident too", async () => {
  const rows = await handoffRows(Math.round(0.43 * GIB), true);
  assert.equal(rows.some((row) => row.step === "serve.handoff_done"), false, "fixture: the new server never became ready");
  const found = dips([memoryRow(), ...rows]);
  assert.equal(found.length, 1);
  assert.match(found[0]!.message, /ended with serve\.handoff_aborted for sha-2$/);
});

test("W1-T19037 criterion 3: the incident names its catalog template, so the SRE lane can read it", async () => {
  const [finding] = dips([memoryRow(), ...(await handoffRows(Math.round(0.43 * GIB)))]);
  assert.ok(finding);
  const row = invariantFindingLedgerLine(finding, NOW) as unknown as Record<string, unknown>;
  assert.equal(row.template_id, "invariant.serve-handoff-memory-dip");
  assert.equal(typeof row.fingerprint, "string");
});

test("W1-T19037 guard: the nine other handoffs of 2026-12-24 and 25, and an unread limit or reading, file nothing", () => {
  const done = (free?: number): IncidentInvariantRow => ({ step: "serve.handoff_done", ts: at(60_000), toSha: "s", ...(free === undefined ? {} : { overlapLowestFreeBytes: free }) });
  for (const gib of [3.1, 1.44, 2.08, 3.07, 3.11, 3.49, 2.3, 2.03, 2.87]) assert.deepEqual(dips([memoryRow(), done(gib * GIB)]), [], `${gib} GiB`);
  assert.deepEqual(dips([memoryRow(null), done(1)]), [], "no limit was read");
  assert.deepEqual(dips([memoryRow(), done()]), [], "no free memory was read");
  assert.equal(dips([memoryRow(), done(LIMIT / 8 - 1)]).length, 1, "positive control: just under an eighth fires");
});
