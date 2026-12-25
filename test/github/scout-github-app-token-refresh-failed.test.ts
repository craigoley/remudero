import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  EXCHANGE_TIMEOUT_MS,
  GH_APP_ID_ENV,
  GH_APP_INSTALLATION_ID_ENV,
  GH_APP_PRIVATE_KEY_PATH_ENV,
  INSTALLATION_TOKEN_LIFETIME_MS,
  REFRESH_FAILURE_RETRY_MS,
  TOKEN_REFRESHED_STEP,
  TOKEN_REFRESH_FAILED_STEP,
  offLoopFetch,
  refreshInstallationToken,
  startInstallationTokenRefresh,
} from "#src/lib/github-app.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T12426: github_app.token_refresh_failed no longer recurs", async (t) => {
  for (const mode of ["returned", "rejected", "logger threw"] as const) {
    await t.test(mode, async (t) => {
      let now = 0;
      let expiresAtMs = INSTALLATION_TOKEN_LIFETIME_MS;
      let healthy = true;
      let attempts = 0;
      const rows: Array<{ step: string; reason: unknown }> = [];
      const timers: Array<{ fn: () => void; delay: number; dueAt: number }> = [];
      const env = {
        [GH_APP_ID_ENV]: "1",
        [GH_APP_INSTALLATION_ID_ENV]: "2",
        [GH_APP_PRIVATE_KEY_PATH_ENV]: "/unused.pem",
        GH_TOKEN: "retained-token",
      };
      const loop = startInstallationTokenRefresh({
        env,
        now: () => now,
        refresh: async () => {
          attempts++;
          if (healthy) return { ok: true, expiresAtMs };
          if (mode !== "returned") throw new Error("exchange unavailable");
          return { ok: false, reason: "exchange rejected: 503" };
        },
        log: (step, extra) => {
          if (mode === "logger threw") throw new Error("ledger unavailable");
          rows.push({ step, reason: extra?.reason });
        },
        setTimer: (fn, delay) => {
          timers.push({ fn, delay, dueAt: now + delay });
          return {};
        },
        clearTimer: () => {},
      });
      t.after(() => loop.stop?.());
      await loop.ready;
      assert.equal(loop.armed, true);
      assert.equal(timers.length, 1);
      const fire = async () => {
        const timer = timers.shift();
        assert.ok(timer, "the loop remains armed");
        now = Math.max(now, timer.dueAt);
        timer.fn();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(timers.length, 1, "each attempt schedules exactly one successor");
      };
      healthy = false;
      // Cross the safe-start boundary while the retained token is still valid.
      now = expiresAtMs - EXCHANGE_TIMEOUT_MS;
      await fire();
      assert.equal(timers[0]!.delay, 0, "preserve one immediate retry");
      assert.ok(now < expiresAtMs, "the urgent retry occurs before the token expires");
      for (let i = 0; i < 4; i++) {
        await fire();
        assert.equal(timers[0]!.delay, REFRESH_FAILURE_RETRY_MS,
          "continued failure must not spin before or after token expiry");
      }
      assert.equal(attempts, 6);
      assert.ok(now > expiresAtMs, "the bounded cadence continues after expiry");
      assert.equal(env.GH_TOKEN, "retained-token", "failures preserve the existing credential");
      if (mode === "rejected") {
        assert.equal(rows.filter((row) => row.step === TOKEN_REFRESH_FAILED_STEP).length, 5,
          "each thrown failure is still reported rather than hidden");
        assert.ok(rows.some((row) => row.reason === "refresh threw: exchange unavailable"));
      }
      healthy = true;
      expiresAtMs = now + INSTALLATION_TOKEN_LIFETIME_MS;
      await fire();
      assert.ok(timers[0]!.delay > REFRESH_FAILURE_RETRY_MS, "recovery returns to healthy scheduling");
      healthy = false;
      now = expiresAtMs;
      await fire();
      assert.equal(timers[0]!.delay, 0, "a successful mint resets the immediate retry allowance");
      await fire();
      assert.equal(timers[0]!.delay, REFRESH_FAILURE_RETRY_MS);
    });
  }

  // The 2026-11-10 outage, replayed through the production loop and the production key read. The daemon
  // (host 535a45bfa0c9, pid 155) minted at 11:59:01Z with a key read from ~/.claude/rmd-app.pem. From
  // 12:39:01Z every re-read of that file failed, so each refresh wrote "private key unreadable", although
  // the key in hand was still valid (serve, whose single-file mount kept the old file, minted at 12:57:22Z).
  // The file came back at 14:47:14Z (its mtime). Here the key file is deleted and never restored.
  await t.test("the 2026-11-10 private-key outage: a running loop keeps minting with the key it read", async (t) => {
    const minute = 60_000;
    let now = Date.parse("2026-11-10T11:59:01.583Z");
    const outageStart = Date.parse("2026-11-10T12:39:01.455Z");
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}app-key-outage-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const keyPath = join(dir, "rmd-app.pem");
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    writeFileSync(keyPath, pem, { mode: 0o600 });
    let minted = 0;
    const rows: Array<{ step: string; extra: Record<string, unknown>; at: number }> = [];
    const timers: Array<{ fn: () => void; delay: number; dueAt: number }> = [];
    const env: Record<string, string | undefined> = {
      [GH_APP_ID_ENV]: "1", [GH_APP_INSTALLATION_ID_ENV]: "2", [GH_APP_PRIVATE_KEY_PATH_ENV]: keyPath,
    };
    const fetchImpl = (async () => {
      minted++;
      return new Response(JSON.stringify({ token: `token-${minted}`, expires_at: new Date(now + INSTALLATION_TOKEN_LIFETIME_MS).toISOString() }), { status: 201 });
    }) as typeof fetch;
    const startLoop = () => startInstallationTokenRefresh({
      env,
      now: () => now,
      refresh: (o) => refreshInstallationToken({ ...o, now: () => now, fetchImpl }),
      log: (step, extra) => { rows.push({ step, extra: extra ?? {}, at: now }); },
      setTimer: (fn, delay) => {
        timers.push({ fn, delay, dueAt: now + delay });
        return {};
      },
      clearTimer: () => {},
    });
    const runUntil = async (end: number) => {
      let fires = 0;
      while (now < end && fires < 5_000) {
        const timer = timers.shift();
        assert.ok(timer, "the loop remains armed");
        now = Math.max(now, timer.dueAt);
        timer.fn();
        fires++;
        for (let i = 0; i < 50 && timers.length === 0; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.ok(fires < 5_000, "the loop never spins");
    };
    const loop = startLoop();
    t.after(() => loop.stop?.());
    await loop.ready;
    assert.equal(env.GH_TOKEN, "token-1");
    now = outageStart;
    unlinkSync(keyPath);
    const end = outageStart + 6 * 60 * minute;
    await runUntil(end);
    const failed = rows.filter((row) => row.step === TOKEN_REFRESH_FAILED_STEP);
    assert.equal(failed.length, 0, "a key file that vanishes under a running loop writes no failure rows");
    const during = rows.filter((row) => row.step === TOKEN_REFRESHED_STEP && row.at >= outageStart);
    assert.ok(during.length >= 6, `the loop keeps renewing through the outage (${during.length} mints in 6 h)`);
    assert.ok(during.every((row) => row.extra.private_key === "retained" && row.extra.key_read_error === "ENOENT"),
      "each mint in the outage says it signed with the retained key and why the re-read failed");
    assert.equal(env.GH_TOKEN, `token-${minted}`, "the newest minted token is the one in use");
    assert.ok(timers[0]!.delay > REFRESH_FAILURE_RETRY_MS, "the loop stays on its healthy schedule");
    loop.stop?.();

    // A process that starts during the outage has no key to keep. It names the file error and stays bounded.
    timers.length = 0;
    rows.length = 0;
    const late = startLoop();
    t.after(() => late.stop?.());
    await late.ready;
    await runUntil(now + 60 * minute);
    const lateFailed = rows.filter((row) => row.step === TOKEN_REFRESH_FAILED_STEP);
    assert.ok(lateFailed.length > 0 && lateFailed.length <= 31, `a cold start writes ${lateFailed.length} rows in an hour, one per retry`);
    assert.ok(lateFailed.every((row) => row.extra.reason === "private key unreadable" && row.extra.error_code === "ENOENT"),
      "each row names the filesystem error, so the next outage has a cause on record");
  });
});

