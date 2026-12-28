// W1-T15068: spawnWorker returns `notStarted` when a fleet control hold or a retired daemon withholds a start, in any
// process. Every spawn consumer must read that as "no worker ran": it writes no result, and the work stays eligible
// for the next pass. A child that started is read exactly as before (criterion 2).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { runAlertLane, type AlertLaneAlert, type AlertPolicy } from "#src/lib/alert-lane.js";
import { fixedClock } from "#src/lib/clock.js";
import { captureInboxDraftSnapshot, commitInboxDraftOutcomes, draftsDueOnDaemon, runDraftRung, type DraftLaneIdentity, type Proposal } from "#src/lib/inbox.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeMachineShard, type FamilyTrackRecord } from "#src/lib/machine-filing-judge.js";
import { machineShardHeaderLines } from "#src/lib/machine-filing.js";
import { opportunityRiskJudge, productionOpportunityIntakePorts, runOpportunityIntake, type OpportunityIntakePorts } from "#src/lib/opportunity-intake.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { DEFAULT_RISK_POLICY, RISK_JUDGE_MAX_ATTEMPTS, type RiskJudgeInput } from "#src/lib/risk-judge.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runInWorkerSpawnScope, WorkerNotStartedError, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import type { ProbeExecResult } from "#src/lib/containment.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { offlineGithub } from "#test/setup/offline-github.js";
// The shared run-task test helper, not a direct src/run-task.ts import (the affected-suite reach ratchet bounds direct importers).
import {
  defaultReconRunLens, dispatchAlertFixRun, planCommand, productionMachineFilingJudgePorts, retroCommand, triageCommand,
  type AlertFixDispatchDeps,
} from "#test/helpers/run-task-test.js";


/** The WorkerResult spawnWorker returns when a hold or a retired scope withholds the start. */
function notStartedResult(): WorkerResult {
  return { notStarted: "admission-abandoned", subtype: "admission_abandoned", sessionId: "", costUsd: 0, numTurns: 0, text: "",
    blocks: [], stderr: "", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet",
    effort: "medium", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false } as unknown as WorkerResult;
}

/** A worker that ran and answered `text`. */
function startedResult(text: string, over: Partial<WorkerResult> = {}): WorkerResult {
  return { ...notStartedResult(), notStarted: undefined, subtype: "success", sessionId: "started", costUsd: 0.01, numTurns: 1, text,
    blocks: [text], provider: "claude", ...over } as WorkerResult;
}

const steps = (rows: ReadonlyArray<Record<string, unknown>>): string[] => rows.map((row) => String(row.step));

// ── the Architect lanes (triage, plan): a real fixture origin, driven offline ─────────────────────────────────────────

const CLEAN_TASK = (id: string): string => [
  `- id: ${id}`, `  title: "a clean task the linter accepts"`, "  repo: remudero", "  origin: architect", "  depends_on: []",
  "  type: implement", "  design: |", "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
  "  verify: auto", "  status: queued", "  attempts: 0", "  files: [test/relint-loop.test.ts]", "  acceptance:",
  '    - claim: "the thing holds"', '      proof: "unit test: test/relint-loop.test.ts"', "",
].join("\n");

const FEEDBACK_ID = "fb-fixture-not-started";
const FEEDBACK_SEED = {
  [`plan/feedback/${FEEDBACK_ID}.yaml`]: [
    `id: ${FEEDBACK_ID}`, "ts: 2026-08-02T00:00:00.000Z", 'raw: "a fixture feedback entry whose triage worker never starts"',
    "origin: human", "attachments: []", "status: new", "",
  ].join("\n"),
};

