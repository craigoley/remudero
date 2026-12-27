import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { MergedTypecheckPorts } from "#src/lib/merge-probe.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { branch, fixture, prUrl, runRound, taskId, typedTest, source } from "#test/helpers/fix-preflight-round.js";
import {
  cleanTypecheckPort, fixCommandHost, rungWithDefaultTypecheck, withDefaultTypecheckPort,
} from "#test/helpers/run-task-test.js";

const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Edit = (fx: ReturnType<typeof fixture>) => void;

/** One harness-commit fix round whose head moves; the caller picks the typecheck ports the rung is given (or none). */
async function round(t: TestContext, edit: Edit, ports: MergedTypecheckPorts | undefined) {
  const fx = fixture(t);
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const pushes: string[] = [];
  let turns = 0;
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: fx.start, reviewerOutcome: "ci-log" };
  const host = { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => ({}) };
  await runFixRung({
    taskId, runId: "fix-typecheck-port", task: { id: taskId, title: "repair the original check", files: [source, typedTest] },
    prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial", mount, settingsFile: join(fx.repo.dir, "settings.json"),
    config: { root: fx.repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: review,
    ...(ports === undefined ? {} : { partialRepairTypecheck: ports }),
    ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        assert.equal(turns++, 0, "unexpected worker turn");
        edit(fx);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false,
          text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(ci): repair the original check", blocks: [], stderr: "",
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        } satisfies WorkerResult;
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readRemoteBranchHead: async () => fx.remoteHead(),
      readHeadShaForProvenance: () => fx.remoteHead(),
      push: async (_dir, ref, sha, lease) => {
        fx.repo.git("push", "-q", `--force-with-lease=refs/heads/${ref}:${lease}`, "origin", `${sha}:refs/heads/${ref}`);
        pushes.push(sha!);
      },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, ...fields }), say: () => {}, account: worker => worker,
    },
  }, host);
  return { rows, pushes, start: fx.start, remoteHead: fx.remoteHead };
}

/** A typecheck port that records its calls and answers `status`; a spawn port that records every harness tsc start. */
function recordingPorts(status: number, output = "") {
  const typechecks: string[] = [];
  const spawns: string[] = [];
  const ports: MergedTypecheckPorts = {
    typecheck: async (dir) => {
      typechecks.push(dir);
      return { status, output, timedOut: false };
    },
    spawn: ((...args: unknown[]) => {
      spawns.push(String(args[0]));
      throw new Error("the harness tsc must not start");
    }) as unknown as MergedTypecheckPorts["spawn"],
  };
  return { ports, typechecks, spawns };
}

const moveHead: Edit = fx => fx.writeSource("stored", 1);

test("W1-T18230 criterion 1: a runRound typecheck stub answers the commit preflight", async t => {
  const checked: string[] = [];
  const red = "export const reviewed: string = 42;\n";
  const run = await runRound(t, [fx => fx.write(typedTest, red)], {
    typecheck: async dir => {
      checked.push(readFileSync(join(dir, typedTest), "utf8"));
      return { status: 0, output: "", timedOut: false };
    },
  });
  assert.deepEqual(checked, [red]);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.notEqual(run.remoteHead(), run.start);
  assert.equal(run.repo.git("show", `${run.remoteHead()}:${typedTest}`), red.trim());
  assert.equal(run.rows.find(row => row.step === "fix.commit_refused"), undefined);
  assert.equal(existsSync(join(run.repo.dir, "state", "slots")), false,
    "the injected answer bypasses harness tsc and its slot admission");
});

test("W1-T18230 criterion 2: a runRound without a typecheck stub still runs the harness tsc and refuses a red candidate", async t => {
  const run = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")]);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.match(String(refusal?.detail), /fix-types\.test\.ts.*TS2322/);
  assert.equal(refusal?.candidate_head_sha, run.repo.git("rev-parse", "HEAD"));
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
  assert.ok(existsSync(join(run.repo.dir, "state", "slots")), "harness tsc uses runRound's fixture slot");
});

test("W1-T16276 criterion 1: a round's commit preflight calls the injected typecheck port and starts no harness tsc", async t => {
  const rec = recordingPorts(0);
  const run = await round(t, moveHead, rec.ports);
  assert.equal(rec.typechecks.length, 1);
  assert.deepEqual(rec.spawns, []);
  assert.equal(run.rows.find(row => row.step === "fix.commit_refused"), undefined);
  assert.notEqual(run.remoteHead(), run.start);
});

test("W1-T16276 criterion 2: a failing injected typecheck port refuses the round as typecheck-red and pushes nothing", async t => {
  const rec = recordingPorts(1, "src/cli/commands/fix.ts(1,1): error TS2322: the port said so");
  const run = await round(t, moveHead, rec.ports);
  assert.ok(rec.typechecks.length >= 1);
  assert.deepEqual(rec.spawns, []);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
});

test("W1-T16276 criterion 3: the helper rung fills a clean typecheck port and keeps every other option the caller gave", async () => {
  type Options = Parameters<ReturnType<typeof rungWithDefaultTypecheck>>[0];
  const seen: Options[] = [];
  const standIn = (async (options: Options) => {
    seen.push(options);
    return {};
  }) as unknown as Parameters<typeof rungWithDefaultTypecheck>[0];
  const rung = rungWithDefaultTypecheck(standIn);
  const git = (async () => ({ status: 0, stdout: "", stderr: "" })) as unknown as MergedTypecheckPorts["git"];
  const spawn = (() => { throw new Error("unused"); }) as unknown as MergedTypecheckPorts["spawn"];
  const testSlot = { dir: "slots", slots: 1, waitBoundMs: 1 } as unknown as MergedTypecheckPorts["testSlot"];
  const given = { taskId, partialRepairTypecheck: { git, spawn, mainRef: "refs/heads/trunk", testSlot } } as unknown as Options;
  await rung(given);
  const filled = seen[0].partialRepairTypecheck;
  assert.equal(filled?.typecheck, cleanTypecheckPort);
  assert.deepEqual(await filled?.typecheck?.("dir", "modules"), { status: 0, output: "", timedOut: false });
  assert.equal(filled?.git, git);
  assert.equal(filled?.spawn, spawn);
  assert.equal(filled?.mainRef, "refs/heads/trunk");
  assert.equal(filled?.testSlot, testSlot);
  assert.equal(seen[0].taskId, taskId);
  assert.equal(seen[0], given, "the rung is handed the caller's own options object, so a later rebinding on it still reaches the rung");

  const bare = withDefaultTypecheckPort({ taskId } as unknown as Options);
  assert.equal(bare.partialRepairTypecheck?.typecheck, cleanTypecheckPort);

  const own: MergedTypecheckPorts["typecheck"] = async () => ({ status: 1, output: "own", timedOut: false });
  const owned = { taskId, partialRepairTypecheck: { typecheck: own } } as unknown as Options;
  assert.equal(withDefaultTypecheckPort(owned), owned);
  await rung(owned);
  assert.equal(seen[1].partialRepairTypecheck?.typecheck, own);
});

test("W1-T16276 criterion 4: a round given no typecheck port typechecks the candidate with the harness tsc and refuses a red one", async t => {
  const run = await round(t, fx => {
    fx.writeSource("stored", 1);
    fx.write(typedTest, "export const reviewed: string = 42;\n");
  }, undefined);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.match(String(refusal?.detail), /fix-types\.test\.ts.*TS2322/);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
});
