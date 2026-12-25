import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import "#src/lib/live-analytics-snapshot-cache.js";
import { cashProbeReplyReadsReachable, recordWorkerProvidersAtStart } from "#src/cli/commands/daemon.js";
import { resolveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import type { Config } from "#src/lib/config.js";
import { FOUNDRY_CLAUDE_API_KEY_ENV, FOUNDRY_CLAUDE_ENDPOINT_ENV } from "#src/lib/worker-provider.js";
import { appendLedger } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { setProcessEnv } from "#test/helpers/process-env.js";

const ENDPOINT = "https://arms.openai.azure.com";

/** The statuses and codes the host's boot rows record for each arm (a 400 with no code; a 404 `api_not_supported`);
 *  the bodies are the validation shapes those serving layers return for `{"messages":[]}`, ids redacted. */
const OBSERVED: Record<string, { status: number; body: unknown }> = {
  "Kimi-K2.6": { status: 400, body: { error: { message: "Invalid request: messages must contain at least one item", type: "BadRequestError" } } },
  "DeepSeek-V4-Flash": { status: 400, body: { object: "error", message: "[{'type': 'too_short', 'loc': ('body', 'messages')}]", type: "BadRequestError", code: 400 } },
  "gpt-oss-120b": { status: 400, body: { error: "Input messages must not be empty" } },
  "claude-haiku-5-5": { status: 404, body: { error: { code: "api_not_supported", message: "The chat completions API is not supported for this model" } } },
};

function scenario(t: TestContext, replies: Record<string, { status: number; body: unknown }>) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}cash-arms-`));
  mkdirSync(join(root, "state"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "state", "ledger.ndjson");
  setProcessEnv(t, { RMD_ARMS_KEY: "arms-key", [FOUNDRY_CLAUDE_ENDPOINT_ENV]: undefined, [FOUNDRY_CLAUDE_API_KEY_ENV]: undefined });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const name = decodeURIComponent(new URL(String(input)).pathname.split("/")[3] ?? "");
    const hit = replies[name];
    return hit ? Response.json(hit.body, { status: hit.status })
      : Response.json({ error: { code: "DeploymentNotFound", message: "The API deployment does not exist" } }, { status: 404 });
  });
  const cfg: Config = { root, claudeBin: "/bin/true", workerProviders: { enabled: ["cash"],
    cashDeploymentEndpoints: Object.fromEntries(Object.keys(replies).map((n) => [n, { endpoint: ENDPOINT, keyEnv: "RMD_ARMS_KEY" }])) } };
  return {
    async row(): Promise<Record<string, unknown>> {
      const at = new Date().toISOString();
      await recordWorkerProvidersAtStart({ config: cfg, policy: resolveProviderRoutingPolicy(root, cfg), at,
        log: (step, extra = {}) => appendLedger(path, { ts: at, run_id: "start", task_id: "DAEMON", step, ...extra }),
        raise: () => "https://github.com/example/test/issues/1" });
      const rows = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      return rows.filter((r) => r.step === "daemon.worker_providers").at(-1)!;
    },
  };
}

test("W1-T15769 criterion 1: the cash readiness probe reads each observed open-weight validation reply as reachable", async (t) => {
  const row = await scenario(t, OBSERVED).row();
  assert.deepEqual(row.cash_deployments, Object.keys(OBSERVED).sort());
  assert.deepEqual(row.cash_unreadable_deployments, []);
  assert.equal(row.cash_read, "readable");
});

test("W1-T15769 criterion 2: the cash readiness probe keeps an unrecognised 400 unreadable", async (t) => {
  const row = await scenario(t, {
    ...OBSERVED,
    "Kimi-K3.1-Pro": { status: 400, body: { error: { code: "BadRequest", message: "quota exceeded for this subscription" } } },
    "gpt-6.1-sol": { status: 400, body: {} },
  }).row();
  assert.deepEqual(row.cash_unreadable_deployments, ["Kimi-K3.1-Pro", "gpt-6.1-sol"]);
  assert.deepEqual(row.cash_deployments, Object.keys(OBSERVED).sort());
  assert.deepEqual(row.cash_confirmed_absent_deployments, []);
  assert.equal(row.cash_read, "unreadable");
});

test("W1-T15769 criterion 2: DeploymentNotFound stays absent and other statuses stay unread", () => {
  assert.equal(cashProbeReplyReadsReachable({ status: 404, error: { code: "DeploymentNotFound" } }), false);
  assert.equal(cashProbeReplyReadsReachable({ status: 404, error: { code: "api_not_supported" } }), true);
  assert.equal(cashProbeReplyReadsReachable({ status: 404 }), false);
  assert.equal(cashProbeReplyReadsReachable({ status: 500, error: { message: "messages" } }), false);
  assert.equal(cashProbeReplyReadsReachable({ status: 400, error: { message: "the input is empty" } }), true);
  assert.equal(cashProbeReplyReadsReachable({ status: 400 }), false);
});
