import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { scanUnpublishedCommits } from "#src/lib/git-push.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readAddedCredentialChange, withAddedCredentialCheck } from "#src/lib/preopen-credential-check.js";
import type { PreopenGateResult } from "#src/lib/preopen-gate.js";
import { runRiskJudge, scanAddedLinesForCredentials, type RiskJudgeChangeView } from "#src/lib/risk-judge.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

const MADE_UP = ["sk-ant-", "made-up-fixture-value"].join("");
const PATH = "src/value.ts";
const pass: PreopenGateResult = { kind: "pass", durationMs: 7 };
const unmeasured: PreopenGateResult = { kind: "unmeasured", durationMs: 3, reason: "sandbox unavailable" };
const skipped: PreopenGateResult = { kind: "skipped", durationMs: 0, reason: "gate-unhealthy" };
const failed: PreopenGateResult = { kind: "fail", durationMs: 9, failedSteps: ["typecheck"], failedDetail: { typecheck: "an existing error" } };
const view = (patch: string): RiskJudgeChangeView => ({ files: [{ path: PATH, additions: 1, deletions: 0, patch }], truncated: false });
const worker = (text: string): WorkerResult => ({
  sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "test", effort: "test", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
  modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

async function build(t: TestContext, repairs: boolean, base: PreopenGateResult) {
  const { dir: root } = ownedFixtureDir(t, "preopen-credential");
  const origin = gitRepo({ bare: true, scope: t }), seed = gitRepo({ scope: t });
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const checkout = gitRepo({ cloneFrom: origin.dir, scope: t });
  checkout.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  checkout.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  mkdirSync(join(root, "repos"));
  const repo = join(root, "repos", "remudero");
  renameSync(checkout.dir, repo);
  writeFileSync(join(root, "tasks.yaml"), "- id: D\n  title: render a value\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  origin: test\n  status: queued\n  files: [src/value.ts]\n");
  const prompts: string[] = [];
  let worktree = "", pushes = 0, creates = 0;
  let sent: { head: string; commits: string; refused: string[] } | undefined;
  const result = await withLiveWritesAllowed(() => runTask("D", {
    owner: "acme", skipGitSync: true, planPath: join(root, "tasks.yaml"), handOffAtPrOpen: true,
    config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "credential-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async token => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    readHeadShaForProvenance: () => "c".repeat(40),
    coveragePrecheckPorts: { changedFiles: () => [] },
    otherOpenPrReader: async () => [],
    prOpenProofRunner: async () => ({ status: 0, stdout: "verdict:    pass" }),
    implementPush: async (path) => {
      pushes++;
      const git = async (...args: string[]) => (await hostWorktreeGitAsync(path, args)).trim();
      const head = await git("rev-parse", "HEAD");
      sent = { head, commits: await git("rev-list", "--count", "origin/main..HEAD"), refused: await scanUnpublishedCommits(path, head) };
      throw new Error("fixture stops at the push boundary");
    },
    prCreateExec: () => { creates++; return ""; },
    preopenGate: async () => base,
    spawn: async args => {
      prompts.push(args.prompt);
      if (prompts.length === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
      worktree = args.cwd;
      mkdirSync(join(worktree, "src"), { recursive: true });
      writeFileSync(join(worktree, PATH), `export const value = "${repairs && prompts.length > 2 ? "a plain word" : MADE_UP}";\n`);
      return worker("REPORT\nCOMMIT_MESSAGE: fix(value): render the value\n");
    },
  })).catch((error: unknown) => {
    assert.match(String(error), /fixture stops at the push boundary/);
    return undefined;
  });
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  const verdict = rows.findLast(row => row.step === "verdict")!;
  const kept = seed.git("-C", repo, "for-each-ref", "--format=%(objectname)", `refs/rmd-kept/${String(verdict.branch)}`);
  return { result, prompts, rows, verdict, pushes, creates, kept, sent,
    head: existsSync(worktree) ? seed.git("-C", worktree, "rev-parse", "HEAD") : "",
    remoteBranches: origin.git("for-each-ref", "--format=%(refname)", "refs/heads"),
    gates: rows.filter(row => row.step === "implement.preopen_gate") };
}

test("W1-T19888 criterion 1: a credential-shaped value goes back to the builder by place only, also behind an unmeasured gate", async t => {
  for (const base of [pass, unmeasured, skipped]) await t.test(base.kind, async t => {
    const seen = await build(t, true, base);
    assert.equal(seen.prompts.length, 3, "recon, build and exactly one repair turn");
    const repair = seen.prompts[2]!;
    assert.ok(repair.includes(`${PATH}:1`));
    assert.ok(!repair.includes(MADE_UP));
    assert.ok(!repair.includes("export const value"));
    assert.match(repair, /Only when this change itself shows the value is made up/);
    assert.match(repair, /file, the environment or a command's output/);
    assert.match(repair, /leave it as it is and say so/);
    assert.deepEqual(seen.gates.map(row => row.result), ["fail", base.kind]);
    assert.deepEqual(seen.gates[0]!.credential_check, { base_result: base.kind, ...("reason" in base ? { base_reason: base.reason } : {}),
      places: [`${PATH}:1`], unread_files: 0, cut: false });
    assert.equal(seen.pushes, 1, "a repaired build reaches its push boundary");
    assert.ok(!JSON.stringify(seen.rows).includes(MADE_UP));
  });
});

test("W1-T20718 criterion 2: a build that took the value out in its repair sends one commit that the push scan accepts", async t => {
  const seen = await build(t, true, pass);
  assert.equal(seen.pushes, 1);
  assert.deepEqual([seen.sent?.commits, seen.sent?.refused], ["1", []], "the commit that held the value is not below the repair");
  const row = seen.rows.find(r => r.step === "implement.unpublished_commits_joined");
  assert.deepEqual([row?.outcome, row?.commits, row?.head], ["joined", 2, seen.sent?.head]);
  assert.ok(!JSON.stringify(seen.rows).includes(MADE_UP));
});

test("W1-T19888 criterion 2: a value still there after the repair ends the run unpushed and is reported by place only", async t => {
  const seen = await build(t, false, unmeasured);
  assert.equal(seen.result?.verdict, "failed");
  assert.equal(seen.prompts.length, 3);
  assert.equal(seen.pushes, 0);
  assert.equal(seen.creates, 0);
  assert.equal(seen.remoteBranches, "refs/heads/main");
  assert.equal(seen.verdict.reason, `D: credential-shaped value remains at ${PATH}:1`);
  assert.equal(seen.verdict.stage, "preopen.credential");
  assert.match(seen.kept, /^[a-f0-9]{40}$/);
  assert.equal(seen.kept, seen.head);
  const kept = seen.rows.find(row => row.step === "implement.checkpoint_kept");
  assert.equal(kept?.failed_cause, "secret-refused");
  assert.ok(!JSON.stringify([seen.rows, seen.prompts[2]]).includes(MADE_UP));
});

test("W1-T19888 criterion 3: the check answers with the judge's own places", async () => {
  const change = view(["@@ -3,2 +3,3 @@", ` const old = "${MADE_UP}";`, `-const removed = "${MADE_UP}";`,
    `+const added = "${MADE_UP}";`, `+const another = "${MADE_UP}";`].join("\n"));
  const places = scanAddedLinesForCredentials(change).places;
  assert.deepEqual(places, [`${PATH}:4`, `${PATH}:5`]);
  const checked = await withAddedCredentialCheck(async () => failed, () => change)("/unused");
  assert.equal(checked.kind, "fail");
  assert.deepEqual(checked.credentialCheck?.places, places);
  if (checked.kind !== "fail") assert.fail("must fail");
  assert.equal(checked.failedSteps.length, 2);
  assert.equal(checked.failedSteps[0], "typecheck");
  assert.equal(checked.failedDetail, failed.failedDetail);
  const judged = await runRiskJudge({ change: { description: "a routine change", files: [PATH] }, gatesState: { ci: "pass" },
    planContext: { taskId: "D" }, prNumber: 1, headSha: "a".repeat(40) }, {
    wholeChange: () => change,
    judge: async () => { assert.fail("a deterministic credential finding needs no model"); },
    escalate: () => "https://github.com/acme/remudero/issues/1",
  });
  assert.equal(judged.verdict.gateConsequence, "STOP");
  assert.ok(judged.verdict.reasons[0]!.includes(`at ${places.join(", ")};`));
  assert.ok(!JSON.stringify([checked, judged]).includes(MADE_UP));
});

test("W1-T19888 criterion 4: a clean change keeps the base gate's answer", async () => {
  for (const base of [pass, unmeasured, skipped, failed]) {
    const checked = await withAddedCredentialCheck(async () => base, () => view("@@ -0,0 +1 @@\n+const value = 'plain';"))("/unused");
    assert.equal(checked, base, "the exact base result, with all its metadata, is returned");
  }
});

test("a diff read failure is visible without adding a failed step or leaking command output", async () => {
  const checked = await withAddedCredentialCheck(async () => unmeasured, () => { throw new Error(MADE_UP); })("/unused");
  assert.equal(checked.kind, "unmeasured");
  assert.deepEqual(checked.credentialCheck, { base_result: "unmeasured", base_reason: unmeasured.reason, places: [], unread: "Error" });
  assert.ok(!JSON.stringify(checked).includes(MADE_UP));
  const nonError = await withAddedCredentialCheck(async () => pass, () => { throw MADE_UP; })("/unused");
  assert.equal(nonError.kind, "pass");
  assert.equal(nonError.credentialCheck?.unread, "string");
  assert.ok(!JSON.stringify(nonError).includes(MADE_UP));
  const unread = await withAddedCredentialCheck(async () => pass, () => ({ files: [{ path: "binary", additions: 1, deletions: 0 }], truncated: true }))("/unused");
  assert.equal(unread.kind, "pass");
  assert.equal(unread.credentialCheck?.unread_files, 1);
  assert.equal(unread.credentialCheck?.cut, true);
});

test("the real diff reader uses the merge base and ignores removals and headers", async t => {
  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "value.txt"), `kept ${MADE_UP}\nremove ${MADE_UP}\n`);
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "--quiet", "-b", "build");
  writeFileSync(join(repo.dir, "value.txt"), `kept ${MADE_UP}\nplain\n`);
  const oddPath = `tab\t${MADE_UP}.txt`;
  writeFileSync(join(repo.dir, oddPath), "plain\n");
  writeFileSync(join(repo.dir, "binary"), Buffer.from([0, 1, 2]));
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "change");
  repo.git("checkout", "--quiet", "main");
  writeFileSync(join(repo.dir, "value.txt"), "main removed the old values\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "main moved");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "--quiet", "build");
  const checked = await withAddedCredentialCheck(async () => pass)(repo.dir);
  assert.equal(checked.kind, "pass");
  assert.deepEqual(checked.credentialCheck?.places, []);
  assert.equal(checked.credentialCheck?.unread_files, 1);
  assert.ok((await readAddedCredentialChange(repo.dir)).files.some(file => file.path === oddPath));
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  const unread = await withAddedCredentialCheck(async () => pass)(repo.dir);
  assert.equal(unread.kind, "pass");
  assert.equal(unread.credentialCheck?.unread, "Error");
});
