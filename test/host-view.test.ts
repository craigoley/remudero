// W1-T5053 (arch Phase 4 design §1.1 and §5, P4-T14): the `host` view carries the /host page's four route
// bodies, the skills list and the exact gauges in one read, built in the read-model worker's view thread. The
// credit-state edge is ledgered by the slow lane whether or not anyone reads; GET /v1/account-usage and the
// host view only read it. FALSIFIER: put the append back in the route and the first test reads no row while
// nobody reads, and the second reads an appended one.
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { buildAccountUsageRoute, CREDIT_STATE_STEP, type AccountUsageDeps } from "#src/lib/account-usage.js";
import type { Clock } from "#src/lib/clock.js";
import { requestPause, resumeFleet } from "#src/lib/fleet-control.js";
import {
  createHostView,
  HOST_PROBE_INTERVAL_MS,
  HOST_VIEW_NAME,
  hostLegacyView,
  hostReadDeps,
  hostViewConfig,
  readGhRateLimitRemainingAsync,
  type HostViewConfig,
  type HostViewData,
} from "#src/lib/host-view.js";
import type { LatestMeasurementRowsResult } from "#src/lib/measurement-cadence.js";
import { buildControlStatusRoute, controlStatusBody } from "#src/lib/panel-actions.js";
import { buildSkillsRoute } from "#src/lib/panel-skills.js";
import { readProviderRoutingStatus, writeProviderRoutingStatus } from "#src/lib/provider-routing-status.js";
import { runSlowLaneWorker, type SlowLaneMessage } from "#src/lib/read-model-slow-lane.js";
import { ledgerSource } from "#src/lib/read-model-worker.js";
import { buildProviderRoutingRoute, buildSelfMeasurementRoute } from "#src/lib/serve.js";
import type { Route } from "#src/lib/service.js";
import type { ReadModelInstanceState } from "#src/lib/task-view.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { createViewShadow, legacyViewSampler, type ShadowEvidence, type ShadowRequest } from "#src/lib/view-shadow.js";
import { buildViewRoutes, oldestAsOf } from "#src/lib/views.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const CAPTURED = new URL("./fixtures/account-usage/claude-json.json", import.meta.url);
const SKILL = new URL("../.remudero/skills/review.yaml", import.meta.url);
const NOW = Date.parse("2026-09-22T12:00:00.000Z");
const CEILING = () => ({ usd: 150, provenance: "default" as const, committedDefaultUsd: 150 });

function measurementRow(ts: string, zeroTouchRate: number): string {
  return JSON.stringify({ ts, host: "fixture", run_id: `M-${ts}`, task_id: "MEASUREMENT", step: "measurement_cadence.ran", autonomy_rate: { status: "measured", zeroTouchRate } });
}

