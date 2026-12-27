/**
 * W1-T15333 — a green main resolves a repair only once GitHub has answered for every pull request the repair opened. A
 * read that failed used to be skipped: the row said resolved, and the pull request stayed open with nothing left to close it.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { buildMainHealthRung, type MainRepairPr } from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HEAD = "a52dd276".padEnd(40, "0");
const RED = "769d8053".padEnd(40, "0");
const OTHER_RED = "5e1f0a00".padEnd(40, "0");
const pull = (n: number): string => `https://github.com/o/r/pull/${n}`;
const FIX = pull(1);
const REVERT = pull(2);
const OTHER_FIX = pull(3);

const repairRows = (sha: string, opened: ReadonlyArray<[step: string, url: string]>): Record<string, unknown>[] => [
  { step: "main.repair.located", offending_sha: sha, failing_checks: ["ci"] },
  { step: "main.repair.fix_dispatched", offending_sha: sha, head_sha: HEAD, run_id: "R" },
  ...opened.map(([step, pr_url]) => ({ step, offending_sha: sha, pr_url })),
];

/** A green main over `rows`. A pull request with no entry in `prs` cannot be read. */
function greenMain(t: TestContext, rows: Record<string, unknown>[], prs: Map<string, MainRepairPr>) {
  const { path: ledgerPath } = writeLedger(rows, { scope: t });
  const closed: string[] = [];
  const logged: Array<Record<string, unknown>> = [];
  let clock = Date.parse("2026-12-27T12:00:00Z");
  const fetch = ((args: string[]) => {
    const path = args[1]!;
    if (path === "repos/o/r") return { default_branch: "main" };
    if (path === "repos/o/r/commits/main") return { sha: HEAD };
    if (path.includes("/check-runs?")) return { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return { workflow_runs: [{ id: 1, name: "ci", head_sha: HEAD, status: "completed", conclusion: "success" }] };
    throw new Error(`unrouted: ${path}`);
  }) as GhApiFetcher;
  const rung = buildMainHealthRung("o", "r", {
    fetch,
    issues: { create: () => "https://github.com/o/r/issues/9", listOpen: () => [], closeWithComment: () => {} },
    ledgerPath,
    runId: "DAEMON-T15333",
    log: (step, extra) => {
      logged.push({ step, ...extra });
    },
    now: () => clock,
    readRequiredChecks: () => ["ci"],
    repair: {
      openFixPr: () => assert.fail("a green main opens no fix"),
      openRevertPr: () => assert.fail("a green main opens no revert"),
      readPr: (url) => {
        const pr = prs.get(url);
        if (!pr) throw new Error("HTTP 502");
        return pr;
      },
      closePr: (url) => {
        closed.push(url);
        prs.set(url, { state: "closed" });
      },
    },
  });
  return {
    closed,
    unread: () => logged.filter((row) => row.step === "main.repair.pr_unreadable").map((row) => row.pr_url),
    resolved: () => readLedgerLines(ledgerPath).filter((row) => row.step === "main.repair.resolved") // ledger-read-intent: live
      .map((row) => [row.offending_sha, row.closed_prs]),
    observe: async () => {
      clock += 60_000;
      await rung();
    },
  };
}

const FIX_AND_REVERT: ReadonlyArray<[string, string]> = [["main.repair.fix_opened", FIX], ["main.repair.revert_opened", REVERT]];

test("W1-T15333 an unreadable revert stays pending until a green pass can close it", async (t) => {
  const prs = new Map<string, MainRepairPr>([[FIX, { state: "closed" }]]);
  const main = greenMain(t, repairRows(RED, FIX_AND_REVERT), prs);
  await main.observe();
  assert.deepEqual([main.resolved(), main.closed], [[], []], "the revert might still be open, so nothing is resolved");

  prs.set(REVERT, { state: "open" });
  await main.observe();
  assert.deepEqual(main.closed, [REVERT], "the next green pass closes it");
  assert.deepEqual(main.resolved(), [[RED, [REVERT]]]);
});

test("W1-T15333 an unreadable fix does not prevent a different repair from closing", async (t) => {
  const prs = new Map<string, MainRepairPr>([[OTHER_FIX, { state: "open" }]]);
  const main = greenMain(t, [
    ...repairRows(RED, [["main.repair.fix_opened", FIX]]),
    ...repairRows(OTHER_RED, [["main.repair.fix_opened", OTHER_FIX]]),
  ], prs);
  await main.observe();
  assert.deepEqual(main.closed, [OTHER_FIX]);
  assert.deepEqual(main.resolved(), [[OTHER_RED, [OTHER_FIX]]], "only the repair GitHub answered for is resolved");
});

test("W1-T15333 a recovered repair is resolved once after its reads and closes succeed", async (t) => {
  const prs = new Map<string, MainRepairPr>([[FIX, { state: "open" }]]);
  const main = greenMain(t, repairRows(RED, FIX_AND_REVERT), prs);
  await main.observe();
  await main.observe();
  assert.deepEqual(main.unread(), [REVERT, REVERT], "each green pass asks again and names the failed read");
  assert.deepEqual([main.resolved(), main.closed], [[], []], "a readable fix is not closed on half an answer");

  prs.set(REVERT, { state: "open" });
  await main.observe();
  await main.observe();
  assert.deepEqual(main.closed, [FIX, REVERT]);
  assert.deepEqual(main.resolved(), [[RED, [FIX, REVERT]]], "one resolved row, and no second close");
});