/** One offline lane fixture; `body` runs the lane (possibly more than once) and the ledger is returned. */
async function withLane(t: TestContext, seed: Record<string, string>, body: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const home = ownedFixtureDir(t, "t15068-home").dir;
  const configRoot = ownedFixtureDir(t, "t15068-root").dir;
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  try {
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/usr/bin/true", root: configRoot, installRoot: REPO_ROOT }, null, 2));
    process.env.HOME = home;
    const originUrl = execFileSync("git", ["-C", REPO_ROOT, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
    const repoName = originUrl.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/)![2];
    const repoDir = join(configRoot, "repos", repoName);
    mkdirSync(dirname(repoDir), { recursive: true });
    const { clone } = originWithClone(repoDir, { scope: t, seed: {
      "plan/tasks.yaml": CLEAN_TASK("W1-T4"), "plan/tasks.d/.keep": "", "MASTER-PLAN.md": "# MASTER PLAN\n\nfixture\n", ...seed } });
    clone.git("config", "user.name", "t");
    clone.git("config", "user.email", "t@t");
    const gh = ghShim([{ when: "pr list", stdout: "[]" }, { when: "--json body", stdout: '{"body":""}' }, { when: "pr diff", stdout: "" }]);
    process.env.PATH = `${gh.dir}:${savedPath}`;
    await body();
    const p = join(configRoot, "state", "ledger.ndjson");
    return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  } finally {
    process.env.HOME = savedHome;
    process.env.PATH = savedPath;
  }
}

test("W1-T15068 criterion 1: triage records a worker that never started as not run, and the next pass triages the entry again", async (t: TestContext) => {
  t.mock.method(console, "log", () => {});
  const codes: number[] = [];
  let started = 0;
  const ledger = await withLane(t, FEEDBACK_SEED, async () => {
    codes.push(await triageCommand([FEEDBACK_ID], { spawn: async () => notStartedResult() } as never));
    // The next pass: the claim and the ids were released, so the same entry reaches a worker again.
    await triageCommand([FEEDBACK_ID], { spawn: async () => { started++; return startedResult("no verdict here"); } } as never)
      .catch(() => undefined);
  });
  assert.deepEqual(codes, [1]);
  const firstRun = ledger.filter((row) => row.run_id === ledger.find((r) => r.step === "triage.not_run")?.run_id);
  const notRun = firstRun.filter((row) => row.step === "triage.not_run");
  assert.equal(notRun.length, 1, steps(ledger).join(", "));
  assert.equal(notRun[0].not_started, "admission-abandoned");
  for (const step of ["triage.synthesized", "triage.error", "pr.opened", "triage.relint"]) {
    assert.equal(steps(firstRun).includes(step), false, `a not-started triage writes no ${step}`);
  }
  assert.equal(started, 1, "the next pass dispatches the same feedback entry");
});

test("W1-T15068 criterion 2: triage reads a worker that started exactly as before — an unparseable verdict is a triage error", async (t: TestContext) => {
  t.mock.method(console, "log", () => {});
  let code: number | undefined;
  const ledger = await withLane(t, FEEDBACK_SEED, async () => {
    code = await triageCommand([FEEDBACK_ID], { spawn: async () => startedResult("no verdict here") } as never);
  });
  assert.equal(code, 1);
  assert.equal(steps(ledger).includes("triage.not_run"), false);
  assert.equal(ledger.filter((row) => row.step === "triage.synthesized").length, 1);
  const errors = ledger.filter((row) => row.step === "triage.error");
  assert.equal(errors.length, 1, steps(ledger).join(", "));
  assert.equal(errors[0].subtype, "success");
});

test("W1-T15068 criterion 1: plan records a worker that never started as not run and files nothing", async (t: TestContext) => {
  t.mock.method(console, "log", () => {});
  let spawns = 0;
  let code: number | undefined;
  const ledger = await withLane(t, {}, async () => {
    code = await planCommand(["--mode=create", "a", "fixture", "brief"], { spawn: async () => { spawns++; return notStartedResult(); } } as never);
  });
  assert.equal(code, 1);
  assert.equal(spawns, 1, "a not-started worker is not relinted");
  const notRun = ledger.filter((row) => row.step === "plan.not_run");
  assert.equal(notRun.length, 1, steps(ledger).join(", "));
  assert.equal(notRun[0].not_started, "admission-abandoned");
  for (const step of ["plan.synthesized", "plan.error", "plan.relint", "pr.opened"]) {
    assert.equal(steps(ledger).includes(step), false, `a not-started plan writes no ${step}`);
  }
});

test("W1-T15068 criterion 2: plan reads a worker that started exactly as before", async (t: TestContext) => {
  t.mock.method(console, "log", () => {});
  let spawns = 0;
  const ledger = await withLane(t, {}, async () => {
    await planCommand(["--mode=create", "a", "fixture", "brief"], { spawn: async () => { spawns++; return startedResult("no verdict here"); } } as never)
      .catch(() => undefined);
  });
  assert.equal(spawns, 1);
  assert.equal(steps(ledger).includes("plan.not_run"), false);
  assert.equal(ledger.filter((row) => row.step === "plan.synthesized").length, 1, steps(ledger).join(", "));
});

// ── retro ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

async function withRetro(t: TestContext, spawn: (args: SpawnWorkerArgs) => Promise<WorkerResult>): Promise<{ code: number | undefined; rows: Array<Record<string, unknown>>; marker: string | undefined }> {
  const home = ownedFixtureDir(t, "t15068-retro-home").dir;
  const root = realpathSync(ownedFixtureDir(t, "t15068-retro-root").dir);
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(join(root, "repos"), { recursive: true });
  const { origin, clone } = originWithClone(repoDir, { scope: t, seed: {
    "MASTER-PLAN.md": "# MASTER-PLAN\n\n## 1. Intro\n\nfixture.\n", "plan/tasks.yaml": "[]\n",
    ".remudero/mounts.yaml": readFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), "utf8") } });
  clone.git("config", "user.email", "t@t");
  clone.git("config", "user.name", "t");
  const seed = gitRepo({ cloneFrom: origin.dir, scope: t, kind: "t15068-retro-gather" }).dir;
  // Only the open-PR listing retro reads before its worker is answered; every other read fails closed.
  const gh = ghShim([{ when: "pulls?state=open", stdout: "[]" }, { when: "", exit: 1 }]);
  const bin = gh.dir;
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  process.env.HOME = home;
  process.env.PATH = `${bin}:${savedPath}`;
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root, installRoot: REPO_ROOT }));
  const markerPath = join(root, "state", "last-retro.json");
  let code: number | undefined;
  try {
    code = await withLiveWritesAllowed(() => retroCommand([], { repoRoot: seed, spawn, github: offlineGithub(),
      prepublishPreflight: async () => ({ ok: false, attempts: 1, suiteCount: 0, repaired: false }) } as never)).catch(() => undefined);
  } finally {
    process.env.HOME = savedHome;
    process.env.PATH = savedPath;
  }
  const ledger = join(root, "state", "ledger.ndjson");
  return { code, rows: existsSync(ledger) ? readLedgerLines(ledger) as Array<Record<string, unknown>> : [],
    marker: existsSync(markerPath) ? readFileSync(markerPath, "utf8") : undefined };
}

