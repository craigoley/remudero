import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import * as compaction from "#src/lib/compaction.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { landTaskFilesAsync, stagedTaskFiles, type LandTaskFilesOpts } from "#src/lib/feedback-landing.js";
import { gardenStatePath, type GardenCheckoutAsync, type GardenLandOpts, type GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { PlanOpsRead } from "#src/lib/plan-gardener.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  GENERIC_ROUTE_TOOL_BOUNDS, IMPLEMENT_CASH_TOOLS, IMPLEMENT_CLAUDE_TOOLS, WORKER_RULE_TOOL_NAME,
  noPrReportExcerpt, parseReport, workerFailureExcerpt,
} from "#src/lib/worker.js";
import { OPENWEIGHT_FUNCTIONS } from "#src/lib/worker-provider.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const REPORT = "REPORT\nPR_URL: https://github.com/acme/remudero/pull/42";
const BOOT_SCRIPT = "scripts/core-boot-causes.mts";
const REMOVED_WORKFLOW = ".github/workflows/node-pin-follows-the-image.yml";
const trackedToolPaths = [
  BOOT_SCRIPT, "scripts/host-parity.ts", "scripts/fleet-heartbeat.sh", "scripts/acceptance-author-gate.mjs",
  "scripts/lib/evidence-fd-exchange.py", "scripts/lib/evidence-fd-snapshot.py", ".github/workflows/ci.yml",
];
const DAY = 24 * 60 * 60 * 1_000;
const START = Date.now();

