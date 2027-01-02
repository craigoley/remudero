/**
 * W1-T9741: a shell-less (harness-owns-git) build is committed BEFORE its pre-open gate, so the gate judges the tree the
 * push sends. Each case drives the implement dispatch over a real origin, clone and worktree, with an injected worker
 * spawn and gate; the harness commit and the push are the production ones.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-ignore the executable .mjs module has no declaration file.
import * as census from "#scripts/census-precheck.mjs";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { PreopenGateResult } from "#src/lib/preopen-gate.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

type Tree = Record<string, string>;
/** What the gate saw: the worktree's status, its HEAD and HEAD's subject, and how many commits it is ahead of main. */
interface GateView { status: string; head: string; subject: string; ahead: number }

const STOP_AT_PUSH = "the fixture stops the run once the branch is pushed";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const view = (cwd: string): GateView => ({
  status: git(cwd, "status", "--porcelain", "--untracked-files=all"),
  head: git(cwd, "rev-parse", "HEAD"),
  subject: git(cwd, "log", "-1", "--format=%s"),
  ahead: Number(git(cwd, "rev-list", "--count", "origin/main..HEAD")),
});
const write = (cwd: string, tree: Tree) => {
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
};

/**
 * One implement run of task D. `turns[0]` is the build turn and each later entry the next resumed turn (a gate
 * repair or a commit-line re-ask); each writes into the worktree and returns its report. `gate` is the pre-open gate.
 */
