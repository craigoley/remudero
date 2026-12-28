// GitHub sends core about 160 webhooks a minute, and a log row for each was 11% of all core wrote. These tests hold that the
// answered ones are one row a pass, that one still owed an answer keeps its own and comes first, and that no figure is lost.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  createRedeliveryMemory, GITHUB_DELIVERY_REDELIVERED_STEP, GITHUB_DELIVERY_STEP, loggedDeliveries, runGithubDeliveryLogPass, type DeliveryLogApi,
} from "#src/lib/github-delivery-log.js";
import { parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const id = (n: number): string => (3856109046673203200n + BigInt(n)).toString();
const delivery = (n: number, more: Row = {}): Row => ({
  id: id(n), guid: `guid-${n}`, delivered_at: `2026-12-28T10:00:0${n}Z`, redelivery: false, duration: n / 100, status_code: 202,
  event: "check_run", action: "completed", repository_id: 7, ...more,
});

/** GitHub's log with these deliveries, and what the pass asks of it. */
function githubLog(deliveries: Row[]): { api: DeliveryLogApi; posts: string[] } {
  const posts: string[] = [];
  return { posts, api: async (path, method) => {
    if (method === "POST") { posts.push(path); return { body: "" }; }
    return { body: path === "app/hook/config" ? { url: "https://core.example.test/v1/hooks/github" } : [...deliveries].reverse() };
  } };
}
async function passRows(t: TestContext, deliveries: Row[]): Promise<Row[]> {
  const rows: Row[] = [];
  await runGithubDeliveryLogPass({ stateDir: ownedFixtureDir(t, "answered-deliveries").dir, api: githubLog(deliveries).api,
    log: (step, fields) => void rows.push({ step, ...fields }) });
  return rows;
}

test("W1-T19728: the answered deliveries of a pass are one row with every duration", async (t) => {
  const rows = await passRows(t, [delivery(1), delivery(2, { event: "push", action: null }), delivery(3), delivery(4, { duration: null })]);
  assert.deepEqual(rows, [{ step: GITHUB_DELIVERY_STEP, hook_id: "app", delivery_id: id(4), status_code: 202, redelivery: false, deliveries: 4,
    first_delivery_id: id(1), first_delivered_at: "2026-12-28T10:00:01Z", delivered_at: "2026-12-28T10:00:04Z",
    by: [["check_run", "completed", 7, 202, [10, 30, null]], ["push", null, 7, 202, [20]]] }]);
});

test("W1-T19728: a delivery without a timely answer keeps its own row and comes before the answered ones", async (t) => {
  const open = [delivery(2, { status_code: 500, duration: 10 }), delivery(3, { status_code: undefined }), delivery(4, { status_code: 404 }),
    delivery(5, { duration: 10.2 }), delivery(6, { redelivery: true })];
  const rows = await passRows(t, [delivery(1), ...open, delivery(7)]);
  assert.deepEqual(rows.map((row) => [row.delivery_id, row.guid, row.deliveries]),
    [...open.map((row) => [row.id, row.guid, undefined]), [id(7), undefined, 2]]);
});

test("W1-T19728: a serve that starts anew redelivers what is owed from old rows and from summary rows", async (t) => {
  const failed = { hook_id: "app", delivery_id: id(1), guid: "guid-1", status_code: 500, duration_ms: 10_000, redelivery: false };
  const [answered] = await passRows(t, [delivery(2), delivery(3)]);
  const now = new Date().toISOString();
  for (const newest of [answered!, { hook_id: "app", delivery_id: id(3), guid: "guid-3", status_code: 202, duration_ms: 5, redelivery: false }]) {
    const { dir } = writeLedger([failed, newest].map((row) => ({ ts: now, run_id: "r", task_id: "t", ...row, step: GITHUB_DELIVERY_STEP })), { scope: t });
    const up = githubLog([]);
    const rows: Row[] = [];
    await runGithubDeliveryLogPass({ stateDir: dir, api: up.api, redelivery: createRedeliveryMemory(), log: (step, fields) => void rows.push({ step, ...fields }) });
    assert.deepEqual(up.posts, [`app/hook/deliveries/${id(1)}/attempts`]);
    assert.deepEqual(rows.map((row) => [row.step, row.delivery_id]), [[GITHUB_DELIVERY_REDELIVERED_STEP, id(1)]]);
  }
});

test("W1-T19728: a log request counts a summary row as the deliveries it stands for", async (t) => {
  const rows = await passRows(t, [delivery(1), delivery(2, { event: "push" }), delivery(3), delivery(4, { status_code: 500, duration: 10 })]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.flatMap(loggedDeliveries).map((row) => row.duration_ms), [10_000, 10, 30, 20]);
  const at = "2026-12-27T00:00:00.000Z";
  const { dir } = writeLedger(rows.map((row) => ({ ts: at, run_id: "r", task_id: "t", ...row })), { scope: t });
  const text = JSON.stringify({ instance: "core", since: "2026-12-26T23:00:00Z", form: "numbers", field: "duration_ms", steps: [GITHUB_DELIVERY_STEP] });
  const parsed = parseLogRequest(text);
  assert.ok(parsed.ok);
  assert.match(renderLogAnswer("r", text, (await answerLogRequests(dir, [parsed.request]))[0]!, at), /\| all \| 4 \| 10060 \|.*\| 10000 \|/);
});
