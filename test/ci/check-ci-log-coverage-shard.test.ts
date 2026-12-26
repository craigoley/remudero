// W1-T19131 — a src diff must select the censuses whose source walk lives in a test/helpers/ module,
// so their refusal is read before the push and not from a red coverage-shard.
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { branch, fixture, prUrl, taskId } from "#test/helpers/fix-preflight-round.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const { callsHelperWalker, censusSuiteFiles } = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "diff-class.mjs")).href)) as {
  callsHelperWalker: (content: string, testDir: string, root: string, areas: Set<string>) => boolean;
  censusSuiteFiles: (changedFiles: string[]) => string[];
};

const SPAWN_CENSUS = "test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts";
const SERVE_CENSUS = "test/no-serve-route-path-reaches-a-synchronous-spawn.test.ts";
/** The source files of PR #24329, whose coverage-shard (11/24) round was red on {@link SPAWN_CENSUS}. */
const RECORDED_CAMPAIGN_DIFF = ["src/lib/campaign-progress.ts", "src/lib/campaigns.ts", "src/lib/ledger.ts"];

// Spliced so this file does not itself read as the walker or the importer its fixtures spell.
const LIST = '"ls" + "-files"';
const HELPER = [
  'import { execFileSync } from "node:child_process";',
  "export function trackedSources() {",
  `  const sub = ${LIST};`,
  '  return execFileSync("git", [sub, "src/**/*.ts"], { encoding: "utf8" });',
  "}",
  "export const functionsOfSource = () => trackedSources().split(\"\\n\");",
  'export function blankComments(text) {\n  return text.replace("src/", "");\n}',
].join("\n");

test("W1-T19131: check:ci-log:coverage-shard is prevented, not retried", () => {
  // The recorded round, replayed: the census the shard ran red is now selected for that diff.
  const selected = censusSuiteFiles(RECORDED_CAMPAIGN_DIFF);
  assert.ok(selected.includes(SPAWN_CENSUS));
  assert.ok(selected.includes(SERVE_CENSUS), "the sibling census shares the walk (#24233)");
});

test("W1-T19131: only a call into a helper's tracked-file walk selects a suite", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}helper-walk-`));
  try {
    const testDir = join(root, "test");
    mkdirSync(join(testDir, "helpers"), { recursive: true });
    writeFileSync(join(testDir, "helpers", "walk.ts"), HELPER);
    const src = new Set(["src/", "src/lib/"]);
    const reaches = (names: string, call: string, spec = "./helpers/walk.js", areas = src) =>
      callsHelperWalker(`import { ${names} } from "${spec}";\n${call};\n`, testDir, root, areas);
    assert.equal(reaches("trackedSources", "trackedSources()"), true);
    assert.equal(reaches("functionsOfSource as fns", "fns()"), true, "a caller of the walker walks too");
    assert.equal(reaches("blankComments", 'blankComments("x")'), false, "a text helper walks nothing");
    assert.equal(reaches("trackedSources", "// trackedSources()"), false, "a comment calls nothing");
    assert.equal(reaches("trackedSources", "trackedSources()", "./helpers/walk.js", new Set(["docs/"])), false);
    assert.equal(reaches("trackedSources", "trackedSources()", "./helpers/absent.js"), false);
    assert.equal(reaches("trackedSources", "trackedSources()", "node:fs"), false);

    const denied = Object.assign(new Error("fixture read denied"), { code: "EACCES" });
    t.mock.method(fs, "readFileSync", () => {
      throw denied;
    });
    assert.throws(() => reaches("trackedSources", "trackedSources()"), (err) => err === denied,
      "an unreadable helper cannot silently shrink the census");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T19131: a failure the remedy does not heal still gets its fix round", async (t) => {
  // PR #24342's shard was also red on a behaviour suite, which no census selection reaches.
  const unhealed = "test/admission-does-not-wait-behind-the-sweep.test.ts";
  const selected = censusSuiteFiles(["src/lib/daemon.ts"]);
  assert.ok(selected.includes(SPAWN_CENSUS));
  assert.equal(selected.includes(unhealed), false);

  const fx = fixture(t);
  const start = fx.remoteHead();
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  let spawns = 0;
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "CI is red",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: start, reviewerOutcome: "ci-log" };
  const result = await runFixRung({
    taskId, runId: "coverage-shard-replay", task: { id: taskId, title: "repair admission", files: ["src/admission.ts"] },
    prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial",
    mount: { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 },
    settingsFile: join(fx.repo.dir, "settings.json"),
    config: { root: fx.repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: review,
    ciFailures: [{ name: "coverage-shard (17/24)", logTail: `##[error]not ok 1 - ${unhealed}` }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir,
      reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } },
    deps: {
      spawn: async () => {
        spawns++;
        fx.write("src/admission.ts", "export const admits = true;\n");
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false,
          text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix: admit during the sweep", blocks: [], stderr: "",
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        };
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readRemoteBranchHead: async () => fx.remoteHead(),
      readHeadShaForProvenance: () => fx.remoteHead(),
      push: async (_dir, ref, sha) => {
        fx.repo.git("push", "-q", "origin", `${sha}:refs/heads/${ref}`);
      },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, ...fields }), say: () => {}, account: (worker) => worker,
    },
  }, { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => ({}) });
  assert.equal(spawns, 1);
  assert.equal(result.strikes, 1);
  assert.equal(rows.filter((row) => row.step === "fix.dispatch").length, 1);
});
