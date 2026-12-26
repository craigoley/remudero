import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const issueUrl = "https://github.com/o/r/issues/101";
const fetchFailure = "board_gateway.issue_fetch_failed";

function unavailable(): Error {
  return Object.assign(new Error("gh api failed"), {
    status: 1,
    stderr: "gh: Service Unavailable (HTTP 503)",
  });
}

test("W1-T12431: board_gateway.issue_fetch_failed no longer recurs", () => {
  const pages: string[] = [];
  const events: string[] = [];
  const board = buildBatchedGithub("o", "r", {
    exec: ([command, endpoint]) => {
      assert.equal(command, "api");
      assert.match(endpoint, /^repos\/o\/r\/issues\?/);
      const page = endpoint.match(/&page=(\d+)$/)?.[1] ?? "";
      pages.push(page);
      if (page === "1") {
        return JSON.stringify(Array.from({ length: 100 }, (_, index) => ({
          number: index + 1,
          html_url: `https://github.com/o/r/issues/${index + 1}`,
          state: "open",
        })));
      }
      if (pages.length === 2) throw unavailable();
      return JSON.stringify([{ number: 101, html_url: issueUrl, state: "closed" }]);
    },
    log: (event) => events.push(event),
  });

  assert.deepEqual(board.issueByUrl?.(issueUrl), { state: "closed", title: undefined });
  assert.deepEqual(pages, ["1", "2", "2"]);
  assert.deepEqual(board.issueByUrl?.("https://github.com/o/r/issues/1"), { state: "open", title: undefined });
  assert.equal(board.issueReadFailed?.(), false);
  assert.ok(events.includes("board_gateway.issue_fetch_ok"));
  assert.ok(!events.includes(fetchFailure));
});

test("persistent issue page errors still surface after the bounded retries", (t) => {
  t.mock.method(console, "error", () => {});
  let calls = 0;
  const failures: unknown[] = [];
  const board = buildBatchedGithub("o", "r", {
    exec: () => {
      calls += 1;
      throw unavailable();
    },
    log: (event, fields) => {
      if (event === fetchFailure) failures.push(fields);
    },
  });

  assert.equal(board.issueByUrl?.(issueUrl), null);
  assert.equal(board.issueReadFailed?.(), true);
  assert.equal(calls, 3);
  assert.deepEqual(failures, [{ reason: "unknown", message: "gh api failed" }]);
});

function issueServer(t: TestContext, failuresBeforeRecovery: number) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}issue-server-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  const ghBin = join(dir, "board-gh");
  const calls = join(dir, "calls");
  const ledger = join(dir, "ledger.ndjson");
  writeFileSync(calls, "");
  writeFileSync(ghBin, `#!/usr/bin/env node
    const fs = require("node:fs");
    const calls = ${JSON.stringify(calls)};
    const count = fs.readFileSync(calls, "utf8").trim().split("\\n").filter(Boolean).length;
    fs.appendFileSync(calls, process.argv.slice(2).join(" ") + "\\n");
    if (count < ${failuresBeforeRecovery}) {
      console.error("gh: Internal Server Error (HTTP 500)");
      process.exit(1);
    }
    console.log(JSON.stringify([{ number: 101, html_url: ${JSON.stringify(issueUrl)}, state: "closed" }]));
  `, { mode: 0o755 });
  const board = buildBatchedGithub("o", "r", {
    ghBin,
    log: (step, fields) => appendLedger(ledger, { run_id: "SWEEP-test", task_id: "SWEEP", step, ...fields }),
  });
  return {
    board,
    calls: () => readFileSync(calls, "utf8").trim().split("\n"),
    rows: (): LedgerLine[] => readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
  };
}

test("W1-T18835: board_gateway.issue_fetch_failed no longer recurs", (t) => {
  const server = issueServer(t, 1);
  assert.deepEqual(server.board.issueByUrl?.(issueUrl), { state: "closed", title: undefined });
  assert.equal(server.board.issueReadFailed?.(), false);
  const calls = server.calls();
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^api repos\/o\/r\/issues\?/);
  assert.equal(calls[0], calls[1], "the retry reads the same page");
  assert.ok(server.rows().some((row) => row.step === "board_gateway.issue_fetch_ok"));
  assert.ok(!server.rows().some((row) => row.step === fetchFailure));
});

test("W1-T18835: the symptom is still recorded when its failure occurs", (t) => {
  const server = issueServer(t, 3);
  assert.equal(server.board.issueByUrl?.(issueUrl), null);
  assert.equal(server.board.issueReadFailed?.(), true);
  assert.equal(server.calls().length, 3);
  const failures = server.rows().filter((row) => row.step === fetchFailure);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, "unknown");
  assert.match(String(failures[0].message), /Internal Server Error \(HTTP 500\)/);
});
