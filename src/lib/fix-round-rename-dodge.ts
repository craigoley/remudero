import { readFile as readTextFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join, matchesGlob } from "node:path";
import { parse, tokenizer, tokTypes, type AnyNode, type Pattern, type Program } from "acorn";
import { createScanner, SyntaxKind } from "./typescript-scanner.js";
import { CST, Parser } from "yaml";
import { declaredRemedySwap } from "./census-remedy-swaps.js";
import { hostWorktreeGitAsync, WorktreePointerRefusedError } from "./worktree-git.js";

/**
 * `localTo` is set only when OLD was a function-local name wherever it was renamed: the repo paths of those files.
 * `retained` is set only when every one of those files still uses OLD after the round. A declaration alone is no use: an
 * alias left behind the moved call sites still starves their readers.
 */
type RenamePair = { old: string; next: string; localTo?: readonly string[]; retained?: true };

const STRING_LITERAL = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const SOURCE_TOKEN = new RegExp(`${STRING_LITERAL.source}|//[^\\n]*|/\\*[\\s\\S]*?\\*/|[A-Za-z_$][\\w$]*|\\s+|[^\\w\\s]`, "g");
const WORD = /^[A-Za-z_$][\w$]*$/;

/** The gardener's word-based normalization for its existing repair classes. */
function codeOf(line: string): string {
  if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return "";
  return (line.match(SOURCE_TOKEN) ?? []).filter((token) => !token.startsWith("//") && !token.startsWith("/*"))
    .map((token) => /^\s+$/.test(token) ? " " : token).join("").trim();
}

type RepairHunk = {
  file?: string;
  previousFile?: string;
  removed: string[];
  added: string[];
  removedLines: number[];
  addedLines: number[];
};

/** Each hunk's removed and added code lines, with their paths and one-based source line numbers. */
export function repairHunks(repairDiff: string, lineCode = codeOf): RepairHunk[] {
  const hunks: RepairHunk[] = [];
  let file: string | undefined, previousFile: string | undefined, hunk: RepairHunk | undefined;
  let oldLine = 0, newLine = 0;
  for (const line of repairDiff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const header = /^diff --git a\/(\S+) b\/(\S+)/.exec(line);
      previousFile = header?.[1];
      file = header?.[2];
      hunk = undefined;
      continue;
    }
    if (line.startsWith("@@")) {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldLine = Number(range?.[1] ?? 0);
      newLine = Number(range?.[2] ?? 0);
      hunk = undefined;
      continue;
    }
    const source = /^--- "?a\/(.+?)"?(?:\t.*)?$/.exec(line);
    const destination = /^\+\+\+ "?b\/(.+?)"?(?:\t.*)?$/.exec(line);
    if (!hunk && source) previousFile = source[1];
    if (!hunk && destination) file = destination[1];
    if (line === "" || line.startsWith(" ")) { oldLine++; newLine++; continue; }
    if (!/^[-+]/.test(line)) continue;
    const removed = line.startsWith("-");
    const lineNumber = removed ? oldLine++ : newLine++;
    if (line.startsWith("---") || line.startsWith("+++")) continue;
    const code = lineCode(line.slice(1));
    if (!code) continue;
    if (!hunk) hunks.push(hunk = { file, previousFile, removed: [], added: [], removedLines: [], addedLines: [] });
    (removed ? hunk.removed : hunk.added).push(code);
    (removed ? hunk.removedLines : hunk.addedLines).push(lineNumber);
  }
  return hunks;
}

/** Type erasure preserves offsets. A diff fragment or unsupported syntax falls back to the scanner. */
export function valueSyntax(source: string): string | undefined {
  try {
    const stripped = stripTypeScriptTypes(source, { mode: "strip" });
    return stripped.length === source.length ? stripped : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ERR_INVALID_TYPESCRIPT_SYNTAX" && code !== "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") throw error;
    return undefined;
  }
}

/** Try a complete line, an array element, or a statement inside a function, preserving the original offsets. */
function lineValueSyntax(line: string): string | undefined {
  const prefix = "function probe() {\n";
  return valueSyntax(line) ?? valueSyntax(`[${line}]`)?.slice(1, -1) ??
    valueSyntax(`${prefix}${line}\n}`)?.slice(prefix.length, -2);
}

function regexOffsets(source: string): Set<number> | undefined {
  const offsets = new Set<number>();
  try {
    for (const token of tokenizer(source, { ecmaVersion: "latest", sourceType: "module" })) {
      if (token.type === tokTypes.regexp) offsets.add(token.start);
    }
    return offsets;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined; // An incomplete fragment can still be read by the TypeScript scanner below.
  }
}