/** Core's state: a live ledger with a daemon poll and a measurement row, one archived measurement, the account file, a skill and a routing status. */
function world(): { root: string; ledgerPath: string; accountFilePath: string; config: HostViewConfig; setState: (state: string) => void; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}host-view-`));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const ledgerPath = join(stateDir, "ledger.ndjson");
  writeFileSync(join(stateDir, "ledger.2026-09-21T12-00-00-000Z.ndjson.gz"), gzipSync(`${measurementRow("2026-09-21T11:00:00.000Z", 0.5)}\n`));
  writeFileSync(ledgerPath, [
    JSON.stringify({ ts: "2026-09-22T11:00:00.000Z", run_id: "R-1", task_id: "W1-T1", step: "run.start" }),
    measurementRow("2026-09-22T11:30:00.000Z", 0.57),
    JSON.stringify({ ts: "2026-09-22T11:59:00.000Z", run_id: "D", task_id: "DAEMON", step: "daemon.tick" }),
  ].join("\n") + "\n");
  const accountFilePath = join(root, "claude.json");
  const setState = (state: string): void => {
    const captured = JSON.parse(readFileSync(CAPTURED, "utf8")) as { cachedUsageUtilization: Record<string, unknown> };
    captured.cachedUsageUtilization.creditState = state;
    // A minute-old reading, so the usage is current and the route carries its age.
    captured.cachedUsageUtilization.fetchedAtMs = NOW - 60_000;
    writeFileSync(accountFilePath, JSON.stringify(captured));
  };
  setState("subscription");
  mkdirSync(join(root, ".remudero", "skills"), { recursive: true });
  copyFileSync(SKILL, join(root, ".remudero", "skills", "review.yaml"));
  writeProviderRoutingStatus(root, { state: "not-probed", enabledProviders: ["claude"], reservePercent: 10, observedAtMs: NOW - 60_000, cacheValidMs: 600_000 });
  requestPause(root, "host view fixture");
  const config: HostViewConfig = { controlRoot: root, ledgerPath, skillsRoot: root, accountFilePath };
  return { root, ledgerPath, accountFilePath, config, setState, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function edges(ledgerPath: string): Array<Record<string, unknown>> {
  return readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => r.step === CREDIT_STATE_STEP);
}

const clockAt = (at: { ms: number }): Clock => ({ now: () => at.ms, date: () => new Date(at.ms), iso: () => new Date(at.ms).toISOString() });
const STATE: ReadModelInstanceState = { instance: "core", generation: 1, lease: "held", failures: 0, newestTs: "2026-09-22T11:59:00.000Z", tickedAt: NOW } as ReadModelInstanceState;
const ctx = (now: number) => ({ now, instances: [{ state: STATE }] });
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** The deps the host view's routes answer with, pinned to the fixture's clock and ceiling. */
function pinned(config: HostViewConfig): ReturnType<typeof hostReadDeps> {
  const deps = hostReadDeps(config);
  return { ...deps, control: { ...deps.control, now: () => NOW }, account: { ...deps.account, now: () => NOW, resolveCeiling: CEILING }, providerRouting: { ...deps.providerRouting, now: () => NOW } };
}

/** Every route on one server; returns a JSON GET by path. */
async function serving(routes: Route[]): Promise<{ get: (path: string) => Promise<{ status: number; body: unknown }>; close: () => void }> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    void routes.find((r) => r.path === path)!.handler(req, res, { params: {} } as never);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    get: async (path) => {
      const res = await fetch(`${base}${path}`);
      return { status: res.status, body: await res.json() };
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The slow lane's body in this thread, its passes fired by hand. */
function lane(config: Parameters<typeof runSlowLaneWorker>[1]) {
  let onMessage: ((msg: { type?: string; held?: unknown }) => void) | undefined;
  const posted: SlowLaneMessage[] = [];
  let next: (() => void) | undefined;
  const handle = runSlowLaneWorker({ on: (_event, run) => (onMessage = run), postMessage: (m) => void posted.push(m as SlowLaneMessage) }, config, {
    schedule: (run) => {
      next = run;
      return () => void (next = undefined);
    },
  });
  const passes = (): number => posted.filter((m) => m.type === "unit" && m.unit === "credit-edge").length;
  const settled = async (want: number): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (passes() < want && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(passes(), want, "the credit-edge unit ran");
  };
  return { handle, lease: () => onMessage?.({ type: "lease", held: true }), fire: () => next?.(), settled };
}

test("W1-T5053: a credit state change is ledgered once with no reader", async () => {
  const w = world();
  const l = lane({ accountUsage: { ledgerPath: w.ledgerPath, root: w.root, accountFilePath: w.accountFilePath }, intervalMs: 60_000 });
  const at = { ms: NOW };
  const view = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read: pinned(w.config), rateLimit: async () => 1, diskFree: () => 1 });
  try {
    l.lease();
    await l.settled(1);
    assert.deepEqual(edges(w.ledgerPath).map((r) => [r.state, r.previous]), [["subscription", undefined]], "the first known state is recorded with nobody reading");
    w.setState("credits");
    l.fire();
    await l.settled(2);
    assert.deepEqual(edges(w.ledgerPath).map((r) => [r.state, r.previous]), [["subscription", undefined], ["credits", "subscription"]], "the edge is recorded with nobody reading");
    l.fire();
    await l.settled(3);
    // The host view reads the same account file and appends nothing, however often it is built.
    for (let i = 0; i < 3; i++) {
      at.ms += HOST_PROBE_INTERVAL_MS;
      assert.equal((view.materialize(ctx(at.ms))[0]!.data as HostViewData).accountUsage.creditState, "credits");
    }
    assert.equal(edges(w.ledgerPath).length, 2, "an unchanged state appends nothing, and the view's builds append nothing");
  } finally {
    l.handle.stop();
    w.cleanup();
  }
});

test("W1-T5053: the account usage get route writes nothing", async () => {
  const w = world();
  w.setState("credits");
  const writes: unknown[] = [];
  const account: AccountUsageDeps = { ...pinned(w.config).account, writeLedger: (...args) => void writes.push(args) };
  // The host view's legacy side reads through the same deps the account route answers with.
  const legacy = hostLegacyView({ ...pinned(w.config), account }, () => undefined);
  const server = await serving([buildAccountUsageRoute(account), ...buildViewRoutes([legacy])]);
  try {
    const before = readFileSync(w.ledgerPath, "utf8");
    assert.deepEqual(edges(w.ledgerPath), [], "control: an unrecorded edge is there to be appended");
    for (let i = 0; i < 2; i++) {
      const usage = await server.get("/v1/account-usage");
      assert.equal(usage.status, 200);
      assert.equal((usage.body as { creditState?: string }).creditState, "credits");
      const host = await server.get(`/v1/views/${HOST_VIEW_NAME}`);
      assert.equal(host.status, 200);
      assert.equal((host.body as { data: HostViewData }).data.accountUsage.creditState, "credits");
    }
    assert.equal(readFileSync(w.ledgerPath, "utf8"), before, "a GET appended to the ledger");
    assert.deepEqual(writes, [], "a GET called the ledger appender");
  } finally {
    server.close();
    w.cleanup();
  }
});

test("W1-T5053: the host view carries each host route's body over the same inputs", async () => {
  const w = world();
  const at = { ms: NOW };
  const deps = pinned(w.config);
  const view = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read: deps, rateLimit: async () => 4321, diskFree: () => 123_456_789 });
  const server = await serving([
    buildControlStatusRoute(deps.control),
    buildAccountUsageRoute(deps.account),
    buildProviderRoutingRoute(deps.providerRouting),
    buildSkillsRoute({ root: w.root }),
    buildSelfMeasurementRoute({ stateDir: join(w.root, "state"), prewarm: false }),
  ]);
  try {
    const deadline = Date.now() + 10_000;
    let [body] = view.materialize(ctx(at.ms));
    // The real archive read can outlast one settle() on an instrumented CI runner.
    // Keep the probe clock pinned so these passes only re-compose landed readings.
    while ((body!.data.selfMeasurement.status !== "ok" || body!.data.gauges.rateLimitRemaining === undefined) && Date.now() < deadline) {
      await settle();
      [body] = view.materialize(ctx(at.ms));
    }
    // As the read model stores and serves it: JSON, where an undefined field is absent.
    const data = JSON.parse(JSON.stringify(body!.data)) as HostViewData;
    const route = async (path: string): Promise<unknown> => (await server.get(path)).body;
    assert.deepEqual(data.control, await route("/v1/control/status"));
    const usage = (await route("/v1/account-usage")) as Record<string, unknown>;
    assert.ok(Object.keys(usage).some((k) => k.endsWith("AgeMs")), "control: the route carries ages the view drops");
    assert.deepEqual(data.accountUsage, Object.fromEntries(Object.entries(usage).filter(([k]) => !k.endsWith("AgeMs"))));
    assert.deepEqual(data.providerRouting, await route("/v1/provider-routing"));
    assert.deepEqual({ skills: data.skills }, await route("/v1/skills"));
    assert.deepEqual(data.selfMeasurement, await route("/v1/self-measurement"));
    // CONTROLS: every part is populated, so no equality above holds by both sides being empty.
    assert.deepEqual([data.control.paused, data.control.daemonLive, data.skills.map((s) => s.name), data.providerRouting.state], [true, true, ["review"], "not-probed"]);
    assert.deepEqual(data.selfMeasurement.status === "ok" ? data.selfMeasurement.rows.map((r) => r.ts) : data.selfMeasurement, ["2026-09-22T11:30:00.000Z", "2026-09-21T11:00:00.000Z"], "the archive and the live file were both read");
    assert.deepEqual(data.gauges, { diskFreeBytes: 123_456_789, rateLimitRemaining: 4321 }, "the gauges are exact, never banded");
    assert.deepEqual(body!.sources.map((s) => [s.name, s.state]), [["host-probe:core", "fresh"], ["account:core", "fresh"], ["ledger:core", "fresh"], ["host-readings:core", "fresh"]]);
  } finally {
    server.close();
    w.cleanup();
  }
});

test("W1-T5053: the host view never waits on the rate limit and re-reads no file when a reading lands", async () => {
  const w = world();
  const at = { ms: NOW };
  let reads = 0;
  let answer: (n: number) => void = () => {};
  let rateCalls = 0;
  const base = pinned(w.config);
  const read = { ...base, account: { ...base.account, readLedger: (path: string) => (reads++, JSON.parse(`[${readFileSync(path, "utf8").trim().split("\n").join(",")}]`) as Array<Record<string, unknown>>) } };
  const view = createHostView({
    config: w.config, ledgerSource, clock: clockAt(at), intervalMs: 1_000,
    read, diskFree: () => undefined, rateLimit: () => (rateCalls++, new Promise<number | undefined>((resolve) => (answer = resolve as (n: number) => void))), selfMeasurement: async () => ({ status: "ok", rows: [] }),
  });
  try {
    const first = view.materialize(ctx(at.ms))[0]!.data as HostViewData;
    assert.deepEqual(first.gauges.reasons, { diskFreeBytes: `statfs of ${join(w.root, "state")} failed`, rateLimitRemaining: "gh api rate_limit has not answered yet" }, "the build answered without the rate limit");
    assert.equal(view.materialize(ctx(at.ms))[0]!.data, first, "an unchanged probe inside its interval is the same body");
    answer(4321);
    await settle();
    const landed = view.materialize(ctx(at.ms))[0]!.data as HostViewData;
    assert.equal(landed.gauges.rateLimitRemaining, 4321);
    assert.deepEqual(landed.selfMeasurement, { status: "ok", rows: [] });
    assert.deepEqual([reads, rateCalls], [1, 1], "a landing re-composes the probe: no file is read again and no new read starts");
    at.ms += 1_000;
    view.materialize(ctx(at.ms));
    assert.deepEqual([reads, rateCalls], [2, 2], "the next interval re-samples");
  } finally {
    w.cleanup();
  }
});

test("W1-T5053: a failed async reading is named and a host view without inputs builds nothing", async () => {
  const w = world();
  const at = { ms: NOW };
  const view = createHostView({
    config: w.config, ledgerSource, clock: clockAt(at),
    read: pinned(w.config), diskFree: () => 1, rateLimit: async () => { throw new Error("gh exploded"); }, selfMeasurement: async () => { throw new Error("union exploded"); },
  });
  const quiet = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read: pinned(w.config), diskFree: () => 1, rateLimit: async () => undefined, selfMeasurement: async (): Promise<LatestMeasurementRowsResult> => ({ status: "ok", rows: [] }) });
  try {
    view.materialize(ctx(at.ms));
    quiet.materialize(ctx(at.ms));
    await settle();
    const data = view.materialize(ctx(at.ms))[0]!.data as HostViewData;
    assert.equal(data.gauges.reasons?.rateLimitRemaining, "gh api rate_limit failed: gh exploded");
    assert.deepEqual(data.selfMeasurement, { status: "unreadable", reason: "the measurement read failed: union exploded" });
    assert.equal((quiet.materialize(ctx(at.ms))[0]!.data as HostViewData).gauges.reasons?.rateLimitRemaining, "gh api rate_limit did not answer a number");
    assert.deepEqual(createHostView({ ledgerSource }).materialize(ctx(at.ms)), [], "no config, no body");
    assert.deepEqual(view.materialize({ now: at.ms, instances: [] }), [], "no projected instance, no body");
    // A probe whose file read throws is not retried inside its interval.
    rmSync(join(w.root, ".remudero", "skills", "review.yaml"));
    writeFileSync(join(w.root, ".remudero", "skills", "broken.yaml"), "tools: [unclosed\n");
    const failing = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read: pinned(w.config), diskFree: () => 1, rateLimit: async () => 1, selfMeasurement: async () => ({ status: "ok", rows: [] }) });
    assert.throws(() => failing.materialize(ctx(at.ms)));
    assert.deepEqual(failing.materialize(ctx(at.ms)), [], "inside the interval the failed probe is not re-run");
  } finally {
    w.cleanup();
  }
});

test("W1-T5053: the host legacy side computes the route parts and takes the view's sampled readings", () => {
  const w = world();
  const at = { ms: NOW };
  try {
    const view = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read: pinned(w.config), diskFree: () => 7, rateLimit: async () => 9, selfMeasurement: async () => ({ status: "ok", rows: [] }) });
    const body = view.materialize(ctx(at.ms))[0]!;
    const sampled = body.data as HostViewData;
    const withView = hostLegacyView(pinned(w.config), () => body).compute(new URLSearchParams());
    assert.ok(!("error" in withView));
    assert.deepEqual(withView.data, sampled, "over the same inputs the legacy side equals the view");
    const cold = hostLegacyView(pinned(w.config), () => undefined).compute(new URLSearchParams());
    assert.ok(!("error" in cold));
    assert.equal(cold.data.selfMeasurement.status, "unreadable");
    assert.deepEqual(Object.keys(cold.data.gauges.reasons ?? {}), ["diskFreeBytes", "rateLimitRemaining"]);
    rmSync(w.accountFilePath);
    const unknown = hostLegacyView(pinned(w.config), () => undefined).compute(new URLSearchParams());
    assert.ok(!("error" in unknown));
    assert.equal(unknown.sources[0]?.state, "stale", "an unreadable account file is a stale account source");
    const unknownView = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read: pinned(w.config), diskFree: () => 7, rateLimit: async () => 9, selfMeasurement: async () => ({ status: "ok", rows: [] }) });
    assert.match(unknownView.materialize(ctx(at.ms))[0]!.sources[1]!.reason ?? "", /^account usage unreadable$/);
  } finally {
    w.cleanup();
  }
});

test("W1-T5053: the host view's config is the slow lane's inputs and its rate limit is a real gh read", async () => {
  assert.equal(hostViewConfig(undefined), undefined);
  assert.equal(hostViewConfig({ inbox: { root: "/repo" } }), undefined, "no credit-edge unit, no host inputs");
  assert.deepEqual(hostViewConfig({ inbox: { root: "/repo" }, accountUsage: { ledgerPath: "/ctl/state/ledger.ndjson", root: "/ctl", accountFilePath: "/home/.claude.json" } }),
    { controlRoot: "/ctl", ledgerPath: "/ctl/state/ledger.ndjson", skillsRoot: "/repo", accountFilePath: "/home/.claude.json" });
  assert.deepEqual(hostViewConfig({ accountUsage: { ledgerPath: "/ctl/state/ledger.ndjson", root: "/ctl" } }), { controlRoot: "/ctl", ledgerPath: "/ctl/state/ledger.ndjson", skillsRoot: "/ctl" });
  assert.equal(await readGhRateLimitRemainingAsync(async () => ({ resources: { core: { remaining: 12 } } })), 12);
  assert.equal(await readGhRateLimitRemainingAsync(async () => ({ resources: {} })), undefined);
  // The production seams, unfaked: a PATH `gh` answers the rate limit, and the real measurement reader runs.
  const shim = ghShim([{ when: "api rate_limit", stdout: JSON.stringify({ resources: { core: { remaining: 4999 } } }) }], { kind: "w1-t5053-gh" });
  const savedPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${savedPath}`;
  const w = world();
  try {
    const at = { ms: NOW };
    const view = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read: pinned(w.config) });
    view.materialize(ctx(at.ms));
    const deadline = Date.now() + 10_000;
    let data = view.materialize(ctx(at.ms))[0]!.data as HostViewData;
    while ((data.gauges.rateLimitRemaining === undefined || data.selfMeasurement.status !== "ok") && Date.now() < deadline) {
      await settle();
      data = view.materialize(ctx(at.ms))[0]!.data as HostViewData;
    }
    assert.equal(data.gauges.rateLimitRemaining, 4999);
    assert.equal(typeof data.gauges.diskFreeBytes, "number", "the real statfs answered");
    assert.equal(data.selfMeasurement.status, "ok");
  } finally {
    process.env.PATH = savedPath;
    rmSync(shim.dir, { recursive: true, force: true });
    w.cleanup();
  }
});

