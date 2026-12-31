/**
 * W1-T11763 — A PLAN DIFF IS LINTED BY TRUSTED CODE WHERE THE PROOF SANDBOX CANNOT START, OR IT STAYS UNPUBLISHED.
 *
 * #17406 (2026-11-08) was pushed from a Mac with two deterministic proof errors in its shards: the lint read the absent
 * sandbox as "could not run" and let the push through. Here the real hooks/pre-push runs through the real push leaf, in a
 * fixture gate root whose `lint-plan` entry records how it was started and then runs this repository's real lint. The
 * pushed tree carries a recording copy of everything it could be tricked into running. `bwrap` is a stub that cannot start.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import * as push from "#src/lib/git-push.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planPrPreflight, planPrPreflightAllows, planPrPreflightAsync, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { worktreeAdd } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { requiresLinux } from "#test/helpers/host-requirement.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TITLE = "W1-T11763 criterion 1";
type Row = Record<string, unknown> & { step: string };
interface LintStart { argv: string[]; cwd: string; home: string; env: string[] }

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const lines = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);

const shard = (proofs: string[]): string => [
  "- id: W9-T1",
  '  title: "a fixture task"',
  "  repo: remudero",
  "  type: implement",
  "  design: |",
  "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
  "  verify: auto",
  "  status: queued",
  '  origin: "fixture"',
  "  files:",
  "    - docs/a.md",
  "  acceptance:",
  ...proofs.flatMap((proof, i) => [`    - claim: "claim ${i + 1} of the doc"`, `      proof: ${JSON.stringify(proof)}`]),
  "",
].join("\n");
const CLEAN = shard(["grep: says hello in docs/a.md"]);
const TWO_ERRORS = shard(["the doc says hello", "the doc says goodbye"]);

/** Sets env vars until the test ends. */
function setEnv(t: TestContext, vars: Record<string, string>): void {
  const saved = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, vars);
  t.after(() => { for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}

/** `real` seeds the pushed repository's base with this checkout's own lint, which the plan-PR preflight compares with;
 *  `canned` is a lint that prints that text and exits 1, for a test of what is done with an answer. */
function fixture(t: TestContext, { real = false, canned }: { real?: boolean; canned?: string } = {}) {
  const root = ownedFixtureDir(t, "t11763").dir;
  const starts = join(root, "lint-starts.jsonl");
  const ran = join(root, "candidate-ran.log");
  const verb = canned !== undefined
    ? `export async function lintPlanCommand(_argv: string[]): Promise<number> {\n  console.log(${JSON.stringify(canned)});\n  return 1;\n}\n`
    : `export async function lintPlanCommand(argv: string[]): Promise<number> {
  appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ argv, cwd: process.cwd(), home: process.env.HOME, env: Object.keys(process.env) }) + "\\n");
  const r = spawnSync(process.execPath, ["--import", "tsx", ${JSON.stringify(join(REPO_ROOT, "src/run-task.ts"))}, ...argv], { cwd: ${JSON.stringify(REPO_ROOT)}, encoding: "utf8" });
  process.stdout.write(r.stdout); process.stderr.write(r.stderr);
  return r.status ?? 2;
}
`;
  const imports = `import { appendFileSync } from "node:fs";\nimport { spawnSync } from "node:child_process";\n`;
  const recordRun = `import { appendFileSync as note } from "node:fs";\nnote(${JSON.stringify(ran)}, import.meta.url + "\\n");\n`;
  const lintFiles = (dir: string, own: boolean): void => {
    for (const path of ["src/lib/task-linter.ts", ...(real ? ["src/run-task.ts", "scripts/lint-plan-offline.mjs", "scripts/lint-plan-precheck.mjs", "package.json"] : [])]) {
      put(join(dir, path), readFileSync(join(REPO_ROOT, path), "utf8"));
    }
    if (real) return;
    put(join(dir, "src/run-task.ts"), `${imports}${own ? "" : recordRun}${verb}process.exitCode = await lintPlanCommand(process.argv.slice(2));\n`);
    for (const name of ["lint-plan-offline", "lint-plan-precheck"]) put(join(dir, `scripts/${name}.mjs`), recordRun);
    put(join(dir, "package.json"), JSON.stringify({ type: "module", scripts: { "lint-plan:fast": "node scripts/lint-plan-offline.mjs --base origin/main" } }));
  };

  const gate = gitRepo({ scope: t, kind: "t11763-gate" });
  lintFiles(gate.dir, true);
  put(join(gate.dir, "src/lib/git-push.ts"), `export * from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/git-push.ts")).href)};\n`);
  mkdirSync(join(gate.dir, "hooks"), { recursive: true });
  copyFileSync(join(REPO_ROOT, "hooks/pre-push"), join(gate.dir, "hooks/pre-push"));
  chmodSync(join(gate.dir, "hooks/pre-push"), 0o755);
  gate.git("add", "-A");
  gate.git("commit", "-q", "-m", "chore: gate root");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(gate.dir, "node_modules"));

  const remote = gitRepo({ scope: t, bare: true, kind: "t11763-remote" });
  const seed = gitRepo({ scope: t, kind: "t11763-seed" });
  lintFiles(seed.dir, false);
  put(join(seed.dir, "bin/rmd"), `#!/bin/sh\necho bin/rmd >> ${ran}\n`);
  chmodSync(join(seed.dir, "bin/rmd"), 0o755);
  put(join(seed.dir, "plan/tasks.yaml"), "[]\n");
  put(join(seed.dir, "plan/tasks.d/.gitkeep"), "");
  copyFileSync(join(REPO_ROOT, "plan/policy.yaml"), join(seed.dir, "plan/policy.yaml"));
  put(join(seed.dir, "docs/a.md"), "initial fixture text\n");
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "chore: base");
  seed.addRemote("origin", remote.dir);
  seed.git("push", "-q", "origin", "main");
  const base = seed.git("rev-parse", "HEAD").trim();
  const branch = "run-W9-T1-1";
  const wt = join(root, "wt");
  worktreeAdd(seed.dir, wt, branch, "origin/main", { readRemoteHead: () => base, warn: () => {} });
  const git = (...args: string[]): string => seed.git("-C", wt, ...args).trim();
  const commit = (files: Record<string, string>, subject = "docs(plan): file a task"): string => {
    for (const [path, text] of Object.entries(files)) put(join(wt, path), text);
    git("add", "--", ...Object.keys(files));
    git("commit", "-q", "-m", subject);
    return git("rev-parse", "HEAD");
  };

  // This host's bwrap cannot start, and the state root is the fixture's own.
  put(join(root, "bin/bwrap"), "#!/bin/sh\necho 'fixture: bwrap cannot start' >&2\nexit 1\n");
  chmodSync(join(root, "bin/bwrap"), 0o755);
  const state = join(root, "remudero");
  put(join(root, "home/.config/remudero/config.json"), JSON.stringify({ claudeBin: process.execPath, root: state }));
  setEnv(t, {
    PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`, HOME: join(root, "home"),
    RMD_HARNESS_HOOKS_DIR: join(gate.dir, "hooks"), RMD_PREPUSH_GATES: "1",
    GH_TOKEN: "fixture-token", GH_APP_ID: "4242", GH_APP_PRIVATE_KEY_PATH: "/nonexistent/fixture.pem",
  });
  return {
    root, wt, base, branch, git, commit, gate, ran, gateSha: gate.git("rev-parse", "HEAD").trim(),
    starts: () => lines(starts).map((l) => JSON.parse(l) as LintStart),
    rows: () => lines(join(state, "state", "ledger.ndjson")).map((l) => JSON.parse(l) as Row).filter((r) => r.step.startsWith("plan_pr.lint_")),
    published: () => remote.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`).trim(),
  };
}

