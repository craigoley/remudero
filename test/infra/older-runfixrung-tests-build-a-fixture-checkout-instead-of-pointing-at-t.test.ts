// @source-text-subject: which checkout each test under test/ hands to runFixRung as worktreePath.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseSync } from "@swc/core";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT as CHECKOUT } from "#test/helpers/repo-root.js";

/** Builds a fix-rung argument bag without running a round, so its `worktreePath` is never read from disk. */
const ARGUMENT_BUILDERS = new Set(["buildFixRungDispatchArgs"]);

// swc's tree is walked generically; only the few node shapes read below are named.
type Node = { type?: string; value?: unknown; span?: { start: number }; [key: string]: any };

function calleeName(call: Node): string | undefined {
  const callee = call.callee as Node;
  if (callee.type === "Identifier") return callee.value as string;
  return callee.type === "MemberExpression" ? (callee.property?.value as string | undefined) : undefined;
}

function isRootExpression(node: Node, aliases: ReadonlySet<string>, fileUrl: URL, rootUrl: URL): boolean {
  switch (node.type) {
    case "Identifier":
      return node.value === "REPO_ROOT" || aliases.has(node.value as string);
    case "CallExpression": {
      if (node.callee.type === "Identifier" && node.callee.value === "fileURLToPath") {
        const [argument] = node.arguments;
        const url = argument?.expression;
        if (node.arguments.length !== 1 || argument.spread || url?.type !== "NewExpression" ||
          url.callee.type !== "Identifier" || url.callee.value !== "URL" || url.arguments?.length !== 2) return false;
        const [path, base] = url.arguments;
        if (path.spread || base.spread || path.expression.type !== "StringLiteral" ||
          base.expression.type !== "MemberExpression" || base.expression.object?.type !== "MetaProperty" ||
          base.expression.object.kind !== "import.meta" || base.expression.property?.type !== "Identifier" ||
          base.expression.property.value !== "url") return false;
        const resolved = URL.parse(path.expression.value, fileUrl);
        return resolved?.protocol === rootUrl.protocol && resolved.host === rootUrl.host &&
          resolved.pathname.replace(/\/$/, "") === rootUrl.pathname.replace(/\/$/, "");
      }
      return calleeName(node) === "repoRoot" || (calleeName(node) === "cwd" && node.callee.object?.value === "process");
    }
    case "ConditionalExpression":
      return isRootExpression(node.consequent, aliases, fileUrl, rootUrl) || isRootExpression(node.alternate, aliases, fileUrl, rootUrl);
    case "BinaryExpression":
      return isRootExpression(node.left, aliases, fileUrl, rootUrl) || isRootExpression(node.right, aliases, fileUrl, rootUrl);
    case "ParenthesisExpression":
    case "TsAsExpression":
    case "TsNonNullExpression":
    case "TsSatisfiesExpression":
      return isRootExpression(node.expression, aliases, fileUrl, rootUrl);
    default:
      return false;
  }
}

/**
 * Every `worktreePath` naming the repository root in a test file that calls runFixRung. The whole file is read, not
 * only the call's own argument, because most rounds build their options in a helper and pass them on.
 *
 * A method, not a function: the fixture-copy census reads any function with "Worktree" in its name as a hand-built
 * repository fixture, and this one only reads source files.
 */
const guard = {
  scanRunFixRungWorktrees(root: string): { callers: string[]; violations: string[] } {
    const rootUrl = pathToFileURL(root);
    const callers: string[] = [];
    const violations: string[] = [];
    const files = readdirSync(join(root, "test"), { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".test.ts")).sort();
    for (const path of files) {
      const file = join(root, "test", path);
      const text = readFileSync(file, "utf8");
      if (!text.includes("runFixRung") || !text.includes("worktreePath")) continue;
      const fileUrl = pathToFileURL(file);
      // swc spans are byte offsets that keep counting across parses, so a leading statement marks this file's first byte.
      const bytes = Buffer.from(`0;\n${text}`);
      const tree = parseSync(bytes.toString(), { syntax: "typescript", target: "es2022" }) as unknown as Node;
      const aliases = new Set<string>();
      const unread = new Set<Node>();
      const found: number[] = [];
      let calls = false;
      const visit = (node: Node): void => {
        if (node.type === "CallExpression") {
          const name = calleeName(node);
          if (name === "runFixRung") calls = true;
          if (ARGUMENT_BUILDERS.has(name ?? "")) for (const arg of node.arguments) unread.add(arg.expression);
        }
        if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init &&
          isRootExpression(node.init, aliases, fileUrl, rootUrl)) aliases.add(node.id.value);
        if (node.type === "ObjectExpression" && !unread.has(node)) {
          for (const property of node.properties as Node[]) {
            // A shorthand property is its own value; methods, getters and spreads carry none to judge.
            const [key, value] = property.type === "Identifier" ? [property, property]
              : property.type === "KeyValueProperty" ? [property.key as Node, property.value as Node] : [];
            if (key?.value === "worktreePath" && isRootExpression(value!, aliases, fileUrl, rootUrl)) found.push(key.span!.start);
          }
        }
        for (const [key, child] of Object.entries(node)) {
          if (key !== "span" && child && typeof child === "object") visit(child as Node);
        }
      };
      visit(tree);
      if (!calls) continue;
      const name = relative(root, file);
      callers.push(name);
      for (const start of found) {
        // Line 1 of `bytes` is the marker, so the newlines before the property count from the file's own first line.
        violations.push(`${name}:${bytes.subarray(0, start - tree.span!.start).toString().split("\n").length - 1}`);
      }
    }
    return { callers, violations };
  },
};

