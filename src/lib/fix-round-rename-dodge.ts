import { readFile as readTextFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { tokenizer, tokTypes } from "acorn";
import { createScanner, SyntaxKind } from "typescript/unstable/ast";
import { CST, Parser } from "yaml";
import { hostWorktreeGitAsync, WorktreePointerRefusedError } from "./worktree-git.js";

type RenamePair = { old: string; next: string };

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
function valueSyntax(source: string): string | undefined {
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

type NameToken = { text: string; name: "identifier" | "keyword" | false; typePosition: boolean };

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

function sourceHunks(diff: string): SourceHunk[] {
  // Use the identifier scanner on source code. Bare data values under src/ and scripts/ can look like names.
  return repairHunks(diff, (line) => /^\s*\*/.test(line) ? "" : line).filter((hunk): hunk is SourceHunk =>
    hunk.file !== undefined && /^(?:src|scripts)\/.*\.(?:[cm]?[jt]sx?|pyw?|(?:ba|z|k)?sh)$/i.test(hunk.file) &&
    hunk.removed.length > 0 && hunk.added.length > 0);
}

export function renamePairs(diff: string): RenamePair[] {
  return pairsInHunks(sourceHunks(diff));
}

function pairsInHunks(hunks: readonly SourceHunk[], before?: CodeByPath, after?: CodeByPath): RenamePair[] {
  const pairs = new Map<string, RenamePair>();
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
      pairs.set(pairKey(pair), pair);
    }
  }
  return [...pairs.values()];
}

/** Project full-file tokens onto the changed Git lines. Portions of a multiline literal stay opaque. */
function namesOnLines(path: string, source: string, changed: ReadonlySet<number>): Map<number, NameToken[]> {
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
          ? classifyName(token, values, inferred?.[i] ?? false)
          : { text: source.slice(from, to), name: false, typePosition: false });
      }
      result.set(index + 1, onLine);
    }
    start = end + 1;
  }
  return result;
}

async function renamePairsInTrees(diff: string, readBefore: ReadSource, readAfter: ReadSource): Promise<RenamePair[]> {
  const hunks = sourceHunks(diff);
  const before = new Map<string, Set<number>>(), after = new Map<string, Set<number>>();
  for (const hunk of hunks) {
    for (const [side, file, lines] of [
      [before, hunk.previousFile ?? hunk.file, hunk.removedLines], [after, hunk.file, hunk.addedLines],
    ] as const) {
      const changed = side.get(file) ?? new Set<number>();
      for (const line of lines) changed.add(line);
      side.set(file, changed);
    }
  }
  // Read each changed source file once per side. Within a side, keep the Git reads sequential.
  const load = async (side: typeof before, read: ReadSource): Promise<CodeByPath> => {
    const result = new Map<string, Map<number, NameToken[]>>();
    for (const [file, lines] of side) result.set(file, namesOnLines(file, await read(file), lines));
    return result;
  };
  const [oldCode, newCode] = await Promise.all([load(before, readBefore), load(after, readAfter)]);
  return pairsInHunks(hunks, oldCode, newCode);
}

interface RenameDodgeInput {
  pairs: readonly RenamePair[];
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

type ReaderLiteral = { text: string; start: number };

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

export async function renameDodgeRefusal({ pairs, changedPaths, readFile, listReaders }: RenameDodgeInput): Promise<string | undefined> {
  const locations = new Map<string, string[]>();
  const refusals: string[] = [];
  for (const { old, next } of pairs) {
    let readers = locations.get(old);
    if (!readers) {
      readers = [];
      for (const path of await listReaders(old)) {
        if (changedPaths.has(path) || !/^(test|scripts)\//.test(path)) continue;
        for (const line of literalLines(path, await readFile(path), old)) readers.push(`${path}:${line}`);
      }
      locations.set(old, readers);
    }
    if (readers.length > 0) refusals.push(`${old} → ${next} leaves an unchanged reader at ${readers.join(", ")}`);
  }
  return refusals.length === 0 ? undefined : `${CENSUS_RENAME_DODGE} ${refusals.join("; ")}`;
}

/**
 * The extended regex `git grep` prefilters readers with: `old` as a whole name on a line, or after a backslash escape.
 * It is never narrower than {@link wholeNameAt}, so a short name reads only the files that may spell it whole.
 */
function wholeNamePattern(old: string): string {
  return `(^|[^A-Za-z0-9_$]|\\\\[A-Za-z])${old.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&")}($|[^A-Za-z0-9_$])`;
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
  try {
    const diff = await git([...DIFF, ...revision, "--", "src/", "scripts/"]);
    pairs = await renamePairsInTrees(diff, (path) => readTree(base, path), readAfter);
  } catch (error) {
    // A worktree that became unreadable during a worker run is handled by the existing scope and
    // push guards. This check has no tree to inspect in that case.
    if (error instanceof WorktreePointerRefusedError) return undefined;
    throw error;
  }
  if (pairs.length === 0) return undefined;
  const sides = await mergedInSides(git, base);
  const merged = new Set<string>();
  for (const side of sides) {
    const diff = await git([...DIFF, `${base}...${side}`, "--", "src/", "scripts/"]);
    let mergeBase: string | undefined;
    const inherited = await renamePairsInTrees(diff, async (path) => {
      mergeBase ??= (await git(["merge-base", base, side])).trim();
      return readTree(mergeBase, path);
    }, (path) => readTree(side, path));
    for (const pair of inherited) merged.add(pairKey(pair));
  }
  pairs = pairs.filter((pair) => !merged.has(pairKey(pair)));
  if (pairs.length === 0) return undefined;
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