test("W1-T15068 criterion 1: retro records a worker that never started as not run, opens no PR and leaves its marker", async (t: TestContext) => {
  const { code, rows, marker } = await withRetro(t, async () => notStartedResult());
  assert.equal(code, 1);
  assert.equal(marker, undefined, "the marker does not advance past runs no Architect read");
  assert.equal(rows.find((row) => row.step === "retro.no_op")?.reason, "admission abandoned before a worker started", steps(rows).join(", "));
  for (const step of ["retro.synthesized", "orientation.regenerated", "pr.opened", "retro.marker.advanced"]) {
    assert.equal(steps(rows).includes(step), false, `a not-started retro writes no ${step}`);
  }
});

test("W1-T15068 criterion 2: retro reads a worker that started exactly as before", async (t: TestContext) => {
  const { rows } = await withRetro(t, async () => startedResult("REPORT\nPR_URL: https://github.com/craigoley/remudero/pull/999999\n"));
  assert.equal(steps(rows).includes("retro.no_op"), false, steps(rows).join(", "));
  assert.equal(rows.filter((row) => row.step === "retro.synthesized").length, 1, steps(rows).join(", "));
});

// ── the machine filing judge ──────────────────────────────────────────────────────────────────────────────────────────

const JUDGE_INPUT: RiskJudgeInput = { change: { description: "fixture change" }, gatesState: {}, planContext: { taskId: "W1-T99001" } };
const LOW_VERDICT = "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.95\nRISK_REASON: a docs-only record";
const FAMILY: FamilyTrackRecord = { family: "ci-friction", merged: 0, declined: 0, alpha: 1, beta: 1, mean: 0.5 };

