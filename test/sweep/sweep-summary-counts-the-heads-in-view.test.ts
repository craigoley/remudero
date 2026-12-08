// W1-T15494: sweep.summary says how many open PR heads the read plane saw, beside the head reads it made and skipped.
//
// Each count is written by a production open-PR read (the tick read producer, or a light pass's own read) and read
// back from the sweep.summary row a real `runSweep` logs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createGhCallPacer } from "#src/lib/github-transport.js";
import { headReadCountsPath, takeHeadReadCounts, type GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { loadPlan } from "#src/lib/plan.js";
import { runSweep, runSweepLightPass, type OpenPrView } from "#src/lib/sweep.js";
import {
  buildOpenPrViewsAsync, createHeadReadSweeper, createTickReadProducer, type TickReadOptions,
} from "#src/lib/tick-read-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const AT = "2026-11-25T00:00:00Z";
const sha = (n: number) => n.toString(16).padStart(40, "a");
const pull = (number: number) => ({
  number, html_url: `https://github.com/o/r/pull/${number}`, state: "open", merged_at: null, closed_at: null,
  title: `pr ${number}`, body: "", head: { ref: `run-A-${number}`, sha: sha(number) }, base: { ref: "main" },
  created_at: AT, updated_at: AT, draft: false, labels: [],
});

/** The REST answers for `open` pull requests; `down` makes the open-PR list read fail. */
function openPrAnswers(open: number[]) {
  const state = { open, down: false };
  const answer = (args: string[]): unknown => {
    const path = args.join(" ");
    if (path.includes("state=open")) {
      if (state.down) throw new Error("open PR list unavailable");
      return state.open.map(pull);
    }
    if (path.includes("/check-runs")) return { total_count: 0, check_runs: [] };
    if (path.endsWith("/status")) return { state: "pending", statuses: [] };
    if (path.includes("/actions/runs")) return { workflow_runs: [] };
    return [];
  };
  const read: GhApiFetcher = async (args) => answer(args);
  return { state, answer, read };
}

function tree(t: { after: (fn: () => void) => void }) {
  const root = makeTempDir("t15494-heads-in-view");
  const checkout = gitRepo({ kind: "t15494-heads-in-view-checkout" });
  // Any read the producer makes outside its injected transport answers here, never from GitHub.
  const shim = ghShim([{ when: "", stdout: "[]" }], { kind: "t15494-heads-in-view" });
  const path = process.env.PATH;
  process.env.PATH = `${shim.dir}:${path}`;
  t.after(() => {
    process.env.PATH = path;
    rmSync(shim.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    checkout.cleanup();
  });
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const ledgerPath = join(stateDir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "- {id: A, title: a, repo: r, type: implement, files: [src/a.ts], depends_on: [], status: queued}\n");
  return { root, stateDir, ledgerPath, planPath, checkoutRoot: checkout.dir };
}

const headReads = (open: number[]) => ({
  lsRemoteHeads: async () => new Set(open.map(sha)), recheckMs: 600_000, holdsDrainLock: () => true,
});

/** The classifier's other GitHub reads, answered here so no test waits on them. */
const viewsSeams = {
  requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [], fetchCiFailureEvidence: () => [],
  readRequiredContextsAsync: async () => ({ kind: "contexts" as const, contexts: ["ci-gate"] }),
};

/** The tick read producer the read plane runs, over `gh`. */
function tickRead(f: ReturnType<typeof tree>, gh: ReturnType<typeof openPrAnswers>) {
  const options = {
    owner: "o", repo: "r", config: { root: f.root, claudeBin: process.execPath }, ledgerPath: f.ledgerPath, checkoutRoot: f.checkoutRoot,
  } as unknown as TickReadOptions;
  const produce = createTickReadProducer(options, {
    pacer: createGhCallPacer({ minGapMs: 0 }), fetch: gh.answer, fetchAsync: gh.read, headReads: headReads(gh.state.open),
    viewsDeps: viewsSeams, issues: { create: () => assert.fail("a read opens no issue"), listOpen: () => [] },
  });
  return () => produce({ plan: loadPlan(f.planPath) });
}

/** The sweep.summary row one real sweep logs over this tree's state. */
async function summaryRow(f: ReturnType<typeof tree>): Promise<Record<string, unknown>> {
  const rows: Record<string, unknown>[] = [];
  const unused = () => assert.fail("a sweep of no pull request takes no action");
  await runSweep([], {
    ledgerPath: f.ledgerPath, runId: "t15494", arm: unused, close: unused, dispatchFix: unused, escalate: unused,
    log: (step, extra = {}) => { if (step === "sweep.summary") rows.push(extra); },
  });
  assert.equal(rows.length, 1, "positive control: the sweep logged one summary");
  return rows[0]!;
}

const headFields = (row: Record<string, unknown>) =>
  ({ made: row.head_reads_made, skipped: row.head_reads_skipped, inView: row.heads_in_view });

test("W1-T15494 criterion 1: sweep.summary carries the open PR heads the read plane saw, beside its head reads", async (t) => {
  const f = tree(t);
  const gh = openPrAnswers([1, 2, 3]);
  const read = tickRead(f, gh);

  await read();
  assert.deepEqual(headFields(await summaryRow(f)), { made: 6, skipped: 0, inView: 3 });

  // Two reads before one summary: the reads add up, the heads in view are the newest list's and never a sum.
  await read();
  gh.state.open = [1, 2];
  await read();
  assert.deepEqual(headFields(await summaryRow(f)), { made: 0, skipped: 10, inView: 2 });

  // A list that could not be read saw nothing to count: it neither writes 0 nor replaces the last view.
  await read();
  gh.state.down = true;
  await read();
  assert.equal((await summaryRow(f)).heads_in_view, 2);
  await read();
  const failed = await summaryRow(f);
  assert.equal(failed.head_reads_made, 0, "positive control: the failed read recorded its counts");
  assert.equal("heads_in_view" in failed, false);

  // A light pass's own open-PR read records the same field.
  const light = openPrAnswers([4, 5, 6, 7]);
  await buildOpenPrViewsAsync("o", "r", f.ledgerPath, {
    fetchAsync: light.read, ciGateSource: { repository: "o/r", checkoutRoot: f.checkoutRoot, isSelf: false },
    headReads: { sweeper: createHeadReadSweeper(), io: headReads(light.state.open) },
    ...viewsSeams,
  });
  assert.deepEqual(headFields(await summaryRow(f)), { made: 8, skipped: 0, inView: 4 });
});

test("W1-T15494 criterion 1: a light pass keeps the newest heads in view when a read lands between its batches", async (t) => {
  const f = tree(t);
  const gh = openPrAnswers([1, 2, 3]);
  const read = tickRead(f, gh);
  await read();

  const view = (prNumber: number, over: Partial<OpenPrView>): OpenPrView => ({
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `PR-${prNumber}`, headSha: sha(prNumber),
    headRefName: `run-PR-${prNumber}-1`, checksState: "green", reviewState: "success", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: new Date().toISOString(), ...over,
  });
  const outOfStrikes = view(2, { checksState: "red", reviewState: "pending", priorStrikes: 9,
    redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "Error: the repair is still needed" }] });
  const rows: Record<string, unknown>[] = [];
  let landed = false;
  const unused = () => assert.fail("this pass only escalates PR 2");
  await runSweepLightPass([view(1, {}), outOfStrikes], {
    ledgerPath: f.ledgerPath, runId: "t15494-light", arm: unused, close: unused, dispatchFix: unused,
    // PR 2's batch stays open on its escalation until PR 1's has taken the counts, then another open-PR read lands.
    escalate: async () => {
      const deadline = Date.now() + 120_000;
      while (existsSync(headReadCountsPath(f.stateDir))) {
        assert.ok(Date.now() < deadline, "the first batch never took the counts");
        await delay(10);
      }
      gh.state.open = [1, 2];
      await read();
      landed = true;
    },
    log: (step, extra = {}) => { if (step === "sweep.summary") rows.push(extra); },
  });

  assert.equal(landed, true, "positive control: the second read landed inside the pass");
  assert.equal(existsSync(headReadCountsPath(f.stateDir)), false, "positive control: a later batch took the second read");
  assert.equal(rows.length, 1, "one summary for the pass");
  // The head reads add up across batches (3 heads read, then 2 skipped); the view is the newest list's, never 3 + 2.
  assert.deepEqual(headFields(rows[0]!), { made: 6, skipped: 4, inView: 2 });
});

test("W1-T15494 criterion 2: no open PR writes heads_in_view 0, and an older recorded count parses without it", async (t) => {
  const f = tree(t);
  await tickRead(f, openPrAnswers([]))();
  assert.deepEqual(headFields(await summaryRow(f)), { made: 0, skipped: 0, inView: 0 });

  // The bytes the previous code kept on disk, still waiting for a summary when this code boots.
  writeFileSync(headReadCountsPath(f.stateDir), JSON.stringify({ head_reads_made: 20, head_reads_skipped: 3 }));
  assert.deepEqual(takeHeadReadCounts(f.stateDir), { head_reads_made: 20, head_reads_skipped: 3 });

  // A new read adds onto an older count and gives it the field.
  writeFileSync(headReadCountsPath(f.stateDir), JSON.stringify({ head_reads_made: 20, head_reads_skipped: 3 }));
  await tickRead(f, openPrAnswers([]))();
  assert.deepEqual(headFields(await summaryRow(f)), { made: 20, skipped: 3, inView: 0 });
});
