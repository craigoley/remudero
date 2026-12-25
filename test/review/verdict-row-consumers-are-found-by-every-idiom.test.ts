// @source-text-subject: discovery of verdict-row reader syntax, including imported constant spreads.
// @census-reads: src/ — the discovery recursively examines every source module.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { test, type TestContext } from "node:test";
import { parseSync, type Expression, type KeyValueProperty, type Node } from "@swc/core";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The old query is retained as the comparison population, not as the widened recognizer.
const LITERAL_CENSUS = /\bstep\s*={2,3}\s*["'](?:verdict|run\.start)["']|\bverdictsByRun\b|\bverdictByRun\b/;

function sourceModules(root: string, dir = "src"): Map<string, string> {
  const modules = new Map<string, string>();
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [file, text] of sourceModules(root, path)) modules.set(file, text);
    } else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      modules.set(path, readFileSync(join(root, path), "utf8"));
    }
  }
  return modules;
}

function walk(value: unknown, visit: (node: Node) => void): void {
  if (value === null || typeof value !== "object") return;
  if ("type" in value && typeof value.type === "string") visit(value as Node);
  for (const child of Object.values(value)) walk(child, visit);
}

type Binding = Expression | { file: string; name: string };
interface ModuleReads {
  bindings: Map<string, Binding>;
  selections: Expression[];
  direct: boolean;
}

function isStep(expression: Expression): boolean {
  return (expression.type === "Identifier" && expression.value === "step") ||
    (expression.type === "MemberExpression" && expression.property.type === "Identifier" && expression.property.value === "step");
}

