import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readFixScopeHistory } from "#src/lib/fix-scope-history.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// Exercise the real strict reader through the kernel directory-read failure surface.
function directoryFailure(t: TestContext, state: string, failures: number) {
  const original = fs.readdirSync;
  let attempts = 0;
  const mocked = t.mock.method(fs, "readdirSync", (...args: Parameters<typeof original>) => {
    if (args[0] === state && ++attempts <= failures) {
      throw Object.assign(new Error("temporary storage I/O failure"), { code: "EIO" });
    }
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  return () => attempts;
}

test("W1-T19507: fix-lane-stood-down-rung-scope-authority-unreadable-scope-authority-unknown-error-scope-a clears without a person", async (t) => {
  const { dir } = ownedFixtureDir(t, "scope-retry");
  const row = { task_id: "PR-14217", step: "panel.question_answered", answer: "revise-pr" };
  fs.writeFileSync(join(dir, "ledger.ndjson"), JSON.stringify(row) + "\n");
  const attempts = directoryFailure(t, dir, 1);
  assert.deepEqual(await readFixScopeHistory(join(dir, "ledger.ndjson"), 14217), [row]);
  assert.equal(attempts(), 2, "authority comes from a fresh complete corpus read");
});

test("W1-T19507: fix-lane-stood-down-rung-scope-authority-unreadable-scope-authority-unknown-error-scope-a leaves other blockers held", async (t) => {
  const { dir } = ownedFixtureDir(t, "scope-retry-malformed");
  // A torn live append can leave relevant evidence malformed even after storage recovers.
  fs.writeFileSync(join(dir, "ledger.ndjson"), '{"task_id":"PR-14217","step":"panel.question_answered",\n');
  const attempts = directoryFailure(t, dir, 1);
  await assert.rejects(readFixScopeHistory(join(dir, "ledger.ndjson"), 14217), SyntaxError);
  assert.equal(attempts(), 2);
});

test("W1-T19507: fix-lane-stood-down-rung-scope-authority-unreadable-scope-authority-unknown-error-scope-a still refuses while its cause is real", async (t) => {
  const { dir } = ownedFixtureDir(t, "scope-retry-unreadable");
  fs.writeFileSync(join(dir, "ledger.ndjson"), "");
  const attempts = directoryFailure(t, dir, Infinity);
  await assert.rejects(readFixScopeHistory(join(dir, "ledger.ndjson"), 14217), /scope authority history is incomplete/);
  assert.equal(attempts(), 2, "persistent failures stop after one retry");
});
