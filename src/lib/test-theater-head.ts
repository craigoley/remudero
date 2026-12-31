import { parse, type AnyNode } from "acorn";
import { valueSyntax } from "./fix-round-rename-dodge.js";
import { createScanner, SyntaxKind } from "./typescript-scanner.js";

/** One added line of a test file, with its one-based line number at the PR head (undefined without a hunk header). */
export interface AddedTestLine { file: string; line: number | undefined; text: string }

/** What the diff's own text reads as test theater, for {@link headClearsTheater} to judge in the files it came from. */
export interface TheaterSuspects {
  /** Lines that match a no-op assertion (`assert.ok(true)`). */
  tautologies: AddedTestLine[];
  /** Lines that declare a test case the diff does not show as a rewritten one. */
  newCases: AddedTestLine[];
}

/** A PR-head file by repository path; undefined when it cannot be read. */
export type HeadFileReader = (path: string) => string | undefined;

type Call = Extract<AnyNode, { type: "CallExpression" }>;
type FunctionNode = Extract<AnyNode, { type: "ArrowFunctionExpression" | "FunctionExpression" | "FunctionDeclaration" }>;
const CASE_NAMES = new Set(["test", "it", "describe"]);
const ASSERTION_NAMES = new Set(["assert", "expect", "should"]);
const ASSERT_MODULES = new Set(["assert", "assert/strict", "node:assert", "node:assert/strict"]);

function* childrenOf(node: AnyNode): Generator<AnyNode> {
  for (const value of Object.values(node) as unknown[]) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child !== null && typeof child === "object" && typeof (child as AnyNode).type === "string") yield child as AnyNode;
    }
  }
}

function* walk(node: AnyNode): Generator<AnyNode> {
  yield node;
  for (const child of childrenOf(node)) yield* walk(child);
}

function isFunction(node: AnyNode): node is FunctionNode {
  return node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration";
}

/** Every plain name in a callee, outermost first: `t.assert.equal` is equal, assert, t. A computed key names nothing. */
function calleeNames(callee: AnyNode): { name: string; start: number; root: boolean }[] {
  if (callee.type === "Identifier") return [{ name: callee.name, start: callee.start, root: true }];
  if (callee.type === "CallExpression") return calleeNames(callee.callee);
  if (callee.type !== "MemberExpression") return [];
  const own = !callee.computed && callee.property.type === "Identifier"
    ? [{ name: callee.property.name, start: callee.property.start, root: false }] : [];
  return [...own, ...calleeNames(callee.object)];
}

/** A value fixed in the source: an assertion over nothing else can never fail for a reason in the code under test. */
function isConstant(node: AnyNode): boolean {
  if (node.type === "Literal") return true;
  if (node.type === "Identifier") return node.name === "undefined";
  if (!["TemplateLiteral", "TemplateElement", "UnaryExpression", "BinaryExpression", "LogicalExpression", "ArrayExpression",
    "ObjectExpression"].includes(node.type)) return false;
  if (node.type === "ObjectExpression") {
    return node.properties.every((property) => property.type === "Property" && !property.computed && isConstant(property.value));
  }
  return [...childrenOf(node)].every(isConstant);
}

/** A test file at the PR head, read as code. */
interface HeadFile {
  lines: string[];
  /** The same lines with the text of strings, templates, regular expressions and comments blanked. */
  code: string[];
  lineAt: (offset: number) => number;
  calls: Call[];
  /** Functions by the name they are declared under; two under one name are both kept. */
  functions: Map<string, FunctionNode[]>;
  /** Names that assert by themselves: the assertion globals, and whatever the file imports from an assert module. */
  assertions: Set<string>;
}

const PARAMETER_MODIFIERS = new Set(["public", "private", "protected", "readonly", "override"]);

/** `source` with the modifiers of constructor parameters blanked, so every offset stays. Node's type stripping refuses a
 *  whole file for one `constructor(readonly name: string)`, which declares a field, but its parameter is ordinary code. */