test("W1-T5053: the control part reads an unreadable ledger as unknown liveness, not a failed body", () => {
  const w = world();
  try {
    const body = controlStatusBody({ root: w.root, ledgerPath: w.ledgerPath, readLedger: () => { throw new Error("EACCES"); } });
    assert.deepEqual([body.paused, body.daemonLive, body.daemonLiveReason], [true, undefined, "ledger-unreadable"]);
  } finally {
    w.cleanup();
  }
});

// Host reading 2026-10-06 18:35-18:38Z: every host shadow sample diffed providerRouting (freshUntil, freshness,
// modelHealth, providers[0].model, a window's usedPercent, selected.model), judged real: 204 of 278 samples. Both
// sides run providerRoutingBody over the SAME state/provider-routing-status.json, which a worker rewrites in place
// on each spawn; the view read it at its probe and legacy when serve rendered the sample, so they read two
// different writes (observedAt was itself one of the differing paths), and a reading judged `fresh` at the probe
// is `stale` a minute later.
const NO_EVIDENCE: ShadowEvidence = { legacyAsOfMs: null, viewAsOfMs: null, named: new Set(), namedBeforeHorizon: new Set(), namedInGap: new Set(), duplicateIds: new Set(), duplicateRows: 0 };

/** A blocked routing reading observed at `observedAtMs`, valid for `validMs`, with `reservePercent` as its payload. */
function writeRouting(root: string, observedAtMs: number, validMs: number, reservePercent: number): void {
  writeProviderRoutingStatus(root, { state: "blocked", enabledProviders: ["claude"], reservePercent, observedAtMs, cacheValidMs: validMs, capacities: [] });
}

