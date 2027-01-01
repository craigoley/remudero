import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadGateRepairObservations, REPAIR_NO_EVIDENCE_FILE, type GateRepairRule } from "#src/lib/gate-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const suite = "test/previously-unenrolled.test.ts";
const rule: GateRepairRule = { gate: suite, recognizer: "src/check.ts", symbol: "check", ownFiles: [], gateRegex: null };

async function inventory(prs: number[], memo?: string, rules: GateRepairRule[] = [{ ...rule, gate: "test/citation-anchor-census.test.ts" }]) {
  const reads: string[] = [];
  const events: Array<{ step: string; extra: unknown }> = [];
  const observations = await loadGateRepairObservations(rules, {
    ghJson: async args => {
      const path = args[1] ?? "";
      if (args[0] === "repo") return { nameWithOwner: "owner/repo" };
      if (path.startsWith("repos/owner/repo/pulls?")) return prs.map(number => ({ number, base: { sha: "base" } }));
      if (/\/pulls\/\d+\/commits\?/.test(path)) return [{ sha: "red" }, { sha: "green" }];
      if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [{
        id: 92, name: "ci-shard (5/8)", status: "completed",
        conclusion: path.includes("/red/") ? "failure" : "success",
        app: { slug: "github-actions" }, details_url: "https://github.com/owner/repo/actions/runs/90/job/91",
      }] };
      if (path.endsWith("/status")) return { statuses: [] };
      if (path.includes("/compare/")) {
        reads.push(path);
        return path.endsWith("/compare/red...green")
          ? { files: [{ filename: "src/check.ts", patch: "@@ -1 +1 @@\n-old\n+new" }] }
          : { merge_base_commit: { sha: "base" }, files: [] };
      }
      assert.fail(`unexpected GitHub read: ${args.join(" ")}`);
    },
    ghText: async args => {
      assert.deepEqual(args, ["run", "view", "--job", "91", "--log-failed"]);
      reads.push("job-log");
      return `not ok 1 - ${suite}\n  ---\n  location: '/home/runner/work/repo/repo/${suite}:12:1'\n  ...`;
    },
  }, (step, extra) => events.push({ step, extra }), memo);
  return { observations, reads, events };
}

test("W1-T20554: gate.repair_evidence_unavailable no longer recurs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t20554-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const memo = join(dir, REPAIR_NO_EVIDENCE_FILE);
  const first = await inventory([25491, 25438], memo);
  assert.deepEqual(first.reads, ["repos/owner/repo/compare/red...green", "job-log"]);
  assert.equal(first.events.length, 1, "the shared pair is decided once within the pass");
  assert.deepEqual(first.observations, []);
  const later = await inventory([25491, 25438], memo);
  assert.deepEqual(later.reads, []);
  assert.deepEqual(later.events, []);
  const reopened = await inventory([25491], memo, [rule]);
  assert.deepEqual(reopened.observations.map(({ pair }) => pair.gate), [suite]);
  assert.deepEqual(reopened.events, []);
});

test("W1-T20554: the symptom is still recorded when its failure occurs", async () => {
  const result = await inventory([25491]);
  assert.deepEqual(result.events, [{ step: "gate.repair_evidence_unavailable", extra: {
    pr_number: 25491, gate: "ci-shard (5/8)", red_sha: "red", green_sha: "green",
    reason: "no-enrolled-failed-suite", evidence_state: "unknown",
  } }]);
  assert.deepEqual(result.observations, []);
});
