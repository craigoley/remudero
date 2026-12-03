// A proof check's admission rows reach its state root's ledger. A check-proof CHILD never runs `rmd`'s entry, which
// installs the shared ledger sink, so its wait, admit and not-started rows were dropped: on the host, 6 of 10 enforced proof
// checks in the first hour fell back to today's path with no row saying why.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { admitCheckProof } from "#src/lib/check-proof-admission.js";
import { loadHostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

test("check-proof admission criterion 1: a refused enforced proof check writes its not-started row to the root's ledger", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}check-proof-admission-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const outcome = await admitCheckProof(() => root, {
    policy: () => ({ ...loadHostMemoryBudgetPolicy(), classModes: { "check-proof": "enforce" } }),
    enforceHere: () => true,
    validationEstimate: () => { throw Error("no measured estimate"); },
  });
  assert.equal(outcome.kind, "not-started", JSON.stringify(outcome));
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const refused = rows.filter((row) => row.step === "memory_budget.validation_not_started");
  assert.equal(refused.length, 1, "the refusal is on the ledger, so a fallback start says why it was not held");
  assert.equal(refused[0]!.worker_class, "check-proof");
});
