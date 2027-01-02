/**
 * W1-T15553: a fix round never removes or changes an `assert.*` statement that origin/main's copy of a test file holds.
 *
 * OBSERVED 2026-12-01 on #21343: a fleet fix round (c59c37749) rewrote main's
 * `assert.equal(dispositions(f.ledgerPath).length, 1, "rotation retains the legacy acted row")` to `length, 2`, so the
 * test agreed with the defect instead of catching it. A round that edits a main-held assertion changes what main
 * proves, and a fix round cannot decide that. This leaf reads the round's own diff and names every such assertion.
 *
 * INVARIANT assertion-drop-refused: a round whose tree no longer holds an assertion statement that both its start and
 * origin/main hold in a test file never commits or pushes; the refusal names the file and the statement.
 * INVARIANT new-assertions-land: a round that only adds assertions, edits a test the PR itself added, or merges main
 * where main changed the statement, lands exactly as before.
 * EXEMPT: the PR's own acceptance-proof tests ({@link proofHeldAssertions}). The reviewer judges those proofs every
 * round, and a fix round may sharpen them (W1-T15206); every other main-held assertion, such as #21343's, stays refused.
 * EXEMPT (W1-T17631, operator approved 2026-12-21): an assertion in a file a task's `replaces_pinned` entry names, when the
 * statement holds that entry's value as a whole token ({@link replacedPinHeld}). The task's contract says that pinned
 * value is replaced (#23016: "the derived user.slice weight replaces the literal 30 these suites pin"). An amendment that
 * only adds a file to `files:` declares no entry, so its assertions stay refused.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { tokenizer, tokTypes } from "acorn";
import { valueSyntax } from "./fix-round-rename-dodge.js";
import { sameTestFile } from "./test-path-resolver.js";
import { hostWorktreeGitAsync, WorktreePointerRefusedError } from "./worktree-git.js";

export const ASSERTION_DROP = "fix-round-assertion-drop:";

/** A test file this guard reads: `*.test.<ext>` anywhere in the tree. */
export const ASSERTION_TEST_FILE = /\.test\.(?:[cm]?[jt]s|tsx)$/;

const MAX_STATEMENT_LINES = 40;
const ASSERT_START = /(?:^|[^\w$.])assert(?:\.[A-Za-z]+)*\s*\(/;

/** The paren depth a line leaves, ignoring parentheses inside string and template literals. It reads one line at a time,
 *  so a quote or parenthesis inside a regex literal misleads it; {@link sourceLines} uses it only where tokens cannot say. */
function parenDelta(line: string): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote !== undefined) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === "\"" || ch === "'" || ch === "`") quote = ch;
    else if (ch === "/" && line[i + 1] === "/") break;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
  }
  return depth;
}

interface SourceLines {
  lines: string[];
  /** The last line of the call that opens at `line`, `column`: where its line's parentheses close, at most `span` lines on. */
  callEnd: (line: number, column: number, span?: number) => number;
}

/**
 * W1-T17090: `text` as lines, with each call's last line read from its tokens, so a parenthesis or a quote inside a regex
 * literal, a comment or a template never moves it. A call inside a string or template is not code, so it is read line by
 * line as before, but never into the line of the next code parenthesis. A text the tokenizer refuses is read as before.
 */
function sourceLines(text: string): SourceLines {
  const lines = text.split("\n");
  const offsets: number[] = [0];
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length + 1);
  const parens = codeParens(text);
  const callEnd = (line: number, column: number, span = lines.length): number => {
    const start = offsets[line]! + column;
    let last = Math.min(lines.length, line + span) - 1;
    const isCode = parens?.has(lines[line]!.indexOf("(", column) + offsets[line]!) === true;
    const nextCode = parens === undefined || isCode ? undefined : [...parens.keys()].find((offset) => offset > start);
    if (nextCode !== undefined) while (last > line && offsets[last]! + lines[last]!.length >= nextCode) last--;
    const delta = (at: number): number => {
      if (!isCode) return parenDelta(at === line ? lines[at]!.slice(column) : lines[at]!);
      let depth = 0;
      for (let offset = at === line ? start : offsets[at]!; offset < offsets[at + 1]!; offset++) depth += parens!.get(offset) ?? 0;
      return depth;
    };
    let end = line;
    for (let depth = delta(line); depth > 0 && end < last;) depth += delta(++end);
    return end;
  };
  return { lines, callEnd };
}

/** The offset of every parenthesis that is code, +1 to open and -1 to close; undefined when `text` cannot be tokenized. */
function codeParens(text: string): Map<number, 1 | -1> | undefined {
  const source = valueSyntax(text);
  if (source === undefined) return undefined;
  const parens = new Map<number, 1 | -1>();
  try {
    for (const token of tokenizer(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true })) {
      if (token.type === tokTypes.parenL) parens.set(token.start, 1);
      else if (token.type === tokTypes.parenR) parens.set(token.start, -1);
    }
    return parens;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined; // deliberate: a text acorn refuses is read line by line
  }
}

