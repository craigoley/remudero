/**
 * The bound-kind rule (W1-T1266), read by its census (test/bound-kind-declared.test.ts) and by the count a build worker runs
 * on its own edits (scripts/census-precheck.mjs, W1-T19397): a bound-shaped exported constant under src/ says which kind of
 * bound it is, or the baseline lists it.
 */
export const BOUND_KIND_BASELINE = "scripts/bound-kind-baseline.json";

/** Bound-shaped: the constant's own identifier contains one of the six spellings CLAUDE.md and
 *  W1-T1266's rationale name. Substring match, deliberately: `RECAP_ACK_HEADER` and
 *  `GITHUB_POSTURE_CAPABILITIES` are name-shaped false positives the same way a human skim would
 *  read them, and grandfathering — not a narrower regex — is how W1-T1266 chose to carry them. */
const BOUND_NAME_RE = /(MAX|CAP|LIMIT|CEIL|BOUND|TIMEOUT|THRESHOLD)/;

/** A top-level `export const NAME = ...` or `export const NAME: Type = ...` declaration. */
const DECL_LINE_RE = /^export const ([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=/;

/** The literal, deliberate kind tag. Upper-case only — this does not match ordinary prose that
 *  happens to say "backstop" in passing. */
const KIND_TAG_RE = /\bBACKSTOP\b|\bPRIMARY CONTROL\b/;

/** @param {string | undefined} raw */
function isCommentLine(raw) {
  if (raw === undefined) return false;
  const t = raw.trim();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t === "*/";
}

/** The contiguous block of comment lines immediately above `idx` (0-based), stopping at the first
 *  line that is not itself a comment line — so a blank line, or ordinary code, ends the block.
 * @param {string[]} lines
 * @param {number} idx */
function precedingCommentBlock(lines, idx) {
  let first = idx;
  while (first > 0 && isCommentLine(lines[first - 1])) first--;
  return lines.slice(first, idx).join("\n");
}

/** Every bound-shaped exported constant one source text declares, each with whether its declaration names its kind.
 * @param {string} path
 * @param {string} text
 * @returns {{ path: string, name: string, line: number, declaresKind: boolean }[]} */
export function boundDeclarations(path, text) {
  const lines = text.split("\n");
  return lines.flatMap((line, idx) => {
    const name = DECL_LINE_RE.exec(line)?.[1];
    if (name === undefined || !BOUND_NAME_RE.test(name)) return [];
    return [{ path, name, line: idx + 1, declaresKind: KIND_TAG_RE.test(line) || KIND_TAG_RE.test(precedingCommentBlock(lines, idx)) }];
  });
}
