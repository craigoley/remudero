/**
 * The daemon-loop walk shared by the loop censuses (W1-T5689's sync-spawn census, W1-T9651's wall-clock child
 * census). ONE copy, so two censuses that claim the same reach can never drift apart.
 *
 * Population unit: every top-level function (declaration or arrow const) in tracked src, comments stripped.
 * Reach: the name-based fixed point seeded from a function name (the censuses seed `daemonCommand`). The
 * reach is name-based, so it is an upper bound.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { parseSync } from "@swc/core";

export interface Fn {
  name: string;
  file: string;
  body: string;
}

interface SyntaxNode {
  type?: string;
  span?: { start: number; end: number };
  value?: string | SyntaxNode;
  ctxt?: number;
  id?: SyntaxNode;
  init?: SyntaxNode;
  key?: SyntaxNode;
  left?: SyntaxNode;
  pat?: SyntaxNode;
  property?: SyntaxNode;
  properties?: SyntaxNode[];
}

const PROPERTY_KEYS = new Set(["KeyValueProperty", "KeyValuePatternProperty", "MethodProperty", "GetterProperty", "SetterProperty"]);
const TYPE_FIELDS = new Set(["typeAnnotation", "typeParams", "typeParameters", "typeArguments", "returnType", "superTypeParams", "implements"]);

/** Blank non-value identifiers while preserving the offsets used to split object initializers. */
function referenceText(source: string): string {
  const tree = parseSync(source, { syntax: "typescript", decorators: true });
  const omitted = new Set<SyntaxNode>();
  const identifiers: SyntaxNode[] = [];
  const localBindings = new Map<number, Set<string>>();
  function localBinding(id: SyntaxNode | undefined): void {
    if (id?.type !== "Identifier" || id.ctxt === undefined || typeof id.value !== "string") return;
    const bindings = localBindings.get(id.ctxt) ?? new Set<string>();
    bindings.add(id.value);
    localBindings.set(id.ctxt, bindings);
  }
  function visit(value: unknown, typeOnly = false): void {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, typeOnly);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const node = value as SyntaxNode;
    if (node.type === "Identifier") {
      identifiers.push(node);
      if (typeOnly) omitted.add(node);
    }
    if ((node.type === "MemberExpression" || node.type === "SuperPropExpression") && node.property?.type === "Identifier") {
      omitted.add(node.property);
    }
    if (PROPERTY_KEYS.has(node.type ?? "") && node.key?.type === "Identifier") {
      omitted.add(node.key);
    }
    // A destructured option refers to the passed-in property. Factory results can
    // hand over local functions that the column-0 extraction cannot see being returned.
    if (node.type === "VariableDeclarator" && node.id?.type === "ObjectPattern" &&
        (node.init?.type === "Identifier" || node.init?.type === "MemberExpression")) {
      for (const property of node.id.properties ?? []) {
        if (property.type === "AssignmentPatternProperty") localBinding(property.key);
        if (property.type === "KeyValuePatternProperty" && typeof property.value === "object") {
          const binding = property.value;
          localBinding(binding.type === "AssignmentPattern" ? binding.left : binding);
        }
      }
    }
    if (node.type === "Parameter") localBinding(node.pat);
    const typeDeclaration = node.type === "TsInterfaceDeclaration" || node.type === "TsTypeAliasDeclaration";
    for (const [field, child] of Object.entries(node)) {
      if (child !== null && typeof child === "object" && field !== "span") {
        visit(child, typeOnly || typeDeclaration || TYPE_FIELDS.has(field));
      }
    }
  }
  visit(tree);
  for (const id of identifiers) {
    if (typeof id.value === "string" && localBindings.get(id.ctxt!)?.has(id.value)) omitted.add(id);
  }
  const bytes = Buffer.from(source);
  let position = 0;
  const pieces: string[] = [];
  for (const id of [...omitted].sort((a, b) => a.span!.start - b.span!.start)) {
    const { start, end } = id.span!;
    if (start <= position) continue;
    pieces.push(bytes.toString("utf8", position, start - 1), bytes.toString("utf8", start - 1, end - 1).replace(/[^\n]/g, " "));
    position = end - 1;
  }
  pieces.push(bytes.toString("utf8", position));
  return pieces.join("");
}

const referenceBodies = new WeakMap<Fn, string>();

/** Blank comment lines, keeping line numbers. Block comments are recognised only where they START a
 *  line: a naive `/\*...\*\/` regex also fires on glob strings such as "src/**\/*.ts" and swallows code. */
