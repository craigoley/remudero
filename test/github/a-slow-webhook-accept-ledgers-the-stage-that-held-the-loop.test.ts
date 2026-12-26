/**
 * W1-T18855 — A SLOW WEBHOOK ACCEPT LEDGERS THE STAGE THAT HELD THE LOOP, TAGGED BY THE SURFACE THAT ANSWERED IT.
 *
 * acceptGithubDelivery times each stage (wakes, marker_pending, write_marker, journal_changed_head, dedup_record);
 * past 100 ms it logs one `github.wake.slow` row with the surface, the total, the slowest stage and every stage's ms.
 * The refusals and the marker-before-ack order are unchanged.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { clockFromDateFn } from "#src/lib/clock.js";
import {
  ACCEPT_STAGES, acceptGithubDelivery, type GithubDeliveryChecks, type GithubDeliveryContext,
} from "#src/lib/github-delivery-accept.js";
import * as wake from "#src/lib/github-event-wake.js";

const SECRET = "w1-t18855-secret";
const MARKER = "/marker/o-r";

/** Holds the thread, as a stalled synchronous read does. */
function stall(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* held */ }
}

interface Rig {
  rows: Array<{ step: string; extra?: Record<string, unknown> }>;
  order: string[];
  deps: GithubDeliveryContext & { secret: string };
}

function rig(over: { checks?: Partial<GithubDeliveryChecks>; surface?: "route" | "listener"; secret?: string; semanticCheckMode?: "shadow" | "enforce" } = {}): Rig {
  const rows: Rig["rows"] = [];
  const order: string[] = [];
  const dedup = wake.createDeliveryDedupStore(10);
  const base = wake.githubDeliveryChecks();
  const checks: GithubDeliveryChecks = {
    ...base,
    journalChangedHead: async () => {},
    markerPending: (path) => { order.push("marker_pending"); return base.markerPending(path); },
    ...over.checks,
  };
  const deps: GithubDeliveryContext & { secret: string } = {
    secret: over.secret ?? SECRET, repository: "o/r", markerPath: MARKER,
    dedup: { has: (id) => dedup.has(id), record: async (id) => { order.push("dedup_record"); await dedup.record(id); } },
    semanticCheckMode: over.semanticCheckMode ?? "shadow", maxBodyBytes: 1024 * 1024, checks,
    writeMarker: async () => { order.push("write_marker"); },
    clock: clockFromDateFn(undefined),
    log: (step, extra) => { rows.push({ step, ...(extra ? { extra } : {}) }); },
    ...(over.surface ? { surface: over.surface } : {}),
  };
  return { rows, order, deps };
}

let deliveries = 0;
function headers(body: string, over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    "x-github-event": "pull_request", "x-github-delivery": `d-${++deliveries}`,
    "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`, ...over,
  };
}
const PR = JSON.stringify({ action: "opened", repository: { full_name: "o/r" }, pull_request: { number: 1, merged: false, head: { sha: "a".repeat(40) } } });

const slowRows = (r: Rig) => r.rows.filter((row) => row.step === "github.wake.slow");

test("W1-T18855 criterion 1: a slow accept ledgers one github.wake.slow row with surface, total and every stage", async () => {
  for (const surface of ["route", "listener"] as const) {
    const r = rig({ surface, checks: { wakes: (event, action, body) => { stall(130); return wake.githubDeliveryChecks().wakes(event, action, body); } } });
    const answer = await acceptGithubDelivery(PR, headers(PR), r.deps);
    assert.equal(answer.status, 202);
    const rows = slowRows(r);
    assert.equal(rows.length, 1, "one row per slow accept");
    const extra = rows[0]!.extra!;
    assert.equal(extra.surface, surface);
    assert.ok((extra.total_ms as number) >= 100, `total_ms ${String(extra.total_ms)}`);
    for (const stage of ACCEPT_STAGES) assert.equal(typeof extra[`${stage}_ms`], "number", `${stage}_ms is carried`);
    assert.ok((extra.wakes_ms as number) >= 100);
  }
  const fast = rig({ surface: "route" });
  await acceptGithubDelivery(PR, headers(PR), fast.deps);
  assert.equal(slowRows(fast).length, 0, "a fast accept ledgers no slow row");
});

