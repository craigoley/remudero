import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { loadPlan, type Task } from "#src/lib/plan.js";
import { loadDefaultPolicy } from "#src/lib/policy.js";
import { planHealthSweep, renderPlanHealth } from "#src/lib/retro.js";
import { lintTask } from "#src/lib/task-linter.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

const DAY_MS = 86_400_000;

/** One queued record with a blocking lint violation (two concerns), so a lint pass always flags it. */
function record(id: string, type: string, files: string[]): string {
  return [
    `- id: ${id}`,
    `  title: ${id}`,
    "  repo: remudero",
    `  type: ${type}`,
    "  status: queued",
    "  origin: architect",
    `  files: [${files.join(", ")}]`,
    "  acceptance:",
    "    - { claim: the daemon does X, proof: unit test asserts X }",
    "    - { claim: launchctl loads the unit, proof: unit test asserts the unit }",
    "",
  ].join("\n");
}

function write(repo: GitRepo, rel: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, rel)), { recursive: true });
  writeFileSync(join(repo.dir, rel), text);
}

/** Commits everything with a committer date `daysAgo` days back: the date plan history files a task at. */
function commit(repo: GitRepo, daysAgo: number): void {
  repo.git("add", "-A");
  const date = `${Math.floor((Date.now() - daysAgo * DAY_MS) / 1000) - 60} +0000`;
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  execFileSync("git", ["-C", repo.dir, "commit", "--quiet", "-m", `plan: ${daysAgo} days ago`], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
      GIT_COMMITTER_DATE: date,
    },
  });
}

const shard = (id: string) => `plan/tasks.d/${id}.yaml`;
const load = (root: string): Task[] => loadPlan(join(root, "plan", "tasks.yaml")).tasks;

/** A plan filed over real history. Only QUIET-A, QUIET-B and QUIET-MOVED are quiet-open. */
function planFixture(): GitRepo {
  const repo = gitRepo({ kind: "quiet-open" });
  write(repo, "plan/tasks.yaml", record("W1-T1", "implement", ["src/lib/kept.ts"]) + record("W1-T2", "recon", ["src/lib/a.ts"]));
  write(repo, shard("W1-T3"), record("W1-T3", "implement", ["test/a.test.ts"]));
  write(repo, shard("W1-T4"), record("W1-T4", "implement", ["test/b.test.ts"]));
  write(repo, shard("W1-T5"), record("W1-T5", "diagnose", ["src/lib/b.ts"]));
  commit(repo, 90);
  write(repo, shard("W1-T6"), record("W1-T6", "recon", ["src/lib/c.ts"]));
  commit(repo, 45);
  write(repo, shard("W1-T7"), record("W1-T7", "recon", ["src/lib/d.ts"]));
  commit(repo, 5);
  // W1-T2 moves to a shard (still filed 90 days ago), W1-T4 is rescoped, W1-T5 gets a recorded finding.
  write(repo, "plan/tasks.yaml", record("W1-T1", "implement", ["src/lib/kept.ts"]));
  write(repo, shard("W1-T2"), record("W1-T2", "recon", ["src/lib/a.ts"]));
  write(repo, shard("W1-T4"), record("W1-T4", "implement", ["test/b.test.ts", "test/c.test.ts"]));
  write(repo, "plan/recon/W1-T5-finding.md", "# finding\n");
  commit(repo, 2);
  return repo;
}

const QUIET = ["W1-T2", "W1-T3", "W1-T6"];

test("the plan-health sweep counts quiet-open drafts with their oldest age", () => {
  const repo = planFixture();
  // The three arguments planHealthSweepSectionFor passes: age, amendments and findings come from the default reader.
  const report = planHealthSweep(load(repo.dir), () => ({}), () => false);
  assert.deepEqual(report.quietOpen, { kind: "counted", count: 3, oldestAgeDays: 90, undated: 0 });
  assert.match(renderPlanHealth(report), /^Quiet-open: 3 \(oldest: 90 days\)\. Counted, not closed\.$/m);
});

