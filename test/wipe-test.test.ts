import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_KNOWLEDGE_BUDGET_CHARS, renderMatchedLearnings, selectLearnings, type LearningEntry } from "#src/lib/learnings.js";
import type { Config } from "#src/lib/config.js";
import type { RunResult } from "#src/lib/run-result.js";
import { readLedgerLines } from "#src/lib/status.js";
import { appendLedger } from "#src/lib/ledger.js";
import { SELF_SYNC_GUARD_ENV } from "#src/lib/self-sync.js";
import { main, reapBranchesCommandAsync, runTask, wipeTestCommand } from "#src/run-task.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import {
  aggregateWipeTestPairs,
  classifyWipeTestAttemptRefs,
  computeMatchedLearningsForArm,
  computeWipeTestDelta,
  deriveWipeTestRunResult,
  ledgerWipeTestPair,
  resolveWipeTestPreflight,
  resolveWipeTestTarget,
  runWipeTestPair,
  WIPE_TEST_PAIR_STEP,
  WIPE_TEST_SANDBOX_DEFAULT,
  type LearningsInjectionDeps,
  type WipeTestPair,
  type WipeTestRunResult,
  type WipeTestPairRunDeps,
} from "#src/lib/wipe-test.js";

// W1-T86 — ratifies P12: injected learnings must be shown to help, or pruned. These
// tests are the harness's own acceptance proofs (plan/tasks.yaml's design).

function entry(id: string, fact: string): LearningEntry {
  return { id, subsystem: "testing", lifecycle: "active", files: ["src/lib/wipe-test.ts"], fact, src: "PR#1" };
}

function tmpLedgerDir(): string {
  return mkdtempSync(join(tmpdir(), "rmd-wipe-test-"));
}

// ── acceptance criterion 1: arm B masks injection, store untouched; arm A carries facts ──

test("computeMatchedLearningsForArm: arm B NEVER calls the load/select/render chain — the store is never touched — and renders zero learning blocks", async () => {
  let loadCalls = 0;
  let selectCalls = 0;
  let renderCalls = 0;
  const spyDeps: LearningsInjectionDeps = {
    loadLayeredLearningsForTaskFiles: (...args) => {
      loadCalls++;
      return { entries: [entry("e1", "a fact")] };
    },
    selectLearnings: (...args) => {
      selectCalls++;
      return { selected: [], dropped: [], matchedBy: { file: 0, symbol: 0, error: 0 } };
    },
    renderMatchedLearnings: (...args) => {
      renderCalls++;
      return "SHOULD NOT APPEAR";
    },
  };

  const result = await computeMatchedLearningsForArm(
    "B",
    { homes: { projectDir: "/nonexistent" }, taskFiles: ["src/lib/wipe-test.ts"] },
    spyDeps,
  );

  assert.equal(loadCalls, 0, "arm B must never call the store loader — masking, not deletion");
  assert.equal(selectCalls, 0, "arm B must never call the selector");
  assert.equal(renderCalls, 0, "arm B must never call the renderer");
  assert.equal(result.matchedLearnings, "", "arm B's rendered prompt text must contain zero learning blocks");
  assert.deepEqual(result.selectedIds, []);
  assert.deepEqual(result.droppedIds, []);
});

test("computeMatchedLearningsForArm: arm A carries the matched learnings via the real chain", async () => {
  const facts = [entry("e1", "fact one"), entry("e2", "fact two")];
  let loadCalls = 0;
  const spyDeps: LearningsInjectionDeps = {
    loadLayeredLearningsForTaskFiles: () => {
      loadCalls++;
      return { entries: facts };
    },
    selectLearnings: (entries) => ({ selected: entries, dropped: [], matchedBy: { file: entries.length, symbol: 0, error: 0 } }),
    renderMatchedLearnings: (selected) => selected.map((e) => `- ${e.fact}`).join("\n"),
  };

  const result = await computeMatchedLearningsForArm(
    "A",
    { homes: { projectDir: "/nonexistent" }, taskFiles: ["src/lib/wipe-test.ts"] },
    spyDeps,
  );

  assert.equal(loadCalls, 1, "arm A must read the store exactly once");
  assert.match(result.matchedLearnings, /fact one/);
  assert.match(result.matchedLearnings, /fact two/);
  assert.deepEqual(result.selectedIds, ["e1", "e2"]);
});

test("computeMatchedLearningsForArm: arm A hands back one frozen handle per selected record; a load without sources is unbound", async () => {
  const facts = [entry("e1", "fact one")];
  const result = await computeMatchedLearningsForArm(
    "A",
    { homes: { projectDir: "/nonexistent" }, taskFiles: ["src/lib/wipe-test.ts"] },
    {
      loadLayeredLearningsForTaskFiles: () => ({ entries: facts }),
      selectLearnings: (entries) => ({ selected: entries, dropped: [], matchedBy: { file: 1, symbol: 0, error: 0 } }),
      renderMatchedLearnings: () => "",
    },
  );
  assert.equal(result.selectedLearnings.length, 1);
  assert.equal(result.selectedLearnings[0].id, "e1");
  assert.equal(result.selectedLearnings[0].source, "unbound", "no store identity is invented when the loader gave none");
  assert.match(result.selectedLearnings[0].payloadRevision, /^[0-9a-f]{64}$/);
  assert.ok(Object.isFrozen(result.selectedLearnings[0]));
});

