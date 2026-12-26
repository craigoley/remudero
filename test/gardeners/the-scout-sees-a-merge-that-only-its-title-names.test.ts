import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Task } from "#src/lib/plan.js";
import { readMergedTasks, scoutGardenSpec } from "#src/lib/scout-gardener.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

const NOW = Date.UTC(2026, 11, 26, 14);
const HOUR = 3_600_000;
const SINCE = new Date(NOW - 7 * 24 * HOUR).toISOString();
const STEP = "delta.sync_failed";

/** A repository whose main holds these commits, each some hours before now, oldest first. */
function mainWith(...commits: Array<[message: string, hoursAgo: number, path?: string]>): string {
  const { dir } = gitRepo({ kind: "scout-titled" });
  for (const [message, hoursAgo, path = "src/fix.ts"] of commits) {
    const at = new Date(NOW - hoursAgo * HOUR).toISOString();
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), `${message}\n`);
    execFileSync("git", ["-C", dir, "add", "-A"]);
    execFileSync("git", ["-C", dir, "commit", "-q", "-m", message], { env: { ...process.env,
      GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name, GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email, GIT_AUTHOR_DATE: at,
      GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name, GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email, GIT_COMMITTER_DATE: at } });
  }
  return dir;
}

const mergedIn = (dir: string, ...credited: string[]) => Object.fromEntries(readMergedTasks(dir, SINCE, new Set(credited)));

const task = (id: string, over: Partial<Task>): Task =>
  ({ id, title: id, repo: "remudero", status: "queued", priority: 1, files: [`src/${id}.ts`], depends_on: [], acceptance: [], ...over }) as unknown as Task;

/** The steps the scout would file for a duplicate withdrawn for W1-T201, whose merge only a title names. */
function uncovered(status: Task["status"]): string[] {
  const repoRoot = mainWith(["fix(delta): sync waits for its folder (W1-T201) (#7)", 48]);
  const all = [task("W1-T200", { origin: `scout:${STEP}`, status: "blocked", retirement: "withdrawn", superseded_by: "W1-T201" }), task("W1-T201", { status })];
  const rows = [120, 5].map((hours) => ({ step: STEP, ts: new Date(NOW - hours * HOUR).toISOString() }));
  const clock = fixedClock(NOW);
  const spec = scoutGardenSpec({ repoRoot, stateDir: "/unused", clock, log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
    clock, plan: () => ({ open: [], all, shards: new Map() }), mergedLastDay: () => 5, pricedSteps: () => new Set(), fileExists: () => true,
    mintTaskId: () => "W1-T9001", ledger: (since, steps) => rows.filter((row) => row.ts >= since && (steps === undefined || steps.includes(row.step))),
  });
  return spec.inventory().uncovered.map((s) => s.step);
}

test("the scout files nothing again after a fix whose merge only its title names", () => {
  assert.deepEqual(uncovered("merged"), []);
});

test("a title is no merge of a task whose plan record doesn't say merged", () => {
  assert.deepEqual(uncovered("blocked"), [STEP]);
});

test("only a title that ends with the exact task and its pull request is a merge", () => {
  const dir = mainWith(
    ["fix: the first half (W1-T301) (#1)", 90],
    ["fix: the second half (W1-T301) (#2)", 40],
    ["fix: a longer id (W1-T3020) (#3)", 30],
    ["fix: W1-T303 is only mentioned (#4)", 20],
    ['Revert "fix: undone (W1-T304) (#5)" (#6)', 10],
    ["plan: file it (W1-T305) (#7)", 5, "plan/tasks.d/W1-T305.yaml"],
  );
  assert.deepEqual(mergedIn(dir, "W1-T301", "W1-T302", "W1-T303", "W1-T304", "W1-T305"), { "W1-T301": NOW - 90 * HOUR });
});

test("a commit line still decides when a merge happened, whatever a title says", () => {
  const dir = mainWith(["fix: early work (W1-T401) (#1)", 90], ["fix: the build (#2)\n\nRemudero-Task: W1-T401", 40]);
  assert.deepEqual(mergedIn(dir, "W1-T401"), { "W1-T401": NOW - 40 * HOUR });
});