function* scanSourceTokens(source: string, values?: string): Generator<{
  kind: SyntaxKind; text: string; start: number; unterminatedTemplate: boolean;
}> {
  const scanner = createScanner(true, undefined, source);
  const regexes = source.includes("/") ? regexOffsets(values ?? source) : undefined;
  const templateBraces: number[] = [];
  let previous = "=", lastStart = -1, lastEnd = -1;
  let inTemplateExpression = false;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    // Type erasure distinguishes a non-null assertion from a prefix negation without dropping any reader text.
    const afterAssertion = previous === "!" && values?.[lastStart] === " ";
    if (kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) {
      const regex = regexes?.has(scanner.getTokenStart()) ?? (inTemplateExpression ||
        (!afterAssertion &&
          /^(?:(?:[+*/%&|^-]|&&|\|\||\?\?|\*\*|<<|>>>?)?=|===?|!==?|=>|\(|\[|\{|,|:|;|\?|return|case|throw|yield|!|&&|\|\||\?\?)$/.test(previous)));
      if (regex) kind = scanner.reScanSlashToken();
    }
    if (kind === SyntaxKind.PrivateIdentifier && scanner.getTokenEnd() === scanner.getTokenStart()) kind = scanner.reScanHashToken();
    if (kind === SyntaxKind.TemplateHead) templateBraces.push(0);
    else if (templateBraces.length > 0 && kind === SyntaxKind.OpenBraceToken) templateBraces[templateBraces.length - 1]++;
    else if (templateBraces.length > 0 && kind === SyntaxKind.CloseBraceToken) {
      if (templateBraces[templateBraces.length - 1] === 0) {
        kind = scanner.reScanTemplateToken(false);
        if (kind === SyntaxKind.TemplateTail) templateBraces.pop();
      } else templateBraces[templateBraces.length - 1]--;
    }
    if (scanner.getTokenEnd() <= lastEnd) return;
    lastStart = scanner.getTokenStart();
    lastEnd = scanner.getTokenEnd();
    previous = scanner.getTokenText();
    inTemplateExpression = kind === SyntaxKind.TemplateHead || kind === SyntaxKind.TemplateMiddle;
    yield { kind, text: previous, start: lastStart,
      unterminatedTemplate: kind === SyntaxKind.NoSubstitutionTemplateLiteral && scanner.isUnterminated() };
  }
}

/** Type keywords: in a type they name a type, not a binding (`: any` → `: Payload` is no rename). */
const TYPE_KEYWORDS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.AnyKeyword, SyntaxKind.BooleanKeyword, SyntaxKind.NeverKeyword, SyntaxKind.NumberKeyword, SyntaxKind.ObjectKeyword,
  SyntaxKind.StringKeyword, SyntaxKind.SymbolKeyword, SyntaxKind.UndefinedKeyword, SyntaxKind.UnknownKeyword,
  SyntaxKind.BigIntKeyword, SyntaxKind.IntrinsicKeyword,
]);
/** Tokens after which an expression or a binding name starts; a type keyword elsewhere is read as a type. */
const VALUE_POSITION = /^(?:|\(|\[|,|=|\.|\?\.|\.\.\.|!|\?|;|\{|&&|\|\||\?\?|===?|!==?|\+|-|return|throw|await|yield|case|new|delete|void|typeof|in|of|const|let|var)$/;
const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{", ">": "<" };

type NameToken = { text: string; name: "identifier" | "keyword" | false; typePosition: boolean; local?: boolean };

/**
 * Whether each token sits in a type: inside `<…>`, inside a bracket opened in a type or after an annotation's `:`, on
 * the right of `type X =`, or after any token that cannot start an expression (`:`, `|`, `=>`, `keyof`…).
 */
function typePositions(tokens: ReadonlyArray<{ kind: SyntaxKind; text: string }>): boolean[] {
  const open: Array<{ text: string; type: boolean }> = [];
  let alias: "none" | "named" | "value" = "none", previous = "";
  return tokens.map(({ kind, text }, index) => {
    const inType = (open.at(-1)?.type ?? false) || alias === "value";
    // A type keyword followed by an argument list is a contextual function name in these fragments.
    const typed = tokens[index + 1]?.text !== "(" && (inType || !VALUE_POSITION.test(previous));
    if (kind === SyntaxKind.TypeKeyword && /^(?:|export|declare)$/.test(previous)) alias = "named";
    else if (text === "=" && alias === "named" && open.length === 0) alias = "value";
    else if (text === ";" && open.length === 0) alias = "none";
    if (text === "<") open.push({ text, type: true });
    else if (text === "(" || text === "[" || text === "{") open.push({ text, type: inType || previous === ":" });
    else if (CLOSERS[text] !== undefined && open.some((bracket) => bracket.text === CLOSERS[text])) {
      while (open.pop()?.text !== CLOSERS[text]) { /* a stray `<` (a comparison) closes with its enclosing bracket */ }
    }
    previous = text;
    return typed;
  });
}

/**
 * A line's tokens with whether each spells a name. Contextual keywords (`type`, `symbol`, `from`, `get`, `async`…) are
 * legal binding names, so they count; reserved words (`return`, `throw`, `this`) never do. `wordTokens` is the gate
 * gardener's own word split, kept as it classifies repairs.
 */
function nameTokens(line: string, wordTokens: boolean): NameToken[] {
  if (wordTokens) {
    return (line.match(SOURCE_TOKEN) ?? []).map((text): NameToken => ({ text, name: WORD.test(text) ? "identifier" : false, typePosition: false }));
  }
  // A diff line can begin inside a template. Check the token before supplying a missing opener, since a regex
  // or string may contain a backtick followed by the same punctuation as a template tail.
  const backtick = line.indexOf("`");
  if (backtick !== -1 && /^[ \t]*[)\].,;}]/.test(line.slice(backtick + 1)) && lineValueSyntax(line) === undefined) {
    const tokens = [...scanSourceTokens(line)];
    if (tokens.some(({ start, unterminatedTemplate }) => start === backtick && unterminatedTemplate)) {
      let braces = 0;
      const closesInterpolation = tokens.some(({ kind, start }) => {
        if (start >= backtick) return false;
        if (kind === SyntaxKind.OpenBraceToken) braces++;
        return kind === SyntaxKind.CloseBraceToken && --braces < 0;
      });
      const closesCall = /^[^`]*`\s*[)\]}]+\s*(?:\.|\?\.)[\w$]/.test(line);
      if (closesInterpolation) line = "`${" + line;
      else if (closesCall || lineValueSyntax(line + "`") === undefined) line = "`" + line;
    }
  }
  // Resolve an assertion before scanning: otherwise the next slash may hide names inside a regex token.
  const needsAssertionContext = /!\s*\//.test(line);
  let values = needsAssertionContext ? lineValueSyntax(line) : undefined;
  const scanned = Array.from(scanSourceTokens(line, values));
  if (!needsAssertionContext && scanned.some(({ kind }) => TYPE_KEYWORDS.has(kind))) values = lineValueSyntax(line);
  const inferred = values === undefined ? typePositions(scanned) : undefined;
  return scanned.map((token, index) => classifyName(token, values, inferred?.[index] ?? false));
}

type SourceToken = { kind: SyntaxKind; text: string; start: number };

function classifyName({ kind, text, start }: SourceToken, values: string | undefined, inferredType: boolean): NameToken {
  const keyword = kind >= SyntaxKind.FirstContextualKeyword && kind <= SyntaxKind.LastContextualKeyword;
  const name = text.includes("\\") ? false : kind === SyntaxKind.Identifier ? "identifier" : keyword ? "keyword" : false;
  const typePosition = TYPE_KEYWORDS.has(kind) &&
    (values === undefined ? inferredType : values.slice(start, start + text.length).trim() === "");
  return { text, name, typePosition };
}

export interface IdentifierRenameOptions {
  /** Every changed token may be the same OLD → NEW: a line that spells OLD more than once. */
  repeated?: boolean;
  /** Split lines with the gate gardener's word tokenizer rather than the TypeScript scanner. */
  wordTokens?: boolean;
}

/**
 * The single-identifier token rule gate-gardener.ts exports as `pureIdentifierRename`. Its body lives in this leaf
 * module because fix.ts reaches it: an import of gate-gardener.ts from here joined it to the fix command's import
 * cycle, which the affected-suite reach ratchet refuses.
 *
 * A pair is a rename when the lines tokenize to the same length and every token that differs is one name OLD replaced
 * by one name NEXT. Swapping one keyword for another (`get` → `set`, `as` → `satisfies`) is syntax, and a type keyword
 * in a type position replaced by a named type is a type change; neither is a rename.
 */
export function identifierRename(before: string, after: string, { repeated = false, wordTokens = false }: IdentifierRenameOptions = {}): RenamePair | undefined {
  return renameTokenChange(nameTokens(before, wordTokens), nameTokens(after, wordTokens), repeated);
}