test("learning preparation consumes bounded source-change observations in delivered context", async (t) => {
  const root = tmpLedgerDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seed = gitRepo({ seedCommit: false, kind: "learning-preparation" });
  const origin = gitRepo({ bare: true, kind: "learning-preparation-origin" });
  t.after(() => { seed.cleanup(); origin.cleanup(); });
  const planPath = join(root, "tasks.yaml");
  const taskId = "TST-LEARNING-PREPARATION";
  writeFileSync(planPath, [
    `- id: ${taskId}`, "  title: learning preparation probe", "  repo: remudero",
    "  type: implement", "  verify: auto", "  risk: medium",
    "  files: [src/lib/a.ts]", "  origin: architect", "  status: queued", "",
  ].join("\n"));
  mkdirSync(join(seed.dir, "learnings"));
  mkdirSync(join(seed.dir, "src", "lib"), { recursive: true });
  writeFileSync(join(seed.dir, "learnings", "testing.yaml"), ["a", "b"].map((id) => [
    `- id: ${id}`, "  subsystem: testing", `  files: [src/lib/${id}.ts]`, "  symbols: [preparation]",
    `  fact: advisory fact ${id}`, "  src: fixture", "  cited: '2026-01-02'", "",
  ].join("\n")).join(""));
  seed.git("config", "user.name", "Source change fixture");
  seed.git("config", "user.email", "fixture@example.invalid");
  const commit = (date: string) => {
    seed.git("add", "-A");
    execFileSync("git", ["-C", seed.dir, "commit", "-qm", date], {
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  };
  writeFileSync(join(seed.dir, "src/lib/a.ts"), "old a\n");
  writeFileSync(join(seed.dir, "src/lib/b.ts"), "old b\n");
  commit("2026-01-01T12:00:00Z");
  writeFileSync(join(seed.dir, "src/lib/a.ts"), "new a\n");
  commit("2026-01-03T12:00:00Z");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"));
  execFileSync("git", ["clone", "-q", origin.dir, join(root, "repos", "remudero")]);

  let prompt = "";
  const result = await runTask(taskId, {
    config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT },
    planPath, skipGitSync: true, maskRecon: true,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    containmentExec: async (token) => ({
      transcript: `touch ../${token}.txt: Operation not permitted`,
      outsideWriteCreated: false, insideWriteCreated: true,
    }),
    isolationExec: async () => ({
      transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
      aliasCount: 0, functionCount: 0, aliasNames: "-", functionNames: "-",
    }),
    spawn: async (args): Promise<WorkerResult> => {
      prompt = args.prompt;
      return {
        sessionId: "fixture", costUsd: 0, numTurns: 1, text: "REPORT\nno PR opened\n", blocks: [], stderr: "",
        subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
        model: "sonnet", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false,
      };
    },
  });

  assert.equal(result.verdict, "no_pr");
  assert.match(prompt, /advisory fact a \(verify first: .*1 commit since last citation.*\) \[src: learnings#a\]/);
  assert.match(prompt, /advisory fact b \[src: learnings#b\]/);
  const ledger = readLedgerLines(join(root, "state", "ledger.ndjson"));
  const injected = ledger.find((row) => row.step === "learnings.injected");
  const manifest = ledger.find((row) => row.step === "prompt.manifest");
  assert.ok(injected?.source_changes);
  const observation = injected.source_changes as {
    measured: number; measuredZero: number; deliveredNotes: number; deliveredBytes: number;
  };
  assert.equal(observation.measured, 2);
  assert.equal(observation.measuredZero, 1);
  assert.equal(observation.deliveredNotes, 1);
  assert.ok(observation.deliveredBytes <= DEFAULT_KNOWLEDGE_BUDGET_CHARS);
  assert.deepEqual(manifest?.learning_source_changes, observation);
});

test("learning source-change notes preserve selection budget masking and observational authority", async (t) => {
  const repo = gitRepo({ seedCommit: false, kind: "learning-annotation-budget" });
  t.after(() => repo.cleanup());
  const fact = { ...entry("active", "évidence"), files: ["fixture.ts"], cited: "2026-01-02" };
  const excluded = { ...fact, id: "quarantined", lifecycle: "quarantined" as const };
  writeFileSync(join(repo.dir, "fixture.ts"), "source\n");
  repo.git("add", "fixture.ts");
  repo.git("config", "user.name", "Source change fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  execFileSync("git", ["-C", repo.dir, "commit", "-qm", "source"], {
    env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-03T12:00:00Z", GIT_COMMITTER_DATE: "2026-01-03T12:00:00Z" },
  });
  const facts = [fact, excluded, { ...fact, id: "runner-up", fact: "also relevant" }];
  let memoryCalls = 0;
  const deps: LearningsInjectionDeps = {
    loadLayeredLearningsForTaskFiles: () => { memoryCalls++; return { entries: facts }; },
    selectLearnings,
    renderMatchedLearnings,
  };
  const input = {
    homes: { projectDir: join(repo.dir, "learnings") },
    taskFiles: ["fixture.ts"],
    budgetChars: Buffer.byteLength(renderMatchedLearnings([fact])),
    selectionContext: { seed: 7, propensityDraws: 8 },
  };
  const source = { repoDir: repo.dir, nowMs: Date.parse("2026-01-04T00:00:00Z") };
  const baseline = await computeMatchedLearningsForArm("A", input, deps);
  const annotated = await computeMatchedLearningsForArm("A", { ...input, source }, deps);
  assert.equal(annotated.matchedLearnings, baseline.matchedLearnings);
  assert.deepEqual(annotated.selectedIds, baseline.selectedIds);
  assert.deepEqual(annotated.droppedIds, baseline.droppedIds);
  assert.deepEqual(annotated.propensity, baseline.propensity);
  assert.equal(annotated.selectedIds.includes("quarantined"), false);
  assert.equal(annotated.sourceChangeSummary?.measured, 1);
  assert.equal(annotated.sourceChangeSummary?.deliveredNotes, 0);
  assert.equal(annotated.sourceChangeSummary?.omittedNotes, 1);
  assert.equal(annotated.sourceChangeSummary?.omissionReason, "knowledge-budget");
  assert.equal(annotated.sourceChangeSummary?.deliveredBytes, Buffer.byteLength(annotated.matchedLearnings));
  assert.ok(Buffer.byteLength(annotated.matchedLearnings) <= input.budgetChars);
  const summary = JSON.stringify(annotated.sourceChangeSummary);
  for (const content of [repo.dir, "fixture.ts", "évidence"]) assert.equal(summary.includes(content), false);
  const masked = await computeMatchedLearningsForArm("B", {
    ...input, source: { ...source, readGit: () => assert.fail("masked arm read source") },
  }, deps);
  assert.equal(memoryCalls, 2);
  assert.equal(masked.matchedLearnings, "");
  assert.equal(masked.sourceChangeSummary, undefined);
});

// ── acceptance criterion 2: paired deltas are computed and ledgered ──

function runResult(over: Partial<WipeTestRunResult>): WipeTestRunResult {
  return {
    taskId: "W1-T999",
    runId: "R1",
    verdict: "merged",
    numTurns: 10,
    costUsd: 1,
    strikes: 0,
    proofExec: [],
    ...over,
  };
}

test("computeWipeTestDelta: computes turn/cost/verdict/strike deltas for one fixture pair (B minus A)", () => {
  const pair: WipeTestPair = {
    taskId: "W1-T999",
    armA: runResult({ runId: "A1", numTurns: 10, costUsd: 2, strikes: 0, verdict: "merged", proofExec: ["executed_pass", "executed_pass"] }),
    armB: runResult({ runId: "B1", numTurns: 18, costUsd: 3.5, strikes: 1, verdict: "blocked_review", proofExec: ["executed_fail", "executed_pass"] }),
  };
  const delta = computeWipeTestDelta(pair);
  assert.equal(delta.taskId, "W1-T999");
  assert.equal(delta.turnsDelta, 8, "masked run took 8 more turns than the injected baseline");
  assert.equal(delta.costDelta, 1.5);
  assert.equal(delta.strikesDelta, 1);
  assert.equal(delta.verdictA, "merged");
  assert.equal(delta.verdictB, "blocked_review");
  assert.equal(delta.verdictChanged, true, "masking flipped the verdict — direct evidence the learnings mattered");
  assert.equal(delta.proofExecPassA, 2);
  assert.equal(delta.proofExecPassB, 1);
});

test("computeWipeTestDelta: an unchanged verdict across arms reports verdictChanged=false", () => {
  const pair: WipeTestPair = {
    taskId: "W1-T999",
    armA: runResult({ verdict: "merged" }),
    armB: runResult({ verdict: "merged" }),
  };
  assert.equal(computeWipeTestDelta(pair).verdictChanged, false);
});

test("ledgerWipeTestPair: writes exactly one wipetest.pair ledger line carrying the turn/cost/verdict deltas", () => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const pair: WipeTestPair = {
      taskId: "W1-T999",
      armA: runResult({ runId: "A1", numTurns: 10, costUsd: 2, verdict: "merged" }),
      armB: runResult({ runId: "B1", numTurns: 20, costUsd: 4, verdict: "merged" }),
    };
    const delta = ledgerWipeTestPair(ledgerPath, "WIPETEST-1", pair);
    assert.equal(delta.turnsDelta, 10);

    const lines = readLedgerLines(ledgerPath);
    const pairLines = lines.filter((l) => l.step === WIPE_TEST_PAIR_STEP);
    assert.equal(pairLines.length, 1, "exactly one wipetest.pair line for one pair");
    const line = pairLines[0];
    assert.equal(line.task_id, "W1-T999");
    assert.equal(line.turns_delta, 10);
    assert.equal(line.cost_delta, 2);
    assert.equal(line.verdict_a, "merged");
    assert.equal(line.verdict_b, "merged");
    assert.equal(line.verdict_changed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── acceptance criteria 2/3/4: the LEDGER-TIME BACKSTOP (design note (ii)) — a pair whose
// two arms BOTH did zero work is never written, whatever produced it; a pair where either
// arm did real work is ledgered exactly as before. ──

test("ledgerWipeTestPair: a pair where NEITHER arm did any work (e.g. both refused task_already_merged) writes NO wipetest.pair line, and the ledger is left BYTE-UNCHANGED", () => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    // Seed the ledger with unrelated content first, so "byte-unchanged" is a real assertion,
    // not just "the file happens to still be empty".
    writeFileSync(ledgerPath, '{"step":"unrelated.line"}\n', "utf8");
    const before = readFileSync(ledgerPath, "utf8");

    const nullPair: WipeTestPair = {
      taskId: "W1-T999",
      armA: runResult({ runId: "A1", numTurns: 0, costUsd: 0, verdict: "task_already_merged" }),
      armB: runResult({ runId: "B1", numTurns: 0, costUsd: 0, verdict: "task_already_merged" }),
    };
    // Still returns the (pure, computed) delta for the caller's own reporting.
    const delta = ledgerWipeTestPair(ledgerPath, "WIPETEST-NULL", nullPair);
    assert.equal(delta.turnsDelta, 0);

    const after = readFileSync(ledgerPath, "utf8");
    assert.equal(after, before, "a null pair must perform NO ledger write at all");

    const pairLines = readLedgerLines(ledgerPath).filter((l) => l.step === WIPE_TEST_PAIR_STEP);
    assert.equal(pairLines.length, 0, "no wipetest.pair line for a pair neither arm measured");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledgerWipeTestPair: a pair where arm A did work (nonzero turns) but arm B reports zero is STILL ledgered exactly as before", () => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const pair: WipeTestPair = {
      taskId: "W1-T999",
      armA: runResult({ runId: "A1", numTurns: 10, costUsd: 2, verdict: "merged" }),
      armB: runResult({ runId: "B1", numTurns: 0, costUsd: 0, verdict: "blocked_review" }),
    };
    ledgerWipeTestPair(ledgerPath, "WIPETEST-PARTIAL", pair);
    const pairLines = readLedgerLines(ledgerPath).filter((l) => l.step === WIPE_TEST_PAIR_STEP);
    assert.equal(pairLines.length, 1, "either arm doing work is a real measurement, ledgered normally");
    assert.equal(pairLines[0].turns_delta, -10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── acceptance criterion 1: the PRE-FLIGHT REFUSAL (design note (i)) — a subject the
// dispatch guard would refuse is refused BEFORE either arm spawns, naming that reason. ──

test("resolveWipeTestPreflight: not merged is ok, no refusal", () => {
  const result = resolveWipeTestPreflight("W1-T86", { merged: false });
  assert.deepEqual(result, { ok: true });
});

test("resolveWipeTestPreflight: merged is refused, naming the task id and the merged PR url", () => {
  const result = resolveWipeTestPreflight("W1-T86", { merged: true, prUrl: "https://github.com/acme/remudero-sandbox/pull/9" });
  assert.ok("error" in result);
  const err = (result as { error: string }).error;
  assert.match(err, /W1-T86/, "the refusal names the subject");
  assert.match(err, /already merged/);
  assert.match(err, /https:\/\/github\.com\/acme\/remudero-sandbox\/pull\/9/, "the refusal names the merged PR");
});

test("resolveWipeTestPreflight: merged with no known PR url still refuses, naming the task id", () => {
  const result = resolveWipeTestPreflight("W1-T86", { merged: true });
  assert.ok("error" in result);
  assert.match((result as { error: string }).error, /W1-T86/);
});

test("aggregateWipeTestPairs: aggregates two seeded pairs correctly (avg deltas + verdict-changed count/rate)", () => {
  const pairs: WipeTestPair[] = [
    {
      taskId: "W1-T1",
      armA: runResult({ runId: "A1", numTurns: 10, costUsd: 2, strikes: 0, verdict: "merged" }),
      armB: runResult({ runId: "B1", numTurns: 20, costUsd: 4, strikes: 1, verdict: "merged" }),
    },
    {
      taskId: "W1-T2",
      armA: runResult({ runId: "A2", numTurns: 12, costUsd: 3, strikes: 0, verdict: "merged" }),
      armB: runResult({ runId: "B2", numTurns: 12, costUsd: 3, strikes: 0, verdict: "blocked_review" }),
    },
  ];
  const agg = aggregateWipeTestPairs(pairs);
  assert.equal(agg.pairs, 2);
  // pair 1: turnsDelta=10, costDelta=2, strikesDelta=1; pair 2: turnsDelta=0, costDelta=0, strikesDelta=0
  assert.equal(agg.avgTurnsDelta, 5);
  assert.equal(agg.avgCostDelta, 1);
  assert.equal(agg.avgStrikesDelta, 0.5);
  assert.equal(agg.verdictChangedCount, 1, "only pair 2 flipped verdict");
  assert.equal(agg.verdictChangedRate, 0.5);
});

test("aggregateWipeTestPairs: zero pairs is a well-defined empty aggregate, never NaN", () => {
  const agg = aggregateWipeTestPairs([]);
  assert.equal(agg.pairs, 0);
  assert.equal(agg.avgTurnsDelta, 0);
  assert.equal(agg.avgCostDelta, 0);
  assert.equal(agg.avgStrikesDelta, 0);
  assert.equal(agg.verdictChangedCount, 0);
  assert.equal(agg.verdictChangedRate, 0);
});

// ── acceptance criterion 3: the harness refuses non-sandbox targets by default ──

test("resolveWipeTestTarget: no --repo defaults to the sandbox, no refusal", () => {
  const resolved = resolveWipeTestTarget([]);
  assert.ok("target" in resolved);
  assert.equal((resolved as { target: { repo: string } }).target.repo, WIPE_TEST_SANDBOX_DEFAULT);
});

test("resolveWipeTestTarget: target=remudero (primary repo) without --allow-non-sandbox is REFUSED, naming the sandbox default", () => {
  const resolved = resolveWipeTestTarget(["--repo", "remudero"]);
  assert.ok("error" in resolved, "a non-sandbox target must be refused by default");
  const err = (resolved as { error: string }).error;
  assert.match(err, /remudero-sandbox/, "the refusal must name the sandbox default so the operator knows the fix");
  assert.match(err, /remudero/);
});

test("resolveWipeTestTarget: --repo remudero --allow-non-sandbox is honored (explicit override)", () => {
  const resolved = resolveWipeTestTarget(["--repo", "remudero", "--allow-non-sandbox"]);
  assert.ok("target" in resolved);
  assert.equal((resolved as { target: { repo: string } }).target.repo, "remudero");
});

test("resolveWipeTestTarget: an explicit --repo naming the sandbox itself is never refused", () => {
  const resolved = resolveWipeTestTarget(["--repo", WIPE_TEST_SANDBOX_DEFAULT]);
  assert.ok("target" in resolved);
});

// ── deriveWipeTestRunResult: turn a real RunResult + the ledger into the richer shape
// computeWipeTestDelta needs — best-effort glue the CLI path uses (module doc above). ──

function realRunResult(over: Partial<RunResult>): RunResult {
  return {
    taskId: "W1-T86",
    runId: "R-DERIVE",
    merged: true,
    costUsd: 1.25,
    verdict: "merged",
    ...over,
  };
}

function armStatusDeps(root: string, source: string, runTaskFn: WipeTestPairRunDeps["runTaskFn"]): WipeTestPairRunDeps {
  return {
    config: { root, claudeBin: "/bin/true" }, repoRoot: source, owner: "acme",
    selfRepo: WIPE_TEST_SANDBOX_DEFAULT, runTaskFn, runId: "WIPETEST-status", pairIndex: 0,
    ledgerPath: join(root, "ledger.ndjson"), resolveMergedState: () => ({ merged: false }),
  };
}

test("W1-T18180 criterion 1: each measured arm ledgers a source-before row and a worktree-provisioned row", async (t) => {
  const root = tmpLedgerDir();
  const source = join(root, "repos", WIPE_TEST_SANDBOX_DEFAULT);
  const { origin, clone } = originWithClone(source);
  t.after(() => { rmSync(root, { recursive: true, force: true }); origin.cleanup(); });
  mkdirSync(join(source, "plan"));
  writeFileSync(join(source, "plan", "tasks.yaml"), "[]\n");
  clone.git("add", "plan/tasks.yaml");
  clone.git("commit", "-qm", "seed sandbox plan");
  clone.git("push", "-q", "origin", "main");
  const ledgerPath = join(root, "ledger.ndjson");
  const head = clone.git("rev-parse", "HEAD");
  const subject = { id: "wt-sbx-18180", files: ["src/a.ts"] };
  const worktrees: string[] = [];
  const deps = armStatusDeps(root, REPO_ROOT, async (taskId, opts) => {
    const arm = opts.maskLearnings ? "B" : "A";
    const rows = readLedgerLines(ledgerPath).filter((row) => row.step === "wipetest.arm_git_status");
    assert.equal(rows.at(-1)?.phase, "source_before");
    return runTask(taskId, {
      ...opts, config: { ...opts.config!, installRoot: REPO_ROOT }, owner: "acme", maskRecon: true,
      github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
      containmentExec: async (token) => ({
        transcript: `touch ../${token}.txt: Operation not permitted`,
        outsideWriteCreated: false, insideWriteCreated: true,
      }),
      isolationExec: async () => ({
        transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
        aliasCount: 0, functionCount: 0, aliasNames: "-", functionNames: "-",
      }),
      spawn: async (args): Promise<WorkerResult> => {
        const provisioned = readLedgerLines(ledgerPath).filter((row) => row.step === "wipetest.arm_git_status").at(-1)!;
        assert.equal(provisioned.phase, "worktree_provisioned", "real worktree add snapshots before the worker spawns");
        assert.deepEqual(provisioned.entries, []);
        assert.equal(provisioned.checkout_path, args.cwd);
        worktrees.push(args.cwd);
        writeFileSync(join(args.cwd, ".worker-output"), arm);
        if (arm === "A") writeFileSync(join(source, ".between-arms"), "arm A changed source\n");
        return {
          sessionId: `fixture-${arm}`, costUsd: 0, numTurns: 1, text: "REPORT\nno PR opened\n", blocks: [], stderr: "",
          subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        };
      },
    });
  });
  deps.selfRepo = "remudero";
  // Sandbox preparation is unrelated to the read; the source and arm trees are real Git checkouts.
  deps.execFileSyncFn = (() => Buffer.from("")) as unknown as typeof execFileSync;
  const result = await runWipeTestPair(subject, "learnings", deps);
  assert.equal(result.status, "measured");
  assert.equal(worktrees.length, 2);
  assert.notEqual(worktrees[0], worktrees[1]);
  const rows = readLedgerLines(ledgerPath).filter((row) => row.step === "wipetest.arm_git_status");
  assert.deepEqual(rows.map((row) => [row.arm, row.phase, row.checkout_path]), [
    ["A", "source_before", source], ["A", "worktree_provisioned", worktrees[0]], ["A", "arm_finished", worktrees[0]],
    ["B", "source_before", source], ["B", "worktree_provisioned", worktrees[1]], ["B", "arm_finished", worktrees[1]],
  ]);
  for (const row of rows) {
    assert.equal(row.run_id, "WIPETEST-status");
    assert.equal(row.task_id, subject.id);
    if (row.phase === "arm_finished") {
      assert.equal(row.status, "absent", "runTask retires a no-PR arm before returning");
      assert.match(String(row.reason), /checkout does not exist/);
      assert.equal(Object.hasOwn(row, "entries"), false);
    } else {
      assert.equal(row.status, "read");
      assert.equal(row.head_sha, head);
    }
  }
  assert.deepEqual(rows[0].entries, [`?? plan/tasks.d/${subject.id}.yaml`]);
  assert.deepEqual(rows[3].entries, ["?? .between-arms", `?? plan/tasks.d/${subject.id}.yaml`]);
});

test("W1-T18180 criterion 2: a failing git status read is ledgered unreadable and never empty", async (t) => {
  const root = tmpLedgerDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deps = armStatusDeps(root, root, async (taskId, opts) => {
    opts.onArmWorktreeProvisioned!(root);
    return realRunResult({ taskId });
  });
  deps.gitStatusFn = () => { throw new Error("git status: permission denied"); };
  assert.equal((await runWipeTestPair({ id: "wt-status" }, "learnings", deps)).status, "measured");
  const rows = readLedgerLines(deps.ledgerPath!).filter((row) => row.step === "wipetest.arm_git_status");
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.status, "unreadable");
    assert.match(String(row.reason), /git status: permission denied/);
    assert.equal(Object.hasOwn(row, "entries"), false);
    assert.equal(Object.hasOwn(row, "total_entries"), false);
    assert.equal(row.head_sha, null);
  }
  // The real default also reports a non-repository as unreadable, rather than clean.
  delete deps.gitStatusFn;
  deps.ledgerPath = join(root, "default-ledger.ndjson");
  await runWipeTestPair({ id: "wt-status" }, "learnings", deps);
  const actual = readLedgerLines(deps.ledgerPath).filter((row) => row.step === "wipetest.arm_git_status");
  assert.equal(actual.length, 6);
  for (const row of actual) {
    assert.equal(row.status, "unreadable");
    assert.ok(row.reason);
    assert.equal(Object.hasOwn(row, "entries"), false);
  }
});

test("W1-T18180 criterion 3: an untracked dotfile is named individually in the status row", async (t) => {
  const root = tmpLedgerDir();
  const source = gitRepo();
  t.after(() => { rmSync(root, { recursive: true, force: true }); source.cleanup(); });
  mkdirSync(join(source.dir, "untracked"));
  writeFileSync(join(source.dir, "untracked", ".dotfile"), "hidden\n");
  for (let i = 0; i < 201; i++) writeFileSync(join(source.dir, "untracked", `file-${i}`), "entry\n");
  const indexBefore = readFileSync(join(source.dir, ".git", "index"));
  const deps = armStatusDeps(root, source.dir, async (taskId, opts) => {
    opts.onArmWorktreeProvisioned!(source.dir);
    return realRunResult({ taskId });
  });
  await runWipeTestPair({ id: "wt-status" }, "learnings", deps);
  const rows = readLedgerLines(deps.ledgerPath!).filter((row) => row.step === "wipetest.arm_git_status");
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.status, "read");
    assert.equal(row.head_sha, source.git("rev-parse", "HEAD"));
    assert.equal(row.checkout_path, source.dir, "self target reads deps.repoRoot");
    assert.equal(row.total_entries, 202);
    assert.equal((row.entries as string[]).length, 200);
    assert.equal((row.entries as string[])[0], "?? untracked/.dotfile");
    assert.equal((row.entries as string[]).includes("?? untracked/"), false);
  }
  assert.deepEqual(readFileSync(join(source.dir, ".git", "index")), indexBefore, "status does not refresh the index");
});

test("W1-T18180 criterion 4: a removed arm worktree is ledgered absent with a reason", async (t) => {
  const root = tmpLedgerDir();
  const source = gitRepo();
  t.after(() => { rmSync(root, { recursive: true, force: true }); source.cleanup(); });
  const deps = armStatusDeps(root, source.dir, async (taskId, opts) => {
    const arm = opts.maskLearnings ? "B" : "A";
    const path = join(root, arm);
    source.addWorktree(path, `arm-${arm}`);
    opts.onArmWorktreeProvisioned!(path);
    source.git("worktree", "remove", path);
    if (arm === "B") throw new Error("arm failed after retirement");
    return realRunResult({ taskId });
  });
  await assert.rejects(runWipeTestPair({ id: "wt-status" }, "learnings", deps), /arm failed after retirement/);
  const rows = readLedgerLines(deps.ledgerPath!).filter((row) => row.step === "wipetest.arm_git_status");
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.filter((row) => row.phase === "worktree_provisioned").map((row) => row.status), ["read", "read"]);
  const finished = rows.filter((row) => row.phase === "arm_finished");
  assert.deepEqual(finished.map((row) => row.checkout_path), [join(root, "A"), join(root, "B")]);
  for (const row of finished) {
    assert.equal(row.status, "absent");
    assert.match(String(row.reason), /checkout does not exist/);
    assert.equal(Object.hasOwn(row, "entries"), false);
    assert.equal(Object.hasOwn(row, "total_entries"), false);
    assert.equal(row.head_sha, null);
  }
});

test("W1-T18180 criterion 5: the pair row is unchanged by the added status rows", async (t) => {
  const root = tmpLedgerDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raw = [realRunResult({ runId: "A", costUsd: 2 }), realRunResult({ runId: "B", costUsd: 5, verdict: "blocked_ci" })];
  const deps = armStatusDeps(root, root, async (_taskId, opts) => {
    const n = opts.maskLearnings ? 1 : 0;
    opts.onArmWorktreeProvisioned!(root);
    appendLedger(deps.ledgerPath!, { run_id: raw[n].runId, task_id: raw[n].taskId, step: "implement.done", num_turns: n + 2 });
    return raw[n];
  });
  deps.gitStatusFn = () => ({ headSha: "abc", entries: ["?? .dirty"] });
  const result = await runWipeTestPair({ id: raw[0].taskId }, "learnings", deps);
  assert.equal(result.status, "measured");
  if (result.status !== "measured") return;
  const lines = readLedgerLines(deps.ledgerPath!);
  assert.equal(lines.filter((row) => row.step === "wipetest.arm_git_status").length, 6);
  const metrics = lines.filter((row) => row.step === "implement.done");
  const pair = { taskId: raw[0].taskId, factor: "learnings" as const,
    armA: deriveWipeTestRunResult(raw[0], metrics), armB: deriveWipeTestRunResult(raw[1], metrics) };
  const expectedPath = join(root, "expected.ndjson");
  const expectedDelta = ledgerWipeTestPair(expectedPath, "WIPETEST-status", pair);
  const { ts: actualTs, ...actualRow } = lines.find((row) => row.step === WIPE_TEST_PAIR_STEP)!;
  const { ts: expectedTs, ...expectedRow } = readLedgerLines(expectedPath)[0];
  assert.deepEqual(result.pair, pair);
  assert.deepEqual(result.delta, expectedDelta);
  assert.deepEqual(actualRow, expectedRow);
});

test("W1-T20542 criterion 1: resolveWipeTestArmOrder is not exported", async () => {
  const wipeTest = await import("#src/lib/wipe-test.js");
  assert.equal(Object.hasOwn(wipeTest, "resolveWipeTestArmOrder"), false);
});

test("W1-T20725 criterion 1: the restored dispatch order with an injected pair index is unchanged for indexes 0 through 7", async (t) => {
  const root = tmpLedgerDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let pairIndex = 0; pairIndex < 8; pairIndex++) {
    const dispatched: string[] = [];
    const deps = armStatusDeps(root, root, async (taskId, opts) => {
      dispatched.push(opts.maskLearnings ? "B" : "A");
      opts.onArmWorktreeProvisioned!(root);
      return realRunResult({ taskId });
    });
    deps.pairIndex = pairIndex;
    deps.runId = `WIPETEST-injected-order-${pairIndex}`;
    deps.gitStatusFn = () => ({ headSha: "abc", entries: [] });
    assert.equal((await runWipeTestPair({ id: "wt-status" }, "learnings", deps)).status, "measured");
    const expected = pairIndex % 2 === 0 ? ["A", "B"] : ["B", "A"];
    assert.deepEqual(dispatched, expected);
    const rows = readLedgerLines(deps.ledgerPath!).filter(
      (row) => row.run_id === deps.runId && row.step === "wipetest.arm_git_status",
    );
    assert.equal(rows.length, 6);
    assert.deepEqual(rows.map((row) => row.arm), expected.flatMap((arm) => [arm, arm, arm]));
  }
});

test("W1-T20725 criterion 2: the production path derives the pair index from the ledger and alternates arm order", async (t) => {
  const root = tmpLedgerDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let pairIndex = 0; pairIndex < 8; pairIndex++) {
    const dispatched: string[] = [];
    const deps = armStatusDeps(root, root, async (taskId, opts) => {
      dispatched.push(opts.maskLearnings ? "B" : "A");
      opts.onArmWorktreeProvisioned!(root);
      return realRunResult({ taskId });
    });
    delete deps.pairIndex;
    deps.runId = `WIPETEST-order-${pairIndex}`;
    deps.gitStatusFn = () => ({ headSha: "abc", entries: [] });
    assert.equal((await runWipeTestPair({ id: "wt-status" }, "learnings", deps)).status, "measured");
    const expected = pairIndex % 2 === 0 ? ["A", "B"] : ["B", "A"];
    assert.deepEqual(dispatched, expected);
    const ledger = readLedgerLines(deps.ledgerPath!);
    assert.equal(ledger.filter((row) => row.task_id === "wt-status" && row.step === WIPE_TEST_PAIR_STEP).length, pairIndex + 1);
    const rows = ledger.filter((row) => row.run_id === deps.runId && row.step === "wipetest.arm_git_status");
    assert.equal(rows.length, 6);
    assert.deepEqual(rows.map((row) => row.arm), expected.flatMap((arm) => [arm, arm, arm]));
  }
});

