/**
 * W1-T18734: github.delivery.read_failed recurred as `transport`: a connection to api.github.com failing for a moment
 * ended the whole delivery-log pass. The production request now retries; a failure that lasts is still ledgered.
 * Every pass here runs through {@link defaultDeliveryLogApi}, the api serve runs, with only `fetch` and the wait faked.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  APP_HOOK_ID,
  createRedeliveryMemory,
  defaultDeliveryLogApi,
  DeliveryLogReadError,
  GITHUB_DELIVERY_READ_FAILED_STEP,
  GITHUB_DELIVERY_STEP,
  runGithubDeliveryLogPass,
} from "#src/lib/github-delivery-log.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = { GH_APP_ID: "123", GH_APP_PRIVATE_KEY_PATH: "unused.pem" };
const readKey = (): string => privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** What Node's `fetch` throws when the socket or resolver fails: a TypeError naming the errno on its cause. */
const networkError = (code: string): Error => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });

/** GitHub's two reads; the first `failures` requests throw `error` before any answer. */
function github(failures: number, error: () => Error) {
  const methods: string[] = [];
  const waits: number[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    if (methods.length <= failures) throw error();
    if (String(url).endsWith("app/hook/config")) return new Response(JSON.stringify({ url: "https://x.test/v1/hooks/github" }));
    return new Response(JSON.stringify([{ id: 7, guid: "g", status_code: 202, duration: 0.2 }]));
  }) as typeof fetch;
  const api = defaultDeliveryLogApi({ env, readKey, fetchImpl, sleep: async (ms) => { waits.push(ms); } });
  return { api, methods, waits };
}

async function pass(t: TestContext, api: ReturnType<typeof defaultDeliveryLogApi>) {
  const stateDir = fs.mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}delivery-read-failed-`));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const rows: Array<Record<string, unknown>> = [];
  const result = await runGithubDeliveryLogPass({
    stateDir, api, redelivery: createRedeliveryMemory(), log: (step, fields) => rows.push({ step, ...fields }),
  });
  return { result, rows };
}

test("W1-T18734: github.delivery.read_failed no longer recurs when a connection fails for a moment", async (t) => {
  for (const code of ["ENOTFOUND", "ECONNRESET"]) {
    const up = github(2, () => networkError(code));
    const { result, rows } = await pass(t, up.api);
    assert.deepEqual(result, { ledgered: 1, failed: false }, code);
    assert.deepEqual(rows.map((row) => row.step), [GITHUB_DELIVERY_STEP], code);
    assert.deepEqual(up.waits, [1_000, 4_000], "it waits longer before the second retry");
  }
});

test("W1-T18734: the symptom is still recorded when its failure occurs, naming the network error", async (t) => {
  const down = github(Infinity, () => networkError("ENOTFOUND"));
  const { result, rows } = await pass(t, down.api);
  assert.deepEqual(result, { ledgered: 0, failed: true });
  assert.deepEqual(rows, [{ step: GITHUB_DELIVERY_READ_FAILED_STEP, hook_id: APP_HOOK_ID, status_class: "transport", code: "ENOTFOUND" }]);
  assert.equal(down.methods.length, 3, "the retries are bounded");

  const timedOut = github(Infinity, () => new DOMException("aborted", "TimeoutError"));
  assert.equal((await pass(t, timedOut.api)).rows[0]!.code, "TimeoutError");
});

test("a redelivery POST is resent only when GitHub never received it", async () => {
  const post = "app/hook/deliveries/7/attempts";
  const unsent = github(1, () => networkError("UND_ERR_CONNECT_TIMEOUT"));
  await unsent.api(post, "POST");
  assert.deepEqual(unsent.methods, ["POST", "POST"]);

  const maybeSent = github(1, () => networkError("ECONNRESET"));
  await assert.rejects(maybeSent.api(post, "POST"), (error) => (error as DeliveryLogReadError).code === "ECONNRESET");
  assert.deepEqual(maybeSent.methods, ["POST"]);
});

test("an answer from GitHub is never retried, and the default wait is a real one", async () => {
  let calls = 0;
  const refused = defaultDeliveryLogApi({ env, readKey, fetchImpl: (async () => { calls++; return new Response("", { status: 502 }); }) as typeof fetch });
  await assert.rejects(refused("app/hook/config"), (error) => (error as DeliveryLogReadError).statusClass === "5xx");
  assert.equal(calls, 1);

  const flaky = defaultDeliveryLogApi({
    env, readKey,
    fetchImpl: (async () => { if (calls++ === 1) throw networkError("EAI_AGAIN"); return new Response("{}"); }) as typeof fetch,
  });
  const started = Date.now();
  assert.deepEqual((await flaky("app/hook/config")).body, {});
  assert.ok(Date.now() - started >= 900, "about a second passed before the retry");
});