export function stripComments(source: string): string {
  let inBlock = false;
  return source
    .split("\n")
    .map((line) => {
      if (inBlock) {
        if (line.includes("*/")) inBlock = false;
        return "";
      }
      if (/^\s*\/\*/.test(line)) {
        if (!line.includes("*/", line.indexOf("/*") + 2)) inBlock = true;
        return "";
      }
      return /^\s*\/\//.test(line) ? "" : line;
    })
    .join("\n");
}

export function trackedSourceFiles(): string[] {
  const sub = "ls" + "-files";
  return execFileSync("git", [sub, "src/**/*.ts", "src/*.ts"], { encoding: "utf8" }).split("\n").filter(Boolean).sort();
}

/** W1-T9615: a column-0 object-literal const (`const defaultPreflightChecks = {`). Its member arrows are not
 *  functions to {@link topLevelFunctions}, so a name reached only through one (plan-pr-emitter's `runInTree`, the
 *  sync preflight's in-tree spawn) is invisible to the function-only walk. */
const OBJECT_DECL = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{/;

/** W1-T9701: the node that holds what a module evaluates at import. Not identifier-shaped, so no body names it and
 *  no seeded walk reaches it. */
export const MODULE_LOAD = "<module-load>";

/** `key: callee(` or `key: new Callee(` at the start of a member: the initializer calls it while the module loads. */
const CALL_VALUED_MEMBER = /^\s*(?:[\w$]+|"[^"]*"|'[^']*')\s*:\s*(?:new\s+)?(?!async\b|function\b)[A-Za-z_$][\w$.]*\s*\(/;

/** The `new` flag and the callee path of a call-valued member. */
const CALLEE = /^\s*(?:[\w$]+|"[^"]*"|'[^']*')\s*:\s*(new\s+)?([A-Za-z_$][\w$.]*)\s*\(/;

/** The declared return type of a `function` declaration: what follows the parameter list's `)` and a `:`, up to the
 *  body's `{`. `null` when it declares none. */
function declaredReturnType(body: string): string | null {
  if (!/^(?:export\s+)?(?:async\s+)?function\b/.test(body)) return null;
  let k = body.indexOf("(");
  if (k < 0) return null;
  for (let depth = 0; k < body.length; k++) {
    if (body[k] === "(") depth++;
    else if (body[k] === ")" && --depth === 0) break;
  }
  const after = /^\s*:/.exec(body.slice(k + 1));
  if (!after) return null;
  let end = k + 1 + after[0].length;
  for (let depth = 0; end < body.length; end++) {
    const c = body[end]!;
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === "{" && depth === 0) break;
  }
  return body.slice(k + 1 + after[0].length, end).trim();
}

/**
 * W1-T9737: the column-0 functions whose result is itself a function, found structurally (no function is named):
 * the body returns an arrow or a `function`, or returns an identifier that is a local or column-0 function, or the
 * declared return type is a function type or `typeof <column-0 function>`. A body that merely contains a returning
 * arrow also counts: the walk is an upper bound, and a false factory only keeps a member as reach.
 */
export function factoryNames(fns: readonly Fn[]): Set<string> {
  const names = new Set(fns.map((f) => f.name));
  const out = new Set<string>();
  const fnValue = (id: string, body: string) =>
    names.has(id) ||
    new RegExp(`\\bfunction\\s*\\*?\\s*${id.replace(/\$/g, "\\$")}\\b|\\b(?:const|let)\\s+${id.replace(/\$/g, "\\$")}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=>`).test(body);
  for (const f of fns) {
    const type = declaredReturnType(f.body);
    const typeofFn = type === null ? null : /^typeof\s+([A-Za-z_$][\w$]*)$/.exec(type);
    if (
      /\breturn\s+(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>|\breturn\s+(?:async\s+)?function\b/.test(f.body) ||
      (type !== null && /^(?:<[^>]*>\s*)?\([^]*\)\s*=>/.test(type)) ||
      (typeofFn !== null && names.has(typeofFn[1]!)) ||
      [...f.body.matchAll(/\breturn\s+([A-Za-z_$][\w$]*)\s*;/g)].some((m) => fnValue(m[1]!, f.body))
    ) {
      out.add(f.name);
    }
  }
  return out;
}

/**
 * W1-T9701: split an object-literal node at `open` (its literal's `{`) into what the const hands over and what runs at
 * module load. Kept as reach: every member that is a function (an arrow, a method, a `function`), a handed-over
 * value, and a call that is passed a function (a wrapper may run it later). Moved to module load: a call-valued member
 * with no function in it, and the code after the literal closes (a column-0 statement in the same node). Both halves
 * keep the body's length and newlines, so neither shifts what the other matches.
 */
export function splitObjectLiteral(body: string, open: number, factories: ReadonlySet<string> = new Set()): { reach: string; load: string } {
  const reach = body.split("");
  const load = body.replace(/[^\n]/g, " ").split("");
  const move = (from: number, to: number) => {
    for (let k = from; k < to; k++) {
      if (body[k] === "\n") continue;
      load[k] = body[k]!;
      reach[k] = " ";
    }
  };
  const member = (from: number, to: number) => {
    const text = body.slice(from, to);
    if (!CALL_VALUED_MEMBER.test(text) || /=>|\bfunction\b/.test(text)) return;
    const call = CALLEE.exec(text);
    // W1-T9737: a factory runs at load only to RETURN a function the loop calls later, so it stays reach.
    if (call && !call[1] && factories.has(call[2]!.split(".").pop()!)) return;
    move(from, to);
  };
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < body.length; i++) {
    const c = body[i]!;
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < body.length && body[j] !== c && (c === "`" || body[j] !== "\n")) j += body[j] === "\\" ? 2 : 1;
      i = j;
    } else if (c === "/" && body[i + 1] === "/") {
      while (i + 1 < body.length && body[i + 1] !== "\n") i++;
    } else if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0) {
        member(start, i);
        move(i + 1, body.length);
        break;
      }
    } else if (c === "," && depth === 1) {
      member(start, i);
      start = i + 1;
    }
  }
  return { reach: reach.join(""), load: load.join("") };
}

