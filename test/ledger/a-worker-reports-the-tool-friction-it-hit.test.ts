import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import { outputContractLines } from "#src/lib/compaction.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import type { GardenLandOpts, GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { PlanOpsRead } from "#src/lib/plan-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { noPrReportExcerpt, parseReport, workerFailureExcerpt } from "#src/lib/worker.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const REPORT = "REPORT\nPR_URL: https://github.com/acme/remudero/pull/42";
const DAY = 24 * 60 * 60 * 1_000;
const START = Date.now();

async function fixture(t: TestContext) {
  assert.ok(existsSync(join(REPO_ROOT, "src", "lib", "papercuts.ts")), "the papercut producer and gardener must be installed");
  const { WORKER_PAPERCUT_STEP, papercutGardenSpec, papercutToolResolver, runPapercutGarden, workerPapercutRows } =
    await import("#src/lib/papercuts.js");
  const { parseWorkerPapercuts } = await import("#src/lib/worker.js");
  const fixtureRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}papercuts-`));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  const root = join(fixtureRoot, "repo");
  const { origin, clone } = originWithClone(root, { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  writeFileSync(join(root, "src", "lib", "worktree-git.ts"), "");
  writeFileSync(join(root, "src", "lib", "github-transport.ts"), "");
  const ledger = join(stateDir, LEDGER_FILENAME);
  writeFileSync(ledger, "");
  let now = START;
  let mints = 0;
  let opened = 0;
  let prState: "open" | "merged" | "closed" = "open";
  let opsRead: PlanOpsRead = { outcome: "off" };
  let readOps = () => opsRead;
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
    identifyTool, readOpsPlan: () => readOps(),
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
    root, stateDir, ledger, landings, scorecards, logReport, spec, WORKER_PAPERCUT_STEP,
    readOpsUsing: (reader: () => PlanOpsRead) => { readOps = reader; },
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
      } else {
        const publisher = gitRepo({ scope: t, cloneFrom: origin.dir });
        const publishedPath = join(publisher.dir, path);
        mkdirSync(dirname(publishedPath), { recursive: true });
        writeFileSync(publishedPath, text);
        publisher.git("add", "--", path);
        publisher.git("commit", "--quiet", "-m", "merge the sealed task");
        publisher.git("push", "--quiet", "origin", "main");
        clone.git("fetch", "--quiet", "origin", "main");
      }
      rmSync(join(root, path));
      prState = "merged";
    },
    opsUnavailable: () => { opsRead = { outcome: "unavailable", reason: "test catalog unavailable" }; },
  };
}

const reported = (tool: string) => `REPORT\nPAPERCUT: tool=${tool} | tried=private-dir/token | expected=ok | happened=secret marker | suggested-fix=private fix`;

test("W1-T15815: a PAPERCUT line naming no tool is refused", async t => {
  const f = await fixture(t);
  const report = "```text\r\nREPORT — quoted example\r\n```\r\nPAPERCUT: tool=gh\r\n" +
    "REPORTING — progress update\r\nPAPERCUT: tool=npm\r\n" +
    "REPORT — implementation complete\r\nPAPERCUT: tool= | tried=unguarded\r\nPAPERCUT: tried=ignored\r\n" +
    "```text\r\nPAPERCUT: tool=gh\r\n~~~\r\nPAPERCUT: tool=git\r\n````\r\n" +
    "    PAPERCUT: tool=npm\r\nPAPERCUT: tool=gh token@example.invalid\r\nPAPERCUT: tool=GIT | happened=private\r\n" +
    "This is not a PAPERCUT: tool=gh\r\nPR_URL: https://github.com/acme/remudero/pull/42\r\nPAPERCUT: tool=gh";
  assert.equal(parseReport(report)?.prUrl, "https://github.com/acme/remudero/pull/42");
  const result = f.logReport("run-one", report);
  assert.deepEqual(result, { recorded: 1, refused: 3 });
  const [row] = readFileSync(f.ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(row.step, f.WORKER_PAPERCUT_STEP);
  assert.equal(row.run_id, "run-one");
  assert.equal(row.task_class, "src");
  assert.equal(row.provider, "claude");
  assert.equal(row.tool, "git");
  assert.match(row.tool_fingerprint, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(row), /unguarded|ignored|private|token@example\.invalid/);

  const explanation = "REPORT: implementation blocked\r\nThe tool was unavailable.";
  const privateLine = `PAPERCUT: tool=git | tried=${"private-action".repeat(400)}`;
  assert.equal(noPrReportExcerpt({ text: explanation, blocks: [privateLine] }), explanation);
  assert.equal(noPrReportExcerpt({ text: `${privateLine}\r\n${explanation}`, blocks: [] }), explanation);
  assert.equal(noPrReportExcerpt({ text: explanation, blocks: [] }), explanation);
  assert.equal(workerFailureExcerpt({ isError: true, stderr: "The tool was unavailable.\n", text: privateLine }), "The tool was unavailable.\n");
});

