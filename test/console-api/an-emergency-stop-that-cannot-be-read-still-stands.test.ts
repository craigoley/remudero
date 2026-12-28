import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { join } from "node:path";
import { test } from "node:test";

import { checkEmergencyStop, createEmergencyStop } from "#src/lib/emergency-control.js";
import { EMERGENCY_STOP_CLEARED_LEDGER_STEP, EMERGENCY_STOP_ISSUED_LEDGER_STEP } from "#src/lib/ledger.js";
import { activeEmergencyStopsAt, buildOperatorAgentRoutes, emergencyStopRows } from "#src/lib/operator-agent.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const now = Date.now();
const at = new Date(now).toISOString();
const archiveName = "ledger.2026-09-01T00-00-00-000Z.ndjson.gz";
const issued = (id: string) => ({
  ts: at,
  step: EMERGENCY_STOP_ISSUED_LEDGER_STEP,
  stop: createEmergencyStop({ id, scope: "repository", scopeTarget: "owner/repo", reason: "incident in progress",
    issuedBy: "operator", issuedAt: at, clearPolicy: "explicit-clear-required", incidentReceiptId: `incident:${id}` }),
});
const cleared = (id: string) => ({ ts: at, step: EMERGENCY_STOP_CLEARED_LEDGER_STEP, stop_id: id });
const active = (path: string) => activeEmergencyStopsAt(emergencyStopRows(path), now);

test("W1-T19744: a log archive that cannot be read keeps new actions refused, and a readable one does not", (t) => {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-09-01T00:00:00.000Z", rows: [], gz: true }] });
  assert.equal(checkEmergencyStop(active(ledger.path), { actionKind: "action-admission" }, now).ok, true);
  writeFileSync(join(ledger.dir, archiveName), "damaged gzip archive");
  const stops = active(ledger.path);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].scope, "fleet");
  assert.equal(stops[0].clearPolicy, "explicit-clear-required");
  assert.match(stops[0].reason, /cannot read/);
  assert.equal(checkEmergencyStop(stops, { actionKind: "action-admission", repo: "another/repo" }, now).ok, false);
  ledger.append([cleared(stops[0].id)]);
  assert.deepEqual(active(ledger.path), []);
});

test("W1-T19744: a live log that cannot be read keeps new actions refused, and the stops that can be read are still named", (t) => {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-09-01T00:00:00.000Z", rows: [issued("archived-stop")], gz: true }] });
  renameSync(ledger.path, `${ledger.path}.saved`);
  mkdirSync(ledger.path);
  const stops = active(ledger.path);
  assert.equal(stops.length, 2);
  assert.ok(stops.some((stop) => stop.id === "archived-stop"));
  const unread = stops.find((stop) => stop.id !== "archived-stop")!;
  assert.equal(unread.scope, "fleet");
  assert.equal(checkEmergencyStop(stops, { actionKind: "action-admission", repo: "another/repo" }, now).ok, false);
  const again = active(ledger.path);
  assert.ok(again.some((stop) => stop.id !== "archived-stop" && stop.id !== unread.id), "a later failed live read has a fresh identity");
  assert.equal(activeEmergencyStopsAt([...emergencyStopRows(ledger.path), cleared(unread.id)], now).length, 2);
});

test("W1-T19744: a damaged stop row stands until it is cleared, and an intact copy of it wins", (t) => {
  const intact = issued("damaged-stop");
  const damaged = { ...intact, stop: { ...intact.stop, reason: null } };
  const ledger = writeLedger([damaged], { scope: t });
  assert.equal(active(ledger.path).length, 1);
  assert.equal(active(ledger.path)[0].id, intact.stop.id);
  assert.equal(active(ledger.path)[0].scope, "fleet");
  assert.deepEqual(activeEmergencyStopsAt([cleared(intact.stop.id), damaged], now), []);
  assert.equal(activeEmergencyStopsAt(emergencyStopRows(ledger.path), now + 365 * 86_400_000)[0].clearPolicy, "explicit-clear-required");
  ledger.append([cleared(intact.stop.id)]);
  assert.deepEqual(active(ledger.path), []);
  for (const rows of [[damaged, intact], [intact, damaged]]) {
    assert.deepEqual(activeEmergencyStopsAt(rows, now), [intact.stop]);
  }
  writeFileSync(ledger.path, JSON.stringify(intact).slice(0, -20) + "\n");
  assert.equal(active(ledger.path)[0].id, intact.stop.id, "a torn issuance retains its readable stop id");
  ledger.append([cleared(intact.stop.id)]);
  assert.deepEqual(active(ledger.path), []);
  writeFileSync(ledger.path, '{"step":"panel.emergency_stop_issued","stop":\n');
  const anonymous = active(ledger.path)[0];
  assert.ok(anonymous);
  assert.equal(active(ledger.path)[0].id, anonymous.id, "an unidentified torn row has a stable digest");
  ledger.append([cleared(anonymous.id)]);
  assert.deepEqual(active(ledger.path), []);
  const escaped = issued('stop:"escaped"');
  writeFileSync(ledger.path, JSON.stringify(escaped).slice(0, -20) + "\n");
  assert.equal(active(ledger.path)[0].id, escaped.stop.id);
  ledger.append([cleared(escaped.stop.id)]);
  assert.deepEqual(active(ledger.path), []);
  writeFileSync(ledger.path, '{"task_id":"stop-before-payload","step":"panel.emergency_stop_issued","stop":\n');
  assert.equal(active(ledger.path)[0].id, "stop-before-payload");
  ledger.append([cleared("stop-before-payload")]);
  assert.deepEqual(active(ledger.path), []);
  assert.deepEqual(activeEmergencyStopsAt([cleared("stop-missing-payload"), { step: EMERGENCY_STOP_ISSUED_LEDGER_STEP, task_id: "stop-missing-payload" }], now), []);
});