function withoutParameterModifiers(source: string): string {
  const blanks: { start: number; end: number }[] = [];
  const scanner = createScanner(true, undefined, source);
  for (const { index, 0: opening } of source.matchAll(/\bconstructor\s*\(/g)) {
    scanner.resetTokenState(index + opening.length);
    let depth = 1, parameterStarts = true;
    for (let kind = scanner.scan(); depth > 0 && kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
      const text = scanner.getTokenText(), start = scanner.getTokenStart(), end = scanner.getTokenEnd();
      // A name follows a modifier. Without one, the word is the parameter's own name: `constructor(readonly: string)`.
      if (parameterStarts && PARAMETER_MODIFIERS.has(text) && /^\s+[\w$]/.test(source.slice(end, end + 80))) {
        blanks.push({ start, end });
        continue;
      }
      if (["(", "[", "{"].includes(text)) depth++;
      else if ([")", "]", "}"].includes(text)) depth--;
      parameterStarts = depth === 1 && text === ",";
    }
  }
  const plain = source.split("");
  for (const { start, end } of blanks) plain.fill(" ", start, end);
  return plain.join("");
}

/** `source` as code; undefined when it does not parse, for example JSX. */
function readHeadFile(source: string): HeadFile | undefined {
  const values = valueSyntax(source) ?? valueSyntax(withoutParameterModifiers(source));
  if (values === undefined) return undefined;
  const blanks: { start: number; end: number }[] = [];
  let program: AnyNode;
  try {
    program = parse(values, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true,
      onComment: (_block, _text, start, end) => { blanks.push({ start, end }); } });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined; // deliberate: the caller keeps the answer the diff gave
  }
  const calls: Call[] = [];
  const functions = new Map<string, FunctionNode[]>();
  const assertions = new Set(ASSERTION_NAMES);
  const declare = (name: string, node: FunctionNode): void => { functions.set(name, [...(functions.get(name) ?? []), node]); };
  for (const node of walk(program)) {
    if (node.type === "CallExpression") calls.push(node);
    else if (node.type === "TemplateElement" || (node.type === "Literal" && (typeof node.value === "string" || node.regex))) {
      blanks.push({ start: node.start, end: node.end });
    } else if (node.type === "FunctionDeclaration" && node.id) declare(node.id.name, node);
    else if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init && isFunction(node.init)) {
      declare(node.id.name, node.init);
    } else if (node.type === "ImportDeclaration" && ASSERT_MODULES.has(String(node.source.value))) {
      for (const specifier of node.specifiers) assertions.add(specifier.local.name);
    }
  }
  const code = values.split("");
  for (const { start, end } of blanks) for (let at = start; at < end; at++) if (code[at] !== "\n") code[at] = " ";
  const starts = [0];
  for (let at = values.indexOf("\n"); at !== -1; at = values.indexOf("\n", at + 1)) starts.push(at + 1);
  return { lines: source.split("\n"), code: code.join("").split("\n"), calls, functions, assertions,
    lineAt: (offset) => starts.findLastIndex((start) => start <= offset) + 1 };
}

/** True when a call under `node`, or under a function of this file that it calls, asserts something that can fail. */
function asserts(node: AnyNode, file: HeadFile, seen = new Set<AnyNode>()): boolean {
  if (seen.has(node)) return false;
  seen.add(node);
  for (const inner of walk(node)) {
    if (inner.type !== "CallExpression") continue;
    const names = calleeNames(inner.callee);
    if (names.some(({ name }) => file.assertions.has(name)) && !inner.arguments.every(isConstant)) return true;
    if (names[0]?.root && functionsNamed(names[0].name, file).some((fn) => asserts(fn, file, seen))) return true;
  }
  return false;
}

/** The functions `name` can mean here. Two declarations under one name are ambiguous, so neither is followed. */
function functionsNamed(name: string, file: HeadFile): FunctionNode[] {
  const declared = file.functions.get(name) ?? [];
  return declared.length === 1 ? declared : [];
}

/** The case a call declares on `line`: `test(…)`, `it.only(…)`, `describe.each(…)(…)`, or a subtest's `t.test(…)`. A
 *  regular expression's `.test(text)` takes one argument and declares none. */
function declaresCaseOn(call: Call, line: number, file: HeadFile): boolean {
  return calleeNames(call.callee).some(({ name, start, root }) =>
    CASE_NAMES.has(name) && file.lineAt(start) === line && (root || call.arguments.length > 1));
}

function caseAsserts(call: Call, file: HeadFile): boolean {
  return call.arguments.some((argument) => argument.type === "Identifier"
    ? functionsNamed(argument.name, file).some((fn) => asserts(fn, file))
    : isFunction(argument) && asserts(argument, file));
}

/**
 * W1-T18272: the second look at a diff whose own text reads as test theater. A diff shows a renamed case without the
 * assertions its body keeps, a case without the helper that asserts for it, and a string a test writes as if it were
 * code; the PR's own files show all three. True only when no suspected no-op assertion is code and every new case in
 * the diff asserts something that can fail. False, so the diff's answer stands, when any of it cannot be read: no head
 * file, no line number, a line that differs from the diff, or a file that does not parse.
 */
export function headClearsTheater(suspects: TheaterSuspects, tautology: RegExp, read: HeadFileReader): boolean {
  const files = new Map<string, HeadFile | undefined>();
  const fileOf = ({ file: path, line, text }: AddedTestLine): HeadFile | undefined => {
    if (!files.has(path)) {
      const source = read(path);
      files.set(path, source === undefined ? undefined : readHeadFile(source));
    }
    const file = files.get(path);
    return line !== undefined && file?.lines[line - 1] === text ? file : undefined;
  };
  return suspects.tautologies.every((added) => {
    const file = fileOf(added);
    return file !== undefined && !tautology.test(file.code[added.line! - 1]!);
  }) && suspects.newCases.every((added) => {
    const file = fileOf(added);
    if (file === undefined) return false;
    // `describe.each(rows)(title, body)` is two calls from one name: the outer one holds the body.
    const declared = file.calls.filter((call) => declaresCaseOn(call, added.line!, file));
    const cases = declared.filter((call) => !declared.some((outer) => outer.callee === call));
    return cases.every((call) => caseAsserts(call, file));
  });
}