test("W1-T18855 criterion 2: the slow row names a stalled marker check as its slowest stage", async () => {
  const r = rig({ surface: "listener", checks: { markerPending: () => { stall(130); return false; } } });
  await acceptGithubDelivery(PR, headers(PR), r.deps);
  const extra = slowRows(r)[0]!.extra!;
  assert.equal(extra.slowest_stage, "marker_pending");
  assert.ok((extra.slowest_ms as number) >= 100);
  assert.equal(extra.slowest_ms, extra.marker_pending_ms);
});

test("W1-T18855 criterion 3: a refused delivery keeps its status, body and check order", async () => {
  const cases: Array<{ name: string; body: string; hdr: Record<string, string | undefined>; secret?: string; status: number; answer: unknown }> = [
    { name: "bad signature", body: PR, hdr: headers(PR, { "x-hub-signature-256": "sha256=00" }), status: 401, answer: { error: "invalid_signature" } },
    { name: "invalid json", body: "{nope", hdr: headers("{nope"), status: 400, answer: { error: "invalid_json" } },
    { name: "wrong repository", body: JSON.stringify({ repository: { full_name: "x/y" } }), hdr: {}, status: 403, answer: { error: "repository_mismatch" } },
    { name: "unlisted event", body: PR, hdr: headers(PR, { "x-github-event": "ping" }), status: 202, answer: { error: "ignored" } },
    { name: "missing delivery id", body: PR, hdr: headers(PR, { "x-github-delivery": undefined }), status: 400, answer: { error: "missing_delivery_id" } },
  ];
  for (const c of cases) {
    const r = rig({ surface: "route" });
    const hdr = c.name === "wrong repository" ? headers(c.body) : c.hdr;
    const answer = await acceptGithubDelivery(c.body, hdr, r.deps);
    assert.equal(answer.status, c.status, c.name);
    assert.deepEqual(answer.body, c.answer, c.name);
    assert.deepEqual(r.order, [], `${c.name}: nothing is written`);
  }
  // A duplicate is answered after the first accept, and writes nothing again.
  const r = rig({ surface: "route" });
  const hdr = headers(PR);
  assert.deepEqual((await acceptGithubDelivery(PR, hdr, r.deps)).body, { accepted: true });
  r.order.length = 0;
  const again = await acceptGithubDelivery(PR, hdr, r.deps);
  assert.equal(again.status, 202);
  assert.deepEqual(again.body, { duplicate: true });
  assert.deepEqual(r.order, []);
  // The check order: a bad signature is refused before a wrong repository is read, whichever body arrives.
  const mismatched = JSON.stringify({ repository: { full_name: "x/y" } });
  const sig = rig();
  const refused = await acceptGithubDelivery(mismatched, headers(mismatched, { "x-hub-signature-256": "sha256=00" }), sig.deps);
  assert.equal(refused.status, 401);
  // A slow refusal still keeps its answer.
  const slow = rig({ checks: { verifySignature: () => { stall(130); return false; } } });
  const slowAnswer = await acceptGithubDelivery(PR, headers(PR), slow.deps);
  assert.equal(slowAnswer.status, 401);
  assert.deepEqual(slowAnswer.body, { error: "invalid_signature" });
  assert.equal(slowRows(slow).length, 1);
  assert.equal(slowRows(slow)[0]!.extra!.slowest_stage, "none");
});

test("W1-T18855 criterion 4: the marker and dedup record are written before the 202 is returned", async () => {
  const r = rig({ surface: "listener", checks: { journalChangedHead: async () => { r.order.push("journal_changed_head"); } } });
  let returned = false;
  const answer = acceptGithubDelivery(PR, headers(PR), r.deps).then((a) => { returned = true; r.order.push("returned"); return a; });
  assert.equal(returned, false, "nothing is answered synchronously");
  const settled = await answer;
  assert.equal(settled.status, 202);
  assert.deepEqual(settled.body, { accepted: true });
  assert.deepEqual(r.order, ["marker_pending", "write_marker", "journal_changed_head", "dedup_record", "returned"]);
});