test("the plan-health sweep reports identical findings for tasks that are not quiet-open", () => {
  const tasks = load(planFixture().dir);
  const report = planHealthSweep(tasks, () => ({}), () => false);
  const others = tasks.filter((t) => !QUIET.includes(t.id));
  const before = others.map((t) => ({ taskId: t.id, violations: lintTask(t, {}).violations.filter((v) => v.severity === "block") }));
  assert.deepEqual(others.map((t) => t.id).sort(), ["W1-T1", "W1-T4", "W1-T5", "W1-T7"]);
  assert.ok(before.every((f) => f.violations.length > 0), "each non-quiet fixture task has a finding to preserve");
  assert.deepEqual(report.flags, before);
  assert.deepEqual(report.correctiveTasks.map((c) => c.forTaskId), before.map((f) => f.taskId));
});

test("W1-T19854 criterion 2: the default quiet age still counts the same drafts", () => {
  assert.equal(loadDefaultPolicy().values.retro.planHealthQuietAgeDays, 30);
  const quiet = load(planFixture().dir).filter((t) => QUIET.includes(t.id));
  const report = planHealthSweep(quiet, () => ({}), () => false, (candidates) => ({
    kind: "read",
    facts: new Map(candidates.map((t, i) => [t.id, {
      ageDays: [29, 30, 31][i], rescoped: false, findingRecorded: false,
    }])),
  }));
  assert.deepEqual(report.quietOpen, { kind: "counted", count: 1, oldestAgeDays: 31, undated: 0 });
  assert.deepEqual(report.correctiveTasks.map((c) => c.forTaskId), quiet.slice(0, 2).map((t) => t.id));
});

test("W1-T19854 criterion 3: a quiet-open draft remains counted without action", () => {
  const tasks = load(planFixture().dir);
  const quiet = tasks.filter((t) => QUIET.includes(t.id));
  assert.equal(loadDefaultPolicy().values.retro.planHealthQuietAgeDays, 30);
  const untouched = structuredClone(quiet);
  assert.ok(quiet.every((t) => lintTask(t, {}).violations.some((v) => v.severity === "block")));
  const linted: string[] = [];
  const report = planHealthSweep(quiet, (t) => (linted.push(t.id), {}), () => false);
  assert.deepEqual(report.quietOpen, { kind: "counted", count: 3, oldestAgeDays: 90, undated: 0 });
  assert.deepEqual(linted, []);
  assert.deepEqual(report.flags, []);
  assert.deepEqual(report.correctiveTasks, []);
  assert.deepEqual(quiet, untouched);
  assert.doesNotMatch(renderPlanHealth(report), /W1-T/);
});

test("a draft history cannot date is counted as undated and linted as before", () => {
  const repo = planFixture();
  write(repo, shard("W1-T8"), record("W1-T8", "recon", ["src/lib/e.ts"]));
  const report = planHealthSweep(load(repo.dir), () => ({}), () => false);
  assert.deepEqual(report.quietOpen, { kind: "counted", count: 3, oldestAgeDays: 90, undated: 1 });
  assert.ok(report.flags.some((f) => f.taskId === "W1-T8"));
  assert.match(renderPlanHealth(report), /; 1 more could not be dated\./);
});

test("a shallow checkout reports the quiet-open class as unreadable, never as zero", () => {
  const shallow = planFixture();
  write(shallow, ".git/shallow", `${shallow.git("rev-parse", "HEAD")}\n`);
  const report = planHealthSweep(load(shallow.dir), () => ({}), () => false);
  assert.equal(report.quietOpen.kind, "unreadable");
  assert.match(renderPlanHealth(report), /Quiet-open: not counted — the checkout is shallow/);
  assert.ok(report.flags.some((f) => f.taskId === "W1-T3"), "with no facts a draft is linted as before");
});

test("unreadable plan history reports the quiet-open class with its reason", () => {
  const repo = planFixture();
  const tasks = load(repo.dir).map((t) => ({ ...t, sourcePath: join(repo.dir, "absent", "plan", "tasks.yaml") }));
  const report = planHealthSweep(tasks, () => ({}), () => false);
  assert.equal(report.quietOpen.kind, "unreadable");
  assert.match(renderPlanHealth(report), /Quiet-open: not counted — plan history could not be read: \S/);
});
