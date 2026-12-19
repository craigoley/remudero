import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { judgeReview, observePromisedFollowUps } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const taskId = "W1-T14439";
const taskPath = `plan/tasks.d/${taskId}.yaml`;
const bullet = "measure the synthetic task promise source";
const record = (promise: string) => `- id: ${taskId}\n  title: synthetic build\n  design: |\n    Follow-up tasks this record files:\n    - ${promise}\n`;

function fixture(t: TestContext, baseRecord?: string, headRecord?: string) {
  const repo = gitRepo({ scope: t });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  if (baseRecord !== undefined) write(taskPath, baseRecord);
  repo.git("add", ".");
  repo.git("commit", "--allow-empty", "-m", "base");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("switch", "-c", "pr-head");
  if (headRecord !== undefined) write(taskPath, headRecord);
  write("src/example.ts", "export const example = true;\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "head");
  const head = repo.git("rev-parse", "HEAD");
  return { repo, base, args: {
    diff: repo.git("diff", `${base}...${head}`), headSha: head, headCheckoutDir: repo.dir,
    task: { id: taskId, sourcePath: join(repo.dir, taskPath) },
  } };
}

test("a synthetic task whose base lacks its task shard reads its promise list from the head, not unknown", async t => {
  const { repo, base, args } = fixture(t, undefined, record(bullet));
  writeFileSync(join(repo.dir, taskPath), record("uncommitted replacement"));
  const observed = await observePromisedFollowUps(args);
  assert.deepEqual(observed, { state: "complete", headSha: args.headSha, baseSha: base,
    promised: [{ path: taskPath, text: bullet, taskId }], planRecords: [] });
});

test("a task shard absent at origin/main and at the head observes an empty promise list", async t => {
  const { repo, base, args } = fixture(t);
  mkdirSync(dirname(join(repo.dir, taskPath)), { recursive: true });
  writeFileSync(join(repo.dir, taskPath), record("an uncommitted promise is not owed"));
  const calls: string[][] = [];
  const observed = await observePromisedFollowUps({ ...args, runGit: async argv => {
    calls.push(argv);
    return repo.git(...argv);
  } });
  assert.deepEqual(observed, { state: "complete", promised: [], planRecords: [] });
  assert.deepEqual(calls, [
    ["rev-parse", "HEAD", "origin/main"],
    ["ls-tree", "--name-only", base, "--", taskPath],
    ["ls-tree", "--name-only", args.headSha, "--", taskPath],
  ]);
});

test("a head-only task shard promise that is unreported fails judgeReview", async t => {
  const { args } = fixture(t, undefined, record(bullet));
  const observed = await observePromisedFollowUps(args);
  const evidence = { diff: args.diff, report: "a real change", implementationReport: "",
    headCheckoutDir: args.headCheckoutDir, execProof: () => "pass" as const,
    baseTaskIdDeclarations: [], promisedFollowUpObservation: observed };
  const criteria = [{ claim: "a real change", proof: "grep: example in src/example.ts" }];
  const verdict = judgeReview(criteria, evidence);
  assert.equal(verdict.state, "failure");
  const unmet = verdict.criteria.find(c => c.claim === "promised follow-ups reported for harvest");
  assert.equal(unmet?.met, false);
  assert.equal(unmet?.proof_exec, "not_executable");
  assert.ok(unmet?.reason.includes(bullet));
  assert.equal(judgeReview(criteria, { ...evidence,
    implementationReport: `## Follow-ups\ntask: ${bullet}\n` }).state, "success");
});

test("a shard present at origin/main is observed from origin/main, not the head", async t => {
  const { base, args } = fixture(t, record(bullet), record("replacement at the head"));
  const observed = await observePromisedFollowUps(args);
  assert.deepEqual(observed, { state: "complete", headSha: args.headSha, baseSha: base,
    promised: [{ path: taskPath, text: bullet, taskId }],
    planRecords: [{ id: taskId, title: "synthetic build", plan_refs: undefined,
      rationale: undefined, prompt: undefined }] });
});

test("task shard presence and blob read errors remain unknown", async t => {
  for (const baseRecord of [undefined, record(bullet)]) {
    const { repo, base, args } = fixture(t, baseRecord, record(bullet));
    const failures = [
      ["ls-tree", "--name-only", base, "--", taskPath],
      ["show", `${baseRecord === undefined ? args.headSha : base}:${taskPath}`],
      ...(baseRecord === undefined ? [["ls-tree", "--name-only", args.headSha, "--", taskPath]] : []),
    ];
    for (const failure of failures) {
      const observed = await observePromisedFollowUps({ ...args, runGit: async argv => {
        if (argv.join(" ") === failure.join(" ")) throw new Error(`unavailable ${failure[0]}`);
        return repo.git(...argv);
      } });
      assert.equal(observed.state, "unknown");
      if (observed.state === "unknown") assert.ok(observed.reason.includes(`unavailable ${failure[0]}`));
    }
  }
});
