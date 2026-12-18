import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runDaemon } from "../src/lib/daemon.js";
import type { SignalDrain } from "#src/lib/daemon.js";
import {
  consumeSweepWakeMarker,
  createDeliveryDedupStore,
  createGitHubEventWakeHandler,
  createPersistentDeliveryDedupStore,
  createSweepWakeSignal,
  isAllowlistedGithubEvent,
  isOwnerEscalationReply,
  readGithubWebhookSecret,
  readSweepWakeMarker,
  sweepWakeMarkerPath,
  watchSweepWakeMarker,
  wireSweepWakeToDaemon,
  writeSweepWakeMarkerAtomic,
} from "../src/lib/github-event-wake.js";
import { createService, readBoundedRawBody, type Route } from "../src/lib/service.js";
import { loadPlan } from "../src/lib/plan.js";
import { daemonCommand } from "../src/run-task.js";

const SECRET = "test-webhook-secret";
const REPOSITORY = "craigoley/remudero";
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function signature(body: string): string {
  return `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;
}

async function withRoute<T>(route: Route, run: (url: string) => Promise<T>): Promise<T> {
  const server = createService({ tokens: { read: "read", write: "write" }, routes: [route] });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await run(`http://127.0.0.1:${port}${route.path}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), 2_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function webhookHeaders(body: string, deliveryId: string, event = "check_run"): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-github-delivery": deliveryId,
    "x-github-event": event,
    "x-hub-signature-256": signature(body),
  };
}

function oneTaskPlan(root: string) {
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: W1-T2568\n  title: wake\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  return loadPlan(path);
}

test("pull-request review changes that alter merge eligibility all wake reconciliation", () => {
  assert.equal(isAllowlistedGithubEvent("pull_request_review", "submitted"), true);
  assert.equal(isAllowlistedGithubEvent("pull_request_review", "edited"), true);
  assert.equal(isAllowlistedGithubEvent("pull_request_review", "dismissed"), true);
});

