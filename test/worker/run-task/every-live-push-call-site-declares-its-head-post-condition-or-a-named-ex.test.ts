// @source-text-subject: the census checks push call arguments and adjacent source comments.
// @census-reads: src/
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "@babel/parser";
import { traverseFast } from "@babel/types";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function unguardedPushes(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [path, source] of sources) {
    if (!source.includes("gitPushRunBranch")) continue;
    const file = parse(source, {
      sourceType: "module",
      plugins: ["typescript", ...(path.endsWith("x") ? ["jsx" as const] : [])],
      attachComment: false,
    });
    const lines = source.split(/\r?\n/);
    const exemptions = new Map<number, boolean>();
    for (const comment of file.comments ?? []) {
      const { line, column } = comment.loc!.start;
      if (comment.type === "CommentLine" && lines[line - 1].slice(0, column).trim() === "" &&
          /^\s*head-postcondition-exempt(?=$|[\s:])/.test(comment.value)) {
        exemptions.set(line, /^\s*head-postcondition-exempt:\s*(worker-commit|filing|publication)\s*$/.test(comment.value));
      }
    }
    traverseFast(file, (node) => {
      if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
      // The implementation lane calls the helper as the fallback for an injected push.
      const callee = node.callee.type === "LogicalExpression" && node.callee.operator === "??" ? node.callee.right : node.callee;
      const name = (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") && !callee.computed
        ? callee.property : callee;
      if (name.type !== "Identifier" || (name.name !== "gitPushRunBranch" && name.name !== "gitPushRunBranchAsync")) return;
      const { line } = node.loc!.start;
      const exemption = exemptions.get(line - 1);
      const declared = exemption ?? node.arguments.some((arg) => traverseFast(arg, (part) => {
        if (part.type === "Identifier" && part.name === "expectedHeadSha") return traverseFast.stop;
      }));
      if (!declared) violations.push(`${path}:${line}: ${name.name}`);
    });
  }
  return violations;
}

function workerPushExample(): { marker: string; call: string } {
  const path = "src/cli/commands/run-task-verb.ts";
  const lines = readFileSync(join(REPO_ROOT, path), "utf8").split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim() === "await gitPushRunBranchAsync(cwd);");
  assert.ok(index > 0, `expected to find the worker push in ${path}`);
  const previous = lines[index - 1].trim();
  return { marker: previous.startsWith("//") ? previous : "", call: lines[index].trim() };
}

test("every live push call site under src declares its head post-condition or a named exemption", () => {
  const paths = globSync("src/**/*", { cwd: REPO_ROOT }).filter((path) => /\.[cm]?[jt]sx?$/.test(path)).sort();
  assert.ok(paths.includes("src/run-task.ts"), "the census must read the repository's src tree");
  const sources = new Map(paths.map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  const violations = unguardedPushes(sources);
  assert.deepEqual(violations, [], `push calls must pass expectedHeadSha or declare a named exemption:\n${violations.join("\n")}`);
});

test("an exemption marker with no reason or an unknown reason fails the census", () => {
  const { marker, call } = workerPushExample();
  const sources = new Map([
    ["src/worker-push.ts", `${marker}\n${call}`],
    ["src/missing.ts", `${marker.replace(/:.*/, ":")}\n${call}`],
    ["src/unknown.ts", `${marker.replace(/:.*/, ": retry")}\n${call}`],
    ["src/bare.ts", "gitPushRunBranch(tree);"],
    ["src/guarded-with-invalid-marker.ts", "// head-postcondition-exempt: retry\ngitPushRunBranch(tree, { expectedHeadSha });"],
    ["src/separated.ts", "// head-postcondition-exempt: filing\n\ngitPushRunBranch(tree);"],
    ["src/valid.ts", "// head-postcondition-exempt: publication\nawait (deps.push ?? gitPushRunBranchAsync)(tree);"],
    ["src/multiline.ts", "// head-postcondition-exempt: worker-commit\nawait (\n  deps.push ?? gitPushRunBranchAsync\n)(tree);"],
  ]);
  assert.deepEqual(unguardedPushes(sources), [
    "src/missing.ts:2: gitPushRunBranchAsync",
    "src/unknown.ts:2: gitPushRunBranchAsync",
    "src/bare.ts:1: gitPushRunBranch",
    "src/guarded-with-invalid-marker.ts:2: gitPushRunBranch",
    "src/separated.ts:3: gitPushRunBranch",
  ]);
});

test("a push call that passes expectedHeadSha needs no exemption marker", () => {
  const { marker, call } = workerPushExample();
  const guardedCall = call.replace("(cwd)", "(cwd, { expectedHeadSha })");
  assert.deepEqual(unguardedPushes(new Map([
    ["src/exempt-worker-push.ts", `${marker}\n${call}`],
    ["src/guarded-worker-push.ts", guardedCall],
    ["src/undeclared-worker-push.ts", call],
  ])), ["src/undeclared-worker-push.ts:1: gitPushRunBranchAsync"]);

  const source = [
    'import { gitPushRunBranch, gitPushRunBranchAsync } from "#src/lib/git-push.js";',
    "function checkpoint(push: typeof gitPushRunBranchAsync = gitPushRunBranchAsync) { return push(tree); }",
    "// gitPushRunBranch(tree);",
    "/*",
    "  gitPushRunBranchAsync(tree);",
    "*/",
    "gitPushRunBranch(treeFor(branch), { expectedHeadSha: sha });",
    "await gitPushRunBranchAsync(tree, {",
    "  expectedHeadSha,",
    "});",
  ].join("\n");
  assert.deepEqual(unguardedPushes(new Map([["src/checked.ts", source]])), []);
  assert.deepEqual(unguardedPushes(new Map([
    ["src/unchecked.ts", "gitPushRunBranch(tree); check(expectedHeadSha);"],
    ["src/comment.ts", "gitPushRunBranch(tree /* expectedHeadSha */);"],
  ])), ["src/unchecked.ts:1: gitPushRunBranch", "src/comment.ts:1: gitPushRunBranch"]);
});
