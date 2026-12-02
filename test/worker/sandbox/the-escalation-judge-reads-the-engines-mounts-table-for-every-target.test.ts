// W1-T15775 — the escalation judge for a cross-repo sweep read `<target>/.remudero/mounts.yaml`. A target checkout such as
// remudero-ops carries no mounts table, so 370 of 374 ops escalation.judged rows from 2026-11-18 to 2026-12-02 failed
// open with "judge unavailable (runner configuration is missing: no mounts table at …/remudero-ops/.remudero/mounts.yaml)".
// Every other judge in run-task.ts reads the engine's table; this one now does too.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { buildEscalationTriageRuntime } from "#src/run-task.js";
import { judgeEscalation, type AsyncIssueGateway, type EscalateDeps, type Escalation } from "#src/lib/escalate.js";
import type { Config } from "#src/lib/config.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import type { SpawnWorkerArgs } from "#src/lib/worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const escalation: Escalation = {
  class: "BLOCKED", taskId: "PR-2371", summary: "PR needs a clarification", detail: "plan-only PR is red on ops-gate",
  options: [{ label: "re-dispatch-with-constraint", detail: "a constrained round" }, { label: "revise-spec", detail: "a task edit" }],
  recommendation: "re-dispatch-with-constraint",
} as Escalation;

function emptyTargetDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}judge-target-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function judgeFor(root: string, spawned: SpawnWorkerArgs[]) {
  const runtime = buildEscalationTriageRuntime({ root, config: { root } as Config, owner: "craigoley", repo: "remudero-ops" }, {
    readRows: () => [], seenAt: () => undefined, windowMs: () => 1,
    spawnJudge: (async (args: SpawnWorkerArgs) => {
      spawned.push(args);
      return { text: "ESCALATION_JUDGE_CATEGORY: gate\nESCALATION_JUDGE_DECISION: deliver\nESCALATION_JUDGE_REASON: the gate needs a plan repair\n" };
    }) as never,
  });
  return runtime({} as EscalateDeps<AsyncIssueGateway>).judge!;
}

test("W1-T15775 criterion 1: a target checkout without a mounts table still gets a real escalation judge verdict", async (t) => {
  const root = emptyTargetDir(t);
  assert.equal(existsSync(mountsPath(root)), false, "the target carries no mounts table, as remudero-ops does not");
  const spawned: SpawnWorkerArgs[] = [];
  const verdict = await judgeEscalation(escalation, { judge: judgeFor(root, spawned) });
  assert.equal(spawned.length, 1, "the judge was spawned instead of failing before it");
  assert.equal(verdict.decision, "deliver");
  assert.equal(verdict.reason, "the gate needs a plan repair");
  assert.doesNotMatch(verdict.reason, /judge unavailable|no mounts table/);
});

test("W1-T15775 criterion 2: the judge runs on the engine's mounts table and keeps the target as its working directory", async (t) => {
  const root = emptyTargetDir(t);
  const spawned: SpawnWorkerArgs[] = [];
  await judgeFor(root, spawned)(escalation);
  const engine = loadMounts(mountsPath(REPO_ROOT));
  const mount = engine.escalation_judge;
  assert.ok(mount, "the engine's table names an escalation_judge row");
  assert.equal(spawned[0]!.model, mount.model, "the engine table's escalation judge model");
  assert.equal(spawned[0]!.cwd, root, "the target checkout stays the judge's cwd");
});
