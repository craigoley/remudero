// W1-T18552: a fix round that answers "the test passes but does not show the claim" is pushed once the criterion's own
// test fails on the reviewed code and passes at the round's head (W1-T15206). On a product that could never be seen: the
// measurement searched `test/` with core's runner, and it copied edited tests from `test/` alone, while products keep
// theirs in `tests/` or `__tests__/` and run them with Vitest. Every finished repair was thrown away.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung, workerAcceptanceProofSpawner } from "#src/cli/commands/fix.js";
import { buildBaseProofDirAsync, releaseBaseProofDir } from "#src/lib/check-proof.js";
import type { Config } from "#src/lib/config.js";
import type { CriterionVerdict } from "#src/lib/review.js";
import { registeredTestRoots } from "#src/lib/target-profiles.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
const TASK = "CONSOLE-T18552";
const TITLE = "the producer rejects a torn row";
const SOURCE = "src/parser.txt";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

/** Stands in for the product's installed Vitest: it runs the files it is given by reading which sources each accepts. */
const VITEST = `
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const title = args[args.indexOf("-t") + 1];
const files = args.slice(args.indexOf("-t") + 2);
const source = readFileSync("${SOURCE}", "utf8");
let failed = false;
console.log("TAP version 13\\n1.." + files.length);
files.forEach((file, index) => {
  const accepted = JSON.parse(/accepts\\((\\[.*?\\])\\)/.exec(readFileSync(file, "utf8"))[1]);
  const ok = accepted.includes(source) ? "ok" : "not ok";
  failed ||= ok !== "ok";
  console.log(ok + " " + (index + 1) + " - " + file + " {\\n    1..1\\n    " + ok + " 1 - " + title + "\\n}");
});
process.exit(failed ? 1 : 0);
`;
const whole = (accepts: string) => `it("${TITLE}", () => ${accepts});\n`;
/** The usual Vitest shape: the full title joins the two names, so no file holds it as written. */
const joined = (accepts: string) => `describe("the producer", () => {\n  it("rejects a torn row", () => ${accepts});\n});\n`;

function fixture(t: TestContext, product: { repo: string; file: string }, turns: readonly (readonly string[])[], declare = whole) {
  const proofFile = (accepted: readonly string[]) => declare(`accepts(${JSON.stringify(accepted)})`);
  const pr = `https://github.com/craigoley/${product.repo}/pull/18552`;
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch });
  const put = (file: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), content);
  };
  const commit = (subject: string) => {
    repo.git("add", "-A");
    repo.git("commit", "-qm", subject);
    return repo.git("rev-parse", "HEAD");
  };
  put(".gitignore", "node_modules\nstate/\n");
  put(SOURCE, "base");
  const base = commit("test: base");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  put(SOURCE, "reviewed");
  put(product.file, proofFile(["reviewed", "fixed"]));
  const reviewed = commit("fix: proposed parser");
  put("node_modules/vitest/vitest.mjs", VITEST);
  const criterion: CriterionVerdict = { claim: TITLE, proof: `unit test: ${TITLE}`, met: false, proof_exec: "executed_pass",
    reason: "proof passes — NOTE: reviewer judged the proof non-responsive (semantic downgrade): the producer still accepts torn rows" };
  const prompts: SpawnWorkerArgs[] = [];
  const commits: string[] = [];
  const pushed: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const review = (state: "success" | "failure"): Run["initialReview"] => ({
    state, criteria: [{ ...criterion, met: state === "success" }], summary: state,
    headSha: state === "success" ? (pushed[0] ?? reviewed) : reviewed,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "success",
  });
  const workerResult = {
    sessionId: "same-session", subtype: "success", costUsd: 0, numTurns: 1,
    text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(parser): reject torn rows",
    blocks: [], stderr: "", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
    model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
  } satisfies WorkerResult;
  const run: Run = {
    taskId: TASK, task: { id: TASK, title: TITLE, files: [SOURCE, product.file], acceptance: [criterion] },
    runId: "product-repro-fixture", prUrl: pr, branch, worktreePath: repo.dir,
    initialSessionId: "initial-session", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 4, strikeCap: 1, initialReview: review("failure"),
    reviewBase: { owner: "craigoley", repo: product.repo, headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    buildReproductionTree: async (criteria, cwd, deps) => {
      const tree = await buildBaseProofDirAsync(criteria, cwd, deps);
      if (tree.baseIsCheckout) cpSync(join(repo.dir, "node_modules"), join(tree.baseCheckoutDir!, "node_modules"), { recursive: true });
      return tree;
    },
    workerProofIo: {
      readTree: async () => ({ head: repo.git("rev-parse", "HEAD"), dirty: !!repo.git("status", "--porcelain") }),
      spawn: workerAcceptanceProofSpawner,
    },
    deps: {
      spawn: async (args) => {
        const accepted = turns[Math.min(prompts.length, turns.length - 1)]!;
        prompts.push(args);
        put(SOURCE, "fixed");
        put(product.file, proofFile(accepted));
        put("round.txt", String(prompts.length));
        commits.push(commit(`fix: repair turn ${prompts.length}`));
        return workerResult;
      },
      push: (_cwd, _branch, sha) => { pushed.push(sha!); },
      fixProgressJudge: async (input) => input.rounds.length === 0 ? { verdict: "continue", reason: "try the review" }
        : { verdict: "escalate", loop: "no reproduction", reason: "the tests still pass on the reviewed head" },
      waitForCiGreen: async () => "green",
      runReview: async () => review("success"),
      fetchPrBody: async () => "REPORT",
      fetchPrDiffFiles: async () => [SOURCE, product.file],
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readHeadShaForProvenance: () => pushed[0],
      issues: { create: () => `${pr}#issue`, listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: TASK, pr_number: 18552, ...fields }),
      say: () => {}, account: (result) => result,
    },
  };
  return { repo, reviewed, prompts, commits, pushed,
    execute: () => runFixRung(run, fixCommandHost()),
    checks: () => rows.filter((row) => row.step === "fix.reproduction_check").map(({ state, criteria }) => ({ state, criteria })) };
}

