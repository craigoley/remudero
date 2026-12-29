import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { buildMainHealthRung } from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19941: the symptom is still recorded when its failure occurs", async (t) => {
  for (const failingCheck of ["ci", "test-slow", "coverage-ratchet"]) {
    const ledgerPath = join(ownedFixtureDir(t, "w1-t19941").dir, "ledger.ndjson");
    const sha = "a".repeat(40);
    const issueUrl = "https://github.com/o/r/issues/1";
    const pages: string[] = [];
    const rung = buildMainHealthRung("o", "r", {
      ledgerPath,
      runId: "DAEMON-W1-T19941",
      readRequiredChecks: () => [failingCheck],
      fetch: async (args) => {
        const path = args[1];
        if (path === "repos/o/r") return { default_branch: "main" };
        if (path === "repos/o/r/commits/main") return { sha };
        if (path === `repos/o/r/commits/${sha}/check-runs?per_page=100`) {
          return { check_runs: [{ name: failingCheck, status: "completed", conclusion: "failure" }] };
        }
        if (path === `repos/o/r/commits/${sha}/status`) return { statuses: [] };
        if (path?.startsWith("repos/o/r/actions/runs?")) return { workflow_runs: [] };
        throw new Error(`unrouted GitHub API request: ${args.join(" ")}`);
      },
      issues: {
        create: async (_title, body) => { pages.push(body); return issueUrl; },
        listOpen: async () => [],
        closeWithComment: async () => {},
      },
      repair: {
        openFixPr: async () => { assert.fail("no first-red merge is available to repair"); },
        openRevertPr: async () => { assert.fail("no first-red merge is available to revert"); },
      },
      log: (step, fields) => appendLedger(ledgerPath, {
        run_id: "DAEMON-W1-T19941", task_id: "DAEMON", step, ...fields,
      }),
    });

    await rung();

    const rows = readLedgerLines(ledgerPath); // ledger-read-intent: live
    assert.deepEqual(rows.filter((row) => row.step === "main.health.error"), []);
    assert.equal(rows.find((row) => row.step === "main.health.observed")?.state, "red");
    assert.equal(rows.filter((row) => row.step === "main.repair.unlocated").length, 1);
    assert.equal(pages.length, 1);
    assert.ok(pages[0]!.includes(`concluded failing on main: ${failingCheck}`));
    const escalations = rows.filter((row) => row.step === "main.health.escalated");
    assert.equal(escalations.length, 1);
    assert.deepEqual(escalations.map((row) => ({
      branch: row.branch, sha: row.sha, failing_checks: row.failing_checks, issue_url: row.issue_url,
    })), [{ branch: "main", sha, failing_checks: [failingCheck], issue_url: issueUrl }]);
  }
});