test("W1-T19744: the proposal route refuses, the status route shows the stop, and a confirmed clear lifts it", async (t) => {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-09-01T00:00:00.000Z", rows: [], gz: true }] });
  writeFileSync(join(ledger.dir, archiveName), "damaged gzip archive");
  const routes = buildOperatorAgentRoutes({ ledgerPath: ledger.path, now: () => now });
  async function request(method: "GET" | "POST", path: string, body?: unknown) {
    const route = routes.find((route) => route.method === method && route.path === `/v1/operator-agent${path}`);
    assert.ok(route);
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      headers: { authorization: "Bearer emergency-test-token" },
    });
    let status = 0;
    let text = "";
    const res = { writeHead(code: number) { status = code; return this; }, end(chunk: string) { text = chunk; } };
    await route.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, { params: {} });
    return { status, body: JSON.parse(text) };
  }
  const post = (path: string, body: unknown) => request("POST", path, body);
  const proposal = { proposalId: "proposal:unread", repo: "owner/repo", proposalText: "Increase worker capacity.", confidence: 0.96,
    reasoning: "Queue pressure is sustained.", category: "scale", status: "pending", createdAt: at, expiresAt: new Date(now + 86_400_000).toISOString(),
    evidence: [{ label: "Queue", value: "8", source: "run-ledger", observedAt: at, freshness: "verified" }] };
  const refused = await post("/proposals", { proposal });
  assert.equal(refused.status, 423);
  assert.equal(refused.body.error, "emergency_stop_active");
  const status = await request("GET", "/emergency/status");
  assert.equal(status.status, 200);
  const { active: stops } = status.body;
  assert.equal(stops.length, 1);
  assert.equal(stops[0].scope, "fleet");
  assert.equal((await post("/emergency/clear", { stopId: stops[0].id })).status, 400);
  const result = await post("/emergency/clear", { stopId: stops[0].id,
    confirmation: { confirmedBy: "operator", confirmedAt: at }, health: { source: "daemon-health", status: "healthy", checkedAt: at }, revocation: { coverage: "complete" } });
  assert.equal(result.status, 200);
  assert.equal(result.body.receipt.stopId, stops[0].id);
  assert.deepEqual(active(ledger.path), []);
  assert.equal((await post("/proposals", { proposal })).status, 201);
  assert.deepEqual((await request("GET", "/emergency/status")).body.active, []);
});

test("W1-T19744: other damaged lines, an empty log and a machine with no log hold nothing", (t) => {
  const ledger = writeLedger([], { scope: t });
  assert.deepEqual(active(ledger.path), []);
  assert.deepEqual(active(join(ledger.dir, "missing", "log")), []);
  appendFileSync(ledger.path, '{"step":"panel.other","payload":\nnot json\n{"step":"panel.emergency_stop_cleared",\n{"step":"panel.other","nested":{"step":"panel.emergency_stop_issued",\n');
  assert.deepEqual(active(ledger.path), []);
  ledger.append([{ step: "panel.other", stop: issued("unrelated").stop }]);
  assert.deepEqual(active(ledger.path), []);
  ledger.append([{ step: EMERGENCY_STOP_ISSUED_LEDGER_STEP, stop: null }]);
  assert.equal(active(ledger.path)[0].scope, "fleet", "the control still recognizes an issued stop without its payload");
});

test("unreadable state directory failures hold the fleet while an absent state directory does not", (t) => {
  const ledger = writeLedger([], { scope: t });
  const loop = join(ledger.dir, "loop");
  symlinkSync(loop, loop);
  assert.equal(active(join(loop, "log"))[0].scope, "fleet");
  const file = join(ledger.dir, "file");
  writeFileSync(file, "not a directory");
  assert.equal(active(join(file, "log"))[0].clearPolicy, "explicit-clear-required");
  assert.deepEqual(active(join(ledger.dir, "absent", "log")), []);
});
