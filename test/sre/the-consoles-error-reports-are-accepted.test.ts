/**
 * The Console's error reports named no template, so core refused every one from 2026-11-22 to 2026-12-28 and nothing said so.
 * Each test posts a real report body to the production route and reads the rows that route wrote.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { buildIncidentEventsRoute, INCIDENT_INGEST_ROUTE_PATH } from "#src/lib/incident-events.js";
import { evaluateIncidentInvariants, invariantFindingLedgerLine, type IncidentInvariantRow } from "#src/lib/incident-invariants.js";
import { createService } from "#src/lib/service.js";
import { incidentEventFromLedgerRow, admitTemplatedEvents } from "#src/lib/sre-lane.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const HOUR = 60 * 60_000;
const RULE = "error-reports-refused";

/** The body the Console's instrumentation.ts sends, with the template it names. */
function report(kind: string, templateId?: string): Record<string, unknown> {
  return {
    source: "console", kind, ...(templateId === undefined ? {} : { template_id: templateId }), name: "TypeError", message: "render failed",
    route: "/repos/[id]", sha: "a".repeat(40), at: new Date(NOW).toISOString(),
  };
}

async function post(t: TestContext, bodies: Array<Record<string, unknown>>): Promise<{ statuses: number[]; rows: IncidentInvariantRow[]; dir: string }> {
  const { path, dir } = writeLedger([], { scope: t });
  const server = createService({ tokens: { read: "r", write: "w" }, routes: [buildIncidentEventsRoute({ ledgerPath: path }, fixedClock(NOW))] });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${INCIDENT_INGEST_ROUTE_PATH}`;
  const statuses: number[] = [];
  for (const body of bodies) {
    const answer = await fetch(url, { method: "POST", headers: { authorization: "Bearer w" }, body: JSON.stringify(body) });
    await answer.arrayBuffer();
    statuses.push(answer.status);
  }
  const rows = readFileSync(path, "utf8").split("\n").filter(Boolean)
    .map((line) => ({ ...(JSON.parse(line) as IncidentInvariantRow), ts: new Date(NOW).toISOString() }));
  return { statuses, rows, dir };
}

const refusals = (rows: IncidentInvariantRow[], now: number) => evaluateIncidentInvariants(rows, now).filter((finding) => finding.ruleId === RULE);

test("every report the Console sends is accepted and reaches the SRE lane under its own template", async (t) => {
  const sent: Array<[string, string]> = [
    ["exception", "console.server-error"], ["http_5xx", "console.server-error"],
    ["exception", "console.browser-error"], ["http_5xx", "console.browser-error"], ["latency", "console.browser-latency"],
  ];
  const { statuses, rows, dir } = await post(t, sent.map(([kind, id]) => report(kind, id)));
  assert.deepEqual(statuses, sent.map(() => 200));
  assert.deepEqual(rows.map((row) => [row.kind, row.template_id, row.route]), sent.map(([kind, id]) => [kind, id, "/repos/[id]"]));
  const events = rows.map((row) => incidentEventFromLedgerRow(row, "core")).filter((event) => event !== undefined);
  const lane = admitTemplatedEvents(events, { stateDir: dir, nowMs: NOW, log: () => {} });
  assert.equal(lane.events.length, sent.length, "the lane admits every accepted report");
  assert.deepEqual(refusals(rows, NOW + 60_000), [], "an accepted report is no refusal");
});

test("a console template is refused from any other source", async (t) => {
  const own = report("exception", "console.server-error");
  const { statuses } = await post(t, [own, { ...own, source: "gateway" }]);
  assert.equal(statuses[0]! < 300, true, "the same body from the Console is taken");
  assert.equal(statuses[1], 422);
});

test("one refused report files an incident that names its source, kind and reason, for an hour", async (t) => {
  const { statuses, rows } = await post(t, [report("exception")]);
  assert.deepEqual(statuses, [422]);
  const [finding] = refusals(rows, NOW + 60_000);
  assert.ok(finding);
  assert.match(finding.message, /^core refused 1 error report\(s\); first: source=console kind=exception reason=missing\./);
  const row = invariantFindingLedgerLine(finding, NOW) as unknown as Record<string, unknown>;
  assert.equal(row.template_id, "invariant.error-reports-refused");
  assert.equal(typeof row.fingerprint, "string");
  assert.deepEqual(refusals(rows, NOW + HOUR + 60_000), [], "an old refusal ends within the hour");
});