test("deriveWipeTestRunResult: sums num_turns over THIS run's own DONE_STEPS ledger lines, ignoring other run_ids", () => {
  const result = realRunResult({ runId: "R-DERIVE" });
  const ledgerLines = [
    { run_id: "R-DERIVE", step: "recon.done", num_turns: 3 },
    { run_id: "R-DERIVE", step: "implement.done", num_turns: 5 },
    { run_id: "R-DERIVE", step: "implement.resumed", num_turns: 2 },
    { run_id: "OTHER-RUN", step: "implement.done", num_turns: 99 }, // must NOT be summed in
    { run_id: "R-DERIVE", step: "some.other.step", num_turns: 1000 }, // not a DONE step — ignored
    { run_id: "R-DERIVE", step: "implement.done", num_turns: "not-a-number" }, // non-numeric — treated as 0
  ];
  const derived = deriveWipeTestRunResult(result, ledgerLines);
  assert.equal(derived.taskId, "W1-T86");
  assert.equal(derived.runId, "R-DERIVE");
  assert.equal(derived.verdict, "merged");
  assert.equal(derived.costUsd, 1.25);
  assert.equal(derived.numTurns, 10, "3 + 5 + 2, other run_ids/non-DONE-steps/non-numeric turns excluded");
});

test("deriveWipeTestRunResult: counts fix.dispatch strikes task-scoped (by task_id, not run_id)", () => {
  const result = realRunResult({ taskId: "W1-T86", runId: "R-DERIVE" });
  const ledgerLines = [
    { task_id: "W1-T86", step: "fix.dispatch", strike: 1 },
    { task_id: "W1-T86", step: "fix.dispatch", strike: 2 },
    { task_id: "W1-T86", step: "fix.dispatch", strike: "not-a-number" }, // not counted — strike must be a number
    { task_id: "OTHER-TASK", step: "fix.dispatch", strike: 3 }, // different task — excluded
    { task_id: "W1-T86", step: "recon.done" }, // wrong step — excluded
  ];
  const derived = deriveWipeTestRunResult(result, ledgerLines);
  assert.equal(derived.strikes, 2);
});