function renameTokenChange(oldTokens: readonly NameToken[], newTokens: readonly NameToken[], repeated: boolean): RenamePair | undefined {
  if (oldTokens.length !== newTokens.length) return undefined;
  const changed = oldTokens.flatMap((old, i) => old.text === newTokens[i]!.text ? [] : [{ old, next: newTokens[i]! }]);
  const first = changed[0];
  if (!first || (!repeated && changed.length > 1)) return undefined;
  const renamed = changed.every(({ old, next }) => old.text === first.old.text && next.text === first.next.text &&
    old.name !== false && next.name !== false && (old.name === "identifier" || next.name === "identifier") &&
    !old.typePosition && !next.typePosition);
  return renamed ? { old: first.old.text, next: first.next.text } : undefined;
}

export const CENSUS_RENAME_DODGE = "census-rename-dodge:";

const pairKey = ({ old, next }: RenamePair): string => `${old}\u0000${next}`;

type SourceHunk = RepairHunk & { file: string };
type CodeByPath = ReadonlyMap<string, ReadonlyMap<number, NameToken[]>>;
type ReadSource = (path: string) => Promise<string>;
type BindingRewrite = { file: string; old: string; next: string; before: string; after: string; line: number };

/** Only simple value bindings: an identifier/member chain, or shorthand members destructured from one. */
function addedBindings(tokens: readonly NameToken[]): Array<{ next: string; expression: string[] }> {
  const bindings: Array<{ next: string; expression: string[] }> = [];
  const isName = (token: NameToken | undefined) => token?.name !== undefined && token.name !== false && !token.typePosition;
  for (let i = 0; i < tokens.length; i++) {
    if (!/^(const|let|var)$/.test(tokens[i]!.text)) continue;
    let at = i + 1;
    const names: string[] = [];
    const destructure = tokens[at]?.text === "{";
    if (destructure) {
      at++;
      while (isName(tokens[at])) {
        names.push(tokens[at++]!.text);
        if (tokens[at]?.text !== ",") break;
        at++;
      }
      if (tokens[at++]?.text !== "}") continue;
    } else if (isName(tokens[at])) names.push(tokens[at++]!.text);
    if (names.length === 0 || tokens[at++]?.text !== "=" ||
      !(isName(tokens[at]) || /^(this|super)$/.test(tokens[at]?.text ?? ""))) continue;
    const expression = [tokens[at++]!.text];
    while (/^(\.|\?\.)$/.test(tokens[at]?.text ?? "") && (isName(tokens[at + 1]) || WORD.test(tokens[at + 1]?.text ?? ""))) {
      expression.push(tokens[at]!.text, tokens[at + 1]!.text);
      at += 2;
    }
    if (at < tokens.length && !/^[;,]$/.test(tokens[at]!.text)) continue;
    for (const next of names) bindings.push({ next, expression: destructure ? [...expression, ".", next] : expression });
  }
  return bindings;
}

const bindingKey = ({ file, old, next, before, after }: BindingRewrite): string => JSON.stringify([file, old, next, before, after]);

function bindingsInHunks(hunks: readonly SourceHunk[], before: CodeByPath, after: CodeByPath): BindingRewrite[] {
  const declarations = new Map<string, ReturnType<typeof addedBindings>>();
  for (const hunk of hunks) {
    const found = declarations.get(hunk.file) ?? [];
    for (const line of hunk.addedLines) found.push(...addedBindings(after.get(hunk.file)?.get(line) ?? []));
    declarations.set(hunk.file, found);
  }
  const rewrites = new Map<string, BindingRewrite>();
  for (const hunk of hunks) {
    for (const { next, expression } of declarations.get(hunk.file) ?? []) {
      for (const [index, line] of hunk.addedLines.entries()) {
        const tokens = after.get(hunk.file)?.get(line) ?? [];
        let replaced = false;
        const expanded = tokens.flatMap((token, i) => {
          if (token.name === false || token.text !== next || /^(\.|\?\.)$/.test(tokens[i - 1]?.text ?? "")) return [token.text];
          replaced = true;
          return expression;
        });
        if (!replaced) continue;
        for (const [removedIndex, removedLine] of hunk.removedLines.entries()) {
          const oldTokens = before.get(hunk.previousFile ?? hunk.file)?.get(removedLine) ?? [];
          if (oldTokens.length !== expanded.length || !oldTokens.every((token, i) => token.text === expanded[i])) continue;
          const rewrite = { file: hunk.file, old: expression.join(""), next, before: hunk.removed[removedIndex]!, after: hunk.added[index]!, line };
          if (rewrite.before !== rewrite.after) rewrites.set(bindingKey(rewrite), rewrite);
        }
      }
    }
  }
  return [...rewrites.values()];
}

function sourceHunks(diff: string, includeBindings = false): SourceHunk[] {
  // Use the identifier scanner on source code. Bare data values under src/ and scripts/ can look like names.
  return repairHunks(diff, (line) => /^\s*\*/.test(line) ? "" : line).filter((hunk): hunk is SourceHunk =>
    hunk.file !== undefined && /^(?:src|scripts)\/.*\.(?:[cm]?[jt]sx?|pyw?|(?:ba|z|k)?sh)$/i.test(hunk.file) &&
    (includeBindings || hunk.removed.length > 0) && hunk.added.length > 0);
}

export function renamePairs(diff: string): RenamePair[] {
  return pairsInHunks(sourceHunks(diff));
}

function pairsInHunks(
  hunks: readonly SourceHunk[], before?: CodeByPath, after?: CodeByPath, stillUses?: (file: string, name: string, local: boolean) => boolean,
): RenamePair[] {
  const pairs = new Map<string, { pair: RenamePair; hunks: SourceHunk[] }>();
  const codeNames = (lines: readonly string[], numbers: readonly number[], source?: ReadonlyMap<number, NameToken[]>) =>
    lines.map((line, i) => {
      const tokens = source?.get(numbers[i]!) ?? nameTokens(line, false);
      return { tokens, key: JSON.stringify(tokens.map(({ text }) => text)) };
    }).filter(({ tokens }) => tokens.length > 0);
  for (const hunk of hunks) {
    const unmatched = codeNames(hunk.added, hunk.addedLines, after?.get(hunk.file));
    const replaced = codeNames(hunk.removed, hunk.removedLines, before?.get(hunk.previousFile ?? hunk.file)).filter((before) => {
      const kept = unmatched.findIndex((after) => after.key === before.key);
      if (kept === -1) return true;
      unmatched.splice(kept, 1);
      return false;
    });
    for (const before of replaced) {
      let pair: RenamePair | undefined;
      // A round's line may spell OLD twice — `(deps.OLD ?? OLD)(x)` — and renaming both is still one rename.
      const at = unmatched.findIndex((after) => (pair = renameTokenChange(before.tokens, after.tokens, true)) !== undefined);
      if (!pair) continue;
      unmatched.splice(at, 1);
      const found = pairs.get(pairKey(pair)) ?? { pair, hunks: [] };
      found.hunks.push(hunk);
      pairs.set(pairKey(pair), found);
    }
  }
  return [...pairs.values()].map(({ pair, hunks: renamedIn }) => {
    // Every removed use of OLD must be function-local at base. With no base tree, none is known to be.
    const local = before !== undefined && renamedIn.every((hunk) =>
      [...before.get(hunk.previousFile ?? hunk.file)!.values()].flat()
        .every((token) => token.text !== pair.old || token.name === false || token.local === true));
    // With no tree after the round, OLD is not known to remain anywhere.
    const retained = stillUses !== undefined && renamedIn.every((hunk) => stillUses(hunk.file, pair.old, local));
    return {
      ...pair,
      ...(local ? { localTo: [...new Set(renamedIn.flatMap((hunk) => [hunk.previousFile ?? hunk.file, hunk.file]))] } : {}),
      ...(retained ? { retained } : {}),
    };
  });
}

