import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { hostMemoryStallPct } from "#src/lib/host-memory-shadow.js";
import { CLAUDE_FLEET_CALM_MEMORY_STALL_PCT, refreshClaudeFleetCredentialEarly, sharedClaudeCredentialDir } from "#src/lib/worker-home.js";

/**
 * Shown with the real CLI 2.1.354 against a stand-in for its server: the CLI gives its token request 30 s. A host that
 * stalls that long lets the server rotate the token and loses the answer; the store then holds a dead refresh token, and
 * the first worker in the last five minutes empties it. Every token below is a fake.
 */
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const CALM = 0;
const STALLED = 16.9;
const credential = (access: string, refresh: string, expiresAt: number) =>
  JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt, scopes: ["user:inference"] } });
const EMPTIED = JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 } });

/** One sign-in of eight hours with `leftMs` to go, and a stand-in for the CLI and its server on this host. */
async function renewAt(leftMs: number, stallPct: number | undefined, lifeMs = 8 * HOUR) {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t19821-"));
  try {
    const store = sharedClaudeCredentialDir(join(root, "home"));
    mkdirSync(store, { recursive: true, mode: 0o700 });
    const file = join(store, ".credentials.json");
    const expiresAt = Date.now() + leftMs;
    writeFileSync(file, credential("a-old", "r-old", expiresAt), { mode: 0o600 });
    const written = new Date(expiresAt - lifeMs);
    utimesSync(file, written, written);
    let renewals = 0;
    const outcome = await refreshClaudeFleetCredentialEarly({
      realHome: join(root, "home"),
      hostStallPct: () => stallPct,
      renew: async (stagingDir) => {
        renewals++;
        const copy = join(stagingDir, ".credentials.json");
        if ((stallPct ?? 0) > CLAUDE_FLEET_CALM_MEMORY_STALL_PCT) {
          // What the real CLI does (2.1.354): its request times out after the rotation, it asks again, the server refuses.
          writeFileSync(copy, EMPTIED);
          throw new Error("usage credential refresh became unavailable: credential-file-empty");
        }
        writeFileSync(copy, credential("a-new", "r-new", Date.now() + 8 * HOUR));
      },
    });
    return { outcome, renewals, expiresAt, refresh: JSON.parse(readFileSync(file, "utf8")).claudeAiOauth.refreshToken as string };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T19821: a stalled host puts a due renewal off, so the sign-in keeps its live refresh token", async () => {
  for (const left of [150 * MINUTE, 55 * MINUTE, 25 * MINUTE]) {
    const at = await renewAt(left, STALLED);
    assert.deepEqual(at.outcome, { kind: "waiting-for-calm", expiresAtMs: at.expiresAt, stallPct: STALLED });
    assert.equal(at.renewals, 0, "no token is spent while the answer could be lost");
    assert.equal(at.refresh, "r-old");
  }
});

test("W1-T19821: a calm host renews the sign-in up to three hours before it ends", async () => {
  for (const left of [175 * MINUTE, 55 * MINUTE]) {
    const at = await renewAt(left, CALM);
    assert.equal(at.outcome.kind, "refreshed");
    assert.equal(at.refresh, "r-new");
  }
  const early = await renewAt(200 * MINUTE, CALM);
  assert.deepEqual([early.outcome.kind, early.renewals], ["fresh", 0]);
});

test("W1-T19821: a sign-in in the first half of its life is not renewed again before the last hour", async () => {
  const short = await renewAt(100 * MINUTE, CALM, 2 * HOUR);
  assert.deepEqual([short.outcome.kind, short.renewals], ["fresh", 0]);
  const lastHour = await renewAt(55 * MINUTE, CALM, HOUR);
  assert.equal(lastHour.outcome.kind, "refreshed");
});

test("W1-T19821: in the last twenty minutes a stalled host renews too", async () => {
  const at = await renewAt(15 * MINUTE, STALLED);
  assert.equal(at.renewals, 1);
  assert.deepEqual(at.outcome, { kind: "refused", reasonClass: "credential-file-empty" });
  assert.equal(at.refresh, "r-old", "the usable store keeps its bytes until it ends");
});

test("W1-T19821: a host whose stall can't be read renews in the last hour, as before", async () => {
  assert.equal((await renewAt(2 * HOUR, undefined)).outcome.kind, "fresh");
  assert.equal((await renewAt(55 * MINUTE, undefined)).outcome.kind, "refreshed");
});

test("W1-T19821: the stall is the host's full memory pressure of the last ten seconds", () => {
  const read = (text: string) => (path: string) => { assert.equal(path, "/proc/pressure/memory"); return text; };
  assert.equal(hostMemoryStallPct(read(
    "some avg10=30.10 avg60=9.00 avg300=2.00 total=1\nfull avg10=16.89 avg60=8.83 avg300=1.00 total=1\n")), 16.89);
  assert.equal(hostMemoryStallPct(() => { throw new Error("ENOENT"); }), undefined);
  assert.doesNotThrow(() => hostMemoryStallPct());
});