test("deriveWipeTestRunResult: proofExec takes the LAST review.posted line for this task (current posted verdict wins)", () => {
  const result = realRunResult({ taskId: "W1-T86" });
  const ledgerLines = [
    { task_id: "W1-T86", step: "review.posted", proof_exec: ["executed_fail"] },
    { task_id: "OTHER-TASK", step: "review.posted", proof_exec: ["executed_pass", "executed_pass"] },
    { task_id: "W1-T86", step: "review.posted", proof_exec: ["executed_pass", "not_executable"] },
  ];
  const derived = deriveWipeTestRunResult(result, ledgerLines);
  assert.deepEqual(derived.proofExec, ["executed_pass", "not_executable"], "the LAST matching line wins, not the first");
});

test("deriveWipeTestRunResult: zero matching ledger lines yields zero turns, zero strikes, empty proofExec", () => {
  const result = realRunResult({ taskId: "W1-T999", runId: "R-NONE" });
  const derived = deriveWipeTestRunResult(result, []);
  assert.equal(derived.numTurns, 0);
  assert.equal(derived.strikes, 0);
  assert.deepEqual(derived.proofExec, []);
});

// ── wipeTestCommand: the CLI glue (arg validation, sandbox refusal, non-self clone/fetch,
// two dispatches via the injectable runTaskFn, then derive+ledger the pair). Real config root
// under a tmp dir; runTaskFn/execFileSyncFn are injected so no worker actually spawns and no
// subprocess actually runs (mirrors drainCommand's config/githubFactory injection seam). ──

