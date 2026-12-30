/**
 * W1-T11682 — the public field-trials-consent-v1 is aggregate/public RELEASE consent, not data-use consent. Private
 * offline evaluation runs only on a native receipt a host authority verifies; with no host authority provisioned,
 * the production opt-in is NOT_RUN before any receipt or private input is read. Synthetic fixtures only; the fake
 * authority is injected below the production boundary (`privateOfflineEvalOptIn`'s deps), never through the CLI.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FIELD_TRIALS_CONSENT_VERSION, fieldTrialsCommand, parseFieldTrialsConsent, privateOfflineEvalOptIn } from "#src/lib/field-trials-flow.js";
import { PRIVATE_OFFLINE_EVAL_PURPOSE, probeHostSecondaryUse, SECONDARY_USE_DIGEST_RE, SECONDARY_USE_RECEIPT_VERSION, verifySecondaryUseReceipt,
  type HostSecondaryUse, type SecondaryUseAuthorityAnswer } from "#src/lib/secondary-use-receipt.js";

const NOW = "2026-12-30T12:00:00.000Z";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const DIGESTS = { snapshot: sha("s"), analysisInput: sha("a"), corpus: sha("c") };
const RECEIPT = { version: SECONDARY_USE_RECEIPT_VERSION, receiptId: "rcpt-1", digests: DIGESTS, revoked: false };
const PUBLIC_CONSENT = { version: FIELD_TRIALS_CONSENT_VERSION,
  repos: [{ repo: "owner/repo", rights: "public-benchmark", receipt: "chat-authorization" }] };

function answer(overrides: Partial<SecondaryUseAuthorityAnswer> = {}): SecondaryUseAuthorityAnswer {
  return { authenticated: true, receiptId: "rcpt-1", issuer: "steward", owner: "owner", source: "owner/repo",
    purpose: PRIVATE_OFFLINE_EVAL_PURPOSE, boundary: { analysis: "offline", output: "aggregate-only", egress: "none" },
    revocation: { state: "active", checkedAt: NOW }, digests: { ...DIGESTS }, ...overrides };
}

function fakeHost(verify: () => Promise<SecondaryUseAuthorityAnswer>) {
  const calls = { verify: 0, open: 0 };
  const host: HostSecondaryUse = { state: "provisioned",
    authority: { verify: async () => { calls.verify += 1; return verify(); } },
    resolver: { open: async () => { calls.open += 1; throw new Error("resolver must not be reached"); } } };
  return { host: () => host, calls };
}

test("W1-T11682 criterion 1: absent host authority returns NOT_RUN before private path resolution", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-secondary-use-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(probeHostSecondaryUse(), { state: "absent", reason: "secondary-use-authority-not-provisioned" });
  let reads = 0;
  const outcome = await privateOfflineEvalOptIn(join(dir, "receipt.json"), NOW, { readReceipt: () => { reads += 1; return RECEIPT; } });
  assert.deepEqual(outcome, { state: "NOT_RUN", reason: "secondary-use-authority-not-provisioned" });
  assert.equal(reads, 0, "the receipt path is never read without the host authority");
  assert.deepEqual(await verifySecondaryUseReceipt(RECEIPT, null, NOW), { state: "NOT_RUN", reason: "secondary-use-authority-absent" });

  // The CLI path: a receipt path that does not exist reads NOT_RUN (not unreadable), and nothing else runs.
  const lines: string[] = [];
  const outDir = join(dir, "out");
  const refuse = () => { throw new Error("no snapshot pass, config, ledger, token or network on the opt-in path"); };
  const code = await fieldTrialsCommand(["--offline-eval", join(dir, "missing.json"), "--out-dir", outDir], refuse,
    { nowIso: NOW, print: (line) => lines.push(line), resolveConfig: refuse, fetch: refuse, startTokenRefresh: refuse, readLedger: refuse });
  assert.equal(code, 1);
  assert.deepEqual(lines.map((line) => JSON.parse(line)),
    [{ offlineEval: { state: "NOT_RUN", reason: "secondary-use-authority-not-provisioned" } }]);
  assert.equal(existsSync(outDir), false, "the opt-in path writes nothing");
});

test("W1-T11682 criterion 3: aggregate-only public consent is refused before resolver invocation", async (t) => {
  assert.notEqual(typeof parseFieldTrialsConsent(PUBLIC_CONSENT), "string", "positive control: a valid public consent");
  const dir = mkdtempSync(join(tmpdir(), "rmd-secondary-use-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const consentPath = join(dir, "field-trials-consent-v1.json");
  writeFileSync(consentPath, JSON.stringify(PUBLIC_CONSENT));
  const { host, calls } = fakeHost(async () => answer());
  const outcome = await privateOfflineEvalOptIn(consentPath, NOW, { host });
  assert.deepEqual(outcome, { state: "refused", reason: "aggregate-public-consent-is-not-secondary-use" });
  assert.deepEqual(calls, { verify: 0, open: 0 });
});

test("an untrusted, revoked, stale, out-of-scope or unavailable authority never reaches the resolver", async () => {
  const cases: [string, () => Promise<SecondaryUseAuthorityAnswer>][] = [
    ["secondary-use-authority-unauthenticated", async () => answer({ authenticated: false })],
    ["secondary-use-authority-unauthenticated", async () => answer({ issuer: "" })],
    ["secondary-use-authority-unauthenticated", async () => answer({ receiptId: "other" })],
    ["secondary-use-revoked", async () => answer({ revocation: { state: "revoked", checkedAt: NOW } })],
    ["secondary-use-revocation-not-current", async () => answer({ revocation: { state: "active", checkedAt: "2026-12-30T11:00:00.000Z" } })],
    ["secondary-use-scope-mismatch", async () => answer({ purpose: "aggregate-public-release" })],
    ["secondary-use-scope-mismatch", async () => answer({ boundary: { analysis: "offline", output: "raw", egress: "none" } })],
    ["secondary-use-digest-binding-mismatch", async () => answer({ digests: { ...DIGESTS, corpus: sha("other") } })],
    ["secondary-use-authority-unavailable: host down", async () => { throw new Error("host down"); }],
  ];
  for (const [reason, verify] of cases) {
    const { host, calls } = fakeHost(verify);
    // The receipt claims `revoked: false`; only the authority's current revocation state counts.
    assert.deepEqual(await privateOfflineEvalOptIn("receipt.json", NOW, { host, readReceipt: () => RECEIPT }), { state: "refused", reason });
    assert.deepEqual(calls, { verify: 1, open: 0 }, reason);
  }
  assert.equal(SECONDARY_USE_DIGEST_RE.test(DIGESTS.corpus), true);
  assert.equal(SECONDARY_USE_DIGEST_RE.test(DIGESTS.corpus.toUpperCase()), false);
  const { host, calls } = fakeHost(async () => answer());
  for (const receipt of [null, [], { ...RECEIPT, version: "other" }, { ...RECEIPT, receiptId: "" }, { ...RECEIPT, digests: { ...DIGESTS, snapshot: "x" } }]) {
    assert.deepEqual(await privateOfflineEvalOptIn("receipt.json", NOW, { host, readReceipt: () => receipt }),
      { state: "refused", reason: "secondary-use-receipt-invalid" });
  }
  assert.deepEqual(calls, { verify: 0, open: 0 });
});
