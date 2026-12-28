/**
 * W1-T19217: before its pull request opens, a build is told which older tests it broke. 18 of 246 fleet builds between
 * 2026-12-24 and 2026-12-26 edited such a test and lost the edit, because the task's files do not name it; 15 of those pull
 * requests then needed a repair. A build may now ask for the test, for as long as the operator's one-week trial runs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { BUILD_TEST_SCOPE_TRIAL_END_MS, buildMayAskForTests, buildTestsToAskFor } from "#src/lib/build-test-scope.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { BROKEN_SUITE_STEP } from "#src/lib/preopen-gate-health.js";
import { renderPreopenGatePrompt, type PreopenGateResult } from "#src/lib/preopen-gate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { runTask } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T990727";
const CODE = "src/marker.ts";
const MORE = "src/more.ts";
const OLDER = "test/older.test.ts";
const SHARD = `plan/tasks.d/${TASK}-fixture.yaml`;
const DURING = BUILD_TEST_SCOPE_TRIAL_END_MS - 1;
const KEPT = "  assert.equal(marker(input), 7);";
const older = (body: string[]) => ["import test from \"node:test\";", "import assert from \"node:assert/strict\";", "import { marker } from \"../src/marker.js\";",
  "test(\"the marker\", () => {", ...body, "});", ""].join("\n");
const BEFORE = older(["  const input = 3;", KEPT]);
/** The task outdates the input the older test passes, and nothing that it asserts. */
const ADAPTED = older(["  const input = { size: 3 };", KEPT]);
const WEAKER = older(["  const input = { size: 3 };", "  assert.equal(marker(input), 8);"]);

const record = () => [`- id: ${TASK}`, "  title: the marker takes a size", "  repo: remudero", "  type: implement", "  verify: auto", "  risk: high",
  "  band_meaning: span", `  files: [${CODE}, ${MORE}]`, "  origin: test", "  status: queued", "  acceptance:",
  "    - claim: the marker takes a size", `      proof: "grep: size in ${CODE}"`, ""].join("\n");

const worker = (text: string): WorkerResult => ({ sessionId: "fixture", costUsd: 0.01, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
  isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false });

