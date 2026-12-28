// W1-T19744: an emergency stop whose record or log file cannot be read counts as active, and a person can clear it.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { checkEmergencyStop, createEmergencyStop } from "#src/lib/emergency-control.js";
import { EMERGENCY_STOP_CLEARED_LEDGER_STEP, EMERGENCY_STOP_ISSUED_LEDGER_STEP } from "#src/lib/ledger.js";
import {
  activeEmergencyStopsAt, buildEmergencyStopClearRoute, buildEmergencyStopStatusRoute, buildOperatorAgentProposalRegisterRoute, emergencyStopRows,
} from "#src/lib/operator-agent.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const STOP = createEmergencyStop({
  id: "estop-1", scope: "repository", scopeTarget: "acme/widgets", reason: "connector misbehaves", issuedBy: "operator:alice",
  issuedAt: "2026-12-28T10:00:00.000Z", clearPolicy: "explicit-clear-required", incidentReceiptId: "incident-1",
});
const issued = { ts: "2026-12-28T10:00:00.000Z", run_id: "PANEL-1", task_id: STOP.id, step: EMERGENCY_STOP_ISSUED_LEDGER_STEP, stop: STOP };
const cleared = { ts: "2026-12-28T11:00:00.000Z", run_id: "PANEL-2", task_id: STOP.id, step: EMERGENCY_STOP_CLEARED_LEDGER_STEP, stop_id: STOP.id };
const ARCHIVE = "ledger.2026-12-28T11-30-00-000Z.ndjson.gz";
const packed = (rows: object[]): Buffer => gzipSync(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
const active = (path: string) => activeEmergencyStopsAt(emergencyStopRows(path), NOW);
const admits = (path: string, repo = "acme/widgets") => checkEmergencyStop(active(path), { actionKind: "action-admission", repo }, NOW).ok;

async function call(route: { handler: (...args: never[]) => unknown }, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {}, url: "/" });
  return new Promise((resolve, reject) => {
    let status = 0;
    const res = {
      setHeader() {}, writeHead(code: number) { status = code; return res; },
      get statusCode() { return status; }, set statusCode(code: number) { status = code; },
      end(text: string) { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }); },
    };
    Promise.resolve((route.handler as unknown as (q: IncomingMessage, s: ServerResponse, c: object) => unknown)(
      req as unknown as IncomingMessage, res as unknown as ServerResponse, {})).catch(reject);
  });
}

const clearing = (stopId: string) => ({
  stopId, confirmation: { confirmedBy: "operator:alice", confirmedAt: new Date(NOW).toISOString() },
  health: { source: "preflight", status: "healthy", checkedAt: new Date(NOW).toISOString() }, revocation: { coverage: "complete" },
});

test("W1-T19744: a log archive that cannot be read keeps new actions refused, and a readable one does not", (scope) => {
  const ledger = writeLedger([], { scope });
  writeFileSync(join(ledger.dir, ARCHIVE), packed([cleared]));
  assert.equal(admits(ledger.path), true, "control: a readable archive with no open stop admits");
  const other = writeLedger([], { scope });
  writeFileSync(join(other.dir, ARCHIVE), packed([issued]).subarray(0, 30));
  assert.deepEqual(active(other.path).map((stop) => [stop.id, stop.scope]), [[`unread:${ARCHIVE}`, "fleet"]]);
  assert.equal(admits(other.path, "acme/another"), false);
});

test("W1-T19744: an archive that was merged into another one during the read holds nothing", () => {
  let reads = 0;
  const rows = emergencyStopRows("/state/ledger.ndjson", (_dir, _opts, onUnread) => {
    reads += 1;
    if (reads === 1) { onUnread?.(`/state/${ARCHIVE}`); return []; }
    return [issued, cleared];
  });
  assert.equal(reads, 2);
  assert.deepEqual(activeEmergencyStopsAt(rows, NOW), []);
});

