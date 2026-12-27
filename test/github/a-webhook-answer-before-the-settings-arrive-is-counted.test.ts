import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  createWakeCounters,
  githubDeliveryDedupPath,
  startWakeSummaryFlush,
  sweepWakeMarkerPath,
  WAKE_SUMMARY_FLUSH_MS,
  wakeSummaryRow,
  type WakeSummaryRow,
} from "#src/lib/github-event-wake.js";
import { createGithubHookServer, type GithubHookListenerMessage } from "#src/lib/github-hook-listener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SECRET = "settings-pending-test-secret";
const REPOSITORY = "craigoley/remudero";

async function listener(t: TestContext, post?: (message: GithubHookListenerMessage) => void) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hook-settings-pending-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const secretFile = join(root, "secret");
  writeFileSync(secretFile, SECRET);
  const messages: GithubHookListenerMessage[] = [];
  const hook = createGithubHookServer({
    secretFile,
    post: (message) => {
      messages.push(message);
      post?.(message);
    },
  });
  t.after(() => hook.stop());
  await new Promise<void>((resolve) => hook.server.listen(0, "127.0.0.1", resolve));
  const port = (hook.server.address() as AddressInfo).port;
  const configure = () => hook.configure({
    repository: REPOSITORY,
    markerPaths: { [REPOSITORY]: sweepWakeMarkerPath(root) },
    dedupPath: githubDeliveryDedupPath(root),
    dedupCapacity: 10,
    semanticCheckMode: "shadow",
    aggregateCheckNames: ["ci-gate"],
  });
  const send = async (id: string) => {
    const body = JSON.stringify({ action: "opened", repository: { full_name: REPOSITORY } });
    const res = await fetch(`http://127.0.0.1:${port}/v1/hooks/github`, {
      method: "POST",
      headers: {
        "x-github-event": "issues",
        "x-github-delivery": id,
        "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
      },
      body,
    });
    return { status: res.status, body: await res.json() };
  };
  return { hook, messages, port, configure, send };
}

test("a delivery before the first settings push is counted in the wake summary", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { messages, configure, send } = await listener(t);
  assert.deepEqual(await send("pending"), { status: 503, body: { error: "hook_config_pending" } });
  configure();
  assert.equal((await send("configured")).status, 202);
  t.mock.timers.tick(WAKE_SUMMARY_FLUSH_MS);
  const summaries = messages.filter((m) => m.kind === "log" && m.step === "github.wake.summary");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].kind === "log" && summaries[0].extra?.config_pending, 1);
  assert.equal(summaries[0].kind === "log" && summaries[0].extra?.ignored, 1);
  assert.deepEqual(messages.filter((m) => m.kind === "log" && m.step === "github.wake.unavailable"), []);
  t.mock.timers.tick(WAKE_SUMMARY_FLUSH_MS);
  assert.equal(messages.filter((m) => m.kind === "log" && m.step === "github.wake.summary").length, 1);
});

test("a window with only settings-pending answers still writes its summary row", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const counters = createWakeCounters();
  assert.equal(counters.config_pending, 0);
  const rows: WakeSummaryRow[] = [];
  const stop = startWakeSummaryFlush({
    counters,
    clock: fixedClock(0),
    write: (window) => rows.push(wakeSummaryRow(counters, window)),
  });
  t.after(stop);
  counters.config_pending++;
  t.mock.timers.tick(WAKE_SUMMARY_FLUSH_MS);
  assert.deepEqual(rows, [{
    window_start: "1970-01-01T00:00:00.000Z",
    window_end: "1970-01-01T00:00:00.000Z",
    accepted_coalesced: 0,
    ignored: 0,
    duplicate: 0,
    config_pending: 1,
    by_event: {},
  }]);
  assert.equal(counters.config_pending, 0);
  t.mock.timers.tick(WAKE_SUMMARY_FLUSH_MS);
  assert.equal(rows.length, 1, "an empty window writes nothing");
  counters.config_pending += 2;
  stop();
  assert.equal(rows.length, 2, "shutdown flushes pending answers too");
  assert.equal(rows[1].config_pending, 2);
  assert.equal(rows[0].config_pending, 1, "resetting the counters preserves previous rows");
});

test("a request that fails in the listener still writes github.wake.unavailable", { timeout: 10_000 }, async (t) => {
  let onFailure: (message: GithubHookListenerMessage) => void = () => {};
  const failure = new Promise<GithubHookListenerMessage>((resolve) => { onFailure = resolve; });
  const { hook, port, configure } = await listener(t, (message) => {
    if (message.kind === "log" && message.step === "github.wake.unavailable") onFailure(message);
  });
  configure();
  const receiving = new Promise<void>((resolve) => hook.server.once("request", () => resolve()));
  const req = request({
    hostname: "127.0.0.1", port, path: "/v1/hooks/github", method: "POST",
    headers: { "content-length": "1000" },
  });
  req.on("error", () => {});
  t.after(() => req.destroy());
  req.write("{");
  await receiving;
  req.destroy();
  const message = await failure;
  assert.equal(message.kind, "log");
  if (message.kind !== "log") assert.fail("expected a failure log");
  assert.equal(message.step, "github.wake.unavailable");
  assert.equal(message.extra?.reason, "hook_request_failed");
  assert.match(String(message.extra?.error), /aborted/i);
});