type Scope = { parent?: Scope; inFunction: boolean; hoist?: Scope; names: Map<string, boolean> };

/**
 * Offsets of pure alias declarations and identifiers resolving to parameters or function-local const, let, var, catch
 * or loop bindings. Local offsets exclude property, member, shorthand, import, export, function and class names; a source
 * the parser cannot read answers none. TypeScript 7 ships no in-process parser, so acorn reads the type-stripped source.
 */
function sourceNameOffsets(path: string, source: string): { locals: Set<number>; aliases: Set<number> } {
  const offsets = { locals: new Set<number>(), aliases: new Set<number>() };
  if (!/\.[cm]?[jt]s$/i.test(path)) return offsets;
  const code = /ts$/i.test(path) ? valueSyntax(source) : source;
  if (code === undefined) return offsets;
  let program: Program;
  try {
    program = parse(code, { ecmaVersion: "latest", sourceType: /\.c[jt]s$/i.test(path) ? "script" : "module" });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return offsets; // Unread scope: every name in this file keeps the whole reader set.
  }
  const uses: Array<{ name: string; start: number; scope: Scope }> = [];
  const child = (parent: Scope, inFunction = parent.inFunction): Scope => ({ parent, inFunction, hoist: parent.hoist, names: new Map() });
  const bind = (pattern: Pattern, scope: Scope): void => {
    if (pattern.type === "Identifier") scope.names.set(pattern.name, scope.inFunction);
    else if (pattern.type === "ObjectPattern") {
      for (const property of pattern.properties) bind(property.type === "RestElement" ? property.argument : property.value, scope);
    } else if (pattern.type === "ArrayPattern") {
      for (const element of pattern.elements) if (element) bind(element, scope);
    } else if (pattern.type === "AssignmentPattern") bind(pattern.left, scope);
    else if (pattern.type === "RestElement") bind(pattern.argument, scope);
  };
  const visitChildren = (node: AnyNode, scope: Scope): void => {
    for (const value of Object.values(node).flat()) {
      if (typeof (value as { type?: unknown } | null)?.type === "string") visit(value as AnyNode, scope);
    }
  };
  const visit = (node: AnyNode, scope: Scope): void => {
    switch (node.type) {
      case "Identifier":
        uses.push({ name: node.name, start: node.start, scope });
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const own = child(scope, true);
        own.hoist = own;
        if (node.type !== "ArrowFunctionExpression" && node.id) {
          (node.type === "FunctionDeclaration" ? scope : own).names.set(node.id.name, false);
        }
        for (const param of node.params) {
          bind(param, own);
          visit(param, own);
        }
        visit(node.body, own);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        const own = child(scope);
        if (node.id) (node.type === "ClassDeclaration" ? scope : own).names.set(node.id.name, false);
        if (node.superClass) visit(node.superClass, own);
        visit(node.body, own);
        return;
      }
      case "VariableDeclaration":
        for (const { id, init } of node.declarations) {
          if (id.type === "Identifier" && init?.type === "Identifier") {
            offsets.aliases.add(id.start);
            offsets.aliases.add(init.start);
          }
          bind(id, node.kind === "var" ? scope.hoist! : scope);
          visit(id, scope);
          if (init) visit(init, scope);
        }
        return;
      case "CatchClause": {
        const own = child(scope);
        if (node.param) {
          bind(node.param, own);
          visit(node.param, own);
        }
        visit(node.body, own);
        return;
      }
      case "BlockStatement":
      case "StaticBlock":
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "SwitchStatement":
        visitChildren(node, child(scope));
        return;
      case "ImportDeclaration":
        for (const specifier of node.specifiers) scope.names.set(specifier.local.name, false);
        return;
      case "MemberExpression":
        visit(node.object, scope);
        if (node.computed) visit(node.property, scope);
        return;
      case "Property":
        // A shorthand spells a property name too, so only its default value is a use.
        if (node.shorthand) {
          if (node.value.type === "AssignmentPattern") visit(node.value.right, scope);
          return;
        }
        if (node.computed) visit(node.key, scope);
        visit(node.value, scope);
        return;
      case "MethodDefinition":
      case "PropertyDefinition":
        if (node.computed) visit(node.key, scope);
        if (node.value) visit(node.value, scope);
        return;
      case "LabeledStatement":
        visit(node.body, scope);
        return;
      case "BreakStatement":
      case "ContinueStatement":
      case "ExportSpecifier":
      case "ExportAllDeclaration":
      case "MetaProperty":
        return;
      default:
        visitChildren(node, scope);
    }
  };
  const top: Scope = { inFunction: false, names: new Map() };
  top.hoist = top;
  visit(program, top);
  // Resolve after the walk, so a hoisted declaration owns the uses written above it.
  for (const { name, start, scope } of uses) {
    let owner: Scope | undefined = scope;
    while (owner && !owner.names.has(name)) owner = owner.parent;
    if (owner?.names.get(name)) offsets.locals.add(start);
  }
  return offsets;
}

/** A token after which a name is declared, not used. */
const DECLARES = /^(?:const|let|var|function|class|interface|type|enum|namespace)$/;

/**
 * Whether a file still uses `old` in code. Declarations (including pure alias initializers), imports, comments, literals,
 * type keywords in types and contextual keywords used as syntax (`type Id =`, `} from "a"`, `get size()`) are not uses.
 * For a name that was not local, a parameter or function-local binding of the same spelling is another name.
 */
