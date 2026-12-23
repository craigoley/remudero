/**
 * Which test files can hold the title a `unit test:` proof names, read from their source text (W1-T18474).
 *
 * A search for the literal title misses three kinds of real titles: one built from a variable, one a test table fills in,
 * and a Vitest full name, which joins the describe title and the test title. The reviewer used to answer every miss with a
 * run of the whole suite. That run hit its time limit, was reported as host load, and asked for a re-review that could
 * only end the same way. The functions here find the few files such a title can come from, so only those run.
 */

/** A quoted string on one line, with its escapes. */
export const STRING_LITERAL_RE = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;

/** What a runner replaces in a title: `${…}`, a printf or `$name` field of a test table, and an escaped character. */
export const TITLE_HOLE_RE = /\$\{[^}]*\}|%[a-zA-Z#]|\$[A-Za-z_][\w.]*|\\./;

/** A test whose title starts with a name, such as `it(title, …)` or `it(titleOf(row), …)`: the text can live anywhere. */
export const NAMED_TITLE_RE = /(?<![.\w$])(?:test|it|describe)(?:\.(?!each\b)\w+)*\(\s*[A-Za-z_$][\w.$]*(?:\[[^\]]*\])?\s*[,+(]/;

/** The source right before a string that is certainly a title: `it(`, `describe.only(`, or the `)(` after a test table. */
export const TITLE_CALL_RE = /(?:(?<![.\w$])(?:test|it|describe)(?:\.\w+)*|[)`])\(\s*$/;

/** How far back a title's call is read; only blanks can stand between the two. */
const CALL_LOOKBACK = 200;

/** The titles `source` declares, each as a pattern in which a filled-in part matches any text. A string counts when it is
 *  the first of several arguments, so a title given to a helper counts too. One with no fixed text fits every title, so it
 *  counts only where a test certainly takes it. */
function titlePatterns(source: string): string[] {
  const patterns: string[] = [];
  for (const match of source.matchAll(STRING_LITERAL_RE)) {
    const text = match[2]!;
    const before = source.slice(Math.max(0, match.index - CALL_LOOKBACK), match.index);
    const next = /^\s*([,+])/.exec(source.slice(match.index + match[0].length))?.[1];
    if (text === "" || next === undefined || !/\(\s*$/.test(before)) continue;
    const parts = text.split(TITLE_HOLE_RE);
    if (parts.every((part) => part.trim() === "") && !TITLE_CALL_RE.test(before)) continue;
    // `"adds " + n` continues with text this search cannot read.
    patterns.push(parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (next === "+" ? ".*" : ""));
  }
  return patterns;
}

/** Can a title declared in this test file's `source` render to `label`? False only when no title in it fits. A Vitest full
 *  name is `<describe title> <test title>`, so one title may open the label and another close it. */
export function sourceCanHoldTitle(source: string, label: string): boolean {
  if (NAMED_TITLE_RE.test(source)) return true;
  const patterns = titlePatterns(source);
  if (patterns.some((pattern) => new RegExp(`^${pattern}$`).test(label))) return true;
  return patterns.some((pattern) => new RegExp(`^${pattern} `).test(label)) && patterns.some((pattern) => new RegExp(` ${pattern}$`).test(label));
}