async function fixture(t: TestContext) {
  assert.ok(existsSync(join(REPO_ROOT, "src", "lib", "papercuts.ts")), "the papercut producer and gardener must be installed");
  const { WORKER_PAPERCUT_STEP, papercutGardenSpec, papercutToolResolver, readPapercutRepositoryPaths, runPapercutGarden, workerPapercutRows } =
    await import("#src/lib/papercuts.js");
  const { parseWorkerPapercuts } = await import("#src/lib/worker.js");
  const fixtureRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}papercuts-`));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  const root = join(fixtureRoot, "repo");
  const seed: Record<string, string> = {
    "plan/tasks.yaml": "[]\n",
    "docs/sample.mts": "// A script-shaped fixture outside the tool directories.\n",
    "scripts/companion.md": "# Script maintenance notes\n",
    [REMOVED_WORKFLOW]: "name: fixture workflow\njobs: {}\n",
  };
  for (const path of [
    ...trackedToolPaths, "scripts/lib/evidence-storage.d.mts", "scripts/test-tier-manifest.json",
    "docs/research/core-container-recycles.md",
  ]) {
    seed[path] = readFileSync(join(REPO_ROOT, path), "utf8");
  }
  const { origin, clone } = originWithClone(root, { scope: t, seed });
  symlinkSync("core-boot-causes.mts", join(root, "scripts/linked.mts"));
  clone.git("add", "scripts/linked.mts");
  clone.git("commit", "--quiet", "-m", "seed a tracked symlink");
  writeFileSync(join(root, "scripts/untracked.mts"), "");
  mkdirSync(join(root, "scripts/subfolder.mts"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  writeFileSync(join(root, "src", "lib", "worktree-git.ts"), "");
  writeFileSync(join(root, "src", "lib", "github-transport.ts"), "");
  writeFileSync(join(root, "src", "lib", "worker-provider.ts"), "");
  const ledger = join(stateDir, LEDGER_FILENAME);
  writeFileSync(ledger, "");
  let now = START;
  let mints = 0;
  let opened = 0;
  let prState: "open" | "merged" | "closed" = "open";
  let opsRead: PlanOpsRead = { outcome: "off" };
  let readOps = () => opsRead;
  let land: GardenCheckoutAsync["land"] = async () => "https://github.com/acme/remudero-ops/pull/900";
  const landings: GardenLandOpts[] = [];
  const scorecards: Array<Record<string, unknown>> = [];
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const workerTools = {
    claude: [...IMPLEMENT_CLAUDE_TOOLS, ...Object.values(GENERIC_ROUTE_TOOL_BOUNDS).flat(), WORKER_RULE_TOOL_NAME],
    cash: OPENWEIGHT_FUNCTIONS,
  };
  const repositoryPaths = await readPapercutRepositoryPaths(root);
  const identifyTool = papercutToolResolver(root, () => false, { ...workerTools, repositoryPaths });
  const deps: GardenerDeps = {
    repoRoot: root, stateDir, clock, seed: 1,
    log: (step, fields) => { if (step === "papercuts.scorecard" && fields) scorecards.push(fields); },
    prState: () => prState,
    openWorkspace: async () => {
      opened++;
      return { root, branch: "papercuts-garden-123", land: (opts) => {
        landings.push(opts);
        return land(opts);
      }, dispose: async () => {} };
    },
  };
  const spec = () => papercutGardenSpec(deps, {
    identifyTool: async (publicCommit) => papercutToolResolver(root, () => false, {
      ...workerTools,
      repositoryPaths: publicCommit ? await readPapercutRepositoryPaths(root, publicCommit) : undefined,
    }),
    readOpsPlan: () => readOps(),
    prepareMinter: () => () => `W1-T${9000 + ++mints}`,
  });
  const logReport = (runId: string, body: string, provider = "claude") => {
    const { rows, refused } = workerPapercutRows(parseWorkerPapercuts(body), identifyTool, { taskClass: "src", provider });
    for (const row of rows) appendLedger(ledger, {
      step: WORKER_PAPERCUT_STEP, run_id: runId, task_id: "W1-T1000", ...row,
    }, { clock: fixedClock(now) });
    return { recorded: rows.length, refused };
  };
  return {
    root, stateDir, ledger, landings, scorecards, identifyTool, logReport, spec, clock, WORKER_PAPERCUT_STEP,
    async toolWithoutRepository(value: string) {
      const missingPaths = await readPapercutRepositoryPaths(join(root, "missing"));
      return papercutToolResolver(root, () => false, { ...workerTools, repositoryPaths: missingPaths })(value);
    },
    landUsing: (publish: GardenCheckoutAsync["land"]) => { land = publish; },
    readOpsUsing: (reader: () => PlanOpsRead) => { readOps = reader; },
    pass: () => runPapercutGarden(spec(), deps),
    after: (elapsed: number) => { now = START + elapsed; },
    removeTools: (paths: readonly string[], laggingCheckout = false) => {
      const previousHead = clone.git("rev-parse", "HEAD");
      clone.git("rm", "--quiet", "--", ...paths);
      clone.git("commit", "--quiet", "-m", "remove superseded tool files");
      clone.git("push", "--quiet", "origin", "main");
      clone.git("fetch", "--quiet", "origin", "main");
      if (laggingCheckout) clone.git("checkout", "--quiet", "--detach", previousHead);
    },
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

const reported = (tool: string, symptom = "crashed") => `REPORT\nPAPERCUT: tool=${tool} | symptom=${symptom} | tried=private-dir/token | expected=ok | happened=secret marker | suggested-fix=private fix`;

/** The identity a finding is filed under: the tool and the symptom its runs share. */
const findingOf = (tool: string, symptom = "crashed") => createHash("sha256").update(`${tool}\n${symptom}`).digest("hex");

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

  const prUrl = "https://github.com/acme/remudero/pull/42";
  const inReport = (heading: string) => `${heading}\nPAPERCUT: tool=git\nPR_URL: ${prUrl}`;
  for (const heading of [
    "REPORT (implementation complete)", "## **REPORT (implementation complete)**",
    "**REPORT** (implementation complete)", "REPORT (implementation complete): checked",
    "REPORT [checks complete]", "## __REPORT [checks complete]__ ##", "_REPORT (unit_test complete)_",
    "REPORT:", "REPORT — replacement ready", "REPORT\n------", "**REPORT**\n======",
    "### REPORT ###", "### REPORT: ready ###", "   ## REPORT — ready ##", "**REPORT**", "**REPORT**: ready",
    "**REPORT:** ready", "**REPORT — ready**", "**REPORT: tests passed** and ready", "__REPORT:__", "*report*", "_REPORT_",
    "***REPORT***:", "___REPORT___", "## **REPORT** ##",
  ]) {
    assert.equal(parseReport(inReport(heading))?.prUrl, prUrl);
    assert.deepEqual(f.logReport("styled-run", inReport(heading)), { recorded: 1, refused: 0 }, heading);
  }
  for (const example of [
    "", "REPORTER (build output)", "REPORTING [changes]", "REPORT (missing close", "REPORT [missing close",
    "## **RECON REPORT (implementation complete)**", "> REPORT (implementation complete)",
    "REPORT (implementation complete) is an example",
    "> **REPORT**", "- **REPORT**", "`REPORT`", "    REPORT", "\t# REPORT", "####### REPORT",
    "**REPORT_**", "**REPORT___", "*RECON REPORT*", "**REPORTING**", "**REPORT** generation started",
    "Some prose quotes **REPORT**", "```md\n**REPORT**\n```",
  ]) {
    assert.deepEqual(f.logReport("example-run", inReport(example)), { recorded: 0, refused: 0 }, example);
  }
  assert.deepEqual(f.logReport("cash-check", reported("run_check"), "cash"), { recorded: 1, refused: 0 });
  for (const path of trackedToolPaths) {
    assert.deepEqual(f.logReport("documented-script", reported(path), "codex"), { recorded: 1, refused: 0 }, path);
  }
  for (const unknown of [
    "scripts/lib/evidence-storage.d.mts", "scripts/test-tier-manifest.json", "scripts/linked.mts",
    "scripts/untracked.mts", "scripts/subfolder.mts", "./scripts/core-boot-causes.mts", "scripts/../scripts/core-boot-causes.mts",
    "scripts/companion.md", "docs/sample.mts", "docs/research/core-container-recycles.md", join(f.root, BOOT_SCRIPT),
  ]) {
    assert.deepEqual(f.logReport("unregistered-path", reported(unknown), "codex"), { recorded: 0, refused: 1 }, unknown);
  }
  assert.deepEqual(await f.toolWithoutRepository("git"), { name: "git", owner: "src/lib/worktree-git.ts" });
  assert.equal(await f.toolWithoutRepository(BOOT_SCRIPT), undefined);
  for (const declared of IMPLEMENT_CASH_TOOLS) {
    const wireName = OPENWEIGHT_FUNCTIONS[declared]!.name;
    const owner = { name: wireName, owner: "src/lib/worker-provider.ts" };
    assert.deepEqual(f.identifyTool(declared, "cash"), owner, declared);
    assert.deepEqual(f.identifyTool(wireName), owner, wireName);
  }
  for (const declared of [...IMPLEMENT_CLAUDE_TOOLS, WORKER_RULE_TOOL_NAME]) {
    const name = declared.toLowerCase();
    assert.deepEqual(f.identifyTool(declared, "claude"), {
      name, owner: name === "bash" ? "src/lib/worker-provider.ts" : "src/lib/worker.ts",
    });
  }
  for (const name of ["webfetch", "websearch"]) {
    assert.deepEqual(f.identifyTool(name), { name, owner: "src/lib/worker.ts" });
  }
  assert.deepEqual(f.identifyTool("exec_command", "codex"), f.identifyTool("Bash", "codex"));
  assert.deepEqual(f.identifyTool("apply_patch", "codex"), { name: "apply_patch", owner: "src/lib/worker-provider.ts" });
  for (const unknown of ["run_check unit_test", "apply_patch private.diff", "mcp__unrelated__rule", "web_search", "unknown_tool"]) {
    assert.deepEqual(f.logReport("unregistered-tool", reported(unknown), "cash"), { recorded: 0, refused: 1 }, unknown);
  }
  const rows = readFileSync(f.ledger, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const cash = rows.find(row => row.run_id === "cash-check");
  assert.equal(cash?.tool, "run_check");
  assert.equal(cash?.provider, "cash");
  assert.doesNotMatch(JSON.stringify(cash), /private-dir|secret marker|private fix/);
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
    tool: "git", tool_fingerprint: JSON.parse(firstRun.split("\n")[0]!).tool_fingerprint, symptom: "crashed",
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
  assert.match(text, /run-one \(claude, \d{4}-\d{2}-\d{2}\),\s+run-two \(claude, \d{4}-\d{2}-\d{2}\)/);
  assert.doesNotMatch(text, /private-dir|secret marker|private fix/);

  f.merge(true);
  f.after(8 * DAY);
  f.logReport("run-three", reported("git"));
  await f.pass();
  assert.equal(f.landings.length, 1, "the ops plan's same origin suppresses another task after merge");
  assert.equal(f.mints(), 1);

  await t.test("cash aliases file at the adapter and do not combine with similarly named Claude tools", async t => {
    const f = await fixture(t);
    await f.pass();
    f.after(DAY);
    f.logReport("cash-declared", reported("RunCheck"), "cash");
    f.logReport("cash-wire", reported("run_check"), "cash");
    f.logReport("cash-read", reported("Read"), "cash");
    f.logReport("claude-read", reported("Read"), "claude");
    f.after(7 * DAY);
    await f.pass();
    assert.equal(f.mints(), 1);
    assert.equal(f.landings.length, 1);
    assert.equal(f.landings[0]?.paths.length, 1);
    const path = f.landings[0]!.paths[0]!;
    const [task] = loadPlanFromYaml(readFileSync(join(f.root, path), "utf8"), path).tasks;
    assert.equal(task?.files?.[0], "src/lib/worker-provider.ts");
    assert.match(task?.title ?? "", /run_check: crashed$/);
  });

  await t.test("a tracked script round-trips through the ledger to its own shard", async t => {
    const f = await fixture(t);
    await f.pass();
    f.after(DAY);
    f.logReport("codex-script", reported(BOOT_SCRIPT), "codex");
    f.logReport("claude-script", reported(BOOT_SCRIPT));
    f.after(7 * DAY);
    await f.pass();
    assert.equal(f.mints(), 1);
    const path = f.landings[0]!.paths[0]!;
    const [task] = loadPlanFromYaml(readFileSync(join(f.root, path), "utf8"), path).tasks;
    assert.equal(task?.files?.[0], BOOT_SCRIPT);
    assert.match(task?.title ?? "", /scripts\/core-boot-causes\.mts: crashed$/);
  });

  await t.test("removed tools retain their measured recurrence and cannot own a new filing", async t => {
    const f = await fixture(t);
    await f.pass();
    f.after(DAY);
    for (const path of [BOOT_SCRIPT, REMOVED_WORKFLOW]) {
      assert.deepEqual(f.logReport("run-observed-one", reported(path)), { recorded: 1, refused: 0 });
      assert.deepEqual(f.logReport("run-observed-two", reported(path), "codex"), { recorded: 1, refused: 0 });
    }
    f.removeTools([BOOT_SCRIPT, REMOVED_WORKFLOW]);
    const forgedAlias = `./${REMOVED_WORKFLOW}`;
    const baseRow = { step: f.WORKER_PAPERCUT_STEP, task_id: "W1-T1000", symptom: "crashed", provider: "claude", task_class: "src" };
    const write = (run_id: string, tool: string, tool_fingerprint: string) =>
      appendLedger(f.ledger, { ...baseRow, run_id, tool, tool_fingerprint }, { clock: f.clock });
    write("run-wrong-hash", REMOVED_WORKFLOW, "0".repeat(64));
    const aliasFingerprint = createHash("sha256").update(forgedAlias).digest("hex");
    write("run-bad-alias-one", forgedAlias, aliasFingerprint);
    write("run-bad-alias-two", forgedAlias, aliasFingerprint);
    f.after(7 * DAY);
    await f.pass();
    assert.equal(f.scorecards.at(-1)?.mode, "filing");
    const recurring = f.scorecards.at(-1)?.recurring_tools as Array<{ tool: string; distinct_runs: number }>;
    assert.deepEqual(recurring.map(row => [row.tool, row.distinct_runs]), [[REMOVED_WORKFLOW, 2], [BOOT_SCRIPT, 2]]);
    assert.equal(f.opened(), 0);
    assert.equal(f.mints(), 0);
    assert.equal(f.landings.length, 0);
  });

  await t.test("a lagging checkout cannot file a tool that fetched main removed", async t => {
    const f = await fixture(t);
    await f.pass();
    f.after(DAY);
    f.logReport("run-one", reported(REMOVED_WORKFLOW));
    f.logReport("run-two", reported(REMOVED_WORKFLOW));
    f.removeTools([REMOVED_WORKFLOW], true);
    assert.ok(existsSync(join(f.root, REMOVED_WORKFLOW)), "the install checkout still holds the removed workflow");
    f.after(7 * DAY);
    await f.pass();
    const recurring = f.scorecards.at(-1)?.recurring_tools as Array<{ tool: string; distinct_runs: number }>;
    assert.deepEqual(recurring.map(row => [row.tool, row.distinct_runs]), [[REMOVED_WORKFLOW, 2]]);
    assert.equal(f.mints(), 0);
    assert.equal(f.landings.length, 0);
  });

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

  await t.test("a sealed filing survives watch release and closure without a merge", async t => {
    const f = await fixture(t);
    const { clone: ops } = originWithClone(join(f.root, "ops"), { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
    const url = "https://github.com/acme/remudero-ops/pull/900";
    let closed = false;
    let opened = 0;
    let preflightTimedOut = true;
    const options: LandTaskFilesOpts = {
      stateRoot: f.root, clock: f.clock,
      targetRepository: { owner: "acme", repo: "remudero-ops" },
      gh: args => {
        if (args[0] === "pr" && args[1] === "list") return "[]";
        if (args[0] === "pr" && args[1] === "create") { opened++; return url; }
        if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: closed ? "CLOSED" : "OPEN" });
        assert.fail(`unexpected GitHub call ${args.join(" ")}`);
      },
      sourceRepository: { owner: "acme", repo: "remudero" },
      planPrPreflight: async () => ({ ok: true, failures: [], unreadable: [], ...(preflightTimedOut ? { timedOut: [] } : {}) }),
      log: (step, fields) => appendLedger(f.ledger, { ...fields, step, run_id: "ops-landing", task_id: "W1-T1000" }, { clock: f.clock }),
    };
    const flush = () => withLiveWritesAllowed(() => landTaskFilesAsync(ops.dir, [], options));
    f.landUsing(async opts => {
      const inputs = opts.paths.map(relPath => {
        const content = readFileSync(join(f.root, relPath), "utf8");
        const [task] = loadPlanFromYaml(content, relPath).tasks;
        return { relPath, content, claim: "file the original tool fingerprint", proof: `grep: ${task!.origin} in ${relPath}`, newFile: true as const };
      });
      const result = await withLiveWritesAllowed(() => landTaskFilesAsync(ops.dir, inputs, { ...options, stageOnly: true }));
      if (result.refused.length > 0) return { refused: result.refused };
      return { waiting: { paths: result.waiting, stateRoot: f.root, filed: true } };
    });
    await f.pass();
    f.after(DAY);
    f.logReport("run-one", reported("git"));
    f.logReport("run-two", reported("git"));
    const fingerprint = findingOf("git");
    const name = `W1-T9999-papercut-${fingerprint.slice(0, 16)}.yaml`;
    const candidate = `plan/tasks.d/${name}`;
    const apparentReceipt = { branch: "task-files-landing", pr_url: url, files: [candidate] };
    options.log!("task_files_landing.waiting", apparentReceipt);
    for (const fields of [
      { ...apparentReceipt, branch: "feedback-landing" },
      { ...apparentReceipt, branch: "task-files-landing-worker" },
      { ...apparentReceipt, pr_url: "not a PR URL" },
      { ...apparentReceipt, files: candidate },
      { ...apparentReceipt, files: [null, `test/${name}`] },
    ]) options.log!("task_files_landing.opened", fields);
    f.after(7 * DAY);
    await f.pass();
    assert.equal(f.landings.length, 1, "nonreceipts do not prevent an initial filing");
    assert.deepEqual(stagedTaskFiles(f.root), [], "a preflight refusal was never accepted or staged");
    assert.equal(opened, 0);
    f.after(7.25 * DAY);
    f.logReport("run-after-preflight", reported("git"));
    preflightTimedOut = false;
    await f.pass();
    assert.equal(f.landings.length, 2, "the preflight-refused finding remains eligible");
    const mintsAtAcceptance = f.mints();
    const [path] = f.landings[1]!.paths;
    assert.deepEqual(stagedTaskFiles(f.root), [{ relPath: path }], "the separate sealed publisher has not accepted the staged file yet");
    assert.equal(opened, 0);
    f.after(7.5 * DAY);
    const landed = await flush();
    assert.equal(landed.prUrl, url);
    assert.deepEqual(landed.landed, [path]);
    assert.deepEqual(stagedTaskFiles(f.root), [{ relPath: path, prUrl: url }]);
    const rows = readFileSync(f.ledger, "utf8").trimEnd().split("\n");
    const receipt = rows.find(line => {
      const row = JSON.parse(line);
      return row.step === "task_files_landing.opened" && Array.isArray(row.files) && row.files.includes(path);
    });
    assert.ok(receipt, "the independent flush recorded its own acceptance receipt");
    const cutAt = f.clock.iso().replace(/[:.]/g, "-");
    const archive = join(f.stateDir, `ledger.${cutAt}.ndjson.gz`);
    writeFileSync(archive, gzipSync(receipt + "\n"));
    writeFileSync(f.ledger, rows.filter(line => line !== receipt).join("\n") + "\n");

    const gardener = gardenStatePath(f.stateDir, "papercuts");
    await f.pass();
    assert.equal(JSON.parse(readFileSync(gardener, "utf8")).pending?.prUrl, url);
    f.after(9 * DAY);
    await f.pass();
    assert.equal(JSON.parse(readFileSync(gardener, "utf8")).pending, undefined, "the open PR watch was released");
    rmSync(archive);
    closed = true;
    const abandoned = await flush();
    assert.deepEqual(abandoned.setAside.map(file => file.path), [path]);
    assert.deepEqual(stagedTaskFiles(f.root), []);
    assert.doesNotMatch(ops.git("ls-tree", "-r", "origin/main"), /papercut-/);
    f.after(10 * DAY);
    f.logReport("run-three", reported("git"));
    await f.pass();
    assert.equal(f.mints(), mintsAtAcceptance, "an accepted fingerprint must survive set-aside and receipt archive pruning");
    assert.equal(f.landings.length, 2, "the garden never redrafts the previously accepted filing");
    assert.equal(opened, 1);
  });
});

test("tool-symptom criterion 1: a reported symptom from the list reaches its ledger row", async t => {
  const f = await fixture(t);
  assert.ok(compaction.PAPERCUT_SYMPTOMS.length > 1);
  const [example] = /`PAPERCUT: tool=[^`]*`/.exec(compaction.PAPERCUT_REPORT_CONTRACT) ?? [];
  assert.match(example ?? "", /\| symptom=<word> \|/, "the contract asks for the word on the line itself");
  for (const symptom of compaction.PAPERCUT_SYMPTOMS) {
    assert.ok(compaction.PAPERCUT_REPORT_CONTRACT.includes(symptom), `the contract offers ${symptom}`);
    assert.deepEqual(f.logReport(`run-${symptom}`, reported("git", symptom)), { recorded: 1, refused: 0 });
    const row = readLedgerLines(f.ledger).at(-1)!;
    assert.equal(row.symptom, symptom);
    assert.equal(row.tool, "git");
  }
  const lines = "REPORT\nPAPERCUT: tool=git | symptom=crashed\nPAPERCUT: tool=git | Symptom = Too-Slow | tried=x";
  assert.deepEqual(f.logReport("run-both", lines), { recorded: 2, refused: 0 });
  assert.deepEqual(readLedgerLines(f.ledger).slice(-2).map(row => row.symptom), ["crashed", "too-slow"]);
});