function probeHost(w: ReturnType<typeof world>, at: { ms: number }, afterRoutingRead?: () => void) {
  const read = pinned(w.config);
  read.providerRouting.now = () => at.ms;
  if (afterRoutingRead) {
    read.providerRouting.read = (root, options) => {
      const status = readProviderRoutingStatus(root, options);
      afterRoutingRead();
      return status;
    };
  }
  const view = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read, diskFree: () => 7, rateLimit: async () => 9, selfMeasurement: async () => ({ status: "ok", rows: [] }) });
  return view.materialize(ctx(at.ms))[0]!;
}

function compareHostBody(w: ReturnType<typeof world>, body: ReturnType<typeof probeHost>, legacyAt: number) {
  const reads = pinned(w.config);
  reads.providerRouting.now = () => legacyAt;
  const posted: ShadowRequest[] = [];
  const legacy = hostLegacyView(reads, () => body);
  legacyViewSampler({ legacy: [legacy], clock: clockAt({ ms: legacyAt }), defer: (run) => run(), post: (request) => void posted.push(request) })(HOST_VIEW_NAME, "", new URLSearchParams());
  assert.ok(posted[0]?.legacy, "legacy rendered the sample");
  const shadow = createViewShadow({ clock: clockAt({ ms: legacyAt }), log: () => {}, evidence: () => NO_EVIDENCE });
  return shadow.compare({ view: HOST_VIEW_NAME, key: "", requests: 0, legacy: posted[0].legacy, body: { data: body.data, asOf: oldestAsOf(body.sources), sources: body.sources } });
}

