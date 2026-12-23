/**
 * Which test files can hold the title a `unit test:` proof names, read from their source text (W1-T18474).
 *
 * A search for the literal title misses three kinds of real titles: one built from a variable, one a test table fills in,
 * and a Vitest full name, which joins the describe title and the test title. The reviewer used to answer every miss with a
 * run of the whole suite. That run hit its time limit, was reported as host load, and asked for a re-review that could
 * only end the same way. The functions here find the few files such a title can come from, so only those run.
 */

/** Shortest fixed part of a title that identifies it. Shorter ones appear in almost any prose. */
const MIN_FIXED_PART = 12;

/** A quoted string on one line, with its escapes. */
export const STRING_LITERAL_RE = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;

/** What a runner replaces in a title: `${…}`, a printf or `$name` field of a test table, and an escaped character. */
export const TITLE_HOLE_RE = /\$\{[^}]*\}|%[a-zA-Z#]|\$[A-Za-z_][\w.]*|\\./;

/** A test whose title is a plain name, such as `it(title, …)`: the text can live in another file. */
export const NAMED_TITLE_RE = /\b(?:test|it|describe)(?:\.\w+)*\(\s*[A-Za-z_$][\w.$]*(?:\[[^\]]*\])?\s*,/;

/** Can a title declared in this test file's `source` render to `label`? False only when no string in it fits. */
export function sourceCanHoldTitle(source: string, label: string): boolean {
  if (NAMED_TITLE_RE.test(source)) return true;
  let opens = false;
  let closes = false;
  for (const match of source.matchAll(STRING_LITERAL_RE)) {
    const text = match[2]!;
    if (text.split(TITLE_HOLE_RE).some((part) => part.trim().length >= MIN_FIXED_PART && label.includes(part.trim()))) return true;
    // A Vitest full name is `<describe title> <test title>`, and both can be short.
    opens ||= text !== "" && label.startsWith(`${text} `);
    closes ||= text !== "" && label.endsWith(` ${text}`);
    if (opens && closes) return true;
  }
  return false;
}
