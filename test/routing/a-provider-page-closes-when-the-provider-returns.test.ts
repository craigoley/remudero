/**
 * W1-T17652: a provider-loss page (DAEMON-PROVIDERS) and a provider-unreadable page (PROVIDER-UNREADABLE) close
 * themselves once the provider reads again. Before this, every flap of a startup probe left an operator issue open
 * forever (20 open across five repositories on 2026-12-21, none of them a standing outage).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { providerLossPagesPath, recordWorkerProvidersAtStart } from "#src/cli/commands/daemon.js";
import { resolveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import type { Config, WorkerProviderId } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import {
  PROVIDER_UNREADABLE_PAGE_MS,
  readProviderRoutingStatus,
  watchProviderReadability,
  writeProviderRoutingStatus,
} from "#src/lib/provider-routing-status.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const PAGE = "https://github.com/example/test/issues/7";

function deploymentReply(url: string | URL | Request, available: readonly string[]): Response {
  const name = decodeURIComponent(new URL(String(url)).pathname.split("/")[3] ?? "");
  return available.includes(name)
    ? Response.json({ error: { code: "invalid_request_error", param: "messages", message: "messages must be non-empty" } }, { status: 400 })
    : Response.json({ error: { code: "DeploymentNotFound", message: "The API deployment does not exist" } }, { status: 404 });
}

function startup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}provider-page-`));
  mkdirSync(join(root, "state"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "state", "ledger.ndjson");
  const closed: Array<{ url: string; comment: string }> = [];
  let raised = 0;
  let starts = 0;
  let failClose = false;
  const rows = (): Row[] => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((raw) => JSON.parse(raw));
  return {
    root, rows, closed,
    get raised() { return raised; },
    set failClose(value: boolean) { failClose = value; },
    pages: (): Record<string, string[]> => {
      try { return JSON.parse(readFileSync(providerLossPagesPath(root), "utf8")); } catch { return {}; }
    },
    async start(reachable: string[], known: string[] = ["gpt-6.1-sol", "gpt-6.2-sol"]) {
      const config: Config = { root, claudeBin: "/bin/true", workerProviders: {
        enabled: ["cash"], cashEndpoint: "https://fixture.openai.azure.com",
        cashDeploymentEndpoints: Object.fromEntries(known.map((name) =>
          [name, { endpoint: "https://fixture.openai.azure.com", keyEnv: "RMD_OPENWEIGHT_API_KEY" }])) } };
      const priorKey = process.env.RMD_OPENWEIGHT_API_KEY;
      process.env.RMD_OPENWEIGHT_API_KEY = "fixture-key";
      const fetched = t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => deploymentReply(url, reachable));
      const at = new Date(Date.parse("2026-12-21T08:00:00Z") + starts++ * 60_000).toISOString();
      try {
        await recordWorkerProvidersAtStart({
          config, policy: resolveProviderRoutingPolicy(root, config), at,
          log: (step, extra = {}) => appendLedger(path, { ts: at, run_id: `start-${starts}`, task_id: "DAEMON", step, ...extra }),
          raise: () => { raised++; return PAGE; },
          close: (url, comment) => {
            if (failClose) throw new Error("fixture: gh refused the close");
            closed.push({ url, comment });
          },
        });
      } finally {
        fetched.mock.restore();
        if (priorKey === undefined) delete process.env.RMD_OPENWEIGHT_API_KEY;
        else process.env.RMD_OPENWEIGHT_API_KEY = priorKey;
      }
    },
  };
}

test("W1-T17652 criterion 1: a provider-loss page closes at the first start where every provider it named reads again", async (t) => {
  const s = startup(t);
  await s.start(["gpt-6.1-sol", "gpt-6.2-sol"]);
  await s.start(["gpt-6.1-sol"]);
  assert.equal(s.raised, 1);
  assert.deepEqual(s.pages(), { [PAGE]: ["cash:gpt-6.2-sol"] });

  await s.start(["gpt-6.1-sol"]);
  assert.equal(s.closed.length, 0, "a page stays open while its provider is still missing");

  await s.start(["gpt-6.1-sol", "gpt-6.2-sol"]);
  assert.equal(s.closed.length, 1);
  assert.equal(s.closed[0].url, PAGE);
  assert.match(s.closed[0].comment, /cash:gpt-6\.2-sol/);
  assert.deepEqual(s.pages(), {});
  assert.ok(s.rows().some((row) => row.step === "daemon.worker_providers_page_closed" && row.issue_url === PAGE));
});

test("W1-T17652 criterion 2: a close that fails keeps the page and the next start retries it", async (t) => {
  const s = startup(t);
  writeFileSync(providerLossPagesPath(s.root), JSON.stringify({ [PAGE]: ["cash:gpt-6.2-sol"] }));
  s.failClose = true;
  await s.start(["gpt-6.1-sol", "gpt-6.2-sol"]);
  assert.deepEqual(s.pages(), { [PAGE]: ["cash:gpt-6.2-sol"] });
  assert.ok(s.rows().some((row) => row.step === "daemon.worker_providers_page_close_failed" && row.issue_url === PAGE));
  s.failClose = false;
  await s.start(["gpt-6.1-sol", "gpt-6.2-sol"]);
  assert.deepEqual(s.closed.map((c) => c.url), [PAGE]);
  assert.deepEqual(s.pages(), {});
});

test("W1-T17652 criterion 2: an unreadable page file closes nothing and raises nothing", async (t) => {
  const s = startup(t);
  writeFileSync(providerLossPagesPath(s.root), "{not json");
  await s.start(["gpt-6.1-sol", "gpt-6.2-sol"]);
  writeFileSync(providerLossPagesPath(s.root), JSON.stringify([PAGE]));
  await s.start(["gpt-6.1-sol", "gpt-6.2-sol"]);
  assert.equal(s.closed.length, 0);
  assert.equal(s.raised, 0);
});

test("W1-T17652 criterion 3: a provider-unreadable page closes when the provider reads again", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}provider-unreadable-page-`));
  mkdirSync(join(root, "state"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const T0 = Date.parse("2026-12-21T08:00:00Z");
  const publish = (atMs: number, capacities: ProviderCapacity[]) =>
    writeProviderRoutingStatus(root, { state: "blocked", capacities, enabledProviders: ["claude", "codex"] as WorkerProviderId[],
      reservePercent: 10, observedAtMs: atMs, cacheValidMs: 60_000 });
  const readable = (provider: WorkerProviderId): ProviderCapacity => ({ provider, readable: true, windows: [{ name: "5h", usedPercent: 10 }] });
  const unreadable = (provider: WorkerProviderId): ProviderCapacity => ({ provider, readable: false, windows: [], detail: "capacity read failed" });
  const closed: string[] = [];
  const steps: string[] = [];
  const look = (atMs: number) => watchProviderReadability({
    root, home: "/home/daemon",
    read: (r) => readProviderRoutingStatus(r, { now: () => atMs }),
    raise: () => PAGE,
    close: (url) => { closed.push(url); },
    log: (step) => steps.push(step),
  });
  publish(T0, [readable("claude"), unreadable("codex")]);
  await look(T0);
  publish(T0 + PROVIDER_UNREADABLE_PAGE_MS, [readable("claude"), unreadable("codex")]);
  await look(T0 + PROVIDER_UNREADABLE_PAGE_MS);
  assert.equal(closed.length, 0);
  publish(T0 + PROVIDER_UNREADABLE_PAGE_MS + 60_000, [readable("claude"), readable("codex")]);
  await look(T0 + PROVIDER_UNREADABLE_PAGE_MS + 60_000);
  assert.deepEqual(closed, [PAGE]);
  assert.ok(steps.includes("provider.unreadable_page_closed"));
});

test("W1-T17652 criterion 3: a provider-unreadable page whose close fails is logged and the stretch still ends", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}provider-unreadable-fail-`));
  mkdirSync(join(root, "state"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const T0 = Date.parse("2026-12-21T09:00:00Z");
  const publish = (atMs: number, codexReadable: boolean) =>
    writeProviderRoutingStatus(root, { state: "blocked", enabledProviders: ["claude", "codex"] as WorkerProviderId[],
      capacities: [{ provider: "claude", readable: true, windows: [{ name: "5h", usedPercent: 10 }] },
        codexReadable ? { provider: "codex", readable: true, windows: [{ name: "5h", usedPercent: 10 }] }
          : { provider: "codex", readable: false, windows: [], detail: "capacity read failed" }],
      reservePercent: 10, observedAtMs: atMs, cacheValidMs: 60_000 });
  const steps: string[] = [];
  let attempts = 0;
  const look = (atMs: number) => watchProviderReadability({
    root, home: "/home/daemon",
    read: (r) => readProviderRoutingStatus(r, { now: () => atMs }),
    raise: () => PAGE,
    close: () => { attempts++; throw new Error("fixture: gh refused the close"); },
    log: (step) => steps.push(step),
  });
  for (const [atMs, ok] of [[T0, false], [T0 + PROVIDER_UNREADABLE_PAGE_MS, false], [T0 + PROVIDER_UNREADABLE_PAGE_MS + 60_000, true]] as const) {
    publish(atMs, ok);
    await look(atMs);
  }
  assert.equal(attempts, 1);
  assert.ok(steps.includes("provider.unreadable_page_close_failed"));
  assert.ok(steps.includes("provider.readable_restored"));
});