test("the gateway forwards each verified completed check run through its typed callback exactly once", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-check-run-callback-"));
  const delivered: Array<{ id: number; sha: string; branch?: string; name: string; conclusion: string }> = [];
  const route = createGitHubEventWakeHandler({
    secret: SECRET,
    repository: REPOSITORY,
    markerPath: sweepWakeMarkerPath(root),
    dedup: createDeliveryDedupStore(10),
    onCheckRunCompleted: (info) => {
      delivered.push(info);
    },
  });
  const body = JSON.stringify({
    action: "completed",
    repository: { full_name: REPOSITORY },
    check_run: {
      id: 107926850523,
      name: "ci-shard (1/8)",
      head_sha: "same-head",
      head_branch: "feature",
      conclusion: "failure",
    },
  });
  try {
    await withRoute(route, async (url) => {
      const accepted = await fetch(url, { method: "POST", headers: webhookHeaders(body, "ci-check-run"), body });
      assert.equal(accepted.status, 202);
      assert.deepEqual(await accepted.json(), { accepted: true });

      const duplicate = await fetch(url, { method: "POST", headers: webhookHeaders(body, "ci-check-run"), body });
      assert.equal(duplicate.status, 202);
      assert.deepEqual(await duplicate.json(), { duplicate: true });
    });

    assert.deepEqual(delivered, [{
      id: 107926850523,
      sha: "same-head",
      branch: "feature",
      name: "ci-shard (1/8)",
      conclusion: "failure",
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check-run callbacks serialize same-check outcomes without holding webhook acknowledgements", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-check-run-order-"));
  const delivered: number[] = [];
  let releaseFirst!: () => void;
  let markFirstStarted!: () => void;
  let markSecondStarted!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  const secondStarted = new Promise<void>((resolve) => {
    markSecondStarted = resolve;
  });
  const route = createGitHubEventWakeHandler({
    secret: SECRET,
    repository: REPOSITORY,
    markerPath: sweepWakeMarkerPath(root),
    dedup: createDeliveryDedupStore(10),
    onCheckRunCompleted: async (info) => {
      delivered.push(info.id);
      if (info.id === 1) {
        markFirstStarted();
        await firstBlocked;
      } else {
        markSecondStarted();
      }
    },
  });
  try {
    await withRoute(route, async (url) => {
      const send = (id: number, deliveryId: string) => {
        const body = JSON.stringify({
          action: "completed",
          repository: { full_name: REPOSITORY },
          check_run: {
            id,
            name: "ci-shard",
            head_sha: "same-head",
            head_branch: "feature",
            conclusion: id === 1 ? "failure" : "success",
          },
        });
        return fetch(url, { method: "POST", headers: webhookHeaders(body, deliveryId), body });
      };
      const firstResponse = await within(send(1, "check-run-failure"), "first webhook acknowledgement");
      assert.equal(firstResponse.status, 202);
      await within(firstStarted, "first callback start");

      const secondResponse = await within(send(2, "check-run-success"), "second webhook acknowledgement");
      assert.equal(secondResponse.status, 202);
      assert.deepEqual(delivered, [1], "the same check's pass waits behind its failed-log processing");

      releaseFirst();
      await within(secondStarted, "second callback start");
      assert.deepEqual(delivered, [1, 2]);
    });
  } finally {
    releaseFirst();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a check-run callback that throws is logged by name and never fails the acknowledged delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-check-run-throw-"));
  const logged: Array<{ step: string } & Record<string, unknown>> = [];
  let markLogged!: () => void;
  const loggedOnce = new Promise<void>((resolve) => {
    markLogged = resolve;
  });
  const route = createGitHubEventWakeHandler({
    secret: SECRET,
    repository: REPOSITORY,
    markerPath: sweepWakeMarkerPath(root),
    dedup: createDeliveryDedupStore(10),
    log: (step, extra) => {
      logged.push({ step, ...extra });
      if (step === "github.wake.check_run_callback_failed") markLogged();
    },
    onCheckRunCompleted: () => {
      throw new Error("fixture consumer failure");
    },
  });
  const body = JSON.stringify({
    action: "completed",
    repository: { full_name: REPOSITORY },
    check_run: { id: 9, name: "ci-shard", head_sha: "same-head", head_branch: "feature", conclusion: "failure" },
  });
  try {
    await withRoute(route, async (url) => {
      const res = await fetch(url, { method: "POST", headers: webhookHeaders(body, "check-run-throws"), body });
      assert.equal(res.status, 202);
      await res.arrayBuffer();
      await within(loggedOnce, "callback failure row");
    });
    assert.deepEqual(
      logged.filter((row) => row.step === "github.wake.check_run_callback_failed"),
      [{ step: "github.wake.check_run_callback_failed", check_run_id: 9, reason: "fixture consumer failure" }],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the bounded delivery set survives a serve-process restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-dedup-"));
  const path = join(root, "state", "github-webhook-deliveries.json");
  try {
    const first = createPersistentDeliveryDedupStore(path, 2);
    assert.equal(first.has("delivery-a"), false);
    await first.record("delivery-a");
    await first.record("delivery-b");

    const restarted = createPersistentDeliveryDedupStore(path, 2);
    assert.equal(restarted.has("delivery-a"), true);
    assert.equal(restarted.has("delivery-b"), true);
    await restarted.record("delivery-c");

    const bounded = createPersistentDeliveryDedupStore(path, 2);
    assert.equal(bounded.has("delivery-a"), false);
    assert.equal(bounded.has("delivery-b"), true);
    assert.equal(bounded.has("delivery-c"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the in-memory delivery window evicts its oldest accepted id at capacity", () => {
  const store = createDeliveryDedupStore(2, ["delivery-a", "delivery-a", "delivery-b"]);
  store.record("delivery-c");
  assert.equal(store.has("delivery-a"), false);
  assert.equal(store.has("delivery-b"), true);
  assert.equal(store.has("delivery-c"), true);
});

test("persistent delivery writes remove a staged temp after rename failure without poisoning memory", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-dedup-rename-failure-"));
  const path = join(root, "state", "deliveries.json");
  mkdirSync(path, { recursive: true });
  const store = createPersistentDeliveryDedupStore(path, 2);
  try {
    await assert.rejects(async () => store.record("delivery-a"));
    assert.equal(store.has("delivery-a"), false);
    assert.deepEqual(readdirSync(dirname(path)).sort(), ["deliveries.json"], "the failed atomic write leaves no temp file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("persistent delivery cleanup preserves the original write error when no temp file exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-dedup-write-failure-"));
  const path = join(root, "x".repeat(300));
  const store = createPersistentDeliveryDedupStore(path, 2);
  try {
    await assert.rejects(async () => store.record("delivery-a"));
    assert.equal(store.has("delivery-a"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a marker-write failure does not poison the delivery id", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-marker-failure-"));
  const markerPath = sweepWakeMarkerPath(root);
  const dedup = createDeliveryDedupStore(10);
  let failWrite = true;
  const route = createGitHubEventWakeHandler({
    secret: SECRET,
    repository: REPOSITORY,
    markerPath,
    dedup,
    writeMarker: (path, marker) => {
      if (failWrite) throw new Error("synthetic marker failure");
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(path, JSON.stringify(marker));
    },
  });
  const body = JSON.stringify({ action: "completed", repository: { full_name: REPOSITORY } });
  try {
    await withRoute(route, async (url) => {
      const failed = await fetch(url, { method: "POST", headers: webhookHeaders(body, "delivery-retry"), body });
      assert.equal(failed.status, 500);
      failWrite = false;
      const retried = await fetch(url, { method: "POST", headers: webhookHeaders(body, "delivery-retry"), body });
      assert.equal(retried.status, 202);
      assert.deepEqual(await retried.json(), { accepted: true });
      assert.equal(JSON.parse(readFileSync(markerPath, "utf8")).deliveryId, "delivery-retry");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an oversized webhook receives 413 without resetting the connection", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-body-bound-"));
  const body = JSON.stringify({ action: "completed", repository: { full_name: REPOSITORY }, padding: "x".repeat(128) });
  const route = createGitHubEventWakeHandler({
    secret: SECRET,
    repository: REPOSITORY,
    markerPath: sweepWakeMarkerPath(root),
    dedup: createDeliveryDedupStore(10),
    maxBodyBytes: 64,
  });
  try {
    await withRoute(route, async (url) => {
      const response = await fetch(url, { method: "POST", headers: webhookHeaders(body, "delivery-large"), body });
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "body_too_large" });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bounded raw-body read forwards a request-stream failure exactly once", async () => {
  const req = new EventEmitter() as IncomingMessage;
  const reading = readBoundedRawBody(req, 64);
  req.emit("error", new Error("synthetic socket failure"));
  req.emit("end");
  await assert.rejects(reading, /synthetic socket failure/);
});

test("the signed route names every refusal and writes only an accepted allowlisted delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-route-"));
  const markerPath = sweepWakeMarkerPath(root);
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const route = createGitHubEventWakeHandler({
    secret: SECRET,
    repository: REPOSITORY,
    markerPath,
    dedup: createDeliveryDedupStore(10),
    log: (step, extra) => logs.push({ step, extra }),
  });
  try {
    await withRoute(route, async (url) => {
      const valid = JSON.stringify({ action: "completed", repository: { full_name: REPOSITORY } });
      const invalidSignature = await fetch(url, {
        method: "POST",
        headers: { ...webhookHeaders(valid, "bad-signature"), "x-hub-signature-256": "sha256=00" },
        body: valid,
      });
      assert.equal(invalidSignature.status, 401);
      assert.equal(consumeSweepWakeMarker(markerPath), undefined);

      const invalidJson = "{";
      const invalidJsonResponse = await fetch(url, {
        method: "POST",
        headers: webhookHeaders(invalidJson, "bad-json"),
        body: invalidJson,
      });
      assert.equal(invalidJsonResponse.status, 400);
      assert.equal(consumeSweepWakeMarker(markerPath), undefined);

      const wrongRepo = JSON.stringify({ action: "completed", repository: { full_name: "somewhere/else" } });
      const wrongRepoResponse = await fetch(url, {
        method: "POST",
        headers: webhookHeaders(wrongRepo, "wrong-repo"),
        body: wrongRepo,
      });
      assert.equal(wrongRepoResponse.status, 403);
      assert.equal(consumeSweepWakeMarker(markerPath), undefined);

      const unsupported = JSON.stringify({ action: "queued", repository: { full_name: REPOSITORY } });
      const unsupportedResponse = await fetch(url, {
        method: "POST",
        headers: webhookHeaders(unsupported, "unsupported"),
        body: unsupported,
      });
      assert.equal(unsupportedResponse.status, 202);
      assert.deepEqual(await unsupportedResponse.json(), { error: "ignored" });
      assert.equal(consumeSweepWakeMarker(markerPath), undefined);

      const missingDeliveryHeaders = webhookHeaders(valid, "unused");
      delete missingDeliveryHeaders["x-github-delivery"];
      const missingDelivery = await fetch(url, { method: "POST", headers: missingDeliveryHeaders, body: valid });
      assert.equal(missingDelivery.status, 400);
      assert.equal(consumeSweepWakeMarker(markerPath), undefined);

      const accepted = await fetch(url, { method: "POST", headers: webhookHeaders(valid, "accepted"), body: valid });
      assert.equal(accepted.status, 202);
      assert.deepEqual(await accepted.json(), { accepted: true });
      assert.equal(consumeSweepWakeMarker(markerPath)?.deliveryId, "accepted");

      const duplicate = await fetch(url, { method: "POST", headers: webhookHeaders(valid, "accepted"), body: valid });
      assert.equal(duplicate.status, 202);
      assert.deepEqual(await duplicate.json(), { duplicate: true });
      assert.equal(consumeSweepWakeMarker(markerPath), undefined);
    });
    assert.deepEqual(
      logs.map((entry) => entry.step),
      [
        "github.wake.refused",
        "github.wake.refused",
        "github.wake.refused",
        "github.wake.ignored",
        "github.wake.refused",
        "github.wake.accepted",
        "github.wake.duplicate",
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unconfigured secret ships the route dark without writing state", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-dark-"));
  const markerPath = sweepWakeMarkerPath(root);
  const route = createGitHubEventWakeHandler({
    secret: undefined,
    repository: REPOSITORY,
    markerPath,
    dedup: createDeliveryDedupStore(10),
  });
  try {
    await withRoute(route, async (url) => {
      const response = await fetch(url, { method: "POST", body: "{}" });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "webhook_not_configured" });
      assert.equal(consumeSweepWakeMarker(markerPath), undefined);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("distinct deliveries coalesce to one durable marker carrying the latest wake", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-coalesce-"));
  const path = sweepWakeMarkerPath(root);
  try {
    writeSweepWakeMarkerAtomic(path, {
      deliveryId: "delivery-a",
      event: "check_run",
      action: "completed",
      repository: REPOSITORY,
      receivedAtIso: "2026-09-01T20:00:00.000Z",
    });
    writeSweepWakeMarkerAtomic(path, {
      deliveryId: "delivery-b",
      event: "status",
      action: undefined,
      repository: REPOSITORY,
      receivedAtIso: "2026-09-01T20:00:01.000Z",
    });
    assert.equal(consumeSweepWakeMarker(path)?.deliveryId, "delivery-b");
    assert.equal(consumeSweepWakeMarker(path), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an early wake cancels its timer instead of leaving it alive through shutdown", async () => {
  let scheduled: (() => void) | undefined;
  let cancelled = 0;
  const signal = createSweepWakeSignal(false, {
    setTimer: (callback) => {
      scheduled = callback;
      return 42;
    },
    clearTimer: (handle) => {
      assert.equal(handle, 42);
      cancelled++;
    },
  });
  const waiting = signal.sleep(60_000);
  assert.ok(scheduled);
  signal.wake();
  assert.equal(await waiting, "wake");
  assert.equal(cancelled, 1);
});

test("timer expiry and shutdown are not mislabeled as GitHub event wakes", async () => {
  let expire: (() => void) | undefined;
  const signal = createSweepWakeSignal(false, {
    setTimer: (callback) => {
      expire = callback;
      return 7;
    },
    clearTimer: () => {},
  });
  const timed = signal.sleep(60_000);
  expire!();
  assert.equal(await timed, "timeout");

  const closing = signal.sleep(60_000);
  signal.close();
  assert.equal(await closing, "timeout");
});

test("W1-T2996: one clock timing out cannot strand a concurrent review-clock sleeper", async () => {
  let nextHandle = 0;
  const scheduled = new Map<number, () => void>();
  const signal = createSweepWakeSignal(false, {
    setTimer: (callback) => {
      const handle = ++nextHandle;
      scheduled.set(handle, callback);
      return handle;
    },
    clearTimer: (handle) => {
      scheduled.delete(handle as number);
    },
  });

  const interphaseWait = signal.sleep(1_000);
  const retroTickerWait = signal.sleep(60_000);
  assert.equal(scheduled.size, 2, "each overlapping clock owns an independently cancellable timeout");

  scheduled.get(1)!();
  assert.equal(await interphaseWait, "timeout");
  signal.wake();
  assert.equal(
    await Promise.race([
      retroTickerWait,
      new Promise<"stranded">((resolve) => setTimeout(() => resolve("stranded"), 25)),
    ]),
    "wake",
    "the earlier clock's timeout must not erase the later clock's wake subscription",
  );

  const closingInterphase = signal.sleep(1_000);
  const closingTicker = signal.sleep(60_000);
  signal.close();
  assert.deepEqual(await Promise.all([closingInterphase, closingTicker]), ["timeout", "timeout"]);
  assert.equal(scheduled.size, 0, "shutdown cancels every overlapping clock's timeout");
});

test("a boot marker and a live marker interrupt polling but remain durable until the sweep gate acknowledges them", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-wiring-"));
  const path = sweepWakeMarkerPath(root);
  const marker = (deliveryId: string) => ({
    deliveryId,
    event: "check_run",
    action: "completed",
    repository: REPOSITORY,
    receivedAtIso: "2026-09-01T20:00:00.000Z",
  });
  try {
    writeSweepWakeMarkerAtomic(path, marker("boot-delivery"));
    const boot = wireSweepWakeToDaemon(root);
    await Promise.race([
      boot.sleep(60_000),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("boot wake did not interrupt sleep")), 250)),
    ]);
    assert.equal(readSweepWakeMarker(path)?.deliveryId, "boot-delivery", "an interrupt alone must not claim unreconciled work");
    boot.acknowledge();
    assert.equal(consumeSweepWakeMarker(path), undefined);
    boot.close();

    const live = wireSweepWakeToDaemon(root);
    writeSweepWakeMarkerAtomic(path, marker("during-active-sweep"));
    await Promise.race([
      live.sleep(60_000),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`live wake did not interrupt sleep; marker=${JSON.stringify(readSweepWakeMarker(path))}`)),
          250,
        ),
      ),
    ]);
    assert.equal(readSweepWakeMarker(path)?.deliveryId, "during-active-sweep", "a live edge also stays durable until admission");
    live.acknowledge();
    assert.equal(consumeSweepWakeMarker(path), undefined);
    live.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch failure is reported once and leaves the timer sleep usable", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-watch-failure-"));
  const fake = new EventEmitter() as FSWatcher;
  fake.close = () => {};
  const logs: string[] = [];
  const signal = createSweepWakeSignal();
  const watcher = watchSweepWakeMarker(
    root,
    signal,
    (step) => logs.push(step),
    (() => fake) as typeof import("node:fs").watch,
  );
  try {
    fake.emit("error", new Error("first"));
    fake.emit("error", new Error("second"));
    assert.deepEqual(logs, ["github.wake.watch_failed"]);
    assert.equal(await signal.sleep(1), "timeout");
  } finally {
    watcher.close();
    signal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the marker watcher ignores other filenames and wakes only when its durable target exists", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-watch-filter-"));
  const fake = new EventEmitter() as FSWatcher;
  fake.close = () => {};
  let callback: ((eventType: string, filename: string | Buffer | null) => void) | undefined;
  let wakes = 0;
  const watcher = watchSweepWakeMarker(
    root,
    { wake: () => { wakes++; } } as ReturnType<typeof createSweepWakeSignal>,
    () => {},
    ((_: string, listener: (eventType: string, filename: string | Buffer | null) => void) => {
      callback = listener;
      return fake;
    }) as typeof import("node:fs").watch,
  );
  try {
    assert.ok(callback);
    callback!("rename", "not-the-marker.json");
    callback!("rename", "SWEEP_WAKE_REQUESTED");
    assert.equal(wakes, 0);
    writeFileSync(sweepWakeMarkerPath(root), "{}\n");
    callback!("rename", "SWEEP_WAKE_REQUESTED");
    assert.equal(wakes, 1);
  } finally {
    watcher.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a durable marker still interrupts the poll when the filesystem watcher drops its event", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-missed-watch-"));
  const path = sweepWakeMarkerPath(root);
  const fake = new EventEmitter() as FSWatcher;
  fake.close = () => {};
  const wiring = wireSweepWakeToDaemon(root, () => {}, (() => fake) as typeof import("node:fs").watch);
  try {
    writeSweepWakeMarkerAtomic(path, {
      deliveryId: "missed-watch-delivery",
      event: "check_run",
      action: "completed",
      repository: REPOSITORY,
      receivedAtIso: "2026-09-01T20:00:00.000Z",
    });
    await Promise.race([
      wiring.sleep(60_000),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("durable marker did not backstop the missed watch")), 100)),
    ]);
    assert.equal(readSweepWakeMarker(path)?.deliveryId, "missed-watch-delivery");
  } finally {
    wiring.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an event wake reaches the ordinary sweep gate and STOP or PAUSE still wins first", async () => {
  for (const gate of ["ordinary", "stop", "pause"] as const) {
    const root = mkdtempSync(join(tmpdir(), `rmd-github-${gate}-`));
    const path = sweepWakeMarkerPath(root);
    writeSweepWakeMarkerAtomic(path, {
      deliveryId: `${gate}-delivery`,
      event: "check_run",
      action: "completed",
      repository: REPOSITORY,
      receivedAtIso: "2026-09-01T20:00:00.000Z",
    });
    const wiring = wireSweepWakeToDaemon(root);
    let sweeps = 0;
    let stopChecks = 0;
    try {
      const summary = await runDaemon(
        oneTaskPlan(root),
        {
          refreshMerged: () => () => true,
          runOne: async () => {
            throw new Error("a merged fixture task must never dispatch");
          },
          sweep: async () => {
            sweeps++;
          },
          checkStop: () => {
            stopChecks++;
            if (gate === "stop") return "operator stop";
            if (gate === "pause" && stopChecks >= 2) return "stop after one paused wake";
            if (gate === "ordinary" && sweeps >= 1) return "stop after one event-triggered sweep";
            return undefined;
          },
          checkPause: () => (gate === "pause" ? "operator pause" : undefined),
          sleep: async () => {},
          sleepUntilSweepWake: async () => {},
          acknowledgeSweepWake: wiring.acknowledge,
        },
      );
      assert.equal(summary.stopReason, "stopped");
      assert.equal(sweeps, gate === "ordinary" ? 1 : 0, `${gate} must preserve the timer path's gate order`);
      assert.equal(
        readSweepWakeMarker(path)?.deliveryId,
        gate === "ordinary" ? undefined : `${gate}-delivery`,
        `${gate} must ${gate === "ordinary" ? "consume" : "retain"} the durable wake`,
      );
    } finally {
      wiring.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a delivery arriving during an active full sweep is reconciled by exactly one later full pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-active-sweep-"));
  const path = sweepWakeMarkerPath(root);
  const wiring = wireSweepWakeToDaemon(root);
  let sweeps = 0;
  const steps: string[] = [];
  let releaseFirst!: () => void;
  let reportFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    reportFirstStarted = resolve;
  });
  const holdFirst = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  try {
    const running = runDaemon(
      oneTaskPlan(root),
      {
        refreshMerged: () => () => true,
        runOne: async () => {
          throw new Error("a merged fixture task must never dispatch");
        },
        sweep: async () => {
          sweeps++;
          if (sweeps === 1) {
            reportFirstStarted();
            await holdFirst;
          }
        },
        checkStop: () => (sweeps >= 2 ? "second pass completed" : undefined),
        sleep: async () => {},
        sleepUntilSweepWake: (ms) => (sweeps >= 2 ? Promise.resolve() : wiring.sleep(ms)),
        acknowledgeSweepWake: wiring.acknowledge,
        log: (step) => steps.push(step),
      },
    );
    await firstStarted;
    writeSweepWakeMarkerAtomic(path, {
      deliveryId: "during-active-sweep",
      event: "check_run",
      action: "completed",
      repository: REPOSITORY,
      receivedAtIso: "2026-09-01T20:00:00.000Z",
    });
    releaseFirst();
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`event wake did not produce a later pass; sweeps=${sweeps}, steps=${steps.join(",")}`)),
        2_000,
      );
      timer.unref();
    });
    const summary = await Promise.race([running, timeout]);
    assert.equal(summary.stopReason, "stopped");
    assert.equal(sweeps, 2);
    assert.equal(consumeSweepWakeMarker(path), undefined);
  } finally {
    wiring.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a delivery arriving during dispatch bypasses the retrigger interval and runs the same gated full sweep", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-dispatch-wake-"));
  const path = sweepWakeMarkerPath(root);
  const wiring = wireSweepWakeToDaemon(root);
  let sweeps = 0;
  let releaseRunOne: () => void = () => {};
  let reportRunOneStarted: () => void = () => {};
  let reportEventSweep: () => void = () => {};
  let pause: string | undefined;
  let wakeHeld = false;
  const runOneStarted = new Promise<void>((resolve) => { reportRunOneStarted = resolve; });
  const eventSweep = new Promise<void>((resolve) => { reportEventSweep = resolve; });
  const holdRunOne = new Promise<void>((resolve) => { releaseRunOne = resolve; });
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  try {
    const running = runDaemon(
      oneTaskPlan(root),
      {
        refreshMerged: () => () => false,
        runOne: async () => {
          reportRunOneStarted();
          await holdRunOne;
          return { taskId: "W1-T2568", runId: "dispatch-event-run", merged: true, costUsd: 0, verdict: "merged" };
        },
        sweep: async () => {
          sweeps++;
          if (sweeps === 2) {
            reportEventSweep();
            releaseRunOne();
          }
        },
        sweepLight: async () => {},
        sleep: async () => {},
        sleepUntilSweepWake: (ms) => (wakeHeld || sweeps >= 2 ? Promise.resolve("timeout") : wiring.sleep(ms)),
        acknowledgeSweepWake: wiring.acknowledge,
        checkPause: () => pause,
        now: () => new Date("2026-09-02T09:00:00.000Z"),
        log: (step, extra = {}) => {
          logs.push({ step, extra });
          if (step === "daemon.sweep.retrigger_held") {
            wakeHeld = true;
            pause = undefined;
          }
        },
      },
      { max: 1, pollIntervalMs: 60_000, sweepRetriggerIntervalMs: 86_400_000 },
    );
    await runOneStarted;
    pause = "operator pause during dispatch";
    writeSweepWakeMarkerAtomic(path, {
      deliveryId: "dispatch-event",
      event: "check_run",
      action: "completed",
      repository: REPOSITORY,
      receivedAtIso: "2026-09-02T09:00:01.000Z",
    });
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`dispatch wake did not retrigger; sweeps=${sweeps}`)), 2_000);
      timer.unref();
    });
    await Promise.race([eventSweep, timeout]);
    const summary = await Promise.race([running, timeout]);
    assert.equal(summary.stopReason, "max_reached");
    assert.equal(sweeps, 2, "one initial pass plus exactly one event-triggered pass");
    assert.equal(readSweepWakeMarker(path), undefined, "the accepted event-triggered pass consumes the durable level");
    const held = logs.find((row) => row.step === "daemon.sweep.retrigger_held");
    assert.deepEqual(held?.extra, {
      phase: "dispatch",
      detail: "operator pause during dispatch",
      trigger: "github-event",
    });
    const retrigger = logs.find((row) => row.step === "daemon.sweep.retriggered");
    assert.deepEqual(retrigger?.extra, {
      phase: "dispatch",
      trigger: "github-event",
      poll_interval_ms: 60_000,
      interval_ms: 86_400_000,
    });
  } finally {
    releaseRunOne();
    wiring.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Azure wiring mounts the webhook secret into serve only and documents exact-path commissioning", () => {
  const serve = readFileSync(join(REPO_ROOT, "deploy", "serve-container.sh"), "utf8");
  const recycle = readFileSync(join(REPO_ROOT, "deploy", "recycle-container.sh"), "utf8");
  const hostUpdate = readFileSync(join(REPO_ROOT, "deploy", "host-update.sh"), "utf8");
  const runtimeVars = readFileSync(join(REPO_ROOT, "deploy", "runtime-env-vars.sh"), "utf8");
  const guide = readFileSync(join(REPO_ROOT, "docs", "operator-guide.md"), "utf8");

  assert.match(serve, /RMD_GITHUB_WEBHOOK_SECRET_PATH/);
  assert.match(serve, /RMD_GITHUB_WEBHOOK_SECRET_FILE=/);
  assert.match(serve, /GITHUB_WEBHOOK_SECRET_MOUNT_DEST="\/home\/node\/\.rmd-github-webhook-secret"/);
  assert.match(serve, /GITHUB_WEBHOOK_SECRET_ARGS=\(-v "\$\{GITHUB_WEBHOOK_SECRET_PATH\}:\$\{GITHUB_WEBHOOK_SECRET_MOUNT_DEST\}:ro"/);
  assert.doesNotMatch(recycle, /RMD_GITHUB_WEBHOOK_SECRET_(?:PATH|FILE)/);
  const printedDaemon = hostUpdate.slice(hostUpdate.indexOf("docker run -d --name remudero-daemon"), hostUpdate.indexOf("./bin/rmd daemon"));
  assert.doesNotMatch(printedDaemon, /RMD_GITHUB_WEBHOOK_SECRET_(?:PATH|FILE)/);
  assert.match(runtimeVars, /RMD_SERVE_RUNTIME_ENV_VARS=\([\s\S]*RMD_GITHUB_WEBHOOK_SECRET_FILE[\s\S]*\)/);
  assert.match(guide, /console\.remudero\.com\/v1\/hooks\/github/);
  assert.match(guide, /more-specific Access application/);
  assert.match(guide, /operator merge hold/);
});

