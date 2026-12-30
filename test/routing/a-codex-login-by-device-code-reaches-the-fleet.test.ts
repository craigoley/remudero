// W1-T19904: A CODEX LOGIN FROM THE CONSOLE USES A DEVICE CODE AND REACHES THE FLEET. The browser login ended at a
// localhost page on the daemon's host, so it worked from no other computer, and serve cannot reach the fleet's CODEX_HOME.
//
// THE FAKE CODEX IS A REAL PROCESS, started through the shipped spawn, arguments and environment. Its messages are the
// ones that codex-cli 0.179.0 gave against a local login server (CODEX_APP_SERVER_LOGIN_ISSUER) on 2026-12-30:
//   - usercode answers 404: error -32600 "device code login is not enabled for this Codex server. Use the browser login
//     or verify the server URL."; 403: "failed to request device code: device code request failed with status 403 Forbidden"
//   - a refused login ends with `success: false`, and may have written auth.json first ("workspace routing discovery failed")
//   - `account/read` names no account when the provider refuses the sign-in
//   - a renewal replaces every token and keeps `login_owner_id`
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  CODEX_INSTALL_GRACE_MS, createCodexLoginDir, installCodexLogins, readCodexAccount, requestCodexInstall, startCodexLoginInstaller, sweepCodexLogins,
  type CodexInstallPorts, type CodexLoginSpawn,
} from "#src/lib/codex-fleet-login.js";
import { runDaemon } from "#src/lib/daemon.js";
import { ProviderAuthSessionStore, type ProviderAuthProjection } from "#src/lib/provider-auth-sessions.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const USER_CODE = "WXYZ-98765";
const PAGE = "https://auth.openai.com/codex/device";
const NEW_REFRESH = "rt_new_" + "refresh_value";
const OLD_REFRESH = "rt_old_" + "refresh_value";
const NEW_EMAIL = "new.person@example.test";
const OLD_EMAIL = "old.person@example.test";
const NOT_ENABLED = "device code login is not enabled for this Codex server. Use the browser login or verify the server URL.";

const signIn = (refresh: string, email: string, owner = `owner-of-${email}`): string => JSON.stringify({
  auth_mode: "chatgpt", OPENAI_API_KEY: null,
  tokens: { id_token: `id-${email}`, access_token: `at-${refresh}`, refresh_token: refresh, login_owner_id: owner, account_id: "acct" },
  last_refresh: "2026-12-30T00:00:00Z",
});

type Mode = "ok" | "waits" | "refused-after-write" | "no-success-field" | "not-enabled" | "forbidden" | "bad-code" | "bad-page" | "unread" | "path-in-error";
interface Fixture {
  root: string; home: string; staging: string; fleetHome: string; fleetFile: string; before: Buffer; starts: string; bin: (mode: Mode) => string;
}