/** Column-0 function declarations (generators included) and column-0 arrow consts; a body runs to the
 *  next column-0 declaration (a closing brace at column 0 is NOT a boundary: a multi-line parameter type
 *  closes with one). `objectLiterals` also walks {@link OBJECT_DECL} bodies, split by {@link splitObjectLiteral}:
 *  what one evaluates at import goes to the {@link MODULE_LOAD} node. */
export function topLevelFunctions(opts: { objectLiterals?: boolean; valueReferences?: boolean } = {}): Fn[] {
  const fns: Fn[] = [];
  const decl =
    /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)|^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/;
  const NEXT_DECL = /^(?:export\s+|declare\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum|abstract)\b|^export\s/;
  // Object literals wait for the factory index, which needs every file's functions.
  const literals: { slot: number; name: string; file: string; body: string; references: string; open: number }[] = [];
  for (const file of trackedSourceFiles()) {
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    const lines = stripComments(source).split("\n");
    const referenceLines = opts.valueReferences ? stripComments(referenceText(source)).split("\n") : undefined;
    for (let i = 0; i < lines.length; i++) {
      const fn = decl.exec(lines[i]!);
      const m = fn ?? (opts.objectLiterals ? OBJECT_DECL.exec(lines[i]!) : null);
      if (!m) continue;
      let end = i + 1;
      while (end < lines.length && !NEXT_DECL.test(lines[end]!)) end++;
      const body = lines.slice(i, end).join("\n");
      const references = referenceLines?.slice(i, end).join("\n") ?? body;
      if (fn) {
        const entry = { name: (m[1] ?? m[2])!, file, body };
        referenceBodies.set(entry, references);
        fns.push(entry);
        continue;
      }
      literals.push({ slot: fns.length, name: m[1]!, file, body, references, open: m.index + m[0].length - 1 });
    }
  }
  if (literals.length === 0) return fns;
  const factories = factoryNames(fns);
  const out: Fn[] = [];
  let next = 0;
  for (let slot = 0; slot <= fns.length; slot++) {
    for (; next < literals.length && literals[next]!.slot === slot; next++) {
      const lit = literals[next]!;
      const { reach, load } = splitObjectLiteral(lit.body, lit.open, factories);
      for (const [name, body] of [[lit.name, reach], [MODULE_LOAD, load]] as const) {
        if (body.trim() === "") continue;
        const entry = { name, file: lit.file, body };
        const references = opts.valueReferences ? body.replace(/\S/g, (_, index: number) => lit.references[index]!) : body;
        referenceBodies.set(entry, references);
        out.push(entry);
      }
    }
    if (slot < fns.length) out.push(fns[slot]!);
  }
  return out;
}

const bodyNames = new WeakMap<Fn, readonly string[]>();
/** The value-position names in a body, each once. */
export function namesIn(fn: Fn): readonly string[] {
  let names = bodyNames.get(fn);
  if (names === undefined) {
    let text = referenceBodies.get(fn);
    if (text === undefined) {
      try {
        text = referenceText(fn.body);
      } catch (error) {
        // A planted census body can be a fragment or contain blanked templates. Keep its names conservatively.
        if (!(error instanceof Error) || !error.message.includes("Syntax Error")) throw error;
        text = fn.body;
      }
    }
    names = [...new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? [])];
    bodyNames.set(fn, names);
  }
  return names;
}