function wipeTestFixtureConfig(): Config {
  return { claudeBin: "/bin/true", root: mkdtempSync(join(tmpdir(), "rmd-wipe-test-cmd-root-")) };
}

function fakeRunTaskFn(byArm: { A: RunResult; B: RunResult }): typeof import("#src/run-task.js").runTask {
  let calls = 0;
  return (async (_taskId: string, opts: { maskLearnings?: boolean } = {}) => {
    calls++;
    return opts.maskLearnings ? byArm.B : byArm.A;
  }) as unknown as typeof import("#src/run-task.js").runTask;
}

test("wipeTestCommand: no task-id argument fails loud (exit 2), no config/dispatch touched", async () => {
  const code = await wipeTestCommand([]);
  assert.equal(code, 2);
});

test("wipeTestCommand: an unrecognized flag fails loud (exit 2)", async () => {
  const code = await wipeTestCommand(["W1-T86", "--bogus-flag"]);
  assert.equal(code, 2);
});

test("wipeTestCommand: a non-sandbox --repo without --allow-non-sandbox is refused (exit 2), never dispatches", async () => {
  let dispatched = 0;
  const code = await wipeTestCommand(["W1-T86", "--repo", "remudero"], {
    config: wipeTestFixtureConfig(),
    runTaskFn: (async () => {
      dispatched++;
      return realRunResult({});
    }) as unknown as typeof import("#src/run-task.js").runTask,
  });
  assert.equal(code, 2);
  assert.equal(dispatched, 0, "a refused target must never reach either arm's dispatch");
});

