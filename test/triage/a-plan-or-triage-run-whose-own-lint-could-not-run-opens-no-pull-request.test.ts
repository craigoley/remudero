/**
 * W1-T16967: a plan or triage run whose own changed-task lint could not run opens no pull request.
 *
 * OBSERVED 2026-12-15, console #2873: the expand planner's lint "exited 1 with no summary" (ledger
 * plan.relint_plan_lint_unavailable 03:46:23Z), planLintRelintViolations read that as no violations,
 * the lane proposed and opened the PR at 03:47Z, and the review then withheld its PASS for the same
 * reason. Today's lint names two real grep-proof-bare-identifier blocks on that head.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { PlanLintOutcome } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";


const CLEAN_TASK = (id: string): string => [
  `- id: ${id}`,
  `  title: "a clean task the local linter accepts"`,
  "  repo: remudero",
  "  origin: architect",
  "  depends_on: []",
  "  type: implement",
  "  design: |",
  "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
  "  verify: auto",
  "  status: queued",
  "  attempts: 0",
  "  files: [test/relint-loop.test.ts]",
  "  acceptance:",
  '    - claim: "the thing holds"',
  '      proof: "unit test: test/relint-loop.test.ts"',
  "",
].join("\n");

const FEEDBACK_ID = "fb-fixture-unlinted";

/** The seed files of the lane's origin: one clean task on main, plus a feedback entry for the triage lane. */
function seedFiles(withFeedback: boolean): Record<string, string> {
  const files: Record<string, string> = {
    "plan/tasks.yaml": CLEAN_TASK("W1-T4"),
    "plan/tasks.d/.keep": "",
    "MASTER-PLAN.md": "# MASTER PLAN\n\nfixture\n",
  };
  if (withFeedback) {
    files[`plan/feedback/${FEEDBACK_ID}.yaml`] = [
      `id: ${FEEDBACK_ID}`, "ts: 2026-08-02T00:00:00.000Z", 'raw: "a fixture feedback entry"', "origin: human",
      "attachments: []", "status: new", "",
    ].join("\n");
  }
  return files;
}

