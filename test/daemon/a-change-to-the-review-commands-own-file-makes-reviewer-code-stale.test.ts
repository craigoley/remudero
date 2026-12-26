/**
 * W1-T16982: W1-T9339 moved runReview and reviewCommand from src/run-task.ts to src/cli/commands/review.ts, a file
 * the reviewer-code judge did not list. A process holding older review code then read as fresh. Every row below is a
 * real git history judged by the production `reviewerCodeJudge` with its default git.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { reviewerCodeJudge, type ReviewerCodeFreshness } from "#src/lib/self-sync.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const COMMAND = "src/cli/commands/review.ts";
const RUN_TASK = "src/run-task.ts";
/** Built from parts, so this file carries no location-relative specifier of its own. */
const MODULE = JSON.stringify(["..", "..", "lib", "x.js"].join("/"));

const COMMAND_SOURCE = `import { judge, spare } from ${MODULE};

// how a review starts
export async function runReview(pr: string): Promise<string> {
  return judge(pr) + verdictHelper();
}

function verdictHelper(): string {
  return "helper";
}

export async function reviewCommand(pr: string): Promise<number> {
  return (await runReview(pr)).length;
}

export function operatorArgs(): string {
  return "unreached" + spare;
}
`;

/** As on main today: run-task.ts keeps a wrapper under each root name, so its own missing-root check stays quiet. */
const RUN_TASK_SOURCE = `import { reviewCommand as reviewCommandFromModule, runReview as runReviewFromModule } from ${MODULE};

async function runReview(pr: string): Promise<string> {
  return runReviewFromModule(pr);
}

export async function reviewCommand(pr: string): Promise<number> {
  return reviewCommandFromModule(pr);
}

export function buildFreshTreeReviewRunner(): string {
  return "tree";
}

export function spawnRmdReviewForFreshTree(): string {
  return "spawn";
}

export function serveDashboard(): string {
  return "served";
}
`;

type Files = Record<string, string | null>;

/** Commits `before`, then `after` over it, and judges the first commit against the second. */
async function judged(before: Files, after: Files): Promise<ReviewerCodeFreshness> {
  const repo = gitRepo({ kind: "t16982-history" });
  const commit = (files: Files): string => {
    for (const [path, text] of Object.entries(files)) {
      const target = join(repo.dir, path);
      mkdirSync(dirname(target), { recursive: true });
      if (text === null) rmSync(target);
      else writeFileSync(target, text);
    }
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", "advance");
    return repo.git("rev-parse", "HEAD");
  };
  const codeSha = commit({ [COMMAND]: COMMAND_SOURCE, [RUN_TASK]: RUN_TASK_SOURCE, ...before });
  const mainSha = commit(after);
  const main: ReviewerCodeFreshness = { status: "fresh", codeSha: mainSha, originMainSha: mainSha, advance: "none" };
  return reviewerCodeJudge(() => main, repo.dir)(codeSha);
}

function edited(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `the fixture holds ${JSON.stringify(from)} exactly once`);
  return source.replace(from, () => to);
}

function assertStale(result: ReviewerCodeFreshness, paths: string[], name: string): void {
  assert.equal(result.status, "stale", `${name}: ${JSON.stringify(result)}`);
  assert.deepEqual((result as { changedPaths?: string[] }).changedPaths, paths, name);
}

function assertImmaterial(result: ReviewerCodeFreshness, name: string): void {
  assert.equal(result.status, "fresh", `${name}: ${JSON.stringify(result)}`);
  assert.equal((result as { advance: string }).advance, "immaterial", name);
}

const inRunReview = edited(COMMAND_SOURCE, "return judge(pr) + verdictHelper();", 'return judge(pr) + "!" + verdictHelper();');
const inUnreached = edited(COMMAND_SOURCE, '"unreached"', '"still unreached"');
const runTaskUnreached = edited(RUN_TASK_SOURCE, '"served"', '"served again"');
const runTaskReached = edited(RUN_TASK_SOURCE, "return runReviewFromModule(pr);", "return runReviewFromModule(pr.trim());");