/** Name-based fixed point: a function is reachable when its name appears as a value in a reachable body. */
export function loopReachable(fns: Fn[], seed: string): Set<string> {
  const byName = new Map<string, Fn[]>();
  for (const f of fns) byName.set(f.name, [...(byName.get(f.name) ?? []), f]);
  const reached = new Set<string>([seed]);
  const queue = [seed];
  while (queue.length) {
    const name = queue.pop()!;
    for (const f of byName.get(name) ?? []) {
      for (const id of namesIn(f)) {
        if (byName.has(id) && !reached.has(id)) {
          reached.add(id);
          queue.push(id);
        }
      }
    }
  }
  return reached;
}

/** W1-T9615: `body` with string and template-literal text and trailing `//` comments blanked (a template's `${}`
 *  expressions are kept). The name walk reads every identifier-shaped word, so "origin/main" in a git argument or a
 *  comment reaches the CLI's `main`, and through it every function in src. A seeded reach only separates once they go. */
export function codeOnly(body: string): string {
  let code = codeOnlyTexts.get(body);
  if (code === undefined) codeOnlyTexts.set(body, code = blankedText(body));
  return code;
}
const codeOnlyTexts = new Map<string, string>();

/** A run of characters that mean nothing to {@link blankedText}: no quote, slash or brace. */
const PLAIN_RUN = /[^"'`/{}]+/y;

function blankedText(body: string): string {
  let out = "";
  const braces: number[] = [];
  let inTemplate = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (inTemplate) {
      if (c === "\\") i++;
      else if (c === "`") { inTemplate = false; out += '""'; }
      else if (c === "$" && body[i + 1] === "{") { inTemplate = false; braces.push(0); out += " "; i++; }
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < body.length && body[j] !== c && body[j] !== "\n") j += body[j] === "\\" ? 2 : 1;
      out += '""';
      i = j;
    } else if (c === "`") inTemplate = true;
    else if (c === "/" && body[i + 1] === "/") {
      while (i + 1 < body.length && body[i + 1] !== "\n") i++;
    } else if (c === "/" && body[i + 1] === "*") {
      const close = body.indexOf("*/", i + 2);
      i = close < 0 ? body.length : close + 1;
      out += " ";
    } else if (c === "/" && regexLiteralEnd(body, i, out) > i) {
      i = regexLiteralEnd(body, i, out);
      while (/[a-z]/.test(body[i + 1] ?? "")) i++;
      out += '""';
    } else if (braces.length > 0 && c === "}" && braces[braces.length - 1] === 0) {
      braces.pop();
      inTemplate = true;
      out += " ";
    } else {
      if (braces.length > 0 && c === "{") braces[braces.length - 1]!++;
      if (braces.length > 0 && c === "}") braces[braces.length - 1]!--;
      PLAIN_RUN.lastIndex = i;
      const run = PLAIN_RUN.exec(body)?.[0] ?? c;
      out += run;
      i += run.length - 1;
    }
  }
  return out;
}

/** W1-T9660: where the regex literal opening at `body[i]` closes, or -1 for a division. Read as a string, the backtick in
 *  worker-provider's `/[;&|`$><]/` opened a template that blanked assertOpenWeightToolBoundary's real `execFileSync`. */
function regexLiteralEnd(body: string, i: number, before: string): number {
  let k = before.length;
  while (k > 0 && /\s/.test(before[k - 1]!)) k--;
  const prev = before.slice(Math.max(0, k - 8), k);
  if (prev !== "" && !/[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) && !/(?:^|[^\w$])(?:return|typeof|case|void|in|of|throw|yield|await)$/.test(prev)) return -1;
  let inClass = false;
  for (let j = i + 1; j < body.length && body[j] !== "\n"; j++) {
    if (body[j] === "\\") j++;
    else if (body[j] === "[") inClass = true;
    else if (body[j] === "]") inClass = false;
    else if (body[j] === "/" && !inClass) return j;
  }
  return -1;
}

const censusWalks = new Map<boolean, Fn[]>();
/** W1-T12952: the walk a loop census reads, object-literal consts walked and strings and comments blanked
 *  ({@link codeOnly}), built once per mode. The daemon spawn census opts into value references.
 *  Other censuses use the text walk measured by their own baselines. */
export function loopCensusFunctions({ valueReferences = false } = {}): Fn[] {
  let census = censusWalks.get(valueReferences);
  if (census === undefined) {
    census = topLevelFunctions({ objectLiterals: true, valueReferences }).map((f) => {
      const entry = { ...f, body: codeOnly(f.body) };
      referenceBodies.set(entry, codeOnly(referenceBodies.get(f)!));
      return entry;
    });
    censusWalks.set(valueReferences, census);
  }
  return census.slice();
}