function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}older-test-ask-`));
  const planPath = join(root, "tasks.yaml"), hooks = join(root, "no-hooks"), repoDir = join(root, "repos", "remudero");
  mkdirSync(hooks);
  mkdirSync(dirname(repoDir), { recursive: true });
  const origin = gitRepo({ bare: true, kind: "older-test-origin" }), seed = gitRepo({ cloneFrom: origin.dir, kind: "older-test-seed" });
  t.after(() => { origin.cleanup(); seed.cleanup(); rmSync(root, { recursive: true, force: true }); });
  seed.git("config", "core.hooksPath", hooks);
  const publish = (files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(seed.dir, path)), { recursive: true });
      writeFileSync(join(seed.dir, path), text);
    }
    seed.git("add", "--", ...Object.keys(files));
    seed.git("commit", "-qm", message);
    seed.git("push", "-q", "origin", "main");
  };
  const plan = (text: string) => writeFileSync(planPath, text);
  plan(record());
  publish({ [SHARD]: record(), "plan/tasks.yaml": "[]\n", [CODE]: "export const marker = (n: number) => n + 4;\n", [OLDER]: BEFORE }, "seed");
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  const git = (...args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
  for (const [key, value] of [["core.hooksPath", hooks], ["user.email", "fixture@remudero.invalid"], ["user.name", "remudero test fixture"]]) git("config", key!, value!);
  const rows = () => readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

  const amendments: string[] = [];
  /** One run of the task: `turns` are the implement worker's edits, and the gate answers `gates` in turn, then passes. */
  const run = async (turns: Array<Record<string, string | null>>, gates: PreopenGateResult[], opts: { now?: number; refuse?: boolean } = {}) => {
    const prompts: string[] = [], opened: string[][] = [];
    let calls = 0;
    const spawn = async (args: { cwd: string; prompt: string }) => {
      if (calls++ === 0) return worker("RECON REPORT\nOBSERVED: fixture\n");
      prompts.push(args.prompt);
      for (const [path, text] of Object.entries(turns[calls - 2] ?? {})) {
        if (text === null) rmSync(join(args.cwd, path));
        else {
          mkdirSync(dirname(join(args.cwd, path)), { recursive: true });
          writeFileSync(join(args.cwd, path), text);
        }
      }
      return worker("REPORT\nthe marker takes a size\nCOMMIT_MESSAGE: feat(marker): the marker takes a size\n");
    };
    const queue = [...gates];
    const result = await withLiveWritesAllowed(() => runTask(TASK, {
      skipGitSync: true, owner: "acme", planPath,
      config: { claudeBin: "/bin/true", root, installRoot: process.cwd(), workerProviders: { harnessCommitsImplement: true } },
      github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
      spawn: spawn as unknown as typeof spawnWorker, implementPush: async () => {},
      containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
      otherOpenPrReader: async () => [], prOpenProofRunner: async () => ({ status: 0, stdout: "verdict:    pass" }),
      prCreateExec: (_command, args) => { opened.push(args); return ""; },
      preopenGate: async () => queue.shift() ?? { kind: "pass", durationMs: 1 },
      buildTestScopeClock: { now: () => opts.now ?? DURING },
      ...(opts.refuse ? { implementScopeAmendment: () => ({ kind: "refused" as const, reason: "amended-shard-lint", detail: "fixture" }) } : {}),
      implementScopeAmendmentPortsIo: {
        gitPushFn: (_wp, branch, sha) => { git("update-ref", `refs/remotes/origin/${branch}`, sha); amendments.push(git("show", `${sha}:${SHARD}`)); },
        probeExistingPlanPrFn: () => undefined, assertLiveWriteAllowedFn: () => {},
        createPlanPrRestFn: () => ({ prUrl: "https://github.com/acme/remudero/pull/7", prNumber: 7 }),
      },
    }));
    return { result, prompts, opened };
  };
  const grant = () => { plan(amendments.at(-1)!); publish({ [SHARD]: amendments.at(-1)! }, "the amendment merges"); };
  const asks = () => rows().filter((row) => row.step === "implement.scope_amendment");
  return { run, rows, amendments, grant, asks, git };
}

const broke = (...paths: string[]): PreopenGateResult => ({ kind: "fail", failedSteps: paths.map((path) => `${BROKEN_SUITE_STEP}${path}`), durationMs: 1 });
const BUILT = { [CODE]: "export const marker = ({ size }: { size: number }) => size + 4;\n" };
const REPAIR = { [MORE]: "export const more = 1;\n" };

test("W1-T19217 criterion 1: a build that adapts an older test it broke asks for it and goes on with all its work once it is granted", async (t) => {
  const w = world(t);
  const first = await w.run([BUILT, { ...REPAIR, [OLDER]: ADAPTED }], [broke(OLDER)]);
  assert.deepEqual([first.result.verdict, first.opened.length], ["no_pr", 0], "no pull request opens red");
  assert.match(first.prompts[1]!, /the harness then asks to add it to the task/);
  assert.deepEqual(w.asks().map((row) => [row.outcome, row.paths, row.older_tests]), [["created", [OLDER], true]]);
  assert.deepEqual(parse(w.amendments[0]!)[0].files, [CODE, MORE, OLDER]);
  const stop = w.rows().findLast((row) => row.step === "verdict");
  assert.deepEqual([stop?.reason, stop?.paths], ["scope_needed", [OLDER]], "the stop the daemon releases when the record names the file");

  w.grant();
  const second = await w.run([{}], []);
  assert.equal(second.opened.length, 1);
  assert.equal(w.rows().filter((row) => row.step === "implement.scope_restored").length, 1);
  const sha = String(w.rows().findLast((row) => row.step === "implement.harness_commit")?.sha);
  for (const [path, text] of Object.entries({ ...BUILT, ...REPAIR, [OLDER]: ADAPTED })) {
    assert.equal(w.git("show", `${sha}:${path}`), text, `${path}: both commits of the first run and the test are in the pull request`);
  }
});

test("W1-T19217 criterion 2: an edit that changes or removes what an older test asserts is never asked for", async (t) => {
  for (const [name, edit] of Object.entries({ "a changed expected value": WEAKER, "a removed assertion": older(["  marker({ size: 3 });"]), "a deleted test": null })) {
    const w = world(t);
    const { opened } = await w.run([BUILT, { [OLDER]: edit }], [broke(OLDER)]);
    assert.equal(opened.length, 1, `${name}: the pull request opens as before`);
    assert.deepEqual([w.amendments.length, w.asks().map((row) => [row.outcome, row.paths])], [0, [["not_asked", [OLDER]]]], name);
  }
  const unread = await buildTestsToAskFor({ worktreePath: join(tmpdir(), "no-such-worktree"), headSha: "a".repeat(40), broken: [OLDER], undeclared: (paths) => paths });
  assert.match(String(unread?.refused), /could not be read/, "what cannot be read is not asked for");
});

test("W1-T19217 criterion 3: a build asks only for a test the gate saw it break, once, for a person's task and while the trial runs", async (t) => {
  const EDITS = [BUILT, { [OLDER]: ADAPTED }];
  const same = async (name: string, w: ReturnType<typeof world>, ran: Awaited<ReturnType<ReturnType<typeof world>["run"]>>, told = false) => {
    assert.deepEqual([ran.opened.length, w.amendments.length], [1, 0], `${name}: the pull request opens as before`);
    assert.equal(/the harness then asks to add it/.test(ran.prompts[1]!), told, `${name}: the worker is told what is true`);
  };
  const other = world(t);
  await same("another test broke", other, await other.run(EDITS, [broke("test/another.test.ts")]), true);
  const ended = world(t);
  await same("the trial is over", ended, await ended.run(EDITS, [broke(OLDER)], { now: BUILD_TEST_SCOPE_TRIAL_END_MS }));
  const build = { files: [CODE], harnessOwnsGit: true, askedBefore: false };
  assert.equal(buildMayAskForTests(build, DURING), true);
  assert.equal(buildMayAskForTests({ ...build, author_class: "machine" }, DURING), false, "its record would go back to the filing judge");
  assert.equal(buildMayAskForTests({ ...build, files: [] }, DURING), false, "a task without files has no scope to amend");
  const refused = world(t);
  await same("the amendment is refused", refused, await refused.run(EDITS, [broke(OLDER)], { refuse: true }), true);

  const again = world(t);
  await again.run(EDITS, [broke(OLDER)]);
  again.grant();
  const { opened, prompts } = await again.run([{}, { "test/second.test.ts": "" }], [broke("test/second.test.ts")]);
  assert.deepEqual([opened.length, again.amendments.length], [1, 1], "a build that went on from saved work does not stop a second time");
  assert.doesNotMatch(prompts[1]!, /the harness then asks to add it/);
});

test("W1-T19217 criterion 4: the worker that commits its own work, and every caller that does not ask, reads the same words as before", () => {
  const step = [`${BROKEN_SUITE_STEP}${OLDER}`];
  assert.equal(renderPreopenGatePrompt(step, false, {}, [], true), renderPreopenGatePrompt(step, false));
  const asked = renderPreopenGatePrompt(step, true, {}, [], true);
  assert.match(asked, /only when every assertion and expected value that main holds is still there/);
  assert.match(asked, /Never delete, skip or weaken a test to make it pass\./);
  assert.match(renderPreopenGatePrompt(step, true), /make the older test pass with a change inside a declared file/);
});

test("a build may ask for an older test it broke until 15 January 2027", () => {
  const build = { files: [CODE], harnessOwnsGit: true, askedBefore: false };
  assert.equal(buildMayAskForTests(build, Date.parse("2027-01-15T21:04:59Z")), true);
  assert.equal(buildMayAskForTests(build, Date.parse("2027-01-15T21:05:00Z")), false);
});