function machineJudgeFixture(t: TestContext, result: () => WorkerResult) {
  const root = ownedFixtureDir(t, "t15068-machine-judge").dir;
  mkdirSync(join(root, ".remudero"), { recursive: true });
  writeFileSync(join(root, ".remudero", "mounts.yaml"), readFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml")));
  const rows: Array<Record<string, unknown>> = [];
  let spawns = 0;
  const ports = productionMachineFilingJudgePorts({ repoRoot: root, stateDir: join(root, "state"), worktreesRoot: join(root, "wt"),
    owner: "fixture", repo: "repo", mainFailures: () => [], log: (step, extra) => { rows.push({ step, ...extra }); },
    spawn: async () => { spawns++; return result(); } });
  const files = ["docs/ci-friction-remedies.md"];
  const task = parseTasksFromYaml([
    "- id: W1-T99001", '  title: "record the remedy for W1-T99001"', "  repo: remudero", "  depends_on: []", "  type: implement",
    ...machineShardHeaderLines(files), '  origin: "ci-friction:W1-T99001"', "  files:", ...files.map((f) => `    - ${f}`), "  acceptance:",
    '    - claim: "the remedy for W1-T99001 is recorded"', '      proof: "grep: W1-T99001 in docs/ci-friction-remedies.md"', "",
  ].join("\n"), "fixture")[0];
  const judge = () => judgeMachineShard(task, FAMILY, { riskJudge: ports.riskJudge, policy: DEFAULT_RISK_POLICY, clock: fixedClock(1790700000000),
    log: (step, extra) => { rows.push({ step, ...extra }); } });
  return { ports, judge, rows, spawns: () => spawns };
}

test("W1-T15068 criterion 1: the machine filing judge records a judge that never started as not run, rules nothing and asks again", async (t: TestContext) => {
  const f = machineJudgeFixture(t, notStartedResult);
  await assert.rejects(f.ports.riskJudge(JUDGE_INPUT), (error: unknown) => error instanceof WorkerNotStartedError && error.notStarted === "admission-abandoned");
  assert.equal(f.spawns(), 1, "a judge that never started is not retried as an unparseable answer");
  const spend = f.rows.filter((row) => row.step === "machine_judge.attempt_spend");
  assert.deepEqual(spend.map((row) => row.attempt_state), ["not-started"]);
  const judged = await f.judge();
  assert.equal(judged.kind, "unavailable");
  assert.equal(judged.kind === "unavailable" && judged.reason, "the risk judge's worker never started (admission-abandoned)");
  assert.equal(steps(f.rows).includes("risk_judge.decision"), false, "no judgment is recorded for a judge that never ran");
});

test("W1-T15068 criterion 2: the machine filing judge reads a judge that started exactly as before", async (t: TestContext) => {
  const f = machineJudgeFixture(t, () => startedResult(LOW_VERDICT));
  assert.equal((await f.ports.riskJudge(JUDGE_INPUT)).verdict, "low");
  assert.deepEqual(f.rows.filter((row) => row.step === "machine_judge.attempt_spend").map((row) => row.attempt_state), ["result"]);
  const judged = await f.judge();
  assert.equal(judged.kind, "ruled");
  assert.equal(judged.kind === "ruled" && judged.ruling.verdict, "low");
  assert.equal(f.rows.filter((row) => row.step === "risk_judge.decision").length, 1);
});

function opportunityJudgeFixture(t: TestContext, result: () => WorkerResult) {
  const root = ownedFixtureDir(t, "t19171-opportunity-judge").dir;
  const rows: Array<Record<string, unknown>> = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  let spawns = 0;
  const riskJudge = opportunityRiskJudge({
    mount: { model: "sonnet", provider: "claude", effort: "medium", maxTurns: 10, contextBudget: 60000 },
    cwd: root, settingsFile: join(root, "settings.json"), log,
    spawn: async () => { spawns++; return result(); },
  });
  const filed: string[] = [];
  const staged: string[] = [];
  const ports: OpportunityIntakePorts = {
    repo: "acme/app", clock: fixedClock(1790700000000), standingDebtAnchor: "MASTER-PLAN.md",
    readStandingDebt: () => "",
    readCodeql: () => ({ ok: true, alerts: [{ source: "code-scanning", id: "19171", state: "open", severity: "medium",
      createdAt: "2026-09-29T12:00:00Z", summary: "unused binding", url: "https://github.com/acme/app/security/code-scanning/19171",
      ruleId: "js/unused-local-variable", toolName: "CodeQL", ruleTags: ["quality", "maintainability"] }] }),
    readFriction: () => ({ records: [] }),
    readWork: () => ({ proposals: [], tasks: [], mergedKeys: [], prs: [], feedback: [] }),
    riskJudge,
    fileCandidate: async (candidate) => { filed.push(candidate.key); return "https://github.com/acme/app/pull/42"; },
    stageProposal: (candidate) => { staged.push(candidate.key); },
  };
  return { riskJudge, ports, rows, log, filed, staged, spawns: () => spawns };
}

test("W1-T19171 criterion 1: an opportunity-intake judge whose spawn is withheld rejects as not started after one spawn", async (t) => {
  for (const notStarted of ["admission-abandoned", "fleet-hold"] as const) {
    const f = opportunityJudgeFixture(t, () => ({ ...notStartedResult(), notStarted }));
    await assert.rejects(f.riskJudge(JUDGE_INPUT), (error: unknown) => error instanceof WorkerNotStartedError && error.notStarted === notStarted);
    assert.equal(f.spawns(), 1);
    assert.deepEqual(f.rows, [], "a withheld start never reaches the answer parser");
  }
});

test("W1-T19171 criterion 2: an opportunity-intake candidate whose judge never started is unavailable and records no decision", async (t) => {
  const f = opportunityJudgeFixture(t, notStartedResult);
  const task = parseTasksFromYaml("- id: OPPORTUNITY-quality\n  title: repair an unused binding\n  repo: app\n  origin: codeql-quality:js/unused-local-variable\n  type: implement\n  verify: human\n  risk: low\n  status: queued\n  attempts: 0\n  depends_on: []\n", "fixture")[0];
  const judgement = await judgeMachineShard(task, FAMILY, { riskJudge: f.riskJudge, policy: DEFAULT_RISK_POLICY,
    clock: f.ports.clock, log: f.log });
  assert.equal(judgement.kind, "unavailable");
  assert.equal(judgement.kind === "unavailable" && judgement.reason, "the risk judge's worker never started (admission-abandoned)");
  assert.equal(f.spawns(), 1);
  assert.deepEqual(f.rows.filter((row) => row.step === "risk_judge.decision"), []);
  const result = await runOpportunityIntake(f.ports);
  assert.equal(result.status, "unavailable");
  assert.ok(result.unavailable.includes("the risk judge's worker never started (admission-abandoned)"));
  assert.equal(f.spawns(), 2, "the candidate is judged again on the next pass");

  // Exercise the production port and its default spawn: a retired daemon supplies the refusal for real.
  const repo = gitRepo({ scope: t });
  repo.addRemote("origin", "https://github.com/acme/app.git");
  mkdirSync(join(repo.dir, "plan"));
  mkdirSync(join(repo.dir, ".remudero"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(repo.dir, "plan", "policy.yaml"), "{}\n");
  writeFileSync(join(repo.dir, ".remudero", "mounts.yaml"), readFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml")));
  let disposed = 0;
  const production = productionOpportunityIntakePorts({ repoRoot: repo.dir, stateDir: join(repo.dir, "state"),
    clock: f.ports.clock, log: f.log, openWorkspace: () => ({ root: repo.dir, dispose: () => { disposed++; },
      land: () => { assert.fail("an unavailable judge cannot land a candidate"); } }),
  }, { readPulls: () => [[]], readCodeql: f.ports.readCodeql, readFriction: f.ports.readFriction });
  const actual = await runInWorkerSpawnScope({ retiredBy: "successor owns the daemon" }, () => runOpportunityIntake(production));
  assert.equal(actual.status, "unavailable");
  assert.ok(actual.unavailable.includes("the risk judge's worker never started (admission-abandoned)"));
  assert.equal(disposed, 1);
  assert.deepEqual(f.rows.filter((row) => row.step === "risk_judge.parse_attempt" || row.step === "risk_judge.decision"), []);
});

test("W1-T19171 criterion 3: a started opportunity-intake judge's parsed verdict returns after one spawn", async (t) => {
  const f = opportunityJudgeFixture(t, () => startedResult(LOW_VERDICT));
  assert.deepEqual(await f.riskJudge(JUDGE_INPUT), { verdict: "low", confidence: 0.95, reasons: ["a docs-only record"], servedModel: "claude" });
  assert.equal(f.spawns(), 1);
});

test("W1-T19171 criterion 4: a started opportunity-intake judge with unparseable text still retries to the malformed verdict", async (t) => {
  const f = opportunityJudgeFixture(t, () => startedResult("no verdict here"));
  const verdict = await f.riskJudge(JUDGE_INPUT);
  assert.equal(f.spawns(), RISK_JUDGE_MAX_ATTEMPTS);
  assert.equal(verdict.availability, "unavailable");
  assert.equal(verdict.confidence, 0);
  assert.match(verdict.reasons.join(" "), /MALFORMED RESPONSE/);
  assert.equal(verdict.unparseableExcerpt, "no verdict here");
});

test("W1-T19171 criterion 5: an unavailable opportunity-intake judgement files and stages nothing", async (t) => {
  for (const result of [notStartedResult, () => startedResult("no verdict here")]) {
    const f = opportunityJudgeFixture(t, result);
    assert.equal((await runOpportunityIntake(f.ports)).status, "unavailable");
    assert.deepEqual(f.filed, []);
    assert.deepEqual(f.staged, []);
  }
  const started = opportunityJudgeFixture(t, () => startedResult(LOW_VERDICT));
  assert.equal((await runOpportunityIntake(started.ports)).status, "promoted");
  assert.equal(started.filed.length, 1, "the same candidate reaches filing when a judge answers");
});

// ── the recon lens ────────────────────────────────────────────────────────────────────────────────────────────────────

const deniedProbe = (token: string): Promise<ProbeExecResult> => Promise.resolve({
  transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 });

function reconLens(t: TestContext, result: () => WorkerResult) {
  const errors: string[] = [];
  t.mock.method(console, "error", (line: unknown) => { errors.push(String(line)); });
  const config = { claudeBin: "/usr/bin/true", root: ownedFixtureDir(t, "t15068-recon").dir, installRoot: REPO_ROOT };
  return { errors, runLens: defaultReconRunLens("/some/target-repo", "acme", "widget", { config: config as never, probeExec: deniedProbe,
    spawn: async () => result() }) };
}

test("W1-T15068 criterion 1: the recon lens records a lens worker that never started as unavailable, never as an empty finding set", async (t: TestContext) => {
  const { errors, runLens } = reconLens(t, notStartedResult);
  assert.equal(await runLens("security"), "");
  assert.match(errors.join("\n"), /security lens unavailable \(advisory only, continuing\): worker not started: admission-abandoned/);
});

test("W1-T15068 criterion 2: the recon lens reads a lens worker that started exactly as before", async (t: TestContext) => {
  const { errors, runLens } = reconLens(t, () => startedResult("RECON_FINDING: found by security (source: a.ts:1)"));
  assert.equal(await runLens("security"), "RECON_FINDING: found by security (source: a.ts:1)");
  assert.deepEqual(errors, []);
});

// ── the draft synthesizer ─────────────────────────────────────────────────────────────────────────────────────────────

async function draftDue(t: TestContext, worker: () => WorkerResult): Promise<{ due: string[]; outcome: unknown }> {
  const lane: DraftLaneIdentity = { leadDeployment: "gpt-oss-120b", effort: "high", escalationDeployment: "sonnet", escalationEffort: "medium" };
  const proposal: Proposal = { id: "P-15068", summary: "a draft whose worker never starts stays due",
    evidenceAnchors: [{ pattern: "draft input", path: "README.md", description: "fixture anchor" }] };
  const scope = { repository: "o/r" };
  const stateDir = ownedFixtureDir(t, "t15068-draft").dir;
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: [proposal] }));
  const outcomes = await runDraftRung([proposal], "- id: W1-T1\n", { causalScope: scope, log: () => {}, spawn: async () => worker() }, "t15068-draft");
  commitInboxDraftOutcomes({ stateDir, scope, snapshots: [captureInboxDraftSnapshot(proposal, scope)], outcomes, lane, log: () => {} });
  const attemptsPath = join(stateDir, "inbox-draft-attempts.json");
  const attempts = existsSync(attemptsPath) ? JSON.parse(readFileSync(attemptsPath, "utf8")) as Record<string, string> : {};
  return { due: draftsDueOnDaemon([proposal], {}, attempts, 3, undefined, lane).map((p) => p.id), outcome: outcomes[0] };
}

