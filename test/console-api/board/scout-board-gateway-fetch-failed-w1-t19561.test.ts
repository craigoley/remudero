import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

function resetPeer(t: TestContext, failures: number) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t19561-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  const calls = join(dir, "calls");
  const ghBin = join(dir, "board-gh");
  const ledger = join(dir, "ledger.ndjson");
  writeFileSync(calls, "");
  writeFileSync(ghBin, `#!/usr/bin/env node
    const fs = require("node:fs");
    const file = ${JSON.stringify(calls)};
    const count = fs.readFileSync(file, "utf8").split("\\n").filter(Boolean).length;
    fs.appendFileSync(file, process.argv.slice(2).join(" ") + "\\n");
    if (count < ${failures}) {
      console.error('Get "https://api.github.com/repos/o/r/pulls": read tcp: connection reset by peer');
      process.exit(1);
    }
    const endpoint = process.argv.find(arg => arg.includes("/pulls?")) || "";
    const rows = endpoint.includes("state=open") ? [{
      number: 1, html_url: "https://github.com/o/r/pull/1", state: "open",
      head: { ref: "run-W1-T19561-1", sha: "head" }, body: "", updated_at: "2026-12-28T00:00:00Z"
    }] : [];
    if (process.argv.includes("-i")) process.stdout.write("HTTP/1.1 200 OK\\r\\n\\r\\n");
    console.log(JSON.stringify(rows));
  `, { mode: 0o755 });
  return {
    ghBin,
    log: (step: string, fields?: Record<string, unknown>) =>
      appendLedger(ledger, { run_id: "SWEEP-test", task_id: "SWEEP", step, ...fields }),
    calls: () => readFileSync(calls, "utf8").trim().split("\n"),
    rows: (): LedgerLine[] => readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line)),
  };
}

test("W1-T19561: board_gateway.fetch_failed no longer recurs", async (t) => {
  for (const warm of [false, true]) {
    await t.test(warm ? "prewarm worker" : "synchronous read", async (t) => {
      const server = resetPeer(t, 1);
      const board = buildBatchedGithub("o", "r", { ghBin: server.ghBin, log: server.log });
      if (warm) {
        board.warm?.();
        for (let i = 0; i < 2_000 && board.readState?.() === "in_flight"; i += 1) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.equal(board.readState?.(), "ok");
      }
      assert.deepEqual(board.listOpenHeadBranches?.(), [{
        number: 1, url: "https://github.com/o/r/pull/1", state: "OPEN", title: "",
        headRefName: "run-W1-T19561-1", headRefOid: "head", body: "",
      }]);
      const calls = server.calls();
      assert.equal(calls.length, warm ? 4 : 2);
      assert.equal(calls[0], calls[1], "retry the failed page, preserving its arguments");
      assert.equal(board.readFailed?.(), false);
      assert.ok(server.rows().some(row => row.step === "board_gateway.fetch_ok"));
      assert.deepEqual(server.rows().filter(row => row.step === "board_gateway.fetch_failed"), []);
    });
  }
});

test("W1-T19561: the symptom is still recorded when its failure occurs", async (t) => {
  for (const warm of [false, true]) {
    await t.test(warm ? "prewarm worker" : "synchronous read", async (t) => {
      const server = resetPeer(t, 3);
      const board = buildBatchedGithub("o", "r", { ghBin: server.ghBin, log: server.log });
      if (warm) {
        board.warm?.();
        for (let i = 0; i < 2_000 && board.readState?.() === "in_flight"; i += 1) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      } else {
        assert.equal(board.listOpenHeadBranches?.(), null);
      }
      assert.equal(board.readState?.(), "failed");
      assert.equal(board.readFailed?.(), true);
      assert.equal(server.calls().length, warm ? 5 : 3, "persistent resets exhaust the existing retry bound");
      const failures = server.rows().filter(row => row.step === "board_gateway.fetch_failed");
      assert.equal(failures.length, 1);
      assert.equal(failures[0].channel, "open");
      assert.equal(failures[0].reason, "unknown");
      assert.match(String(failures[0].message), /connection reset by peer/);
    });
  }
});