async function serve(t: TestContext, handler: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, url: `http://127.0.0.1:${address.port}/token` };
}

/**
 * Runs the production refresh, with its default transport, in a process whose event loop is busy the way the
 * 2026-12-24 queue-judge pass's was: a turn only between long synchronous stretches. The peer drops a
 * connection that has not taken its whole answer within two seconds; the answer is larger than the socket
 * buffers, so only a client that keeps reading gets it. A preload, which worker threads run too, points
 * api.github.com at the local server.
 */
async function refreshOnABusyLoop(t: TestContext, status: number, answer: Record<string, unknown>) {
  const { url } = await serve(t, (req, res) => {
    const slowReader = setTimeout(() => req.socket.resetAndDestroy(), 2_000);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...answer, padding: " ".repeat(32 * 1024 * 1024) }), () => clearTimeout(slowReader));
  });
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}busy-loop-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, "preload.mjs");
  writeFileSync(preload, `const real = globalThis.fetch;
globalThis.fetch = (input, init) => real(String(input).startsWith("https://api.github.com/") ? ${JSON.stringify(url)} : input, init);
`);
  const main = join(dir, "main.mjs");
  writeFileSync(main, `import { generateKeyPairSync } from "node:crypto";
import { refreshInstallationToken } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/github-app.ts")).href)};
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const env = { GH_TOKEN: "old-token" };
const rows = [];
let result;
refreshInstallationToken({ env, appId: "1", installationId: "2", privateKeyPath: "unused", readKey: () => pem,
  log: (step, extra) => rows.push({ step, reason: extra?.reason }) }).then((r) => { result = r; });
const cell = new Int32Array(new SharedArrayBuffer(4));
const busy = () => {
  if (result) return void process.stdout.write(JSON.stringify({ result, rows, token: env.GH_TOKEN }));
  Atomics.wait(cell, 0, 0, 3000);
  setImmediate(busy);
};
busy();
`);
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--import", "tsx", "--import", pathToFileURL(preload).href, main], {
      cwd: REPO_ROOT,
      timeout: 90_000,
      env: { ...process.env, NODE_V8_COVERAGE: "" },
    });
  return JSON.parse(stdout) as { result: { ok: boolean; reason?: string }; rows: Array<{ step: string; reason?: string }>; token: string };
}

