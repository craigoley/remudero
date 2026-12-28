/**
 * test/helpers/compression-pin.ts — the comparison base for a comment-compression pin.
 *
 * A "comment compression preserves executable code" pin proves that ONE PR changed only comments.
 * A frozen digest of the whole module did that and then blocked every later feature edit to the
 * module, so each pin was regenerated or carved out by hand. The base-relative shape (first used by
 * test/sweep/compress-src-lib-sweep-ts.test.ts, W1-T10821) instead compares the module against
 * `git merge-base origin/main HEAD` only on the PR that ADDS the pin, and is inert afterwards.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect, isDeepStrictEqual } from "node:util";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function gitOutput(root: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  assert.equal(result.status, 0, `git ${args[0]} failed: ${result.error ?? result.stderr}`);
  return result.stdout;
}

/** Whether `testPath` is in the index. `git ls-files --error-unmatch` exits 1 for an untracked path;
 *  any other failure (not a repository, git missing) throws, so it never reads as "untracked". */
function pinIsTracked(root: string, testPath: string): boolean {
  const result = spawnSync("git", ["ls-files", "--error-unmatch", "--", testPath], { cwd: root, encoding: "utf8" });
  if (result.status === 0) return true;
  assert.equal(result.status, 1, `git ls-files failed: ${result.error ?? result.stderr}`);
  return false;
}