function readAssertions({ lines, callEnd }: SourceLines): { line: number; statement: string }[] {
  const read: { line: number; statement: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = ASSERT_START.exec(lines[i]!);
    if (!match) continue;
    const line = i, column = match.index + match[0].indexOf("assert");
    i = callEnd(line, column, MAX_STATEMENT_LINES);
    const parts = [lines[line]!.slice(column), ...lines.slice(line + 1, i + 1)].map((part) => part.trim());
    read.push({ line, statement: parts.join(" ").replace(/\s+/g, " ") });
  }
  return read;
}

/**
 * Every assertion statement in `text`, whitespace-collapsed: a line that calls `assert(` or `assert.<name>(` begins
 * one, and it runs on until its parentheses close, so an argument on a continuation line belongs to its statement.
 */
export function assertionStatements(text: string): Set<string> {
  return new Set(readAssertions(sourceLines(text)).map(({ statement }) => statement));
}

/** One changed test file's three versions; `undefined` is a version that does not hold the file. */
export interface AssertionDropFile { path: string; start?: string; main?: string; after?: string }

const UNIT_TEST_PROOF = /^\s*unit test:\s*(.+?)\s*$/i;
/** `grep: <pattern> in <path>`, read as review.ts reads it: the path is the file the proof greps. */
const GREP_PROOF = /^\s*grep:\s*(.+?)\s+in\s+(\S+)\s*$/i;
const TEST_BLOCK_START = /(?:^|[^\w$.])(?:test|it)(?:\.\w+)?\s*\(/;

/** What the PR's acceptance proofs name: `unit test:` targets (a title, or a path that names the whole file) and the
 *  `grep:` proofs' patterns with the file each reads. */
export interface ProofTargets { titles: string[]; greps: { pattern: string; path: string }[] }

export function acceptanceProofTargets(proofs: readonly string[]): ProofTargets {
  const targets: ProofTargets = { titles: [], greps: [] };
  for (const raw of proofs) {
    const proof = raw.replace(/`/g, "");
    const unit = UNIT_TEST_PROOF.exec(proof);
    if (unit) targets.titles.push(unit[1]!);
    const grep = GREP_PROOF.exec(proof);
    if (grep) targets.greps.push({ pattern: grep[1]!, path: grep[2]! });
  }
  return targets;
}

/** Each `test(`/`it(` call: the line it opens on, and its first and last line. */
function testBlocks({ lines, callEnd }: SourceLines): { head: string; first: number; last: number }[] {
  return lines.flatMap((head, first) => TEST_BLOCK_START.test(head) ? [{ head, first, last: callEnd(first, 0) }] : []);
}

/**
 * The assertions in `text` that belong to one of the PR's own acceptance proofs: every assertion when a `unit test:`
 * proof names this file's path, otherwise those inside a test whose opening line holds a `unit test:` title, or the
 * pattern of a `grep:` proof over this file. Matched as literal substrings, as the executor reads a title; a test
 * the proof does not name keeps its main-held assertions refused, so a proof added to an existing file exempts only
 * itself (#21444 review).
 */
export function proofHeldAssertions(path: string, text: string, targets: ProofTargets): Set<string> {
  // sameTestFile: a proof naming a test that moved still names it, as the fix runner resolves it (W1-T15206).
  if (targets.titles.some((target) => sameTestFile(target, path))) return assertionStatements(text);
  const names = [...targets.titles, ...targets.greps.filter((grep) => sameTestFile(grep.path, path)).map((grep) => grep.pattern)];
  const held = new Set<string>();
  if (names.length === 0) return held;
  const source = sourceLines(text);
  const blocks = testBlocks(source).filter(({ head }) => names.some((name) => head.includes(name)));
  for (const { line, statement } of readAssertions(source)) {
    if (blocks.some(({ first, last }) => line >= first && line <= last)) held.add(statement);
  }
  return held;
}

/** A `replaces_pinned` entry of a task record (plan.ts `ReplacedPin`): a test file and the pinned value replaced in it. */
export interface ReplacedPin { readonly path: string; readonly value: string }

/** An assertion a round's change is refused for. `textStays` marks one whose own text the round keeps: the values that
 *  it reads through a variable changed. */
export interface RefusedPin extends ReplacedPin { readonly textStays?: true }

/** True when `statement`, in the file at `path`, holds `pin`'s value bounded by non-word characters on both sides: value
 *  `30` names `CPUWeight=30` but not `CPUWeight=300`. */
export function replacedPinHeld(path: string, statement: string, pin: ReplacedPin): boolean {
  if (pin.path !== path) return false;
  const value = pin.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<!\\w)${value}(?!\\w)`).test(statement);
}

/** The round's dropped main-held assertions, and the `replaces_pinned` entries that exempted none of them. */
export interface AssertionDropVerdict { dropped: string[]; unmatched: ReplacedPin[] }

/** Every assertion the round's start and origin/main both hold that the round's tree no longer holds, outside the
 *  PR's own acceptance-proof tests and the pinned values the task replaces. Each one is also added to `refused`, as the
 *  entry that would exempt it. */
export function assertionDropVerdict(
  files: readonly AssertionDropFile[], proofs: readonly string[] = [], replaced: readonly ReplacedPin[] = [],
  refused: ReplacedPin[] = [],
): AssertionDropVerdict {
  const dropped: string[] = [];
  const matched = new Set<ReplacedPin>();
  const targets = acceptanceProofTargets(proofs);
  for (const file of files) {
    if (file.start === undefined || file.main === undefined) continue;
    const exempt = proofHeldAssertions(file.path, file.start, targets);
    const onMain = assertionStatements(file.main);
    const remaining = assertionStatements(file.after ?? "");
    for (const statement of assertionStatements(file.start)) {
      if (!onMain.has(statement) || remaining.has(statement) || exempt.has(statement)) continue;
      const pins = replaced.filter((pin) => replacedPinHeld(file.path, statement, pin));
      if (pins.length === 0) {
        dropped.push(`${file.path}: "${statement}"`);
        refused.push({ path: file.path, value: statement });
      }
      for (const pin of pins) matched.add(pin);
    }
  }
  return { dropped, unmatched: replaced.filter((pin) => !matched.has(pin)) };
}

/** {@link assertionDropVerdict}'s dropped assertions alone. */
export function droppedAssertions(
  files: readonly AssertionDropFile[], proofs: readonly string[] = [], replaced: readonly ReplacedPin[] = [],
): string[] {
  return assertionDropVerdict(files, proofs, replaced).dropped;
}

/** The refusal for `dropped`, or undefined; it names each `replaces_pinned` entry that exempted nothing, so an author
 *  whose entry missed sees which one. */
export function assertionDropRefusal(dropped: readonly string[], unmatched: readonly ReplacedPin[] = []): string | undefined {
  if (dropped.length === 0) return undefined;
  const missed = unmatched.length === 0 ? "" : `; no dropped assertion matched replaces_pinned ${
    unmatched.map((pin) => `${pin.path} (value ${JSON.stringify(pin.value)})`).join(", ")}`;
  return `${ASSERTION_DROP} the round removes or changes a main-held assertion at ${dropped.join("; ")}${missed}`;
}

const ORIGIN_MAIN = "refs/remotes/origin/main";

/**
 * The refusal for the round from `base` to `head` (the committed HEAD) or to the worktree, or undefined. Only test
 * files are read. A worktree without origin/main holds no main-held assertion, so nothing is refused there. Each refused
 * assertion is also added to `refused`.
 */
export async function readAssertionDropRefusal(
  worktree: string, base: string, head?: "HEAD", proofs: readonly string[] = [], replaced: readonly ReplacedPin[] = [],
  refused: ReplacedPin[] = [],
): Promise<string | undefined> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) return undefined;
  const run = (args: string[]) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26 });
  const blob = (ref: string, path: string): Promise<string | undefined> =>
    run(["show", `${ref}:${path}`]).then((text) => text, () => undefined /* deliberate: that version does not hold the file */);
  try {
    const mainPresent = await run(["rev-parse", "--verify", "--quiet", ORIGIN_MAIN]).then(() => true, (error: unknown) => {
      if (error instanceof WorktreePointerRefusedError) throw error;
      return false; // deliberate: git exits 1 when origin/main is absent
    });
    if (!mainPresent) return undefined;
    const names = await run(["diff", "--name-only", "--no-renames", "-z", ...(head === undefined ? [base] : [base, head])]);
    const files: AssertionDropFile[] = [];
    for (const path of names.split("\0").filter((name) => ASSERTION_TEST_FILE.test(name))) {
      const after = head !== undefined ? await blob(head, path)
        : await readFile(join(worktree, path), "utf8").then((text) => text, () => undefined /* deliberate: the round deleted it */);
      files.push({ path, start: await blob(base, path), main: await blob(ORIGIN_MAIN, path), after });
    }
    const { dropped, unmatched } = assertionDropVerdict(files, proofs, replaced, refused);
    return assertionDropRefusal(dropped, unmatched);
  } catch (error) {
    // A worktree that became unreadable during a worker run is handled by the existing scope and push guards.
    if (error instanceof WorktreePointerRefusedError) return undefined;
    throw error;
  }
}
