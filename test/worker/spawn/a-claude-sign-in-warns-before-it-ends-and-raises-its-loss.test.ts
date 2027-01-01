/**
 * W1-T19822: a Claude sign-in ends on a fixed date that no renewal moves. The fleet warns seven and two days before it,
 * and raises a refused renewal and an emptied store when it finds them. Only made-up tokens here.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { claudeSignInUsageSinks, watchClaudeSignIn } from "#src/lib/claude-sign-in-alarm.js";
import type { Escalation } from "#src/lib/escalate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { openUsageProbeSession } from "#src/lib/worker.js";
import { refreshClaudeFleetCredentialEarly, seedClaudeFleetCredentials, sharedClaudeCredentialDir } from "#src/lib/worker-home.js";

const T0 = Date.parse("2027-01-01T00:00:00Z");
const HOUR = 3_600_000;
/** When a store was written, unless a test says otherwise: before any refusal. */
const LONG_AGO = Date.parse("2026-01-01T00:00:00Z");
const DAY = 24 * HOUR;

function lab(t: TestContext) {
  const realHome = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t19822-`));
  t.after(() => rmSync(realHome, { recursive: true, force: true }));
  const store = sharedClaudeCredentialDir(realHome);
  mkdirSync(store, { recursive: true });
  const file = join(store, ".credentials.json");
  const put = (over: Record<string, unknown> = {}, writtenAtMs = LONG_AGO): void => {
    writeFileSync(file, JSON.stringify({ claudeAiOauth: {
    accessToken: "made-up-access", refreshToken: "made-up-refresh", expiresAt: T0 + 8 * HOUR, refreshTokenExpiresAt: T0 + 27 * DAY, ...over } }));
    utimesSync(file, writtenAtMs / 1000, writtenAtMs / 1000);
  };
  const raised: Escalation[] = [];
  const closed: string[] = [];
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const look = (atMs: number, over: Partial<Parameters<typeof watchClaudeSignIn>[0]> = {}) => watchClaudeSignIn({
    realHome, clock: fixedClock(atMs), renewalRefusedAtMs: 0,
    raise: (e) => { raised.push(e); return `https://example.test/issues/${raised.length}`; },
    close: (url) => { closed.push(url); },
    log: (step, fields) => rows.push({ step, fields }), ...over });
  return { realHome, store, file, notes: join(dirname(store), ".sign-in-notices"), put, raised, closed, rows, look };
}

test("W1-T19822: a sign-in is announced seven and two days before its fixed end, once each", async (t) => {
  const f = lab(t);
  f.put();
  await f.look(T0 + 19 * DAY);
  assert.equal(f.raised.length, 0, "more than seven days left raises nothing");

  await f.look(T0 + 20 * DAY);
  await f.look(T0 + 21 * DAY);
  f.put({ accessToken: "made-up-access-2", refreshToken: "made-up-refresh-2", expiresAt: T0 + 24 * DAY });
  await f.look(T0 + 24 * DAY);
  assert.equal(f.raised.length, 1, "a renewal keeps the same end, so it raises no second warning");
  assert.match(f.raised[0]!.summary, /ends 2027-01-28 00:00 UTC/);

  await f.look(T0 + 25 * DAY);
  await f.look(T0 + 26 * DAY);
  assert.equal(f.raised.length, 2);
  assert.match(f.raised[1]!.summary, /sign in again now/);

  const words = JSON.stringify(f.raised);
  assert.ok(words.includes(`CLAUDE_CONFIG_DIR=${f.store} remudero-daemon claude auth login`), "the command names the store itself");
  assert.ok(!/made-up-/.test(words + JSON.stringify(f.rows)), "no token in an issue or a row");
});

test("W1-T19822: a refused renewal is raised while Claude still works, and an emptied store at the next look", async (t) => {
  const f = lab(t);
  f.put();
  await f.look(T0 + HOUR, { renewalRefusedAtMs: T0 + HOUR });
  assert.match(f.raised[0]!.summary, /refused to renew .* Claude work stops 2027-01-01 08:00 UTC/);

  f.put({ accessToken: "", refreshToken: "", expiresAt: 0 });
  await f.look(T0 + 8 * HOUR, { renewalRefusedAtMs: T0 + HOUR });
  await f.look(T0 + 9 * HOUR, { renewalRefusedAtMs: T0 + HOUR });
  assert.equal(f.raised.length, 2);
  assert.match(f.raised[1]!.summary, /has ended/);

  f.put({ refreshTokenExpiresAt: T0 + 28 * DAY }, T0 + 10 * HOUR);
  await f.look(T0 + 11 * HOUR, { renewalRefusedAtMs: T0 + HOUR });
  assert.equal(f.raised.length, 2, "an old refusal is not held against a new sign-in");
  assert.equal(f.closed.length, 2);

  const past = lab(t);
  past.put({ refreshTokenExpiresAt: T0 - HOUR });
  await past.look(T0);
  assert.match(past.raised[0]!.summary, /refused to renew/, "past its end a sign-in can no longer be renewed");
});

test("W1-T19822: a store without an end date is quiet until it is lost, and a host without a store is quiet", async (t) => {
  const f = lab(t);
  f.put({ refreshTokenExpiresAt: undefined });
  await f.look(T0);
  assert.equal(f.raised.length, 0);
  f.put({ refreshTokenExpiresAt: undefined, accessToken: "", refreshToken: "", expiresAt: 0 });
  await f.look(T0);
  assert.match(f.raised[0]!.detail, /records no end date/);

  const broken = lab(t);
  writeFileSync(broken.file, "{");
  await broken.look(T0);
  rmSync(broken.store, { recursive: true });
  await broken.look(T0);
  assert.deepEqual([broken.raised, broken.rows], [[], []]);
});

