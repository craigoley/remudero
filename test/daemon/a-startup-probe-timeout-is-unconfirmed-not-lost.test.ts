import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import "#src/lib/live-analytics-snapshot-cache.js";
import { recordWorkerProvidersAtStart } from "#src/cli/commands/daemon.js";
import { resolveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import { configPath, type Config } from "#src/lib/config.js";
import { FOUNDRY_CLAUDE_API_KEY_ENV, FOUNDRY_CLAUDE_ENDPOINT_ENV } from "#src/lib/worker-provider.js";
import type { Escalation } from "#src/lib/escalate.js";
import { appendLedger } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const PRIMARY = "https://primary.openai.azure.com";
const SECONDARY = "https://secondary.openai.azure.com";
const KNOWN = ["Kimi-K3.1-Pro", "gpt-5.6-luna", "gpt-6.1-sol", "gpt-6.2-sol"];
const SLOW = ["Kimi-K3.1-Pro", "gpt-5.6-luna", "gpt-6.1-sol"];

/** How one account answers: reachable names, a hang until the startup deadline, a 503, or nothing. */
type Mode = "hang" | "http503" | { reachable: readonly string[] };

function reply(url: URL, reachable: readonly string[]): Response {
  const name = decodeURIComponent(url.pathname.split("/")[3] ?? "");
  return reachable.includes(name)
    ? Response.json({ error: { code: "invalid_request_error", param: "messages", message: "messages must be non-empty" } }, { status: 400 })
    : Response.json({ error: { code: "DeploymentNotFound", message: "The API deployment does not exist" } }, { status: 404 });
}

function scenario(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}probe-timeout-`));
  mkdirSync(join(root, "state"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "state", "ledger.ndjson");
  const alerts: Escalation[] = [];
  const fetched: string[] = [];
  let ticks = 0;
  /** Every row and start takes the next second, so the newest-first history order is the order they ran in. */
  const slot = () => new Date(Date.now() + ++ticks * 1000).toISOString();
  let deadline = new AbortController();
  const modes: Record<string, Mode> = {};
  const env: NodeJS.ProcessEnv = { ...process.env, RMD_OPENWEIGHT_API_KEY: "primary-key", RMD_CASH_SECONDARY_API_KEY: "secondary-key" };
  delete env[FOUNDRY_CLAUDE_ENDPOINT_ENV];
  delete env[FOUNDRY_CLAUDE_API_KEY_ENV];
  t.mock.property(process, "env", env);
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    fetched.push(decodeURIComponent(url.pathname.split("/")[3] ?? ""));
    const mode = modes[url.origin];
    if (mode === "hang") {
      const signal = init?.signal as AbortSignal;
      await new Promise<never>((_, reject) => {
        const fail = () => reject(signal.reason ?? new Error("aborted"));
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      });
    }
    if (mode === "http503") return Response.json({ error: { code: "ServiceUnavailable" } }, { status: 503 });
    return reply(url, (mode as { reachable: readonly string[] }).reachable);
  });
  const config = (mapped: boolean = true, extra: Partial<Config["workerProviders"]> = {}): Config => ({
    root, claudeBin: "/bin/true",
    workerProviders: { enabled: ["cash"], cashEndpoint: PRIMARY, ...extra,
      cashDeploymentEndpoints: mapped
        ? { "gpt-6.2-sol": { endpoint: SECONDARY, keyEnv: "RMD_CASH_SECONDARY_API_KEY" } } : {} },
  });
  const rows = (): Row[] => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((raw) => JSON.parse(raw));
  const snapshots = () => rows().filter((row) => row.step === "daemon.worker_providers");
  return {
    alerts, fetched, modes, rows, snapshots, config,
    /** The row origin/main wrote for an earlier start (no unconfirmed field). */
    seed(cash: string[], extra: Row = {}) {
      appendLedger(path, { ts: slot(), run_id: "earlier", task_id: "DAEMON",
        step: "daemon.worker_providers", config_file: configPath(), enabled_providers: ["cash"], cash_deployments: cash,
        cash_read: "readable", cash_unreadable_deployments: [], cash_confirmed_absent_deployments: [], comparison: "first-start", ...extra });
    },
    /** One start; a "hang" account rejects only after the shared startup signal aborts. */
    async start(cfg: Config) {
      deadline = new AbortController();
      const at = slot();
      const timer = setTimeout(() => deadline.abort(new Error("fixture: startup deadline")), 25);
      try {
        await recordWorkerProvidersAtStart({
          config: cfg, policy: resolveProviderRoutingPolicy(root, cfg), at,
          log: (step, extra = {}) => appendLedger(path, { ts: at, run_id: `start-${ticks}`, task_id: "DAEMON", step, ...extra }),
          raise: (e) => { alerts.push(e); return "https://github.com/example/test/issues/1"; },
        });
      } finally { clearTimeout(timer); }
      return at;
    },
  };
}

test("W1-T16315 criterion 1: a start whose probes time out records the known deployments as unconfirmed and raises nothing", async (t) => {
  const s = scenario(t);
  s.seed(KNOWN);
  s.modes[PRIMARY] = "hang";
  s.modes[SECONDARY] = { reachable: ["gpt-6.2-sol"] };
  await s.start(s.config());
  const row = s.snapshots().at(-1)!;
  assert.deepEqual(row.cash_deployments, ["gpt-6.2-sol"]);
  assert.deepEqual(row.cash_unconfirmed_deployments, SLOW);
  assert.deepEqual(row.cash_unreadable_deployments, []);
  assert.equal(row.cash_read, "unreadable");
  assert.equal(s.alerts.length, 0);
});

test("W1-T16315 criterion 2: the next start probes every unconfirmed deployment and a reachable one is back with no escalation", async (t) => {
  const s = scenario(t);
  s.seed(KNOWN);
  s.modes[PRIMARY] = "hang";
  s.modes[SECONDARY] = { reachable: ["gpt-6.2-sol"] };
  await s.start(s.config());
  s.fetched.length = 0;
  s.modes[PRIMARY] = { reachable: SLOW };
  await s.start(s.config());
  for (const name of SLOW) assert.ok(s.fetched.includes(name), `${name} was probed again`);
  const row = s.snapshots().at(-1)!;
  assert.deepEqual(row.cash_deployments, [...KNOWN].sort());
  assert.deepEqual(row.cash_unconfirmed_deployments, []);
  assert.equal(s.alerts.length, 0);
});

test("W1-T16315 criterion 3: a deployment unconfirmed twice in a row escalates as lost, and a 503 or an absence after one escalates too", async (t) => {
  const s = scenario(t);
  s.seed(KNOWN);
  s.modes[PRIMARY] = "hang";
  s.modes[SECONDARY] = { reachable: ["gpt-6.2-sol"] };
  await s.start(s.config());
  assert.equal(s.alerts.length, 0);
  await s.start(s.config());
  assert.equal(s.alerts.length, 1);
  assert.equal(s.alerts[0].class, "MANUAL");
  assert.equal(s.alerts[0].summary, `Worker providers lost at startup: ${SLOW.map((name) => `cash:${name}`).join(", ")}`);
  assert.match(s.alerts[0].detail, /two starts in a row/);
  for (const name of SLOW) assert.ok(s.alerts[0].detail.includes(`cash:${name}`));

  for (const [label, mode] of [["a 503", "http503"], ["a confirmed absence", { reachable: [] }]] as const) {
    {
    const later = s;
    later.alerts.length = 0;
    later.seed([], { cash_unconfirmed_deployments: ["gpt-5.6-luna"] });
    later.modes[PRIMARY] = mode;
    await later.start(later.config(false));
    assert.equal(later.alerts.length, 1, label);
    assert.equal(later.alerts[0].summary, "Worker providers lost at startup: cash:gpt-5.6-luna", label);
    assert.doesNotMatch(later.alerts[0].detail, /two starts in a row/, label);
    }
  }
});

test("W1-T16315 criterion 4: a loss that is not the startup deadline escalates with today's key and text", async (t) => {
  const s = scenario(t);
  const cases: Array<[string, Mode, string]> = [
    ["an HTTP 503", "http503", "RMD_OPENWEIGHT_API_KEY"],
    ["a confirmed absence", { reachable: [] }, "RMD_OPENWEIGHT_API_KEY"],
    ["a missing credential", { reachable: ["gpt-6.1-sol"] }, "RMD_CASH_ABSENT_KEY"],
  ];
  for (const [label, mode, keyEnv] of cases) {
    s.alerts.length = 0;
    s.seed(["gpt-6.1-sol"]);
    s.modes[PRIMARY] = mode;
    const cfg = s.config(false);
    cfg.workerProviders!.cashDeploymentEndpoints = { "gpt-6.1-sol": { endpoint: PRIMARY, keyEnv } };
    await s.start(cfg);
    assert.equal(s.alerts.length, 1, label);
    const key = createHash("sha256").update(JSON.stringify([["cash", "cash:gpt-6.1-sol"], ["cash:gpt-6.1-sol"]])).digest("hex");
    assert.equal(s.alerts[0].taskId, `DAEMON-PROVIDERS:${key}`, label);
    assert.equal(s.alerts[0].summary, "Worker providers lost at startup: cash:gpt-6.1-sol", label);
    assert.ok(s.alerts[0].detail.startsWith("Lost: cash:gpt-6.1-sol. Config file: "), label);
    assert.deepEqual(s.snapshots().at(-1)!.cash_unconfirmed_deployments, [], label);
  }
});
