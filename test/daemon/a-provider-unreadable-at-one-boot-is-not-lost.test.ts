import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CASH_RATE_LIMITED_STARTS_BEFORE_LOST, recordWorkerProvidersAtStart } from "#src/cli/commands/daemon.js";
import type { Config } from "#src/lib/config.js";
import type { Escalation } from "#src/lib/escalate.js";
import { appendLedger } from "#src/lib/ledger.js";
import { resolveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { FOUNDRY_CLAUDE_API_KEY_ENV, FOUNDRY_CLAUDE_ENDPOINT_ENV, FOUNDRY_CLAUDE_PRICES } from "#src/lib/worker-provider.js";
import { setProcessEnv } from "#test/helpers/process-env.js";

type Row = Record<string, unknown>;
type Answer = "reads" | "absent" | "limited" | "limited, no JSON" | "offline";
/** The made-up deployment every start asks for first, to learn that the account can say "not found". */
const CONTROL = "rmd-absent-";
const BUSY = "muse-ember-1.1";
const OTHER = "Kimi-K3.1-Pro";
const LOST = `Worker providers lost at startup: cash:${BUSY}`;

function scenario(t: TestContext, foundry = false) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}one-boot-`));
  mkdirSync(join(root, "state"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "state", "ledger.ndjson");
  const alerts: Escalation[] = [];
  const answers: Record<string, Answer> = { [OTHER]: "reads", [BUSY]: "reads" };
  let ticks = 0;
  setProcessEnv(t, { RMD_OPENWEIGHT_API_KEY: "key", [FOUNDRY_CLAUDE_ENDPOINT_ENV]: foundry ? "https://foundry.example/anthropic" : undefined,
    [FOUNDRY_CLAUDE_API_KEY_ENV]: foundry ? "key" : undefined });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const name = url.pathname.startsWith("/anthropic") ? (JSON.parse(String(init?.body)) as { model: string }).model
      : decodeURIComponent(url.pathname.split("/")[3] ?? "");
    // A Claude deployment exists only behind the Foundry endpoint; the other route answers that it has none.
    const elsewhere = Object.hasOwn(FOUNDRY_CLAUDE_PRICES, name) && !url.pathname.startsWith("/anthropic");
    switch (elsewhere ? "absent" : answers[name.startsWith(CONTROL) ? CONTROL : name] ?? "absent") {
      case "limited": return Response.json({ error: { code: "RateLimitReached" } }, { status: 429 });
      case "limited, no JSON": return new Response("Too Many Requests", { status: 429 });
      case "offline": return Response.json({ error: { code: "ServiceUnavailable" } }, { status: 503 });
      case "absent": return Response.json({ error: { code: "DeploymentNotFound" } }, { status: 404 });
      default: return Response.json({ error: { code: "invalid_request_error", param: "messages", message: "messages must be non-empty" } }, { status: 400 });
    }
  });
  const snapshot = (): Row => readFileSync(path, "utf8").trim().split("\n").map((raw) => JSON.parse(raw) as Row)
    .filter((row) => row.step === "daemon.worker_providers").at(-1)!;
  /** One daemon start, a second after the one before it. */
  const start = async (enabled: Array<"cash" | "codex"> = ["cash"]): Promise<Row> => {
    const at = new Date(Date.now() + ++ticks * 1000).toISOString();
    const config: Config = { root, claudeBin: "/bin/true",
      workerProviders: { enabled, cashEndpoint: "https://primary.openai.azure.com", cashDeploymentEndpoints: {} } };
    await recordWorkerProvidersAtStart({
      config, policy: resolveProviderRoutingPolicy(root, config), at,
      log: (step, extra = {}) => appendLedger(path, { ts: at, run_id: `start-${ticks}`, task_id: "DAEMON", step, ...extra }),
      raise: (e) => { alerts.push(e); return "https://github.com/example/test/issues/1"; },
    });
    return snapshot();
  };
  return { alerts, answers, start };
}

test("W1-T14016 criterion 1: a deployment that answers HTTP 429 at one start raises nothing, and reads again at the next", async (t) => {
  const s = scenario(t);
  await s.start();
  s.answers[BUSY] = "limited";
  const limited = await s.start();
  assert.deepEqual(limited.cash_deployments, [OTHER]);
  assert.deepEqual(limited.cash_rate_limited_starts, { [BUSY]: 1 });
  assert.deepEqual(limited.cash_unconfirmed_deployments, []);
  assert.ok(!(limited.cash_unreadable_deployments as string[]).includes(BUSY));
  assert.match(String(limited.cash_read_error), new RegExp(`${BUSY}: rate limited \\(HTTP 429\\)`));
  assert.equal(s.alerts.length, 0);

  s.answers[BUSY] = "reads";
  const back = await s.start();
  assert.deepEqual(back.cash_deployments, [OTHER, BUSY].sort());
  assert.deepEqual(back.cash_rate_limited_starts, {});
  assert.equal(s.alerts.length, 0);
});

test("W1-T14016 criterion 1: a rate-limited Foundry Claude deployment raises nothing either", async (t) => {
  const s = scenario(t, true);
  const name = Object.keys(FOUNDRY_CLAUDE_PRICES)[0];
  // The Foundry adapter reads a 400 that names `messages` as reachable, the same reply the mock gives.
  s.answers[name] = "reads";
  assert.ok(((await s.start()).cash_deployments as string[]).includes(name));
  s.answers[name] = "limited";
  assert.deepEqual((await s.start()).cash_rate_limited_starts, { [name]: 1 });
  assert.equal(s.alerts.length, 0);
});

test("W1-T14016 criterion 1: a 429 whose body is not JSON is still a rate limit, on both kinds of deployment", async (t) => {
  const s = scenario(t, true);
  const claude = Object.keys(FOUNDRY_CLAUDE_PRICES)[0];
  s.answers[claude] = "reads";
  await s.start();
  s.answers[claude] = s.answers[BUSY] = "limited, no JSON";
  assert.deepEqual((await s.start()).cash_rate_limited_starts, { [claude]: 1, [BUSY]: 1 });
  assert.equal(s.alerts.length, 0);
});

test("W1-T14016 criterion 1: when the whole account is rate limited, its deployments are rate limited and not lost", async (t) => {
  const s = scenario(t, true);
  const claude = Object.keys(FOUNDRY_CLAUDE_PRICES)[0];
  s.answers[claude] = "reads";
  await s.start();
  for (const name of [CONTROL, claude, BUSY]) s.answers[name] = "limited";
  assert.deepEqual((await s.start()).cash_rate_limited_starts, { [claude]: 1, [BUSY]: 1, [OTHER]: 1 },
    "OTHER answers, but nothing vouches for the answer at this start");
  s.answers[claude] = "reads";
  assert.deepEqual((await s.start()).cash_rate_limited_starts, { [claude]: 2, [BUSY]: 2, [OTHER]: 2 });
  assert.equal(s.alerts.length, 0);

  // A limited control proves nothing about a deployment that answers anything else, so that one stays unreadable.
  s.answers[CONTROL] = "absent";
  s.answers[BUSY] = "reads";
  await s.start();
  s.answers[CONTROL] = "limited";
  s.answers[BUSY] = "absent";
  const row = await s.start();
  assert.ok((row.cash_unreadable_deployments as string[]).includes(BUSY));
  assert.deepEqual(s.alerts.map((e) => e.summary), [LOST]);
});

test("W1-T14016 criterion 2: a deployment confirmed absent, or rate limited at three starts in a row, still raises the escalation", async (t) => {
  const s = scenario(t);
  await s.start();
  s.answers[BUSY] = "limited";
  for (let n = 1; n < CASH_RATE_LIMITED_STARTS_BEFORE_LOST; n++) await s.start();
  assert.equal(s.alerts.length, 0);
  assert.deepEqual((await s.start()).cash_rate_limited_starts, { [BUSY]: CASH_RATE_LIMITED_STARTS_BEFORE_LOST });
  assert.equal(s.alerts.length, 1);
  assert.equal(s.alerts[0].summary, LOST);
  assert.match(s.alerts[0].detail, /Rate limited \(HTTP 429\) at 3 starts in a row: cash:muse-ember-1\.1\./);

  // A rate limit forgiven once is still a known deployment: its absence at the next start is a loss.
  s.answers[BUSY] = "reads";
  await s.start();
  s.answers[BUSY] = "limited";
  await s.start();
  s.alerts.length = 0;
  s.answers[BUSY] = "absent";
  await s.start();
  assert.equal(s.alerts.length, 1);
  assert.equal(s.alerts[0].summary, LOST);
  assert.doesNotMatch(s.alerts[0].detail, /Rate limited/);
});

test("W1-T14016 criterion 3: a provider missing from the enabled list, and a deployment that answers 503, still raise at once", async (t) => {
  const s = scenario(t);
  await s.start(["cash", "codex"]);
  await s.start(["cash"]);
  assert.deepEqual(s.alerts.map((e) => e.summary), ["Worker providers lost at startup: codex"]);
  s.answers[BUSY] = "offline";
  await s.start();
  assert.deepEqual(s.alerts.slice(1).map((e) => e.summary), [LOST]);
});