/** The view probes at `viewAt`; then `between` runs; then serve renders legacy at `legacyAt` and the worker compares. */
function compareHost(w: ReturnType<typeof world>, viewAt: number, legacyAt: number, between: () => void, tamper?: (data: HostViewData) => void) {
  const body = probeHost(w, { ms: viewAt });
  between();
  tamper?.(body.data);
  return compareHostBody(w, body, legacyAt);
}

const routingDiffs = (compared: { diffs: Array<{ path: string; classification: string; reason: string }> }) => compared.diffs.filter((d) => d.path.startsWith("providerRouting"));

test("a host providerRouting diff from a status rewritten between the two reads is timing, not real", () => {
  const w = world();
  try {
    writeRouting(w.root, NOW - 60_000, 600_000, 10);
    const compared = compareHost(w, NOW, NOW + 60_000, () => writeRouting(w.root, NOW + 30_000, 600_000, 25));
    const diffs = routingDiffs(compared);
    assert.ok(diffs.some((d) => d.path === "providerRouting.reservePercent"), "the payload differs: the comparison is not vacuous");
    assert.deepEqual(diffs.filter((d) => d.classification !== "timing"), [], "every providerRouting diff is explained by the rewrite");
    assert.match(diffs.find((d) => d.path === "providerRouting.reservePercent")!.reason, /legacy read the providerRouting reading observed at 2026-09-22T12:00:30.000Z, the body the one observed at 2026-09-22T11:59:00.000Z/);
  } finally {
    w.cleanup();
  }
});

test("W1-T20364 criterion 1: a routing rewrite before the host probe finishes counts as timing", () => {
  const w = world();
  try {
    writeRouting(w.root, NOW - 60_000, 600_000, 10);
    const at = { ms: NOW };
    const body = probeHost(w, at, () => {
      at.ms += 1;
      writeRouting(w.root, at.ms, 600_000, 25);
      at.ms += 1;
    });
    assert.equal(body.data.providerRouting.reservePercent, 10);
    const diffs = routingDiffs(compareHostBody(w, body, NOW + 60_000));
    assert.equal(diffs.find((d) => d.path === "providerRouting.reservePercent")?.classification, "timing");
    assert.deepEqual(diffs.filter((d) => d.classification !== "timing"), []);
  } finally {
    w.cleanup();
  }
});

test("a host provider reading judged on either side of its own deadline differs only in freshness, as timing", () => {
  const w = world();
  try {
    // Valid until NOW + 30 s: fresh at the view's probe, stale when legacy renders a minute later; nothing rewritten.
    writeRouting(w.root, NOW - 60_000, 90_000, 10);
    const diffs = routingDiffs(compareHost(w, NOW, NOW + 60_000, () => {}));
    assert.deepEqual(diffs.map((d) => [d.path, d.classification]), [["providerRouting.freshness", "timing"]]);
    assert.match(diffs[0]!.reason, /deadline 2026-09-22T12:00:30.000Z/);
  } finally {
    w.cleanup();
  }
});

test("W1-T20364 criterion 2: a routing value with no rewrite to explain it stays real", () => {
  const w = world();
  try {
    writeRouting(w.root, NOW - 60_000, 600_000, 10);
    // The same reading on both sides, a payload that differs anyway: nothing explains it.
    const at = { ms: NOW };
    const body = probeHost(w, at, () => { at.ms += 2; });
    body.data.providerRouting.reservePercent = 99;
    const same = routingDiffs(compareHostBody(w, body, NOW + 60_000));
    assert.deepEqual(same.map((d) => [d.path, d.classification]), [["providerRouting.reservePercent", "real"]]);
    assert.equal(body.sources.find((s) => s.name === "host-probe:core")?.asOf, clockAt({ ms: NOW }).iso());
    // Legacy read an OLDER reading than the view, observed before either read: not a rewrite between them.
    const older = routingDiffs(compareHost(w, NOW, NOW + 60_000, () => writeRouting(w.root, NOW - 120_000, 600_000, 25)));
    assert.ok(older.length > 0 && older.every((d) => d.classification === "real"), JSON.stringify(older));
    // The same reading judged on the same side of its deadline: a freshness diff there is real.
    writeRouting(w.root, NOW - 60_000, 600_000, 10);
    const fresh = routingDiffs(compareHost(w, NOW, NOW + 60_000, () => {}, (data) => void ((data.providerRouting as { freshness: string }).freshness = "stale")));
    assert.deepEqual(fresh.map((d) => [d.path, d.classification]), [["providerRouting.freshness", "real"]]);
  } finally {
    w.cleanup();
  }
});

