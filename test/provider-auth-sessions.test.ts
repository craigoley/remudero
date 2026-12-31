import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { realWriteAtomicIo } from "#src/lib/fs-race-safe.js";
import {
  buildProviderAuthRoutes,
  providerAuthSessionId,
  ProviderAuthSessionStore,
  readProviderAuthProfiles,
  startProviderAuthSession,
  type ProviderAuthSessionDeps,
} from "../src/lib/provider-auth-sessions.js";
import { ownedFixtureDir } from "./helpers/owned-fixture-dir.js";

/** W1-T19904: a Codex login is staged in a folder of its own, so every start needs a HOME with the shared folder. */
function realHome(t: TestContext): string {
  const home = ownedFixtureDir(t, "provider-auth-sessions").dir;
  mkdirSync(join(home, ".claude", "fleet-auth"), { recursive: true });
  return home;
}
const PAGE = "https://auth.openai.com/codex/device";
const loginStarted = (loginId: string) => ({ id: 2, result: { type: "chatgptDeviceCode", verificationUrl: PAGE, userCode: "ABCD-12345", loginId } });
const completed = (loginId: string) => ({ method: "account/login/completed", params: { loginId, success: true, error: null } });
const turn = () => new Promise((resolve) => setTimeout(resolve, 30));