test("W1-T19946 criterion 4: no runFixRung caller in the real tree hands the repository root as worktreePath", () => {
  const { callers, violations } = guard.scanRunFixRungWorktrees(CHECKOUT);
  assert.ok(callers.includes("test/fix-strikes-reset-on-new-head.test.ts"), "the scan reached the callers it judges");
  assert.deepEqual(violations, [], "pass `gitRepo().dir` from #test/helpers/git-repo.js as worktreePath");
});

test("W1-T19946 criterion 3: the scan still reports each spelling of the repository root it reported before", (t) => {
  const tree = gitRepo({ scope: t, seedCommit: false, kind: "runfixrung-scan" }).dir;
  const write = (path: string, lines: string[]): void => {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), lines.join("\n"));
  };
  write("test/nested/reaches-the-root.test.ts", [
    "const here = process.cwd();",
    "await runFixRung({ worktreePath: process.cwd() });",
    "await runFixRung({ worktreePath: REPO_ROOT });",
    "const built = { worktreePath: repoRoot() };",
    "await runFixRung({ worktreePath: here });",
    "await runFixRung({ worktreePath: options.worktree ?? REPO_ROOT });",
    "const worktreePath = process.cwd();",
    "await host.runFixRung({ worktreePath });",
  ]);
  write("test/admitted.test.ts", [
    "await runFixRung({ worktreePath: repo.dir, reviewBase: { headCheckoutDir: REPO_ROOT } });",
    "buildFixRungDispatchArgs({ worktreePath: process.cwd() });",
  ]);
  write("test/never-runs-a-round.test.ts", ["// runFixRung", "other({ worktreePath: process.cwd() });"]);

  const { callers, violations } = guard.scanRunFixRungWorktrees(tree);

  assert.deepEqual(callers, ["test/admitted.test.ts", "test/nested/reaches-the-root.test.ts"]);
  assert.deepEqual(violations, [2, 3, 4, 5, 6, 8].map((line) => `test/nested/reaches-the-root.test.ts:${line}`));
});

test("W1-T19946 criterion 1: the scan flags the fileURLToPath spelling of the repository root at the file's own depth", (t) => {
  const tree = gitRepo({ scope: t, seedCommit: false, kind: "runfixrung-scan" }).dir;
  mkdirSync(join(tree, "test/nested"), { recursive: true });
  writeFileSync(join(tree, "test/direct.test.ts"),
    'await runFixRung({ worktreePath: fileURLToPath(new URL("..", import.meta.url)) });');
  writeFileSync(join(tree, "test/nested/deep.test.ts"),
    'const root = fileURLToPath(new URL("../..", import.meta.url));\nawait runFixRung({ worktreePath: root });');

  assert.deepEqual(guard.scanRunFixRungWorktrees(tree).violations, ["test/direct.test.ts:1", "test/nested/deep.test.ts:2"]);
});

test("W1-T19946 criterion 2: the same spelling naming test/ rather than the root is not flagged", (t) => {
  const tree = gitRepo({ scope: t, seedCommit: false, kind: "runfixrung-scan" }).dir;
  mkdirSync(join(tree, "test/nested"), { recursive: true });
  writeFileSync(join(tree, "test/nested/parent.test.ts"),
    'await runFixRung({ worktreePath: fileURLToPath(new URL("..", import.meta.url)) });');

  assert.deepEqual(guard.scanRunFixRungWorktrees(tree), {
    callers: ["test/nested/parent.test.ts"],
    violations: [],
  });
});