test("W1-T19744: a live log that cannot be read keeps new actions refused, and the stops that can be read are still named", (scope) => {
  const ledger = writeLedger([], { scope });
  writeFileSync(join(ledger.dir, ARCHIVE), packed([issued]));
  rmSync(ledger.path);
  mkdirSync(ledger.path);
  assert.deepEqual(active(ledger.path).map((stop) => stop.id), [STOP.id, "unread:ledger.ndjson"]);
  const rows = [...emergencyStopRows(ledger.path), { ...cleared, stop_id: "unread:ledger.ndjson" }];
  assert.equal(activeEmergencyStopsAt(rows, NOW).length, 2, "clearing one failed read of the live file does not clear the next");
});

test("W1-T19744: a damaged stop row stands until it is cleared, and an intact copy of it wins", (scope) => {
  const text = JSON.stringify(issued);
  for (const damaged of [JSON.stringify({ ...issued, stop: { ...STOP, reason: undefined } }), JSON.stringify({ ...issued, stop: undefined }), text.slice(0, -20)]) {
    const ledger = writeLedger([], { scope });
    writeFileSync(ledger.path, `${damaged}\n`);
    assert.deepEqual(active(ledger.path).map((stop) => [stop.id, stop.scope]), [[STOP.id, "fleet"]], damaged);
    writeFileSync(ledger.path, `${damaged}\n${JSON.stringify(cleared)}\n`);
    assert.deepEqual(active(ledger.path), [], "a later clear row still applies");
    writeFileSync(ledger.path, `${damaged}\n${text}\n`);
    assert.deepEqual(active(ledger.path).map((stop) => [stop.id, stop.scope]), [[STOP.id, "repository"]]);
  }
});

test("W1-T19744: a damaged stop row that names no stop gets the same id on every read", (scope) => {
  const ledger = writeLedger([], { scope });
  writeFileSync(ledger.path, `${JSON.stringify({ step: EMERGENCY_STOP_ISSUED_LEDGER_STEP })}\n{"step":"${EMERGENCY_STOP_ISSUED_LEDGER_STEP}",\n`);
  const ids = active(ledger.path).map((stop) => stop.id);
  assert.equal(ids.length, 2);
  assert.ok(ids.every((id) => /^damaged:[0-9a-f]{16}$/.test(id)), ids.join());
  assert.deepEqual(active(ledger.path).map((stop) => stop.id), ids);
});

test("W1-T19744: other damaged lines, an empty log and a machine with no log hold nothing", (scope) => {
  const ledger = writeLedger([], { scope });
  assert.equal(admits(ledger.path), true);
  writeFileSync(ledger.path, `{"ts":"x","step":"panel.operator_agent_proposal","tex\n{"half\n`);
  assert.equal(admits(ledger.path), true);
  assert.equal(admits(join(ledger.dir, "missing", "ledger.ndjson")), true);
});

test("W1-T19744: the proposal route refuses, the status route shows the stop, and a confirmed clear lifts it", async (scope) => {
  const ledger = writeLedger([], { scope });
  writeFileSync(join(ledger.dir, ARCHIVE), packed([issued]).subarray(0, 30));
  const deps = { ledgerPath: ledger.path, now: () => NOW } as never;
  const id = `unread:${ARCHIVE}`;
  const shown = async () => ((await call(buildEmergencyStopStatusRoute(deps) as never)).body.active as Array<{ id: string }>).map((stop) => stop.id);
  const proposal = {
    proposalId: "p-1", repo: "acme/another", proposalText: "do it", confidence: 0.5, reasoning: "because", category: "fix",
    status: "pending", createdAt: new Date(NOW).toISOString(), evidence: [],
  };
  const refused = await call(buildOperatorAgentProposalRegisterRoute(deps) as never, { proposal });
  assert.deepEqual([refused.status, refused.body.error], [423, "emergency_stop_active"]);
  assert.deepEqual(await shown(), [id]);
  assert.equal((await call(buildEmergencyStopClearRoute(deps) as never, clearing(id))).status, 200);
  assert.deepEqual(await shown(), []);
  assert.equal((await call(buildOperatorAgentProposalRegisterRoute(deps) as never, { proposal })).status, 201);
});
