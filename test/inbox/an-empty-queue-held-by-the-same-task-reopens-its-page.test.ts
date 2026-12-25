// W1-T18950: an empty queue held again by the tasks the last closed page already named reopens that page.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon, type StarvationCensus } from "#src/lib/daemon.js";
import { escalateStarvation, escalateStarvationCleared } from "#src/lib/escalation-catalogue.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { appendLedger } from "#src/lib/ledger.js";
import { requestStop, stopDetail } from "#src/lib/fleet-control.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";

const FIRST = "https://github.com/o/r/issues/101";
const bucket = (ids: string[], truncated = 0) => ({ count: ids.length + truncated, ids, truncated });
const census = (blocked: string[], truncated = 0): StarvationCensus =>
  ({ circuitBroken: bucket([]), blocked: bucket(blocked, truncated), unmetDeps: bucket([]), retired: bucket([]) });

/** A ledger holding an episode the fleet paged for `blocked` and then closed. */
function closedEpisode(blocked: string[], truncated = 0): { dir: string; ledgerPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-queue-page-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const c = census(blocked, truncated);
  appendLedger(ledgerPath, { run_id: "R1", task_id: "daemon", step: "dispatch.starvation.escalated",
    circuit_broken: 0, blocked: c.blocked.count, unmet_deps: 0, circuit_broken_ids: [], blocked_ids: c.blocked.ids,
    unmet_deps_ids: [], issue_url: FIRST, delivered: true });
  appendLedger(ledgerPath, { run_id: "R1", task_id: "daemon", step: "run.start" });
  appendLedger(ledgerPath, { run_id: "R1", task_id: "daemon", step: "dispatch.starvation.cleared",
    reason: "dispatchable-task", issue_url: FIRST, delivered: true });
  return { dir, ledgerPath };
}

function gateway(reopenFails = false) {
  const calls = { created: [] as string[], reopened: [] as Array<{ url: string; comment: string }> };
  const issues = {
    create: (title: string, body: string) => { calls.created.push(`${title}\n${body}`); return "https://github.com/o/r/issues/202"; },
    reopenWithComment: (url: string, comment: string) => {
      calls.reopened.push({ url, comment });
      if (reopenFails) throw new Error("gh: issue is locked");
    },
    closeWithComment: () => {},
  };
  return { issues, calls };
}

const rows = (ledgerPath: string) => readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
const ctx = (ledgerPath: string, issues: IssueGateway, mode?: "shadow" | "live") =>
  ({ owner: "o", repo: "r", ledgerPath, runId: "R2", issues, ...(mode ? { mode } : {}) });