test("W1-T15068 criterion 1: the draft synthesizer records a draft worker that never started as not run, and the proposal stays due", async (t: TestContext) => {
  const { due, outcome } = await draftDue(t, notStartedResult);
  assert.deepEqual((outcome as { refused?: unknown }).refused, { matched: "worker.not_started:admission-abandoned" });
  assert.deepEqual(due, ["P-15068"], "no attempt is keyed for a draft that never ran");
});

test("W1-T15068 criterion 2: the draft synthesizer reads a draft worker that started exactly as before", async (t: TestContext) => {
  const { due } = await draftDue(t, () => startedResult("no fragment", { provider: "cash", model: "gpt-oss-120b", servedModel: "gpt-oss-120b", effort: "high" }));
  assert.deepEqual(due, [], "a draft that really ran keys its attempt");
});

// ── alert-fix ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const ALERT: AlertLaneAlert = { source: "code-scanning", id: "15068", severity: "medium", state: "open", createdAt: "2026-11-26T00:00:00Z",
  summary: "unused variable", url: "https://github.com/acme/remudero/security/code-scanning/15068", path: "src/lib/plain.ts" };
const ALERT_POLICY: AlertPolicy = { actSeverities: ["medium", "low"], criticalPaths: { review: [], gate: [], containment: [], ledger: [], status: [] } };