test("W1-T19822: daemons that share the store raise one loss once, and an undelivered one again", async (t) => {
  const f = lab(t);
  const now = Date.now(); // the age of a claim comes from its file, so this test runs on real time
  f.put({ accessToken: "", refreshToken: "", expiresAt: 0 });
  await f.look(now, { raise: () => { throw new Error("GitHub is down"); } });
  await f.look(now, { raise: () => "" });
  assert.deepEqual(f.rows.map((r) => r.step), ["claude.sign_in_watch_failed", "claude.sign_in_watch_failed"]);

  await Promise.all([f.look(now), f.look(now), f.look(now)]);
  assert.equal(f.raised.length, 1);
  assert.equal(f.rows.filter((r) => r.step === "claude.sign_in_raised").length, 1);

  // A daemon that died between its claim and its issue leaves an empty note, which another one takes over.
  const left = join(f.notes, readdirSync(f.notes)[0]!);
  writeFileSync(left, "");
  utimesSync(left, now / 1000, now / 1000);
  await f.look(now + 5 * 60_000);
  await f.look(now + 6 * 60_000);
  assert.equal(f.raised.length, 1, "a fresh claim is respected");
  await f.look(now + 11 * 60_000);
  await f.look(now + 12 * 60_000);
  assert.equal(f.raised.length, 2);
});

test("W1-T19822: a new sign-in closes the issues of the old one, and a failed close is tried again", async (t) => {
  const f = lab(t);
  f.put({ refreshTokenExpiresAt: T0 + DAY });
  await f.look(T0);
  f.put({ refreshTokenExpiresAt: T0 + 28 * DAY });
  await f.look(T0 + HOUR, { close: undefined });
  await f.look(T0 + HOUR, { close: () => { throw new Error("GitHub is down"); } });
  assert.deepEqual(f.closed, []);
  await f.look(T0 + 2 * HOUR);
  await f.look(T0 + 3 * HOUR);
  assert.deepEqual(f.closed, ["https://example.test/issues/1"]);
  assert.deepEqual(readdirSync(f.notes), []);
});

test("W1-T19822: the log says what each due renewal did, and is silent when nothing was due", async (t) => {
  const f = lab(t);
  const ledger = join(f.realHome, "ledger.ndjson");
  const sinks = claudeSignInUsageSinks(ledger);
  const read = () => existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  const usage = async (renew: (dir: string) => Promise<void>) => {
    const session = openUsageProbeSession((() => ({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}),
      return: async () => undefined })) as never, { realHome: f.realHome, platform: "linux", ...sinks,
      // The probe's bounded wait reads a clock too: the test's own, so the wall clock passing T0 cannot change it.
      refresh: { clock: fixedClock(T0), sleep: async () => undefined },
      earlyRefresh: () => refreshClaudeFleetCredentialEarly({ realHome: f.realHome, clock: fixedClock(T0), renew }) });
    await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET!();
    await session.return?.(undefined);
  };
  f.put();
  await usage(async () => assert.fail("a fresh sign-in is not renewed"));
  assert.deepEqual(read(), []);

  f.put({ expiresAt: T0 + HOUR / 2 });
  // What the real CLI does on a refused refresh token: it empties its private copy, and the session fails.
  await usage(async (dir) => {
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 } }));
    throw new Error("session expired");
  });
  assert.deepEqual(read().map(({ step, outcome, reason }) => ({ step, outcome, reason })),
    [{ step: "usage.credential_refresh", outcome: "refused", reason: "credential-file-empty" }]);
  await f.look(T0, { renewalRefusedAtMs: undefined });
  assert.match(f.raised[0]!.summary, /refused to renew/, "the watch learns of the refusal from the same process's read");

  await usage(async (dir) => writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: "made-up-new", refreshToken: "made-up-new-refresh", expiresAt: T0 + 8 * HOUR, refreshTokenExpiresAt: T0 + 27 * DAY } })));
  assert.equal(read()[1]!.outcome, "refreshed");
  assert.equal(read()[1]!.expires_at, "2027-01-01T08:00:00.000Z");
  assert.ok(!/made-up-/.test(readFileSync(ledger, "utf8")));
});

test("W1-T19822: a refused repair of the store is a log row, and a full disk never fails the read", (t) => {
  const f = lab(t);
  const ledger = join(f.realHome, "ledger.ndjson");
  f.put();
  writeFileSync(join(f.realHome, ".claude", ".credentials.json"), readFileSync(f.file));
  f.put({ accessToken: "", refreshToken: "", expiresAt: 0 });
  utimesSync(join(f.realHome, ".claude", ".credentials.json"), T0 / 1000 - 60, T0 / 1000 - 60);
  utimesSync(f.file, T0 / 1000, T0 / 1000);
  assert.equal(seedClaudeFleetCredentials({ realHome: f.realHome, nowMs: T0, onHealRefused: claudeSignInUsageSinks(ledger).onHealRefused }), "heal-refused");
  const row = JSON.parse(readFileSync(ledger, "utf8")) as Record<string, unknown>;
  assert.equal(row.step, "usage.credential_heal_refused");
  assert.equal(row.reason, "owner-not-newer-than-cleared-store");

  const said: string[] = [];
  t.mock.method(console, "error", (line: string) => { said.push(line); });
  claudeSignInUsageSinks(f.realHome).onEarlyRefresh({ kind: "refreshed", expiresAtMs: T0 });
  claudeSignInUsageSinks(f.realHome).onEarlyRefresh({ kind: "busy" });
  assert.match(said.join("\n"), /usage\.credential_ledger_failed/);
});