const PRODUCTS = [
  { repo: "remudero-console", file: "tests/unit/parser.test.tsx" },
  { repo: "askthebot", file: "__tests__/parser.test.ts" },
];

test("W1-T18552 criterion 1: a product's repair is pushed once its edited test fails on the reviewed code and passes at the new head", async (t) => {
  for (const product of PRODUCTS) {
    const f = fixture(t, product, [["fixed"]]);
    await f.execute();
    assert.deepEqual(f.checks(), [{ state: "reproduced",
      criteria: [{ index: 1, test: TITLE, head: "pass", reviewed: "fail", base: "fail" }] }], product.repo);
    assert.deepEqual(f.pushed, [f.commits[0]], product.repo);
    assert.equal(f.prompts.length, 1);
  }
});

test("W1-T18552 criterion 2: a product's worker is told which test file must fail on the reviewed code", async (t) => {
  assert.equal(joined("").includes(TITLE), false, "control: no line of the file holds the joined title");
  for (const declare of [whole, joined]) {
    const f = fixture(t, PRODUCTS[0]!, [["reviewed", "fixed"], ["fixed"]], declare);
    await f.execute();
    assert.deepEqual(f.checks().map(({ state }) => state), ["not-reproduced", "reproduced"]);
    assert.match(String(f.prompts[1]!.prompt), /REPRODUCTION REQUIRED[\s\S]*file: tests\/unit\/parser\.test\.tsx\)/);
    assert.deepEqual(f.pushed, [f.commits[1]], "the second turn's commit is the one that reproduced the failure");
  }
});

test("W1-T18552 criterion 3: invariant:red-then-green-still-decides", async (t) => {
  const unchanged = fixture(t, PRODUCTS[0]!, [["reviewed", "fixed"]]);
  await unchanged.execute();
  assert.deepEqual(unchanged.checks().at(-1), { state: "not-reproduced",
    criteria: [{ index: 1, test: TITLE, head: "pass", reviewed: "pass", base: "fail" }] });
  assert.deepEqual(unchanged.pushed, [], "a test that also passes on the reviewed code pushes nothing");
  const red = fixture(t, PRODUCTS[0]!, [["elsewhere"]]);
  await red.execute();
  assert.deepEqual(red.checks().at(-1), { state: "not-reproduced",
    criteria: [{ index: 1, test: TITLE, head: "fail", reviewed: "fail", base: "fail" }] });
  assert.deepEqual(red.pushed, [], "a test that fails at the new head pushes nothing");
});

test("W1-T18552 criterion 4: invariant:only-registered-test-folders-are-copied", async (t) => {
  const f = fixture(t, PRODUCTS[0]!, [["fixed"]]);
  const write = (path: string, content = "from the head") => {
    mkdirSync(dirname(join(f.repo.dir, path)), { recursive: true });
    writeFileSync(join(f.repo.dir, path), content);
  };
  // The pull request may bring its own registry and folders. Core reads neither.
  write("contracts/target-profiles.json", JSON.stringify({ targets: [{ suiteRoots: [{ root: "checks/", runner: "vitest" }] }] }));
  for (const path of ["test/a.test.ts", "tests/a.test.ts", "__tests__/a.test.ts", "checks/a.test.ts", "src/a.ts", "testsuite/a.ts"]) write(path);
  symlinkSync(join(f.repo.dir, "src"), join(f.repo.dir, "tests", "linked"), "dir");
  const games = ["audio", "game", "input", "net", "rendering", "state", "ui", "utils", "zen"].map((d) => `src/${d}/__tests__/`);
  assert.deepEqual(registeredTestRoots().sort(), ["__tests__/", ...games, "test/", "tests/"]);
  const build = async (path: string) => {
    const tree = await buildBaseProofDirAsync([], f.repo.dir, { revision: f.reviewed, overlay: [path] });
    t.after(() => releaseBaseProofDir(f.repo.dir, tree));
    return tree;
  };
  for (const path of ["test/a.test.ts", "tests/a.test.ts", "__tests__/a.test.ts"]) {
    const tree = await build(path);
    assert.equal(tree.baseIsCheckout, true, path);
    assert.equal(readFileSync(join(tree.baseCheckoutDir!, path), "utf8"), "from the head");
  }
  const refused: ReadonlyArray<[string, RegExp]> = [
    ["checks/a.test.ts", /invalid proof overlay path/], ["src/a.ts", /invalid proof overlay path/],
    ["testsuite/a.ts", /invalid proof overlay path/], ["tests/", /invalid proof overlay path/],
    ["tests/../src/a.ts", /invalid proof overlay path/], ["tests/./a.test.ts", /invalid proof overlay path/],
    ["../tests/a.test.ts", /invalid proof overlay path/], [join(f.repo.dir, "tests/a.test.ts"), /invalid proof overlay path/],
    ["tests/..\\src\\a.ts", /invalid proof overlay path/], ["tests/linked/a.ts", /crosses a symbolic link/],
  ];
  for (const [path, reason] of refused) {
    const tree = await build(path);
    assert.equal(tree.baseIsCheckout, false, path);
    assert.match(tree.baseWorktreeFailure ?? "", reason, path);
    assert.equal(tree.baseCheckoutDir !== undefined && existsSync(join(tree.baseCheckoutDir, "src/a.ts")), false, path);
  }
});
