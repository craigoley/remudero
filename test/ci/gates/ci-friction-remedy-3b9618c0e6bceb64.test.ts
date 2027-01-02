/**
 * W1-T19382: the check that sent most builds back before their pull request opened counts totals this repository does not let
 * grow. The build's worker could settle each count itself, but nothing told it to ask, and the count left out the new files
 * its edits had just added, because the harness commits them later.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { CHECK_EDITS_COMMAND, outputContractLines } from "#src/lib/compaction.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readGateSummary, runPreopenGate } from "#src/lib/preopen-gate.js";
import type { spawnWorker, WorkerResult } from "#src/lib/worker.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { main } from "#scripts/census-precheck.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { main as ledgerSteps } from "#scripts/write-only-ledger-step-ratchet.mjs";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

type Tree = Record<string, string>;
const PRECHECK = "scripts/census-precheck.mjs";
const ADDED = "test/worker/a-stale-tree-is-refused.test.ts";
const CAPPED: Tree = {
  "package.json": JSON.stringify({ type: "module" }),
  "scripts/census-precheck.mjs": "// the real script runs from this repository\n",
  "scripts/clock-signature-baseline.json": "{}",
  "scripts/fixture-copy-baseline.json": JSON.stringify({ gitInitSites: 0, gitInitFiles: 0, repoBuilderFunctionNames: 0, ledgerHelperNames: 0 }),
  "src/a.ts": "export const a = 1;\n",
  "test/one.test.ts": "export {};\n",
};

/** The two files as a recorded round had them: PR 24316's build added the first and was sent back for its name. */
const stale = (name: string) => `function ${name}(t: unknown): { dir: string; commit: string } { return build(t); }\n`;
const REFUSED = stale(["stale", "Clone"].join("")), REPAIRED = stale("staleTree");

