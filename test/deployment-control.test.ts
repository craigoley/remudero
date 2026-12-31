import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  DEPLOYMENT_KEY_FILE_ENV,
  DEPLOYMENT_SUPERVISOR_STALE_MS,
  deploymentCard,
  deploymentPaths,
  readDeploymentReadiness,
  writeDeploymentRequest,
  type DeploymentCard,
} from "#src/lib/deployment-control.js";
import { fleetRuntimeHealthPath, readFleetRuntimeHealth } from "#src/lib/fleet-runtime-health.js";
import { buildServeServer } from "#src/lib/serve.js";
import { OPERATOR_SESSION_HEADER } from "#src/lib/service.js";
import { fakeGitHub, fakeTraceGitHub } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-deployment-control-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = deploymentPaths(root);
  mkdirSync(paths.dir, { recursive: true });
  const key = "deployment-control-fixture-key".repeat(2);
  const keyFile = join(root, "capability.key");
  writeFileSync(keyFile, key);
  const env = { [DEPLOYMENT_KEY_FILE_ENV]: keyFile };
  const at = Date.now();
  const target = { sha: "a".repeat(40), digest: `sha256:${"b".repeat(64)}` };
  const ready = { version: 1, state: "ready", actionable: true, ...target };
  const read = () => readDeploymentReadiness(root, at);
  const card = (keyEnv = env) => deploymentCard(root, read(), readFleetRuntimeHealth(root, at), keyEnv);
  const snapshot = (value: unknown) => writeFileSync(paths.readiness, JSON.stringify(value));
  return { root, paths, at, key, keyFile, ready, target, read, card, snapshot };
}

test("test/deployment-control.test.ts projects only bounded shared readiness, receipt and runtime drift", t => {
  const h = fixture(t);
  h.snapshot({ ...h.ready, extra: "/some/private/path" });
  writeFileSync(h.paths.beat, "");
  writeFileSync(h.paths.receipt, JSON.stringify({
    version: 1, outcome: "failed", finished_at: new Date(h.at).toISOString(),
    sha: h.target.sha, reason: "runtime-contract-drift", detail: "/some/private/path",
  }));
  writeFileSync(fleetRuntimeHealthPath(h.root), JSON.stringify({
    version: 1, status: "drift", observed_at: new Date(h.at).toISOString(), container: "remudero-daemon",
    checked: 4, drift: [{ destination: "/home/node/.codex", reason: "missing", source: "/some/private/path" }],
  }));
  const card = h.card();
  assert.equal(card.state, "ready");
  assert.deepEqual(card.action, {
    enabled: true, method: "POST", path: "/v1/deployment/request",
    payload: JSON.stringify(h.target), confirm: `Recycle the daemon onto commit ${h.target.sha}, image ${h.target.digest}.`,
  });
  assert.equal(card.runtimeAlert?.severity, "critical");
  assert.match(card.runtimeAlert?.detail ?? "", /\.codex.*missing/);
  assert.equal(card.lastReceipt?.reason, "runtime-contract-drift");
  assert.doesNotMatch(JSON.stringify(card), /some\/private|deployment-control-fixture-key/);
});

test("test/deployment-control.test.ts disables a missing, stale, malformed, or uncommissioned action", t => {
  const h = fixture(t);
  assert.equal(h.read().reason, "no-snapshot");
  h.snapshot(h.ready);
  assert.equal(h.read().reason, "supervisor-never-ran");
  writeFileSync(h.paths.beat, "");

  const stale = new Date(h.at - DEPLOYMENT_SUPERVISOR_STALE_MS - 1000);
  utimesSync(h.paths.beat, stale, stale);
  assert.equal(h.card().state, "unknown");
  assert.equal(h.card().action.enabled, false);
  assert.match(h.card().action.disabledReason ?? "", /supervisor-stale/);

  const current = new Date(h.at);
  utimesSync(h.paths.beat, current, current);
  h.snapshot({ ...h.ready, state: "deploying" });
  assert.equal(h.read().reason, "malformed");
  h.snapshot(h.ready);
  const uncommissioned = h.card({ [DEPLOYMENT_KEY_FILE_ENV]: join(h.root, "absent") });
  assert.equal(uncommissioned.action.enabled, false);
  assert.match(uncommissioned.action.disabledReason ?? "", /capability-key-not-mounted/);
  assert.equal(uncommissioned.action.payload, undefined);
});