test("tool-symptom criterion 2: two runs with one symptom file a task that names it", async t => {
  const f = await fixture(t);
  await f.pass();
  f.after(DAY);
  f.logReport("run-one", reported("git", "wrong-answer"));
  f.logReport("run-two", reported("git", "wrong-answer"), "codex");
  f.after(7 * DAY);
  await f.pass();
  assert.equal(f.landings.length, 1);
  assert.equal(f.landings[0]!.paths.length, 1);
  const path = f.landings[0]!.paths[0]!;
  const [task] = loadPlanFromYaml(readFileSync(join(f.root, path), "utf8"), path).tasks;
  assert.equal(task!.origin, `papercut:${findingOf("git", "wrong-answer")}`);
  assert.equal(task!.title, "Fix the recurring worker tool problem with git: wrong-answer");
  assert.match(task!.design ?? "", /reported wrong-answer for git/);
  const day = new Date(START + DAY).toISOString().slice(0, 10);
  const rationale = (task!.rationale ?? "").replace(/\s+/g, " ");
  assert.ok(rationale.includes(`that reported wrong-answer for git: run-one (claude, ${day}), run-two (codex, ${day}).`), rationale);

  f.merge(true);
  f.after(8 * DAY);
  f.logReport("run-three", reported("git", "timed-out"));
  f.logReport("run-four", reported("git", "timed-out"));
  await f.pass();
  assert.equal(f.landings.length, 2, "a second symptom of a tool that was filed once is its own problem");
  const second = f.landings[1]!.paths[0]!;
  assert.match(loadPlanFromYaml(readFileSync(join(f.root, second), "utf8"), second).tasks[0]!.title, /git: timed-out$/);
});