test("W1-T16982 criterion 1: an advance that edits only runReview in the review command's file makes older reviewer code stale", async () => {
  assertStale(await judged({}, { [COMMAND]: inRunReview }), [COMMAND], "a hunk inside runReview");
  const rows: Array<[string, string]> = [
    ["a hunk inside reviewCommand", edited(COMMAND_SOURCE, "(await runReview(pr)).length", "(await runReview(pr)).length + 1")],
    ["a hunk in a helper only runReview calls", edited(COMMAND_SOURCE, '"helper"', '"changed helper"')],
    ["an import runReview uses", edited(COMMAND_SOURCE, "{ judge, spare }", "{ judgeTwice as judge, spare }")],
  ];
  for (const [name, after] of rows) assertStale(await judged({}, { [COMMAND]: after }), [COMMAND], name);

  // Either file's hunks are enough when both files change.
  assertStale(await judged({}, { [COMMAND]: inRunReview, [RUN_TASK]: runTaskUnreached }), [COMMAND, RUN_TASK], "only the command file's hunk counts");
  assertStale(await judged({}, { [COMMAND]: inUnreached, [RUN_TASK]: runTaskReached }), [COMMAND, RUN_TASK], "only the run-task.ts hunk counts");
});

test("W1-T16982 criterion 2: a review command file that cannot be read, or that declares no review root, reads as material", async () => {
  // Each edit is off the review path, so only the unreadable text or the missing root can make it count.
  const unread = `${COMMAND_SOURCE}const open = \`never closed\n`;
  assertStale(await judged({}, { [COMMAND]: unread }), [COMMAND], "main's text cannot be read to its end");
  assertStale(await judged({ [COMMAND]: unread }, { [COMMAND]: COMMAND_SOURCE }), [COMMAND], "the reviewer's text cannot be read to its end");
  assertStale(await judged({}, { [COMMAND]: null }), [COMMAND], "the file is gone from main");
  assertStale(await judged({ [COMMAND]: "" }, { [COMMAND]: inUnreached }), [COMMAND], "the older file declares nothing");

  for (const root of ["runReview", "reviewCommand"]) {
    const renamed = (source: string) => source.replaceAll(root, `${root}Moved`);
    assertStale(await judged({ [COMMAND]: renamed(COMMAND_SOURCE) }, { [COMMAND]: renamed(inUnreached) }), [COMMAND], `${root} is not declared`);
    // A file that only imports the root holds none of its code: the code moved again.
    const imported = (source: string) => `import { ${root} } from ${MODULE};\n${renamed(source)}\nexport { ${root} };\n`;
    assertStale(await judged({ [COMMAND]: imported(COMMAND_SOURCE) }, { [COMMAND]: imported(inUnreached) }), [COMMAND], `${root} is only imported`);
  }
});

test("W1-T16982 criterion 3: comment-only and unreached edits stay immaterial, and run-task.ts is classified as before", async () => {
  const commentOnly = edited(COMMAND_SOURCE, "// how a review starts\n", "/** How a review starts,\n *  in two lines. */\n");
  const insideRunReview = edited(COMMAND_SOURCE, "  return judge(pr)", "  // judged once\n  return judge(pr)");
  const unreached: Array<[string, string]> = [
    ["a comment above runReview", commentOnly],
    ["a comment inside runReview", insideRunReview],
    ["a declaration no root reaches", inUnreached],
    ["a new declaration no root reaches", `${COMMAND_SOURCE}\nexport const EXTRA = 1;\n`],
    ["an import only unreached code uses", edited(COMMAND_SOURCE, "{ judge, spare }", "{ judge, other as spare }")],
  ];
  for (const [name, after] of unreached) assertImmaterial(await judged({}, { [COMMAND]: after }), name);
  // The control: the same file is counted by its reached code, not left out of the list.
  assertStale(await judged({}, { [COMMAND]: inRunReview }), [COMMAND], "a reached edit still counts");

  assertImmaterial(await judged({}, { [RUN_TASK]: runTaskUnreached }), "an unreached run-task.ts hunk");
  assertImmaterial(await judged({}, { [COMMAND]: inUnreached, [RUN_TASK]: runTaskUnreached }), "unreached hunks in both files");
  assertImmaterial(await judged({}, { [RUN_TASK]: edited(RUN_TASK_SOURCE, '"tree"', '"another tree"') }), "a tree-placement unit of run-task.ts");
  assertStale(await judged({}, { [RUN_TASK]: runTaskReached }), [RUN_TASK], "a reached run-task.ts hunk");
  // run-task.ts still accepts a root it only imports, as on origin/main; the command file does not (criterion 2).
  const importedRoot = (source: string) => source.replace("async function runReview(", "async function localReview(")
    .replace("runReview as runReviewFromModule", "runReview").replaceAll("runReviewFromModule", "runReview");
  assertImmaterial(await judged({ [RUN_TASK]: importedRoot(RUN_TASK_SOURCE) }, { [RUN_TASK]: importedRoot(runTaskUnreached) }), "a run-task.ts root met as an import");
});
