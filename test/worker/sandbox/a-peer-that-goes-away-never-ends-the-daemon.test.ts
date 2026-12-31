/**
 * A PEER THAT GOES AWAY NEVER ENDS THE PROCESS THAT SERVED IT.
 *
 * On 2026-12-31 at 03:48Z core's daemon died on `read ECONNRESET`, "Unhandled 'error' event" on a Socket. Node takes its
 * own error listener off a client before the "connect" and "upgrade" events, so a client that the worker egress proxy
 * refused, and that then dropped its connection, had none. The other two cases are the same gap in the git credential
 * socket and in the Codex app-server probe. An unheard 'error' event is an uncaught exception, which ends a daemon; each test counts them.
 */
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { startCredentialHelperSocket } from "#src/lib/secret-boundary.js";
import { startWorkerEgressProxy } from "#src/lib/worker.js";
import { readCodexRuntime } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const REFUSED = "refused.test:443";

/** The errors nothing listened for while the test ran: in a daemon the first of them is the end of the process. */
function unheardErrors(t: TestContext): string[] {
  const unheard: string[] = [];
  const note = (error: Error): void => { unheard.push(error.message); };
  process.on("uncaughtExceptionMonitor", note);
  t.after(() => { process.off("uncaughtExceptionMonitor", note); });
  return unheard;
}

/** Sends `request`, waits for `reply` bytes, and hands back the open client. */
async function openClient(port: number, request: string | Buffer, reply: boolean): Promise<Socket> {
  const client = connect(port, "127.0.0.1");
  client.on("error", () => client.destroy());
  await new Promise<void>((done) => client.once("connect", () => done()));
  const answered = reply ? new Promise<void>((done) => client.once("data", () => done())) : undefined;
  client.write(request);
  await answered;
  return client;
}

/** A later request on the same loop is answered after the lost connection was noticed. */
async function proxyStillAnswers(port: number): Promise<void> {
  const next = connect(port, "127.0.0.1", () => next.write(`CONNECT ${REFUSED} HTTP/1.1\r\n\r\n`));
  const text = await new Promise<string>((done, fail) => {
    let got = "";
    next.on("error", fail);
    next.on("data", (chunk) => { got += String(chunk); });
    next.on("end", () => done(got));
  });
  assert.match(text, /^HTTP\/1\.1 403 /);
}

test("W1-T20357 criterion 1: a refused proxy client that resets its connection leaves the proxy serving", async (t: TestContext) => {
  const unheard = unheardErrors(t);
  const accepted: Socket[] = [];
  const upstream = createServer((socket) => { accepted.push(socket); socket.on("error", () => socket.destroy()); socket.resume(); });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const proxy = await startWorkerEgressProxy({ sandbox: { network: { allowedDomains: ["up.test"] } } }, () => connect(upstreamPort, "127.0.0.1"));
  t.after(async () => { await proxy.close(); upstream.close(); });
  const socks = Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, 7]), Buffer.from("up.test"), Buffer.from([0, 80])]);
  const clients: Array<[string, number, string | Buffer]> = [
    ["refused CONNECT", proxy.httpProxyPort, `CONNECT ${REFUSED} HTTP/1.1\r\n\r\n`],
    ["upgrade", proxy.httpProxyPort, "GET http://up.test/ HTTP/1.1\r\nHost: up.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"],
    ["allowed CONNECT", proxy.httpProxyPort, "CONNECT up.test:443 HTTP/1.1\r\n\r\n"],
    ["SOCKS", proxy.socksProxyPort, socks],
  ];
  for (const [name, port, request] of clients) {
    const client = await openClient(port, request, true);
    client.resetAndDestroy();
    await proxyStillAnswers(proxy.httpProxyPort);
    assert.deepEqual(unheard, [], name);
  }
  const tunnel = await openClient(proxy.httpProxyPort, "CONNECT up.test:443 HTTP/1.1\r\n\r\n", true);
  const closed = new Promise<void>((done) => tunnel.once("close", () => done()));
  accepted.at(-1)!.resetAndDestroy();
  await closed;
  await proxyStillAnswers(proxy.httpProxyPort);
  assert.deepEqual(unheard, [], "upstream reset");
});

test("W1-T20357 criterion 2: a git that ends before its token is minted leaves the credential socket serving", async (t: TestContext) => {
  const unheard = unheardErrors(t);
  const socketPath = join(ownedFixtureDir(t, "gone-git").dir, "git.sock");
  let release!: () => void;
  const minting = new Promise<void>((done) => { release = done; });
  let asked!: () => void;
  const mintAsked = new Promise<void>((done) => { asked = done; });
  let mints = 0;
  const helper = await startCredentialHelperSocket({ socketPath, mint: async () => {
    if (++mints === 1) { asked(); await minting; }
    return { ok: true, token: `token-${mints}` };
  } });
  t.after(() => helper.close());
  const ask = "protocol=https\nhost=github.com\npath=owner/repo\n\n";
  const gone = connect(socketPath, () => gone.end(ask));
  gone.on("error", () => gone.destroy());
  await mintAsked;
  gone.destroy();
  await new Promise<void>((done) => gone.once("close", () => done()));
  release();
  const reply = await new Promise<string>((done, fail) => {
    let got = "";
    const next = connect(socketPath, () => next.end(ask));
    next.on("error", fail);
    next.on("data", (chunk) => { got += String(chunk); });
    next.on("end", () => done(got));
  });
  assert.match(reply, /^username=x-access-token\npassword=token-2\n/);
  assert.deepEqual(unheard, []);
});

test("W1-T20357 criterion 3: a Codex app-server that ends without reading is reported by its exit", async (t: TestContext) => {
  const unheard = unheardErrors(t);
  const dir = ownedFixtureDir(t, "unread-codex").dir;
  const bin = join(dir, "codex");
  // It closes its input at once and answers `initialize`, so the probe's next writes meet a closed pipe.
  writeFileSync(bin, "#!/bin/sh\nexec 0<&-\nprintf '{\"id\":1,\"result\":{}}\\n'\nsleep 1\nexit 3\n");
  chmodSync(bin, 0o755);
  const result = await readCodexRuntime({ root: dir } as Config, bin, { timeoutMs: 20_000 });
  assert.match(JSON.stringify(result), /app-server exited 3/);
  assert.deepEqual(unheard, []);
});