/** Whether `after` holds a compression proof whose title `before` lacks: the diff compresses the module once more. */
function addsCompressionProof(before: string, after: string): boolean {
  const titles = after.matchAll(/^test\((["'])(W1-T\d+: (?:comment compression|the compressed file) .*?)\1/gm);
  return [...titles].some(([, , title]) => !before.includes(title!));
}

const COMMENT_LINE = /^\s*(?:\/\*|\*|\/\/)/;
const commentText = (line: string): string => line.replace(/^\s*(?:\/\*\*?|\*\/|\*|\/\/)\s?/, "").replace("*/", "").trim();

const ENDS_SENTENCE = /[.!?─][\])"'`*]*$/;

/**
 * The comment lines that a compression left hanging in mid-sentence. Either the lines after one were
 * deleted and nothing was rewritten, or a rewrite ends its comment without ending the sentence that the
 * old text ended. #23655, #23658 and #23709 did this, and so did #23734 although its task forbade it.
 */
export function cutSentences(before: string, after: string, unifiedDiff: string): string[] {
  const was = before.split("\n"), is = after.split("\n"), cut: string[] = [];
  const text = (line: string | undefined): string => (line !== undefined && COMMENT_LINE.test(line) ? commentText(line) : "");
  for (const hunk of unifiedDiff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const [from, removed, to, added] = [Number(hunk[1]), Number(hunk[2] ?? 1), Number(hunk[3]), Number(hunk[4] ?? 1)];
    const gone = was.slice(from - 1, from - 1 + removed);
    if (removed === 0 || !gone.every((line) => COMMENT_LINE.test(line))) continue;
    const start = added === 0 ? to : to - 1;
    const came = is.slice(start, start + added);
    const lastCame = came.findLastIndex((line) => text(line) !== "");
    if (lastCame === -1) {
      const left = text(is[start - 1]);
      if (commentText(gone[0]!) !== "" && left !== "" && !ENDS_SENTENCE.test(left)) cut.push(`${start}: ${left}`);
      continue;
    }
    const oldEnd = gone.map(commentText).findLast((line) => line !== "") ?? "";
    const end = text(came[lastCame]);
    const commentGoesOn = !came[lastCame]!.includes("*/") && text(is[start + lastCame + 1]) !== "";
    if (!commentGoesOn && ENDS_SENTENCE.test(oldEnd) && !ENDS_SENTENCE.test(end)) cut.push(`${start + lastCame + 1}: ${end}`);
  }
  return cut;
}

function onlyRewrapped(before: string, after: string): { linesRemoved: number; wordsRemoved: number } | undefined {
  const lines = (source: string) => source.split("\n").length - (source === "" || source.endsWith("\n") ? 1 : 0);
  const linesRemoved = lines(before) - lines(after);
  if (linesRemoved <= 0) return undefined;
  const words = (source: string) => source.match(/[\p{L}\p{Nd}_]+/gu)?.length ?? 0;
  const wordsRemoved = words(before) - words(after);
  return wordsRemoved < linesRemoved ? { linesRemoved, wordsRemoved } : undefined;
}

/**
 * How much text the comment lines hold, without white space and comment markers. Joining short lines into longer ones
 * leaves it equal, so only a rewrite or a removal lowers it. A file that is not JavaScript or TypeScript marks comments with #.
 */
export function commentTextLength(sourcePath: string, source: string): number {
  const script = /\.[cm]?[jt]sx?$/.test(sourcePath);
  return source.split("\n").reduce((sum, line) => {
    const text = script ? (COMMENT_LINE.test(line) ? commentText(line) : "") : (/^\s*#(?!!)(.*)/.exec(line)?.[1] ?? "");
    return sum + text.replace(/\s+/g, "").length;
  }, 0);
}

/**
 * The merge-base version of `sourcePath` when the diff from `git merge-base origin/main HEAD`
 * ADDS the test at `testUrl` (pass `import.meta.url`), HEAD's committed version when that test is
 * untracked (W1-T11312: it is being added), else `undefined`. W1-T18623: a pin that gains a compression
 * proof counts as added, because a module compressed again reuses its pin file. A git failure throws
 * rather than reading as "not added", so a missing base never silently disables the comparison.
 * A module whose comments the diff cut in mid-sentence, or only wrapped again, is refused here, so every pin checks it.
 */
export function compressionPinBase(sourcePath: string, testUrl: string, root = REPO_ROOT): string | undefined {
  const realRoot = realpathSync(root);
  const testPath = relative(realRoot, realpathSync(fileURLToPath(testUrl))).split("\\").join("/");
  assert.ok(!testPath.startsWith(".."), `the pin test must live inside ${realRoot}: ${testPath}`);
  // W1-T11312: an UNTRACKED pin is one being added — the reviewer's base run copies a PR's added test
  // into a merge-base worktree, where the added-diff below is empty — so it compares against HEAD's
  // committed module, and its guarded reductions run (and fail at base) instead of passing vacuously.
  if (!pinIsTracked(realRoot, testPath)) return gitOutput(realRoot, ["show", `HEAD:${sourcePath}`]);
  const base = gitOutput(realRoot, ["merge-base", "origin/main", "HEAD"]).trim();
  const added = gitOutput(realRoot, ["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`, "--", testPath]);
  if (added.trim() !== testPath) {
    const committed = gitOutput(realRoot, ["show", `HEAD:${testPath}`]);
    // The reviewer's base run copies the PR's pin over the merge base's, so there only the file on disk has the proof.
    if (addsCompressionProof(committed, readFileSync(join(realRoot, testPath), "utf8"))) {
      return gitOutput(realRoot, ["show", `HEAD:${sourcePath}`]);
    }
    if (!addsCompressionProof(gitOutput(realRoot, ["show", `${base}:${testPath}`]), committed)) return undefined;
  }
  const before = gitOutput(realRoot, ["show", `${base}:${sourcePath}`]);
  const after = readFileSync(join(realRoot, sourcePath), "utf8");
  const cut = cutSentences(before, after,
    gitOutput(realRoot, ["diff", "-U0", "--no-color", "--no-ext-diff", base, "--", sourcePath]));
  assert.deepEqual(cut, [], `${sourcePath}: these comments now stop in mid-sentence; rewrite each as a whole sentence or restore it`);
  const rewrapped = onlyRewrapped(before, after);
  const counts = rewrapped && `removed lines: ${rewrapped.linesRemoved}, removed words: ${rewrapped.wordsRemoved}`;
  const had = commentTextLength(sourcePath, before);
  const has = commentTextLength(sourcePath, after);
  assert.ok(has < had, `${sourcePath}: the comments hold as much text as before (${had} characters without spaces, now ${has}); ` +
    "joining lines into longer ones compresses nothing, so remove or shorten repeated explanations" + (counts ? ` (${counts})` : ""));
  assert.equal(rewrapped, undefined, `${sourcePath}: remove at least one word per removed line (${counts})`);
  return before;
}

/**
 * W1-T19119: the pins this branch adds or changes that fail once main holds them, with what each printed. A pin passes on the
 * pull request that adds it and only then meets main, where {@link compressionPinBase} answers `undefined`: #24256 asserted
 * a base there and turned main red. Each pin runs in a clone whose origin/main is already this branch's HEAD.
 */
export function pinsThatFailOnceLanded(root = REPO_ROOT): Array<{ pin: string; said: string }> {
  const base = gitOutput(root, ["merge-base", "origin/main", "HEAD"]).trim();
  const pins = gitOutput(root, ["diff", "--name-only", "--diff-filter=AM", `${base}...HEAD`, "--", "test"]).split("\n")
    .filter((path) => /(?:^|\/)compress-[^/]*\.test\.ts$/.test(path));
  if (pins.length === 0) return [];
  const dir = mkdtempSync(join(tmpdir(), "rmd-landed-pin-"));
  try {
    const landed = join(dir, "landed"), head = gitOutput(root, ["rev-parse", "HEAD"]).trim();
    gitOutput(root, ["clone", "--quiet", "--shared", "--no-checkout", root, landed]);
    gitOutput(landed, ["checkout", "--quiet", "--detach", head]);
    gitOutput(landed, ["update-ref", "refs/remotes/origin/main", head]);
    const modules = join(root, "node_modules");
    if (existsSync(modules)) symlinkSync(realpathSync(modules), join(landed, "node_modules"), "dir");
    const { NODE_TEST_CONTEXT: _context, NODE_V8_COVERAGE: _coverage, ...env } = process.env;
    return pins.flatMap((pin) => {
      const run = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap", pin], { cwd: landed, encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024 });
      return run.status === 0 && /^# pass [1-9]/m.test(run.stdout) ? [] : [{ pin, said: `${run.error ?? ""}${run.stdout}${run.stderr}` }];
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CONTEXT = 10;
const ENTRY_CHARS = 80;

function renderEntry(entry: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(entry) ?? inspect(entry);
  } catch {
    text = inspect(entry, { depth: 2, breakLength: Infinity });
  }
  return text.length > ENTRY_CHARS ? `${text.slice(0, ENTRY_CHARS)}…` : text;
}

function renderWindow(side: string, tokens: readonly unknown[], index: number): string {
  const from = Math.max(0, index - CONTEXT);
  const to = Math.min(tokens.length, index + CONTEXT + 1);
  const lines = [];
  for (let i = from; i < to; i++) lines.push(`${i === index ? ">" : " "} ${i}: ${renderEntry(tokens[i])}`);
  return `${side} [${from}, ${to}):\n${lines.join("\n")}`;
}

/**
 * Assert two token streams are equal, naming the first differing index (or the shorter length) with
 * at most 10 entries either side. W1-T11342: a failing assert.deepEqual over two whole token arrays
 * builds a diff in roughly quadratic memory (10,000 tokens: 9.2 GiB), so a pin failure became a runaway.
 */
export function assertSameTokens<T>(actual: readonly T[], expected: readonly T[], message: string): void {
  const shorter = Math.min(actual.length, expected.length);
  let index = 0;
  while (index < shorter && isDeepStrictEqual(actual[index], expected[index])) index++;
  if (index === shorter && actual.length === expected.length) return;
  const window = (tokens: readonly T[]) => tokens.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1);
  throw new assert.AssertionError({
    message: [
      message,
      `first difference at index ${index}: actual length ${actual.length}, expected length ${expected.length}`,
      renderWindow("actual", actual, index),
      renderWindow("expected", expected, index),
    ].join("\n"),
    actual: window(actual),
    expected: window(expected),
    operator: "assertSameTokens",
  });
}