async function withLane(withFeedback: boolean, body: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const home = mkdtempSync(join(tmpdir(), "rmd-t16967-home-"));
  const configRoot = mkdtempSync(join(tmpdir(), "rmd-t16967-root-"));
  const shim = ghShim([
    { when: "pr list", stdout: "[]" }, { when: "--json body", stdout: '{"body":""}' }, { when: "pr diff", stdout: "" },
  ], { kind: "t16967-gh" });
  let bare = "";
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  try {
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    writeFileSync(join(home, ".config", "remudero", "config.json"),
      JSON.stringify({ claudeBin: "/usr/bin/true", root: configRoot, installRoot: REPO_ROOT }, null, 2));
    process.env.HOME = home;
    const originUrl = execFileSync("git", ["-C", REPO_ROOT, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
    const repoName = originUrl.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/)![2];
    const repoDir = join(configRoot, "repos", repoName);
    mkdirSync(dirname(repoDir), { recursive: true });
    const { origin, clone } = originWithClone(repoDir, { seed: seedFiles(withFeedback) });
    bare = origin.dir;
    clone.git("config", "user.name", "t");
    clone.git("config", "user.email", "t@t");
    process.env.PATH = `${shim.dir}:${savedPath}`;
    await body();
    const p = join(configRoot, "state", "ledger.ndjson");
    return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  } finally {
    process.env.HOME = savedHome;
    process.env.PATH = savedPath;
    for (const d of [bare, home, configRoot, shim.dir]) if (d) rmSync(d, { recursive: true, force: true });
  }
}

function reservedFromPrompt(prompt: string): string {
  const id = /RESERVED these ids for this run: (W\d+-T\d+)/.exec(prompt)?.[1] ?? /USE EXACTLY `(W\d+-T\d+)`/.exec(prompt)?.[1];
  assert.ok(id, `the lane prompt must name its reserved id; got: ${prompt.slice(0, 240)}`);
  return id;
}

function fakeWorker(text: string): WorkerResult {
  return {
    sessionId: "T16967", costUsd: 0, numTurns: 1, text, blocks: [text], stderr: "", subtype: "success",
    isError: false, apiError: false, model: "claude-opus-5", effort: "high",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, totalCostUsd: 0,
    billingMode: "subscription", verdict: "success", qualitySuspect: false, compactionEvents: [], childEnvKeys: [],
  } as unknown as WorkerResult;
}

type Lane = "plan" | "triage";

/** Drives the real lane with an injected worker that files one CLEAN task and a scripted changed-task lint. */
async function runLane(lane: Lane, lints: (filedId: string) => PlanLintOutcome[]): Promise<{
  ledger: Array<Record<string, unknown>>; workerCalls: number; lintCalls: number;
}> {
  let workerCalls = 0;
  let lintCalls = 0;
  let filedId = "";
  const ledger = await withLane(lane === "triage", async () => {
    const opts = {
      lintPlanForReviewFn: async (): Promise<PlanLintOutcome> => {
        const script = lints(filedId);
        return script[Math.min(lintCalls++, script.length - 1)];
      },
      spawn: async (args: { cwd: string; prompt: string }) => {
        workerCalls++;
        filedId = reservedFromPrompt(args.prompt);
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${filedId}-x.yaml`), CLEAN_TASK(filedId));
        return fakeWorker(`PROPOSED: file ${filedId}`);
      },
    };
    const run = await import("#src/run-task.js");
    const done = lane === "plan"
      ? run.planCommand(["--mode=create", "a", "fixture", "brief"], opts as never)
      : run.triageCommand([FEEDBACK_ID], opts as never);
    await done.catch(() => undefined); // the push/PR steps have no network in this fixture
  });
  return { ledger, workerCalls, lintCalls };
}

const UNAVAILABLE: PlanLintOutcome = { ran: false, reason: "lint-plan exited 1 with no summary" };
const CLEAN: PlanLintOutcome = { ran: true, label: "fixture changed-task lint", checked: 1, violations: [] };

for (const [n, lane] of [[1, "plan"], [2, "triage"]] as const) {
  test(`W1-T16967 criterion ${n}: a ${lane} run whose changed-task lint cannot run, even when run again, refuses and opens no pull request`, async () => {
    const { ledger, workerCalls, lintCalls } = await runLane(lane, () => [UNAVAILABLE]);
    assert.equal(workerCalls, 1, "a lint that cannot run hands the worker nothing to redraft");
    assert.equal(lintCalls, 2, "the lint is run once more before the lane refuses");
    const refused = ledger.filter((row) => row.step === `${lane}.relint_refused`);
    assert.equal(refused.length, 1, `exactly one ${lane}.relint_refused row`);
    assert.equal(refused[0].stop, "plan-lint-unavailable");
    assert.deepEqual(refused[0].checks, ["plan-lint-unavailable"]);
    assert.deepEqual(refused[0].reasons, [UNAVAILABLE.reason, UNAVAILABLE.reason], "both lint reasons are named");
    assert.equal(ledger.filter((row) => row.step === "pr.opened").length, 0, "no pull request is opened");
  });
}

for (const lane of ["plan", "triage"] as const) {
  test(`W1-T16967 criterion 3: a ${lane} run whose lint runs on the second try is judged by that lint`, async () => {
    const clean = await runLane(lane, () => [UNAVAILABLE, CLEAN]);
    assert.equal(clean.lintCalls, 2);
    assert.equal(clean.ledger.filter((row) => row.step === `${lane}.relint_refused`).length, 0,
      "a retried lint that runs clean lets the filing proceed");

    const named = await runLane(lane, (id) => [UNAVAILABLE, { ...CLEAN, violations: [
      `${id} [grep-proof-bare-identifier] criterion 4 \`grep: delegations in lib/page-titles.ts\` uses a bare identifier`,
    ] }]);
    const refused = named.ledger.filter((row) => row.step === `${lane}.relint_refused`);
    assert.equal(refused.length, 1, "a retried lint that names a violation on a filed id refuses");
    assert.equal(refused[0].stop, "plan-lint-retried");
    assert.deepEqual(refused[0].checks, ["grep-proof-bare-identifier"]);
    assert.equal(named.ledger.filter((row) => row.step === "pr.opened").length, 0);
  });

  test(`W1-T16967 criterion 4: invariant:a-lint-that-ran-is-unchanged — a ${lane} run whose first lint runs clean is never linted again`, async () => {
    const { ledger, lintCalls, workerCalls } = await runLane(lane, () => [CLEAN]);
    assert.equal(workerCalls, 1);
    assert.equal(lintCalls, 1, "no second lint when the first one ran");
    assert.equal(ledger.filter((row) => row.step === `${lane}.relint_refused`).length, 0);
  });
}
