import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLedger } from "#src/lib/ledger.js";
import { buildMainHealthRung } from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";

async function observe(t: test.TestContext, pending: boolean) {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t19941-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.ndjson");
  const sha = "a".repeat(40);
  if (pending) appendLedger(ledgerPath, {
    run_id: "PREVIOUS", task_id: "MAIN-HEALTH", step: "main.repair.bisecting",
    first_red_sha: sha, probes: [{ sha, ref: `rmd-attribution/${sha}` }],
  });
  const logs: string[] = [];
  const pages: string[] = [];
  const fetch: GhApiFetcher = (args) => {
    const path = args[1] ?? "";
    if (path === "repos/o/r") return { default_branch: "main" };
    if (path === "repos/o/r/commits/main") return { sha };
    if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [{ name: "ci", status: "completed", conclusion: "failure" }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return { workflow_runs: [] };
    throw new Error(`unexpected API path ${path}`);
  };
  const rung = buildMainHealthRung("o", "r", {
    fetch, ledgerPath, runId: "TEST", readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: "failed check" }],
    log: (step, extra = {}) => {
      logs.push(step);
      appendLedger(ledgerPath, { run_id: "TEST", task_id: "MAIN-HEALTH", step, ...extra });
    },
    issues: { create: (title) => { pages.push(title); return "https://github.com/o/r/issues/1"; }, listOpen: () => [] },
    repair: {
      openFixPr: () => { assert.fail("unlocated failure cannot start a fix"); },
      openRevertPr: () => { assert.fail("unlocated failure cannot start a revert"); },
    },
  });
  await rung();
  await rung();
  assert.ok(!logs.includes("main.health.error"), logs.join(", "));
  return { logs, pages, rows: readLedgerLines(ledgerPath) };
}

test("W1-T19941: main.health.escalated no longer recurs", async (t) => {
  const { logs, pages } = await observe(t, true);
  assert.ok(logs.includes("main.repair.bisection_pending"));
  assert.equal(pages.length, 0);
  assert.equal(logs.filter((step) => step === "main.health.escalated").length, 0);
});

test("W1-T19941: the symptom is still recorded when its failure occurs", async (t) => {
  const { logs, pages, rows } = await observe(t, false);
  assert.ok(rows.some((row) => row.step === "main.repair.unlocated"));
  assert.equal(rows.filter((row) => row.step === "main.health.escalated").length, 1);
  assert.equal(pages.length, 1);
  assert.equal(logs.filter((step) => step === "main.health.escalated").length, 1);
});