function fixture(t: TestContext): Fixture {
  const root = ownedFixtureDir(t, "w1-t19904").dir;
  const home = join(root, "home");
  const staging = join(home, ".claude", "fleet-auth");
  const fleetHome = join(home, ".codex");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  mkdirSync(fleetHome, { mode: 0o700 });
  const fleetFile = join(fleetHome, "auth.json");
  writeFileSync(fleetFile, signIn(OLD_REFRESH, OLD_EMAIL), { mode: 0o600 });
  const starts = join(root, "starts.ndjson");
  const script = join(root, "fake-codex.mjs");
  writeFileSync(script, `
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [mode, ...args] = process.argv.slice(2);
const home = process.env.CODEX_HOME, file = join(home, "auth.json");
const say = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const save = () => writeFileSync(file, ${JSON.stringify(signIn(NEW_REFRESH, NEW_EMAIL))}, { mode: 0o600 });
let input = "";
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (let end = input.indexOf("\\n"); end >= 0; end = input.indexOf("\\n")) {
    const message = JSON.parse(input.slice(0, end));
    input = input.slice(end + 1);
    if (message.id !== undefined) appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ method: message.method, params: message.params, args, home, userHome: process.env.HOME, mode: (statSync(home).mode & 0o777).toString(8) }) + "\\n");
    if (message.method === "initialize") say({ id: message.id, result: { codexHome: home } });
    if (message.method === "account/read") {
      const signedIn = existsSync(file) && mode !== "unread" ? JSON.parse(readFileSync(file, "utf8")).tokens.id_token.slice(3) : undefined;
      say({ id: message.id, result: signedIn ? { account: { type: "chatgpt", email: signedIn, planType: "pro", workspaceName: "W" }, userId: "user-" + signedIn, requiresOpenaiAuth: true }
        : { account: null, userId: null, requiresOpenaiAuth: true } });
    }
    if (message.method !== "account/login/start") continue;
    process.stderr.write("codex log line\\n");
    if (mode === "not-enabled") { say({ id: message.id, error: { code: -32600, message: ${JSON.stringify(NOT_ENABLED)} } }); continue; }
    if (mode === "forbidden") { say({ id: message.id, error: { code: -32603, message: "failed to request device code: device code request failed with status 403 Forbidden" } }); continue; }
    if (mode === "path-in-error") { say({ id: message.id, error: { code: -32603, message: "cannot write " + file + " for ${USER_CODE}" } }); continue; }
    say({ id: message.id, result: { type: "chatgptDeviceCode", loginId: "login-1", verificationUrl: mode === "bad-page" ? "https://evil.example/codex/device" : ${JSON.stringify(PAGE)},
      userCode: mode === "bad-code" ? "see <b>page</b>" : ${JSON.stringify(USER_CODE)} } });
    if (mode === "waits") continue;
    setTimeout(() => {
      save();
      const params = { loginId: "login-1", success: true, error: null, onboardingEntrypoint: null };
      if (mode === "refused-after-write") Object.assign(params, { success: false, error: "workspace routing discovery failed" });
      if (mode === "no-success-field") delete params.success;
      say({ method: "account/login/completed", params });
    }, 150);
  }
});
`);
  const bin = (mode: Mode): string => {
    const wrapper = join(root, `codex-${mode}`);
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${mode} "$@"\n`);
    chmodSync(wrapper, 0o755);
    return wrapper;
  };
  t.after(() => { for (const end of running.splice(0)) end(); });
  return { root, home, staging, fleetHome, fleetFile, before: readFileSync(fleetFile), starts, bin };
}

function storeFor(f: Fixture, mode: Mode, extra: Partial<ConstructorParameters<typeof ProviderAuthSessionStore>[0]> = {}): ProviderAuthSessionStore {
  return new ProviderAuthSessionStore({
    profiles: [{ id: "codex-fleet", provider: "codex", label: "Fleet Codex", credentialHome: f.fleetHome, codexBin: f.bin(mode) }],
    claudeRealHome: f.home, receiptPollMs: 20, ...extra,
  });
}
/** Ends what a failed assertion left running: a login's process would keep this file alive. */
const running: Array<() => void> = [];
async function begin(store: ProviderAuthSessionStore): Promise<ProviderAuthProjection> {
  const started = await store.start({ provider: "codex", profileId: "codex-fleet" });
  running.push(() => store.cancel(started.sessionId));
  return started;
}

async function until<T>(what: string, read: () => T | null | undefined | false): Promise<T> {
  for (let i = 0; i < 600; i++) {
    const value = read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`never happened: ${what}`);
}
const untilCode = (store: ProviderAuthSessionStore, id: string) => until("the one-time code", () => store.read(id)?.userCode !== undefined && store.read(id));
const untilEnd = (store: ProviderAuthSessionStore, id: string) => until("the end of the session", () => store.read(id)?.state !== "awaiting_browser" && store.read(id));
const requests = (f: Fixture): string[] => readdirSync(f.staging).filter((name) => name.endsWith(".request"));
const untilRequest = (f: Fixture) => until("the install request", () => requests(f)[0]);
const untilClean = (f: Fixture) => until("an empty staging folder", () => readdirSync(f.staging).length === 0);
const daemonPorts = (f: Fixture, extra: Partial<CodexInstallPorts> = {}): CodexInstallPorts =>
  ({ realHome: f.home, codexHome: f.fleetHome, codexBin: f.bin("ok"), report: () => undefined, ...extra });
const assertUnchanged = (f: Fixture): void => {
  assert.deepEqual(readFileSync(f.fleetFile), f.before, "the fleet's sign-in is byte for byte as it was");
  assert.deepEqual(readdirSync(f.fleetHome), ["auth.json"]);
};

test("W1-T19904: a Codex start answers with the provider's page and a one-time code", async (t) => {
  const f = fixture(t);
  const store = storeFor(f, "waits");
  const started = await begin(store);
  assert.equal(started.state, "awaiting_browser");
  const waiting = await untilCode(store, started.sessionId);
  assert.equal(waiting.authUrl, PAGE);
  assert.equal(waiting.userCode, USER_CODE);
  const login = readFileSync(f.starts, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((call) => call.method === "account/login/start");
  assert.deepEqual(login.params, { type: "chatgptDeviceCode" });
  assert.notEqual(login.home, f.fleetHome);
  assert.ok(login.home.startsWith(join(f.staging, ".codex-login-")), "the login has a folder of its own");
  assert.equal(login.userHome, login.home);
  assert.equal(login.mode, "700");
  assert.deepEqual(login.args.slice(0, 2), ["-c", 'cli_auth_credentials_store="file"']);

  const second = await begin(storeFor(f, "waits"));
  assert.equal(second.state, "unavailable", "only one Codex login runs at a time, in any serve");
  assert.match(second.reason ?? "", /Another Codex login is running/);

  const cancelled = store.cancel(started.sessionId)!;
  assert.equal(cancelled.state, "cancelled");
  assert.equal("userCode" in cancelled, false, "the code leaves with the session");
  await untilClean(f);
  for (const mode of ["bad-code", "bad-page"] as const) {
    const refused = storeFor(f, mode);
    const end = await untilEnd(refused, (await begin(refused)).sessionId);
    assert.equal(end.state, "failed");
    assert.equal(end.userCode, undefined);
    assert.equal(end.authUrl, null);
    await untilClean(f);
  }
});

test("W1-T19904: the fleet's Codex sign-in is replaced only after the staged one worked", async (t) => {
  const f = fixture(t);
  const store = storeFor(f, "ok");
  const { sessionId } = await begin(store);
  const request = await untilRequest(f);
  assertUnchanged(f);
  const waiting = store.read(sessionId)!;
  assert.equal(waiting.state, "awaiting_browser", "a login that no daemon has installed is not complete");
  assert.equal(waiting.userCode, undefined);
  assert.equal(waiting.accountLabel, undefined);
  assert.equal(readFileSync(f.starts, "utf8").includes('"method":"account/read"'), true, "the staged sign-in answered an account read first");
  const asked = readFileSync(join(f.staging, request), "utf8");
  for (const secret of [NEW_REFRESH, USER_CODE, NEW_EMAIL, f.root]) assert.ok(!asked.includes(secret), "the request holds no secret");

  await installCodexLogins(daemonPorts(f));
  assert.equal(readFileSync(f.fleetFile, "utf8"), signIn(NEW_REFRESH, NEW_EMAIL));
  assert.equal(statSync(f.fleetFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(f.fleetHome), ["auth.json"]);
  const done = await untilEnd(store, sessionId);
  assert.equal(done.state, "complete");
  assert.equal(done.accountLabel, "ne***on@example.test");
  await untilClean(f);

  const unread = storeFor(f, "unread");
  writeFileSync(f.fleetFile, f.before);
  const end = await untilEnd(unread, (await begin(unread)).sessionId);
  assert.equal(end.state, "failed");
  assert.match(end.reason ?? "", /could not read its account/);
  assert.deepEqual(requests(f), []);
  assertUnchanged(f);
});

test("W1-T19904: a login that the provider reports as failed is not complete", async (t) => {
  for (const mode of ["refused-after-write", "no-success-field"] as const) {
    const f = fixture(t);
    const store = storeFor(f, mode);
    const end = await untilEnd(store, (await begin(store)).sessionId);
    assert.equal(end.state, "failed", mode);
    assert.match(end.reason ?? "", /provider reported that the Codex login failed/);
    assert.equal(end.accountLabel, undefined);
    await installCodexLogins(daemonPorts(f));
    assertUnchanged(f);
    await untilClean(f);
  }
});

test("W1-T19904: a refused device code says which setting allows it", async (t) => {
  const f = fixture(t);
  const refused = storeFor(f, "not-enabled");
  const end = await untilEnd(refused, (await begin(refused)).sessionId);
  assert.equal(end.state, "failed");
  assert.match(end.reason ?? "", /allow device code login in ChatGPT's security settings, or ask the administrator of the workspace/);

  // A page that refuses the code tells Codex nothing, so the session expires; its reason names the setting too.
  let now = 1_000;
  const waits = storeFor(f, "waits", { now: () => now, ttlMs: 5_000 });
  const { sessionId } = await begin(waits);
  await untilCode(waits, sessionId);
  now += 5_000;
  const expired = waits.read(sessionId)!;
  assert.equal(expired.state, "expired");
  assert.match(expired.reason ?? "", /allow device code login in ChatGPT's security settings/);

  const forbidden = storeFor(f, "forbidden");
  const other = await untilEnd(forbidden, (await begin(forbidden)).sessionId);
  assert.equal(other.reason, "The provider refused the Codex login (status 403).");
});

test("W1-T19904: the one-time code and the credential reach no log", async (t) => {
  const f = fixture(t);
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error"] as const) t.mock.method(console, method, (...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  const reasons: string[] = [];
  const run = async (mode: Mode, install: (request: string) => Promise<unknown>): Promise<void> => {
    const store = storeFor(f, mode);
    const { sessionId } = await begin(store);
    if (mode === "ok") await install(await untilRequest(f));
    reasons.push((await untilEnd(store, sessionId)).reason ?? "");
    await untilClean(f);
  };
  await run("ok", () => installCodexLogins({ ...daemonPorts(f), report: undefined }));
  await run("path-in-error", async () => undefined);
  await run("refused-after-write", async () => undefined);
  // The install itself fails: the fleet's folder is a file, and the file system's error quotes its path.
  rmSync(f.fleetHome, { recursive: true });
  writeFileSync(f.fleetHome, "");
  await run("ok", () => installCodexLogins({ ...daemonPorts(f), report: undefined }));
  assert.ok(lines.includes("codex-login: installed"), "the control: the install does write a line");
  assert.ok(lines.includes("codex-login: refused (install-failed)"), lines.join("\n"));
  assert.equal(reasons[1], "Codex did not return an allowed login page and a one-time code.");
  // A pass that fails, and a store without the shared folder.
  rmSync(f.staging, { recursive: true });
  const unreachable = await begin(storeFor(f, "ok"));
  assert.equal(unreachable.state, "unavailable");
  reasons.push(unreachable.reason ?? "");
  const missing = startCodexLoginInstaller(async () => { throw Object.assign(new Error(`EACCES: ${f.root}`), { code: "EACCES" }); });
  await missing.stop();
  assert.ok(lines.includes("codex-login: the install pass failed (EACCES)"));
  for (const text of [...lines, ...reasons]) {
    for (const secret of [USER_CODE, NEW_REFRESH, OLD_REFRESH, NEW_EMAIL, f.root, "auth.json"]) assert.ok(!text.includes(secret), text);
  }
});

test("W1-T19904: a login that does not finish changes nothing", async (t) => {
  const f = fixture(t);
  let now = Date.now();
  const waits = storeFor(f, "waits", { now: () => now });
  const first = await begin(waits);
  await untilCode(waits, first.sessionId);
  now += 11 * 60_000;
  assert.equal(waits.read(first.sessionId)?.state, "expired");
  await untilClean(f);
  assertUnchanged(f);

  // Cancelled after the login worked, but before a daemon took it: the request is withdrawn.
  const cancelled = storeFor(f, "ok");
  const second = await begin(cancelled);
  await untilRequest(f);
  assert.equal(cancelled.cancel(second.sessionId)?.state, "cancelled");
  await installCodexLogins(daemonPorts(f));
  assertUnchanged(f);
  await untilClean(f);

  // No daemon at all: the session fails at its end and nothing is installed later.
  now = Date.now();
  const alone = storeFor(f, "ok", { now: () => now });
  const third = await begin(alone);
  await untilRequest(f);
  now += 11 * 60_000;
  const end = await untilEnd(alone, third.sessionId);
  assert.equal(end.state, "failed");
  assert.match(end.reason ?? "", /No fleet daemon installed/);
  await installCodexLogins(daemonPorts(f));
  assertUnchanged(f);
  await untilClean(f);

  // A daemon that took it decides: a cancel waits for the receipt, and a daemon that never answers ends as failed.
  now = Date.now();
  const taken = storeFor(f, "ok", { now: () => now });
  const fourth = await begin(taken);
  await untilRequest(f);
  let release = (): void => undefined;
  const install = installCodexLogins(daemonPorts(f, { readAccount: () => new Promise((resolve) => { release = () => resolve(undefined); }) }));
  assert.equal(taken.cancel(fourth.sessionId)?.state, "awaiting_browser");
  now += 10 * 60_000 + 1;
  assert.equal(taken.read(fourth.sessionId)?.state, "awaiting_browser");
  now += CODEX_INSTALL_GRACE_MS;
  assert.match(taken.read(fourth.sessionId)?.reason ?? "", /did not report the result/);
  release();
  await install;
  assertUnchanged(f);
});

test("W1-T19904: a daemon refuses a staged file that is not a private ChatGPT sign-in, and an old request", async (t) => {
  const f = fixture(t);
  const account = "a".repeat(64);
  const refusal = async (prepare: (dir: string) => void, expiresAtMs = Date.now() + 60_000): Promise<string> => {
    const dir = createCodexLoginDir(f.home);
    writeFileSync(join(dir, "auth.json"), signIn(NEW_REFRESH, NEW_EMAIL), { mode: 0o600 });
    prepare(dir);
    requestCodexInstall(dir, { expiresAtMs, account });
    const lines: string[] = [];
    await installCodexLogins(daemonPorts(f, { report: (line) => lines.push(line) }));
    assertUnchanged(f);
    for (const name of readdirSync(f.staging)) rmSync(join(f.staging, name), { recursive: true });
    return lines.join();
  };
  const invalid = "codex-login: refused (staged-sign-in-invalid)";
  assert.equal(await refusal((dir) => { rmSync(join(dir, "auth.json")); mkdirSync(join(dir, "auth.json")); }), invalid);
  assert.equal(await refusal((dir) => chmodSync(dir, 0o755)), invalid);
  assert.equal(await refusal((dir) => rmSync(join(dir, "auth.json"))), invalid);
  assert.equal(await refusal((dir) => { rmSync(join(dir, "auth.json")); symlinkSync(f.fleetFile, join(dir, "auth.json")); }), invalid);
  for (const text of ["not json", "[]", JSON.stringify({ auth_mode: "chatgpt" }), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "k" }),
    signIn("", NEW_EMAIL), " ".repeat(65 * 1024)]) {
    assert.equal(await refusal((dir) => writeFileSync(join(dir, "auth.json"), text)), invalid);
  }
  assert.equal(await refusal(() => undefined, Date.now() - 1), "codex-login: refused (request-invalid)");
  assert.equal(await refusal(() => undefined), "codex-login: refused (old-sign-in)", "the control: a good file is written, and another account is put back");
});

test("W1-T19904: an old sign-in that a running Codex writes again fails the login, and a renewal of the new one does not", async (t) => {
  const f = fixture(t);
  const run = async (readAccount: CodexInstallPorts["readAccount"]): Promise<ProviderAuthProjection> => {
    const store = storeFor(f, "ok");
    const { sessionId } = await begin(store);
    await untilRequest(f);
    await installCodexLogins(daemonPorts(f, { readAccount }));
    const end = await untilEnd(store, sessionId);
    await untilClean(f);
    return end;
  };
  const renewedOld = signIn("rt_old_" + "renewed", OLD_EMAIL);
  const back = await run(async (read) => { writeFileSync(f.fleetFile, renewedOld); return readCodexAccount(read); });
  assert.equal(back.state, "failed");
  assert.match(back.reason ?? "", /still has the old sign-in/);
  assert.equal(readFileSync(f.fleetFile, "utf8"), renewedOld, "the running process's own sign-in is left alone");

  rmSync(f.fleetFile);
  const unread = await run(async () => undefined);
  assert.match(unread.reason ?? "", /could not read its account/);
  assert.equal(existsSync(f.fleetFile), false, "a fleet that had no sign-in has none again");

  const renewedNew = signIn("rt_new_" + "renewed", NEW_EMAIL);
  const renewed = await run(async (read) => { writeFileSync(f.fleetFile, renewedNew); return readCodexAccount(read); });
  assert.equal(renewed.state, "complete");
  assert.equal(readFileSync(f.fleetFile, "utf8"), renewedNew);
});

test("W1-T19904: a request that is withdrawn or cannot be claimed or written installs nothing", async (t) => {
  const f = fixture(t);
  const lines: string[] = [];
  const request = { expiresAtMs: Date.now() + 60_000, account: "a".repeat(64) };
  for (let i = 0; i < 2; i++) {
    const dir = createCodexLoginDir(f.home);
    writeFileSync(join(dir, "auth.json"), signIn(NEW_REFRESH, NEW_EMAIL), { mode: 0o600 });
    requestCodexInstall(dir, request);
  }
  // The second login is withdrawn while the daemon reads the account of the first.
  await installCodexLogins(daemonPorts(f, { report: (line) => lines.push(line), readAccount: async () => {
    for (const name of requests(f)) rmSync(join(f.staging, name));
    return undefined;
  } }));
  assert.deepEqual(lines, ["codex-login: refused (account-unread)"]);
  assertUnchanged(f);

  const stuck = createCodexLoginDir(f.home);
  requestCodexInstall(stuck, request);
  mkdirSync(`${stuck}.claimed`);
  await assert.rejects(installCodexLogins(daemonPorts(f)));
  assertUnchanged(f);

  const g = fixture(t);
  const store = storeFor(g, "ok");
  const { sessionId } = await begin(store);
  mkdirSync(join(g.staging, `${readdirSync(g.staging)[0]!}.request`));
  const end = await untilEnd(store, sessionId);
  assert.match(end.reason ?? "", /could not be asked to install/);
  await untilClean(g);
  assertUnchanged(g);
});

test("W1-T19904: a login folder that an earlier process left behind is removed", async (t) => {
  const f = fixture(t);
  const dead = createCodexLoginDir(f.home);
  const owner = join(dead, "rmd-login-owner.json");
  writeFileSync(owner, JSON.stringify({ ...JSON.parse(readFileSync(owner, "utf8")), pid: 2 ** 22 + 1 }));
  const old = createCodexLoginDir(f.home);
  const long = new Date(Date.now() - 60 * 60_000);
  utimesSync(old, long, long);
  const receipt = join(f.staging, ".codex-login-AbCdEf.receipt");
  writeFileSync(receipt, "{}");
  utimesSync(receipt, long, long);
  const other = join(f.staging, "claude");
  mkdirSync(other);
  assert.equal(sweepCodexLogins(f.home), false);
  assert.deepEqual(readdirSync(f.staging), ["claude"], "only what a login left is removed");
  const running = createCodexLoginDir(f.home);
  assert.equal(sweepCodexLogins(f.home), true);
  assert.equal(existsSync(running), true);
  assert.equal(sweepCodexLogins(f.home, fixedClock(Date.now() + 60 * 60_000)), false);
  assert.equal(sweepCodexLogins(join(f.root, "absent")), false);
});

test("W1-T19904: an account read that gets no answer is not an account", async (t) => {
  const f = fixture(t);
  const read = (bin: string, extra: { spawn?: CodexLoginSpawn; timeoutMs?: number } = {}) =>
    readCodexAccount({ bin, args: [], env: { ...process.env, CODEX_HOME: f.fleetHome, NODE_V8_COVERAGE: "" }, ...extra });
  assert.equal((await read(f.bin("ok")))?.label, "ol***on@example.test", "the control");
  assert.equal(await read(join(f.root, "absent")), undefined);
  assert.equal(await read("codex", { spawn: () => { throw new Error("no spawn"); } }), undefined);
  const silent = join(f.root, "silent");
  writeFileSync(silent, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  assert.equal(await read(silent, { timeoutMs: 100 }), undefined);
  const noisy = join(f.root, "noisy");
  writeFileSync(noisy, `#!/bin/sh\necho '{"id":1,"error":{"message":"no"}}'\nexec sleep 30\n`, { mode: 0o755 });
  assert.equal(await read(noisy), undefined);
});

test("W1-T19904: a running daemon installs staged logins, and its exit waits for the install", async (t) => {
  const f = fixture(t);
  const store = storeFor(f, "ok");
  const { sessionId } = await begin(store);
  await untilRequest(f);
  const summary = await runDaemon({ tasks: [], byId: new Map() }, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async () => { throw new Error("no task is runnable"); },
    checkStop: () => "fixture complete",
    sleep: async () => undefined,
    log: () => undefined,
  }, { codexLogins: daemonPorts(f) });
  assert.equal(summary.stopReason, "stopped");
  assert.equal(readFileSync(f.fleetFile, "utf8"), signIn(NEW_REFRESH, NEW_EMAIL), "the daemon's exit waits for the install it started");
  assert.equal((await untilEnd(store, sessionId)).state, "complete");
});