function usesInCode(path: string, source: string, old: string, local: boolean): boolean {
  const { tokens, values } = producerTokens(path, source);
  const { locals, aliases } = sourceNameOffsets(path, source);
  let importing = false;
  const inferred = values === undefined ? typePositions(tokens) : undefined;
  return tokens.some((token, i) => {
    const previous = tokens[i - 1]?.text ?? "";
    // `import(` and `import.meta` are expressions; any other import runs up to its module name.
    if (token.text === "import" && !/^[(.]$/.test(tokens[i + 1]?.text ?? "")) importing = true;
    else if (importing && /^["']/.test(token.text)) importing = false;
    if (token.text !== old || importing || aliases.has(token.start) || (!local && locals.has(token.start))) return false;
    if (DECLARES.test(previous) || (previous === "*" && tokens[i - 2]?.text === "function")) return false;
    const { name, typePosition } = classifyName(token, values, inferred?.[i] ?? false);
    if (name === false || typePosition) return false;
    return name === "identifier" ||
      (VALUE_POSITION.test(previous) && !/^[\w$"'`{*#]/.test(tokens[i + 1]?.text ?? ""));
  });
}

/** The gardener has no scope evidence for the old name, so same-spelled uses in any scope count. */
export function nameStillUsed(path: string, source: string, old: string): boolean {
  return usesInCode(path, source, old, true);
}

/** Project full-file tokens onto the changed Git lines. Portions of a multiline literal stay opaque. */
function namesOnLines(path: string, source: string, changed: ReadonlySet<number>, locals?: ReadonlySet<number>): Map<number, NameToken[]> {
  const { tokens, values } = producerTokens(path, source);
  const inferred = values === undefined ? typePositions(tokens) : undefined;
  const result = new Map<number, NameToken[]>();
  let start = 0, firstToken = 0;
  for (const [index, line] of source.split("\n").entries()) {
    const end = start + line.length;
    if (changed.has(index + 1)) {
      while (firstToken < tokens.length && tokens[firstToken]!.start + tokens[firstToken]!.text.length <= start) firstToken++;
      const onLine: NameToken[] = [];
      for (let i = firstToken; i < tokens.length && tokens[i]!.start < end; i++) {
        const token = tokens[i]!;
        const tokenEnd = token.start + token.text.length;
        const from = Math.max(token.start, start), to = Math.min(tokenEnd, end);
        if (from >= to) continue;
        onLine.push(from === token.start && to === tokenEnd
          ? { ...classifyName(token, values, inferred?.[i] ?? false), local: locals?.has(token.start) }
          : { text: source.slice(from, to), name: false, typePosition: false });
      }
      result.set(index + 1, onLine);
    }
    start = end + 1;
  }
  return result;
}

async function renamesInTrees(diff: string, readBefore: ReadSource, readAfter: ReadSource): Promise<{
  pairs: RenamePair[]; bindingRewrites: BindingRewrite[];
}> {
  const hunks = sourceHunks(diff, true);
  const before = new Map<string, Set<number>>(), after = new Map<string, Set<number>>();
  for (const hunk of hunks) {
    for (const [side, file, lines] of [
      [before, hunk.previousFile ?? hunk.file, hunk.removedLines], [after, hunk.file, hunk.addedLines],
    ] as const) {
      if (lines.length === 0) continue;
      const changed = side.get(file) ?? new Set<number>();
      for (const line of lines) changed.add(line);
      side.set(file, changed);
    }
  }
  // Read each changed source file once per side. Within a side, keep the Git reads sequential.
  const afterSources = new Map<string, string>();
  const load = async (side: typeof before, read: ReadSource, localsOf?: typeof sourceNameOffsets): Promise<CodeByPath> => {
    const result = new Map<string, Map<number, NameToken[]>>();
    for (const [file, lines] of side) {
      const source = await read(file);
      result.set(file, namesOnLines(file, source, lines, localsOf?.(file, source).locals));
    }
    return result;
  };
  // Only the base tree says what scope OLD had.
  const [oldCode, newCode] = await Promise.all([load(before, readBefore, sourceNameOffsets), load(after, async (file) => {
    const source = await readAfter(file);
    afterSources.set(file, source);
    return source;
  })]);
  const stillUses = (file: string, name: string, local: boolean) => usesInCode(file, afterSources.get(file)!, name, local);
  return { pairs: pairsInHunks(hunks, oldCode, newCode, stillUses), bindingRewrites: bindingsInHunks(hunks, oldCode, newCode) };
}

interface RenameDodgeInput {
  pairs: readonly RenamePair[];
  bindingRewrites?: readonly BindingRewrite[];
  changedPaths: ReadonlySet<string>;
  listReaders(old: string): readonly string[] | Promise<readonly string[]>;
  readFile(path: string): string | Promise<string>;
}

const LITERAL_KINDS = new Set([
  SyntaxKind.RegularExpressionLiteral, SyntaxKind.StringLiteral, SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead, SyntaxKind.TemplateMiddle, SyntaxKind.TemplateTail,
]);
const NAME_CHAR = /[\p{ID_Continue}$\u200c\u200d]/u;

/**
 * Whether `old` at `at` in a literal's text is that whole name: no name character on either side, except a backslash
 * escape such as `\b` before it, which a regex or a regex source string spells ahead of the name.
 */
function wholeNameAt(text: string, at: number, old: string): boolean {
  const before = text[at - 1], after = text[at + old.length];
  const starts = before === undefined || !NAME_CHAR.test(before) || (text[at - 2] === "\\" && /[A-Za-z]/.test(before));
  return starts && (after === undefined || !NAME_CHAR.test(after));
}

type ReaderLiteral = { text: string; start: number; kind?: SyntaxKind };

const SHELL_PATH = /\.(?:ba|z|k)?sh$/i;
const SHELL_BACKTICK = String.fromCharCode(96);
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac", "function", "select", "time"]);
type ShellHere = { marker: string; stripTabs: boolean; expand: boolean };

/** Shell owns its lexical boundaries. A glob is ordinary code, and heredoc payload cannot change quote state. */
function shellSourceTokens(source: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const name = /[A-Za-z_]\w*/y;
  const redirect = /<<(-?)[ \t]*(?:'([^'\r\n]*)'|"([^"\r\n]*)"|(\\?)([\w.-]+))/y;
  let at = 0;

  function emit(start: number, kind = SyntaxKind.Unknown): void {
    if (start < at) tokens.push({ start, kind, text: source.slice(start, at) });
  }

  function takeName(variable: boolean): boolean {
    name.lastIndex = at;
    const match = name.exec(source);
    if (!match) return false;
    const start = at;
    at = name.lastIndex;
    emit(start, !variable && SHELL_KEYWORDS.has(match[0]) ? SyntaxKind.Unknown : SyntaxKind.Identifier);
    return true;
  }

  function takeExpansion(): boolean {
    const start = at;
    const opening = source[at] === SHELL_BACKTICK ? SHELL_BACKTICK
      : source.startsWith("$((", at) ? "$((" : source.slice(at, at + 2);
    const close = opening === "$((" ? "))" : opening === "$(" ? ")" : opening === "${" ? "}"
      : opening === SHELL_BACKTICK ? SHELL_BACKTICK : undefined;
    if (close !== undefined) {
      at += opening.length;
      emit(start);
      scanCode(close);
      return true;
    }
    if (source[at] !== "$" || !/^[A-Za-z_0-9#?*$!@-]$/.test(source[at + 1] ?? "")) return false;
    at++;
    emit(start);
    if (!takeName(true)) {
      const parameter = at++;
      emit(parameter);
    }
    return true;
  }

  function scanLiteral(limit: number, closing?: string): void {
    let start = at;
    if (closing !== undefined) at++;
    while (at < limit) {
      const char = source[at];
      if (char === closing) { at++; break; }
      if (closing !== "'" && char === "\\") { at = Math.min(at + 2, limit); continue; }
      if (closing !== "'" && (char === "$" || char === SHELL_BACKTICK)) {
        const previous = at;
        const first = tokens.length;
        if (takeExpansion()) {
          if (start < previous) tokens.splice(first, 0, {
            start, kind: SyntaxKind.StringLiteral, text: source.slice(start, previous),
          });
          start = at;
          continue;
        }
      }
      at++;
    }
    emit(start, SyntaxKind.StringLiteral);
  }

  function scanHere({ marker, stripTabs, expand }: ShellHere): void {
    const start = at;
    let bodyEnd = at, after = at;
    while (bodyEnd < source.length) {
      const newline = source.indexOf("\n", bodyEnd);
      after = newline < 0 ? source.length : newline + 1;
      const line = source.slice(bodyEnd, after).replace(/\r?\n$/, "");
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === marker) break;
      bodyEnd = after;
    }
    if (expand) scanLiteral(bodyEnd);
    else {
      at = bodyEnd;
      emit(start, SyntaxKind.StringLiteral);
    }
    at = after;
  }

  function scanCode(end?: string): void {
    const pending: ShellHere[] = [];
    let wordStart = true;
    while (at < source.length) {
      const char = source[at]!;
      const start = at;
      if (end !== undefined && source.startsWith(end, at)) {
        at += end.length;
        emit(start);
        return;
      }
      if (char === "#" && wordStart && end !== "}" && end !== "))") {
        const newline = source.indexOf("\n", at);
        at = newline < 0 ? source.length : newline;
        continue;
      }
      if (/\s/.test(char)) {
        at++;
        wordStart = true;
        if (char === "\n") for (const here of pending.splice(0)) scanHere(here);
        continue;
      }
      if (char === "'" || char === '"') scanLiteral(source.length, char);
      else if (char === "\\") {
        at = Math.min(at + 2, source.length);
        if (source[start + 1] === "\n") continue;
        emit(start);
      } else if ((char === "$" || char === SHELL_BACKTICK) && takeExpansion()) {
        // The expansion supplies its own code and literal spans.
      } else if (char === "(" && end !== "}") {
        const arithmetic = source.startsWith("((", at);
        at += arithmetic ? 2 : 1;
        emit(start);
        scanCode(arithmetic ? "))" : ")");
      } else if (char === "<" && end !== "))" && source.startsWith("<<", at)) {
        redirect.lastIndex = at;
        const match = redirect.exec(source);
        if (match) {
          const [, tabs, single, double, backslash, bare] = match;
          pending.push({ marker: single ?? double ?? bare!, stripTabs: tabs === "-", expand: backslash === "" });
          at = redirect.lastIndex;
        } else at += source.startsWith("<<<", at) ? 3 : 2;
        emit(start);
      } else if (!takeName(false)) {
        at++;
        emit(start);
      }
      wordStart = at === start + 1 && /[;|&()<>]/.test(char);
    }
  }

  scanCode();
  return tokens;
}

// In Python a hash starts a comment outside quotes, including triple-quoted strings across lines.
const PYTHON_SOURCE_TOKEN = /(?<comment>#[^\r\n]*)|(?<literal>"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*')/g;

function* pythonReaderLiterals(source: string): Generator<ReaderLiteral> {
  for (const match of source.matchAll(PYTHON_SOURCE_TOKEN)) {
    if (match.groups?.literal !== undefined) yield { text: match[0], start: match.index };
  }
}

function producerTokens(path: string, source: string): { tokens: SourceToken[]; values: string | undefined } {
  if (SHELL_PATH.test(path)) return { tokens: shellSourceTokens(source), values: source };
  const literals: SourceToken[] = [];
  // Remove Python comments and save quoted tokens as opaque data, preserving offsets for the line projection.
  const code = /\.pyw?$/i.test(path) ? source.replace(PYTHON_SOURCE_TOKEN, (text, _comment, literal, start) => {
    if (literal !== undefined) literals.push({ text, start, kind: SyntaxKind.StringLiteral });
    return text.replace(/[^\r\n]/g, " ");
  }) : source;
  const values = /\.[cm]?tsx?$/i.test(path) ? valueSyntax(code) : code;
  return { tokens: [...scanSourceTokens(code, values), ...literals].sort((a, b) => a.start - b.start), values };
}

function shellReaderLiterals(source: string): ReaderLiteral[] {
  return shellSourceTokens(source).filter(({ kind }) => kind === SyntaxKind.StringLiteral);
}

/** Reader locations use the source language's comment and string boundaries. */
function* readerLiterals(path: string, source: string): Generator<ReaderLiteral> {
  if (/\.ya?ml$/i.test(path)) {
    for (const document of new Parser().parse(source)) {
      if (document.type !== "document") continue;
      const literals: ReaderLiteral[] = [];
      CST.visit(document, ({ key, value }) => {
        for (const token of [key, value]) {
          if (token?.type === "single-quoted-scalar" || token?.type === "double-quoted-scalar") {
            literals.push({ text: token.source, start: token.offset });
          } else if (token?.type === "scalar" || token?.type === "block-scalar") {
            // A shell pattern can be embedded in a plain or block YAML value, for example a run step.
            const header = "props" in token ? token.props : [];
            const start = token.offset + header.reduce((size, prop) =>
              size + ("source" in prop ? prop.source.length : 0), 0);
            for (const literal of shellReaderLiterals(token.source)) {
              literals.push({ text: literal.text, start: start + literal.start });
            }
          }
        }
      });
      yield* literals;
    }
    return;
  }
  if (SHELL_PATH.test(path)) {
    yield* shellReaderLiterals(source);
    return;
  }
  if (/\.pyw?$/i.test(path)) {
    yield* pythonReaderLiterals(source);
    return;
  }
  const values = /\.[cm]?tsx?$/i.test(path) && /!\s*\//.test(source) ? valueSyntax(source) : undefined;
  for (const token of scanSourceTokens(source, values)) {
    if (LITERAL_KINDS.has(token.kind)) yield token;
  }
}

function literalLines(path: string, source: string, old: string): number[] {
  const lines = new Set<number>();
  for (const { text, start } of readerLiterals(path, source)) {
    for (let offset = text.indexOf(old); offset !== -1; offset = text.indexOf(old, offset + 1)) {
      if (!wholeNameAt(text, offset, old)) continue;
      lines.add(source.slice(0, start + offset).split(/\r\n|[\n\r\u2028\u2029]/).length);
      break;
    }
  }
  return [...lines];
}

const escapeRegex = (text: string): string => text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");

/**
 * Whether a literal names one of these files: by repo path with or without its extension, or by file stem
 * (`./a.js`, `"a.js"`, `./a`). A regex literal's `\/` and `\.` read as `/` and `.`.
 */
function namesAnyPath(source: string, repoPaths: readonly string[]): boolean {
  const text = source.replace(/\\+(?=[./])/g, "");
  return repoPaths.some((path) => {
    const bare = path.replace(/\.[^./]+$/, "");
    const stem = escapeRegex(bare.slice(bare.lastIndexOf("/") + 1));
    return new RegExp(`${escapeRegex(bare)}(?![\\w$-])|(?<![\\w$.-])${stem}\\.[cm]?[jt]sx?(?![\\w$])|/${stem}(?=["'\`])`).test(text);
  });
}

/** Only the source literal of a module declaration/expression is a specifier; other arguments stay text. */
function moduleSpecifierOffsets(path: string, source: string): Set<number> {
  const values = /\.[cm]?tsx?$/i.test(path) && /!\s*\//.test(source) ? valueSyntax(source) : undefined;
  const tokens = [...scanSourceTokens(source, values)];
  const offsets = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== SyntaxKind.ImportKeyword && token.kind !== SyntaxKind.ExportKeyword) continue;
    if (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") continue;
    const next = tokens[i + 1];
    if (token.kind === SyntaxKind.ImportKeyword && next?.kind === SyntaxKind.StringLiteral) {
      offsets.add(next.start);
    } else if (token.kind === SyntaxKind.ImportKeyword && next?.text === "(") {
      let end = i + 2, parentheses = 0;
      while (tokens[end]?.text === "(") { parentheses++; end++; }
      const argument = tokens[end];
      const parts: number[] = [];
      if (argument?.kind === SyntaxKind.StringLiteral || argument?.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
        parts.push(argument.start);
      } else if (argument?.kind === SyntaxKind.TemplateHead) {
        let depth = 0;
        for (; end < tokens.length; end++) {
          const part = tokens[end]!;
          if (part.kind === SyntaxKind.TemplateHead) depth++;
          if (depth === 1 && [SyntaxKind.TemplateHead, SyntaxKind.TemplateMiddle, SyntaxKind.TemplateTail].includes(part.kind)) parts.push(part.start);
          if (part.kind === SyntaxKind.TemplateTail && --depth === 0) break;
        }
      }
      while (parentheses > 0 && tokens[end + 1]?.text === ")") { parentheses--; end++; }
      if (parentheses === 0 && /^(?:\)|,)$/.test(tokens[end + 1]?.text ?? "")) {
        for (const start of parts) offsets.add(start);
      }
    } else if (next && (token.kind === SyntaxKind.ImportKeyword && next.text !== "." ||
        token.kind === SyntaxKind.ExportKeyword && /^(?:\{|\*|type)$/.test(next.text))) {
      for (let j = i + 1; j < tokens.length; j++) {
        const part = tokens[j]!;
        if (part.text === ";" || part.kind === SyntaxKind.ImportKeyword || part.kind === SyntaxKind.ExportKeyword) break;
        if (part.text === "from" && tokens[j + 1]?.kind === SyntaxKind.StringLiteral) {
          offsets.add(tokens[j + 1]!.start);
          break;
        }
      }
    }
  }
  return offsets;
}

function readerNamesPath(path: string, source: string, repoPaths: readonly string[]): boolean {
  for (const line of source.split("\n")) {
    const declaration = /^\s*(?:\/\/|\/\*+|\*|#)\s*@source-text-subject\s*[:—-]?\s*(.*)$/.exec(line)?.[1];
    if (declaration === undefined) continue;
    for (const token of declaration.split(/\s+/)) {
      const subject = token.replace(/[,;]$/, "");
      if (!/^(?:src|scripts)\//.test(subject)) break;
      if (repoPaths.some((file) => matchesGlob(file, subject) || subject.endsWith("/") && file.startsWith(subject))) return true;
    }
  }
  const specifiers = /\.[cm]?[jt]sx?$/i.test(path) ? moduleSpecifierOffsets(path, source) : new Set<number>();
  for (const literal of readerLiterals(path, source)) {
    if (!specifiers.has(literal.start) && namesAnyPath(literal.text, repoPaths)) return true;
  }
  return false;
}

/**
 * Whether `old` → `next` is a swap a census prescribes and the round's tree still exports both functions in the
 * declaring module, so every unchanged reader of `old` still reads its definition.
 */
async function remedySwapStands(old: string, next: string, readFile: RenameDodgeInput["readFile"]): Promise<boolean> {
  const swap = declaredRemedySwap(old, next);
  if (!swap) return false;
  let source: string;
  try { source = await readFile(swap.definedIn); }
  catch (error) { return false; /* An unreadable module cannot show the definitions still stand, so the refusal keeps. */ }
  return [swap.from, swap.to].every((name) => new RegExp(`^export (?:async )?function ${escapeRegex(name)}\\(`, "m").test(source));
}

export async function renameDodgeRefusal({ pairs, bindingRewrites = [], changedPaths, readFile, listReaders }: RenameDodgeInput): Promise<string | undefined> {
  const locations = new Map<string, Array<{ at: string; source: string; path: string }>>();
  const refusals: string[] = [];
  for (const { old, next, localTo, retained } of pairs) {
    // A swap that leaves OLD in use in each file it touched removed no name from them, so it is not a rename.
    if (retained) continue;
    let readers = locations.get(old);
    if (!readers) {
      readers = [];
      for (const path of await listReaders(old)) {
        if (changedPaths.has(path) || !/^(test|scripts)\//.test(path)) continue;
        let source: string;
        try { source = await readFile(path); }
        catch (error) { continue; /* An unreadable reader cannot supply evidence for this refusal. */ }
        for (const line of literalLines(path, source, old)) readers.push({ at: `${path}:${line}`, source, path });
      }
      locations.set(old, readers);
    }
    // A module specifier reaches exports, while a text path or subject marker can reach function locals.
    const reaching = localTo ? readers.filter(({ path, source }) => readerNamesPath(path, source, localTo)) : readers;
    if (reaching.length > 0 && !await remedySwapStands(old, next, readFile)) {
      refusals.push(`${old} → ${next} leaves an unchanged reader at ${reaching.map(({ at }) => at).join(", ")}`);
    }
  }
  for (const rewrite of bindingRewrites) {
    const names = rewrite.old.split(/\??\./);
    const readers = new Set<string>();
    for (const name of names) for (const path of await listReaders(name)) readers.add(path);
    for (const path of readers) {
      if (changedPaths.has(path) || !/^(test|scripts)\//.test(path)) continue;
      try {
        const source = await readFile(path);
        if (!readerNamesPath(path, source, [rewrite.file])) continue;
        for (const token of readerLiterals(path, source)) {
          if (token.kind !== SyntaxKind.RegularExpressionLiteral) continue;
          const end = token.text.lastIndexOf("/");
          const pattern = token.text.slice(1, end);
          if (!names.some((name) => [...pattern.matchAll(new RegExp(escapeRegex(name), "g"))]
            .some((match) => wholeNameAt(pattern, match.index, name)))) continue;
          let regex: RegExp;
          try { regex = new RegExp(pattern, token.text.slice(end + 1)); }
          catch (error) { continue; /* Invalid literals supply no executable census pattern. */ }
          if (!regex.test(rewrite.before)) continue;
          regex.lastIndex = 0;
          if (regex.test(rewrite.after)) continue;
          const line = source.slice(0, token.start).split(/\r\n|[\n\r\u2028\u2029]/).length;
          refusals.push(`${rewrite.old} → ${rewrite.next} leaves an unchanged reader at ${path}:${line}; rewritten ${rewrite.file}:${rewrite.line}: ${rewrite.after.trim()}`);
        }
      } catch (error) {
        // A reader that disappeared or cannot be scanned supplies no evidence; keep judging the others.
        continue;
      }
    }
  }
  return refusals.length === 0 ? undefined : `${CENSUS_RENAME_DODGE} ${refusals.join("; ")}`;
}

/**
 * The extended regex `git grep` prefilters readers with: `old` as a whole name on a line, or after a backslash escape.
 * It is never narrower than {@link wholeNameAt}, so a short name reads only the files that may spell it whole.
 */
function wholeNamePattern(old: string): string {
  return `(^|[^A-Za-z0-9_$]|\\\\[A-Za-z])${escapeRegex(old)}($|[^A-Za-z0-9_$])`;
}

type Git = (args: string[], input?: string) => Promise<string>;
const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--color=never", "--src-prefix=a/", "--dst-prefix=b/"];

/** The commit `rev` names, or undefined when it names none: `cat-file` reports a missing name and still exits 0. */
async function commitAt(git: Git, rev: string): Promise<string | undefined> {
  const answer = /^([0-9a-f]{40}|[0-9a-f]{64}) commit$/m.exec(await git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${rev}\n`));
  return answer?.[1];
}

/**
 * The sides a round merged in. A merge-conflict round starts its merge before the round's own start is read, and a
 * worker may merge for itself, so a diff from that start also carries everything main brought in. Each side is the
 * pending MERGE_HEAD or another parent of a merge commit the round made; what it brought is the diff from its merge
 * base with the round's start.
 */
async function mergedInSides(git: Git, base: string): Promise<string[]> {
  const sides: string[] = [];
  const pending = await commitAt(git, "MERGE_HEAD");
  if (pending) sides.push(pending);
  for (const line of (await git(["rev-list", "--merges", "--parents", `${base}..HEAD`])).split("\n")) {
    sides.push(...line.trim().split(/\s+/).slice(2));
  }
  return [...new Set(sides.filter(Boolean))];
}

const paths = (out: string): string[] => out.split("\0").filter(Boolean);

export async function readRenameDodgeRound(worktree: string, base: string, head?: "HEAD"): Promise<RenameDodgeInput | undefined> {
  // `roundStartSha` is captured from `rev-parse HEAD` in production. Some older rung fixtures
  // supply symbolic labels (for example `head-a`) instead; they cannot name a tree to diff.
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) return undefined;
  const git: Git = (args, input) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26, ...(input === undefined ? {} : { input }) });
  const revision = head === undefined ? [base] : [base, head];
  const readTree = (ref: string, path: string) => git(["show", `${ref}:${path}`]);
  const readAfter = (path: string) => head ? readTree(head, path) : readTextFile(join(worktree, path), "utf8");
  let pairs: RenamePair[];
  let bindingRewrites: BindingRewrite[];
  try {
    const diff = await git([...DIFF, ...revision, "--", "src/", "scripts/"]);
    ({ pairs, bindingRewrites } = await renamesInTrees(diff, (path) => readTree(base, path), readAfter));
  } catch (error) {
    // A worktree that became unreadable during a worker run is handled by the existing scope and
    // push guards. This check has no tree to inspect in that case.
    if (error instanceof WorktreePointerRefusedError) return undefined;
    throw error;
  }
  if (pairs.length === 0 && bindingRewrites.length === 0) return undefined;
  const sides = await mergedInSides(git, base);
  const merged = new Set<string>();
  const mergedBindings = new Set<string>();
  for (const side of sides) {
    const diff = await git([...DIFF, `${base}...${side}`, "--", "src/", "scripts/"]);
    let mergeBase: string | undefined;
    const inherited = await renamesInTrees(diff, async (path) => {
      mergeBase ??= (await git(["merge-base", base, side])).trim();
      return readTree(mergeBase, path);
    }, (path) => readTree(side, path));
    for (const pair of inherited.pairs) merged.add(pairKey(pair));
    for (const binding of inherited.bindingRewrites) mergedBindings.add(bindingKey(binding));
  }
  pairs = pairs.filter((pair) => !merged.has(pairKey(pair)));
  bindingRewrites = bindingRewrites.filter((binding) => !mergedBindings.has(bindingKey(binding)));
  if (pairs.length === 0 && bindingRewrites.length === 0) return undefined;
  const tree = head === undefined ? [] : [head];
  const changedPaths = new Set(paths(await git(["diff", "--name-only", "--no-renames", "-z", ...revision, "--", "test/", "scripts/"])));
  // A reader a merged side edited and the round left as that side has it is main's change, not the round's.
  for (const side of sides) {
    const brought = paths(await git(["diff", "--name-only", "--no-renames", "-z", `${base}...${side}`, "--", "test/", "scripts/"]))
      .filter((path) => changedPaths.has(path));
    if (brought.length === 0) continue;
    const edited = new Set(paths(await git(["diff", "--name-only", "--no-renames", "-z", side, ...tree, "--", ...brought])));
    for (const path of brought) if (!edited.has(path)) changedPaths.delete(path);
  }
  return {
    pairs,
    bindingRewrites,
    changedPaths,
    async listReaders(old) {
      try {
        const matches = await git(["grep", "-E", "-l", "-I", "-z", "-e", wholeNamePattern(old), ...(head ? [head] : []), "--", "test/", "scripts/"]);
        return matches.split("\0").filter(Boolean).map((path) => head ? path.slice(head.length + 1) : path);
      } catch (error) {
        if ((error as { code?: unknown }).code === 1) return [];
        throw error;
      }
    },
    // The reader as the round's tree holds it: the committed head, or the worktree file.
    readFile: readAfter,
  };
}
