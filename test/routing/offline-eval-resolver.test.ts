/**
 * W1-T11682 — the private offline evaluation is reachable only with a grant the native verifier minted, resolves
 * each input by its bound digest, checks the exact bytes before parsing, and emits digest-linked aggregates only.
 * Synthetic byte fixtures and a fake host authority injected below the production boundary; no network.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { privateOfflineEvalOptIn } from "#src/lib/field-trials-flow.js";
import { OFFLINE_EVAL_CORPUS_VERSION, OFFLINE_EVAL_INPUT_VERSION, resolvePrivateOfflineEval } from "#src/lib/offline-eval-resolver.js";
import { PRIVATE_OFFLINE_EVAL_PURPOSE, SECONDARY_USE_RECEIPT_VERSION, type BoundDigests, type HostSecondaryUse }
  from "#src/lib/secondary-use-receipt.js";

const NOW = "2026-12-30T12:00:00.000Z";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytesOf = (value: unknown) => new Uint8Array(Buffer.from(JSON.stringify(value)));

const CASES = [
  ...Array.from({ length: 6 }, (_, i) => ({ caseId: `secret-case-${i}`, model: "model-a", outcome: i < 4 ? "pass" : "fail", prompt: "raw private text" })),
  { caseId: "secret-case-x", model: "model-b", outcome: "pass", prompt: "raw private text" },
  { caseId: "not-in-corpus", model: "model-a", outcome: "pass", prompt: "raw private text" },
];
const BYTES: Record<keyof BoundDigests, Uint8Array> = {
  snapshot: bytesOf({ version: "field-trials-flow-v1", repo: "owner/private-repo" }),
  analysisInput: bytesOf({ version: OFFLINE_EVAL_INPUT_VERSION, cases: CASES }),
  corpus: bytesOf({ version: OFFLINE_EVAL_CORPUS_VERSION, caseIds: CASES.filter((c) => c.caseId !== "not-in-corpus").map((c) => c.caseId) }),
};

function synthetic(served: Partial<Record<keyof BoundDigests, Uint8Array>> = {}, bound: Partial<BoundDigests> = {}) {
  const digests: BoundDigests = { snapshot: sha(BYTES.snapshot), analysisInput: sha(BYTES.analysisInput), corpus: sha(BYTES.corpus), ...bound };
  const opened: string[] = [];
  const host: HostSecondaryUse = { state: "provisioned",
    authority: { verify: async (receipt) => ({ authenticated: true, receiptId: String(receipt.receiptId), issuer: "steward", owner: "owner",
      source: "owner/private-repo", purpose: PRIVATE_OFFLINE_EVAL_PURPOSE, boundary: { analysis: "offline", output: "aggregate-only", egress: "none" },
      revocation: { state: "active", checkedAt: NOW }, digests }) },
    resolver: { open: async ({ role, digest }) => { opened.push(`${role}:${digest}`); return served[role] ?? BYTES[role]; } } };
  const receipt = { version: SECONDARY_USE_RECEIPT_VERSION, receiptId: "rcpt-1", digests };
  return { host: () => host, readReceipt: () => receipt, opened, digests };
}

test("W1-T11682 criterion 2: trusted host authority gates parsing and emits digest-linked aggregates only", async () => {
  const fixture = synthetic();
  const outcome = await privateOfflineEvalOptIn("receipt.json", NOW, fixture);
  assert.deepEqual(outcome, { state: "evaluated", aggregate: { version: "offline-eval-aggregate-v1", digests: fixture.digests, cases: 7,
    cells: [{ model: "model-a", n: 6, pass: 4, fail: 2, suppressed: false }, { model: "model-b", n: null, pass: null, fail: null, suppressed: true }] } });
  assert.deepEqual(fixture.opened, [`snapshot:${fixture.digests.snapshot}`, `analysisInput:${fixture.digests.analysisInput}`,
    `corpus:${fixture.digests.corpus}`], "each input is resolved by its bound digest");
  const emitted = JSON.stringify(outcome);
  for (const raw of ["secret-case", "raw private text", "private-repo", "rcpt-1", "steward"]) assert.equal(emitted.includes(raw), false, raw);

  // A digest mismatch refuses before parsing: the served bytes are not even JSON, and the reason is the mismatch.
  const tampered = synthetic({ analysisInput: new Uint8Array(Buffer.from("{not json")) });
  assert.deepEqual(await privateOfflineEvalOptIn("receipt.json", NOW, tampered), { state: "refused", reason: "digest-mismatch:analysisInput" });
  assert.equal(tampered.opened.length, 2, "nothing after the mismatched input is resolved");
});

test("a grant the verifier did not mint never opens a private input", async () => {
  const fixture = synthetic();
  const forged = { receiptId: "rcpt-1", digests: fixture.digests, verifiedAt: NOW };
  const host = fixture.host();
  assert.equal(host.state, "provisioned");
  if (host.state !== "provisioned") return;
  assert.deepEqual(await resolvePrivateOfflineEval(forged, host.resolver), { state: "refused", reason: "secondary-use-grant-unverified" });
  assert.deepEqual(fixture.opened, []);
});

test("an unresolvable, unparseable or wrong-shaped private input is a named refusal", async () => {
  const garbage = new Uint8Array(Buffer.from("{not json"));
  const unresolvable = synthetic();
  const host = unresolvable.host();
  if (host.state === "provisioned") host.resolver.open = async () => { throw new Error("store sealed"); };
  assert.deepEqual(await privateOfflineEvalOptIn("receipt.json", NOW, unresolvable),
    { state: "refused", reason: "private-input-unresolvable:snapshot: store sealed" });
  const unparseable = synthetic({ corpus: garbage }, { corpus: sha(garbage) });
  const refused = await privateOfflineEvalOptIn("receipt.json", NOW, unparseable);
  assert.equal(refused.state, "refused");
  assert.match((refused as { reason: string }).reason, /^offline-eval-input-unparseable: /);
  const wrong: [string, keyof BoundDigests, Uint8Array][] = [
    ["offline-eval-snapshot-invalid", "snapshot", bytesOf([])],
    ["offline-eval-input-invalid", "analysisInput", bytesOf({ version: "other", cases: [] })],
    ["offline-eval-corpus-invalid", "corpus", bytesOf({ version: OFFLINE_EVAL_CORPUS_VERSION })],
  ];
  for (const [reason, role, bytes] of wrong) {
    assert.deepEqual(await privateOfflineEvalOptIn("receipt.json", NOW, synthetic({ [role]: bytes }, { [role]: sha(bytes) })),
      { state: "refused", reason });
  }
});