// ── acceptance criteria 1/2/3: wipeTestCommand's own PRE-FLIGHT wiring — a subject the
// dispatch guard would refuse (merged, per `resolveMergedState`) is refused BEFORE either
// arm is dispatched, naming the reason, and no wipetest.pair line is written at all. ──

test("wipeTestCommand: a task the projection reports MERGED is refused up front (exit 2), naming the reason -- NEITHER arm is dispatched and no wipetest.pair line is written", async (t) => {
  const config = wipeTestFixtureConfig();
  let dispatched = 0;
  const runTaskFn = (async () => {
    dispatched++;
    return realRunResult({});
  }) as unknown as typeof import("#src/run-task.js").runTask;
  // Default (sandbox) target is a non-self repo, so the clone/fetch step runs first --
  // fake it out the SAME way every other non-self test does, so this test never shells
  // out to a real `gh`/`git`.
  const execFileSyncFn = (() => Buffer.from("")) as unknown as typeof import("node:child_process").execFileSync;
  const mergedPrUrl = "https://github.com/acme/remudero-sandbox/pull/9";

  const errs: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => {
    errs.push(a.map(String).join(" "));
  });
  const code = await wipeTestCommand(["W1-T86"], {
    config,
    runTaskFn,
    execFileSyncFn,
    resolveMergedState: () => ({ merged: true, prUrl: mergedPrUrl }),
  });

  assert.equal(code, 2, "a merged subject exits non-zero, never 0");
  assert.equal(dispatched, 0, "neither arm A nor arm B is ever called");
  assert.ok(
    errs.some((e) => e.includes("W1-T86") && e.includes(mergedPrUrl)),
    "the printed refusal names the task and the merged PR",
  );

  const ledgerPath = join(config.root, "state", "ledger.ndjson");
  const pairLines = existsSync(ledgerPath) ? readLedgerLines(ledgerPath).filter((l) => l.step === WIPE_TEST_PAIR_STEP) : [];
  assert.equal(pairLines.length, 0, "a pre-flight refusal writes no wipetest.pair line at all");
});

test("wipeTestCommand: a non-sandbox target without --allow-non-sandbox refuses BEFORE the merged pre-flight even runs -- the sandbox guard is untouched by this task (design note (v))", async () => {
  const config = wipeTestFixtureConfig();
  let mergeCheckCalls = 0;
  const code = await wipeTestCommand(["W1-T86", "--repo", "remudero"], {
    config,
    resolveMergedState: () => {
      mergeCheckCalls++;
      return { merged: false };
    },
  });
  assert.equal(code, 2);
  assert.equal(mergeCheckCalls, 0, "the sandbox-target guard refuses before the merged pre-flight is ever consulted");
});

test("wipeTestCommand: self-target (--repo remudero) runs BOTH arms via runTaskFn and ledgers one wipetest.pair line", async () => {
  const config = wipeTestFixtureConfig();
  const armA = realRunResult({ taskId: "W1-T86", runId: "RUN-A", costUsd: 2, verdict: "merged" });
  const armB = realRunResult({ taskId: "W1-T86", runId: "RUN-B", costUsd: 3, verdict: "merged" });
  const seenMask: Array<boolean | undefined> = [];
  const runTaskFn = (async (_taskId: string, opts: { maskLearnings?: boolean } = {}) => {
    seenMask.push(opts.maskLearnings);
    return opts.maskLearnings ? armB : armA;
  }) as unknown as typeof import("#src/run-task.js").runTask;

  const code = await wipeTestCommand(["W1-T86", "--repo", "remudero", "--allow-non-sandbox"], {
    config,
    runTaskFn,
    resolveMergedState: () => ({ merged: false }),
  });

  assert.equal(code, 0);
  assert.deepEqual(seenMask, [undefined, true], "arm A dispatches unmasked, arm B dispatches with maskLearnings:true");

  const ledgerLines = readLedgerLines(join(config.root, "state", "ledger.ndjson"));
  const pairLines = ledgerLines.filter((l) => l.step === WIPE_TEST_PAIR_STEP && l.task_id === "W1-T86");
  assert.equal(pairLines.length, 1, "exactly one wipetest.pair line ledgered for one invocation");
  assert.equal(pairLines[0].verdict_a, "merged");
  assert.equal(pairLines[0].verdict_b, "merged");
});

test("wipeTestCommand: a non-self target CLONES via execFileSyncFn when the repo dir does not yet exist", async () => {
  const config = wipeTestFixtureConfig();
  const calls: Array<{ bin: string; args: string[] }> = [];
  const execFileSyncFn = ((bin: string, args: string[]) => {
    calls.push({ bin, args });
    return Buffer.from("");
  }) as unknown as typeof import("node:child_process").execFileSync;
  const runTaskFn = fakeRunTaskFn({ A: realRunResult({ runId: "RA" }), B: realRunResult({ runId: "RB" }) });

  const code = await wipeTestCommand(["W1-T86", "--repo", "wipe-test-fixture-repo", "--allow-non-sandbox"], {
    config,
    runTaskFn,
    execFileSyncFn,
    resolveMergedState: () => ({ merged: false }),
  });

  assert.equal(code, 0);
  assert.equal(calls.length, 1, "a missing repo dir clones exactly once, never fetch+reset");
  assert.equal(calls[0].bin, "gh");
  assert.deepEqual(calls[0].args.slice(0, 2), ["repo", "clone"]);
  assert.ok(!existsSync(join(config.root, "repos", "wipe-test-fixture-repo")), "the injected fake never actually clones anything to disk");
});