test("test/deployment-control.test.ts leaves one pending request for the host and supports a new nonce after claim", t => {
  const h = fixture(t);
  h.snapshot(h.ready);
  writeFileSync(h.paths.beat, "");
  assert.equal(writeDeploymentRequest(h.root, h.target, h.key, h.at).ok, true);
  assert.equal(h.card().action.enabled, false);
  const previous = readFileSync(h.paths.request, "utf8");
  assert.deepEqual(writeDeploymentRequest(h.root, h.target, h.key, h.at + 700_000), { ok: false, reason: "request-pending" });
  assert.equal(readFileSync(h.paths.request, "utf8"), previous);
  rmSync(h.paths.request);
  assert.equal(writeDeploymentRequest(h.root, h.target, h.key, h.at).ok, true);
  assert.notEqual(JSON.parse(readFileSync(h.paths.request, "utf8")).nonce, JSON.parse(previous).nonce);
});

test("test/deployment-control.test.ts projects the fleet card and signs only its exact high-tier confirmation", async t => {
  const h = fixture(t);
  const { paths, key, keyFile, target } = h;
  const questionsRoot = join(h.root, "checkout");
  const ledger = writeLedger([], { dir: join(h.root, "ledger") });
  const readToken = "deployment-read-token";
  const writeToken = "deployment-write-token";
  const previousKey = process.env[DEPLOYMENT_KEY_FILE_ENV];
  t.after(() => {
    if (previousKey === undefined) delete process.env[DEPLOYMENT_KEY_FILE_ENV];
    else process.env[DEPLOYMENT_KEY_FILE_ENV] = previousKey;
  });
  process.env[DEPLOYMENT_KEY_FILE_ENV] = keyFile;
  h.snapshot(h.ready);
  writeFileSync(paths.beat, "");

  const issuer = "https://deployment-test.example";
  const origin = "https://console.deployment-test.example";
  const operator = "deployment-operator";
  const signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...signer.publicKey.export({ format: "jwk" }), kid: "deployment-test", alg: "RS256", use: "sig" };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const nowSeconds = Math.floor(h.at / 1000);
  const jwt = [
    encode({ alg: "RS256", typ: "JWT", kid: jwk.kid }),
    encode({ iss: issuer, sub: operator, azp: origin, iat: nowSeconds, nbf: nowSeconds, exp: nowSeconds + 300, fva: [0, -1] }),
  ].join(".");
  const operatorSession = jwt + "." + sign("RSA-SHA256", Buffer.from(jwt), signer.privateKey).toString("base64url");

  const github = fakeGitHub();
  const server = buildServeServer({
    board: { plan: { tasks: [], byId: new Map() }, github, ledgerPath: ledger.path },
    panelGraph: {
      root: questionsRoot, planPath: join(questionsRoot, "plan/tasks.yaml"), ledgerPath: ledger.path,
      github: fakeTraceGitHub(), statusGithub: github,
    },
    ledgerPath: ledger.path,
    fleetControlRoot: h.root,
    questionsRoot,
    issues: { close: () => assert.fail("deployment must not close issues") },
    tokens: { read: readToken, write: writeToken },
    operatorIdentity: { issuer, allowedOrigins: [origin], operatorUserIds: [operator] },
    operatorIdentityIo: { fetchImpl: async () => new Response(JSON.stringify({ keys: [jwk] })) },
    log: () => {},
  });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const send = (method: string, path: string, headers: Record<string, string>, payload?: string) => {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = path;
    req.headers = { "content-type": "application/json", ...headers };
    if (payload !== undefined) req.push(Buffer.from(payload));
    req.push(null);
    const res = new ServerResponse(req);
    return new Promise<Response>(resolve => {
      res.end = (chunk?: unknown) => {
        res.emit("finish");
        resolve(new Response(String(chunk ?? ""), { status: res.statusCode }));
        return res;
      };
      server.emit("request", req, res);
    });
  };
  const status = await send("GET", "/v1/status", { authorization: `Bearer ${readToken}` });
  assert.equal(status.status, 200);
  const { deployment } = await status.json() as { deployment: DeploymentCard };
  assert.equal(deployment.state, "ready");
  assert.equal(deployment.action.enabled, true);
  assert.equal(deployment.action.payload, JSON.stringify(target));
  assert.ok(deployment.action.confirm?.includes(target.sha));
  assert.ok(deployment.action.confirm?.includes(target.digest));
  const stale = new Date(Date.now() - 20 * 60_000);
  utimesSync(paths.beat, stale, stale);
  const staleStatus = await send("GET", "/v1/status", { authorization: `Bearer ${readToken}` });
  const staleDeployment = (await staleStatus.json() as { deployment: DeploymentCard }).deployment;
  assert.equal(staleDeployment.reason, "supervisor-stale");
  assert.equal(staleDeployment.action.enabled, false);

  const body = deployment.action.payload!;
  const path = deployment.action.path;
  const request = (headers: Record<string, string>, payload = body) => send("POST", path, headers, payload);
  const auth = { [OPERATOR_SESSION_HEADER]: operatorSession };
  assert.equal((await request({})).status, 401);
  assert.equal((await request({ authorization: `Bearer ${writeToken}` })).status, 403);
  assert.equal((await request(auth)).status, 403);
  const confirm = async (payload = body) => {
    const confirmed = await send("POST", "/v1/confirm", auth, JSON.stringify({ method: "POST", path, payload }));
    assert.equal(confirmed.status, 200);
    const { nonce } = await confirmed.json() as { nonce: string };
    return { ...auth, "x-confirm-nonce": nonce };
  };
  const staleRequest = await request(await confirm());
  assert.equal(staleRequest.status, 409);
  assert.deepEqual(await staleRequest.json(), { error: "deployment_not_ready", state: "unknown", reason: "supervisor-stale" });
  assert.equal(existsSync(paths.request), false);
  const now = new Date();
  utimesSync(paths.beat, now, now);
  const differentTarget = JSON.stringify({ ...target, digest: `sha256:${"0".repeat(64)}` });
  const mismatched = await request(await confirm(differentTarget), differentTarget);
  assert.equal(mismatched.status, 409);
  assert.deepEqual(await mismatched.json(), { error: "deployment_not_ready", state: "ready", reason: null });
  assert.equal((await request(await confirm(), body + " ")).status, 403);
  const oversized = await request(await confirm(), body + " ".repeat(512));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "request_body_too_large", max_bytes: 512 });
  assert.equal(existsSync(paths.request), false);

  const headers = await confirm();
  const accepted = await request(headers);
  assert.equal(accepted.status, 202);
  const signed = JSON.parse(readFileSync(paths.request, "utf8"));
  assert.equal(signed.sha, target.sha);
  assert.equal(signed.digest, target.digest);
  assert.match(signed.nonce, /^[0-9a-f]{32}$/);
  assert.equal(signed.expires_at_ms - signed.issued_at_ms, 600_000);
  const message = ["rmd-deploy-request-v1", target.sha, target.digest, signed.nonce, signed.issued_at_ms, signed.expires_at_ms].join("\n");
  assert.equal(signed.signature, createHmac("sha256", key).update(message).digest("hex"));
  assert.equal((await request(headers)).status, 403);
  const pending = await request(await confirm());
  assert.equal(pending.status, 409);
  assert.deepEqual(await pending.json(), { error: "deployment_request_pending" });
  assert.deepEqual(readdirSync(paths.dir).sort(), ["readiness.json", "request.json", "supervisor.beat"]);
  assert.equal(existsSync(deploymentPaths(questionsRoot).request), false);
  assert.deepEqual(readdirSync(join(h.root, "state")), ["deployment"]);
  assert.equal(readFileSync(ledger.path, "utf8"), "");
  assert.ok(github.calls.every(({ method }) => method === "readFailed"), "status only reads the gateway's failure flag");
});
