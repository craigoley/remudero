// A fix round driven end to end against a throwaway git repo and a bare remote, so a proof can read the rows the harness logged,
// the commits that reached the remote, and the prompts each strike carried (W1-T16035).
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { gitPushRunBranchAsync } from "#src/lib/git-push.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { MergedTypecheckPorts } from "#src/lib/merge-probe.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

export const taskId = "W1-T16035";
export const branch = `run-${taskId}-1796405286467`;
export const prUrl = "https://github.com/acme/remudero/pull/7";
export const source = "src/cli/commands/fix.ts";
export const sibling = "test/fix-lane/a-fix-sibling.test.ts";
export const typedTest = "test/fix-lane/fix-types.test.ts";
export const passingTitle = "preserves the stored ship date";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

export function fixture(t: TestContext, redAtStart = false, hookFailsAfterStart = false, seed: Record<string, string> = {}) {
  const repo = gitRepo({ scope: t, branch });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), content);
  };
  const writeSource = (stamp: string, revision: number) =>
    write(source, `export const stamp: string = ${JSON.stringify(stamp)};\nexport const revision = ${revision};\n`);
  write(".gitignore", "node_modules\nstate/\n");
  write("package.json", JSON.stringify({ type: "module", imports: { "#src/*": "./src/*" } }));
  write("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "nodenext", strict: true, skipLibCheck: true, types: ["node"] },
    include: ["src/**/*.ts", "test/**/*.ts"] }));
  writeSource("stored", 0);
  write(typedTest, `export const reviewed: string = "good";\n`);
  write(sibling, `import { strictEqual } from "node:assert";
import { before, describe, test } from "node:test";
import { revision, stamp } from "#src/cli/commands/fix.js";
describe("adoption scan", () => {
  before(() => { if (${hookFailsAfterStart} && revision > 0) throw new Error("the scan hook lost its ship dates"); });
  test(${JSON.stringify(passingTitle)}, () => strictEqual(stamp, "stored"));
  test("unrelated assertion", () => strictEqual(${redAtStart}, false));
});\n`);
  for (const [file, content] of Object.entries(seed)) write(file, content);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "test(fix): seed the sibling suite");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", branch, "HEAD:refs/heads/main");
  const start = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  return { repo, start, remoteHead, write, writeSource };
}

export async function runRound(t: TestContext, edits: Array<(repo: ReturnType<typeof fixture>) => void>,
  options: { redAtStart?: boolean; hookFailsAfterStart?: boolean; budgetMs?: number; workerOwned?: boolean; outcome?: string;
    staged?: string[]; seed?: Record<string, string>; typecheck?: MergedTypecheckPorts["typecheck"]; suitesOverlapAfterMs?: number;
    rows?: Array<Record<string, unknown> & { step: string }> } = {}) {
  const fx = fixture(t, options.redAtStart, options.hookFailsAfterStart, options.seed);
  const rows = options.rows ?? [];
  const pushes: string[] = [];
  const prompts: string[] = [];
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: fx.start, reviewerOutcome: "ci-log" };
  const host = { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => {
    rows.push({ step: "fix.census_check", outcome: "passed" });
    return {};
  } };
  const result = await runFixRung({
    taskId, runId: "fix-preflight-fixture", task: { id: taskId, title: "repair the original check", files: [source, typedTest] },
    prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial", mount, settingsFile: join(fx.repo.dir, "settings.json"),
    config: { root: fx.repo.dir, ...(options.workerOwned ? {} : { workerProviders: { harnessCommitsFix: true } }) } as Config,
    budgetUsd: 10, strikeCap: edits.length, guardRoundHead: true, initialReview: review, fixPreflightBudgetMs: options.budgetMs,
    fixSuitesOverlapAfterMs: options.suitesOverlapAfterMs,
    partialRepairTypecheck: { typecheck: options.typecheck, testSlot: { dir: join(fx.repo.dir, "state", "slots"), slots: 1, waitBoundMs: 1000,
      load: () => ({ cores: 4, load1: 0 }), memoryHeadroom: () => undefined } },
    ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir, reviewerMount: mount },
    deps: {
      spawn: async ({ prompt }) => {
        const edit = edits[prompts.length];
        assert.ok(edit, "unexpected worker turn");
        prompts.push(String(prompt));
        edit(fx);
        if (options.workerOwned) {
          // A worker-owned round holds git: it commits, and it pushes exactly when its prompt tells it to.
          fx.repo.git("add", "--", ...(options.staged ?? ["src", "test"]));
          fx.repo.git("commit", "-qm", "fix(ci): repair the original check");
          if (String(prompt).includes("`git push origin HEAD`")) fx.repo.git("push", "-q", "origin", "HEAD");
        }
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false,
          text: `REPORT:\nFIX_OUTCOME: ${options.outcome ?? "FIXED"}\nCOMMIT_MESSAGE: fix(ci): repair the original check`, blocks: [], stderr: "",
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        } satisfies WorkerResult;
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readRemoteBranchHead: async () => fx.remoteHead(),
      readHeadShaForProvenance: () => fx.remoteHead(),
      push: async (dir, ref, sha, lease) => {
        assert.equal(sha, fx.repo.git("rev-parse", "HEAD"));
        if (options.workerOwned) {
          // The production leaf under pushFixRound: it pushes the worktree's HEAD after checking it is the round's commit.
          assert.equal(lease, undefined);
          await withLiveWritesAllowed(() => gitPushRunBranchAsync(dir, { expectedHeadSha: sha, exec: (_file, args) => {
            assert.deepEqual(args.slice(0, 2), ["-C", dir]);
            fx.repo.git(...args.slice(2));
          } }));
        } else {
          assert.equal(lease, fx.start);
          fx.repo.git("push", "-q", `--force-with-lease=refs/heads/${ref}:${lease}`, "origin", `${sha}:refs/heads/${ref}`);
        }
        pushes.push(sha!);
        rows.push({ step: "fixture.push" });
      },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, ...fields }), say: () => {}, account: worker => worker,
    },
  }, host);
  assert.equal(fx.repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  const preflightRows = rows.filter(row => row.step === "fix.done").map(row => row.commit_preflight as Record<string, unknown> | undefined);
  return { ...fx, rows, pushes, prompts, result, preflightRows };
}