function write(dir: string, tree: Tree): void {
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** This repository's own count check, over the tree at `cwd`. */
function precheck(cwd: string, args: readonly string[]) {
  const ran = spawnSync(process.execPath, [join(REPO_ROOT, PRECHECK), "--root", cwd, ...args], { cwd, encoding: "utf8" });
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` };
}

/** The one command a build's prompt names, over the tree at `cwd`. */
const checkEdits = (cwd: string) => spawnSync(process.execPath, [join(REPO_ROOT, "scripts/check-edits.mjs"), "--root", cwd], { cwd, encoding: "utf8" });

const worker = (text: string): WorkerResult => ({
  sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "test", effort: "test", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
  modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

/** One build up to its push. The gate counts the committed tree, as the light gate's first step does. */
async function build(t: TestContext, shell: boolean, repairs: boolean) {
  const { dir: root } = ownedFixtureDir(t, "counts-build");
  const origin = gitRepo({ bare: true, scope: t }), seed = gitRepo({ scope: t });
  write(seed.dir, CAPPED);
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "the base");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const checkout = gitRepo({ cloneFrom: origin.dir, scope: t });
  checkout.git("config", "user.name", "fixture");
  checkout.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root, "repos"));
  renameSync(checkout.dir, join(root, "repos", "remudero"));
  write(root, { "tasks.yaml": `- id: D\n  title: a stale tree is refused\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  origin: test\n  status: queued\n  files: [${ADDED}]\n` });
  const prompts: string[] = [], judged: string[] = [];
  const spawn = async ({ cwd, prompt }: Parameters<typeof spawnWorker>[0]) => {
    prompts.push(prompt);
    if (prompts.length === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    if (prompts.length === 2) write(cwd, { [ADDED]: REFUSED });
    // The worker does what its prompt asks, with the tools it has, and repairs what that names.
    const asked = shell && prompt.split("\n").includes(`    ${CHECK_EDITS_COMMAND}`);
    const refused = asked ? checkEdits(cwd).status === 1 : prompts.length > 2;
    if (refused && repairs) write(cwd, { [ADDED]: REPAIRED });
    return worker("REPORT\nCOMMIT_MESSAGE: test(worker): a stale tree is refused\n");
  };
  let end: unknown;
  await withLiveWritesAllowed(() => runTask("D", {
    owner: "acme", spawn, skipGitSync: true, planPath: join(root, "tasks.yaml"), handOffAtPrOpen: true,
    config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "counts-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    readHeadShaForProvenance: () => "c".repeat(40),
    coveragePrecheckPorts: { changedFiles: () => [] },
    implementPush: async () => { throw new Error("the fixture stops the run before its branch is pushed"); },
    preopenGateRunner: (path, deps) => runPreopenGate(path, { ...deps, hosted: undefined, runPushGate: async () => ({ kind: "skipped", reason: "fixture" }),
      runGate: async (cwd) => {
        const counts = precheck(cwd, ["--counts-only"]);
        judged.push(readFileSync(join(cwd, ADDED), "utf8"));
        const summary = join(root, "summary.json");
        writeFileSync(summary, JSON.stringify({ ok: counts.status === 0, finishedAt: "2099-01-01T00:00:00.000Z",
          steps: [{ name: "census-precheck", ok: counts.status === 0, detail: counts.output }] }));
        return { exitCode: counts.status, summary: readGateSummary(summary, 0) };
      } }),
  })).catch((error: unknown) => { end = error; });
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const said = JSON.stringify({ end: String(end), steps: rows.map((r) => [r.step, r.result, r.failed, r.reason]) });
  return { prompts, judged, said, gates: rows.filter((r) => r.step === "implement.preopen_gate"), repairs: rows.filter((r) => r.step === "implement.preopen_continued") };
}

test("W1-T19382: preopen:census-precheck is prevented, not retried", async (t) => {
  const ran = await build(t, true, true);
  assert.deepEqual(ran.judged, [REPAIRED], `the worker settled the count before the gate looked; ${ran.said}`);
  assert.deepEqual(ran.gates.map((g) => [g.result, g.failed]), [["pass", []]], ran.said);
  assert.equal(ran.repairs.length, 0, "no second model round is spent");
});

test("W1-T19382: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const ran = await build(t, false, true);
  assert.deepEqual(ran.judged, [REFUSED, REPAIRED], ran.said);
  assert.deepEqual(ran.gates.map((g) => [g.result, g.failed]), [["fail", ["census-precheck"]], ["pass", []]], ran.said);
  assert.equal(ran.repairs.length, 1);
  assert.match(ran.prompts.at(-1)!, /repoBuilderFunctionNames 1 > baseline 0/, "the worker is told which count");

  const left = await build(t, true, false);
  assert.deepEqual(left.gates.map((g) => g.result), ["fail", "fail"], "a count the worker leaves is refused each time, never hidden");
});

test("a build the harness commits for is told to check its saved edits", () => {
  assert.ok(outputContractLines("D", true).includes(`    ${CHECK_EDITS_COMMAND}`));
  // A worker that commits its own work is told so only where the script is (W1-T20810).
  assert.ok(!outputContractLines("D").some((line) => line.includes(CHECK_EDITS_COMMAND)));
});

/** `main` in this process over `repo`, with what it printed. */
function counts(t: TestContext, repo: GitRepo, ...args: string[]): { status: number; output: string } {
  const lines: string[] = [];
  const mocks = (["log", "error"] as const).map((name) => t.mock.method(console, name, (line: unknown) => { lines.push(String(line)); }));
  try {
    return { status: main(["--root", repo.dir, "--base", "main", ...args]), output: lines.join("\n") };
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
}

test("a count of saved edits includes the new files git does not hold yet, and leaves the index alone", (t) => {
  const repo = gitRepo({ scope: t });
  write(repo.dir, { ...CAPPED, "scripts/write-only-ledger-step-baseline.json": JSON.stringify({ recordOnly: {} }) });
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "the base");
  const index = () => readFileSync(join(repo.dir, ".git", "index")).toString("hex");
  const before = index();
  assert.equal(counts(t, repo, "--counts-only", "--uncommitted").status, 0, "a tree with nothing new is counted as it was");

  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "linked"));
  write(repo.dir, { [ADDED]: REFUSED });
  assert.match(counts(t, repo, "--counts-only").output, /counts OK — 0 changed file/, "without the flag the new file is not seen");
  const seen = counts(t, repo, "--counts-only", "--uncommitted");
  assert.equal(seen.status, 1, seen.output);
  assert.match(seen.output, /repoBuilderFunctionNames 1 > baseline 0/);
  write(repo.dir, { [ADDED]: REPAIRED });
  assert.match(counts(t, repo, "--counts-only", "--uncommitted").output, /counts OK — 1 changed file/, "a link is not a file to count");
  assert.equal(index(), before, "the checkout's index is only read");
  assert.equal(repo.git("status", "--short").includes(`?? test/worker/`), true);
});

test("a count of saved edits puts the caller's index back, and is asked of the counts alone", (t) => {
  const repo = gitRepo({ scope: t });
  write(repo.dir, CAPPED);
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "the base");
  write(repo.dir, { [ADDED]: REFUSED });
  const held = process.env.GIT_INDEX_FILE;
  try {
    for (const given of [undefined, join(repo.dir, ".git", "index")]) {
      if (given === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = given;
      assert.equal(counts(t, repo, "--counts-only", "--uncommitted").status, 1);
      assert.equal(process.env.GIT_INDEX_FILE, given);
    }
  } finally {
    if (held === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = held;
  }
  const whole = counts(t, repo, "--uncommitted");
  assert.equal(whole.status, 2);
  assert.match(whole.output, /could not measure — --uncommitted needs --counts-only/);
});

test("a count of saved edits asks the worker only for the ledger steps its own edits left unread", (t) => {
  const repo = gitRepo({ scope: t });
  const emits = (step: string) => `log("${step}", {});\n`;
  write(repo.dir, { ...CAPPED, "src/old.ts": emits("main.left_unread"),
    "scripts/write-only-ledger-step-baseline.json": `${JSON.stringify({ _comment: "", writeOnly: [], recordOnly: {} }, null, 2)}\n` });
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "main left a step unread");
  const asked = () => {
    const lines: string[] = [];
    return { status: ledgerSteps(["--root", repo.dir, "--base", "main"], { log: (line: string) => lines.push(line) }), output: lines.join("\n") };
  };
  assert.equal(asked().status, 1, "main's own tree is still refused for its step");

  write(repo.dir, { "src/a.ts": "export const a = 2;\n" });
  assert.equal(asked().status, 0, asked().output);
  assert.equal(counts(t, repo, "--counts-only", "--uncommitted").status, 0, "main's step is not the worker's to settle");

  write(repo.dir, { "src/new.ts": emits("build.left_unread") });
  const seen = counts(t, repo, "--counts-only", "--uncommitted");
  assert.equal(seen.status, 1, seen.output);
  assert.match(seen.output, /write-only-ledger-step: BLOCKED — 1 unrecorded.*steps: build\.left_unread$/m);
});

test("an unread ledger step whose recorded row a branch takes out is that branch's to answer for", (t) => {
  const repo = gitRepo({ scope: t });
  const list = (writeOnly: string[], recordOnly: Tree) => ({ "scripts/write-only-ledger-step-baseline.json": `${JSON.stringify({ _comment: "", writeOnly, recordOnly }, null, 2)}\n` });
  write(repo.dir, { "src/old.ts": 'log("debt.unread", {});\nlog("recorded.unread", {});\nlog("main.left_unread", {});\n', ...list(["debt.unread"], { "recorded.unread": "a record" }) });
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "the base");
  repo.git("switch", "--quiet", "-c", "work");
  const verdict = (rows: Tree) => {
    write(repo.dir, rows);
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "--allow-empty", "-m", "the change");
    const lines: string[] = [];
    const status = ledgerSteps(["--root", repo.dir, "--base", "main"], { log: (line: string) => lines.push(line) });
    return { status, refused: /^WRITE-ONLY[^\n]*\n((?: {2}\S+\n)*)/m.exec(lines.join("\n"))?.[1]?.trim().split(/\s+/) ?? [] };
  };
  assert.deepEqual(verdict({}), { status: 0, refused: [] }, "main's unlisted step is still main's");
  assert.deepEqual(verdict(list([], { "recorded.unread": "a record" })), { status: 1, refused: ["debt.unread"] });
  assert.deepEqual(verdict(list(["debt.unread"], {})), { status: 1, refused: ["recorded.unread"] });
});
