import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

test("W1-T19561: the symptom is still recorded when its failure occurs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t19561-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  const ghBin = join(dir, "gh");
  const calls = join(dir, "calls");
  const ledger = join(dir, "ledger.ndjson");
  writeFileSync(ghBin, `#!/usr/bin/env node
    const fs = require("node:fs");
    fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
    console.error("gh: Service Unavailable (HTTP 503)");
    process.exit(1);
  `, { mode: 0o755 });
  const board = buildBatchedGithub("o", "r", {
    ghBin,
    log: (step, fields) => appendLedger(ledger, {
      run_id: "SWEEP-test", task_id: "SWEEP", step, ...fields,
    }),
  });

  assert.equal(board.listOpenHeadBranches?.(), null);
  assert.equal(board.readFailed?.(), true);
  const attempts = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(attempts.length, 3, "persistent server failures exhaust the bounded page retries");
  assert.match(attempts[0], /^api repos\/o\/r\/pulls\?/);
  assert.ok(attempts.every((args) => args === attempts[0]));
  const rows: LedgerLine[] = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const failures = rows.filter((row) => row.step === "board_gateway.fetch_failed");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].channel, "open");
  assert.equal(failures[0].reason, "unknown");
  assert.match(String(failures[0].message), /Service Unavailable \(HTTP 503\)/);
});
