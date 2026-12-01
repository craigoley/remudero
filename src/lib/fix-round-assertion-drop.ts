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
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sameTestFile } from "./test-path-resolver.js";
import { hostWorktreeGitAsync, WorktreePointerRefusedError } from "./worktree-git.js";

export const ASSERTION_DROP = "fix-round-assertion-drop:";

/** A test file this guard reads: `*.test.<ext>` anywhere in the tree. */
export const ASSERTION_TEST_FILE = /\.test\.(?:[cm]?[jt]s|tsx)$/;

const MAX_STATEMENT_LINES = 40;
const ASSERT_START = /(?:^|[^\w$.])assert(?:\.[A-Za-z]+)*\s*\(/;

/** The paren depth a line leaves, ignoring parentheses inside string and template literals. */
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

/**
 * Every assertion statement in `text`, whitespace-collapsed: a line that calls `assert(` or `assert.<name>(` begins
 * one, and it runs on until its parentheses close, so an argument on a continuation line belongs to its statement.
 */
export function assertionStatements(text: string): Set<string> {
  const statements = new Set<string>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = ASSERT_START.exec(lines[i]!);
    if (!match) continue;
    const parts = [lines[i]!.slice(match.index + match[0].indexOf("assert")).trim()];
    let depth = parenDelta(parts[0]!);
    // A regex literal holding a parenthesis can leave the depth open; a statement never spans more than this.
    const last = Math.min(lines.length - 1, i + MAX_STATEMENT_LINES - 1);
    while (depth > 0 && i < last) {
      const next = lines[++i]!.trim();
      parts.push(next);
      depth += parenDelta(next);
    }
    statements.add(parts.join(" ").replace(/\s+/g, " "));
  }
  return statements;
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

/** Each `test(`/`it(` call in `text`: the line it opens on and its whole text, until its parentheses close. */
function testBlocks(text: string): { head: string; body: string }[] {
  const blocks: { head: string; body: string }[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!TEST_BLOCK_START.test(lines[i]!)) continue;
    const body = [lines[i]!];
    let depth = parenDelta(lines[i]!);
    for (let j = i + 1; depth > 0 && j < lines.length; j++) {
      body.push(lines[j]!);
      depth += parenDelta(lines[j]!);
    }
    blocks.push({ head: lines[i]!, body: body.join("\n") });
  }
  return blocks;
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
  for (const block of testBlocks(text)) {
    if (names.some((name) => block.head.includes(name))) for (const statement of assertionStatements(block.body)) held.add(statement);
  }
  return held;
}

/** Every assertion the round's start and origin/main both hold that the round's tree no longer holds, outside the
 *  PR's own acceptance-proof tests. */
export function droppedAssertions(files: readonly AssertionDropFile[], proofs: readonly string[] = []): string[] {
  const dropped: string[] = [];
  const targets = acceptanceProofTargets(proofs);
  for (const file of files) {
    if (file.start === undefined || file.main === undefined) continue;
    const exempt = proofHeldAssertions(file.path, file.start, targets);
    const onMain = assertionStatements(file.main);
    const remaining = assertionStatements(file.after ?? "");
    for (const statement of assertionStatements(file.start)) {
      if (onMain.has(statement) && !remaining.has(statement) && !exempt.has(statement)) dropped.push(`${file.path}: "${statement}"`);
    }
  }
  return dropped;
}

export function assertionDropRefusal(dropped: readonly string[]): string | undefined {
  if (dropped.length === 0) return undefined;
  return `${ASSERTION_DROP} the round removes or changes a main-held assertion at ${dropped.join("; ")}`;
}

const ORIGIN_MAIN = "refs/remotes/origin/main";

/**
 * The refusal for the round from `base` to `head` (the committed HEAD) or to the worktree, or undefined. Only test
 * files are read. A worktree without origin/main holds no main-held assertion, so nothing is refused there.
 */
export async function readAssertionDropRefusal(
  worktree: string, base: string, head?: "HEAD", proofs: readonly string[] = [],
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
    return assertionDropRefusal(droppedAssertions(files, proofs));
  } catch (error) {
    // A worktree that became unreadable during a worker run is handled by the existing scope and push guards.
    if (error instanceof WorktreePointerRefusedError) return undefined;
    throw error;
  }
}