test("wipeTestCommand: a non-self target FETCH+RESETs via execFileSyncFn when the repo dir already exists", async () => {
  const config = wipeTestFixtureConfig();
  const repoDir = join(config.root, "repos", "wipe-test-fixture-repo-2");
  mkdirSync(repoDir, { recursive: true });
  const calls: Array<{ bin: string; args: string[] }> = [];
  const execFileSyncFn = ((bin: string, args: string[]) => {
    calls.push({ bin, args });
    return Buffer.from("");
  }) as unknown as typeof import("node:child_process").execFileSync;
  const runTaskFn = fakeRunTaskFn({ A: realRunResult({ runId: "RA2" }), B: realRunResult({ runId: "RB2" }) });

  const code = await wipeTestCommand(["W1-T86", "--repo", "wipe-test-fixture-repo-2", "--allow-non-sandbox"], {
    config,
    runTaskFn,
    execFileSyncFn,
    resolveMergedState: () => ({ merged: false }),
  });

  assert.equal(code, 0);
  assert.equal(calls.length, 2, "an existing repo dir fetches THEN resets, never clones");
  assert.equal(calls[0].bin, "git");
  assert.deepEqual(calls[0].args.slice(2, 4), ["fetch", "--quiet"]);
  assert.equal(calls[1].bin, "git");
  assert.deepEqual(calls[1].args.slice(2, 4), ["reset", "--hard"]);
});

test("wipeTestCommand: with `deps` omitted entirely, falls through to the REAL loadConfig() AND the REAL runTask default -- an unknown task id throws (selectTask) before any lock/spawn, never a network round-trip", async () => {
  const home = mkdtempSync(join(tmpdir(), "rmd-wipe-test-realhome-"));
  const root = join(home, "remudero-root");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }), "utf8");
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await assert.rejects(
      () => wipeTestCommand(["W1-T-DOES-NOT-EXIST-99999", "--repo", "remudero", "--allow-non-sandbox"]),
      /no task with id/,
      "the REAL runTask (no injected runTaskFn) reads the REAL plan and refuses an unknown task id synchronously",
    );
  } finally {
    process.env.HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  }
});

// ── main()'s CLI dispatch: `cmd === "wipe-test"` must actually route to wipeTestCommand
// (not just exist as a registry entry — help-registry.test.ts already proves the latter).
// Driven through a REFUSED (non-sandbox, no --allow-non-sandbox) invocation so this reaches
// wipeTestCommand's real refusal path and returns BEFORE any config/ledger/dispatch I/O —
// same "fails loud before touching anything" shape every other dispatch test in this suite
// relies on. process.exit is mocked (never actually exits the test process); process.argv is
// restored in `finally` regardless of outcome.

// process.exit is mocked to THROW (never merely record-and-return) -- a no-op mock would let
// main()'s flat if-ladder fall through and evaluate EVERY remaining `cmd === "<sibling>"` check
// after ours, which (empirically verified) decomposes ~30 unrelated, pre-existing sibling
// dispatch branches into the branch-coverage report -- none ever true in this test, which tanks
// the aggregate coverage-ratchet for commands this task never touched. A throwing mock halts
// main() at the FIRST process.exit call, exactly like the real process would, so only the
// dispatch checks main() actually walks THROUGH before reaching wipe-test's own are evaluated.
class ProcessExitCalled extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

/** Run `main()` against a fake argv with process.exit/console mocked (never a real exit,
 *  never real output), asserting the FIRST exit code main() reaches. Shared by the three
 *  tests below so each pays the SAME one-time main()-invocation cost and none walk any
 *  FURTHER into the ladder than main() itself already requires for that argv. */
async function callMain(t: import("node:test").TestContext, argv: string[]): Promise<number | undefined> {
  const exitMock = ((code?: number): never => {
    throw new ProcessExitCalled(code);
  }) as typeof process.exit;
  t.mock.method(process, "exit", exitMock);
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});

  const originalArgv = process.argv;
  process.argv = argv;
  // W1-T79: main() now runs a real CLI self-freshness check (src/lib/self-sync.ts) right after
  // the help preamble, on every call — which, with real default deps, does a REAL `git fetch
  // origin` against this worktree's actual origin remote. That's a live-network dependency this
  // test isn't about (it's testing wipe-test/--help dispatch, not git freshness), so set the
  // SAME loop-guard env a real re-exec sets to make checkCliFreshness a total no-op here too.
  const originalGuardEnv = process.env[SELF_SYNC_GUARD_ENV];
  process.env[SELF_SYNC_GUARD_ENV] = "1";
  try {
    let caught: unknown;
    await main().catch((e) => {
      caught = e;
    });
    assert.ok(caught instanceof ProcessExitCalled, "main() must reach process.exit, not some other throw (or none at all)");
    return (caught as ProcessExitCalled).code;
  } finally {
    process.argv = originalArgv;
    if (originalGuardEnv === undefined) {
      delete process.env[SELF_SYNC_GUARD_ENV];
    } else {
      process.env[SELF_SYNC_GUARD_ENV] = originalGuardEnv;
    }
  }
}

test("main(): `rmd wipe-test <id> --repo remudero` (no --allow-non-sandbox) dispatches to wipeTestCommand and exits 2", async (t) => {
  const code = await callMain(t, ["node", "run-task.js", "wipe-test", "W1-T86", "--repo", "remudero"]);
  assert.equal(code, 2, "the wipe-test dispatch branch is reached and propagates wipeTestCommand's refusal exit code");
});

// These two cover the OTHER side of the mandatory help preamble's own branches (every main()
// call evaluates it, so it is ALREADY "paid for" the moment any test calls main() -- these
// exit even EARLIER than the wipe-test dispatch itself, so they add no new decomposed branch
// anywhere, only fill in the true-side coverage the test above's argv never took).

test("main(): `rmd --help` prints USAGE and exits 0 -- the mandatory top-of-ladder help check", async (t) => {
  const code = await callMain(t, ["node", "run-task.js", "--help"]);
  assert.equal(code, 0);
});

test("main(): `rmd wipe-test --help` prints the per-command help and exits 0 BEFORE the wipe-test dispatch itself", async (t) => {
  const code = await callMain(t, ["node", "run-task.js", "wipe-test", "--help"]);
  assert.equal(code, 0);
});

// W1-T79 refused-exit (run-task.ts:8028-8029): a "refused" freshness result must print its
// message and exit 1, never falling through to dispatch. In CI the real check returns "guarded"
// (never "refused"), so this branch is only reachable via the injected-freshness seam on main().
// W1-T1134: argv deliberately uses `review`, NOT `status` — `status` (like `doctor`) is now a
// declared member of `READ_ONLY_FRESHNESS_EXEMPT_VERBS` and no longer reaches this `else`
// branch at all, so it would never invoke the injected `checkFreshness` this test drives.
// `review` is untouched by that exemption and still falls to the gate's `else`.
test("main(): a 'refused' freshness result prints the exact remedy message and exits 1 (never dispatches)", async (t) => {
  const errs: string[] = [];
  t.mock.method(
    process,
    "exit",
    ((code?: number): never => {
      throw new ProcessExitCalled(code);
    }) as typeof process.exit,
  );
  t.mock.method(console, "error", (...a: unknown[]) => {
    errs.push(a.map(String).join(" "));
  });
  const originalArgv = process.argv;
  process.argv = ["node", "run-task.js", "review"];
  try {
    let caught: unknown;
    await main({
      checkFreshness: () => ({
        status: "refused",
        reason: "diverged",
        message: "### rmd self-sync: STALE-DIVERGED remedy line",
      }),
    }).catch((e) => {
      caught = e;
    });
    assert.ok(caught instanceof ProcessExitCalled, "the refused branch must reach process.exit");
    assert.equal((caught as ProcessExitCalled).code, 1, "refused exits 1");
    assert.ok(
      errs.some((e) => e.includes("STALE-DIVERGED remedy line")),
      "the refused message (the operator's remedy) is printed to stderr",
    );
  } finally {
    process.argv = originalArgv;
  }
});