test("tool-symptom criterion 3: different or missing symptoms file nothing and are counted", async t => {
  const f = await fixture(t);
  await f.pass();
  f.after(DAY);
  f.logReport("run-one", reported("git", "crashed"));
  f.logReport("run-two", reported("git", "too-slow"));
  f.logReport("run-one", "REPORT\nPAPERCUT: tool=gh | tried=x");
  f.logReport("run-two", "REPORT\nPAPERCUT: tool=gh | tried=x");
  f.logReport("run-lone", reported("npm", "crashed"));
  const old = { step: f.WORKER_PAPERCUT_STEP, task_id: "W1-T1000", provider: "claude", task_class: "src",
    tool: "node", tool_fingerprint: createHash("sha256").update("node").digest("hex") };
  for (const run_id of ["run-old-one", "run-old-two"]) appendLedger(f.ledger, { ...old, run_id }, { clock: f.clock });
  f.after(7 * DAY);
  await f.pass();
  const scorecard = f.scorecards.at(-1)!;
  assert.equal(scorecard.mode, "filing");
  assert.deepEqual(scorecard.recurring_tools, []);
  assert.deepEqual(scorecard.unshared_tools, [
    { tool: "gh", distinct_runs: 2, unlisted_runs: 2 },
    { tool: "git", distinct_runs: 2, unlisted_runs: 0 },
    { tool: "node", distinct_runs: 2, unlisted_runs: 2 },
  ]);
  assert.equal(f.opened(), 0);
  assert.equal(f.mints(), 0);
});