test("W1-T18307: github_app.token_refresh_failed no longer recurs", async (t) => {
  const out = await refreshOnABusyLoop(t, 201,
    { token: "new-token", expires_at: new Date(Date.now() + INSTALLATION_TOKEN_LIFETIME_MS).toISOString() });
  assert.deepEqual(out.rows.filter((row) => row.step === TOKEN_REFRESH_FAILED_STEP), [],
    "a busy caller loop no longer turns a healthy exchange into a failure");
  assert.equal(out.result.ok, true);
  assert.equal(out.token, "new-token");
});

test("W1-T18307: the symptom is still recorded when its failure occurs", async (t) => {
  const out = await refreshOnABusyLoop(t, 503, {});
  assert.deepEqual(out.rows, [{ step: TOKEN_REFRESH_FAILED_STEP, reason: "exchange rejected: 503" }]);
  assert.equal(out.token, "old-token");
});

test("the off-loop exchange keeps each failure's identity", async (t) => {
  await t.test("a refused connection names its code", async (t) => {
    const { server, url } = await serve(t, () => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await assert.rejects(offLoopFetch(url), (err: Error) => (err.cause as { code?: string }).code === "ECONNREFUSED");
  });

  await t.test("an interrupted body rejects the read, not the response", async (t) => {
    const { url } = await serve(t, (_req, res) => {
      res.writeHead(201, { "content-length": "100" });
      res.write("{", () => res.socket?.destroy());
    });
    const res = await offLoopFetch(url);
    assert.equal(res.ok, true);
    await assert.rejects(res.json(), (err: Error) => (err.cause as { code?: string }).code === "UND_ERR_SOCKET");
  });

  await t.test("an unanswered request rejects with the abort reason", async (t) => {
    const controller = new AbortController();
    const reason = new Error("deadline");
    const { url } = await serve(t, () => controller.abort(reason));
    await assert.rejects(offLoopFetch(url, { signal: controller.signal }), (err) => err === reason);
    await assert.rejects(offLoopFetch(url, { signal: controller.signal }), (err) => err === reason);
  });

  await t.test("an answer already delivered survives a late abort", async (t) => {
    const controller = new AbortController();
    const { url } = await serve(t, (_req, res) => {
      res.end("delivered", () => {
        // The worker posts its answer while this loop is held; the abort then runs before any turn.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3_000);
        controller.abort(new Error("late deadline"));
      });
    });
    const res = await offLoopFetch(url, { signal: controller.signal });
    assert.equal(await res.text(), "delivered");
  });
});