// ── W1-T15571: attempt classification ────────────────────────────────────────

const ATTEMPT_A = "run-wt-sbx-1-1700000000001";
const ATTEMPT_B = "run-wt-sbx-1-1700000000002";
const attemptBranches = (...names: string[]) => names.map((name) => ({ name, prState: "none" }));
const pairRow = (extra: Record<string, unknown> = {}) => ({
  step: WIPE_TEST_PAIR_STEP, task_id: "wt-sbx-1", arm_a_run_id: "wt-sbx-1-1700000000001", arm_b_run_id: "wt-sbx-1-1700000000002", ...extra,
});

test("a wipe-test run branch is measured only when its run id is an arm run id of a pair row", () => {
  const verdicts = classifyWipeTestAttemptRefs({
    branches: attemptBranches(ATTEMPT_A, ATTEMPT_B, "run-wt-sbx-1-1700000000003"),
    pairRows: [pairRow()],
  });
  assert.deepEqual(verdicts.map((v) => [v.name, v.measured, v.reason]), [
    [ATTEMPT_A, true, "named_by_pair_row"],
    [ATTEMPT_B, true, "named_by_pair_row"],
    ["run-wt-sbx-1-1700000000003", false, "no_pair_row_names_it"],
  ]);
  // A row of another step carrying the same ids names nothing.
  assert.equal(classifyWipeTestAttemptRefs({ branches: attemptBranches(ATTEMPT_A), pairRows: [pairRow({ step: "wipetest.child" })] })[0].measured, false);
});

test("a pair row without arm run ids names no attempt", () => {
  const legacy = { step: WIPE_TEST_PAIR_STEP, task_id: "wt-sbx-1", verdict_a: "x", verdict_b: "y" };
  const verdicts = classifyWipeTestAttemptRefs({ branches: attemptBranches(ATTEMPT_A), pairRows: [legacy, pairRow({ arm_a_run_id: "", arm_b_run_id: 7 })] });
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].measured, false);
});

test("a wipe-test attempt that no pair row names is classified unmeasured and never dropped", () => {
  const verdicts = classifyWipeTestAttemptRefs({
    branches: [{ name: ATTEMPT_A, prState: "open" }, { name: ATTEMPT_B, prState: "none" }], pairRows: [],
  });
  assert.deepEqual(verdicts.map((v) => [v.measured, v.openPr]), [[false, true], [false, false]]);
  assert.ok(verdicts.every((v) => !("drop" in v) && v.reason === "no_pair_row_names_it"), "a verdict carries no drop disposition");
});

test("a run branch outside the generated wipe-test subject shape is never named", () => {
  const verdicts = classifyWipeTestAttemptRefs({
    branches: attemptBranches("run-W1-T5-1700000000000", "run-wt-sbx-1700000000000", "run-wt-sbx-x-1700000000000",
      "run-wt-sbx-1-build-1700000000000", "wt-sbx-1-1700000000001", "run-unfiled-1700000000000", ATTEMPT_A),
    pairRows: [pairRow()],
  });
  assert.deepEqual(verdicts.map((v) => v.name), [ATTEMPT_A]);
});

test("classifyWipeTestAttemptRefs performs no exec push close or delete", () => {
  // The function's whole interface is two frozen arrays in, one fresh array out: it holds no exec seam to call,
  // writes nothing to its inputs, and returns the same answer twice.
  const branches = Object.freeze([Object.freeze({ name: ATTEMPT_A, prState: "open" })]);
  const pairRows = Object.freeze([Object.freeze(pairRow())]);
  const first = classifyWipeTestAttemptRefs({ branches, pairRows });
  const second = classifyWipeTestAttemptRefs({ branches, pairRows });
  assert.deepEqual(first, second);
  assert.notEqual(first, second, "every call returns a fresh array");
  assert.equal(classifyWipeTestAttemptRefs.length, 1, "one input object and no injected seam");
  assert.deepEqual(first.map((v) => Object.keys(v).sort()), [["measured", "name", "openPr", "reason", "runId", "taskId"]]);
});

test("the wipe-test attempt shadow ledgers a row and pushes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-wipe-attempt-shadow-"));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeFileSync(ledgerPath, `${JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", run_id: "WIPETEST-1", ...pairRow({ arm_b_run_id: undefined }) })}\n`);
    const names = [ATTEMPT_A, ATTEMPT_B, "run-W1-T5-1700000000000"];
    const calls: string[][] = [];
    const exec = (cmd: string, args: string[]): string => {
      calls.push([cmd, ...args]);
      if (args[0] === "ls-remote") return args.includes("refs/rmd-dispatch/*") ? "" : `a1\trefs/heads/main\n${names.map((n) => `b2\trefs/heads/${n}`).join("\n")}\n`;
      if (args[0] === "for-each-ref") return args.includes("--merged=origin/main") ? "origin/main\n" : `origin/main\ta1\t1\n${names.map((n) => `origin/${n}\tb2\t1`).join("\n")}\n`;
      if (args[0] === "merge-base") throw new Error("not an ancestor");
      if (args[0] === "rev-parse") return "b2\n";
      if (args[0] === "grep") throw Object.assign(new Error("exit 1"), { status: 1 });
      if (cmd === "gh" && args[1]?.includes("state=all") && args[1].endsWith("page=1")) return `${ATTEMPT_B}\topen\tfalse\n`;
      return "";
    };
    const realLog = console.log;
    console.log = () => {};
    try {
      await reapBranchesCommandAsync([], { exec, ledgerPath, clock: { now: () => Date.parse("2026-12-11T00:00:00Z") }, loadPlan: () => ({ tasks: [{ id: "W1-T5" }] }) as never });
    } finally { console.log = realLog; }
    const row = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.step === "wipe_test.attempt_shadow");
    assert.equal(row?.mode, "shadow");
    assert.equal(row.pair_rows_read, true);
    assert.deepEqual([row.attempts, row.measured, row.unmeasured, row.open_pr], [2, 1, 1, 1]);
    assert.deepEqual(row.names.map((n: { name: string; measured: boolean }) => [n.name, n.measured]), [[ATTEMPT_A, true], [ATTEMPT_B, false]]);
    assert.ok(!calls.some((c) => c.includes("push") || c.includes("--delete") || c.includes("update-ref")), "shadow pushes and deletes nothing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a reap with no wipe-test attempt branch reads no pair rows and says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-wipe-attempt-none-"));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeFileSync(ledgerPath, "");
    let reads = 0;
    const exec = (_cmd: string, args: string[]): string => {
      if (args[0] === "ls-remote") return args.includes("refs/rmd-dispatch/*") ? "" : "a1\trefs/heads/main\nb2\trefs/heads/run-W1-T5-1700000000000\n";
      if (args[0] === "for-each-ref") return args.includes("--merged=origin/main") ? "origin/main\n" : "origin/main\ta1\t1\norigin/run-W1-T5-1700000000000\tb2\t1\n";
      if (args[0] === "merge-base") throw new Error("not an ancestor");
      if (args[0] === "rev-parse") return "b2\n";
      if (args[0] === "grep") throw Object.assign(new Error("exit 1"), { status: 1 });
      return "";
    };
    await reapBranchesCommandAsync([], { exec, ledgerPath, quiet: true, clock: { now: () => Date.parse("2026-12-11T00:00:00Z") },
      loadPlan: () => ({ tasks: [{ id: "W1-T5" }] }) as never, readWipeTestPairRows: () => { reads += 1; return []; } });
    const row = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.step === "wipe_test.attempt_shadow");
    assert.deepEqual([reads, row?.attempts, row?.pair_rows_read, row?.pair_read_error], [0, 0, false, undefined]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
