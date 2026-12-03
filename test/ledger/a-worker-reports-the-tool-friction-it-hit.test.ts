import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { outputContractLines } from "#src/lib/compaction.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { REGISTERED_GARDEN_NAMES, gardenSchedule } from "#src/lib/garden-registry.js";
import type { GardenLandOpts, GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import {
  WORKER_PAPERCUT_STEP, papercutGardenSpec, papercutToolResolver, runPapercutGarden, workerPapercutRows,
} from "#src/lib/papercuts.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { PlanOpsRead } from "#src/lib/plan-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { parseReport, parseWorkerPapercuts, type WorkerResult } from "#src/lib/worker.js";
import { GARDEN_BRANCH_RE, buildRegisteredGarden, runTask } from "#src/run-task.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const REPORT = "REPORT\nPR_URL: https://github.com/acme/remudero/pull/42";
const DAY = 24 * 60 * 60 * 1_000;
const START = Date.now();

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}papercuts-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  const planPath = join(root, "plan", "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  writeFileSync(join(root, "src", "lib", "worktree-git.ts"), "");
  writeFileSync(join(root, "src", "lib", "github-transport.ts"), "");
  const ledger = join(stateDir, LEDGER_FILENAME);
  writeFileSync(ledger, "");
  let now = START;
  let mints = 0;
  let opened = 0;
  let prState: "open" | "merged" | "closed" = "open";
  let opsRead: PlanOpsRead = { outcome: "off" };
  const landings: GardenLandOpts[] = [];
  const scorecards: Array<Record<string, unknown>> = [];
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const identifyTool = papercutToolResolver(root, () => false);
  const deps: GardenerDeps = {
    repoRoot: root, stateDir, clock, seed: 1,
    log: (step, fields) => { if (step === "papercuts.scorecard" && fields) scorecards.push(fields); },
    prState: () => prState,
    openWorkspace: () => {
      opened++;
      return { root, branch: "papercuts-garden-123", land: (opts) => {
        landings.push(opts);
        return "https://github.com/acme/remudero-ops/pull/900";
      }, dispose: () => {} };
    },
  };
  const spec = () => papercutGardenSpec(deps, {
    identifyTool, readOpsPlan: () => opsRead,
    prepareMinter: () => () => `W1-T${9000 + ++mints}`,
  });
  const logReport = (runId: string, body: string) => {
    const { rows, refused } = workerPapercutRows(parseWorkerPapercuts(body), identifyTool, { taskClass: "src", provider: "claude" });
    for (const row of rows) appendLedger(ledger, {
      step: WORKER_PAPERCUT_STEP, run_id: runId, task_id: "W1-T1000", ...row,
    }, { clock: fixedClock(now) });
    return { recorded: rows.length, refused };
  };
  return {
    root, stateDir, ledger, landings, scorecards, logReport, spec,
    pass: () => runPapercutGarden(spec(), deps),
    after: (elapsed: number) => { now = START + elapsed; },
    mints: () => mints,
    opened: () => opened,
    merge: (asOps: boolean) => {
      const path = landings[0]!.paths[0]!;
      const text = readFileSync(join(root, path), "utf8");
      if (asOps) {
        const plan = loadPlanFromYaml(text, path);
        opsRead = { outcome: "ok", pin: "a".repeat(40), tasks: plan.tasks, shards: new Map(), sources: new Map() };
        rmSync(join(root, path));
      }
      prState = "merged";
    },
    opsUnavailable: () => { opsRead = { outcome: "unavailable", reason: "test catalog unavailable" }; },
  };
}

const reported = (tool: string) => `REPORT\nPAPERCUT: tool=${tool} | tried=private-dir/token | expected=ok | happened=secret marker | suggested-fix=private fix`;

