/**
 * W1-T18291: an ops commit the checkout has not fetched yet no longer refuses the ops filing read; one that
 * cannot be fetched is still recorded as dispatch.cost_of_delay.ops_filing_refused.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { filingDatesFromPlanHistory } from "#src/lib/dispatch-value.js";
import { planSyncGitRunnerAsync } from "#src/lib/tick-read-worker.js";
import { OPS_FILING_REFUSED_STEP, catalogFilingReader, readOpsFilingHistory, type OpsFilingPorts } from "#src/lib/dispatch-filing-catalogs.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PORTS: OpsFilingPorts = { parseFilingDates: filingDatesFromPlanHistory, gitFor: planSyncGitRunnerAsync };
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

/** An origin ops repo, a clone of it taken before its second commit, and that second commit. */
function laggingOpsSetup(t: TestContext): { clone: string; commit: string } {
  const origin = gitRepo({ scope: t, kind: "ops-origin" });
  const file = (id: string) => {
    mkdirSync(join(origin.dir, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(origin.dir, "plan", "tasks.d", `${id}-x.yaml`), `- id: ${id}\n  title: ${id}\n`);
    origin.git("add", "-A");
    origin.git("commit", "--quiet", "-m", `file ${id}`);
  };
  file("W1-T18301");
  const clone = join(ownedFixtureDir(t, "ops-clone").dir, "checkout");
  execFileSync("git", ["clone", "--quiet", origin.dir, clone], { env: ENV });
  file("W1-T18302");
  return { clone, commit: origin.git("rev-parse", "HEAD") };
}

test("W1-T18291: dispatch.cost_of_delay.ops_filing_refused no longer recurs", async (t) => {
  const { clone, commit } = laggingOpsSetup(t);
  const answer = await readOpsFilingHistory(clone, commit, PORTS);
  assert.equal(answer.kind, "ready");
  assert.ok(answer.kind === "ready" && answer.filedAtByTaskId.has("W1-T18302"), "the late commit's task is dated");
});

test("W1-T18291: the symptom is still recorded when its failure occurs", async (t) => {
  const { clone } = laggingOpsSetup(t);
  const absent = "0123456789abcdef0123456789abcdef01234567";
  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const reader = catalogFilingReader({
    ports: PORTS, log: (step, extra) => logged.push({ step, extra }),
    publicReader: () => ({ kind: "ready", snapshot: { planTreeSha: "p", filedAtByTaskId: new Map() } }),
    ops: () => ({ checkoutDir: clone, commit: absent, taskIds: new Set(["W1-T18302"]) }),
  });
  assert.deepEqual(await reader.refresh(), { kind: "refused", reasons: ["ops-commit-absent"] });
  reader({ tasks: [{ id: "W1-T18302" }] })("plan/tasks.yaml");
  assert.deepEqual(logged, [{ step: OPS_FILING_REFUSED_STEP, extra: { reasons: ["ops-commit-absent"] } }]);
});
