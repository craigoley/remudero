import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadGateRepairObservations, REPAIR_NO_EVIDENCE_FILE, type GateRepairRule } from "#src/lib/gate-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const suite = "test/enrolled-census.test.ts";
const nestedSuite = "test/nested-census.test.ts";
const changedFile = "src/census.ts";
const patch = "@@ -1 +1 @@\n-old\n+new";
const rules: GateRepairRule[] = [suite, nestedSuite].map(gate => ({
  gate, recognizer: changedFile, symbol: "census", ownFiles: [], gateRegex: null,
}));

async function readRepair(log: string) {
  const events: Array<{ step: string; reason: unknown }> = [];
  const observations = await loadGateRepairObservations(rules, {
    ghJson: async args => {
      const path = args[1] ?? "";
      if (args[0] === "repo") return { nameWithOwner: "owner/repo" };
      if (path.startsWith("repos/owner/repo/pulls?")) return [{ number: 42, base: { sha: "base" } }];
      if (path.startsWith("repos/owner/repo/pulls/42/commits?")) return [{ sha: "red" }, { sha: "green" }];
      if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [{
        id: 92, name: "ci-shard (1/8)", status: "completed",
        conclusion: path.includes("/red/") ? "failure" : "success",
        app: { slug: "github-actions" }, details_url: "https://github.com/owner/repo/actions/runs/90/job/91",
      }] };
      if (path.endsWith("/status")) return { statuses: [] };
      if (path.endsWith("/compare/red...green")) return { files: [{ filename: changedFile, patch }] };
      if (path.endsWith("/compare/base...red")) return { merge_base_commit: { sha: "base" }, files: [] };
      assert.fail(`unexpected GitHub read: ${args.join(" ")}`);
    },
    ghText: async args => {
      assert.deepEqual(args, ["run", "view", "--job", "91", "--log-failed"]);
      return log;
    },
  }, (step, extra) => events.push({ step, reason: extra?.reason }));
  return { observations, events };
}

function failedJobLog(file: string, diagnostic: string[] = []) {
  return [
    `ok 1 - ${nestedSuite}`,
    "not ok 2 - the census finds a violation",
    "  ---",
    `  location: '/home/runner/work/repo/repo/${file}:12:1'`,
    ...diagnostic,
    "  ...",
  ].map(line => `2026-11-18T19:00:00.0000000Z ${line}`).join("\n");
}

test("W1-T12427: gate.repair_evidence_unavailable no longer recurs", async () => {
  for (let inventory = 0; inventory < 2; inventory++) {
    const { observations, events } = await readRepair(failedJobLog(suite));
    assert.deepEqual(observations.map(({ pair }) => pair.gate), [suite]);
    assert.deepEqual(observations[0]?.pair.repairFiles, [changedFile]);
    assert.equal(observations[0]?.repairDiff, `diff --git a/${changedFile} b/${changedFile}\n${patch}`);
    assert.deepEqual(events, []);
  }
});

test("a non-enrolled TAP failure still has no repair evidence", async () => {
  const { observations, events } = await readRepair(failedJobLog("test/other.test.ts", [
    "  error: |",
    `    not ok 1 - ${nestedSuite}`,
    `      location: '/home/runner/work/repo/repo/${nestedSuite}:3:1'`,
  ]));
  assert.deepEqual(observations, []);
  assert.deepEqual(events, [{ step: "gate.repair_evidence_unavailable", reason: "no-enrolled-failed-suite" }]);
});