test("queue-page criterion 1: the same blocked task reopens the page that named it", async () => {
  const { dir, ledgerPath } = closedEpisode(["W1-T1", "W1-T2"]);
  try {
    const { issues, calls } = gateway();
    await escalateStarvation(census(["W1-T2"]), ctx(ledgerPath, issues));
    assert.deepEqual(calls.reopened.map((r) => r.url), [FIRST]);
    assert.equal(calls.created.length, 0, "no new page is opened");
    const row = rows(ledgerPath).filter((r) => r.step === "dispatch.starvation.escalated").at(-1)!;
    assert.equal(row.issue_url, FIRST);
    assert.equal(row.reopened, true);
    assert.equal(row.delivered, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("queue-page criterion 2: a newly blocked task opens a new page", async () => {
  const { dir, ledgerPath } = closedEpisode(["W1-T1"]);
  const control = closedEpisode(["W1-T1", "W1-T9"]);
  try {
    // CONTROL: the same episode's census, once it is all named, reopens; only the unnamed id below differs.
    const named = gateway();
    await escalateStarvation(census(["W1-T1", "W1-T9"]), ctx(control.ledgerPath, named.issues));
    assert.equal(named.calls.reopened.length, 1);
    const { issues, calls } = gateway();
    await escalateStarvation(census(["W1-T1", "W1-T9"]), ctx(ledgerPath, issues));
    assert.equal(calls.reopened.length, 0);
    assert.equal(calls.created.length, 1);
    const row = rows(ledgerPath).filter((r) => r.step === "dispatch.starvation.escalated").at(-1)!;
    assert.equal(row.issue_url, "https://github.com/o/r/issues/202");
    assert.equal(row.reopened, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(control.dir, { recursive: true, force: true });
  }
});

test("queue-page criterion 2: a truncated id list, on either side, counts as not named", async () => {
  for (const [prior, now] of [[census(["W1-T1"], 3), census(["W1-T1"])], [census(["W1-T1"]), census(["W1-T1"], 2)]] as const) {
    const { dir, ledgerPath } = closedEpisode(prior.blocked.ids, prior.blocked.truncated);
    try {
      const { issues, calls } = gateway();
      await escalateStarvation(now, ctx(ledgerPath, issues));
      assert.equal(calls.reopened.length, 0);
      assert.equal(calls.created.length, 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("queue-page criterion 3: a failed reopen opens a new page", async () => {
  const { dir, ledgerPath } = closedEpisode(["W1-T1"]);
  const gatewayWithoutReopen = gateway();
  delete (gatewayWithoutReopen.issues as { reopenWithComment?: unknown }).reopenWithComment;
  const { dir: dir2, ledgerPath: ledger2 } = closedEpisode(["W1-T1"]);
  try {
    const { issues, calls } = gateway(true);
    await escalateStarvation(census(["W1-T1"]), ctx(ledgerPath, issues));
    assert.equal(calls.reopened.length, 1, "the reopen was tried");
    assert.equal(calls.created.length, 1, "and the operator is told by a new page");
    const row = rows(ledgerPath).filter((r) => r.step === "dispatch.starvation.escalated").at(-1)!;
    assert.equal(row.issue_url, "https://github.com/o/r/issues/202");
    assert.equal(row.reopened, undefined);

    await escalateStarvation(census(["W1-T1"]), ctx(ledger2, gatewayWithoutReopen.issues));
    assert.equal(gatewayWithoutReopen.calls.created.length, 1, "a gateway that cannot reopen opens a new page");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("queue-page criterion 4: a shadow trial's page says that it merges nothing", async () => {
  const { dir, ledgerPath } = closedEpisode(["W1-T1"]);
  const live = closedEpisode(["W1-T1"]);
  try {
    const shadow = gateway();
    await escalateStarvation(census(["W1-T7"]), ctx(ledgerPath, shadow.issues, "shadow"));
    assert.equal(shadow.calls.created.length, 1);
    const body = shadow.calls.created[0]!;
    assert.match(body, /merges nothing/);
    assert.match(body, /pull requests waiting for a merge are expected/);
    assert.match(body, /## Recommendation\nacknowledge and wait/);

    const open = gateway();
    await escalateStarvation(census(["W1-T7"]), ctx(live.ledgerPath, open.issues, "live"));
    assert.doesNotMatch(open.calls.created[0]!, /merges nothing/);
    assert.doesNotMatch(open.calls.created[0]!, /## Recommendation\nacknowledge and wait/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(live.dir, { recursive: true, force: true });
  }
});

test("REACHABILITY, end to end: runDaemon opens the page, a task that can start closes it with the reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-queue-page-e2e-"));
  const planFile = join(dir, "tasks.yaml");
  writeFileSync(planFile, `
- id: BL
  title: a human-verified task that later merges, unblocking DEP
  repo: remudero
  type: implement
  verify: human
  depends_on: []
  status: queued
- id: DEP
  title: depends on BL until it merges
  repo: remudero
  type: implement
  depends_on: [BL]
  status: queued
`);
  try {
    const plan = loadPlan(planFile);
    const ledgerPath = join(dir, "ledger.ndjson");
    const merged = new Set<string>();
    const dispatched: string[] = [];
    const closes: Array<{ url: string; comment: string }> = [];
    let created = 0;
    let ticks = 0;
    const issues = {
      create: () => { created++; return FIRST; },
      closeWithComment: (url: string, comment: string) => { closes.push({ url, comment }); },
      reopenWithComment: () => {},
    };
    const stopped = await runDaemon(plan, {
      refreshMerged: () => (id) => merged.has(id),
      onStarvation: (c) => escalateStarvation(c, { ...ctx(ledgerPath, issues, "shadow"), runId: "R1" }),
      onStarvationCleared: (info) => escalateStarvationCleared(info, { ...ctx(ledgerPath, issues), runId: "R1" }),
      runOne: async (id) => { dispatched.push(id); return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" } as RunResult; },
      checkStop: () => {
        if (dispatched.length > 0) requestStop(dir, "dispatched once");
        else if (ticks > 20) requestStop(dir, "the episode never opened");
        return stopDetail(dir);
      },
      sleep: async () => { ticks++; if (created > 0) merged.add("BL"); },
    });
    assert.equal(stopped.stopReason, "stopped");
    assert.equal(created, 1);
    assert.deepEqual(dispatched, ["DEP"]);
    assert.deepEqual(closes.map((c) => c.url), [FIRST]);
    assert.match(closes[0]!.comment, /a dispatchable task appeared/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