// Host reading 2026-10-06 21:00:46Z, after #9667 deployed: the one host diff left was accountUsage.governorAsOf,
// legacy "2026-10-06T21:00:35.781Z" vs the view's "2026-10-06T20:55:08.902Z", judged real. The posture is the
// newest `daemon.headroom` row, appended every few minutes; the view read the ledger at its probe and legacy when
// serve rendered the sample 46 s into the minute, so a row landing between them was in legacy's read alone.
const HEADROOM = (ts: string, enforced: boolean): string => `${JSON.stringify({ ts, run_id: "DAEMON-1", task_id: "DAEMON", step: "daemon.headroom", enforced })}\n`;
const accountDiffs = (compared: { diffs: Array<{ path: string; classification: string; reason: string }> }) => compared.diffs.filter((d) => d.path.startsWith("accountUsage"));

test("a host governor posture from a headroom row landing between the two reads is timing, not real", () => {
  const w = world();
  try {
    appendFileSync(w.ledgerPath, HEADROOM("2026-10-06T20:55:08.902Z", true));
    const compared = compareHost(w, Date.parse("2026-10-06T21:00:00.000Z"), Date.parse("2026-10-06T21:00:46.278Z"),
      () => appendFileSync(w.ledgerPath, HEADROOM("2026-10-06T21:00:35.781Z", false)));
    const diffs = accountDiffs(compared);
    assert.deepEqual(diffs.map((d) => d.path).sort(), ["accountUsage.governor", "accountUsage.governorAsOf"], "the captured path and its state differ: not vacuous");
    assert.deepEqual(diffs.filter((d) => d.classification !== "timing"), [], JSON.stringify(diffs));
    assert.match(diffs[0]!.reason, /legacy read the accountUsage\.governorAsOf reading observed at 2026-10-06T21:00:35\.781Z, the body the one observed at 2026-10-06T20:55:08\.902Z/);
  } finally {
    w.cleanup();
  }
});

test("a host governor posture no row between the two reads explains stays real", () => {
  const w = world();
  try {
    appendFileSync(w.ledgerPath, HEADROOM("2026-10-06T20:55:08.902Z", true));
    appendFileSync(w.ledgerPath, HEADROOM("2026-10-06T20:59:30.000Z", true));
    const [viewAt, legacyAt] = [Date.parse("2026-10-06T21:00:00.000Z"), Date.parse("2026-10-06T21:00:46.278Z")];
    // The body holds an OLDER row than one already in the ledger at its probe: the view missed a row it read.
    const missed = accountDiffs(compareHost(w, viewAt, legacyAt, () => {}, (data) => void (data.accountUsage.governorAsOf = "2026-10-06T20:55:08.902Z")));
    assert.deepEqual(missed.map((d) => [d.path, d.classification]), [["accountUsage.governorAsOf", "real"]]);
    // The same row on both sides with a posture that differs anyway: nothing explains it.
    const posture = accountDiffs(compareHost(w, viewAt, legacyAt, () => {}, (data) => void (data.accountUsage.governor = "telemetry-only")));
    assert.deepEqual(posture.map((d) => [d.path, d.classification]), [["accountUsage.governor", "real"]]);
    // A row between the reads explains its own posture only: a differing usage field beside it stays real.
    const beside = accountDiffs(compareHost(w, viewAt, legacyAt, () => appendFileSync(w.ledgerPath, HEADROOM("2026-10-06T21:00:35.781Z", true)),
      (data) => void (data.accountUsage.measures = "tampered")));
    assert.deepEqual(beside.map((d) => [d.path, d.classification]).sort(), [["accountUsage.governorAsOf", "timing"], ["accountUsage.measures", "real"]]);
  } finally {
    w.cleanup();
  }
});

// Serve reading 2026-12-24 00:20:33Z: one comparison of host found diskFreeBytes (29162147840 against 29156372480) and
// rateLimitRemaining (12936 against 13102) real, and its streak was reset. Serve has no reading of its own for either:
// it copied them from the body it held, one sample behind the body the worker compared it with.
type HostBodyOf = ReturnType<ReturnType<typeof createHostView>["materialize"]>[number];
const readingDiffs = (compared: { diffs: Array<{ path: string; classification: string; reason: string }> }) =>
  compared.diffs.filter((d) => /^(gauges|selfMeasurement)/.test(d.path));

/** Serve renders legacy from the body it `held` at `legacyAt`, and the worker compares that with its own `newest`. */
function compareHeld(w: ReturnType<typeof world>, held: HostBodyOf, newest: HostBodyOf, legacyAt: number) {
  const posted: ShadowRequest[] = [];
  legacyViewSampler({ legacy: [hostLegacyView(pinned(w.config), () => held)], clock: clockAt({ ms: legacyAt }), defer: (run) => run(), post: (request) => void posted.push(request) })(HOST_VIEW_NAME, "", new URLSearchParams());
  const shadow = createViewShadow({ clock: clockAt({ ms: legacyAt }), log: () => {}, evidence: () => NO_EVIDENCE });
  return shadow.compare({ view: HOST_VIEW_NAME, key: "", requests: 0, legacy: posted[0]!.legacy!, body: { data: newest.data, asOf: oldestAsOf(newest.sources), sources: newest.sources } });
}

/** A view whose disk, rate limit and measurement readings are set by hand, each async one landing when told to. */
function steppedView(w: ReturnType<typeof world>, at: { ms: number }) {
  const readings = { disk: 29_162_147_840 };
  const answers: { rate?: (n: number) => void; rows?: (r: LatestMeasurementRowsResult) => void } = {};
  const view = createHostView({
    config: w.config, ledgerSource, clock: clockAt(at), read: pinned(w.config), diskFree: () => readings.disk,
    rateLimit: () => new Promise((resolve) => (answers.rate = resolve)), selfMeasurement: () => new Promise((resolve) => (answers.rows = resolve)),
  });
  return { readings, answers, build: () => view.materialize(ctx(at.ms))[0]! };
}