test("tool-symptom criterion 3: a symptom two runs share hides none of that tool's other reports", async t => {
  const f = await fixture(t);
  await f.pass();
  f.after(DAY);
  f.logReport("run-one", reported("git", "crashed"));
  f.logReport("run-two", reported("git", "crashed"));
  f.logReport("run-two", "REPORT\nPAPERCUT: tool=git | tried=x");
  f.logReport("run-three", "REPORT\nPAPERCUT: tool=git | tried=x");
  f.logReport("run-four", reported("git", "too-slow"));
  f.logReport("run-one", reported("gh", "crashed"));
  f.logReport("run-two", reported("gh", "crashed"));
  f.logReport("run-three", reported("gh", "too-slow"));
  f.after(7 * DAY);
  await f.pass();
  const scorecard = f.scorecards.at(-1)!;
  assert.deepEqual((scorecard.recurring_tools as Array<Record<string, unknown>>).map(({ tool, symptom, distinct_runs }) => [tool, symptom, distinct_runs]),
    [["gh", "crashed", 2], ["git", "crashed", 2]]);
  assert.deepEqual(scorecard.unshared_tools, [{ tool: "git", distinct_runs: 3, unlisted_runs: 2 }],
    "the three git runs with another or no symptom are counted; the one other gh report is not yet two");
});

