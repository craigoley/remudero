import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reviewHostedCiFileEvidence } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T12443: review.hosted_ci.unavailable no longer recurs", async t => {
  const headSha = "judged-head";
  const passedFile = "test/passed.test.ts";
  const failedFile = "test/failed.test.ts";
  const name = "coverage-shard (2/8)";
  const logFile = join(ownedFixtureDir(t, "review-hosted-ci-log").dir, "job.log");
  const timestamp = "2026-11-23T00:00:00.000Z ";
  const completed = JSON.stringify({ phase: "completed", file: passedFile });
  writeFileSync(logFile, `${timestamp}RMD-TEST-FILE-DIAGNOSTIC ${completed}\n`);
  // Model a verbose job whose proof evidence straddles the old 64 MiB limit.
  const chunk = `${timestamp}${"x".repeat(999)}\n`.repeat(1024);
  for (let i = 0; i < 65; i++) appendFileSync(logFile, chunk);
  appendFileSync(logFile, `${timestamp}✖ failing tests:\n${timestamp}test at ${failedFile}:3:1`);

  const check = { id: 12, name, status: "completed", conclusion: "success",
    details_url: "https://github.com/craigoley/remudero/actions/runs/4/job/7" };
  const rows: Record<string, unknown>[] = [];
  await withGhShim([
    { when: `/commits/${headSha}/check-runs?`, stdout: JSON.stringify({ check_runs: [check] }) },
    { when: `/commits/${headSha}/status`, stdout: '{"statuses":[]}' },
    { when: "actions/jobs/7/logs", stdoutFile: logFile },
    { when: "actions/jobs/7", stdout: JSON.stringify({ head_sha: headSha, name, conclusion: "success" }) },
  ], async () => {
    const evidence = await reviewHostedCiFileEvidence({
      owner: "craigoley", repo: "remudero", headSha,
      criteria: [passedFile, failedFile].map(file => ({ claim: file, proof: `unit test: ${file}` })),
      log: (step, extra) => rows.push({ step, ...extra }),
    });
    assert.deepEqual(evidence, new Map([[passedFile, "passed"], [failedFile, "failed"]]), JSON.stringify(rows));
    assert.deepEqual(rows, []);
  });
});

const HEAD = "unavailable-head";
const CHECK = { id: 12, name: "coverage-shard (2/8)", status: "completed", conclusion: "success",
  details_url: "https://github.com/craigoley/remudero/actions/runs/4/job/7" };
const PROOF_FILE = "test/passed.test.ts";
const ROUTES = [
  { when: `/commits/${HEAD}/check-runs?`, stdout: JSON.stringify({ check_runs: [CHECK] }) },
  { when: `/commits/${HEAD}/status`, stdout: '{"statuses":[]}' },
  { when: "actions/jobs/7/logs", stdout: `RMD-TEST-FILE-DIAGNOSTIC ${JSON.stringify({ phase: "completed", file: PROOF_FILE })}` },
  { when: "actions/jobs/7", stdout: JSON.stringify({ head_sha: HEAD, name: CHECK.name, conclusion: CHECK.conclusion }) },
];
const readEvidence = (log: (step: string, extra?: Record<string, unknown>) => void) => reviewHostedCiFileEvidence({
  owner: "craigoley", repo: "remudero", headSha: HEAD,
  criteria: [{ claim: "hosted proof", proof: `unit test: ${PROOF_FILE}` }], log,
});

test("W1-T18311: review.hosted_ci.unavailable no longer recurs", async t => {
  // The failure texts are the ledger's own, one on each of the three reads that recorded the row.
  const failures = [
    ["check listing", `*"/commits/${HEAD}/check-runs?"*`, "gh: in-process read failed to reach GitHub: UND_ERR_SOCKET other side closed"],
    ["job metadata", `*"actions/jobs/7"`, "gh: Server Error (HTTP 502)"],
    ["job log", `*"actions/jobs/7/logs"*`, 'Get "https://api.github.com/logs": net/http: TLS handshake timeout'],
  ] as const;
  for (const [read, pattern, stderr] of failures) await t.test(read, async t => {
    const marker = join(ownedFixtureDir(t, "review-hosted-ci-flake").dir, "failed-once");
    const rows: string[] = [];
    await withGhShim(ROUTES, async shim => {
      // Fail the first matching call only, then answer from the shared shim.
      const gh = join(shim.dir, "gh");
      renameSync(gh, `${gh}.routes`);
      writeFileSync(gh, `#!/bin/sh
case "$*" in ${pattern}) if mkdir '${marker}' 2>/dev/null; then echo '${stderr}' >&2; exit 1; fi ;; esac
exec '${gh}.routes' "$@"
`, { mode: 0o755 });
      assert.deepEqual(await readEvidence(step => rows.push(step)), new Map([[PROOF_FILE, "passed"]]));
      assert.deepEqual(rows, []);
    });
  });
});

test("W1-T18311: the symptom is still recorded when its failure occurs", async t => {
  // A lasting outage is retried three times; an expired log is not transient and is read once. Both are recorded.
  const failures = [
    ["lasting outage", "gh: HTTP 503: Service Unavailable", 3],
    ["expired log", "gh: Server Error (HTTP 410)", 1],
  ] as const;
  for (const [name, stderr, reads] of failures) await t.test(name, async t => {
    const ledgerPath = join(ownedFixtureDir(t, "review-hosted-ci-unavailable").dir, "ledger.ndjson");
    await withGhShim([{ when: "actions/jobs/7/logs", exit: 1, stderr }, ...ROUTES], async shim => {
      const evidence = await readEvidence((step, extra) => appendLedger(ledgerPath, {
        run_id: "hosted-ci-unavailable", task_id: "W1-T18311", step, ...extra,
      }));
      assert.equal(evidence, undefined);
      assert.equal(shim.calls().filter(call => call.includes("actions/jobs/7/logs")).length, reads);
      const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].step, "review.hosted_ci.unavailable");
      assert.equal(rows[0].head_sha, HEAD);
      assert.ok(rows[0].reason.includes(stderr), rows[0].reason);
    });
  });
});