function discoverVerdictReaders(modules: ReadonlyMap<string, string>): Set<string> {
  const indexed = new Map<string, ModuleReads>();
  for (const [file, text] of modules) {
    const ast = parseSync(text, { syntax: "typescript", tsx: /\.tsx$/.test(file) });
    const reads: ModuleReads = { bindings: new Map(), selections: [], direct: false };
    indexed.set(file, reads);
    for (const item of ast.body) {
      const declaration = item.type === "ExportDeclaration" ? item.declaration : item;
      if (declaration.type === "VariableDeclaration" && declaration.kind === "const") {
        for (const binding of declaration.declarations) {
          if (binding.id.type === "Identifier" && binding.init) reads.bindings.set(binding.id.value, binding.init);
        }
      }
      if (item.type === "ImportDeclaration" && !item.typeOnly) {
        const specifier = item.source.value;
        const target = specifier.startsWith("#src/") ? specifier.replace("#src/", "src/") :
          posix.join(posix.dirname(file), specifier);
        const source = [target, target.replace(/\.[cm]?js$/, ".ts"), `${target}.ts`].find((path) => modules.has(path));
        if (source === undefined) continue;
        for (const binding of item.specifiers) {
          if (binding.type === "ImportSpecifier" && !binding.isTypeOnly) {
            reads.bindings.set(binding.local.value, { file: source, name: binding.imported?.value ?? binding.local.value });
          }
        }
      }
    }
    walk(ast, (node) => {
      if (node.type === "Identifier") {
        const identifier = node as Extract<Expression, { type: "Identifier" }>;
        if (identifier.value === "verdictsByRun" || identifier.value === "verdictByRun") reads.direct = true;
      } else if (node.type === "BinaryExpression") {
        const binary = node as Extract<Expression, { type: "BinaryExpression" }>;
        if (["===", "==", "!==", "!="].includes(binary.operator)) {
          const literal = isStep(binary.left) ? binary.right : isStep(binary.right) ? binary.left : undefined;
          if (literal?.type === "StringLiteral" && ["verdict", "run.start"].includes(literal.value)) reads.direct = true;
        }
      } else if (node.type === "ArrayExpression") {
        reads.selections.push(node as Extract<Expression, { type: "ArrayExpression" }>);
      } else if (node.type === "KeyValueProperty") {
        const property = node as KeyValueProperty;
        if ((property.key.type === "Identifier" || property.key.type === "StringLiteral") && property.key.value === "step") {
          reads.selections.push(property.value);
        }
      }
    });
  }

  function holdsVerdict(file: string, expression: Expression, seen = new Set<string>()): boolean {
    if (expression.type === "StringLiteral") return expression.value === "verdict";
    if (expression.type === "ArrayExpression") {
      return expression.elements.some((element) => element && holdsVerdict(file, element.expression, seen));
    }
    if (["TsAsExpression", "TsConstAssertion", "TsSatisfiesExpression", "ParenthesisExpression"].includes(expression.type)) {
      return holdsVerdict(file, (expression as { expression: Expression }).expression, seen);
    }
    if (expression.type === "NewExpression" && expression.callee.type === "Identifier" && expression.callee.value === "Set") {
      return expression.arguments?.some((argument) => holdsVerdict(file, argument.expression, seen)) ?? false;
    }
    if (expression.type !== "Identifier") return false;
    const key = `${file}:${expression.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const binding = indexed.get(file)?.bindings.get(expression.value);
    if (binding === undefined) return false;
    if ("file" in binding) return holdsVerdict(binding.file, { ...expression, value: binding.name }, seen);
    return holdsVerdict(file, binding, seen);
  }

  return new Set([...indexed].filter(([file, reads]) =>
    reads.direct || reads.selections.some((selection) => holdsVerdict(file, selection))).map(([file]) => file));
}

const modules = sourceModules(REPO_ROOT);
const literalReaders = new Set([...modules].filter(([, text]) => LITERAL_CENSUS.test(text)).map(([file]) => file));
const widenedReaders = discoverVerdictReaders(modules);

test("W1-T17333 criterion 1: the widened discovery names machine-filing-judge.ts, which the literal census pattern does not match", () => {
  const reader = "src/lib/machine-filing-judge.ts";
  assert.ok(modules.has(reader), "the walk must see the production consumer");
  assert.ok(!literalReaders.has(reader), "the old query misses the imported step constant");
  assert.ok(widenedReaders.has(reader), "follow TASK_ACTIVITY_STEPS from mechanical-rulings.ts into the reader's spread");
  assert.ok(widenedReaders.has("src/lib/non-worker-verdict.ts"), "preserve the existing verdict-row classification");
});

test("W1-T17333 criterion 2: every module the literal census pattern matches is also named by the widened discovery", () => {
  assert.ok(literalReaders.has("src/lib/cost-anomaly.ts"), "positive control for the literal query");
  assert.ok(widenedReaders.has("src/lib/cost-anomaly.ts"), "positive control for the widened query");
  assert.deepEqual([...literalReaders].filter((file) => !widenedReaders.has(file)), []);
});

function fixture(t: TestContext, files: Record<string, string>): Map<string, string> {
  const { dir } = ownedFixtureDir(t, "verdict-reader-discovery");
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return sourceModules(dir);
}

test("W1-T17333 criterion 3: a fixture module reading a spread constant-set of steps is named by the widened discovery", (t) => {
  const files = fixture(t, {
    "src/lib/steps.ts": 'export const ACTIVITY = new Set(["run.start", "verdict"] as const);',
    "src/cli/nested/reader.ts": 'import { ACTIVITY as STEPS } from "../../lib/steps.js"; readLedgerUnionRecordsSync(stateDir, { step: [...STEPS] });',
    "src/cli/nested/unrelated.ts": 'const STEPS = ["worker.assignment"]; readLedgerUnionRecordsSync(stateDir, { step: [...STEPS] });',
  });
  const reader = "src/cli/nested/reader.ts";
  assert.ok(!LITERAL_CENSUS.test(files.get(reader)!), "no literal step comparison or verdict map in the reader");
  assert.ok(!files.get(reader)!.includes('"verdict"'), "the literal lives only in the imported constant");
  const discovered = discoverVerdictReaders(files);
  assert.ok(discovered.has(reader), "resolve the aliased import and spread outside src/lib");
  assert.ok(!discovered.has("src/cli/nested/unrelated.ts"), "resolve bindings per module, not by global constant name");
  const withoutVerdict = new Map(files);
  withoutVerdict.set("src/lib/steps.ts", 'export const ACTIVITY = new Set(["run.start"] as const);');
  assert.ok(!discoverVerdictReaders(withoutVerdict).has(reader), "the producer must actually supply the verdict step");
});

test("W1-T17333 criterion 4: a fixture module that mentions the verdict only in a comment is not named by the widened discovery", (t) => {
  const files = fixture(t, {
    "src/comment-only.ts": '// row.step === "verdict"; const verdictsByRun = new Map();\n/* const STEPS = ["verdict"]; read({ step: [...STEPS] }); verdictByRun */\nexport const value = 1;',
    "src/control.ts": 'export const selected = rows.filter(row => row.step === "verdict");',
    "src/string-only.ts": 'export const example = \'row.step === "verdict"; verdictByRun\';',
  });
  assert.ok(LITERAL_CENSUS.test(files.get("src/comment-only.ts")!), "the fixture exercises a real literal-query false positive");
  assert.deepEqual([...discoverVerdictReaders(files)], ["src/control.ts"]);
});

test("verdict discovery covers literal arrays, Sets, step comparisons and both verdict map names", (t) => {
  const files = fixture(t, {
    "src/array.ts": 'read({ step: ["verdict", "worker.assignment"] });',
    "src/set.ts": 'const STEPS = new Set(["verdict"]); rows.filter(row => STEPS.has(row.step));',
    "src/comparison.ts": 'rows.filter(row => row.step !== "verdict");',
    "src/verdicts.ts": 'export const verdictsByRun = new Map();',
    "src/verdict.ts": 'export const verdictByRun = new Map();',
  });
  assert.deepEqual([...discoverVerdictReaders(files)].sort(), [...files.keys()].sort());
});