test("W1-T18535 criterion 1: gauges and self-measurement from two samples taken at different times differ as timing", async () => {
  const w = world();
  const at = { ms: NOW };
  try {
    const { readings, answers, build } = steppedView(w, at);
    const first = build();
    // The rate limit lands between two probes: the body is composed again and its probe time stays.
    at.ms += 2_000;
    answers.rate!(12_936);
    await settle();
    const rated = build();
    assert.equal(rated.sources[0]!.asOf, first.sources[0]!.asOf, "control: no new probe ran");
    const landing = readingDiffs(compareHeld(w, first, rated, at.ms + 5));
    assert.deepEqual(landing.map((d) => d.path).sort(), ["gauges.rateLimitRemaining", "gauges.reasons"], "the landing differs: not vacuous");
    assert.deepEqual(landing.filter((d) => d.classification !== "timing"), []);
    // So does the self-measurement.
    at.ms += 1_000;
    answers.rows!({ status: "ok", rows: [] });
    await settle();
    const measured = build();
    const rows = readingDiffs(compareHeld(w, rated, measured, at.ms + 5));
    assert.ok(rows.length > 0 && rows.every((d) => d.path.startsWith("selfMeasurement") && d.classification === "timing"), JSON.stringify(rows));
    // The next probe samples the disk while serve still holds the body before it.
    at.ms = NOW + HOST_PROBE_INTERVAL_MS;
    readings.disk = 29_156_372_480;
    const probed = build();
    const disk = readingDiffs(compareHeld(w, measured, probed, at.ms + 5));
    assert.deepEqual(disk.map((d) => [d.path, d.classification]), [["gauges.diskFreeBytes", "timing"]]);
    assert.match(disk[0]!.reason, /legacy read host-readings:core as of 2026-09-22T12:00:03.000Z, the body as of 2026-09-22T12:01:00.000Z/);
    assert.deepEqual(compareHeld(w, probed, probed, at.ms + 5).diffs, [], "one body on both sides has no difference");
  } finally {
    w.cleanup();
  }
});

test("W1-T18535 criterion 2: two gauges or measurements of one sample time with different values are a real difference", async () => {
  const w = world();
  const at = { ms: NOW };
  try {
    const { answers, build } = steppedView(w, at);
    build();
    answers.rate!(12_936);
    answers.rows!({ status: "ok", rows: [] });
    await settle();
    const body = build();
    const tampered = structuredClone(body);
    tampered.data.gauges.rateLimitRemaining = 13_102;
    tampered.data.selfMeasurement = { status: "unreadable", reason: "tampered" };
    const diffs = readingDiffs(compareHeld(w, tampered, body, at.ms + 60_000));
    assert.ok(diffs.some((d) => d.path === "gauges.rateLimitRemaining") && diffs.some((d) => d.path.startsWith("selfMeasurement")), JSON.stringify(diffs));
    assert.deepEqual(diffs.filter((d) => d.classification !== "real"), []);
    // A sample at another time explains its own readings only: a differing control part beside them stays real.
    const older = structuredClone(body);
    older.sources = older.sources.map((source) => (source.name === "host-readings:core" ? { ...source, asOf: new Date(NOW - 1_000).toISOString() } : source));
    const other = structuredClone(body);
    other.data.control.stopped = !other.data.control.stopped;
    other.data.gauges.diskFreeBytes = 1;
    const beside = compareHeld(w, older, other, at.ms + 60_000).diffs.filter((d) => /^(gauges|control)/.test(d.path));
    assert.deepEqual(beside.map((d) => [d.path, d.classification]).sort(), [["control.stopped", "real"], ["gauges.diskFreeBytes", "timing"]]);
  } finally {
    w.cleanup();
  }
});

// Serve reading 2026-12-24T06:30:12Z: host's one real difference was providerRouting.modelHealth.requestedModel, `sonnet`
// in the view and `claude-sonnet-5-5` in legacy, and it ended a streak of over 200 samples. A newer policy refresh file
// replaces the model and the policy of the status file, whose `observedAt` stays, so the two reads named one time.
/** The status file the daemon's last decision left, and the refresh file a later spawn without a probe writes beside it. */
function writeRefresh(root: string, observedAtMs: number, requestedModel: string): void {
  writeProviderRoutingStatus(root, { state: "not-probed", enabledProviders: ["claude"], reservePercent: 10, observedAtMs, cacheValidMs: 600_000,
    modelHealth: { requestedModel, routedModel: requestedModel, state: "healthy", source: "fresh", eligible: true, degradedModels: [] } });
}

test("W1-T18618 criterion 2: a model a newer refresh file replaced between the two reads is timing, not real", () => {
  const w = world();
  try {
    writeRouting(w.root, NOW - 60_000, 600_000, 10);
    writeRefresh(w.root, NOW - 30_000, "sonnet");
    const diffs = routingDiffs(compareHost(w, NOW, NOW + 35_000, () => writeRefresh(w.root, NOW + 20_000, "claude-sonnet-5-5")));
    assert.ok(diffs.some((d) => d.path === "providerRouting.modelHealth.requestedModel"), `the captured path differs: ${JSON.stringify(diffs)}`);
    assert.ok(!diffs.some((d) => d.path === "providerRouting.observedAt"), "control: both reads name the status file's one time");
    assert.deepEqual(diffs.filter((d) => d.classification !== "timing"), []);
    assert.match(diffs.find((d) => d.path.endsWith("requestedModel"))!.reason, /policyObservedAt reading observed at 2026-09-22T12:00:20.000Z, the body the one observed at 2026-09-22T11:59:30.000Z/);
    // The newer refresh explains the parts it replaces, and nothing beside them.
    const beside = routingDiffs(compareHost(w, NOW + 60_000, NOW + 95_000, () => writeRefresh(w.root, NOW + 80_000, "opus"),
      (data) => void ((data.providerRouting as { reservePercent: number }).reservePercent = 99)));
    assert.deepEqual(beside.filter((d) => d.classification === "real").map((d) => d.path), ["providerRouting.reservePercent"]);
  } finally {
    w.cleanup();
  }
});

