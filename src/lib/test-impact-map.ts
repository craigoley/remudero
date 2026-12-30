/**
 * W1-T6083 — WHICH SUITES EXECUTED THE CODE A CHANGE TOUCHES, read from one main coverage run, in
 * SHADOW beside the floor and the narrow arm. The author preflight runs from it (W1-T12508). In CI one
 * part is live, {@link executedSuites} (W1-T18629): CI adds the suites that executed a changed, rarely
 * run function to the narrow selection. It can only add.
 *
 * The import graph cannot narrow an ordinary src/ change: src/run-task.ts reaches 447 of 453 src
 * modules, so ~2,380 of ~2,700 suites reach almost anything (MEASURED 2026-10-06). V8 can: each
 * coverage shard already writes one report per test process. This module turns those reports into
 * an IMPACT MAP — for every src/, scripts/ and bin/ file, the suites that LOADED it and, per
 * function, the suites that EXECUTED it — and selects from it. In CI the impact arm changes nothing that runs.
 *
 * SOUNDNESS RULES, each with a test in test/each-test-files-executed-source-blocks-select-in-shadow:
 *   - a changed test selects itself, and the census (path-reading) suites stay selected by path;
 *   - an edit inside a function BODY selects the suites that executed that function; any other
 *     executable edit (module scope, a declaration line, an exported binding) selects every suite
 *     that LOADED the module, because V8 credits module-scope code to every loader;
 *   - comment, blank, import and type-only lines are inert: they select nothing;
 *   - a spawned child's report is credited to the suite that spawned it (W1-T6108: the test setup
 *     records the suite beside each child report). A suite whose children run repo code is still
 *     selected whenever the floor reaches it when the map credits it no child report, and so is one
 *     that blanks or redirects NODE_V8_COVERAGE for its children; a suite that only spawns git is
 *     not. So is every suite the map never saw;
 *   - a missing or stale map, a map whose sha the base does not descend from, a changed non-code
 *     input (W1-T6084's read map does not exist yet), or an edit to a line that itself changed after
 *     the map's sha falls back to the narrow selection and names why.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const IMPACT_MAP_FORMAT = "rmd-test-impact-map-v1";

/** Legacy character-based goal; conservative callers use tokens and refuse ambiguous closes. */
const REGEX_PRECEDERS = "(,=:[!&|?{};+-*%<>~^";
const CONSERVATIVE_REGEX_PRECEDERS = "(,=:[!&|?{;+-*%<>~^/";
const CONTROL_KEYWORDS = /^(?:if|while|for|with|switch|catch)$/;
/** Keywords after which a `{` opens an object literal, whose keyword-named method a generator must refuse. */
const OBJECT_KEYWORDS = /^(?:return|yield|await|throw|case|typeof|void|delete|in|of|instanceof|new|extends|default)$/;
const REGEX_KEYWORDS = new Set(["return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "else", "do", "new", "extends", "default", "break", "continue", "debugger"]);

/** W1-T5701 — `content` with every comment blanked, STRING-AWARE: a `//` or `/*` inside a string,
 *  template or regex literal is kept, and so is every string's text (specifiers live in strings).
 *  Without this a JSDoc import link or a backticked test path in prose read as a graph edge, and the
 *  selector's 285-module strongly-connected component was made of comments. A regex literal is
 *  recognised by what precedes its `/`, so a quote inside one cannot open a string; a `'` or `"`
 *  string ends at its line's end, so one misread cannot swallow the rest of the file. With
 *  `keepLines`, a block comment keeps its newlines, so line N of the result is line N of `content`.
 *  (Moved here from affected-suites.ts by W1-T6083, which re-exports it: the impact arm reads it and
 *  the selector reads the arm, so one of them had to own it.) */
export function stripComments(content: string, opts: { keepLines?: boolean; conservative?: boolean } = {}): string {
  return scanSource(content, false, opts.keepLines === true, opts.conservative === true);
}

/** W1-T6089 — `content` (already comment-free) with every string, template and regex BODY blanked to
 *  spaces, delimiters and offsets kept: brackets inside a literal can no longer unbalance a walk. */
export function maskLiterals(content: string, opts: { conservative?: boolean } = {}): string {
  return scanSource(content, true, false, opts.conservative === true);
}

/** Runs no rule below looks at, each taken in one step: a step per character is what coverage counts, and it made this
 *  scan nine times slower there. `{` and `}` matter only inside a template's substitution. */
const PLAIN_CODE = /[^/'"`]+/y;
const PLAIN_SUBSTITUTION_CODE = /[^/'"`{}]+/y;
const PLAIN_TEMPLATE_TEXT = /[^\\`$]+/y;
const PLAIN_STRING_TEXT = { "'": /[^'\\\n]+/y, '"': /[^"\\\n]+/y };
let steps = 0;
/** The steps every scan in this process has taken, so a test can see that a run costs one. */
export const scanSteps = (): number => steps;

/** Where the run of `kind` that starts at `at` ends; `at` itself when none does. */
function runEnd(kind: RegExp, content: string, at: number): number {
  kind.lastIndex = at;
  return kind.test(content) ? kind.lastIndex : at;
}

/** `scanSource` walks CODE; a template literal's text is a literal, but each `${...}` substitution inside
 *  it is code again (W1-T6158) — nested strings, templates, comments, regexes and braces are scanned until
 *  the matching `}`, so a backtick inside a substitution cannot close the outer template.
 *  Conservative mode is opt-in: unknown lexical contexts throw into the selector's existing full fallback.
 *  Default output retains the legacy heuristic, including its known regex-context limitations. */
function scanSource(content: string, mask: boolean, keepLines: boolean, conservative: boolean): string {
  const literal = (text: string) => (mask && text.length > 1 ? text[0] + text.slice(1, -1).replace(/[^\n]/g, " ") + text.slice(-1) : text);
  const blank = (text: string) => (mask ? text.replace(/[^\n]/g, " ") : text);
  let out = "";
  let last = "";
  const n = content.length;

  /** Scan a template literal whose opening backtick is at `start`; returns the index after its close. */
  const scanTemplate = (start: number, generator: boolean | undefined): number => {
    out += "`";
    let i = start + 1;
    let text = "";
    const flush = () => {
      out += blank(text);
      text = "";
    };
    while (i < n) {
      steps += 1;
      const plain = runEnd(PLAIN_TEMPLATE_TEXT, content, i);
      if (plain > i) {
        text += content.slice(i, plain);
        i = plain;
        continue;
      }
      const d = content[i]!;
      if (d === "\\") {
        text += content.slice(i, i + 2);
        i += 2;
      } else if (d === "`") {
        flush();
        out += "`";
        return i + 1;
      } else if (d === "$" && content[i + 1] === "{") {
        flush();
        out += "${";
        last = "{";
        i = scanCode(i + 2, true, generator);
        if (i < n) out += "}";
        i += 1;
      } else {
        text += d;
        i += 1;
      }
    }
    flush();
    return n;
  };

  /** Scan code from `from`; with `untilBrace`, stop at the `}` that closes the substitution (not consumed). */
  const scanCode = (from: number, untilBrace: boolean, inheritedGenerator: boolean | undefined): number => {
    let i = from;
    let depth = 0;
    let generator = inheritedGenerator;
    let pendingFunction: boolean | undefined;
    let functionBody: boolean | undefined;
    let returnType: { nesting: string[]; operand: boolean } | undefined;
    let arrowPending = false;
    let lineBreak = false;
    let expressionArrow: number | undefined;
    const parens: { control: boolean | undefined; fn?: boolean }[] = [];
    const scopes: { fn: boolean; generator?: boolean; arrow?: number; object: boolean }[] = [];
    const unknown = () => new Error(`lexical context unknown at line ${content.slice(0, i).split("\n").length} after ${last}`);
    while (i < n) {
      steps += 1;
      if (!conservative) {
        const plain = runEnd(untilBrace ? PLAIN_SUBSTITUTION_CODE : PLAIN_CODE, content, i);
        if (plain > i) {
          let at = plain - 1;
          while (at >= i && /\s/.test(content[at]!)) at -= 1;
          if (at >= i) last = content[at]!;
          out += content.slice(i, plain);
          i = plain;
          continue;
        }
      }
      const c = content[i]!;
      const next = content[i + 1];
      if (c === "/" && next === "/") {
        if (conservative) while (i < n && !/[\r\n\u2028\u2029]/.test(content[i]!)) i += 1;
        else i = content.indexOf("\n", i) < 0 ? n : content.indexOf("\n", i);
        continue;
      }
      if (c === "/" && next === "*") {
        const end = content.indexOf("*/", i + 2);
        const stop = end < 0 ? n : end + 2;
        if (conservative && /[\r\n\u2028\u2029]/.test(content.slice(i, stop))) lineBreak = true;
        out += keepLines ? content.slice(i, stop).replace(/[^\n]/g, "") || " " : " ";
        i = stop;
        continue;
      }
      const afterLineBreak = lineBreak;
      if (conservative) {
        if (c.charCodeAt(0) > 127 || (c === "\r" && next !== "\n")) throw unknown();
        if (content.startsWith("<!--", i) || content.startsWith("-->", i)) throw unknown();
        if (/[\r\n]/.test(c)) lineBreak = true;
        else if (!/\s/.test(c)) lineBreak = false;
      }
      if (conservative && functionBody === true && c === ":" && returnType === undefined) {
        returnType = { nesting: [], operand: true };
        out += c;
        last = c;
        i++;
        continue;
      }
      // A generator's return annotation is type text until a completed type meets the body brace.
      if (returnType && c !== '"' && c !== "'" && c !== "`") {
        if (c === "{" && returnType.nesting.length === 0 && !returnType.operand) {
          returnType = undefined;
        } else {
          if (c === "/") throw unknown();
          if (/[A-Za-z_$]/.test(c)) {
            let end = i + 1;
            while (end < n && /[\w$]/.test(content[end]!)) end++;
            const word = content.slice(i, end);
            returnType.operand = /^(?:extends|keyof|typeof|infer|readonly|new|is|asserts)$/.test(word);
            out += word;
            last = word;
            i = end;
            continue;
          }
          if (c === "=" && next === ">") {
            returnType.operand = true;
            out += "=>";
            last = "=>";
            i += 2;
            continue;
          }
          if ("(<[{".includes(c)) {
            returnType.nesting.push(c);
            returnType.operand = true;
          } else if (")>]}".includes(c)) {
            if (returnType.nesting.pop() !== { ")": "(", ">": "<", "]": "[", "}": "{" }[c]) throw unknown();
            returnType.operand = false;
          } else if (!/\s/.test(c)) {
            returnType.operand = "|&?:,.".includes(c);
          }
          out += c;
          if (!/\s/.test(c)) last = c;
          i++;
          continue;
        }
      }
      if (conservative && arrowPending && !/\s/.test(c) && c !== "{") {
        expressionArrow = parens.length;
        arrowPending = false;
      }
      if (conservative && /[A-Za-z_$]/.test(c)) {
        let end = i + 1;
        while (end < n && /[\w$]/.test(content[end]!)) end++;
        const word = content.slice(i, end), property = last === "." || last === "#";
        if (!property && ((last === "*" && (word === "function" || CONTROL_KEYWORDS.test(word))) ||
            (generator === true && scopes.at(-1)?.object && CONTROL_KEYWORDS.test(word)))) throw unknown();
        if (!property && word === "function") pendingFunction = false;
        out += word;
        last = property ? `.${word}` : word;
        i = end;
        continue;
      }
      if (c === "`") {
        i = scanTemplate(i, generator);
        if (returnType) returnType.operand = false;
        last = "`";
        continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while ((j = runEnd(PLAIN_STRING_TEXT[c], content, j)) < n && content[j] === "\\") j += 2;
        out += literal(content.slice(i, j + 1));
        if (returnType) returnType.operand = false;
        i = j + 1;
        last = c;
        continue;
      }
      if (conservative && c === "/" && (last === "}" || last === "await" || last === "of" || last === "unknown)" ||
          (last === "yield" && (generator === undefined || expressionArrow !== undefined)))) throw unknown();
      if (c === "/" && (last === "" || (conservative ? CONSERVATIVE_REGEX_PRECEDERS : REGEX_PRECEDERS).includes(last) ||
          (conservative && (REGEX_KEYWORDS.has(last) || last === "control)" || last === "=>" || (last === "yield" && generator === true))))) {
        let j = i + 1;
        let inClass = false;
        while (j < n && content[j] !== "\n") {
          const d = content[j]!;
          if (d === "\\") j += 1;
          else if (d === "[") inClass = true;
          else if (d === "]") inClass = false;
          else if (d === "/" && !inClass) break;
          j += 1;
        }
        if (conservative && (j >= n || content[j] !== "/" || inClass)) throw unknown();
        out += literal(content.slice(i, j + 1));
        i = j + 1;
        last = conservative ? "literal" : "/";
        continue;
      }
      if (conservative && c === "!" && next !== "=" && !REGEX_KEYWORDS.has(last) && last !== "await" &&
          !(last === "yield" && generator !== false) && (last === ")" || last === "]" || /^[\w$."'`]/.test(last))) {
        if (afterLineBreak) throw unknown();
        out += c;
        last = "postfix!";
        i++;
        continue;
      }
      if (conservative && (c === "+" || c === "-") && next === c) {
        out += c + c;
        last = c + c;
        i += 2;
        continue;
      }
      if (conservative && c === "*" && pendingFunction !== undefined) pendingFunction = true;
      if (conservative && c === "(") {
        parens.push({ control: last === "await" ? undefined : CONTROL_KEYWORDS.test(last), fn: pendingFunction });
        pendingFunction = undefined;
      } else if (conservative && c === ")") {
        const frame = parens.pop();
        if (frame?.fn !== undefined) functionBody = frame.fn;
        if (expressionArrow !== undefined && parens.length < expressionArrow) expressionArrow = undefined;
        out += c;
        last = frame?.control === undefined ? "unknown)" : frame.control ? "control)" : ")";
        i++;
        continue;
      } else if (conservative && c === "{") {
        const body = arrowPending ? false : functionBody !== undefined && !/^(?::|<|\||&|\?|=)$/.test(last)
          ? functionBody : last === ")" ? undefined : null;
        const fn = body !== null;
        scopes.push({ fn, generator, arrow: expressionArrow,
          object: body === null && (OBJECT_KEYWORDS.test(last) || (CONSERVATIVE_REGEX_PRECEDERS.includes(last) && last !== "{" && last !== ";")) });
        if (body !== null) {
          generator = body;
          expressionArrow = undefined;
          functionBody = undefined;
        }
        arrowPending = false;
      } else if (conservative && c === "}") {
        if (untilBrace && scopes.length === 0) return i;
        const frame = scopes.pop();
        if (frame?.fn) {
          generator = frame.generator;
          expressionArrow = frame.arrow;
        }
      } else if (conservative && c === "=" && next === ">") {
        out += "=>";
        last = "=>";
        arrowPending = true;
        i += 2;
        continue;
      }
      if (conservative && (c === ";" || c === ",") && expressionArrow !== undefined && parens.length <= expressionArrow) expressionArrow = undefined;
      if (!conservative && untilBrace) {
        if (c === "{") depth += 1;
        else if (c === "}") {
          if (depth === 0) return i;
          depth -= 1;
        }
      }
      out += c;
      if (!/\s/.test(c)) last = c;
      i += 1;
    }
    if (returnType) throw unknown();
    return n;
  };

  scanCode(0, false, false);
  return out;
}


/** Calls that spawn, fork or read the path in their arguments — through an argv array. */
const PATH_SINKS: ReadonlySet<string> = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "fork", "runBoundedSuite", "readFileSync", "readFile", "URL"]);
/** Calls that resolve a repo-relative path against a directory. */
const PATH_JOINS = new Set(["join", "resolve"]);
/** W1-T13788 — the calls that run a test file as a child or read its text. */
const TEST_PATH_SINKS: ReadonlySet<string> = new Set([...PATH_SINKS].filter((sink) => sink !== "URL"));

/** W1-T6089 — whether the path named at `at` is USED at runtime: it sits in the arguments of a
 *  `sinks` call (through any argv `[…]`), or is joined onto a RUNTIME directory —
 *  `join(deps.repoRoot, "src", "run-task.ts")` — which a module does only to touch the file (spawn
 *  it, hand it to cluster as `exec:`, read it). A rootless `join("src", "x.ts")` is transparent: the
 *  call around it decides. An enclosing `{` (object literal, block) or the file's top level ends the
 *  walk: a path held as data in a table, array or constant is never used in place. Moved here from
 *  affected-suites.ts by W1-T13788, so the test-path scanner walks the same code; `rootedJoins: false`
 *  makes every join transparent. */
export function usedAtRuntime(masked: string, at: number, opts: { sinks?: ReadonlySet<string>; rootedJoins?: boolean } = {}): boolean {
  const sinks = opts.sinks ?? PATH_SINKS;
  let depth = 0;
  for (let i = at - 1; i >= 0; i -= 1) {
    const c = masked[i]!;
    if (c === ")" || c === "]" || c === "}") depth += 1;
    else if (c === "(" || c === "[" || c === "{") {
      if (depth > 0) depth -= 1;
      else if (c === "{") return false;
      else if (c === "(") {
        const callee = /([\w$]+)\s*$/.exec(masked.slice(Math.max(0, i - 64), i))?.[1] ?? "";
        if (sinks.has(callee)) return true;
        if (opts.rootedJoins !== false && PATH_JOINS.has(callee) && !/^\s*["'`]/.test(masked.slice(i + 1, at + 1))) return true;
      }
    }
  }
  return false;
}

/** The const whose initializer holds the text at `at` outright, through join or resolve calls and argv
 *  arrays only: `const CHILD = join(ROOT, "test", "x.test.ts")`. Any other call, object or statement end
 *  means the text is not that const's value. */
function constHolding(masked: string, at: number): string | undefined {
  let depth = 0;
  for (let i = at - 1; i >= 0; i -= 1) {
    const c = masked[i]!;
    if (c === ")" || c === "]" || c === "}") depth += 1;
    else if (c === "(" || c === "[" || c === "{") {
      if (depth > 0) depth -= 1;
      else if (c === "{") return undefined;
      else if (c === "(" && !PATH_JOINS.has(/([\w$]+)\s*$/.exec(masked.slice(Math.max(0, i - 64), i))?.[1] ?? "")) return undefined;
    } else if (depth === 0 && c === ";") return undefined;
    else if (depth === 0 && c === "=" && !/[=!<>]/.test(masked[i - 1] ?? "") && !/[=>]/.test(masked[i + 1] ?? "")) {
      return /\bconst\s+([\w$]+)\s*(?::[^;=]*)?$/.exec(masked.slice(Math.max(0, i - 160), i))?.[1];
    }
  }
  return undefined;
}

/** Whether `masked` hands the value at `at` to a run or read call: in place, or through a chain of consts. */
function runsOrReadsAt(masked: string, at: number, seen: Set<string>): boolean {
  if (usedAtRuntime(masked, at, { sinks: TEST_PATH_SINKS, rootedJoins: false })) return true;
  const name = constHolding(masked, at);
  if (name === undefined || seen.has(name)) return false;
  seen.add(name);
  const uses = new RegExp(`(?<![\\w$.])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`, "g");
  for (const use of masked.matchAll(uses)) {
    if (use.index !== at && runsOrReadsAt(masked, use.index, seen)) return true;
  }
  return false;
}

/** W1-T13788 — the `test/` suite paths a comment-free file text runs as a child or reads as text: a path
 *  literal, or quoted segments under join or resolve, in the arguments of spawn, spawnSync, execFile,
 *  execFileSync, fork, runBoundedSuite, readFileSync or readFile, or held by a const passed to one.
 *  INVARIANT named-is-not-run: a path in a table, an assertion message or a comment selects nothing. */
export function testFilesASuiteRunsOrReads(content: string): string[] {
  const named: Array<{ path: string; at: number }> = [];
  for (const m of content.matchAll(/["'`](test\/[\w./-]+\.test\.ts)["'`]/g)) named.push({ path: m[1]!, at: m.index });
  for (const m of content.matchAll(/["']test["']\s*,\s*((?:["'][\w./-]+["']\s*,\s*)*)["']([\w./-]+\.test\.ts)["']/g)) {
    const middle = [...m[1]!.matchAll(/["']([\w./-]+)["']/g)].map((p) => p[1]);
    named.push({ path: ["test", ...middle, m[2]].join("/"), at: m.index });
  }
  if (named.length === 0) return [];
  const masked = maskLiterals(content);
  return [...new Set(named.filter(({ at }) => runsOrReadsAt(masked, at, new Set())).map(({ path }) => path))].sort();
}


/** Commits the base may be past the map's sha before the arm stops trusting it. MEASURED 2026-09-30..
 *  10-13: main lands 149–272 first-parent commits a day, so 150 silenced the arm for the last hours of
 *  11 of 13 days and for every day after a missed nightly. 500 covers two days at the busiest rate.
 *  A changed file that moved since the map still falls back on its own; the shadow record carries
 *  the distance so the miss rate by distance can set this. PRIMARY CONTROL: it alone decides when the
 *  arm stops speaking. */
export const IMPACT_MAP_STALENESS_BOUND = 500;

/** One test file's coverage, keyed by the files it loaded. `functions` rows are
 *  `[startLine, endLine, ...suite indices that executed the function]`, 1-based original lines. */
export interface ImpactMapFile {
  loadedBy: number[];
  functions: number[][];
}

export interface ImpactMap {
  format: typeof IMPACT_MAP_FORMAT;
  /** The main sha whose coverage run built this map. */
  sha: string;
  /** Every suite the map saw, sorted; files index into it. */
  suites: string[];
  /** Process reports that named no suite — credited to nobody. */
  orphanReports: number;
  /** W1-T6108: suite indices credited with at least one spawned child's report. Absent from a map
   *  built before children were attributed, which then credits no suite's children. */
  spawnCredited?: number[];
  files: Record<string, ImpactMapFile>;
}

/** The V8 shapes the builder reads (a NODE_V8_COVERAGE report, raw or restored from a bundle). */
interface V8Range { startOffset: number; endOffset: number; count: number }
interface V8Function { functionName: string; ranges: V8Range[] }
interface V8Script { url: string; functions: V8Function[] }
export interface CoverageProcessReport {
  /** The suite this process ran, repo-relative — written by coverage-merge-ratchet's compaction. */
  test?: string;
  /** The file URL (trailing slash) the process ran under; defaults to the builder's root. */
  root?: string;
  /** W1-T6108: the report is a child's that `test` spawned, not `test`'s own process. */
  child?: boolean;
  result: V8Script[];
  "source-map-cache"?: Record<string, { lineLengths?: number[]; data?: { mappings?: string } } | null>;
}

const SUITE = /^test\/.*\.test\.ts$/;
const IMPACT_CODE = /^(?:src|scripts|bin)\/.*\.(?:ts|mts|mjs|js|cjs)$/;

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** A source map's `mappings`, decoded: per generated line, `[generatedColumn, originalLine]` pairs
 *  (0-based). Only the two fields the builder reads are kept. */
export function decodeMappings(mappings: string): Array<Array<[number, number]>> {
  const lines: Array<Array<[number, number]>> = [[]];
  const state = [0, 0, 0, 0, 0];
  let field = 0;
  let col = 0;
  let value = 0;
  let shift = 0;
  let segment: number[] = [];
  const endSegment = () => {
    if (segment.length >= 4) lines[lines.length - 1]!.push([segment[0]!, segment[2]!]);
    segment = [];
    field = 0;
  };
  for (const ch of mappings) {
    if (ch === ";") {
      endSegment();
      lines.push([]);
      col = 0;
      state[0] = 0;
      continue;
    }
    if (ch === ",") {
      endSegment();
      continue;
    }
    const digit = B64.indexOf(ch);
    if (digit < 0) throw new Error(`source map: invalid base64 character ${JSON.stringify(ch)}`);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    const decoded = value & 1 ? -(value >> 1) : value >> 1;
    value = 0;
    shift = 0;
    state[field] = state[field]! + decoded;
    if (field === 0) col = state[0]!;
    segment.push(field === 0 ? col : state[field]!);
    field += 1;
  }
  endSegment();
  return lines;
}

/** Start offset of every line of `lineLengths` (lengths exclude the newline). */
function lineStarts(lineLengths: readonly number[]): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const len of lineLengths) {
    starts.push(at);
    at += len + 1;
  }
  return starts;
}

/** One source map, placed: its segments as generated offsets in ascending order beside their
 *  original lines, and every span already asked of it. Placed ONCE per map, not per report: on the
 *  2026-10-14 nightly the per-report rescan cost ~0.7s a report over ~3,400 reports and timed the
 *  merge job out before the floor ratchet ran (run 38514060349). */
interface PlacedMap {
  at: Int32Array;
  orig: Int32Array;
  spans: Map<string, [number, number] | undefined>;
}

function placeMap(lineLengths: readonly number[], mappings: string): PlacedMap {
  const starts = lineStarts(lineLengths);
  const decoded = decodeMappings(mappings);
  const pairs: Array<[number, number]> = [];
  for (let line = 0; line < starts.length && line < decoded.length; line += 1) {
    for (const [col, orig] of decoded[line]!) pairs.push([starts[line]! + col, orig]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return { at: Int32Array.from(pairs, (p) => p[0]), orig: Int32Array.from(pairs, (p) => p[1]), spans: new Map() };
}

/** The 1-based original line span of the generated range `[start, end)`: the min and max original
 *  line of every mapping segment INSIDE it. A function with no segment of its own — a bundler
 *  helper, a synthesized export getter — maps to nothing and is left out, so it can never claim a
 *  module-scope line as its body. */
function mappedSpan(start: number, end: number, map: PlacedMap, counts?: ImpactMapCounts): [number, number] | undefined {
  const key = `${start}:${end}`;
  if (map.spans.has(key)) return map.spans.get(key);
  if (counts) counts.placed += 1;
  let i = 0;
  let j = map.at.length;
  while (i < j) {
    const mid = (i + j) >> 1;
    if (map.at[mid]! < start) i = mid + 1;
    else j = mid;
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (; i < map.at.length && map.at[i]! < end; i += 1) {
    lo = Math.min(lo, map.orig[i]!);
    hi = Math.max(hi, map.orig[i]!);
  }
  const span: [number, number] | undefined = lo === Infinity ? undefined : [lo + 1, hi + 1];
  map.spans.set(key, span);
  return span;
}

/** What the builder did: `placed` counts spans computed, `maps` source maps placed. */
export interface ImpactMapCounts {
  placed: number;
  maps: number;
}

/** The 1-based line span of `[start, end)` in an unmapped script, from its own source text. */
function textSpan(start: number, end: number, starts: readonly number[]): [number, number] {
  const lineOf = (offset: number) => {
    let line = 0;
    while (line + 1 < starts.length && starts[line + 1]! <= offset) line += 1;
    return line + 1;
  };
  return [lineOf(start), lineOf(Math.max(start, end - 1))];
}

/** `url` relative to `rootUrl`, POSIX-separated, or undefined when it is not a file under it. */
function repoPath(url: string, rootUrl: string): string | undefined {
  if (!url.startsWith("file:")) return undefined;
  const rel = relative(fileURLToPath(rootUrl), fileURLToPath(url)).split(sep).join("/");
  return rel.startsWith("..") || rel.length === 0 ? undefined : rel;
}

/** The suite a process report ran: its compaction-recorded `test`, else the one suite its own
 *  scripts include. A report naming no suite is a spawned child's. */
export function reportSuite(report: CoverageProcessReport, rootUrl: string): string | undefined {
  if (typeof report.test === "string" && SUITE.test(report.test)) return report.test;
  const root = typeof report.root === "string" ? report.root : rootUrl;
  for (const script of report.result) {
    const rel = repoPath(script.url, root);
    if (rel !== undefined && SUITE.test(rel)) return rel;
  }
  return undefined;
}

/** THE BUILDER — see the file header. `readSource` supplies an UNMAPPED script's text (a native
 *  .mjs) so its functions can be placed; without it such a file records loaders only, and every
 *  edit to it selects them all. Throws when no report names a suite: a map of nothing is not one. */
export function buildImpactMap(
  reports: Iterable<CoverageProcessReport>,
  opts: { sha: string; root: string; readSource?: (path: string) => string | undefined; counts?: ImpactMapCounts },
): ImpactMap {
  const rootUrl = opts.root.startsWith("file:") ? (opts.root.endsWith("/") ? opts.root : `${opts.root}/`) : new URL(`file://${opts.root.replace(/\/?$/, "/")}`).href;
  const loaded = new Map<string, Set<string>>();
  const fns = new Map<string, Map<string, Set<string>>>();
  const suites = new Set<string>();
  const credited = new Set<string>();
  let orphans = 0;
  // A compact shard hands every report the SAME source-map object; a raw report its own copy, so
  // a miss on the object falls back to the url's maps compared by content.
  const placedByObject = new WeakMap<object, PlacedMap>();
  const placedByUrl = new Map<string, Array<{ lineLengths: readonly number[]; mappings: string; placed: PlacedMap }>>();
  const placedFor = (url: string, cached: { lineLengths: number[]; data: { mappings: string } }): PlacedMap => {
    const known = placedByObject.get(cached);
    if (known) return known;
    const { lineLengths, data: { mappings } } = cached;
    const seen = placedByUrl.get(url) ?? [];
    let placed = seen.find((m) => m.mappings === mappings && m.lineLengths.length === lineLengths.length &&
      m.lineLengths.every((len, i) => len === lineLengths[i]))?.placed;
    if (!placed) {
      placed = placeMap(lineLengths, mappings);
      if (opts.counts) opts.counts.maps += 1;
      seen.push({ lineLengths, mappings, placed });
      placedByUrl.set(url, seen);
    }
    placedByObject.set(cached, placed);
    return placed;
  };
  for (const report of reports) {
    const suite = reportSuite(report, rootUrl);
    if (suite === undefined) {
      orphans += 1;
      continue;
    }
    suites.add(suite);
    if (report.child === true) credited.add(suite);
    const root = typeof report.root === "string" ? report.root : rootUrl;
    for (const script of report.result) {
      const path = repoPath(script.url, root);
      if (path === undefined || !IMPACT_CODE.test(path)) continue;
      if (!loaded.has(path)) loaded.set(path, new Set());
      loaded.get(path)!.add(suite);
      const table = fns.get(path) ?? new Map<string, Set<string>>();
      fns.set(path, table);
      const cached = report["source-map-cache"]?.[script.url];
      let place: (start: number, end: number) => [number, number] | undefined;
      if (cached?.data?.mappings !== undefined && Array.isArray(cached.lineLengths)) {
        const map = placedFor(script.url, cached as { lineLengths: number[]; data: { mappings: string } });
        place = (s, e) => mappedSpan(s, e, map, opts.counts);
      } else {
        const text = opts.readSource?.(path);
        if (text === undefined) continue;
        const starts = lineStarts(text.split("\n").map((l) => l.length));
        place = (s, e) => textSpan(s, e, starts);
      }
      script.functions.forEach((fn, index) => {
        const own = fn.ranges[0];
        if (!own || (index === 0 && own.startOffset === 0 && fn.functionName === "")) return;
        const span = place(own.startOffset, own.endOffset);
        if (!span) return;
        const key = `${span[0]}:${span[1]}`;
        if (!table.has(key)) table.set(key, new Set());
        if (own.count > 0) table.get(key)!.add(suite);
      });
    }
  }
  if (suites.size === 0) throw new Error(`impact map: no process report names a suite (${orphans} orphan report(s)) — refusing an empty map`);
  const order = [...suites].sort();
  const index = new Map(order.map((s, i) => [s, i]));
  const ids = (set: Set<string>) => [...set].map((s) => index.get(s)!).sort((a, b) => a - b);
  const files: Record<string, ImpactMapFile> = {};
  for (const path of [...loaded.keys()].sort()) {
    const functions = [...fns.get(path)!.entries()]
      .map(([key, by]) => [...key.split(":").map(Number), ...ids(by)])
      .sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!);
    files[path] = { loadedBy: ids(loaded.get(path)!), functions };
  }
  return { format: IMPACT_MAP_FORMAT, sha: opts.sha, suites: order, orphanReports: orphans, spawnCredited: ids(credited), files };
}

/** A map read from disk, or why there is none. A wrong format is a problem, never a guess. */
export function readImpactMap(path: string, read: (p: string) => string = (p) => readFileSync(p, "utf8")): { map?: ImpactMap; problem?: string } {
  let text: string;
  try {
    text = read(path);
  } catch (err) {
    // Absent and unreadable are two named problems; the arm prints whichever it got and falls back.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { problem: `no impact map at ${path}` };
    return { problem: `impact map ${path} unreadable: ${(err as Error).message}` };
  }
  let value: Partial<ImpactMap>;
  try {
    value = JSON.parse(text) as Partial<ImpactMap>;
  } catch (err) {
    // A corrupt map is its own named problem, never an empty map that would select nothing.
    return { problem: `impact map ${path} is not JSON: ${(err as Error).message}` };
  }
  if (value?.format !== IMPACT_MAP_FORMAT || typeof value.sha !== "string" || !Array.isArray(value.suites) ||
      value.suites.length === 0 || typeof value.files !== "object" || value.files === null) {
    return { problem: `impact map ${path} is not a non-empty ${IMPACT_MAP_FORMAT} map` };
  }
  return { map: value as ImpactMap };
}

/** Blank lines, comment lines, import/re-export-from statements and top-level type-only
 *  declarations of `content`, 1-based: code V8 never runs, or credits to every loader alike. */
export function inertLines(content: string): Set<number> {
  const stripped = stripComments(content, { keepLines: true });
  const lines = stripped.split("\n");
  const inert = new Set<number>();
  lines.forEach((line, i) => {
    if (line.trim() === "") inert.add(i + 1);
  });
  // Each line's first offset, searched by halves: counting newlines from the top for every import took seconds on src/lib/sweep.ts.
  const starts = [0];
  for (let at = stripped.indexOf("\n"); at !== -1; at = stripped.indexOf("\n", at + 1)) starts.push(at + 1);
  const lineAt = (offset: number) => {
    let low = 0;
    let high = starts.length;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (starts[mid]! <= offset) low = mid;
      else high = mid;
    }
    return low + 1;
  };
  const markSpan = (from: number, to: number) => {
    for (let l = lineAt(from); l <= lineAt(to); l += 1) inert.add(l);
  };
  const IMPORT = /^[ \t]*(?:import(?![ \t]*[(.])\b[^;]*?["'][^"'\n]+["'][ \t]*;?|export[ \t]+(?:type[ \t]+)?(?:\*(?:[ \t]+as[ \t]+[\w$]+)?|\{[^}]*\})[ \t]*from[ \t]*["'][^"'\n]+["'][ \t]*;?|export[ \t]+type[ \t]*\{[^}]*\}[ \t]*;?)/gm;
  for (const m of stripped.matchAll(IMPORT)) markSpan(m.index!, m.index! + m[0].length - 1);
  const TYPE_DECL = /^(?:export[ \t]+)?(?:declare[ \t]+)?(?:interface|type)[ \t]+[A-Za-z_$][\w$]*/gm;
  for (const m of stripped.matchAll(TYPE_DECL)) {
    const isInterface = /\binterface\b/.test(m[0]);
    let depth = 0;
    let opened = false;
    let i = m.index! + m[0].length;
    for (; i < stripped.length; i += 1) {
      const c = stripped[i]!;
      if (c === "{" || c === "(" || c === "[") {
        depth += 1;
        opened = true;
      } else if (c === "}" || c === ")" || c === "]") depth -= 1;
      if (depth === 0 && isInterface && opened) break;
      if (depth === 0 && !isInterface && c === ";") break;
      if (depth === 0 && !isInterface && c === "\n" && /^\S/.test(stripped.slice(i + 1, i + 2)) && !/^[|&=]/.test(stripped.slice(i + 1, i + 2))) break;
    }
    markSpan(m.index!, Math.min(i, stripped.length - 1));
  }
  return inert;
}

/** One file section of a `git diff -U0`. */
interface DiffFile {
  oldPath?: string;
  newPath?: string;
  hunks: Array<{ oldStart: number; oldCount: number; newStart: number; newCount: number }>;
}

function parseDiff(diffText: string): DiffFile[] {
  const out: DiffFile[] = [];
  let cur: DiffFile | undefined;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = { hunks: [] };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const old = /^--- (?:a\/(.+)|\/dev\/null)$/.exec(line);
    if (old) {
      cur.oldPath = old[1];
      continue;
    }
    const neu = /^\+\+\+ (?:b\/(.+)|\/dev\/null)$/.exec(line);
    if (neu) {
      cur.newPath = neu[1];
      continue;
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) {
      cur.hunks.push({
        oldStart: Number(h[1]),
        oldCount: h[2] === undefined ? 1 : Number(h[2]),
        newStart: Number(h[3]),
        newCount: h[4] === undefined ? 1 : Number(h[4]),
      });
    }
  }
  return out;
}

/** Where one changed file's executable edits land in the map's (base) coordinates. */
export interface ImpactTouch {
  path: string;
  /** An edit outside every function body: every loader is affected. */
  moduleScope: boolean;
  /** `start:end` keys of the innermost function bodies edited. */
  functions: string[];
  /** W1-T12508: an edited line itself changed after the map's sha, so the map has no place for it. */
  overlapsDrift?: true;
}

type IsWrapper = (row: readonly number[]) => boolean;

/** The innermost function whose BODY (strictly between its first and last line) holds `line`; for
 *  an insertion after old line `line`, the innermost function that holds the gap. A row `isWrapper` names is skipped. */
function innermost(rows: readonly number[][], line: number, insertion: boolean, isWrapper: IsWrapper = () => false): string | undefined {
  let best: number[] | undefined;
  for (const row of rows) {
    if (isWrapper(row)) continue;
    const [s, e] = row as [number, number];
    const inside = insertion ? s <= line && line < e : s < line && line < e;
    if (inside && (!best || e - s < best[1]! - best[0]!)) best = row;
  }
  return best ? `${best[0]}:${best[1]}` : undefined;
}

/** W1-T12508: the rows that are a module's wrapper and not a function: V8's own starts at line 1 and spans the file, and
 *  a bundler helper's starts at line 1 where no function does. Nearly every loader runs one, so a line it claimed would
 *  read as a function body they all executed. `lines` is the file's length on the map's sha; an unreadable text leaves
 *  the longest row to say it. */
function wrapperRows(rows: readonly number[][], base: string | undefined, lines: number | undefined): IsWrapper {
  const last = lines ?? rows.reduce((end, row) => Math.max(end, row[1]!), 0);
  const first = base === undefined ? undefined : stripComments(base, { keepLines: true }).split("\n", 1)[0]!;
  const startsFunction = first === undefined || /\bfunction\b|=>|\bclass\b/.test(first);
  return (row) => row[0] === 1 && (row[1]! >= last || !startsFunction);
}

/** W1-T12508: a base line as the map's line, or for an insertion the line it follows there; undefined where the file
 *  changed after the map's sha at that very place. `since` is the file's `git diff -U0 <map sha> <base>`. */
function mapPlacer(since: string): (line: number, insertion: boolean) => number | undefined {
  const file = parseDiff(since)[0];
  if (file && file.oldPath === undefined && file.hunks.length > 0) return () => undefined; // the map's sha has no such file
  const place = (line: number): number | undefined => {
    let shift = 0;
    for (const h of file?.hunks ?? []) {
      // With no new lines the hunk is a deletion after `newStart`; otherwise its new lines have no old place.
      if (h.newCount > 0 && line >= h.newStart && line < h.newStart + h.newCount) return undefined;
      if (line >= h.newStart + Math.max(h.newCount, 1)) shift += h.oldCount - h.newCount;
    }
    return line + shift;
  };
  return (line, insertion) => {
    if (!insertion) return place(line);
    const before = line === 0 ? 0 : place(line);
    const after = place(line + 1);
    if (before === undefined) return after === undefined ? undefined : after - 1;
    return after === undefined || after - 1 === before ? before : undefined; // lines deleted from this gap lie between
  };
}

const NEW_DECLARATION = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:(?:async\s+)?function\b|(?:abstract\s+)?class\b|(?:const\s+)?enum\b|(?:const|let|var)\b)/;

/** W1-T12508: whether the live lines among `count` head lines from `start` all belong to top-level declarations that lie
 *  whole inside them. Nothing on the base ran such text. */
function onlyNewDeclarations(statements: readonly TopLevelStatement[], start: number, count: number, live: readonly number[]): boolean {
  const added = statements.filter((s) => s.start >= start && s.end < start + count && !s.shared && NEW_DECLARATION.test(s.text));
  return live.every((line) => added.some((s) => s.start <= line && line <= s.end));
}

/** What {@link impactTouches} reads beside the diff and the map. */
interface TouchTexts {
  base: (path: string) => string | undefined;
  head: (path: string) => string | undefined;
  /** The file's `git diff -U0 <map sha> <base>` where it changed in between; absent, base lines are the map's. */
  sinceMap?: (path: string) => string | undefined;
}

/** Each changed CODE file's touches. Old-side lines are read in the base's coordinates and placed in the map's,
 *  inertness from the base and head texts; an unreadable text makes none of its lines inert. A hunk that only adds a new
 *  top-level declaration is inert too, and a module's wrapper row holds no line (W1-T12508). `shipped` keeps the rule
 *  {@link executedSuites} went live with, where neither holds, so CI's own selection does not move. */
export function impactTouches(diffText: string, map: ImpactMap, text: TouchTexts, shipped = false): ImpactTouch[] {
  const touches: ImpactTouch[] = [];
  for (const f of parseDiff(diffText)) {
    const path = f.oldPath;
    if (path === undefined || !IMPACT_CODE.test(path)) continue; // a new file: its importers' edits reach it
    const rows = map.files[path]?.functions ?? [];
    const touch: ImpactTouch = { path, moduleScope: false, functions: [] };
    touches.push(touch);
    if (f.newPath !== path) {
      touch.moduleScope = true; // deleted or renamed: every loader loses the module
      continue;
    }
    const baseText = text.base(path);
    const headText = text.head(path);
    const oldInert = baseText === undefined ? new Set<number>() : inertLines(baseText);
    const newInert = headText === undefined ? new Set<number>() : inertLines(headText);
    const since = text.sinceMap?.(path);
    const place = since === undefined ? (line: number) => line : mapPlacer(since);
    const drifted = since === undefined ? 0 : (parseDiff(since)[0]?.hunks ?? []).reduce((n, h) => n + h.oldCount - h.newCount, 0);
    const isWrapper = shipped ? undefined
      : wrapperRows(rows, baseText, baseText === undefined ? undefined : baseText.replace(/\n$/, "").split("\n").length + drifted);
    let statements: TopLevelStatement[] | undefined;
    const fnKeys = new Set<string>();
    for (const h of f.hunks) {
      const oldLines = Array.from({ length: h.oldCount }, (_, i) => h.oldStart + i);
      const newLines = Array.from({ length: h.newCount }, (_, i) => h.newStart + i);
      const liveOld = oldLines.filter((l) => !oldInert.has(l));
      const liveNew = newLines.filter((l) => !newInert.has(l));
      if (liveOld.length === 0 && liveNew.length === 0) continue;
      if (!shipped && liveOld.length === 0 && headText !== undefined &&
          onlyNewDeclarations(statements ??= topLevelStatements(headText), h.newStart, h.newCount, liveNew)) continue;
      const anchors: Array<[number, boolean]> = liveOld.length > 0
        ? liveOld.map((l) => [l, false])
        : h.oldCount > 0 ? oldLines.map((l) => [l, false]) : [[h.oldStart, true]];
      for (const [line, insertion] of anchors) {
        const mapped = place(line, insertion);
        if (mapped === undefined) {
          touch.overlapsDrift = true;
          continue;
        }
        const key = innermost(rows, mapped, insertion, isWrapper);
        if (key === undefined) touch.moduleScope = true;
        else fnKeys.add(key);
      }
    }
    touch.functions = [...fnKeys].sort();
  }
  return touches;
}

const SPAWN_IMPORT = /["'](?:node:)?(?:child_process|worker_threads)["']/;
/** A spawn of repo code rather than only `git`: node, tsx, a shell, a repo path, a worker. */
const CODE_SPAWN = /process\.execPath|["'`](?:node|tsx|bash|sh|npx|npm)["'`]|\bfork\s*\(|\bnew\s+Worker\s*\(|["'`](?:src|scripts|bin)\/[\w./-]+["'`]/;
/** A child env that sets NODE_V8_COVERAGE — blanked (the coverage-session-blanking census) or pointed
 *  elsewhere — so the child's report never reaches the map under the suite that spawned it. */
const COVERAGE_ENV = /\bNODE_V8_COVERAGE\s*[:=](?!=)/;

/** The suites `test` reaches whose own text, or a test/ helper they import, matches `matches`. */
function suitesReaching(files: ReadonlyMap<string, string>, matches: (text: string) => boolean): Set<string> {
  const stripped = new Map<string, string>();
  const text = (f: string) => {
    if (!stripped.has(f)) stripped.set(f, stripComments(files.get(f) ?? ""));
    return stripped.get(f)!;
  };
  const deps = (f: string) => {
    const out: string[] = [];
    for (const m of text(f).matchAll(/\b(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
      const base = new URL(m[1]!, `file:///${f}`).pathname.slice(1);
      const stem = base.replace(/\.(?:js|mjs|cjs)$/, "");
      const hit = [base, `${stem}.ts`, `${stem}.mts`, `${base}.ts`].find((c) => files.has(c));
      if (hit?.startsWith("test/") && !SUITE.test(hit)) out.push(hit);
    }
    return out;
  };
  const out = new Set<string>();
  for (const suite of files.keys()) {
    if (!SUITE.test(suite)) continue;
    const seen = new Set<string>();
    const queue = [suite];
    while (queue.length > 0) {
      const f = queue.shift()!;
      if (seen.has(f)) continue;
      seen.add(f);
      if (matches(text(f))) {
        out.add(suite);
        break;
      }
      queue.push(...deps(f));
    }
  }
  return out;
}

/** Suites whose children run repo code: the suite, or a test/ helper it imports, imports
 *  child_process or worker_threads AND spawns node, tsx, a shell, a repo path or a worker. A suite
 *  that only shells `git` is not one (W1-T6108). */
export function spawningSuites(files: ReadonlyMap<string, string>): Set<string> {
  return suitesReaching(files, (t) => SPAWN_IMPORT.test(t) && CODE_SPAWN.test(t));
}

/** Suites whose children's coverage the map cannot credit whatever it was built from: the suite or
 *  a helper it imports sets NODE_V8_COVERAGE in a child env (blanked for a nested runner, or a raw
 *  directory of its own). */
export function uncreditableSpawners(files: ReadonlyMap<string, string>): Set<string> {
  return suitesReaching(files, (t) => SPAWN_IMPORT.test(t) && COVERAGE_ENV.test(t));
}

/** What the arm decides from, beside the selector's own input. */
export interface ImpactArmInput {
  map?: ImpactMap;
  /** Why `map` is absent, when it is. */
  mapProblem?: string;
  /** The `git diff -U0` of the change. */
  diffText: string;
  /** The map's sha against the change's base: commits between them (undefined when the base does
   *  not descend from the map, with `problem` saying so) and the paths changed in between. */
  drift: { distance?: number; changedSinceMap: readonly string[]; problem?: string };
  /** A file's text at the change's base, for inert-line detection. */
  baseText?: (path: string) => string | undefined;
  /** W1-T12508: one file's `git diff -U0` from the map's sha to the change's base; undefined when git gave none. */
  sinceMap?: (path: string) => string | undefined;
  stalenessBound?: number;
  /** W1-T12508: handed the arm as it was selected, for a caller that needs each suite's tier: a selection carries none. */
  onArm?: (arm: ImpactArm) => void;
}

/** What the selector already knows when it asks for the arm. */
export interface ImpactArmContext {
  changed: readonly string[];
  files: ReadonlyMap<string, string>;
  /** The floor's suites, the selection every non-map reason below is clipped to. */
  floor: readonly string[];
  pathReaders: readonly string[];
  pathNamers: readonly string[];
  recent: readonly string[];
  /** What the arm becomes on a fallback: the narrow selection when computed, else the floor. */
  fallback: readonly string[];
}

/** W1-T12508: why the arm holds a suite, most relevant first. A `loader` only loaded a module edited outside every
 *  function; the map cannot say what a `map-blind` suite executed. */
export const IMPACT_TIERS = ["changed", "executed", "path-reader", "loader", "map-blind", "recent"] as const;
export type ImpactTier = (typeof IMPACT_TIERS)[number];

export interface ImpactArm {
  suites: string[];
  /** Each suite's most relevant tier; absent on a fallback. */
  tiers?: Record<string, ImpactTier>;
  /** Set when the arm fell back, naming why. */
  fallback?: string;
  /** Suites selected only because they failed recently. */
  recentOnly: string[];
  reasons: string[];
}

const CODE_PATH = /^(?:src|scripts|bin)\/.*\.(?:ts|mts|mjs|js|cjs)$/;

/** Why no impact map can place `changed`, asked before one is fetched: a path it does not model, or no code at all. */
export function impactMapCannotPlace(changed: readonly string[]): string | undefined {
  return nonCodeInput(changed) ?? (changed.some((f) => CODE_PATH.test(f)) ? undefined : "the change edits no code file");
}

function nonCodeInput(changed: readonly string[]): string | undefined {
  const nonCode = changed.find((f) => !SUITE.test(f) && !CODE_PATH.test(f));
  return nonCode === undefined ? undefined : `non-code input ${nonCode} — the read map (W1-T6084) does not exist yet`;
}

/** Why the arm cannot speak for this change, or undefined when it can. */
function fallbackReason(input: ImpactArmInput, changed: readonly string[], bound: number): string | undefined {
  const map = input.map;
  if (!map) return `no impact map (${input.mapProblem ?? "none supplied"})`;
  if (input.drift.distance === undefined) {
    return `impact map ${map.sha.slice(0, 12)} is not an ancestor of the base (${input.drift.problem ?? "unknown"})`;
  }
  if (input.drift.distance > bound) {
    return `impact map ${map.sha.slice(0, 12)} is stale: ${input.drift.distance} commits behind the base, past its bound of ${bound}`;
  }
  const nonCode = nonCodeInput(changed);
  if (nonCode !== undefined) return nonCode;
  const since = new Set(input.drift.changedSinceMap);
  const drifted = changed.find((f) => CODE_PATH.test(f) && since.has(f) && input.sinceMap?.(f) === undefined);
  if (drifted !== undefined) return `${drifted} changed after the impact map's sha, so its line positions are not the map's`;
  if (input.diffText.trim() === "" && changed.some((f) => CODE_PATH.test(f))) return "no diff to place the change in the map";
  return undefined;
}

/** THE IMPACT ARM — see the file header. It decides from its arguments alone. */
export function impactArmSelection(input: ImpactArmInput, ctx: ImpactArmContext): ImpactArm {
  const arm = selectImpactArm(input, ctx);
  input.onArm?.(arm);
  return arm;
}

function selectImpactArm(input: ImpactArmInput, ctx: ImpactArmContext): ImpactArm {
  const fellBack = (fallback: string): ImpactArm =>
    ({ suites: [...ctx.fallback].sort(), fallback, recentOnly: [], reasons: [`impact arm fell back: ${fallback}`] });
  const fallback = fallbackReason(input, ctx.changed, input.stalenessBound ?? IMPACT_MAP_STALENESS_BOUND);
  if (fallback !== undefined) return fellBack(fallback);
  const map = input.map!;
  const since = new Set(input.drift.changedSinceMap);
  const touches = impactTouches(input.diffText, map, {
    base: input.baseText ?? (() => undefined),
    head: (p) => ctx.files.get(p),
    sinceMap: (p) => (since.has(p) ? input.sinceMap?.(p) : undefined),
  });
  const overlap = touches.find((t) => t.overlapsDrift);
  if (overlap) return fellBack(`${overlap.path} changed after the impact map's sha on a line this change edits, so that line has no place in the map`);
  const reasons = new Map<string, string>();
  const tiers = new Map<string, ImpactTier>();
  const pick = (s: string, why: string, tier: ImpactTier) => {
    if (!SUITE.test(s)) return;
    if (!reasons.has(s)) reasons.set(s, why);
    const held = tiers.get(s);
    if (held === undefined || IMPACT_TIERS.indexOf(tier) < IMPACT_TIERS.indexOf(held)) tiers.set(s, tier);
  };
  for (const f of ctx.changed) if (SUITE.test(f)) pick(f, "changed test", "changed");
  for (const s of ctx.pathReaders) pick(s, "reads a changed file by path", "path-reader");
  for (const s of ctx.pathNamers) pick(s, "names a changed file by path", "path-reader");
  const spawners = spawningSuites(ctx.files);
  const unloaded: string[] = [];
  for (const t of touches) {
    const file = map.files[t.path];
    if (!file) {
      unloaded.push(t.path); // loaded by no process on the map's sha; the floor's spawners cover it below
      continue;
    }
    if (t.moduleScope) for (const i of file.loadedBy) pick(map.suites[i]!, `loads ${t.path} (module-scope edit)`, "loader");
    for (const row of file.functions) {
      if (!t.functions.includes(`${row[0]}:${row[1]}`)) continue;
      for (const i of row.slice(2)) pick(map.suites[i]!, `executed ${t.path}:${row[0]}-${row[1]}`, "executed");
    }
  }
  const known = new Set(map.suites);
  const uncreditable = uncreditableSpawners(ctx.files);
  const credited = map.spawnCredited === undefined ? undefined : new Set(map.spawnCredited.map((i) => map.suites[i]));
  const blind = (s: string, why: string) => pick(s, why, "map-blind");
  for (const s of ctx.floor) {
    if (uncreditable.has(s)) blind(s, "sets NODE_V8_COVERAGE for its children, so the map cannot credit them; the floor reaches it");
    else if (spawners.has(s) && credited === undefined) blind(s, "spawns children the map cannot credit (it predates child attribution); the floor reaches it");
    else if (spawners.has(s) && !credited!.has(s)) blind(s, "spawns repo code but the map credits it no child report; the floor reaches it");
    else if (spawners.has(s) && unloaded.length > 0) blind(s, `spawns repo code and ${unloaded[0]} is loaded by no process on the map's sha; the floor reaches it`);
    else if (!known.has(s)) blind(s, "absent from the impact map; the floor reaches it");
    else if (since.has(s)) blind(s, "changed after the impact map's sha; the floor reaches it");
  }
  for (const s of ctx.recent) pick(s, "failed recently", "recent");
  const suites = [...reasons.keys()].sort();
  return {
    suites,
    tiers: Object.fromEntries(suites.map((s) => [s, tiers.get(s)!])),
    recentOnly: suites.filter((s) => reasons.get(s) === "failed recently"),
    reasons: suites.map((s) => `${s}: ${reasons.get(s)}`),
  };
}

type Run = (cmd: string, args: string[], opts: { cwd: string; encoding: "utf8" }) => { status: number | null; stdout: string; stderr: string };
/** W1-T18629: src/run-task.ts is over the 1 MiB a spawn returns by default, so its text and any diff that large read as failed. */
const defaultRun: Run = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, maxBuffer: 1 << 28 });
/** Git in the checkout at `root`, and one file's text at a ref: undefined when git has none. */
const gitIn = (root: string, run: Run) => (args: string[]) => run("git", args, { cwd: root, encoding: "utf8" });
const textAt = (root: string, run: Run, ref: string) => (path: string): string | undefined => {
  const r = gitIn(root, run)(["show", `${ref}:${path}`]);
  return r.status === 0 ? r.stdout : undefined;
};

/** The map's drift against `base` in `root`: whether the base descends from the map's sha, how
 *  many commits apart, and what changed between. A git failure is a named problem, never a zero. */
export function impactDrift(root: string, mapSha: string, base: string, run: Run = defaultRun): ImpactArmInput["drift"] {
  const git = gitIn(root, run);
  const anc = git(["merge-base", "--is-ancestor", mapSha, base]);
  if (anc.status === 1) return { changedSinceMap: [], problem: `${base} does not descend from ${mapSha}` };
  if (anc.status !== 0) return { changedSinceMap: [], problem: `git merge-base failed: ${(anc.stderr ?? "").trim().slice(0, 200)}` };
  const count = git(["rev-list", "--count", `${mapSha}..${base}`]);
  const names = git(["diff", "--name-only", mapSha, base]);
  if (count.status !== 0 || names.status !== 0) {
    return { changedSinceMap: [], problem: `git could not measure the drift: ${(count.stderr || names.stderr || "").trim().slice(0, 200)}` };
  }
  return { distance: Number(count.stdout.trim()), changedSinceMap: names.stdout.split("\n").map((l) => l.trim()).filter(Boolean) };
}

/** Everything the arm needs for a checkout: the map at `mapPath`, its drift against `base`, and the
 *  base's texts and each drifted file's own diff read through git. */
export function readImpactArmInput(root: string, mapPath: string, base: string, diffText: string, run: Run = defaultRun): ImpactArmInput {
  const { map, problem } = readImpactMap(mapPath);
  const drift = map ? impactDrift(root, map.sha, base, run) : { changedSinceMap: [] };
  const since = new Map<string, string | undefined>();
  const sinceMap = (path: string): string | undefined => {
    if (!since.has(path)) {
      const r = gitIn(root, run)(["diff", "-U0", "--no-renames", map!.sha, base, "--", path]);
      since.set(path, r.status === 0 ? r.stdout : undefined);
    }
    return since.get(path);
  };
  return { ...(map ? { map, sinceMap } : { mapProblem: problem }), diffText, drift, baseText: textAt(root, run, base) };
}

/** W1-T18629: how many suites may have executed a changed function (or loaded a changed module) before that says
 *  nothing about which of them asserts on it. MEASURED 2026-12-24 on 39 real failures the narrow selection missed in
 *  seven days: 200 picks 13 of them for 15.7 more test minutes a pull request (on 170); 300 picks the same 13 for
 *  19.4, and 2,000 picks 19 for 45. Code that more suites run is left to the full run on main.
 *  PRIMARY CONTROL: it alone decides whether a changed function adds its suites. */
export const EXECUTED_SUITE_LIMIT = 200;

/** Changed code the limit withheld, and how many suites ran it. */
export type OverLimit = ({ constant: string } | { function: string } | { text: string }) & { suites: number };

/** W1-T19672: how many of the suites that ran a changed function past {@link EXECUTED_SUITE_LIMIT} may name one piece of
 *  the text a change edits before that says nothing about which of them asserts on it.
 *  MEASURED 2026-12-28 on 280 merged pull requests: 81 changed such a function, and 40 adds none to half of them, 3 suites on
 *  average and 53 at most. On #25070 it adds the one that turned main red.
 *  PRIMARY CONTROL: it alone decides whether a piece of changed text adds its suites. */
export const NAMED_TEXT_SUITE_LIMIT = 40;

/** The suites that ran the changed code when the map was taken, or why there is no answer. */
export interface ExecutedSuites {
  suites: string[];
  /** W1-T19135: each changed constant whose users more than the limit of suites ran, with that count; it added none for them.
   *  W1-T19401: each changed function that more than the limit ran as well, by the same rule.
   *  W1-T19672: and each piece of changed text that more than {@link NAMED_TEXT_SUITE_LIMIT} of those suites name. */
  overLimit?: OverLimit[];
  problem?: string;
}

/** W1-T18629: the suites `map` saw execute a changed function body, or load a file changed outside one, wherever at
 *  most `limit` suites did. It answers only "this suite ran that code", so a caller may ADD these suites to a selection
 *  and may never drop one because it is absent here. `diffText` runs from the map's own sha to the change, so its old
 *  lines are the map's lines even where main moved a changed file since. */
export function executedSuites(
  diffText: string,
  map: ImpactMap,
  text: { base: (path: string) => string | undefined; head: (path: string) => string | undefined },
  limit = EXECUTED_SUITE_LIMIT,
  withheld?: (skipped: OverLimit) => void,
): string[] {
  const picked = new Set<string>();
  const take = (ids: readonly number[]) => {
    if (ids.length <= limit) for (const i of ids) picked.add(map.suites[i]!);
  };
  for (const touch of impactTouches(diffText, map, text, true)) {
    const file = map.files[touch.path];
    if (!file) continue; // no process loaded it on the map's sha, so no suite is known to run it
    if (touch.moduleScope) take(file.loadedBy);
    const edited = new Set(touch.functions);
    for (const row of file.functions) if (edited.has(`${row[0]}:${row[1]}`)) take(row.slice(2));
    if (!withheld) continue;
    for (const row of sourceFunctions(file)) {
      if (!edited.has(`${row[0]}:${row[1]}`) || row.length - 2 <= limit) continue;
      withheld({ function: functionLabel(touch.path, text.base(touch.path), row[0]!), suites: row.length - 2 });
    }
  }
  return [...picked].filter((s) => SUITE.test(s)).sort();
}

/** W1-T19401: `path#name` for the function that starts on `line`, or `path:line` where that line names none. The map
 *  keeps lines and no names, so the name is read from the text of the map's own commit. */
function functionLabel(path: string, base: string | undefined, line: number): string {
  const first = base?.split("\n")[line - 1] ?? "";
  const name = /\bfunction\s*\*?\s*([\w$]+)/.exec(first)?.[1] ?? /\b(?:const|let|var)\s+([\w$]+)[^=]*=/.exec(first)?.[1];
  return name === undefined ? `${path}:${line}` : `${path}#${name}`;
}

/** One top-level statement: its first line as code, and its lines, 1-based and inclusive. */
interface TopLevelStatement {
  text: string;
  start: number;
  end: number;
  /** More code follows it on one of its own lines. */
  shared: boolean;
}

function topLevelStatements(content: string): TopLevelStatement[] {
  const lines = maskLiterals(stripComments(content, { keepLines: true })).split("\n");
  const found: TopLevelStatement[] = [];
  let open: TopLevelStatement | undefined;
  let depth = 0;
  lines.forEach((line, i) => {
    if (depth <= 0 && /^[^\s)\]}]/.test(line)) found.push((open = { text: line, start: i + 1, end: i + 1, shared: false }));
    if (open && line.trim() !== "") open.end = i + 1;
    for (let at = 0; at < line.length; at += 1) {
      const c = line[at]!;
      if ("([{".includes(c)) depth += 1;
      else if (")]}".includes(c)) depth -= 1;
      // A block's `}` ends a function or class, unless more of its type follows; an initializer runs on to its `;`.
      if (!open || depth !== 0 || (c !== ";" && c !== "}")) continue;
      const rest = line.slice(at + 1);
      if (c === ";" ? /[^\s;]/.test(rest) : /^\s*[\w$("'`]/.test(rest) && !/^(?:export\s+)?(?:const|let|var)\b/.test(open.text)) open.shared = true;
    }
  });
  return found;
}

/** A top-level variable and the lines of its whole statement, 1-based and inclusive. */
interface TopLevelConstant { name: string; start: number; end: number }

/** The top-level `const`, `let` and `var` declarations of `content` that hold data. One that holds a function is left
 *  out: the map has its body, so an edit inside it is a changed function already. */
function topLevelConstants(content: string): TopLevelConstant[] {
  return topLevelStatements(content).flatMap(({ text, start, end }) => {
    const m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(text);
    return m && !/=\s*(?:async\b\s*)?(?:\(|<|function\b|[\w$]+\s*=>)/.test(text) ? [{ name: m[1]!, start, end }] : [];
  });
}

/** `file`'s function rows without the build's own helpers. A bundled module's helpers are mapped to spans that start at
 *  its first line and cover the code below, and every loader runs them: 224 of the 1,180 files of the 2026-12-26 map
 *  hold one. Such a row would claim a constant, or an import, as the body of a function. */
function sourceFunctions(file: ImpactMap["files"][string]): number[][] {
  return file.functions.filter((row) => row[0]! > 1 || row.length - 2 < file.loadedBy.length);
}

/** The changed constants of `diffText`, as `path` and `name`, in files that more than `limit` suites load. In any other
 *  file {@link executedSuites} already takes every loader. Lines are the map's, so a constant new to the map has none. */
function changedConstants(
  diffText: string,
  map: ImpactMap,
  text: { base: (path: string) => string | undefined; head: (path: string) => string | undefined },
  limit: number,
): Array<{ path: string; name: string }> {
  const changed: Array<{ path: string; name: string }> = [];
  for (const f of parseDiff(diffText)) {
    const path = f.oldPath;
    if (path === undefined || f.newPath !== path || map.files[path] === undefined || map.files[path].loadedBy.length <= limit) continue;
    const base = text.base(path);
    const head = text.head(path);
    if (base === undefined || head === undefined) continue;
    const rows = sourceFunctions(map.files[path]);
    const oldInert = inertLines(base);
    const newInert = inertLines(head);
    const live = (start: number, count: number, inert: Set<number>) => Array.from({ length: count }, (_, i) => start + i).some((l) => !inert.has(l));
    const hunks = f.hunks.filter((h) => live(h.oldStart, h.oldCount, oldInert) || live(h.newStart, h.newCount, newInert));
    for (const c of topLevelConstants(base)) {
      // A line inside a function the constant holds is that function's edit, which the map credits by itself.
      const edited = hunks.some((h) => h.oldCount === 0
        ? c.start <= h.oldStart && h.oldStart < c.end && innermost(rows, h.oldStart, true) === undefined
        : Array.from({ length: h.oldCount }, (_, i) => h.oldStart + i)
          .some((l) => c.start <= l && l <= c.end && innermost(rows, l, false) === undefined));
      if (edited) changed.push({ path, name: c.name });
    }
  }
  return changed;
}

/** W1-T19135: the suites that ran a function USING a changed top-level constant. A constant has no body the map could
 *  credit, only its file's loaders, so a constant in a widely loaded file picked nothing: core #24315 added two lines to
 *  GUARD_CRITERION_RULES, which 4,615 suites load, and turned an inbox suite red on main that no job of the pull request had
 *  run. A use inside another constant follows that one in turn. `limit` holds for each user, and again for all users of
 *  one constant together; what it withholds is reported, never a failure. A use counts only in the constant's own file
 *  or one that imports a module of that file name, so a namesake elsewhere, or a use through a re-export, is not seen. */
function constantUserSuites(
  changed: ReadonlyArray<{ path: string; name: string }>,
  map: ImpactMap,
  uses: (names: readonly string[]) => Array<{ path: string; line: number; text: string }>,
  base: (path: string) => string | undefined,
  limit: number,
): { suites: string[]; overLimit: OverLimit[] } {
  const sources = new Map<string, { text: string; lines: string[]; constants: TopLevelConstant[] } | undefined>();
  const sourceOf = (path: string) => {
    if (!sources.has(path)) {
      const content = base(path);
      sources.set(path, content === undefined ? undefined : { text: content, lines: stripComments(content, { keepLines: true }).split("\n"), constants: topLevelConstants(content) });
    }
    return sources.get(path);
  };
  const picked = new Set<number>();
  const overLimit: OverLimit[] = [];
  for (const root of changed) {
    const taken = new Set<number>();
    const withheld = new Set<number>();
    const seen = new Set([`${root.path}#${root.name}`]);
    let next = [root];
    while (next.length > 0) {
      const now = next;
      next = [];
      const hits = uses([...new Set(now.map((c) => c.name))]);
      for (const c of now) {
        const word = new RegExp(`(?<![\\w$])${c.name.replaceAll("$", "\\$")}(?![\\w$])`);
        const module = `/${c.path.slice(c.path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "")}.`;
        for (const hit of hits) {
          const file = map.files[hit.path];
          if (!file || !word.test(hit.text)) continue;
          const source = sourceOf(hit.path);
          // An import or a type is in no function and no constant, so only a comment has to be told apart here.
          if (!source || !word.test(source.lines[hit.line - 1] ?? "") || (hit.path !== c.path && !source.text.includes(module))) continue;
          let user: number[] | undefined;
          for (const row of sourceFunctions(file)) {
            if (row[0]! <= hit.line && hit.line <= row[1]! && (!user || row[1]! - row[0]! < user[1]! - user[0]!)) user = row;
          }
          if (user) {
            const ids = user.slice(2);
            for (const id of ids) (ids.length <= limit ? taken : withheld).add(id);
            continue;
          }
          const holder = source.constants.find((d) => d.start <= hit.line && hit.line <= d.end);
          if (!holder || seen.has(`${hit.path}#${holder.name}`)) continue;
          seen.add(`${hit.path}#${holder.name}`);
          next.push({ path: hit.path, name: holder.name });
        }
      }
    }
    if (taken.size > limit) for (const id of taken) withheld.add(id);
    else for (const id of taken) picked.add(id);
    if (withheld.size > 0) overLimit.push({ constant: `${root.path}#${root.name}`, suites: withheld.size });
  }
  return { suites: [...picked].map((i) => map.suites[i]!).filter((s) => SUITE.test(s)).sort(), overLimit };
}

/** The pieces of text in the quoted strings, templates and patterns of `line` that a test can assert on: a joined word
 *  such as `grep-absent` or `NODE_OPTIONS`, and each three words in a row. */
function textPieces(line: string): string[] {
  const pieces: string[] = [];
  for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`|\/((?:[^/\\]|\\.)+)\/[a-z]*/g)) {
    const text = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
    for (const w of text.matchAll(/[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+/g)) if (w[0].length >= 8) pieces.push(w[0]);
    for (const w of text.matchAll(/(?<![\w-])(?=([A-Za-z]+ [A-Za-z]+ [A-Za-z]+)(?![\w-]))/g)) if (w[1]!.length >= 12) pieces.push(w[1]!);
  }
  return pieces;
}

/** W1-T19672: of the suites that ran a changed function past the limit, those that name a piece of the text its change edits.
 *  Core #25070 made a refusal quote another reason. 436 suites ran that code, so the map added none, and the one that
 *  still expected the old words turned main red. `own` says whether the change itself edits a line, since the diff runs from
 *  the map's sha and also holds what main merged since. `naming` finds the test lines that hold a piece; it answers only "this
 *  suite names that text", so a change of behaviour with no changed text adds nothing here. */
function namedTextSuites(
  diffText: string,
  map: ImpactMap,
  text: { base: (path: string) => string | undefined; head: (path: string) => string | undefined },
  own: (path: string, edited: string) => boolean,
  naming: (pieces: readonly string[]) => Array<{ path: string; text: string }>,
): { suites: string[]; overLimit: OverLimit[] } {
  const ranBy = new Map<string, Set<number>>();
  for (const f of parseDiff(diffText)) {
    const path = f.oldPath;
    const file = path === undefined || f.newPath !== path ? undefined : map.files[path];
    if (!file) continue;
    // Whether a line is the change's own is asked of its raw text, and what it says is read without its comments.
    const linesOf = (content = "") => {
      const raw = content.split("\n");
      return stripComments(content, { keepLines: true }).split("\n").map((l, i) => (own(path!, raw[i] ?? "") ? l : ""));
    };
    const before = linesOf(text.base(path!));
    const after = linesOf(text.head(path!));
    const rows = sourceFunctions(file);
    for (const h of f.hunks) {
      const held = h.oldCount === 0 ? [innermost(rows, h.oldStart, true)]
        : Array.from({ length: h.oldCount }, (_, i) => innermost(rows, h.oldStart + i, false));
      const wide = rows.filter((row) => row.length - 2 > EXECUTED_SUITE_LIMIT && held.includes(`${row[0]}:${row[1]}`));
      if (wide.length === 0) continue;
      const edited = [...before.slice(h.oldStart - 1, h.oldStart - 1 + h.oldCount), ...after.slice(h.newStart - 1, h.newStart - 1 + h.newCount)];
      for (const piece of edited.flatMap(textPieces)) {
        const ran = ranBy.get(piece) ?? new Set<number>();
        for (const row of wide) for (const id of row.slice(2)) ran.add(id);
        ranBy.set(piece, ran);
      }
    }
  }
  const picked = new Set<string>();
  const overLimit: OverLimit[] = [];
  if (ranBy.size === 0) return { suites: [], overLimit };
  const lines = naming([...ranBy.keys()]);
  for (const [piece, ran] of ranBy) {
    const names = new Set(lines.filter((l) => l.text.includes(piece)).map((l) => l.path));
    const suites = [...ran].map((id) => map.suites[id]!).filter((s) => names.has(s) && SUITE.test(s));
    if (suites.length > NAMED_TEXT_SUITE_LIMIT) overLimit.push({ text: piece, suites: suites.length });
    else for (const s of suites) picked.add(s);
  }
  return { suites: [...picked].sort(), overLimit };
}

/** Whether the change under test edits a line of `path`: HEAD against its first parent, as the pull request's merge commit
 *  is compared for the short selection. With no answer every line counts, which can only add suites. */
function ownLines(root: string, run: Run, code: readonly string[]): (path: string, edited: string) => boolean {
  const r = gitIn(root, run)(["diff", "-U0", "--no-renames", "HEAD^1", "HEAD", "--", ...code]);
  if (r.status !== 0) return () => true;
  const own = new Set<string>();
  let path = "";
  for (const line of r.stdout.split("\n")) {
    const file = /^(?:---|\+\+\+) [ab]\/(.+)$/.exec(line);
    if (file) path = file[1]!;
    else if (/^[-+]/.test(line)) own.add(`${path}\n${line.slice(1)}`);
  }
  return (at, edited) => own.has(`${at}\n${edited}`);
}

/** The lines of `ref` under `dirs` that hold one of `names`. Exit 1 is git's "no match"; anything else is a problem. */
function linesAt(root: string, run: Run, ref: string, dirs: readonly string[], how: readonly string[], what: string, failed: (problem: string) => void) {
  return (names: readonly string[]): Array<{ path: string; line: number; text: string }> => {
    const r = gitIn(root, run)(["grep", "-n", "-I", ...how, "-F", ...names.flatMap((n) => ["-e", n]), ref, "--", ...dirs]);
    if (r.status !== 0 && r.status !== 1) failed(`git could not look for ${what.replace("#", String(names.length))}: ${(r.stderr ?? "").trim().slice(0, 200)}`);
    return (r.status === 0 ? r.stdout : "").split("\n").flatMap((line) => {
      const m = /^[^:]+:([^:]+):(\d+):(.*)$/.exec(line);
      return m ? [{ path: m[1]!, line: Number(m[2]), text: m[3]! }] : [];
    });
  };
}

/** {@link executedSuites} for a checkout: the map at `mapPath`, and each changed code file's text and diff read through
 *  git, and beside them the suites that ran a user of a changed constant or name changed text. A missing map or a failed diff is a named
 *  problem with no suites, so the caller's selection stands; a failed look for users keeps the rest. */
export function readExecutedSuites(root: string, mapPath: string, changed: readonly string[], run: Run = defaultRun): ExecutedSuites {
  const { map, problem } = readImpactMap(mapPath);
  if (!map) return { suites: [], problem: problem! };
  const code = changed.filter((f) => map.files[f] !== undefined);
  if (code.length === 0) return { suites: [] };
  const diff = gitIn(root, run)(["diff", "-U0", "--no-renames", map.sha, "HEAD", "--", ...code]);
  if (diff.status !== 0) return { suites: [], problem: `git could not compare HEAD with the map's ${map.sha}: ${(diff.stderr ?? "").trim().slice(0, 200)}` };
  const text = { base: textAt(root, run, map.sha), head: textAt(root, run, "HEAD") };
  const overLimit: OverLimit[] = [];
  const ran = executedSuites(diff.stdout, map, text, EXECUTED_SUITE_LIMIT, (skipped) => overLimit.push(skipped));
  let lost: string | undefined;
  const users = constantUserSuites(changedConstants(diff.stdout, map, text, EXECUTED_SUITE_LIMIT), map,
    linesAt(root, run, map.sha, ["src", "scripts", "bin"], ["-w"], "the users of # constant(s)", (why) => { lost = why; }), text.base, EXECUTED_SUITE_LIMIT);
  const named = namedTextSuites(diff.stdout, map, text, ownLines(root, run, code), linesAt(root, run, "HEAD", ["test"], [], "the tests that name # pieces of changed text", (why) => { lost = why; }));
  overLimit.push(...users.overLimit, ...named.overLimit);
  return {
    suites: [...new Set([...ran, ...users.suites, ...named.suites])].sort(),
    ...(overLimit.length === 0 ? {} : { overLimit }),
    ...(lost === undefined ? {} : { problem: lost }),
  };
}
