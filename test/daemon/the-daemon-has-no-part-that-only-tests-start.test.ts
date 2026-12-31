// W1-T19775 — 12 members of DaemonDeps were read by runDaemon and set by tests only. They are gone, and a pause no longer
// names an end that nothing keeps: it ends when someone resumes it.
// @source-text-subject: which members the DaemonDeps interface declares; an interface member does not exist at run time.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import { checkSharedPause, isPaused, pauseHoldSummary, requestPause, resumeFleet, type SharedPauseGitDeps } from "#src/lib/fleet-control.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const REMOVED = ["dispatchFix", "onLifetimeCapExceeded", "checkPauseHold", "clearPauseHold", "onPauseNeedsHuman", "readFleetAccounts",
  "onFleetAccountDivergence", "onStaleReviewerNeedsHuman", "runInstall", "observedByTask", "onIndeterminate", "secondaryPlanForShadow"];

const temp = () => mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t19775-`));

test("W1-T19775: none of the 12 parts that only tests set is left in the daemon", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/daemon.ts"), "utf8");
  const body = /\nexport interface DaemonDeps[^{]*\{\n([\s\S]*?)\n\}\n/.exec(source)![1]!;
  const members = new Set([...body.matchAll(/^  (\w+)\??:/gm)].map((match) => match[1]!));
  assert.ok(members.has("checkPause") && members.has("onLifetimePressure"), "positive control: the members in use are read");
  assert.deepEqual(REMOVED.filter((name) => members.has(name)), []);
});

test("W1-T19775: a pause says that it ends only when someone resumes it, and names no end that nothing keeps", () => {
  const root = temp();
  const until = "2099-01-01T00:00:00.000Z";
  requestPause(root, "serve window", undefined, { until });
  const summary = pauseHoldSummary(root)!;
  assert.match(summary, /^reason: serve window; set by: .+; ends: only when someone resumes it$/);
  assert.equal(summary.includes(until), false);

  const message = `rmd-pause hold 7@host 2026-12-28T00:00:00.000Z\nreason: maintenance\nexpires: ${until}`;
  const deps: SharedPauseGitDeps = {
    run: (args) => args[0] === "ls-remote" ? { status: 0, stdout: `${"a".repeat(40)}\trefs/rmd-pause/hold\n` } : { status: 0, stdout: `tree deadbeef\n\n${message}\n` },
    mintAnchor: () => "a".repeat(40),
  };
  const shared = checkSharedPause(temp(), deps)!;
  assert.match(shared, /reason: maintenance.*run `rmd resume --fleet` to clear/);
  assert.equal(shared.includes(until), false);
});

test("W1-T19775: invariant:a-hold-set-by-a-person-stays — a pause outlives the end recorded for it until someone lifts it", async () => {
  const root = temp();
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  requestPause(root, "maintenance", undefined, { until: "2000-01-01T00:00:00.000Z" });
  let ticks = 0;
  const started: string[] = [];
  const summary = await runDaemon(loadPlan(plan), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => started.includes(id),
    checkPause: () => (isPaused(root) ? "PAUSE held" : undefined),
    checkStop: () => (ticks >= 8 ? "test over" : undefined),
    sleep: async () => { if (++ticks === 4) { assert.deepEqual(started, [], "held long after its recorded end"); resumeFleet(root); } },
    runOne: async (id) => { started.push(id); return { taskId: id, runId: id, merged: true, costUsd: 0, verdict: "merged" }; },
  }, { laneCount: 1, max: 1 });
  assert.deepEqual(started, ["A"], "it starts work once someone lifts the pause");
  assert.equal(summary.stopReason, "max_reached");
});