/** Pushes through the leaf, answering what the gate printed and what the push threw. */
const pushThroughLeaf = (wt: string): Promise<{ stderr: string; error?: unknown }> =>
  capturing(() => withLiveWritesAllowed(() => push.gitPushRunBranch(wt)));

async function capturing<T>(run: () => T | Promise<T>): Promise<{ stderr: string; error?: unknown; value?: T }> {
  const write = process.stderr.write;
  let stderr = "", error: unknown, value: T | undefined;
  process.stderr.write = ((chunk: unknown) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  try {
    value = await run();
  } catch (cause) {
    error = cause;
  } finally {
    process.stderr.write = write;
  }
  return { stderr, error, value };
}

test(`${TITLE}: two deterministic proof errors in a plan-only shard are found by gate-root code and refuse the push`, async (t) => {
  const f = fixture(t);
  const head = f.commit({ "plan/tasks.d/W9-T1-x.yaml": TWO_ERRORS });
  const { stderr, error } = await pushThroughLeaf(f.wt);
  assert.ok(error instanceof push.PushFailedError, stderr);
  assert.match(stderr, /the plan lint CI runs on this diff REFUSES it/);
  assert.match(stderr, /the doc says hello/);
  assert.match(stderr, /the doc says goodbye/);
  assert.match(stderr, /pre-push REFUSED/);
  assert.equal(f.published(), "", "nothing was published");

  const [start, ...more] = f.starts();
  assert.deepEqual(more, []);
  assert.equal(start!.cwd, f.gate.dir, "the lint runs from the gate root");
  assert.equal(start!.argv[start!.argv.indexOf("--repo-root") + 1], f.wt);
  assert.equal(start!.argv[start!.argv.indexOf("--base") + 1], f.base);
  assert.deepEqual(start!.env.filter((k) => /^GH_|TOKEN|PRIVATE_KEY/.test(k)), []);
  assert.notEqual(start!.home, process.env.HOME);
  assert.equal(existsSync(start!.home), false, "the throwaway HOME is removed");

  assert.deepEqual(lines(f.ran), [], "nothing the candidate carries ran");
  spawnSync(process.execPath, [join(f.wt, "scripts/lint-plan-offline.mjs")]);
  spawnSync(join(f.wt, "bin/rmd"));
  assert.equal(lines(f.ran).length, 2, "control: the candidate's recorders are live");

  const [row, ...others] = f.rows();
  assert.deepEqual(others, []);
  assert.deepEqual(
    { step: row!.step, route: row!.route, outcome: row!.outcome, owner: row!.owner, base: row!.base_sha, head: row!.candidate_sha, gate: row!.gate_root_sha, tree: row!.candidate_tree },
    { step: "plan_pr.lint_verdict", route: "trusted", outcome: "finding", owner: f.branch, base: f.base, head, gate: f.gateSha, tree: f.git("rev-parse", "HEAD^{tree}") },
  );
});

test(`${TITLE}: a clean plan-only candidate pushes, with a pass row for its own trees`, async (t) => {
  const f = fixture(t);
  const head = f.commit({ "plan/tasks.d/W9-T1-x.yaml": CLEAN });
  const { stderr, error } = await pushThroughLeaf(f.wt);
  assert.equal(error, undefined, stderr);
  assert.equal(f.published(), head);
  assert.equal(f.starts().length, 1);
  assert.deepEqual(f.rows().map((r) => [r.step, r.outcome, r.candidate_sha]), [["plan_pr.lint_verdict", "pass", head]]);
});

test(`${TITLE}: a MASTER-PLAN.md-only push is linted and recorded`, async (t) => {
  const f = fixture(t);
  const head = f.commit({ "MASTER-PLAN.md": "# Updated plan\n" });
  const { stderr, error } = await pushThroughLeaf(f.wt);
  assert.equal(error, undefined, stderr);
  assert.equal(f.published(), head);
  assert.equal(f.starts().length, 1, "MASTER-PLAN.md triggered the gate-root lint");
  assert.deepEqual(f.rows().map((r) => [r.step, r.route, r.outcome, r.candidate_sha]),
    [["plan_pr.lint_verdict", "trusted", "pass", head]]);
});

for (const [name, reason, arrange] of [
  ["a candidate that also touches src/", /also changes src\/x\.ts, which is not plan data/,
    (f: ReturnType<typeof fixture>) => f.commit({ "plan/tasks.d/W9-T1-x.yaml": CLEAN, "src/x.ts": "export {};\n" })],
  ["a gate root whose lint is not the merge base's", /task-linter\.ts differs/, (f: ReturnType<typeof fixture>) => {
    writeFileSync(join(f.gate.dir, "src/lib/task-linter.ts"), "export const other = 1;\n");
    return f.commit({ "plan/tasks.d/W9-T1-x.yaml": CLEAN });
  }],
] as const) {
  test(`${TITLE}: ${name} gets no trusted result and is held unpublished with one row`, async (t) => {
    const f = fixture(t);
    const head = arrange(f);
    const { stderr, error } = await pushThroughLeaf(f.wt);
    assert.match(String((error as Error | undefined)?.message), /refused this push \(exit 3\)/, stderr);
    assert.match(stderr, reason);
    assert.doesNotMatch(stderr, /pre-push REFUSED/);
    assert.equal(f.published(), "");
    assert.deepEqual(f.starts(), [], "no lint ran");
    const [row, ...others] = f.rows();
    assert.deepEqual(others, []);
    assert.deepEqual([row!.step, row!.route, row!.owner, row!.base_sha, row!.candidate_sha, row!.gate_root_sha],
      ["plan_pr.lint_held", "held", f.branch, f.base, head, f.gateSha]);
    assert.match(String(row!.reason), reason);
    assert.equal(row!.wake, push.PLAN_LINT_WAKE);
  });
}

for (const [name, gitPush, reason] of [
  ["no git-push.ts", undefined, /plan lint HELD this push: no loader or src\/lib\/git-push\.ts under/],
  ["a git-push.ts without the trusted lint", "export {};\n", /plan lint HELD this push: this gate root has no trusted plan lint/],
] as const) {
  test(`W1-T11763: a gate root with ${name} holds a plan change and lets another push go`, async (t) => {
    const f = fixture(t);
    const module = join(f.gate.dir, "src/lib/git-push.ts");
    if (gitPush === undefined) rmSync(module);
    else writeFileSync(module, gitPush);
    const other = f.commit({ "src/x.ts": "export {};\n" }, "feat: a source change");
    const free = await pushThroughLeaf(f.wt);
    assert.equal(free.error, undefined, free.stderr);
    f.commit({ "plan/tasks.d/W9-T1-x.yaml": CLEAN });
    const { stderr, error } = await pushThroughLeaf(f.wt);
    assert.match(String((error as Error | undefined)?.message), /refused this push \(exit 3\)/, stderr);
    assert.match(stderr, reason);
    assert.equal(f.published(), other, "the plan change stays unpublished");
  });
}

test("W1-T11763: a push with no plan change starts no lint and writes no row", async (t) => {
  const f = fixture(t);
  const head = f.commit({ "src/x.ts": "export {};\n" }, "feat: a source change");
  const { stderr, error } = await pushThroughLeaf(f.wt);
  assert.equal(error, undefined, stderr);
  assert.equal(f.published(), head);
  assert.doesNotMatch(stderr, /plan lint HELD|plan lint —/);
  assert.deepEqual([f.starts(), f.rows()], [[], []]);
});

const CLEAN_OUTPUT = "### rmd lint-plan: 1 task(s) checked, 0 failing\n";
test("W1-T11763: the route answers for the pushed commit, and an answer the lint did not give is a hold", async (t) => {
  const f = fixture(t);
  const probe = () => ({ mode: "unsandboxed" as const, reason: "fixture" });
  const input = { tree: f.wt, gateRoot: f.gate.dir, probe };
  const seen: string[] = [], cuts: string[] = [], origins: string[] = [];
  const answering = (status: number | null, output: string, extra = {}): push.PlanLintRun => (argv) => {
    const data = argv[argv.indexOf("--repo-root") + 1]!;
    if (data !== f.wt) {
      cuts.push(data);
      origins.push(f.git("-C", data, "remote", "get-url", "origin"));
    }
    seen.push(data === f.wt ? "checkout" : readFileSync(join(data, "plan/tasks.d/W9-T1-x.yaml"), "utf8"));
    return { status, output, ...extra };
  };
  const pass = answering(0, CLEAN_OUTPUT);
  const head = f.commit({ "plan/tasks.d/W9-T1-x.yaml": CLEAN });
  assert.equal((await push.trustedPlanLintOverCandidate(input, pass)).kind, "pass");
  assert.equal((await push.trustedPlanLintOverCandidate({ ...input, probe: () => ({ mode: "bwrap", binary: "bwrap" }) }, pass)).kind, "sandbox");

  writeFileSync(join(f.wt, "plan/tasks.d/W9-T1-x.yaml"), "uncommitted\n");
  assert.equal((await push.trustedPlanLintOverCandidate({ ...input, candidate: head }, pass)).kind, "pass");
  assert.deepEqual(seen, ["checkout", CLEAN], "a dirty checkout is not the candidate: its commit is cut and read");
  assert.equal(f.git("worktree", "list").split("\n").length, 2, "the cut leaves no worktree registered");
  assert.equal(existsSync(cuts[0]!), false, "the cut is removed");
  assert.equal(origins[0], f.git("remote", "get-url", "origin"), "the cut names the same repository");

  const reasonOf = (r: push.TrustedPlanLint): string => (r.kind === "held" ? r.evidence.reason! : r.kind);
  assert.match(reasonOf(await push.trustedPlanLintOverCandidate(input, answering(1, "Error: boom"))), /exited 1 with no summary: Error: boom/);
  assert.match(reasonOf(await push.trustedPlanLintOverCandidate(input, answering(1, CLEAN_OUTPUT))), /no violation it could name/);
  assert.match(reasonOf(await push.trustedPlanLintOverCandidate(input, () => { throw new Error("spawn refused"); })), /could not run: spawn refused/);
  assert.match(reasonOf(await push.trustedPlanLintOverCandidate({ ...input, candidate: "no-such-ref" }, pass)), /could not be read/);
  assert.equal((await push.trustedPlanLintOverCandidate(input, answering(null, "", { timedOutMs: 5 }))).kind, "timed_out");
  assert.equal((await push.trustedPlanLintOverCandidate(input, async (argv, o) => pass(argv, o))).kind, "pass");

  f.commit({ "docs/a.md": "x\n" }, "docs: merged elsewhere (#4242)");
  f.git("reset", "-q", "--hard", head);
  f.commit({ "plan/tasks.d/W9-T1-x.yaml": `${CLEAN}# edited\n` }, "docs(plan): already merged (#4242)");
  assert.match(reasonOf(await push.trustedPlanLintOverCandidate(input, pass)), /run `git fetch origin` and push again/);
});

test("W1-T11763: the hook's lint answers 1 for a finding and 3 for a hold, and a row it cannot write is printed", async (t) => {
  const f = fixture(t, { canned: "\u2717 W9-T1: 1 violation(s)\n    [proof-dialect] a bare title\n### rmd lint-plan: 1 task(s) checked, 1 failing" });
  const lint = (stdin: string) => capturing(() => push.prePushPlanLint(stdin, { gateRoot: f.gate.dir, tree: f.wt }));
  const pushOf = (sha: string) => `refs/heads/${f.branch} ${sha} refs/heads/${f.branch} ${"0".repeat(40)}\n`;
  const plan = f.commit({ "plan/tasks.d/W9-T1-x.yaml": TWO_ERRORS });
  const red = await lint(pushOf(plan));
  assert.equal(red.value, 1, red.stderr);
  assert.match(red.stderr, /\[proof-dialect\] a bare title/);

  const mixed = f.commit({ "src/x.ts": "export {};\n" });
  const held = await lint("");
  assert.equal(held.value, push.PLAN_LINT_HELD_EXIT, held.stderr);
  assert.match(held.stderr, new RegExp(`plan lint HELD ${f.branch} at ${mixed}`));
  assert.equal((await lint(pushOf(mixed) + pushOf(plan))).value, 1, "a finding on one branch outranks a hold on another");
  assert.deepEqual(f.rows().map((r) => r.step), ["plan_pr.lint_verdict", "plan_pr.lint_held", "plan_pr.lint_held", "plan_pr.lint_verdict"]);

  writeFileSync(join(f.root, "home/.config/remudero/config.json"), "not json");
  const unwritten = await lint(pushOf(mixed));
  assert.equal(unwritten.value, push.PLAN_LINT_HELD_EXIT, "the hold does not depend on its row");
  assert.match(unwritten.stderr, /no state root for its ledger rows/);
  assert.match(unwritten.stderr, new RegExp(`plan_pr\\.lint_held could not be ledgered.*"candidate_sha":"${mixed}"`));
  assert.equal(f.rows().length, 4);
});

test("W1-T11763: the awaited probe leaves the lint to the sandbox where bwrap starts", { skip: requiresLinux("only Linux asks bwrap whether it starts") }, async (t) => {
  const f = fixture(t);
  f.commit({ "plan/tasks.d/W9-T1-x.yaml": CLEAN });
  const input = { tree: f.wt, gateRoot: f.gate.dir };
  const pass = async () => ({ status: 0, output: CLEAN_OUTPUT });
  assert.equal((await push.trustedPlanLintOverCandidate(input, pass)).kind, "pass", "control: this bwrap cannot start");
  writeFileSync(join(f.root, "bin/bwrap"), "#!/bin/sh\nexit 0\n");
  assert.equal((await push.trustedPlanLintOverCandidate(input, pass)).kind, "sandbox");
});

test("W1-T11763: a foreign plan tree without a matching base lint is held without running its script", async (t) => {
  const repo = gitRepo({ scope: t, kind: "t11763-foreign" });
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const ran = join(repo.dir, "candidate-lint-ran");
  put(join(repo.dir, "scripts/lint-plan-precheck.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ran)}, "ran");\n`);
  put(join(repo.dir, "plan/x.yaml"), "x: 1\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "docs: plan");
  const probe = () => ({ mode: "unavailable" as const, reason: "fixture" });
  const neverRun: push.PlanLintRun = () => assert.fail("no lint runs");
  const held = await push.trustedPlanLintOverCandidate({ tree: repo.dir, gateRoot: REPO_ROOT, probe }, neverRun);
  assert.equal(held.kind, "held");
  assert.match(held.evidence.reason ?? "", /merge base has no plan lint to match/);
  assert.deepEqual([held.evidence.base_sha, held.evidence.candidate_sha, held.evidence.gate_root_sha],
    [repo.git("rev-parse", "HEAD^"), repo.git("rev-parse", "HEAD"), spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).stdout.trim()]);
  assert.equal(existsSync(ran), false);
  assert.equal((await push.trustedPlanLintOverCandidate({ tree: repo.dir, candidate: "HEAD^", gateRoot: REPO_ROOT, probe }, neverRun)).kind, "no_lint");
});

test("W1-T11763: a repository with no plan lint is not held, and adding a lint script to it is", async (t) => {
  const repo = gitRepo({ scope: t, kind: "t11763-no-lint" });
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const commit = (path: string, text: string): void => {
    put(join(repo.dir, path), text);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "docs: plan");
  };
  const probe = () => ({ mode: "unavailable" as const, reason: "fixture" });
  const ask = () => push.trustedPlanLintOverCandidate({ tree: repo.dir, gateRoot: REPO_ROOT, probe }, () => assert.fail("no lint runs"));
  commit("plan/x.yaml", "x: 1\n");
  assert.deepEqual(await ask(), { kind: "no_lint" });
  commit("scripts/lint-plan-other.mjs", "process.exit(0);\n");
  assert.equal((await ask()).kind, "held", "a candidate cannot bring its own lint");
});

test("W1-T11763: a plan change with no lint in either tree is absent, not held", async (t) => {
  const repo = gitRepo({ scope: t, kind: "t11763-no-plan-lint" });
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(join(repo.dir, "plan/x.yaml"), "x: 1\n");
  repo.git("add", "plan/x.yaml");
  repo.git("commit", "-q", "-m", "docs: plan without lint");
  const probe = () => ({ mode: "unavailable" as const, reason: "fixture" });
  const neverRun: push.PlanLintRun = () => assert.fail("no lint exists to run");
  assert.equal((await push.trustedPlanLintOverCandidate({ tree: repo.dir, gateRoot: REPO_ROOT, probe }, neverRun)).kind, "no_lint");
  const unreadable = ownedFixtureDir(t, "t11763-unreadable-no-plan-lint").dir;
  assert.equal((await push.trustedPlanLintOverCandidate({ tree: unreadable, gateRoot: REPO_ROOT, probe }, neverRun)).kind, "no_lint");

  // A scripts/ that is there and cannot be listed (a link to itself) does not prove the lint is absent.
  symlinkSync("scripts", join(unreadable, "scripts"));
  const held = await push.trustedPlanLintOverCandidate({ tree: unreadable, gateRoot: REPO_ROOT, probe }, neverRun);
  assert.equal(held.kind, "held");
  assert.match(held.evidence.reason ?? "", /could not be read/);
});

test("W1-T11763: MASTER-PLAN.md alone is plan data and starts the trusted lint", async (t) => {
  const f = fixture(t, { real: true });
  f.commit({ "MASTER-PLAN.md": "# Fixture plan\n" });
  const lint = await push.trustedPlanLintOverCandidate({ tree: f.wt, gateRoot: f.gate.dir }, async () => ({ status: 0, output: CLEAN_OUTPUT }));
  assert.equal(lint.kind, "pass");
  assert.equal(lint.evidence.route, "trusted");
});

test("W1-T11763 criterion 2: the plan-PR preflight's lint step takes the trusted route, and criterion 3: a held check is ledgered and refuses the push", async (t) => {
  const f = fixture(t, { real: true });
  const head = f.commit({ "plan/tasks.d/W9-T1-x.yaml": TWO_ERRORS });
  const green = () => ({ status: 0, output: "" });
  const input = { cwd: f.wt, title: "docs(plan): file a task", body: "" };
  const only = { taskIdExistence: green, shardCensus: green, checkProof: () => 0, destinationStateDir: () => undefined, budgetMs: () => 600_000 };
  const judge = (result: PlanPrPreflightResult) => {
    const rows: Row[] = [];
    const allowed = planPrPreflightAllows(result, { lane: "fixture-lane", branch: f.branch, log: (step, extra) => void rows.push({ step, ...extra }) });
    return { allowed, rows };
  };
  const red = await planPrPreflightAsync(input, { ...only, taskIdExistence: async () => green(), shardCensus: async () => green(), checkProof: async () => 0 });
  assert.match(JSON.stringify(red.failures), /the doc says hello.*the doc says goodbye/);
  const refused = judge(red);
  assert.equal(refused.allowed, false);
  assert.deepEqual(refused.rows.map((r) => r.step), ["plan_pr.lint_verdict", "plan_pr.preflight_refused"]);
  assert.deepEqual([refused.rows[0]!.outcome, refused.rows[0]!.base_sha, refused.rows[0]!.candidate_sha], ["finding", f.base, head]);

  const mixed = f.commit({ "src/x.ts": "export {};\n" });
  const held = planPrPreflight(input, only);
  assert.deepEqual([held.ok, held.failures], [true, []], "a hold is not a finding");
  const stopped = judge(held);
  assert.equal(stopped.allowed, false);
  assert.deepEqual(stopped.rows.map((r) => [r.step, r.owner, r.base_sha, r.candidate_sha, r.wake]),
    [["plan_pr.lint_held", "fixture-lane", f.base, mixed, push.PLAN_LINT_WAKE]]);

  const unanswered = (vars: Record<string, string>, budgetMs: number) => {
    const saved = process.env.NODE_OPTIONS;
    Object.assign(process.env, vars);
    try { return planPrPreflight(input, { ...only, budgetMs: () => budgetMs }); }
    finally { if (saved === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = saved; }
  };
  const dead = unanswered({ NODE_OPTIONS: "--require /nonexistent/preload.cjs" }, 600_000);
  assert.match(String(dead.timedOut?.[0]?.heldLint?.reason), /own process gave no answer \(exit 1\)/);
  assert.match(String(unanswered({}, 1).timedOut?.[0]?.firstLine), /timed out after 1 ms/);

  // A lane with no log of its own still leaves the row, in the ledger.
  assert.equal(planPrPreflightAllows(held, { lane: "fixture-lane", branch: f.branch }), false);
  assert.deepEqual(f.rows().map((r) => [r.step, r.owner]), [["plan_pr.lint_held", "fixture-lane"]]);
});
