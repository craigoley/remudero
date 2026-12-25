import assert from "node:assert/strict";
import { test } from "node:test";
import { observePromisedFollowUps } from "#src/lib/review.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
const source = "plan/tasks.d/w1.yaml";

test("W1-T15802 criterion 1: an unreadable promise task source names the path it refused in its observation reason", async () => {
  const refused = "docs/not-admitted/tasks.yaml";
  const observed = await observePromisedFollowUps({ diff: "", headSha: head, headCheckoutDir: "/never-read", task: { id: "W1-T1", sourcePath: refused }, runGit: async () => { throw new Error("must not be read"); } });
  assert.equal(observed.state, "unknown");
  if (observed.state !== "unknown") return;
  assert.ok(observed.reason.includes(`at task-source-check reading ${refused}:`), observed.reason);
});

test("W1-T15802 criterion 2: a failed promise source read names the git step and the path it was reading", async () => {
  const observed = await observePromisedFollowUps({
    diff: "", headSha: head, headCheckoutDir: "/x", task: { id: "W1-T1", sourcePath: source },
    runGit: async argv => { if (argv[0] === "rev-parse") return `${head}\n${base}\n`; throw new Error("boom"); },
  });
  assert.equal(observed.state, "unknown");
  if (observed.state !== "unknown") return;
  assert.ok(observed.reason.startsWith(`promise source unavailable: at show-task-source reading ${source}: `), observed.reason);
  assert.ok(observed.reason.includes("boom"), observed.reason);
});

test("W1-T15802 criterion 3: a readable promise source observes the same promised follow-ups and plan records as before", async () => {
  const observed = await observePromisedFollowUps({
    diff: "", headSha: head, headCheckoutDir: "/x", task: { id: "W1-T1", sourcePath: source },
    runGit: async argv => (argv[0] === "rev-parse" ? `${head}\n${base}\n` : "- id: W1-T1\n"),
  });
  assert.deepEqual(observed, { state: "complete", promised: [], planRecords: [] });
});