test("the webhook secret reader trims a configured file and fails soft for absent input", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-secret-reader-"));
  const path = join(root, "secret");
  try {
    assert.equal(readGithubWebhookSecret(undefined), undefined);
    assert.equal(readGithubWebhookSecret(path), undefined);
    writeFileSync(path, "  configured-secret  \n");
    assert.equal(readGithubWebhookSecret(path), "configured-secret");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon SIGTERM cleanup closes the GitHub wake watcher before re-raising the signal", async () => {
  const home = mkdtempSync(join(tmpdir(), "rmd-github-daemon-signal-"));
  const oldHome = process.env.HOME;
  const root = join(home, "Remudero");
  const planPath = join(home, "tasks.yaml");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  writeFileSync(planPath, "[]\n");
  utimesSync(home, new Date(), new Date());
  let closes = 0;
  const reRaised: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  process.env.HOME = home;
  try {
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      wireSweepWake: () => ({
        sleep: async () => "timeout",
        acknowledge: () => {},
        close: () => { closes++; },
      }),
      processKill: (pid, signal) => {
        assert.equal(closes, 1, "the signal path closes the watcher before re-raising");
        reRaised.push({ pid, signal });
        return true;
      },
      runDaemon: async () => {
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        return { attempted: [], merged: [], stopReason: "stopped" as const, costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(reRaised, [{ pid: process.pid, signal: "SIGTERM" }]);
    assert.equal(closes, 2, "ordinary finalization keeps the existing idempotent close path");
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});

// W1-T15427: a SIGTERM holds the lock and the exit until the daemon's drain settles (daemonCommand's onSignal).
type SignalRow = Record<string, unknown>;

async function withSignalDrainHome(body: (paths: { root: string; planPath: string }) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "rmd-signal-drain-"));
  const oldHome = process.env.HOME;
  const root = join(home, "Remudero");
  const planPath = join(home, "tasks.yaml");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  writeFileSync(planPath, "[]\n");
  utimesSync(home, new Date(), new Date());
  process.env.HOME = home;
  try { await body({ root, planPath }); } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
}

test("W1-T15427 criterion 1: a SIGTERM ledgers its exit, then holds the lock and the exit until the drain settles", async () => {
  await withSignalDrainHome(async ({ root, planPath }) => {
    const reRaised: NodeJS.Signals[] = [];
    let finish!: () => void;
    const drainedWith: NodeJS.Signals[] = [];
    const drain: SignalDrain = async (signal) => { drainedWith.push(signal); await new Promise<void>(resolve => { finish = resolve; }); };
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      processKill: (_pid, signal) => { reRaised.push(signal); return true; },
      runDaemon: async (_plan, deps) => {
        const withdraw = deps.registerSignalDrain!(drain);
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        assert.deepEqual(drainedWith, ["SIGTERM"]);
        const exit = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
          .map(line => JSON.parse(line) as SignalRow).find(r => r.step === "daemon.signal_exit");
        assert.equal(exit?.drain, "begun", "the exit row is ledgered before the drain, as a kill may end it");
        assert.deepEqual(reRaised, [], "the signal is not re-raised while the drain runs");
        assert.ok(existsSync(join(root, "state", "drain.lock")), "the drain lock is held through the drain");
        finish();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(reRaised, ["SIGTERM"], "the signal is re-raised once the drain settles");
        assert.equal(existsSync(join(root, "state", "drain.lock")), false);
        withdraw();
        return { attempted: [], merged: [], stopReason: "stopped" as const, costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
  });
});

test("W1-T15427 criterion 1: a SIGTERM ledgers its exit, then holds the lock and the exit until the drain settles, even when the loop returns first", async () => {
  await withSignalDrainHome(async ({ root, planPath }) => {
    const reRaised: NodeJS.Signals[] = [];
    let finish: (() => void) | undefined;
    const drain: SignalDrain = async () => { await new Promise<void>(resolve => { finish = resolve; }); };
    let returned = false;
    let markReturned!: () => void;
    const loopReturned = new Promise<void>(resolve => { markReturned = resolve; });
    const lockPath = join(root, "state", "drain.lock");
    // The --max return (#21395 review, finding 2): runDaemon returns max_reached while the signal drain still runs.
    const pending = daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      processKill: (_pid, signal) => { reRaised.push(signal); return true; },
      runDaemon: async (_plan, deps) => {
        const withdraw = deps.registerSignalDrain!(drain);
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        withdraw();
        returned = true;
        markReturned();
        return { attempted: [], merged: [], stopReason: "max_reached" as const, costUsd: 0, ticks: 0 };
      },
    });
    let settled = false;
    void pending.then(() => { settled = true; });
    // Waits for the loop's own return, however long the boot takes on a loaded runner. A fixed 100 ms poll let a slow
    // boot fail here and leave this daemonCommand running, and its later SIGTERM reached the next test's listener.
    await Promise.race([loopReturned, pending]);
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(returned && finish, "the loop returned with the drain still running");
    assert.equal(settled, false, "the command's cleanup waits for the drain");
    assert.ok(existsSync(lockPath), "the drain lock is held until the drain settles");
    assert.deepEqual(reRaised, []);
    finish();
    assert.equal(await pending, 0);
    assert.deepEqual(reRaised, ["SIGTERM"], "the signal is re-raised once the drain settles");
    assert.equal(existsSync(lockPath), false);
  });
});

test("W1-T15427 criterion 1: a second signal during the drain exits at once, as the first did before", async () => {
  await withSignalDrainHome(async ({ planPath }) => {
    const reRaised: NodeJS.Signals[] = [];
    const drain: SignalDrain = () => new Promise<void>(() => {});
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      processKill: (_pid, signal) => { reRaised.push(signal); return true; },
      runDaemon: async (_plan, deps) => {
        deps.registerSignalDrain!(drain);
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        assert.deepEqual(reRaised, []);
        // The first exit path removed the listeners before re-raising, so the cleanup's removal is idempotent.
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        assert.deepEqual(reRaised, ["SIGTERM"]);
        return { attempted: [], merged: [], stopReason: "stopped" as const, costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
  });
});

test("the owner's reply on an escalation issue wakes the sweep, and no other comment does", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-github-reply-"));
  const markerPath = sweepWakeMarkerPath(root);
  const route = createGitHubEventWakeHandler({
    secret: SECRET,
    repository: REPOSITORY,
    markerPath,
    dedup: createDeliveryDedupStore(10),
    log: () => {},
  });
  const comment = (association: string, userType: string, labels: string[], action = "created") =>
    JSON.stringify({
      action,
      repository: { full_name: REPOSITORY },
      issue: { number: 7573, labels: labels.map((name) => ({ name })) },
      comment: { author_association: association, user: { type: userType }, body: "revise-spec" },
    });
  try {
    await withRoute(route, async (url) => {
      const post = (body: string, id: string) =>
        fetch(url, { method: "POST", headers: webhookHeaders(body, id, "issue_comment"), body });
      for (const [body, id] of [
        [comment("OWNER", "Bot", ["needs-human"]), "fleet-bot"],
        [comment("CONTRIBUTOR", "User", ["needs-human"]), "a-contributor"],
        [comment("OWNER", "User", ["bug"]), "not-an-escalation"],
        [comment("OWNER", "User", ["needs-human"], "edited"), "an-edit"],
      ] as const) {
        const res = await post(body, id);
        assert.deepEqual(await res.json(), { error: "ignored" }, id);
        assert.equal(consumeSweepWakeMarker(markerPath), undefined, id);
      }
      const reply = await post(comment("OWNER", "User", ["needs-human", "needs-question"]), "owner-reply");
      assert.deepEqual(await reply.json(), { accepted: true });
      assert.equal(consumeSweepWakeMarker(markerPath)?.deliveryId, "owner-reply");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(isOwnerEscalationReply("issue_comment", "created", null), false, "a bodiless delivery never wakes");
});
