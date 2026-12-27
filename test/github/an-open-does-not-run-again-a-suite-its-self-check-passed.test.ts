/**
 * The pre-open self-check runs a build's filed proofs, and minutes later the open ran every one of them again on the same files.
 * A suite proof that passed in the self-check is now reused by the open while the files, the proof and the merge base are unchanged.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { keepSuiteProofPasses, type OpenPullRequestProofResult } from "#src/lib/pr-open.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

/** Only a repository with a registered test suite runs a `unit test:` proof. */
const TARGET = { owner: "craigoley", repo: "remudero" };
const TITLE = "a torn row is refused";
const SUITE = "test/parse/parse.test.ts";
const PASS: OpenPullRequestProofResult = { status: 0, stdout: "verdict:    pass\n" };

const put = (dir: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
const worker = (text: string): WorkerResult => ({
  sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "test", effort: "test", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
  modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

/** One whole build up to its opened pull request. Its self-check runs the proofs for real; the open's own runs are counted. */
async function build(t: TestContext, leavesAFileOut: boolean) {
  const { dir: root } = ownedFixtureDir(t, "reused-proof-build");
  const plan = `- id: W1-T9\n  title: the parser refuses a torn row\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  origin: test\n` +
    `  status: queued\n  files: [src/parse.ts, ${SUITE}]\n  acceptance:\n    - claim: a torn row is refused\n      proof: "unit test: ${TITLE}"\n` +
    `    - claim: the parser names the cause\n      proof: "grep: torn in src/parse.ts"\n`;
  const origin = gitRepo({ bare: true, scope: t }), seed = gitRepo({ cloneFrom: origin.dir, scope: t });
  put(seed.dir, { "plan/tasks.yaml": plan, "package.json": '{"type":"module","imports":{"#src/*":"./src/*"}}\n', "test/setup/tmp-hygiene.ts": "export {};\n",
    "src/parse.ts": "export const parse = (row: string): string => row;\n" });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(seed.dir, "node_modules"));
  seed.git("add", "-A");
  seed.git("commit", "-qm", "seed");
  seed.git("push", "-q", "origin", "main");
  writeFileSync(join(root, "tasks.yaml"), plan);
  const checkout = join(root, "repos", "remudero");
  seed.git("clone", "-q", origin.dir, checkout);
  seed.git("-C", checkout, "config", "user.email", "fixture@remudero.invalid");
  seed.git("-C", checkout, "config", "user.name", "fixture");
  let calls = 0;
  const askedAtOpen: string[] = [];
  const opened: string[][] = [];
  let checked = false;
  const result = await withLiveWritesAllowed(() => runTask("W1-T9", {
    skipGitSync: true, owner: TARGET.owner, planPath: join(root, "tasks.yaml"),
    config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    spawn: async ({ cwd }: { cwd: string }) => {
      if ((calls += 1) === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
      put(cwd, { "src/parse.ts": 'export const parse = (row: string): string => { if (row === "") throw new Error("torn"); return row; };\n',
        [SUITE]: `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { parse } from "#src/parse.js";\ntest("${TITLE}", () => { assert.throws(() => parse(""), /torn/); });\n`,
        ...(leavesAFileOut ? { "notes/undeclared.md": "the commit leaves this out\n" } : {}) });
      return worker("REPORT\nCOMMIT_MESSAGE: fix(parse): refuse a torn row\n");
    },
    implementPush: async () => {},
    containmentExec: async (token: string) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    otherOpenPrReader: async () => [], coveragePrecheckPorts: { changedFiles: () => [] },
    preopenGate: async () => ({ kind: "pass", durationMs: 1 }),
    implementSelfCheck: async () => { checked = true; return { transcript: "REVIEW_VERDICT 1: PASS\nREVIEW_VERDICT 2: PASS" }; },
    prOpenProofRunner: async (proof: string) => { if (checked) askedAtOpen.push(proof); return PASS; },
    prOpenRefusalIssues: { create: () => "", list: () => [] },
    prCreateExec: (_command: string, args: string[]) => { opened.push(args); return ""; },
  } as unknown as Parameters<typeof runTask>[1]));
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(opened.length, 1, JSON.stringify([result.verdict, rows.slice(-4)]));
  const check = rows.find((row) => row.step === "implement.self_check");
  assert.deepEqual([check?.state, check?.proof_evidence], ["clear", "recorded"], JSON.stringify(check));
  return { askedAtOpen, reused: rows.filter((row) => row.step === "pr_open.check_proof_child" && row.kind === "reused").length };
}

test("an open does not run again a suite proof that its build's self-check passed on the same files", async (t) => {
  // The trailer the harness adds before the open rewrites the commit's message, so the commit id has changed by then.
  assert.deepEqual(await build(t, false), { askedAtOpen: ["grep: torn in src/parse.ts"], reused: 1 });
});

test("an open runs its suite proofs itself when the self-check ran beside a file the commit left out", async (t) => {
  assert.deepEqual(await build(t, true), { askedAtOpen: [`unit test: ${TITLE}`, "grep: torn in src/parse.ts"], reused: 0 });
});

test("a kept pass answers only for the same files, proof and merge base, and only a clean pass is kept", async (t) => {
  const repo = gitRepo({ scope: t });
  const PROOF = `unit test: ${TITLE}`;
  let ran = 0;
  /** Keeps `result` for the repository as `during` leaves it, then says whether the open's request is answered without a run. */
  const reusedAfter = async (result: OpenPullRequestProofResult, over: { during?: () => void; then?: () => void; proof?: string; base?: string; dir?: string } = {}) => {
    const passes = keepSuiteProofPasses(() => {});
    const dir = over.dir ?? repo.dir;
    assert.equal(await passes.keeping(PROOF, "base", dir, async () => { over.during?.(); return result; }), result, "the caller gets its own run");
    over.then?.();
    ran = 0;
    await passes.reusing(async () => { ran += 1; return PASS; })(over.proof ?? PROOF, over.base ?? "base", dir, TARGET);
    return ran === 0;
  };
  const edit = (text: string) => () => writeFileSync(join(repo.dir, "added.ts"), text);
  const commit = () => { repo.git("add", "-A"); repo.git("commit", "-qm", "feat: more"); };
  assert.equal(await reusedAfter(PASS), true, "control: nothing changed");
  assert.equal(await reusedAfter(PASS, { then: () => repo.git("commit", "-q", "--amend", "--allow-empty", "-m", "a new message") }), true, "only the message changed");
  assert.equal(await reusedAfter(PASS, { proof: "unit test: another title" }), false);
  assert.equal(await reusedAfter(PASS, { base: "moved" }), false);
  for (const result of [{ status: 1, stdout: "verdict:    fail\n" }, { status: 0, stdout: "" }, { ...PASS, signal: "SIGTERM" }, { ...PASS, error: "timed out" }]) {
    assert.equal(await reusedAfter(result), false, JSON.stringify(result));
  }
  assert.equal(await reusedAfter(PASS, { dir: ownedFixtureDir(t, "reused-proof-no-git").dir }), false, "git cannot name the files");
  assert.equal(await reusedAfter(PASS, { then: edit("one\n") }), false, "an edit no commit holds");
  assert.equal(await reusedAfter(PASS, { then: commit }), false, "kept beside an uncommitted file");
  assert.equal(await reusedAfter(PASS, { during: () => { edit("two\n")(); commit(); } }), false, "the files changed while it ran");
  assert.equal(await reusedAfter(PASS, { then: () => { edit("three\n")(); commit(); } }), false, "a later commit");
});
