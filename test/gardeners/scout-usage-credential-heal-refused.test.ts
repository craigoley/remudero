import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { claudeSignInUsageSinks } from "#src/lib/claude-sign-in-alarm.js";
import { createClaudeFleetLoginStagingDir, replaceClaudeFleetCredential, seedClaudeFleetCredentials, sharedClaudeCredentialDir } from "#src/lib/worker-home.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function fixture(t: TestContext) {
  const { dir: realHome } = ownedFixtureDir(t, "w1-t20648");
  const store = sharedClaudeCredentialDir(realHome);
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const owner = join(realHome, ".claude", ".credentials.json");
  const file = join(store, ".credentials.json");
  const credential = JSON.stringify({ claudeAiOauth: {
    accessToken: "made-up-owner", refreshToken: "made-up-owner-refresh", expiresAt: Date.now() + 3_600_000,
  } });
  writeFileSync(owner, credential, { mode: 0o600 });
  utimesSync(owner, 1000, 1000);
  const cleared = JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "" } });
  writeFileSync(file, cleared, { mode: 0o600 });
  utimesSync(file, 2000, 2000);
  const ledger = join(realHome, "ledger.ndjson");
  const seed = () => seedClaudeFleetCredentials({ realHome, ...claudeSignInUsageSinks(ledger) });
  const rows = () => readFileSync(ledger, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { step: string; reason: string; prior_verdict: string });
  return { realHome, owner, file, cleared, seed, rows };
}

test("W1-T20648: usage.credential_heal_refused no longer recurs", async (t) => {
  const f = fixture(t);
  assert.equal(f.seed(), "heal-refused");
  const ownerBefore = readFileSync(f.owner);
  // A fresh operator login supplies new tokens; renewing or re-copying the old login cannot do that.
  const stagingDir = createClaudeFleetLoginStagingDir(f.realHome);
  const fresh = JSON.stringify({ claudeAiOauth: {
    accessToken: "made-up-new-login", refreshToken: "made-up-new-refresh", expiresAt: Date.now() + 3_600_000,
  } });
  writeFileSync(join(stagingDir, ".credentials.json"), fresh, { mode: 0o600 });
  assert.equal((await replaceClaudeFleetCredential({ realHome: f.realHome, stagingDir })).kind, "replaced");
  for (let attempt = 0; attempt < 3; attempt++) assert.equal(f.seed(), "kept");
  assert.equal(readFileSync(f.file, "utf8"), fresh);
  assert.deepEqual(readFileSync(f.owner), ownerBefore);
  assert.equal(f.rows().length, 1, "only the failure before the new login was recorded");
});

test("W1-T20648: the symptom is still recorded when its failure occurs", (t) => {
  const f = fixture(t);
  for (let attempt = 0; attempt < 3; attempt++) assert.equal(f.seed(), "heal-refused");
  assert.deepEqual(f.rows().map(({ step, reason, prior_verdict }) => ({ step, reason, prior_verdict })),
    Array.from({ length: 3 }, () => ({ step: "usage.credential_heal_refused",
      reason: "owner-not-newer-than-cleared-store", prior_verdict: "credential-file-empty" })));
  assert.equal(readFileSync(f.file, "utf8"), f.cleared, "an old owner token never overwrites the cleared store");
});