function alertFixDeps(root: string, worker: () => WorkerResult): AlertFixDispatchDeps {
  return {
    worktreeAdd: () => {}, worktreeRemove: () => {}, renderWorkerSettings: () => join(root, "settings.json"),
    loadMounts: () => ({}) as never, resolveMount: () => ({ model: "sonnet", provider: "claude", effort: "medium", maxTurns: 10 }) as never,
    spawn: async () => worker(),
    ensureTaskTrailer: () => { throw new Error("no PR exists to trail"); }, checkAcceptance: () => ({ ok: true }) as never,
  } as AlertFixDispatchDeps;
}

test("W1-T15068 criterion 1: alert-fix records a fix worker that never started as not run, and the next pass dispatches the alert", async (t: TestContext) => {
  const root = ownedFixtureDir(t, "t15068-alert-fix").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  await assert.rejects(dispatchAlertFixRun("acme", "fixture-repo", { root } as never, ALERT, ledgerPath, "R", alertFixDeps(root, notStartedResult)),
    (error: unknown) => error instanceof WorkerNotStartedError && error.notStarted === "admission-abandoned");
  for (const step of ["alert-fix.no_pr", "alert-fix.error"]) {
    assert.equal(steps(readLedgerLines(ledgerPath)).includes(step), false, `a not-started fix writes no ${step}`);
  }
  const repository = { owner: "acme", repo: "fixture-repo" };
  const withheld = await runAlertLane([ALERT], ALERT_POLICY, { repository, ledgerPath, runId: "R", escalate: () => "unused",
    dispatch: async () => { throw new WorkerNotStartedError("admission-abandoned"); } });
  assert.equal(withheld.dispatched.length, 0);
  const next = await runAlertLane([ALERT], ALERT_POLICY, { repository, ledgerPath, runId: "R2", escalate: () => "unused", dispatch: async () => {} });
  assert.equal(next.dispatched.length, 1, "the next pass dispatches the same alert");
});

test("W1-T15068 criterion 2: alert-fix reads a fix worker that started exactly as before — no PR is alert-fix.no_pr", async (t: TestContext) => {
  const root = ownedFixtureDir(t, "t15068-alert-fix-started").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  await dispatchAlertFixRun("acme", "fixture-repo", { root } as never, ALERT, ledgerPath, "R", alertFixDeps(root, () => startedResult("REPORT\nno PR")));
  const rows = steps(readLedgerLines(ledgerPath));
  assert.equal(rows.filter((step) => step === "alert-fix.no_pr").length, 1, rows.join(", "));
});
