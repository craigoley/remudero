import assert from "node:assert/strict";
import { test } from "node:test";
import { observePromisedFollowUps } from "#src/lib/review.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
const refused = "docs/not-admitted/tasks.yaml";

test("W1-T18688 criterion 1: a refused promise source's reason names the admitted plan shapes", async () => {
  const observed = await observePromisedFollowUps({
    diff: "", headSha: head, headCheckoutDir: "/never-read",
    task: { id: "W1-T18688", sourcePath: refused },
    runGit: async () => { assert.fail("refused sources must not read git"); },
  });
  assert.equal(observed.state, "unknown");
  if (observed.state !== "unknown") return;
  assert.equal(observed.reason,
    `promise source unavailable: at task-source-check reading ${refused}: Error: promise task source path is unavailable: ${refused}; expected <ref>:plan/tasks.yaml or <ref>:plan/tasks.d/<name>.yaml|yml`);
});

test("W1-T18688 criterion 2: a refused promise source still observes unknown and reads no git object", async () => {
  const calls: string[][] = [];
  const observed = await observePromisedFollowUps({
    diff: "", headSha: head, headCheckoutDir: "/never-read",
    task: { id: "W1-T18688", sourcePath: refused },
    runGit: async argv => { calls.push(argv); throw new Error("unexpected git read"); },
  });
  assert.equal(observed.state, "unknown");
  assert.equal("promised" in observed, false);
  assert.equal("planRecords" in observed, false);
  assert.deepEqual(calls, []);
});

test("W1-T18688 criterion 3: a plan/tasks.d yml shard and the monolith are never refused as unavailable", async () => {
  for (const path of ["plan/tasks.d/W1-T18688.yml", "plan/tasks.d/W1-T18688.yaml", "plan/tasks.yaml"]) {
    for (const sourcePath of [path, `origin/main:${path}`]) {
      const calls: string[][] = [];
      const observed = await observePromisedFollowUps({
        diff: "", headSha: head, headCheckoutDir: "/never-read",
        task: { id: "W1-T18688", sourcePath },
        runGit: async argv => {
          calls.push(argv);
          if (argv[0] === "rev-parse") return `${head}\n${base}\n`;
          if (argv[0] === "ls-tree") return `${path}\n`;
          if (argv[0] === "show") return "- id: W1-T18688\n";
          assert.fail(`unexpected git command: ${argv}`);
        },
      });
      assert.deepEqual(observed, { state: "complete", promised: [], planRecords: [] }, sourcePath);
      assert.deepEqual(calls, [
        ["rev-parse", "HEAD", "origin/main"],
        ["ls-tree", "--name-only", base, "--", path],
        ["show", `${base}:${path}`],
      ], sourcePath);
    }
  }
});
