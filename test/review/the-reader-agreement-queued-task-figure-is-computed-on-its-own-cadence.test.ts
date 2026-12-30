import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { checkReaderAgreement, independentQueueGateway, type ReaderAgreementOptions } from "#src/lib/reader-agreement.js";
import type { GitHub } from "#src/lib/status.js";
import { ghShim } from "#test/helpers/gh-shim.js";

test("W1-T10817: on a 15-minute cadence the independent queue figure is compared", { timeout: 5 * 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t10817-cadence-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  writeFileSync(join(dir, "status.json"), JSON.stringify({ tasks: { "W1-T1": { status: "queued" } } }));
  const upstream = join(dir, "open.json");
  writeFileSync(upstream, "[]");
  const shim = ghShim([{ when: "state=open", stdoutFile: upstream }, { when: "", stdout: "[]" }]);
  const path = process.env.PATH;
  process.env.PATH = `${shim.dir}:${path ?? ""}`;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); rmSync(shim.dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const owner = "t10817-owner";
  const repo = `cadence-${process.pid}`;
  const rows: Record<string, unknown>[] = [];
  const options: ReaderAgreementOptions = {
    ledgerPath, runId: "agreement", owner, repo, openPrCount: 0,
    plan: loadPlanFromYaml(`- id: W1-T1\n  title: task\n  repo: ${repo}\n  depends_on: []\n  type: implement\n  verify: auto\n  status: queued\n`, "fixture"),
    appendLine: (_path, row) => { rows.push(row); },
  };
  assert.deepEqual(await checkReaderAgreement(options), []);
  const coldOutcome = rows.at(-1)?.queued_figure;
  const gateway = independentQueueGateway(owner, repo);
  assert.equal(gateway.warmsOffLoop?.(), true);
  const settle = async () => {
    for (let i = 0; i < 1200 && gateway.warmTelemetry?.().inFlight; i++) await delay(50);
    assert.equal(gateway.warmTelemetry?.().inFlight, false);
    assert.equal(gateway.readFailed?.(), false, gateway.readFailureReason?.());
  };
  await settle();
  // GitHub now has an owned open PR: only a subsequent settled walk can remove this task from the queue.
  writeFileSync(upstream, JSON.stringify([{ number: 1, html_url: `https://github.com/${owner}/${repo}/pull/1`,
    state: "open", title: "task", body: "Remudero-Task: W1-T1", head: { ref: "run-W1-T1-1", sha: "a".repeat(40) },
    user: { login: "rmd-bot", type: "Bot" } }]));
  for (let pass = 0; pass < 2; pass++) {
    for (let second = 0; second < 15 * 60; second += 5) {
      t.mock.timers.tick(5_000);
      await settle();
    }
    const findings = await checkReaderAgreement(options);
    await settle();
    assert.deepEqual(findings.filter(row => row.figure === "queued_task_count").map(row =>
      [row.board_value, row.independent_value]), [[1, 0]]);
    assert.equal(rows.at(-1)?.queued_figure, "compared");
  }
  assert.equal(coldOutcome, "stale-facts");
});

test("W1-T10817: the agreement row names the queue figure outcome", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t10817-outcome-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const rows: Record<string, unknown>[] = [];
  const options: ReaderAgreementOptions = { ledgerPath, runId: "agreement", owner: "o", repo: "r", openPrCount: 0,
    appendLine: (_path, row) => { rows.push(row); } };
  try {
    await checkReaderAgreement(options);
    assert.equal(rows.at(-1)?.queued_figure, "no-plan");
    options.plan = loadPlanFromYaml("[]\n", "fixture");
    await checkReaderAgreement(options);
    assert.equal(rows.at(-1)?.queued_figure, "no-status-cache");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ tasks: {} }));
    options.queueGithub = () => ({ warm() {}, factsStale: () => true }) as GitHub;
    await checkReaderAgreement(options);
    assert.equal(rows.at(-1)?.queued_figure, "stale-facts");
    options.queueGithub = () => ({ warm() {}, factsStale: () => false, readFailed: () => false }) as GitHub;
    await checkReaderAgreement(options);
    assert.equal(rows.at(-1)?.queued_figure, "compared");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