async function build(t: TestContext, input: {
  files: string[];
  seed?: Tree;
  acceptance?: { claim: string; proof: string }[];
  turns: ((cwd: string) => string)[];
  gate: (path: string, n: number) => Promise<PreopenGateResult>;
  /** The writer's provider; a Codex writer cannot resume, so a still-missing line takes a harness-derived subject. */
  provider?: WorkerResult["provider"];
}) {
  const root = gitRepo({ scope: t });
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  write(seed.dir, { ".gitignore": "node_modules\n", ...input.seed });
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
  writeFileSync(planPath, "- id: D\n  title: shell-less gate fixture\n  repo: remudero\n  type: implement\n  verify: auto\n" +
    `  risk: medium\n  origin: test\n  status: queued\n  files: [${input.files.join(", ")}]\n` +
    (input.acceptance?.length ? `  acceptance:\n${input.acceptance.map(item => `    - claim: ${JSON.stringify(item.claim)}\n      proof: ${JSON.stringify(item.proof)}\n`).join("")}` : ""));
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const branch = `run-D-${now}`;
  const priorHooks = process.env.RMD_HARNESS_HOOKS_DIR;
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
    ...(input.provider ? { provider: input.provider } : {}),
  });
  const gates: GateView[] = [];
  let calls = 0;
  const run = withLiveWritesAllowed(() => runTask("D", {
    config: { claudeBin: "/bin/true", root: root.dir, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, planPath, handOffAtPrOpen: true,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "shell-less-gate-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async token => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    readHeadShaForProvenance: () => "c".repeat(40),
    // The pre-push coverage precheck measures nothing here: its suites are not this fixture's subject.
    coveragePrecheckPorts: { changedFiles: () => [] },
    // A real push of the run branch, after which the run stops: what reaches origin is read back below, and the
    // PR-open path past it is not this suite's subject.
    implementPush: async (cwd: string) => {
      git(cwd, "push", "--quiet", "--no-verify", "--force", "origin", `HEAD:refs/heads/${branch}`);
      throw new Error(STOP_AT_PUSH);
    },
    spawn: async args => {
      if (++calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
      const turn = input.turns[calls - 2];
      return worker(turn ? turn(args.cwd) : "REPORT\nnothing more\n");
    },
    preopenGate: async path => {
      gates.push(view(path));
      return input.gate(path, gates.length);
    },
  }));
  const outcome = await run.catch((error: unknown) => {
    if ((error as Error)?.message !== STOP_AT_PUSH) throw error;
    return { verdict: "pushed" as const };
  });
  const rows = readFileSync(join(root.dir, "state", "ledger.ndjson"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as Record<string, unknown>);
  const pushed = (path: string) => execFileSync("git", ["--git-dir", origin.dir, "show", `${branch}:${path}`], { encoding: "utf8" });
  const pushedSubjects = () => execFileSync("git", ["--git-dir", origin.dir, "log", "--format=%s", `main..${branch}`], { encoding: "utf8" })
    .trim().split("\n");
  return { outcome: outcome as { verdict?: string; harnessCommitRefused?: boolean }, rows, gates, pushed, pushedSubjects };
}

const steps = (rows: Record<string, unknown>[], ...names: string[]) => rows.filter(row => names.includes(String(row.step)));
const edit = (value: number, commit?: string) => (cwd: string) => {
  write(cwd, { "src/D.ts": `export const value = ${value};\n` });
  return `REPORT\n${commit ? `COMMIT_MESSAGE: ${commit}\n` : ""}`;
};

test("W1-T9741: the pre-open gate judges the harness commit, not a dirty tree", async t => {
  const h = await build(t, { files: ["src/D.ts"], turns: [edit(1, "feat(d): add the value")], gate: async () => ({ kind: "pass", durationMs: 1 }) });
  assert.equal(h.gates.length, 1);
  const [seen] = h.gates;
  assert.equal(seen!.status, "", "the gate sees a clean worktree");
  assert.equal(seen!.subject, "feat(d): add the value");
  assert.equal(seen!.ahead, 1);
  const order = steps(h.rows, "implement.harness_commit", "implement.preopen_gate");
  assert.deepEqual(order.map(row => row.step), ["implement.harness_commit", "implement.preopen_gate"]);
  assert.equal(order[0]!.sha, seen!.head, "the gate's HEAD is the harness commit");
  assert.equal(order[1]!.tree_committed, true);
  assert.equal(h.outcome.verdict, "pushed");
  assert.equal(h.pushed("src/D.ts"), "export const value = 1;\n", "the push sends the tree the gate judged");
});

test("W1-T9741: edits after a failed gate are committed again before the push", async t => {
  for (const [what, repairCommit] of [["the repair's own subject", "fix(d): repair the value"], ["the first commit's subject", undefined]] as const) {
    await t.test(what, async t => {
      const h = await build(t, {
        files: ["src/D.ts"],
        turns: [edit(1, "feat(d): add the value"), edit(2, repairCommit)],
        gate: async (_path, n) => n === 1 ? { kind: "fail", failedSteps: ["typecheck"], durationMs: 1 } : { kind: "pass", durationMs: 1 },
      });
      assert.equal(h.gates.length, 2);
      const [first, second] = h.gates;
      assert.equal(second!.status, "", "the repaired gate sees a clean worktree too");
      assert.equal(second!.ahead, 2, "the repair is a second commit");
      assert.notEqual(second!.head, first!.head);
      const commits = steps(h.rows, "implement.harness_commit");
      assert.deepEqual(commits.map(row => row.sha), [first!.head, second!.head]);
      const gateRows = steps(h.rows, "implement.preopen_gate");
      assert.deepEqual(gateRows.map(row => [row.after_repair ?? false, row.tree_committed]), [[false, true], [true, true]]);
      assert.equal(steps(h.rows, "implement.harness_commit_refused").length, 0);
      assert.equal(h.outcome.verdict, "pushed");
      assert.equal(h.pushed("src/D.ts"), "export const value = 2;\n", "the push carries the repair");
      assert.deepEqual(h.pushedSubjects(), [repairCommit ?? "feat(d): add the value", "feat(d): add the value"]);
    });
  }

  const proofTitle = "W1-T9741: edits after a failed gate are committed again before the push";
  const admittedPath = "test/repair-admitted.test.ts";
  const proofFile = (version: number) => `import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest(${JSON.stringify(proofTitle)}, () => { assert.equal(${version}, ${version}); });\n`;
  const admitted = await build(t, {
    files: ["src/D.ts"],
    acceptance: [{ claim: "the repair keeps its proof-admitted test", proof: `unit test: ${proofTitle}` }],
    turns: [
      cwd => {
        write(cwd, { "src/D.ts": "export const value = 1;\n", [admittedPath]: proofFile(1) });
        return "REPORT\nCOMMIT_MESSAGE: feat(d): add the value\n";
      },
      cwd => {
        write(cwd, { [admittedPath]: proofFile(2) });
        return "REPORT\nCOMMIT_MESSAGE: fix(d): repair the proof test\n";
      },
    ],
    gate: async (_path, n) => n === 1 ? { kind: "fail", failedSteps: ["typecheck"], durationMs: 1 } : { kind: "pass", durationMs: 1 },
  });
  assert.equal(admitted.gates.length, 2);
  assert.equal(admitted.gates[1]!.status, "", "the repaired proof test is committed before retrying the gate");
  assert.equal(admitted.gates[1]!.ahead, 2);
  const commits = steps(admitted.rows, "implement.harness_commit");
  assert.equal((commits[0]!.proofMatchedTests as string[]).includes(admittedPath), true);
  assert.equal((commits[1]!.admitted_tests as string[]).includes(admittedPath), true);
  assert.equal(steps(admitted.rows, "implement.harness_commit_refused").length, 0);
  assert.equal(admitted.pushed(admittedPath), proofFile(2));
});

const failsOnce = async (_path: string, n: number): Promise<PreopenGateResult> =>
  n === 1 ? { kind: "fail", failedSteps: ["project:test:unit"], durationMs: 1 } : { kind: "pass", durationMs: 1 };

test("W1-T20830 criterion 1: a repair whose every edit was refused keeps the failed answer and runs no second gate", async t => {
  const h = await build(t, {
    files: ["src/D.ts"],
    turns: [edit(1, "feat(d): add the value"), cwd => {
      write(cwd, { "src/undeclared.ts": "export const other = 1;\n" });
      return "REPORT\nCOMMIT_MESSAGE: fix(d): repair another file\n";
    }],
    gate: failsOnce,
  });
  assert.equal(steps(h.rows, "implement.harness_commit_refused").length, 1, "the repair was refused");
  assert.equal(h.gates.length, 1, "the same commit is not measured twice");
  assert.deepEqual(steps(h.rows, "implement.preopen_gate").map(row => row.result), ["fail"], "one measurement, one gate row");
  const [kept, ...more] = steps(h.rows, "implement.preopen_gate_kept");
  assert.equal(more.length, 0);
  assert.deepEqual([kept?.result, kept?.failed, kept?.head_sha, kept?.left_out],
    ["fail", ["project:test:unit"], h.gates[0]!.head, ["src/undeclared.ts"]]);
  assert.equal(h.outcome.verdict, "pushed", "the build goes on to its push as before");
});

test("W1-T20830 criterion 2: a repair that changed the commit is measured again", async t => {
  const h = await build(t, {
    files: ["src/D.ts"],
    turns: [edit(1, "feat(d): add the value"), cwd => {
      write(cwd, { "src/undeclared.ts": "export const other = 1;\n" });
      return edit(2, "fix(d): repair the value")(cwd);
    }],
    gate: failsOnce,
  });
  assert.equal(h.gates.length, 2);
  assert.notEqual(h.gates[1]!.head, h.gates[0]!.head);
  assert.deepEqual(steps(h.rows, "implement.preopen_gate").map(row => row.result), ["fail", "pass"]);
  assert.equal(steps(h.rows, "implement.preopen_gate_kept").length, 0);
});

test("W1-T20830: a repair turn that made no edit is measured again", async t => {
  const h = await build(t, { files: ["src/D.ts"], turns: [edit(1, "feat(d): add the value"), () => "REPORT\nnothing to change\n"], gate: failsOnce });
  assert.equal(h.gates.length, 2);
  assert.equal(h.gates[1]!.head, h.gates[0]!.head);
  assert.equal(steps(h.rows, "implement.preopen_gate_kept").length, 0);
});

test("W1-T20830: a commit that could not be read after the failed gate is not a known one, so the gate runs again", async t => {
  // History still reads with a broken index, and the worktree's status does not.
  const indexOf = (cwd: string) => git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
  let index: Buffer | undefined;
  const h = await build(t, {
    files: ["src/D.ts"],
    turns: [edit(1, "feat(d): add the value"), cwd => {
      writeFileSync(indexOf(cwd), index!);
      write(cwd, { "src/undeclared.ts": "export const other = 1;\n" });
      return "REPORT\nCOMMIT_MESSAGE: fix(d): repair another file\n";
    }],
    gate: async (path, n) => {
      if (n === 1) {
        index = readFileSync(indexOf(path));
        writeFileSync(indexOf(path), "not an index");
      }
      return failsOnce(path, n);
    },
  });
  assert.equal(h.gates.length, 2);
  assert.equal(h.gates[1]!.head, h.gates[0]!.head, "the same commit, which the first read could not name");
  assert.equal(steps(h.rows, "implement.preopen_gate_kept").length, 0);
  assert.equal(h.outcome.verdict, "pushed");
});

test("W1-T9741: a repair with no commit line reuses the first commit's harness-derived subject", async t => {
  const derived = "feat(src): shell-less gate fixture";
  const h = await build(t, {
    files: ["src/D.ts"],
    provider: "codex",
    turns: [edit(1), () => "REPORT\nstill no line\n", edit(2)],
    gate: async (_path, n) => n === 1 ? { kind: "fail", failedSteps: ["typecheck"], durationMs: 1 } : { kind: "pass", durationMs: 1 },
  });
  const commits = steps(h.rows, "implement.harness_commit");
  assert.deepEqual(commits.map(row => row.subject_source), ["harness-derived", "harness-derived"]);
  const order = steps(h.rows, "implement.harness_commit", "implement.harness_commit_refused", "implement.preopen_gate");
  assert.deepEqual(order.map(row => row.step), ["implement.harness_commit_refused", "implement.harness_commit",
    "implement.preopen_gate", "implement.harness_commit", "implement.preopen_gate"],
  "only the build's own missing line is refused; the repair is committed before the second gate");
  assert.equal(h.gates.length, 2);
  assert.equal(h.gates[1]!.status, "", "the repaired gate sees a clean worktree");
  assert.equal(h.gates[1]!.ahead, 2, "the repair is a second commit");
  assert.equal(h.outcome.verdict, "pushed");
  assert.equal(h.pushed("src/D.ts"), "export const value = 2;\n", "the push carries the repair");
  assert.deepEqual(h.pushedSubjects(), [derived, derived]);
});

test("W1-T9741: a refused harness commit spends no gate", async t => {
  const cases: Record<string, ((cwd: string) => string)[]> = {
    "a worker that changed nothing": [() => "REPORT\nCOMMIT_MESSAGE: feat(d): add the value\n"],
    "a report that never names its commit": [edit(1), () => "REPORT\nstill no line\n"],
  };
  for (const [what, turns] of Object.entries(cases)) {
    await t.test(what, async t => {
      let spent = 0;
      const h = await build(t, { files: ["src/D.ts"], turns, gate: async () => { spent++; return { kind: "pass", durationMs: 1 }; } });
      assert.equal(spent, 0, "no gate is spent on a build that cannot become a PR");
      assert.equal(steps(h.rows, "implement.preopen_gate").length, 0);
      // The refusal (and, for a missing line, the re-asked one) is recorded as before.
      assert.ok(steps(h.rows, "implement.harness_commit_refused").length > 0);
      assert.equal(steps(h.rows, "implement.harness_commit").length, 0);
      assert.equal(h.outcome.verdict, "no_pr");
      assert.equal(h.outcome.harnessCommitRefused, true);
    });
  }
});

// The census fixture of test/ci/gates/the-light-pre-open-gate-counts-a-new-run-task-importer.test.ts: a main at its
// recorded ceiling of two importers of the task runner. The runner's name is assembled so this suite is not read as one.
const RUNNER = ["run", "task"].join("-");
const BASELINE = "scripts/affected-reach-baseline.json";
const NEW = "test/fix-lane/a-new-suite.test.ts";
const suite = (imports: string) => `import assert from "node:assert/strict";\nimport { test } from "node:test";\n${imports}\n` +
  'test("the module loads", () => { assert.equal(typeof process.version, "string"); });\n';
const importer = (specifier = `#src/${RUNNER}.js`) => suite(`import { boot } from "${specifier}";`);
const CENSUS_MAIN: Tree = {
  "package.json": JSON.stringify({ name: "fixture", type: "module", imports: { "#src/*": "./src/*", "#scripts/*": "./scripts/*", "#test/*": "./test/*" } }),
  "src/lib/rule-suites.ts": [
    "export const CENSUS_POPULATION = [];", "export const RETAINED_RULE_SUITES = [];",
    "export const RULE_SUITE_NAME_RE = /census|ratchet|baseline/;", 'export const RULE_SUITE_DIR = "test/rules/";',
  ].join("\n") + "\n",
  "src/lib/leaf.ts": "export const leaf = 1;\n",
  [`src/${RUNNER}.ts`]: 'export { leaf as boot } from "#src/lib/leaf.js";\n',
  "test/first.test.ts": importer(`../src/${RUNNER}.js`),
  "test/held.test.ts": importer(),
  [BASELINE]: JSON.stringify({ importerCount: 2, largestScc: 85, medianReachPercent: 100, resolution: "package-imports",
    importers: ["test/first.test.ts", "test/held.test.ts"] }, null, 2) + "\n",
};

/** The light gate's census counts over the worktree: `rmd census-precheck --counts-only`, in this process. */
function censusCountsGate(t: TestContext) {
  return async (path: string): Promise<PreopenGateResult> => {
    const out = t.mock.method(console, "log", () => {});
    const err = t.mock.method(console, "error", () => {});
    let status: number;
    try {
      status = await census.main(["--base", "origin/main", "--counts-only", "--root", path]);
    } finally {
      out.mock.restore();
      err.mock.restore();
    }
    const stderr = err.mock.calls.map(c => (c.arguments as unknown[]).join(" ")).join("\n");
    const rows = stderr.split("\n").filter(line => line.startsWith("  ")).map(line => line.trim());
    return status === 0 ? { kind: "pass", durationMs: 1 } : { kind: "fail", failedSteps: rows.length > 0 ? rows : [stderr], durationMs: 1 };
  };
}

test("W1-T9741: a new test importing src/run-task.ts past the reach ceiling fails the pre-open gate", async t => {
  const h = await build(t, {
    files: [NEW], seed: CENSUS_MAIN, gate: censusCountsGate(t),
    turns: [(cwd) => { write(cwd, { [NEW]: importer() }); return "REPORT\nCOMMIT_MESSAGE: test(d): add a suite\n"; }],
  });
  const [first] = steps(h.rows, "implement.preopen_gate");
  assert.equal(first!.result, "fail", JSON.stringify(first));
  assert.equal(h.gates[0]!.status, "", "the counted suite is committed, not untracked");
  assert.equal(first!.tree_committed, true);
  const failed = (first!.failed as string[]).join("\n");
  assert.match(failed, /affected-reach: importerCount 3 > ceiling 2/);
  assert.ok(failed.includes(NEW), failed);

  // Control: the same suite importing the module that defines the function passes the same gate.
  const repaired = await build(t, {
    files: [NEW], seed: CENSUS_MAIN, gate: censusCountsGate(t),
    turns: [(cwd) => { write(cwd, { [NEW]: suite('import { leaf } from "#src/lib/leaf.js";') }); return "REPORT\nCOMMIT_MESSAGE: test(d): add a suite\n"; }],
  });
  assert.deepEqual(steps(repaired.rows, "implement.preopen_gate").map(row => row.result), ["pass"]);
});
