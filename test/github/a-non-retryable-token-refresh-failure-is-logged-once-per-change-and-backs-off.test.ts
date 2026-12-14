/**
 * W1-T16508. One unreadable GitHub App key wrote 140,412 `github_app.token_refresh_failed` rows in two hours on
 * 2026-11-10: every caller retry re-read the key and logged again. A refresh now remembers the key file's identity
 * at its last read failure, and until that identity changes it neither re-reads the key nor writes a row.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { mintInstallationToken, refreshInstallationToken, resetUnreadableKeyLogForTest, TOKEN_REFRESH_FAILED_STEP } from "#src/lib/github-app.js";

const config = (privateKeyPath: string) => ({ appId: "1", installationId: "2", privateKeyPath });

test("W1-T16508 an unreadable key is logged once per change and retried only after the key changes", async () => {
  resetUnreadableKeyLogForTest();
  const rows: Array<Record<string, unknown> | undefined> = [];
  let reads = 0;
  let identity = "a";
  const opts = {
    log: (step: string, extra?: Record<string, unknown>) => { if (step === TOKEN_REFRESH_FAILED_STEP && extra?.reason === "private key unreadable") rows.push(extra); },
    readKey: () => { reads += 1; throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    statKey: () => identity,
  };
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await mintInstallationToken(config("/key.pem"), opts)).reason, "private key unreadable");
  }
  assert.equal(reads, 1, "an unchanged key is not re-read");
  assert.equal(rows.length, 1, "an unchanged key writes one row, not one per retry");
  assert.equal(rows[0]?.error_code, "EACCES");

  identity = "b";
  await mintInstallationToken(config("/key.pem"), opts);
  await mintInstallationToken(config("/key.pem"), opts);
  assert.equal(reads, 2, "a changed key is read again");
  assert.equal(rows.length, 2, "and its failure is logged once");

  const readable = { ...opts, readKey: () => { reads += 1; return "not a pem"; } };
  identity = "c";
  assert.equal((await mintInstallationToken(config("/key.pem"), readable)).reason, "jwt signing failed");
  identity = "c";
  await mintInstallationToken(config("/key.pem"), opts);
  assert.equal(rows.length, 3, "a successful read clears the memory, so the next failure logs again");
});

test("W1-T16508 the real key file's identity gates the re-read: a key that appears is read", async () => {
  resetUnreadableKeyLogForTest();
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1t16508-"));
  const keyPath = join(dir, "app.pem");
  const steps: string[] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { steps.push(`${step}:${String(extra?.reason ?? "")}`); };
  await mintInstallationToken(config(keyPath), { log });
  await mintInstallationToken(config(keyPath), { log });
  assert.deepEqual(steps, [`${TOKEN_REFRESH_FAILED_STEP}:private key unreadable`], "a missing key logs once");
  writeFileSync(keyPath, "not a pem");
  assert.equal((await mintInstallationToken(config(keyPath), { log })).reason, "jwt signing failed");
});

test("W1-T16508 a reader fake without an identity is never memoized", async () => {
  resetUnreadableKeyLogForTest();
  let rows = 0;
  const opts = {
    log: (step: string) => { if (step === TOKEN_REFRESH_FAILED_STEP) rows += 1; },
    readKey: () => { throw new Error("no code"); },
  };
  await mintInstallationToken(config("/fake.pem"), opts);
  await mintInstallationToken(config("/fake.pem"), opts);
  assert.equal(rows, 2);
});

test("W1-T16508 a key whose stat fails has an identity of its own", async () => {
  resetUnreadableKeyLogForTest();
  let rows = 0;
  const log = (step: string) => { if (step === TOKEN_REFRESH_FAILED_STEP) rows += 1; };
  const path = join(mkdtempSync(join(tmpdir(), "rmd-w1t16508-")), "missing", "app.pem");
  await mintInstallationToken(config(path), { log, retainedKey: {} });
  await mintInstallationToken(config(path), { log, retainedKey: {} });
  assert.equal(rows, 1);
});

test("W1-T16508 a CLI preamble's stderr failure does not silence the service loop's ledger row", async () => {
  resetUnreadableKeyLogForTest();
  const keyPath = join(mkdtempSync(join(tmpdir(), "rmd-w1t16508-")), "app.pem");
  const env = { GH_APP_ID: "1", GH_APP_INSTALLATION_ID: "2", GH_APP_PRIVATE_KEY_PATH: keyPath } as NodeJS.ProcessEnv;
  const stderr: string[] = [];
  const ledger: string[] = [];
  const preamble = (step: string) => { stderr.push(step); };
  const service = (step: string) => { ledger.push(step); };
  await refreshInstallationToken({ env, log: preamble });
  await refreshInstallationToken({ env, log: preamble });
  await refreshInstallationToken({ env, log: service, retainedKey: {} });
  await refreshInstallationToken({ env, log: service, retainedKey: {} });
  assert.deepEqual(stderr, [TOKEN_REFRESH_FAILED_STEP], "the preamble logs once");
  assert.deepEqual(ledger, [TOKEN_REFRESH_FAILED_STEP], "the service loop still writes its one ledger row");
});