test("W1-T18618 criterion 3: two models with the same observation time are a real difference", () => {
  const w = world();
  try {
    writeRouting(w.root, NOW - 60_000, 600_000, 10);
    writeRefresh(w.root, NOW - 30_000, "sonnet");
    const diffs = routingDiffs(compareHost(w, NOW, NOW + 60_000, () => {}, (data) => void ((data.providerRouting.modelHealth as { requestedModel: string }).requestedModel = "opus")));
    assert.deepEqual(diffs.map((d) => [d.path, d.classification]), [["providerRouting.modelHealth.requestedModel", "real"]]);
  } finally {
    w.cleanup();
  }
});

/** One sampler and one view over many minutes: `minute` probes the view, runs `between`, then samples legacy 40 s later. */
function minutes(w: ReturnType<typeof world>) {
  const at = { ms: NOW };
  let live = at.ms;
  const deps = pinned(w.config);
  const reads = { ...deps, providerRouting: { ...deps.providerRouting, now: () => live } };
  const view = createHostView({ config: w.config, ledgerSource, clock: clockAt(at), read: reads, diskFree: () => 7, rateLimit: async () => 9, selfMeasurement: async () => ({ status: "ok", rows: [] }) });
  let body: HostBodyOf;
  const posted: ShadowRequest[] = [];
  const sample = legacyViewSampler({ legacy: [hostLegacyView(reads, () => body)], clock: clockAt(at), defer: (run) => run(), post: (request) => void posted.push(request) });
  return (between: () => void, tamper?: (data: HostViewData) => void) => {
    live = at.ms;
    body = structuredClone(view.materialize(ctx(at.ms))[0]!);
    tamper?.(body.data);
    at.ms += 40_000;
    live = at.ms;
    between();
    sample(HOST_VIEW_NAME, "", new URLSearchParams());
    const legacy = posted.at(-1)!.legacy!;
    const compared = createViewShadow({ clock: clockAt(at), log: () => {}, evidence: () => NO_EVIDENCE })
      .compare({ view: HOST_VIEW_NAME, key: "", requests: 0, legacy, body: { data: body.data, asOf: oldestAsOf(body.sources), sources: body.sources } });
    at.ms += 20_000 + HOST_PROBE_INTERVAL_MS;
    return compared.diffs.map((d) => [d.path, d.classification, d.reason] as const);
  };
}
const classesOf = (diffs: ReadonlyArray<readonly [string, string, string]>): string[] => [...new Set(diffs.map(([, classification]) => classification))];

test("W1-T18618 criterion 4: a value that changed between the two reads of any host file is timing once legacy has read the earlier one", () => {
  const credits = { provider: "codex" as const, readable: true, windows: [{ name: "weekly", usedPercent: 99 }], credits: { hasCredits: true, unlimited: false, balance: 50 } };
  const changes: Array<[string, RegExp, (w: ReturnType<typeof world>) => void]> = [
    ["a pause that is cleared", /^control\.paused$/, (w) => void resumeFleet(w.root)],
    ["a rotated ledger", /^control\.daemonLive/, (w) => writeFileSync(w.ledgerPath, "")],
    ["another account state", /^accountUsage\.creditState$/, (w) => w.setState("credits")],
    ["a skill that is removed", /^skills/, (w) => rmSync(join(w.root, ".remudero", "skills", "review.yaml"))],
    ["credits that ran out", /^providerRouting\.providers.*creditsLane$/, (w) =>
      writeProviderRoutingStatus(w.root, { state: "invalidate-credits", enabledProviders: ["codex"], reservePercent: 10, observedAtMs: NOW + 130_000, cacheValidMs: 600_000 })],
  ];
  for (const [name, path, change] of changes) {
    const w = world();
    try {
      writeProviderRoutingStatus(w.root, { state: "blocked", enabledProviders: ["codex"], reservePercent: 10, observedAtMs: NOW - 60_000, cacheValidMs: 600_000, capacities: [credits] });
      const minute = minutes(w);
      assert.deepEqual(minute(() => {}), [], `control: ${name}: the two sides agree before it`);
      const moved = minute(() => change(w));
      assert.ok(moved.some(([at]) => path.test(at)), `control: ${name} differs: ${JSON.stringify(moved)}`);
      assert.deepEqual(classesOf(moved), ["timing"], `${name}: ${JSON.stringify(moved)}`);
      assert.match(moved.find(([at]) => path.test(at))![2], /legacy read the view's value itself at 2026-09-22T12:00:40.000Z/);
      assert.deepEqual(minute(() => {}), [], `${name}: the next probe reads it too`);
    } finally {
      w.cleanup();
    }
  }
});

test("W1-T18618 criterion 5: a view that keeps the earlier value, or holds one legacy never read, is a real difference", () => {
  const w = world();
  try {
    const minute = minutes(w);
    const keepsPause = (data: HostViewData): void => void (data.control.paused = true);
    minute(() => {});
    minute(() => void resumeFleet(w.root), keepsPause);
    const kept = minute(() => {}, keepsPause);
    assert.deepEqual(kept.map(([path, classification]) => [path, classification]), [["control.paused", "real"]], "legacy read the new value the last time too");
    const never = minute(() => {}, (data) => void (data.accountUsage.measures = "tampered"));
    assert.deepEqual(never.map(([path, classification]) => [path, classification]), [["accountUsage.measures", "real"]]);
  } finally {
    w.cleanup();
  }
});
