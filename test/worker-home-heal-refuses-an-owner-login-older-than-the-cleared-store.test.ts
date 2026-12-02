/**
 * W1-T15586: the owner login and the shared store come from one OAuth token lineage. After the store refreshes, the
 * owner still holds the refresh token the store rotated past. OBSERVED 2026-12-01: /home/node/.claude/.credentials.json
 * kept its 12:13Z bytes (expired 20:13Z) after the store refreshed at 20:08Z, and on 11-30 the healer kept copying a
 * dead owner login over a cleared store for 17 hours.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { seedClaudeFleetCredentials, type ClaudeCredentialHealRefusal } from "#src/lib/worker-home.js";

const NOW = Date.parse("2026-12-01T20:30:00Z");
const credential = (token: string, expiresAt: number) =>
  JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: `r-${token}`, expiresAt } });
const CLEARED = JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "" } });
const MALFORMED = "not json";

function home(t: TestContext) {
  const realHome = mkdtempSync(join(tmpdir(), "rmd-w1-t15586-"));
  t.after(() => rmSync(realHome, { recursive: true, force: true }));
  const ownerFile = join(realHome, ".claude", ".credentials.json");
  const store = join(realHome, ".claude", "fleet-auth", "claude");
  const storeFile = join(store, ".credentials.json");
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const write = (path: string, text: string, at: number) => {
    writeFileSync(path, text);
    utimesSync(path, new Date(at), new Date(at));
  };
  const refusals: ClaudeCredentialHealRefusal[] = [];
  const seed = () => seedClaudeFleetCredentials({ realHome, nowMs: NOW, onHealRefused: (r) => refusals.push(r) });
  return { realHome, ownerFile, store, storeFile, write, refusals, seed };
}

test("W1-T15586 criterion 1: heal refuses an owner copy older than the cleared store", (t) => {
  const h = home(t);
  const owner = credential("owner", NOW + 3_600_000);
  for (const ownerAt of [NOW - 60_000, NOW - 30_000]) {
    h.refusals.length = 0;
    h.write(h.ownerFile, owner, ownerAt);
    h.write(h.storeFile, CLEARED, NOW - 30_000);
    assert.equal(h.seed(), "heal-refused", `owner at ${ownerAt}: not newer than the cleared store`);
    assert.equal(readFileSync(h.storeFile, "utf8"), CLEARED, "the cleared store keeps its bytes");
    assert.deepEqual(h.refusals, [{ store: h.store, priorVerdict: "credential-file-empty", reason: "owner-not-newer-than-cleared-store" }]);
  }
});

test("W1-T15586 criterion 1: a refused heal with no sink is recorded on stderr", (t) => {
  const h = home(t);
  h.write(h.ownerFile, credential("owner", NOW + 3_600_000), NOW - 60_000);
  h.write(h.storeFile, CLEARED, NOW - 30_000);
  const lines: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => lines.push(parts.map(String).join(" ")));
  assert.equal(seedClaudeFleetCredentials({ realHome: h.realHome, nowMs: NOW }), "heal-refused");
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ event: "worker.credential_heal_refused", store: h.store,
    prior_verdict: "credential-file-empty", reason: "owner-not-newer-than-cleared-store" }]);
});

test("W1-T15586 criterion 2: heal proceeds when the owner login was rewritten after the store was cleared", (t) => {
  const h = home(t);
  const owner = credential("fresh-sign-in", NOW + 3_600_000);
  h.write(h.storeFile, CLEARED, NOW - 60_000);
  h.write(h.ownerFile, owner, NOW - 30_000);
  assert.equal(h.seed(), "healed");
  assert.equal(readFileSync(h.storeFile, "utf8"), owner);
  assert.deepEqual(h.refusals, []);
  // A store with no credential file at all heals from the owner as on origin/main: there is no store age to compare.
  rmSync(h.storeFile);
  assert.equal(h.seed(), "healed");
  // POSITIVE CONTROL: the same home refuses once the store is cleared after the owner was written.
  h.write(h.storeFile, CLEARED, NOW - 10_000);
  assert.equal(h.seed(), "heal-refused");
});

test("W1-T15586 criterion 3: heal refuses an expired owner copy older than the store", (t) => {
  const h = home(t);
  // The 2026-12-01 shape: the owner kept its 12:13Z bytes, expired at 20:13Z; the store is newer and unreadable.
  const expired = credential("owner-12-13Z", Date.parse("2026-12-01T20:13:00Z"));
  h.write(h.ownerFile, expired, Date.parse("2026-12-01T12:13:00Z"));
  h.write(h.storeFile, MALFORMED, Date.parse("2026-12-01T20:08:47Z"));
  assert.equal(h.seed(), "heal-refused");
  assert.equal(readFileSync(h.storeFile, "utf8"), MALFORMED);
  assert.deepEqual(h.refusals, [{ store: h.store, priorVerdict: "credential-file-malformed", reason: "owner-expired-and-older-than-store" }]);
  // An unexpired owner copy older than a malformed (not cleared) store still heals, as on origin/main.
  h.write(h.ownerFile, credential("owner-live", NOW + 60_000), Date.parse("2026-12-01T12:13:00Z"));
  assert.equal(h.seed(), "healed");
});

test("W1-T15586: a stat failure other than ENOENT is thrown, never read as no store age", (t) => {
  const h = home(t);
  h.write(h.ownerFile, credential("owner", NOW + 3_600_000), NOW - 60_000);
  h.write(h.storeFile, CLEARED, NOW - 30_000);
  const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  assert.throws(() => seedClaudeFleetCredentials({ realHome: h.realHome, nowMs: NOW,
    fsImpl: { statSync: (() => { throw denied; }) as never } }), /EACCES/);
  assert.equal(readFileSync(h.storeFile, "utf8"), CLEARED);
});
