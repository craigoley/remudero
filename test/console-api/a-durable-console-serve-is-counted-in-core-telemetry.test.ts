import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { buildConsoleTelemetryRoute } from "#src/lib/console-telemetry.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("a durable console serve is counted in Core telemetry", async (t) => {
  const { dir } = ownedFixtureDir(t, "console-durable-telemetry");
  const ledgerPath = join(dir, "ledger.ndjson");
  const route = buildConsoleTelemetryRoute({ ledgerPath });
  const post = async (records: Array<Record<string, unknown>>) => {
    const req = new PassThrough();
    let status = 0;
    let body = "";
    const res = {
      writeHead(code: number) { status = code; },
      end(json: string) { body = json; },
    } as unknown as ServerResponse;
    const handled = route.handler(req as unknown as IncomingMessage, res, { params: {} });
    req.end(JSON.stringify({ records }));
    await handled;
    return { status, body: JSON.parse(body) as unknown };
  };

  const ordinary = { view: "now", key: "instance=core", cause: "poll" };
  const durable = { ...ordinary, servedFrom: "durable" };
  const accepted = await post([durable, ordinary]);
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body, { accepted: 2, dropped: 0 });

  const written = readFileSync(ledgerPath, "utf8");
  const rows = written.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(rows.map((row) => row.step), ["console.latency", "console.latency"]);
  assert.equal(rows[0]!.servedFrom, "durable");
  assert.equal(Object.hasOwn(rows[1]!, "servedFrom"), false);

  for (const servedFrom of ["cache", "", null, 1, ["durable"]]) {
    const refused = await post([durable, { ...ordinary, servedFrom }]);
    assert.equal(refused.status, 400, JSON.stringify(servedFrom));
    assert.deepEqual(refused.body, {
      error: "invalid_request",
      detail: "records[1].servedFrom must be durable",
    });
    assert.equal(readFileSync(ledgerPath, "utf8"), written);
  }
});