test("W1-T15815: a PAPERCUT line naming no tool is refused", t => {
  const f = fixture(t);
  const result = f.logReport("run-one",
    "REPORT\r\nPAPERCUT: tool= | tried=unguarded\r\nPAPERCUT: tried=ignored\r\n" +
    "PAPERCUT: tool=gh token@example.invalid\r\nPAPERCUT: tool=GIT | happened=private\r\n" +
    "This is not a PAPERCUT: tool=gh\r\nPR_URL: https://github.com/acme/remudero/pull/42\r\nPAPERCUT: tool=gh");
  assert.deepEqual(result, { recorded: 1, refused: 3 });
  const [row] = readFileSync(f.ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(row.step, WORKER_PAPERCUT_STEP);
  assert.equal(row.run_id, "run-one");
  assert.equal(row.task_class, "src");
  assert.equal(row.provider, "claude");
  assert.equal(row.tool, "git");
  assert.match(row.tool_fingerprint, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(row), /unguarded|ignored|private|token@example\.invalid/);
});

test("W1-T15815: two runs reporting the same tool fingerprint file one task", async t => {
  const f = fixture(t);
  await f.pass();
  f.after(DAY);
  f.logReport("run-one", reported("GIT"));
  f.logReport("run-one", reported("git"));
  f.logReport("run-one", reported("gh"));
  await f.pass();
  assert.deepEqual(f.scorecards.at(-1)?.recurring_tools, [], "two mentions by one run are insufficient");
  const firstRun = readFileSync(f.ledger, "utf8");
  f.after(2 * DAY);
  const cutAt = fixedClock(START + 2 * DAY).iso().replace(/[:.]/g, "-");
  writeFileSync(join(f.stateDir, `ledger.${cutAt}.ndjson.gz`), gzipSync(firstRun));
  writeFileSync(f.ledger, "");
  f.logReport("run-two", reported("git"));
  await f.pass();
  assert.deepEqual(f.scorecards.at(-1)?.recurring_tools, [{
    tool: "git", tool_fingerprint: JSON.parse(firstRun.split("\n")[0]!).tool_fingerprint,
    distinct_runs: 2,
  }]);
  assert.equal(f.scorecards.at(-1)?.mode, "shadow");
  assert.equal(f.opened(), 0);
  assert.equal(f.mints(), 0);

  f.after(7 * DAY - 1);
  await f.pass();
  assert.equal(f.opened(), 0, "a fresh child sees the persisted shadow start");
  f.after(7 * DAY);
  await f.pass();
  assert.equal(f.scorecards.at(-1)?.mode, "filing");
  assert.equal(f.landings.length, 1);
  assert.equal(f.mints(), 1);
  const [path] = f.landings[0]!.paths;
  const text = readFileSync(join(f.root, path!), "utf8");
  const [task] = loadPlanFromYaml(text, path!).tasks;
  assert.match(task!.origin!, /^papercut:[a-f0-9]{64}$/);
  assert.equal(task!.files?.[0], "src/lib/worktree-git.ts");
  assert.equal(task!.verify, "human");
  assert.match(text, /run-one, run-two/);
  assert.doesNotMatch(text, /private-dir|secret marker|private fix/);

  f.merge(true);
  f.after(8 * DAY);
  f.logReport("run-three", reported("git"));
  await f.pass();
  assert.equal(f.landings.length, 1, "the ops plan's same origin suppresses another task after merge");
  assert.equal(f.mints(), 1);
});

test("W1-T15815: a silent report writes no papercut row", t => {
  const f = fixture(t);
  assert.deepEqual(f.logReport("run-silent", REPORT), { recorded: 0, refused: 0 });
  assert.equal(readFileSync(f.ledger, "utf8"), "");
  assert.equal(parseReport(REPORT)?.prUrl, "https://github.com/acme/remudero/pull/42");
  assert.match(outputContractLines("W1-T15815").join("\n"), /Optional:.*tool problem[\s\S]*PAPERCUT: tool=/);
});

test("the papercut garden is dispatched off-loop and its own plan branch is recognized", async t => {
  const f = fixture(t);
  assert.ok(REGISTERED_GARDEN_NAMES.includes("papercuts"));
  assert.ok(gardenSchedule("papercuts").intervalFor(1) > 1);
  assert.ok(GARDEN_BRANCH_RE.test("papercuts-garden-123"));
  const logs: string[] = [];
  const garden = await buildRegisteredGarden("papercuts", {
    config: { root: f.root } as Parameters<typeof buildRegisteredGarden>[1]["config"], repoRoot: REPO_ROOT,
    owner: "acme", repo: "remudero", log: (step) => { logs.push(step); }, raiseDuplicate: () => "unexpected",
  });
  assert.equal(await garden.due?.(), true);
  await garden();
  assert.ok(logs.includes("papercuts.scorecard"));
  assert.equal(await garden.due?.(), false);
});

test("papercut filing waits for complete evidence and the other pass to finish", async t => {
  const f = fixture(t);
  const lock = acquireDrainLock(join(f.stateDir, "papercuts-garden.lock"));
  try {
    await f.pass();
    assert.deepEqual(f.scorecards, []);
  } finally {
    lock.release();
  }
  await f.pass();
  f.after(2 * DAY);
  f.logReport("run-one", reported("git"));
  f.logReport("run-two", reported("git"));
  f.after(7 * DAY);
  f.opsUnavailable();
  await assert.rejects(f.pass(), /ops plan is unavailable/);
  assert.equal(f.opened(), 0);
});

test("unreadable shadow state or an unavailable lock path never starts a filing", async t => {
  const f = fixture(t);
  writeFileSync(join(f.stateDir, "papercuts-shadow-started-at"), "unreadable");
  await assert.rejects(f.pass(), /shadow start timestamp is unreadable/);
  assert.equal(f.opened(), 0);
  rmSync(f.stateDir, { recursive: true });
  writeFileSync(f.stateDir, "a regular file cannot contain the lock");
  await assert.rejects(f.pass(), { code: "EEXIST" });
  assert.equal(f.opened(), 0);
});

test("the implement command ledgers the actual terminal worker report", async t => {
  const f = fixture(t);
  const remote = gitRepo({ bare: true, kind: "papercuts-origin" });
  const seed = gitRepo({ kind: "papercuts-seed" });
  t.after(() => { seed.cleanup(); remote.cleanup(); });
  mkdirSync(join(seed.dir, "plan"));
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), "[]\n");
  seed.git("add", "plan/tasks.yaml");
  seed.git("commit", "-m", "seed an empty plan");
  seed.addRemote("origin", remote.dir);
  seed.git("push", "--quiet", "origin", "HEAD:main");
  const checkout = gitRepo({ cloneFrom: remote.dir, kind: "papercuts-checkout" });
  mkdirSync(join(f.root, "repos"), { recursive: true });
  renameSync(checkout.dir, join(f.root, "repos", "remudero"));
  const planPath = join(f.root, "implement.yaml");
  const taskId = "T-PAPERCUT";
  writeFileSync(planPath, [
    `- id: ${taskId}`, "  title: report a tool problem", "  repo: remudero", "  type: implement",
    "  verify: auto", "  risk: medium", "  files: [src/lib/tool.ts]", "  origin: test", "  status: queued", "",
  ].join("\n"));
  const epoch = START;
  const branch = `run-${taskId}-${epoch}`;
  const gh = ghShim([
    { when: "headRefName", stdout: JSON.stringify({ headRefName: branch }) },
    { when: "statusCheckRollup", stdout: '{"statusCheckRollup":[{"name":"ci","conclusion":"FAILURE"}]}' },
    { when: "/check-runs", stdout: '{"check_runs":[{"name":"ci","status":"completed","conclusion":"failure"}]}' },
    { when: "/status", stdout: '{"state":"failure","statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify({ number: 42, state: "open", merged: false, head: { sha: "deadbee", ref: branch } }) },
    { when: "body", stdout: '{"body":""}' },
  ], { kind: "papercuts-gh", parent: f.root });
  const previousPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${previousPath}`;
  const now = t.mock.method(Date, "now", () => epoch);
  let calls = 0;
  const worker = (text: string): WorkerResult => ({
    text, provider: "codex", sessionId: "papercuts-test", costUsd: 0, numTurns: 1, blocks: [],
    stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
    childEnvKeys: [], model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  });
  try {
    await withLiveWritesAllowed(() => runTask(taskId, {
      skipGitSync: true, planPath,
      config: { claudeBin: "/bin/true", root: f.root, installRoot: REPO_ROOT } as Config,
      github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
      spawn: async () => worker(++calls === 1 ? "RECON REPORT\nOBSERVED: -\nINFERRED: -\nCOULDN'T-VERIFY: -\n"
        : `${reported("rmd preflight")}\nPR_URL: https://github.com/acme/remudero/pull/42\n`),
      containmentExec: async (token) => ({
        transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0,
      }),
      isolationExec: async () => ({
        transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
        aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0,
      }),
    }));
  } finally {
    now.mock.restore();
    process.env.PATH = previousPath;
  }
  const rows = readFileSync(f.ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const papercuts = rows.filter(row => row.step === WORKER_PAPERCUT_STEP);
  assert.equal(papercuts.length, 1);
  assert.equal(papercuts[0].run_id, `${taskId}-${epoch}`);
  assert.equal(papercuts[0].tool, "rmd preflight");
  assert.equal(papercuts[0].provider, "codex");
  assert.equal(papercuts[0].task_class, "src");
  assert.doesNotMatch(JSON.stringify(papercuts[0]), /private-dir|secret marker|private fix/);
});
