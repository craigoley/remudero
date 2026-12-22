import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// @ts-ignore the executable .mjs module has no declaration file.
import { growthRows, scanClockSignatures } from "#scripts/clock-signature-ratchet.mjs";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const SCRIPT = join(REPO_ROOT, "scripts/clock-signature-ratchet.mjs");
const FILE = "src/lib/task-view.ts";
// Built at run time: the fixture's own import is not an import of this test.
const CLOCK_IMPORT = `import { fixedClock } from ${JSON.stringify([".", "clock.js"].join("/"))};`;

test("W1-T16948: check:test:test/clock-signature-census.test.ts is prevented, not retried", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-clock-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src/lib"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  const baseline = join(root, "scripts/clock-signature-baseline.json");
  writeFileSync(baseline, "{}\n");
  const clock = pathToFileURL(join(REPO_ROOT, "src/lib/clock.ts")).href;
  writeFileSync(join(root, "src/lib/clock.js"), `export { fixedClock } from ${JSON.stringify(clock)};\n`);
  const source = join(root, FILE);
  // PR #20199 grew this row from zero with the numeric timestamp fallback.
  writeFileSync(source, `${CLOCK_IMPORT}
export function projectTime(row: { ts?: string; ts_ms?: unknown }) {
  const ts = typeof row.ts === "string" ? row.ts.slice(0, 40) : new Date(Number(row.ts_ms)).toISOString();
  return ts;
}
`);
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], {
    cwd: REPO_ROOT, encoding: "utf8",
  });
  const red = run("--check");
  assert.equal(red.status, 1, red.stderr);
  assert.match(red.stderr, /src\/lib\/task-view\.ts: null -> \{"legacy":0,"dateNow":0,"newDate":1\}/);

  const repaired = run("--fix", FILE);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /repaired src\/lib\/task-view\.ts/);
  const checked = run("--check");
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(readFileSync(baseline, "utf8"), "{}\n");
  const repairedModule = pathToFileURL(source).href;
  // A child loads the repaired file, so this test has no import whose target cannot be read.
  const projectTime = (row: { ts?: string; ts_ms?: unknown }) => spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e",
      `const { projectTime } = await import(${JSON.stringify(repairedModule)}); console.log(projectTime(${JSON.stringify(row)}));`],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.equal(projectTime({ ts_ms: "1234" }).stdout.trim(), "1970-01-01T00:00:01.234Z");
  assert.equal(projectTime({ ts: "recorded" }).stdout.trim(), "recorded");
  const invalid = projectTime({ ts_ms: "invalid" });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /RangeError/);

  const unsupported = `${CLOCK_IMPORT}
export const timestamp = (ms: number) => new Date(Number(ms)).toISOString();
export const wallTime = () => new Date().toISOString();
`;
  writeFileSync(source, unsupported);
  const stillRed = run("--fix", FILE);
  assert.equal(stillRed.status, 1, stillRed.stderr);
  assert.equal(readFileSync(source, "utf8"), unsupported);
});

test("W1-T16948: a failure the remedy does not heal still gets its fix round", async (t) => {
  const taskId = "W1-T16948";
  const branch = `run-${taskId}-1`;
  const repo = gitRepo({ scope: t, branch });
  const file = "src/wipe-test-cadence-child.ts";
  mkdirSync(join(repo.dir, "src"));
  // The rule-checks failure at 0296bb91b0ee on PR #21304 came from this Date constructor.
  writeFileSync(join(repo.dir, file), "export const dateReader = (firedAt: number) => ({ now: () => new Date(firedAt) });\n");
  repo.git("add", file);
  repo.git("commit", "-qm", "add a date constructor to the cadence child");
  const headSha = repo.git("rev-parse", "HEAD");
  const grown = growthRows(scanClockSignatures(repo.dir), {});
  assert.deepEqual(grown.map(({ key, row }: { key: string; row: unknown }) => ({ key, row })), [
    { key: file, row: { legacy: 0, dateNow: 0, newDate: 1 } },
  ]);

  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120_000 } as const;
  const review = {
    state: "failure" as const, criteria: [], summary: "required checks red", headSha,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    reviewerOutcome: "sweep-reconstructed-ci-log",
  };
  const dispatches: Record<string, unknown>[] = [];
  let workers = 0;
  const outcome = await runFixRung({
    taskId, task: { id: taskId, title: "repair the red", files: [file] }, runId: "clock-census-replay",
    prUrl: "https://github.com/acme/remudero/pull/21304", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 5, strikeCap: 1, initialReview: review,
    ciFailures: [{
      name: "rule-checks",
      logTail: `test at test/clock-signature-census.test.ts:1:2625\n${file}: newDate 1 > baseline 0`,
    }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        workers++;
        return {
          sessionId: "fixed", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: mount.model, effort: mount.effort,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        };
      },
      commitsAhead: () => 1, worktreeHasUncommittedChanges: () => false, harnessCommitForShellLessWorker: () => 1,
      push: () => ({ fixRoundPushedHead: headSha }), readRemoteBranchHead: async () => headSha,
      readHeadShaForProvenance: () => headSha, readLiveState: async () => ({ ok: true, state: "OPEN", headSha }),
      waitForCiGreen: async () => "green", fetchPrBody: async () => "Fix round fixture",
      fetchPrDiffFiles: async () => [file], runReview: async () => ({ ...review, state: "success", reviewerOutcome: "success" }),
      issues: { create: () => assert.fail("unexpected escalation"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => [],
      log: (step, fields) => { if (step === "fix.dispatch") dispatches.push({ ...fields }); },
      say: () => {}, account: (result) => result,
    },
  }, fixCommandHost());
  assert.equal(workers, 1);
  assert.equal(outcome.strikes, 1);
  assert.deepEqual(dispatches.map(({ mode, head_sha }) => ({ mode, head_sha })), [{ mode: "ci-log", head_sha: headSha }]);
});