test("W1-T15815: two runs reporting the same tool fingerprint file one task", async t => {
  const f = await fixture(t);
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

  await t.test("a fetched public landing suppresses a duplicate with a stale checkout", async t => {
    const f = await fixture(t);
    await f.pass();
    f.after(DAY);
    f.logReport("run-one", reported("git"));
    f.logReport("run-two", reported("git"));
    f.after(7 * DAY);
    await f.pass();
    assert.equal(f.mints(), 1);

    const [path] = f.landings[0]!.paths;
    f.merge(false);
    assert.equal(existsSync(join(f.root, path!)), false, "the local checkout and spool lack the merged task");
    f.after(8 * DAY);
    f.logReport("run-three", reported("git"));
    await f.pass();
    assert.equal(f.mints(), 1, "the merged origin is read before reserving a duplicate ID");
    assert.equal(f.landings.length, 1);
  });
});

test("W1-T15815: a silent report writes no papercut row", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.logReport("run-silent", REPORT), { recorded: 0, refused: 0 });
  assert.equal(readFileSync(f.ledger, "utf8"), "");
  assert.equal(parseReport(REPORT)?.prUrl, "https://github.com/acme/remudero/pull/42");
  assert.match(outputContractLines("W1-T15815").join("\n"), /Optional:.*tool problem[\s\S]*PAPERCUT: tool=/);
});

test("papercut filing waits for complete evidence and the other pass to finish", async t => {
  const f = await fixture(t);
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
  const f = await fixture(t);
  writeFileSync(join(f.stateDir, "papercuts-shadow-started-at"), "unreadable");
  await assert.rejects(f.pass(), /shadow start timestamp is unreadable/);
  assert.equal(f.opened(), 0);
  rmSync(f.stateDir, { recursive: true });
  writeFileSync(f.stateDir, "a regular file cannot contain the lock");
  await assert.rejects(f.pass(), { code: "EEXIST" });
  assert.equal(f.opened(), 0);
});

test("a staged finding survives its spool cleanup while the Ops read still names the preceding main", async t => {
  const f = await fixture(t);
  await f.pass();
  f.after(2 * DAY);
  f.logReport("run-one", reported("git"));
  f.logReport("run-two", reported("git"));
  const fingerprint = JSON.parse(readFileSync(f.ledger, "utf8").split("\n")[0]!).tool_fingerprint;
  const staged = join(f.stateDir, "task-files-landing-pending", "plan", "tasks.d");
  mkdirSync(staged, { recursive: true });
  const path = join(staged, "W1-T8999-papercut-git.yaml");
  writeFileSync(path, `- id: W1-T8999\n  origin: papercut:${fingerprint}\n`);
  writeFileSync(`${path}.meta.json`, JSON.stringify({ baseBlob: null, claim: "one repair", proof: "grep: papercut in plan/tasks.d/W1-T8999-papercut-git.yaml" }));
  let read = false;
  f.readOpsUsing(() => {
    read = true;
    rmSync(path);
    rmSync(`${path}.meta.json`);
    return { outcome: "ok", pin: "a".repeat(40), tasks: [], shards: new Map(), sources: new Map() };
  });
  f.after(7 * DAY);
  await f.pass();
  assert.equal(read, true);
  assert.equal(existsSync(path), false);
  assert.equal(f.mints(), 0, "the staged origin already discharges this candidate");
  assert.equal(f.landings.length, 0);
});

test("an unreadable ledger cannot consume any of the seven-day shadow period", async t => {
  const f = await fixture(t);
  const cutAt = fixedClock(START).iso().replace(/[:.]/g, "-");
  const corrupt = join(f.stateDir, `ledger.${cutAt}.ndjson.gz`);
  writeFileSync(corrupt, "this is not a gzip archive");
  await assert.rejects(f.pass(), /worker report ledger is incomplete/);
  assert.equal(existsSync(join(f.stateDir, "papercuts-shadow-started-at")), false);
  rmSync(corrupt);
  f.after(DAY);
  await f.pass();
  assert.equal(f.scorecards.at(-1)?.mode, "shadow");
});