/** W1-T15729: one PR with a repaired `ci-shard (1/8)` pair; every GitHub read is counted by its kind. */
async function inventoryOnce(memo: string, gates: GateRepairRule[], job: boolean, log: string) {
  const reads: string[] = [];
  const events: Array<{ step: string; reason: unknown }> = [];
  const observations = await loadGateRepairObservations(gates, {
    ghJson: async args => {
      const path = args[1] ?? "";
      if (args[0] === "repo") return { nameWithOwner: "owner/repo" };
      if (path.startsWith("repos/owner/repo/pulls?")) return [{ number: 42, base: { sha: "base" } }];
      if (path.startsWith("repos/owner/repo/pulls/42/commits?")) return [{ sha: "red" }, { sha: "green" }];
      if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [{
        id: 92, name: "ci-shard (1/8)", status: "completed",
        conclusion: path.includes("/red/") ? "failure" : "success",
        ...(job ? { app: { slug: "github-actions" }, details_url: "https://github.com/owner/repo/actions/runs/90/job/91" } : { app: { slug: "other-ci" } }),
      }] };
      if (path.endsWith("/status")) return { statuses: [] };
      if (path.includes("/compare/")) {
        reads.push("compare");
        return path.endsWith("/compare/red...green") ? { files: [{ filename: changedFile, patch }] } : { merge_base_commit: { sha: "base" }, files: [] };
      }
      assert.fail(`unexpected GitHub read: ${args.join(" ")}`);
    },
    ghText: async () => (reads.push("job-log"), log),
  }, (step, extra) => events.push({ step, reason: extra?.reason }), memo);
  return { observations, events, reads };
}

test("W1-T15729 criterion 1: a repaired pair an earlier pass found no evidence for is not read again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15729-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const memo = join(dir, REPAIR_NO_EVIDENCE_FILE);
  const other = failedJobLog("test/other.test.ts");
  const first = await inventoryOnce(memo, rules, true, other);
  assert.deepEqual(first.reads, ["compare", "job-log"], "the first pass reads the compare and the job log");
  assert.deepEqual(first.events, [{ step: "gate.repair_evidence_unavailable", reason: "no-enrolled-failed-suite" }]);
  const second = await inventoryOnce(memo, rules, true, other);
  assert.deepEqual(second.reads, [], "the second pass reads neither the compare nor the job log");
  assert.deepEqual(second.events, [], "and ledgers the pair no second time");
  assert.deepEqual(second.observations, []);
  // A suite enrolled since is another rule set: the pair is read again under it, and now has evidence.
  const enrolled: GateRepairRule[] = [...rules, { gate: "test/other.test.ts", recognizer: changedFile, symbol: "census", ownFiles: [], gateRegex: null }];
  const third = await inventoryOnce(memo, enrolled, true, other);
  assert.deepEqual(third.observations.map(({ pair }) => pair.gate), ["test/other.test.ts"]);
});

const unrelated: GateRepairRule = { gate: "test/unrelated.test.ts", recognizer: changedFile, symbol: "census", ownFiles: [], gateRegex: null };

test("W1-T18723: gate.repair_evidence_unavailable no longer recurs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18723-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = failedJobLog("test/other.test.ts");
  for (const [job, reason] of [[true, "no-enrolled-failed-suite"], [false, "no-actions-job"]] as const) {
    const memo = join(dir, `${reason}.json`);
    const first = await inventoryOnce(memo, rules, job, log);
    assert.deepEqual(first.events, [{ step: "gate.repair_evidence_unavailable", reason }]);
    // Enrolling a suite that did not fail on this pair cannot change its answer.
    const later = await inventoryOnce(memo, [...rules, unrelated], job, log);
    assert.deepEqual(later.events, [], `${reason} is not ledgered again`);
    assert.deepEqual(later.reads, [], `${reason} is not read again`);
  }
  // Enrolling the pair's own gate does reopen it, with or without an Actions job.
  const own: GateRepairRule = { ...unrelated, gate: "ci-shard (1/8)", trigger: () => true };
  const reopened = await inventoryOnce(join(dir, "no-actions-job.json"), [...rules, own], false, log);
  assert.deepEqual(reopened.observations.map(({ pair }) => pair.gate), [own.gate]);
});

test("W1-T18723: the symptom is still recorded when its failure occurs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18723-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [job, reason] of [[true, "no-enrolled-failed-suite"], [false, "no-actions-job"]] as const) {
    const result = await inventoryOnce(join(dir, `${reason}.json`), rules, job, failedJobLog("test/other.test.ts"));
    assert.deepEqual(result.events, [{ step: "gate.repair_evidence_unavailable", reason }]);
  }
});