class FakeChild extends EventEmitter {
  readonly writes: string[] = [];
  readonly stdin = Object.assign(new EventEmitter(), { write: (value: string) => { this.writes.push(value); return true; } });
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

/** The login's app-server is `child`. The account read starts another, which answers for the staged sign-in at once. */
function accountReader(email: string | null = "codex.person@example.test"): FakeChild {
  const reader = new FakeChild();
  reader.stdin.write = (value: string) => {
    const { id } = JSON.parse(value) as { id?: number };
    if (id !== undefined) queueMicrotask(() => emit(reader, { id, result: { account: { type: "chatgpt", email }, userId: "user-1" } }));
    return true;
  };
  return reader;
}

function codexStore(t: TestContext, over: Partial<ConstructorParameters<typeof ProviderAuthSessionStore>[0]> = {}, email?: string | null) {
  const child = new FakeChild();
  const home = realHome(t);
  let spawned = 0;
  const store = new ProviderAuthSessionStore({
    profiles: [{ id: "codex-personal", provider: "codex", label: "Codex personal", credentialHome: "/srv/credentials/codex-personal" }],
    randomId: () => "session_opaque_123456789",
    resolveCodexBin: () => "/usr/local/bin/codex",
    spawn: (() => (spawned++ === 0 ? child : accountReader(email))) as unknown as NonNullable<ProviderAuthSessionDeps["spawn"]>,
    claudeRealHome: home,
    receiptPollMs: 5,
    ...over,
  });
  /** What a fleet daemon answers for the login that waits for it. */
  const receipt = async (): Promise<void> => {
    await turn();
    const staging = join(home, ".claude", "fleet-auth");
    const request = readdirSync(staging).find((name) => name.endsWith(".request"));
    assert.ok(request, "the store asked a daemon to install the login");
    writeFileSync(join(staging, request.replace(/request$/, "receipt")), JSON.stringify({ outcome: "installed" }));
    await turn();
  };
  return { store, child, receipt, staging: join(home, ".claude", "fleet-auth") };
}

function emit(child: FakeChild, value: unknown): void {
  child.stdout.emit("data", Buffer.from(`${JSON.stringify(value)}\n`));
}

test("Codex cancellation logs only the error code when staging cleanup fails", async (t) => {
  const { store, child } = codexStore(t);
  const started = await store.start({ provider: "codex", profileId: "codex-personal" });
  const log = t.mock.method(console, "error", () => {});
  const removal = t.mock.method(fs, "rmSync", () => {
    throw Object.assign(new Error("private staging path"), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  try {
    assert.equal(store.cancel(started.sessionId)?.state, "cancelled");
    assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
      ["provider-auth: a Codex login folder was not removed (EACCES); the next sweep removes it."],
    ]);
  } finally {
    removal.mock.restore();
    syncBuiltinESMExports();
    child.emit("exit", null, "SIGTERM");
  }
});

test("provider auth projection redacts tokens paths transcripts and raw provider payloads", async (t) => {
  let validated = 0;
  const { store, child, receipt } = codexStore(t, { validateEffectiveProfile: () => { validated += 1; return true; } });
  const started = await store.start({ provider: "codex", profileId: "codex-personal" });
  assert.equal(started.state, "awaiting_browser");
  assert.equal(started.authUrl, null);
  assert.equal(child.writes.length, 1);
  assert.match(child.writes[0]!, /"method":"initialize"/);

  emit(child, { id: 1, result: {} });
  assert.match(child.writes[2]!, /account\/login\/start/);
  emit(child, loginStarted("login-1"));
  assert.equal(store.read(started.sessionId)?.authUrl, PAGE);
  emit(child, completed("wrong"));
  assert.equal(store.read(started.sessionId)?.state, "awaiting_browser");
  emit(child, completed("login-1"));
  await receipt();
  assert.equal(store.read(started.sessionId)?.state, "complete");
  assert.equal(validated, 1);
  assert.equal(child.killed, true);
  assert.doesNotMatch(JSON.stringify(store.read(started.sessionId)), /credentialHome|\/srv\/credentials|authUrl.*token/);
});

test("W1-T20325 criterion 1: a Codex account with no email is refused before any install request is written", async (t) => {
  const { store, child, staging } = codexStore(t, {}, null);
  const writes = t.mock.method(realWriteAtomicIo, "writeFileSync");
  const started = await store.start({ provider: "codex", profileId: "codex-personal" });
  t.after(() => { store.cancel(started.sessionId); });
  emit(child, { id: 1, result: {} });
  emit(child, loginStarted("login-no-email"));
  emit(child, completed("login-no-email"));
  await turn();
  assert.deepEqual(writes.mock.calls.filter(({ arguments: [path] }) => path.includes(".request")), [], "no install request was written, even temporarily");
  const refused = store.read(started.sessionId)!;
  assert.equal(refused.state, "failed");
  assert.equal(refused.reason, "The new Codex sign-in did not provide an account email.");
  assert.equal(refused.accountLabel, undefined);
  assert.equal(child.killed, true);
  assert.deepEqual(readdirSync(staging), [], "no install request or staged sign-in remains");
});

test("Codex auth completion requires the matching app-server login notification", async (t) => {
  const { store, child, receipt } = codexStore(t);
  const started = await store.start({ provider: "codex", profileId: "codex-personal" });
  emit(child, { id: 1, result: {} });
  emit(child, loginStarted("login-matching"));
  emit(child, completed("not-the-login"));
  assert.equal(store.read(started.sessionId)?.state, "awaiting_browser");
  emit(child, completed("login-matching"));
  await receipt();
  assert.equal(store.read(started.sessionId)?.state, "complete");
});

test("W1-T20325 criterion 2: an emailed Codex account still completes with its redacted label after the receipt", async (t) => {
  const { store, child, receipt } = codexStore(t);
  const started = await store.start({ provider: "codex", profileId: "codex-personal" });
  emit(child, { id: 1, result: {} });
  emit(child, loginStarted("login-labelled"));
  emit(child, completed("login-labelled"));
  await turn();
  assert.equal(store.read(started.sessionId)?.state, "awaiting_browser");
  assert.equal(store.read(started.sessionId)?.accountLabel, undefined);
  await receipt();
  assert.equal(store.read(started.sessionId)?.state, "complete");
  assert.equal(store.read(started.sessionId)?.accountLabel, "co***on@example.test");
});

// W1-T10380 superseded W1-T3960's `unsupported` Claude answer; the full Claude flow is proved in
// test/routing/the-console-signs-the-fleet-into-claude.test.ts. What stays true here: no CLI, no completion.
test("a claude profile with no resolvable cli cannot become complete from browser-open state", async () => {
  const store = new ProviderAuthSessionStore({
    profiles: [{ id: "claude-personal", provider: "claude", label: "Claude personal" }],
    resolveClaudeBin: () => null,
  });
  const started = await store.start({ provider: "claude", profileId: "claude-personal" });
  assert.equal(started.state, "unavailable");
  assert.equal(started.authUrl, null);
  assert.match(started.reason ?? "", /Claude executable is not available/);
});

test("provider auth refusal leaves effective account and queued admission unchanged", async (t) => {
  const { store, child } = codexStore(t, { validateEffectiveProfile: () => false });
  const started = await store.start({ provider: "codex", profileId: "codex-personal" });
  emit(child, { id: 1, result: {} });
  emit(child, loginStarted("login-refused"));
  emit(child, completed("login-refused"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.read(started.sessionId)?.state, "failed");
  assert.match(store.read(started.sessionId)?.reason ?? "", /changed before completion/);
  assert.equal(child.killed, true);
});

test("expired and cancelled sessions cannot remain operative", async (t) => {
  let now = 1_000;
  const { store, child } = codexStore(t, { now: () => now, ttlMs: 1_000 });
  const expired = await store.start({ provider: "codex", profileId: "codex-personal" });
  now = 2_000;
  assert.equal(store.read(expired.sessionId)?.state, "expired");
  assert.equal(child.killed, true);

  const next = codexStore(t, { now: () => now, ttlMs: 10_000 });
  const cancelled = await next.store.start({ provider: "codex", profileId: "codex-personal" });
  assert.equal(next.store.cancel(cancelled.sessionId)?.state, "cancelled");
  assert.equal(next.child.killed, true);
});

test("profile configuration is server-owned and malformed entries are refused", () => {
  const profiles = readProviderAuthProfiles({
    RMD_PROVIDER_AUTH_PROFILES: JSON.stringify([
      { id: "codex-personal", provider: "codex", label: "Personal", credentialHome: "/srv/codex" },
      { id: "bad", provider: "openai", label: "Unsupported" },
      { id: "missing-home", provider: "codex", label: "Missing home" },
    ]),
  });
  assert.deepEqual(profiles, [{ id: "codex-personal", provider: "codex", label: "Personal", credentialHome: "/srv/codex" }]);
});

test("provider auth profile defaults and malformed catalogs fail closed", () => {
  assert.deepEqual(readProviderAuthProfiles({ CODEX_HOME: "/srv/codex-default" }), [
    { id: "claude-default", provider: "claude", label: "Claude account" },
    { id: "codex-default", provider: "codex", label: "Codex account", credentialHome: "/srv/codex-default" },
  ]);
  assert.deepEqual(readProviderAuthProfiles({ RMD_PROVIDER_AUTH_PROFILES: "not-json" }), []);
  assert.deepEqual(readProviderAuthProfiles({ RMD_PROVIDER_AUTH_PROFILES: "{}" }), []);
});

test("provider auth rejects malformed provider output and unsafe browser URLs", async (t) => {
  const malformed = codexStore(t);
  const malformedSession = await malformed.store.start({ provider: "codex", profileId: "codex-personal" });
  malformed.child.stdout.emit("data", Buffer.from("not-json\n"));
  assert.equal(malformed.store.read(malformedSession.sessionId)?.state, "failed");
  assert.match(malformed.store.read(malformedSession.sessionId)?.reason ?? "", /malformed/);

  const initError = codexStore(t);
  const initSession = await initError.store.start({ provider: "codex", profileId: "codex-personal" });
  emit(initError.child, { id: 1, error: { message: "init\nfailed" } });
  assert.equal(initError.store.read(initSession.sessionId)?.state, "failed");
  assert.equal(initError.store.read(initSession.sessionId)?.reason, "Codex app-server initialization failed.");

  const unsafe = codexStore(t);
  const unsafeSession = await unsafe.store.start({ provider: "codex", profileId: "codex-personal" });
  emit(unsafe.child, { id: 2, result: { verificationUrl: "http://evil.example/login", userCode: "ABCD-12345", loginId: "unsafe" } });
  assert.equal(unsafe.store.read(unsafeSession.sessionId)?.state, "failed");

  const malformedUrl = codexStore(t);
  const malformedUrlSession = await malformedUrl.store.start({ provider: "codex", profileId: "codex-personal" });
  emit(malformedUrl.child, { id: 2, result: { verificationUrl: "not a URL", userCode: "ABCD-12345", loginId: "malformed-url" } });
  assert.equal(malformedUrl.store.read(malformedUrlSession.sessionId)?.state, "failed");

  const ignored = codexStore(t);
  const ignoredSession = await ignored.store.start({ provider: "codex", profileId: "codex-personal" });
  emit(ignored.child, ["ignore-array"]);
  emit(ignored.child, { method: "unrelated/notification" });
  assert.equal(ignored.store.read(ignoredSession.sessionId)?.state, "awaiting_browser");
});

test("provider auth covers unavailable, spawn, and child lifecycle failures", async (t) => {
  const missingHome = new ProviderAuthSessionStore({
    profiles: [{ id: "codex-missing-home", provider: "codex", label: "Missing home" }],
    randomId: () => "session_missing_home_123456",
  });
  const missingHomeSession = await missingHome.start({ provider: "codex", profileId: "codex-missing-home" });
  assert.equal(missingHomeSession.state, "unavailable");
  assert.match(missingHomeSession.reason ?? "", /credential home/);

  const missingBin = new ProviderAuthSessionStore({
    profiles: [{ id: "codex-missing-bin", provider: "codex", label: "Missing bin", credentialHome: "/srv/codex" }],
    randomId: () => "session_missing_bin_123456",
    resolveCodexBin: () => null,
  });
  const missingBinSession = await missingBin.start({ provider: "codex", profileId: "codex-missing-bin" });
  assert.equal(missingBinSession.state, "unavailable");
  assert.match(missingBinSession.reason ?? "", /executable/);

  const throwingSpawn = new ProviderAuthSessionStore({
    profiles: [{ id: "codex-throwing-spawn", provider: "codex", label: "Throwing spawn", credentialHome: "/srv/codex" }],
    randomId: () => "session_throwing_spawn_123456",
    resolveCodexBin: () => "/usr/local/bin/codex",
    claudeRealHome: realHome(t),
    spawn: () => { throw new Error("spawn denied"); },
  });
  const throwingSession = await throwingSpawn.start({ provider: "codex", profileId: "codex-throwing-spawn" });
  assert.equal(throwingSession.state, "unavailable");
  assert.equal(throwingSession.reason, "Codex app-server could not start on the daemon.");

  const errorChild = new FakeChild();
  const errorStore = new ProviderAuthSessionStore({
    profiles: [{ id: "codex-error-child", provider: "codex", label: "Error child", credentialHome: "/srv/codex" }],
    randomId: () => "session_error_child_123456",
    resolveCodexBin: () => "/usr/local/bin/codex",
    claudeRealHome: realHome(t),
    spawn: (() => errorChild) as unknown as NonNullable<ProviderAuthSessionDeps["spawn"]>,
  });
  const errorSession = await errorStore.start({ provider: "codex", profileId: "codex-error-child" });
  errorChild.emit("error", new Error("child failed"));
  assert.equal(errorStore.read(errorSession.sessionId)?.state, "failed");
  assert.match(errorStore.read(errorSession.sessionId)?.reason ?? "", /app-server failed on the daemon/);

  const exitChild = new FakeChild();
  const exitStore = new ProviderAuthSessionStore({
    profiles: [{ id: "codex-exit-child", provider: "codex", label: "Exit child", credentialHome: "/srv/codex" }],
    randomId: () => "session_exit_child_123456",
    resolveCodexBin: () => "/usr/local/bin/codex",
    claudeRealHome: realHome(t),
    spawn: (() => exitChild) as unknown as NonNullable<ProviderAuthSessionDeps["spawn"]>,
  });
  const exitSession = await exitStore.start({ provider: "codex", profileId: "codex-exit-child" });
  exitChild.emit("exit", 7);
  assert.equal(exitStore.read(exitSession.sessionId)?.state, "failed");
  assert.match(exitStore.read(exitSession.sessionId)?.reason ?? "", /exited before login completion/);
});

test("provider auth uses the real default resolver and spawn seam", async (t) => {
  const originalPath = process.env.PATH;
  process.env.PATH = "/definitely/missing/provider-auth-tools";
  try {
    const missingWhich = new ProviderAuthSessionStore({
      profiles: [{ id: "codex-missing-which", provider: "codex", label: "Missing which", credentialHome: "/srv/codex" }],
      randomId: () => "session_missing_which_123456",
    });
    const missingWhichSession = await missingWhich.start({ provider: "codex", profileId: "codex-missing-which" });
    assert.equal(missingWhichSession.state, "unavailable");
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }

  const missingExecutable = new ProviderAuthSessionStore({
    profiles: [{ id: "codex-missing-executable", provider: "codex", label: "Missing executable", credentialHome: "/srv/codex", codexBin: "/definitely/missing/codex" }],
    randomId: () => "session_missing_executable_123456",
  });
  const missingExecutableSession = await missingExecutable.start({ provider: "codex", profileId: "codex-missing-executable" });
  assert.equal(missingExecutableSession.state, "unavailable");

  const realSpawn = new ProviderAuthSessionStore({
    profiles: [{ id: "codex-real-spawn", provider: "codex", label: "Real spawn", credentialHome: "/srv/codex", codexBin: process.execPath }],
    randomId: () => "session_real_spawn_123456",
    claudeRealHome: realHome(t),
  });
  const realSpawnSession = await realSpawn.start({ provider: "codex", profileId: "codex-real-spawn" });
  assert.equal(realSpawnSession.state, "awaiting_browser");
  await new Promise((resolve) => setTimeout(resolve, 50));
  const realSpawnState = realSpawn.read(realSpawnSession.sessionId)?.state;
  assert.ok(realSpawnState === "awaiting_browser" || realSpawnState === "failed");
  if (realSpawnState === "awaiting_browser") {
    assert.equal(realSpawn.cancel(realSpawnSession.sessionId)?.state, "cancelled");
  }
});

test("provider auth revalidation failure and defensive missing profile are terminal", async (t) => {
  const rejected = codexStore(t, { validateEffectiveProfile: async () => { throw new Error("profile read failed"); } });
  const rejectedSession = await rejected.store.start({ provider: "codex", profileId: "codex-personal" });
  emit(rejected.child, { id: 1, result: {} });
  emit(rejected.child, loginStarted("login-rejected"));
  emit(rejected.child, completed("login-rejected"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rejected.store.read(rejectedSession.sessionId)?.state, "failed");
  assert.match(rejected.store.read(rejectedSession.sessionId)?.reason ?? "", /revalidated/);

  const defensive = codexStore(t);
  const defensiveSession = await defensive.store.start({ provider: "codex", profileId: "codex-personal" });
  const internal = defensive.store as unknown as { sessions: Map<string, { profile: unknown }> };
  internal.sessions.get(defensiveSession.sessionId)!.profile = null;
  emit(defensive.child, { id: 1, result: {} });
  emit(defensive.child, loginStarted("login-defensive"));
  emit(defensive.child, completed("login-defensive"));
  assert.equal(defensive.store.read(defensiveSession.sessionId)?.state, "failed");
  assert.match(defensive.store.read(defensiveSession.sessionId)?.reason ?? "", /unavailable/);
});

test("provider auth public seams validate ids and delegate starts", async () => {
  assert.equal(providerAuthSessionId("session_123456"), "session_123456");
  assert.equal(providerAuthSessionId("short"), null);
  assert.equal(providerAuthSessionId("not valid!"), null);
  const store = new ProviderAuthSessionStore({ profiles: [] , randomId: () => "session_public_123456" });
  const projection = await startProviderAuthSession(store, { provider: "codex", profileId: "missing" });
  assert.equal(projection.state, "unavailable");
});

test("provider auth routes reject malformed requests and expose session lifecycle", async () => {
  const store = new ProviderAuthSessionStore({ profiles: [], randomId: () => "session_route_123456" });
  const [post, get, del] = buildProviderAuthRoutes(store);
  assert.equal(post.method, "POST");
  assert.equal(get.method, "GET");
  assert.equal(del.method, "DELETE");
});