test("tool-symptom criterion 4: invariant: symptom text outside the list never leaves the report", async t => {
  const f = await fixture(t);
  await f.pass();
  f.after(DAY);
  const outside = ["private-word", "crashed at /private-dir/token", "crashed, private-word", "", "constructor", "CRASHED!"];
  for (const [index, symptom] of outside.entries()) f.logReport(`run-${index}`, reported("git", symptom));
  const rows = readLedgerLines(f.ledger).filter(row => row.step === f.WORKER_PAPERCUT_STEP);
  assert.deepEqual(rows.map(row => row.symptom), outside.map(() => "unlisted"));
  assert.doesNotMatch(readFileSync(f.ledger, "utf8"), /private|token|constructor|CRASHED/);
  f.after(7 * DAY);
  await f.pass();
  assert.equal(f.landings.length, 0);
  assert.doesNotMatch(JSON.stringify(f.scorecards.at(-1)), /private|token/);
});

test("W1-T15815: a silent report writes no papercut row", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.logReport("run-silent", REPORT), { recorded: 0, refused: 0 });
  assert.equal(readFileSync(f.ledger, "utf8"), "");
  assert.equal(parseReport(REPORT)?.prUrl, "https://github.com/acme/remudero/pull/42");
  assert.match(compaction.PAPERCUT_REPORT_CONTRACT, /Optional:.*tool problem[\s\S]*PAPERCUT: tool=/);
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
  const fingerprint = findingOf("git");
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

test("an unreadable acceptance history blocks filing", async t => {
  const f = await fixture(t);
  const accepted = join(f.stateDir, "papercuts-accepted-filings.json");
  await f.pass();
  f.after(7 * DAY);
  writeFileSync(accepted, "{}");
  await assert.rejects(f.pass(), /accepted filing keys are unreadable/);
  f.after(8 * DAY);
  writeFileSync(accepted, '["corrupt"]');
  await assert.rejects(f.pass(), /accepted filing keys are unreadable/);
  assert.equal(f.opened(), 0);
  f.after(9 * DAY);
  writeFileSync(accepted, '["ffffffffffffffff"]');
  await f.pass();
  assert.equal(f.scorecards.at(-1)?.mode, "filing");
});
