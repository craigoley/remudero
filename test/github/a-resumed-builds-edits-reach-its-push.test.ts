/**
 * A resumed build starts on a branch that already holds commits, and a worker with no shell cannot commit. Each case drives the
 * implement dispatch over a real origin, clone and worktree, with an injected worker and gate; the harness commits are real.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { PreopenGateResult } from "#src/lib/preopen-gate.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
const STOP_AT_PUSH = "the fixture stops the run once the branch is pushed";
const EARLIER = "feat(d): start the value", DERIVED = "feat(src): resumed build fixture";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const value = (n: number) => `export const value = ${n};\n`;
const write = (cwd: string, path: string, text: string) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
};
const report = (subject?: string) => `REPORT\n${subject ? `COMMIT_MESSAGE: ${subject}\n` : ""}`;

/**
 * One build whose branch is one commit ahead when its first turn ends, as an earlier run's restored commit leaves it.
 * `turns` are the worker's turns in order; `gate` answers each pre-open gate.
 */
async function resumedBuild(t: TestContext, turns: ((cwd: string) => string)[], gate: PreopenGateResult["kind"][] = ["pass"]) {
  const root = gitRepo({ scope: t }), origin = gitRepo({ bare: true, scope: t }), seed = gitRepo({ scope: t });
  write(seed.dir, ".gitignore", "node_modules\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "main");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const repo = gitRepo({ cloneFrom: origin.dir, scope: t });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root.dir, "repos"));
  renameSync(repo.dir, join(root.dir, "repos", "remudero"));
  const planPath = join(root.dir, "tasks.yaml");
  writeFileSync(planPath, "- id: D\n  title: resumed build fixture\n  repo: remudero\n  type: implement\n  verify: auto\n" +
    "  risk: medium\n  origin: test\n  status: queued\n  files: [src/D.ts]\n");
  const now = Date.now(), branch = `run-D-${now}`, priorHooks = process.env.RMD_HARNESS_HOOKS_DIR;
  t.mock.method(Date, "now", () => now);
  mkdirSync(join(root.dir, "hooks"));
  process.env.RMD_HARNESS_HOOKS_DIR = join(root.dir, "hooks");
  t.after(() => {
    if (priorHooks === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR;
    else process.env.RMD_HARNESS_HOOKS_DIR = priorHooks;
  });
  const worker = (text: string): WorkerResult => ({
    sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [],
    childEnvKeys: [], model: "test", effort: "test", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  });
  const gateStatuses: string[] = [];
  let calls = 0;
  const outcome = await withLiveWritesAllowed(() => runTask("D", {
    config: { claudeBin: "/bin/true", root: root.dir, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, planPath, handOffAtPrOpen: true,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "resumed-build-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async token => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    readHeadShaForProvenance: () => "c".repeat(40),
    coveragePrecheckPorts: { changedFiles: () => [] },
    implementPush: async (cwd: string) => {
      git(cwd, "push", "--quiet", "--no-verify", "--force", "origin", `HEAD:refs/heads/${branch}`);
      throw new Error(STOP_AT_PUSH);
    },
    spawn: async args => {
      if (++calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
      if (calls === 2) {
        write(args.cwd, "src/D.ts", value(1));
        git(args.cwd, "add", "-A");
        git(args.cwd, "commit", "--quiet", "--no-verify", "-m", EARLIER);
      }
      return worker(turns[calls - 2]?.(args.cwd) ?? report());
    },
    preopenGate: async path => {
      gateStatuses.push(git(path, "status", "--porcelain", "--untracked-files=all"));
      return gate[gateStatuses.length - 1] === "fail" ? { kind: "fail", failedSteps: ["typecheck"], durationMs: 1 } : { kind: "pass", durationMs: 1 };
    },
  })).catch((error: unknown) => {
    if ((error as Error)?.message !== STOP_AT_PUSH) throw error;
    return { verdict: "pushed" };
  });
  const rows = readFileSync(join(root.dir, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  const inOrigin = (...args: string[]) => execFileSync("git", ["--git-dir", origin.dir, ...args], { encoding: "utf8" });
  return {
    verdict: outcome.verdict, gateStatuses, workerTurns: calls - 1,
    steps: (...names: string[]) => rows.filter(row => names.includes(String(row.step))),
    pushed: () => inOrigin("show", `${branch}:src/D.ts`),
    pushedPaths: () => inOrigin("ls-tree", "-r", "--name-only", branch).trim().split("\n"),
    subjects: () => inOrigin("log", "--format=%s", `main..${branch}`).trim().split("\n"),
  };
}

const edit = (n: number, subject?: string) => (cwd: string) => { write(cwd, "src/D.ts", value(n)); return report(subject); };

test("a resumed build whose report names no commit is asked for the line, and its edits are pushed", async t => {
  const h = await resumedBuild(t, [edit(2), () => report("feat(d): finish the value")]);
  assert.equal(h.verdict, "pushed");
  assert.equal(h.pushed(), value(2), "the push carries the resumed edits, not only the earlier commit");
  assert.deepEqual(h.subjects(), ["feat(d): finish the value", EARLIER]);
  assert.equal(h.steps("implement.commit_line_requested").length, 1);
  assert.deepEqual(h.steps("implement.harness_commit").map(row => row.subject_source), ["re-asked"]);
  assert.deepEqual(h.gateStatuses, [""], "the gate judges the tree the push sends");
});

test("a resumed build that never names its commit is committed under a subject from its task record", async t => {
  const h = await resumedBuild(t, [edit(2), () => report()]);
  assert.equal(h.pushed(), value(2));
  assert.deepEqual(h.subjects(), [DERIVED, EARLIER]);
  assert.equal(h.steps("implement.commit_line_requested").length, 1, "the line is asked for once");
  assert.deepEqual(h.steps("implement.harness_commit").map(row => row.subject_source), ["harness-derived"]);
});

test("a gate repair on a resumed build that had nothing left to commit is committed before the push", async t => {
  for (const [what, first, repair, subject] of [
    ["the repair's own subject", "feat(d): add the value", "fix(d): repair the value", "fix(d): repair the value"],
    ["the build turn's subject", "feat(d): add the value", undefined, "feat(d): add the value"],
    ["a subject from the task record", undefined, undefined, DERIVED],
  ] as const) {
    await t.test(what, async t => {
      const h = await resumedBuild(t, [() => report(first), edit(3, repair)], ["fail", "pass"]);
      assert.equal(h.pushed(), value(3), "the push carries the repair");
      assert.deepEqual(h.subjects(), [subject, EARLIER]);
      assert.deepEqual(h.gateStatuses, ["", ""], "the second gate judges the committed repair");
      assert.equal(h.steps("implement.harness_commit_refused").length, 0);
    });
  }
});

test("a resumed build that leaves nothing to commit is asked for nothing and pushed as it is", async t => {
  const h = await resumedBuild(t, [() => report()]);
  assert.equal(h.verdict, "pushed");
  assert.deepEqual([h.pushed(), h.subjects(), h.workerTurns], [value(1), [EARLIER], 1]);
  assert.deepEqual(h.steps("implement.harness_commit", "implement.harness_commit_refused", "implement.commit_line_requested"), []);
});

test("a stray file beside a resumed build's commits is refused once and does not stop the build", async t => {
  const h = await resumedBuild(t, [cwd => { write(cwd, "scratch.txt", "x\n"); return report("feat(d): add the value"); }]);
  assert.equal(h.verdict, "pushed");
  assert.deepEqual(h.subjects(), [EARLIER]);
  assert.ok(!h.pushedPaths().includes("scratch.txt"));
  assert.equal(h.steps("implement.harness_commit_refused").length, 1);
});
