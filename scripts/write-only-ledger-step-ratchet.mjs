#!/usr/bin/env node
// scripts/write-only-ledger-step-ratchet.mjs — W1-T14149 (rationale: this task's own plan shard).
//
// INVARIANT no-silent-loop: a ledger step newly written in src/ with no reader outside its writer
// file fails unless BASELINE_PATH declares it record-only with a reason. A decision row nothing
// reads is how a loop silently stops (`routing.experiment.result`, read only by its own writer).
//
// EMITTED: `log("a.b"` or a `step:` property holding a literal, a constant (bound, imported, or
// destructured from a host by its exported name) or a template of constants; undotted only on a
// ledger row. Both sides of `a ?? "x.y"` and of a conditional count, and so does a step helper's call.
// READ, in a file other than the writer: equality and switch cases on a step; `.has`, `.includes` and
// `.get` with a step; a step collection's membership check of a value that may hold a step (dotted
// steps only); a reader's `steps` list; read-step collections; prefixes, suffixes and raw JSON step
// patterns. Comments, console output and incidental literals do not read a step.
//
// THE RATCHET: `writeOnly` is today's debt and only shrinks against the merge base (on its first
// landing, against the merge base tree's own write-only steps). A new write-only step needs a reader
// or a `recordOnly` reason. It rides ci.yml's light gates and reports under comment-load-ratchet.
// TRAP: CI measures the MERGE ref, so main's drift could read as this diff's. A refusal is re-judged
// against the merge base's own tree: a step already write-only there, or a debt entry already read
// there, is inherited and only reported.
//
// FALSIFIER: test/ci/gates/a-new-ledger-step-nothing-reads-fails-ci.test.ts.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseSync } from "@swc/core";
// By its file, as src/lib/typescript-scanner.ts explains: the daemon's bundle hoists this import to its own start.
import { createScanner, SyntaxKind as K } from "../node_modules/typescript/dist/ast/index.js";
import { isMainModule } from "./lib/argv.mjs";
import { git } from "./lib/git.mjs";

export const GATE = "write-only-ledger-step";
export const BASELINE_PATH = "scripts/write-only-ledger-step-baseline.json";
export const DEFAULT_BASE_REF = "origin/main";
/** The step decoder (W1-T2764): its rows describe a step's meaning and writer, and nothing reads them to decide. */
export const REGISTRY_FILES = new Set(["src/lib/ledger-steps.ts"]);

const SOURCE_RE = /^src\/.+\.(?:ts|mts|mjs)$/;
const STEP_RE = /^[a-z][a-z0-9_]*(?:[.:-][a-z0-9_]+)*$/;
/**
 * A `step:` literal on an object that is not a ledger row must be dotted. The undotted ones off a
 * row are printed actions (`{ step: "copy" }` in src/lib/plan-task-move.ts), a run's phase table
 * (`{ step: "fix_rung", owner }` in src/run-task.ts) and a review exit (`{ step: "view" }`); on a
 * row an undotted step is as real as a dotted one (`step: "dispatch_wip_observed"`).
 */
const DOTTED_STEP_RE = /^(?=[^.]*\.)[a-z][a-z0-9_]*(?:[.:-][a-z0-9_]+)*$/;
/** LedgerLine (src/lib/ledger.ts) requires both: an object carrying either is shaped as a ledger row. */
const ROW_IDENTITY_KEYS = ["run_id", "task_id"];
/** A call that appends its object argument to a ledger: append, appendLedger, appendLine, writeLedger, `opts.ledger?.(row)`. */
const LEDGER_APPEND_RE = /^(?:append\w*|write\w*Ledger\w*|ledger)$/;
/** `a ?? b` and `a || b` evaluate to `a` whenever it is set: a read of `a` with a fallback. */
const FALLBACK_OPERATORS = new Set(["??", "||"]);
const RAW_STEP_RE = /"step"\s*:\s*"((?:[a-z0-9_.:-]|\\\.)+)"/g;
const RAW_STEP_ALTERNATIVES_RE = /"step"\s*:\s*"\((?:\?:)?((?:[a-z0-9_:|-]|\\\.)+)\)"/g;
const REGEX_PREFIX_RE = /^\^((?:[a-z0-9_:-]|\\\.)+)(\$)?$/;
const READ_STEPS_NAME_RE = /(?:^|_)READ_STEPS?$/;
const CONSTANT_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const EQUALITY = new Set(["===", "!==", "==", "!="]);
const MATCH_METHODS = new Set(["includes", "startsWith", "endsWith", "indexOf", "match", "matchAll", "search"]);
const PREDICATE_METHODS = new Set(["some", "every", "find", "findIndex", "filter"]);
const READER_QUERY_KEYS = new Set([
  "refuseIncomplete", "requireArchives", "rotationRecords", "rotationWindowMs", "minRotations", "maxRotations",
  "liveFirst", "readLiveRecords", "liveRecords", "dedupe", "dedupeSeed", "dedupeWindowPerStep", "exactDedupe",
  "onUnreadArchive", "onUnreadLive", "onUnreadDirectory", "onMalformedRow", "onAcceptedRecord", "onRecord",
  "onTorn", "onLiveRead", "onSourceRead", "satisfied", "since", "sinceTs", "where", "stopAfterRotation",
  "throughRotation", "selectRotation", "includeLive", "afterRotation", "strictMalformed", "corpusSnapshot",
]);
const WRAPPERS = new Set([
  "ParenthesisExpression", "TsAsExpression", "TsConstAssertion", "TsNonNullExpression",
  "TsSatisfiesExpression", "TsTypeAssertion",
]);

function parseSource(path, text) {
  const options = { syntax: "typescript", target: "es2022" };
  try {
    return parseSync(text, options);
  } catch (error) {
    if (!error.message.includes("got '<eof>'")) throw new Error(`cannot parse ${path}: ${error.message}`, { cause: error });
    // A truncated source can still have complete expressions before its missing closing delimiters.
    const closing = new Map([[K.OpenParenToken, ")"], [K.OpenBracketToken, "]"], [K.OpenBraceToken, "}"]]);
    const enders = new Set([K.CloseParenToken, K.CloseBracketToken, K.CloseBraceToken]);
    const open = [];
    const scanner = createScanner(true, undefined, text);
    for (let kind = scanner.scan(); kind !== K.EndOfFile; kind = scanner.scan()) {
      if (closing.has(kind)) open.push(closing.get(kind));
      else if (enders.has(kind)) open.pop();
    }
    return parseSync(`${text}\n${open.reverse().join("")}`, options);
  }
}

function visitNodes(node, visit) {
  if (node.type) visit(node);
  for (const key in node) {
    const child = node[key];
    if (key !== "span" && child && typeof child === "object") visitNodes(child, visit);
  }
}

function unwrap(node) {
  for (;;) {
    if (node && (WRAPPERS.has(node.type) || node.type === "OptionalChainingExpression")) node = node.expression ?? node.base;
    else if (node?.type === "BinaryExpression" && FALLBACK_OPERATORS.has(node.operator)) node = node.left;
    else return node;
  }
}

/** The callee's own name: `appendLedger` for `appendLedger(...)`, `ledger` for `opts.ledger?.(...)`. */
function calleeName(callee) {
  const node = unwrap(callee);
  return node?.type === "Identifier" ? node.value : memberName(node);
}

function propertyName(node) {
  if (node?.type === "Computed") return node.expression.type === "StringLiteral" ? node.expression.value : undefined;
  return node?.value;
}

function memberName(node) {
  return node?.type === "MemberExpression" ? propertyName(node.property) : undefined;
}

/** `row.step`, `String(row.step)`, or either operand of a fallback (`row.step ?? ""`) or a conditional. */
function isStep(expr) {
  return alternatives(expr).some((node) => {
    if (node?.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.value === "String") {
      return isStep(node.arguments[0]?.expression);
    }
    return memberName(node) === "step" || (node?.type === "Identifier" && node.value === "step");
  });
}

// SWC assigns a syntax context to each binding and its references. The context is local to a file;
// context 1 is the resolver's unresolved context, so it cannot be a shadowing local binding.
const bindingKey = (node) => `${node.ctxt}:${node.value}`;

function collection(node) {
  if (node.type === "ArrayExpression") return node.elements;
  if (node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.value === "Set") {
    return node.arguments?.slice(0, 1) ?? [];
  }
  if (node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.value === "Map") {
    // A Map's members are its keys: the first element of each `[key, value]` entry.
    const entries = unwrap(node.arguments?.[0]?.expression);
    if (entries?.type !== "ArrayExpression") return [];
    return entries.elements.flatMap((entry) => {
      const tuple = unwrap(entry?.expression);
      return tuple?.type === "ArrayExpression" && tuple.elements[0] ? [tuple.elements[0]] : [];
    });
  }
  if (node.type === "CallExpression" && memberName(node.callee) === "freeze" && node.callee.object.value === "Object") {
    return node.arguments.slice(0, 1);
  }
  return undefined;
}

/** The expressions a value can be: both operands of a fallback (`a ?? "x.y"`) and both branches of a conditional. */
function alternatives(expr) {
  let node = expr;
  while (node && WRAPPERS.has(node.type)) node = node.expression;
  if (node?.type === "BinaryExpression" && FALLBACK_OPERATORS.has(node.operator)) return [...alternatives(node.left), ...alternatives(node.right)];
  if (node?.type === "ConditionalExpression") return [...alternatives(node.consequent), ...alternatives(node.alternate)];
  return [unwrap(node)];
}

function isStatic(expr) {
  return alternatives(expr).some((node) => node && (node.type === "Identifier" || node.type === "StringLiteral" ||
    node.type === "RegExpLiteral" || (node.type === "TemplateLiteral" && node.expressions.every(isStatic)) || collection(node) !== undefined));
}

/** A value that may carry a row's step: a local binding or a computed value, never a literal and never another named
 *  field (`p.kind ?? ""` names a field that is not the step). A binding to a literal is ruled out where it resolves. */
function mayHoldStep(expr) {
  return alternatives(expr).some((node) => node && node.type !== "StringLiteral" && node.type !== "TemplateLiteral" &&
    node.type !== "NumericLiteral" && !(node.type === "MemberExpression" && memberName(node) !== "step"));
}

/** `log(step, payload)` and `appendLedger(path, row)`: the objects such a call writes, whose fields are data, not a query. */
function isWritingCall(callee) {
  const name = calleeName(callee) ?? "";
  if (LEDGER_APPEND_RE.test(name)) return true;
  const node = unwrap(callee);
  return name === "log" && !(node?.type === "MemberExpression" && (unwrap(node.object)?.value === "console" || memberName(unwrap(node.object)) === "console"));
}

function collectEvidence(node, rec) {
  const { type } = node;
  if (type === "BinaryExpression" && EQUALITY.has(node.operator)) {
    if (isStep(node.left)) rec.reads.push(["exact", node.right]);
    if (isStep(node.right)) rec.reads.push(["exact", node.left]);
  } else if (type === "SwitchStatement" && isStep(node.discriminant)) {
    for (const { test } of node.cases) if (test) rec.reads.push(["exact", test]);
  } else if (type === "ObjectExpression") {
    const keys = new Set(node.properties.map((prop) => propertyName(prop.key ?? prop)));
    const identified = ROW_IDENTITY_KEYS.some((key) => keys.has(key));
    const query = !identified && [...keys].some((key) => READER_QUERY_KEYS.has(key));
    const row = identified || rec.appended.has(node);
    for (const prop of node.properties) {
      if (prop.type !== "KeyValueProperty" && prop.type !== "Identifier") continue;
      // `{ step }` is shorthand for `{ step: step }`.
      const [key, value] = prop.type === "Identifier" ? [prop.value, prop] : [propertyName(prop.key), prop.value];
      if (key === "step" && query) rec.reads.push(["exact", value]);
      else if (key === "step") rec.emits.push([row ? STEP_RE : DOTTED_STEP_RE, value]);
      else if (key === "pattern" || key === "markers") rec.reads.push(["raw", value]);
      // A `steps` list off any row or payload is a reader's filter: a history slice, a ledgerRowsFor query, a
      // projection's reader spec (`{ holder, steps: ["reconcile.repaired", ...] }` in sweep.ts).
      else if (key === "steps" && !row && !rec.payloads.has(node)) rec.reads.push(["exact", value]);
    }
  } else if (type === "CallExpression") {
    if (LEDGER_APPEND_RE.test(calleeName(node.callee) ?? "")) {
      // A parent is visited before its children, so the row argument is marked before it is read.
      for (const { expression } of node.arguments) if (unwrap(expression)?.type === "ObjectExpression") rec.appended.add(unwrap(expression));
    }
    if (isWritingCall(node.callee)) {
      for (const { expression } of node.arguments) if (unwrap(expression)?.type === "ObjectExpression") rec.payloads.add(unwrap(expression));
    }
    const callee = unwrap(node.callee);
    const method = memberName(callee);
    if (callee?.type === "Identifier" && node.arguments.length > 0) rec.calls.push({ callee, args: node.arguments });
    const arg = node.arguments[0];
    if (!arg || arg.spread) return;
    const value = arg.expression;
    if (callee.type === "Identifier" && callee.value === "log") rec.emits.push([STEP_RE, value]);
    if (!method) return;
    const receiver = unwrap(callee.object);
    if (method === "log" && receiver.value !== "console" && memberName(receiver) !== "console") rec.emits.push([STEP_RE, value]);
    if ((method === "has" || method === "includes" || method === "get") && isStep(value)) rec.reads.push(["exact", receiver]);
    // A membership check of a step collection reads its steps when it is handed a value that may hold a row's step:
    // ledger-projector.ts slices the step out of a raw row into `scanned` and asks `SERVE_DIAGNOSTIC_STEPS.has(scanned)`.
    else if ((method === "has" || method === "includes") && mayHoldStep(value)) rec.reads.push(["member", receiver, value]);
    if (node.arguments.length === 1 && isStep(receiver)) {
      if (method === "startsWith") rec.reads.push(["prefix", value]);
      if (method === "endsWith") rec.reads.push(["suffix", value]);
    }
    if (method === "test" || method === "exec") rec.reads.push([isStep(value) ? "regex" : "raw", receiver]);
    if (MATCH_METHODS.has(method)) rec.reads.push(["raw", value]);
    if (PREDICATE_METHODS.has(method)) readPredicate(receiver, unwrap(value), rec);
  }
}

function readPredicate(receiver, predicate, rec) {
  if (predicate.type !== "ArrowFunctionExpression" && predicate.type !== "FunctionExpression") return;
  const param = predicate.params[0]?.pat ?? predicate.params[0];
  if (param?.type !== "Identifier") return;
  const isParam = (expr) => {
    const node = unwrap(expr);
    return node?.type === "Identifier" && bindingKey(node) === bindingKey(param);
  };
  visitNodes(predicate.body, (node) => {
    if (node.type === "BinaryExpression" && EQUALITY.has(node.operator) &&
      ((isParam(node.left) && isStep(node.right)) || (isParam(node.right) && isStep(node.left)))) {
      rec.reads.push(["exact", receiver]);
    } else if (node.type === "CallExpression" && node.arguments.length === 1 && isParam(node.arguments[0].expression)) {
      const callee = unwrap(node.callee);
      if (!isStep(callee.object)) return;
      const method = memberName(callee);
      if (method === "startsWith") rec.reads.push(["prefix", receiver]);
      if (method === "endsWith") rec.reads.push(["suffix", receiver]);
    }
  });
}

/** `[name, params]` of a function declaration or of a declarator bound to a function, else undefined. */
function functionOf(node) {
  if (node.type === "FunctionDeclaration") return [node.identifier, node.params];
  const init = node.type === "VariableDeclarator" && node.id.type === "Identifier" ? unwrap(node.init) : undefined;
  if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") return [node.id, init.params];
  return undefined;
}

/** A module specifier resolved to a source path, or undefined for a package or an unknown file. */
function resolveSpecifier(from, specifier, known) {
  const base = specifier.startsWith("#src/") ? `src/${specifier.slice(5)}` :
    specifier.startsWith(".") ? posix.join(posix.dirname(from), specifier) : undefined;
  if (base === undefined) return undefined;
  return [base, base.replace(/\.js$/, ".ts"), base.replace(/\.mjs$/, ".mts"), `${base}.ts`, `${base}/index.ts`].find((p) => known.has(p));
}

function analyzeFile({ path, text }) {
  const tree = parseSource(path, text);
  const rec = {
    path, bindings: new Map(), exports: new Map(), imports: new Map(), destructured: new Map(), appended: new WeakSet(), payloads: new WeakSet(),
    functions: new Set(), topFunctions: new Map(), params: new Map(), calls: [],
    emits: [], reads: [], lits: new Set(), prefixes: new Set(), suffixes: new Set(),
  };
  for (const stmt of tree.body) {
    if (stmt.type === "ImportDeclaration" && !stmt.typeOnly) {
      for (const spec of stmt.specifiers) {
        if (spec.type === "ImportSpecifier" && !spec.isTypeOnly) {
          rec.imports.set(bindingKey(spec.local), { name: spec.imported?.value ?? spec.local.value, from: stmt.source.value });
        }
      }
    } else if (stmt.type === "ExportDeclaration" && stmt.declaration.type === "VariableDeclaration") {
      for (const { id } of stmt.declaration.declarations) {
        if (id.type === "Identifier") rec.exports.set(id.value, id);
      }
    }
    const declaration = stmt.type === "ExportDeclaration" ? stmt.declaration : stmt;
    for (const node of declaration.type === "VariableDeclaration" ? declaration.declarations : [declaration]) {
      const [id] = functionOf(node) ?? [];
      if (id) rec.topFunctions.set(id.value, bindingKey(id));
    }
  }
  visitNodes(tree, (node) => {
    const fn = functionOf(node);
    if (fn) {
      const [id, params] = fn;
      rec.functions.add(bindingKey(id));
      params.forEach((param, index) => {
        const pat = param.pat ?? param;
        const local = pat.type === "AssignmentPattern" ? pat.left : pat;
        if (local.type === "Identifier") rec.params.set(bindingKey(local), { fn: bindingKey(id), index });
      });
    }
    if (node.type === "VariableDeclaration" && node.kind === "const") {
      for (const { id, init } of node.declarations) {
        if (id.type !== "Identifier" || !isStatic(init)) continue;
        rec.bindings.set(bindingKey(id), init);
        if (READ_STEPS_NAME_RE.test(id.value) && collection(unwrap(init))) rec.reads.push(["exact", init]);
      }
    } else if (node.type === "ObjectPattern") {
      // `const { WORKER_STATE_LEDGER_STEP } = host` and `({ X_STEP }: Deps) => ...`: a host object
      // hands over the exported constant of the same name, so the local resolves through that name.
      for (const prop of node.properties) {
        const name = propertyName(prop.key);
        const local = prop.type === "AssignmentPatternProperty" ? prop.key : prop.value?.left ?? prop.value;
        if (local?.type === "Identifier" && CONSTANT_NAME_RE.test(name ?? "")) rec.destructured.set(bindingKey(local), name);
      }
    }
    collectEvidence(node, rec);
  });
  rec.reads = rec.reads.filter(([, expr]) => isStatic(expr));
  rec.emits = rec.emits.filter(([, expr]) => isStatic(expr));
  return rec;
}

/** The parts of an expression the scan looks at once its file is analyzed, as plain data; any other part keeps its type alone. */
function kept(node) {
  if (!node) return node;
  const { type } = node;
  const items = (list) => list?.map((item) => (item ? { expression: kept(item.expression) } : null));
  if (WRAPPERS.has(type)) return { type, expression: kept(node.expression) };
  switch (type) {
    case "Identifier": return { type, value: node.value, ctxt: node.ctxt };
    case "StringLiteral": return { type, value: node.value };
    case "RegExpLiteral": return { type, pattern: node.pattern };
    case "TemplateLiteral": return { type, quasis: node.quasis.map(({ cooked }) => ({ cooked })), expressions: node.expressions.map(kept) };
    case "BinaryExpression": return { type, operator: node.operator, left: kept(node.left), right: kept(node.right) };
    case "ConditionalExpression": return { type, consequent: kept(node.consequent), alternate: kept(node.alternate) };
    case "ArrayExpression": return { type, elements: items(node.elements) };
    case "NewExpression":
    case "CallExpression": return { type, callee: kept(node.callee), arguments: items(node.arguments) };
    case "MemberExpression": return { type, object: kept(node.object), property: kept(node.property) };
    case "Computed": return { type, expression: kept(node.expression) };
    case "OptionalChainingExpression": return { type, base: kept(node.base) };
    default: return { type };
  }
}

/** What one file's text says, as plain data that JSON carries unchanged: it depends on the path, the text and this script. */
function fileFacts(source) {
  const rec = analyzeFile(source);
  const entries = (map) => [...map].map(([key, expr]) => [key, kept(expr)]);
  return {
    path: rec.path, bindings: entries(rec.bindings), exports: entries(rec.exports), imports: [...rec.imports],
    destructured: [...rec.destructured], functions: [...rec.functions], topFunctions: [...rec.topFunctions], params: [...rec.params],
    // A call that is handed nothing static passes no step on, and an argument that is not static is only a place in the list.
    calls: rec.calls.filter(({ args }) => args.some((arg) => !arg.spread && isStatic(arg.expression))).map(({ callee, args }) => ({
      callee: kept(callee), args: args.map((arg) => (arg.spread ? { spread: true } : { expression: isStatic(arg.expression) ? kept(arg.expression) : null })),
    })),
    emits: rec.emits.map(([shape, expr]) => [shape === STEP_RE, kept(expr)]),
    reads: rec.reads.map(([mode, expr, arg]) => [mode, kept(expr), kept(arg) ?? null]),
  };
}

/** The record the scan works on: a fresh one each time, because the scan adds to it. */
function recordOf(facts) {
  return {
    path: facts.path, bindings: new Map(facts.bindings), exports: new Map(facts.exports), imports: new Map(facts.imports),
    destructured: new Map(facts.destructured), functions: new Set(facts.functions), topFunctions: new Map(facts.topFunctions),
    params: new Map(facts.params), calls: facts.calls, emits: facts.emits.map(([bare, expr]) => [bare ? STEP_RE : DOTTED_STEP_RE, expr]),
    reads: facts.reads, lits: new Set(), prefixes: new Set(), suffixes: new Set(),
  };
}

const sha256 = (...parts) => parts.reduce((hash, part) => hash.update(part), createHash("sha256")).digest("hex");
const factsKey = ({ path, text }) => sha256(path, "\0", text);

/** This script's own text and its parser's version: facts another scanner wrote are never read. */
export function scannerVersion(script = readFileSync(fileURLToPath(import.meta.url))) {
  return sha256(script, "\0", createRequire(import.meta.url)("@swc/core/package.json").version);
}

/**
 * W1-T19878: the facts file, or null when it is missing, damaged or another scanner's; null means every file is parsed.
 * Its first line names the scanner and the digest of all that follows, one `<key> <facts>` line for each file.
 */
export function readFacts(file) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch {
    return null; // Reason: no file to read and one that can't be read have the same remedy, the full scan.
  }
  const eol = bytes.indexOf(10);
  const body = bytes.subarray(eol + 1);
  if (eol < 0 || bytes.toString("utf8", 0, eol) !== `${scannerVersion()} ${sha256(body)}`) return null;
  return new Map(body.toString("utf8").split("\n").filter(Boolean).map((line) => [line.slice(0, 64), line.slice(65)]));
}

/** Write the facts of `sources` to `file`, whole or not at all; a file `known` already holds is not parsed again. */
export function writeFacts(file, sources, known = null) {
  let parsed = 0;
  const lines = sources.filter(({ path }) => !REGISTRY_FILES.has(path)).map((source) => {
    const key = factsKey(source);
    const facts = known?.get(key) ?? (parsed++, JSON.stringify(fileFacts(source)));
    return `${key} ${facts}\n`;
  });
  const body = lines.join("");
  const part = `${file}.part-${process.pid}`;
  try {
    writeFileSync(part, `${scannerVersion()} ${sha256(body)}\n${body}`, { mode: 0o644 });
    renameSync(part, file);
  } finally {
    rmSync(part, { force: true });
  }
  return { files: lines.length, parsed };
}

function readValue(mode, value, rec) {
  if (mode === "raw") {
    const text = typeof value === "string" ? value : value.pattern;
    for (const match of text.matchAll(RAW_STEP_RE)) rec.lits.add(match[1].replaceAll("\\.", "."));
    if (typeof value === "string") return;
    for (const match of text.matchAll(RAW_STEP_ALTERNATIVES_RE)) {
      for (const step of match[1].split("|")) rec.lits.add(step.replaceAll("\\.", "."));
    }
  } else if (mode === "regex" && typeof value !== "string") {
    const match = REGEX_PREFIX_RE.exec(value.pattern);
    if (match) {
      const step = match[1].replaceAll("\\.", ".");
      if (match[2]) rec.lits.add(step);
      else rec.prefixes.add(step);
    }
  } else if (typeof value === "string") {
    if (mode === "prefix") rec.prefixes.add(value);
    else if (mode === "suffix") rec.suffixes.add(value);
    else if (mode === "exact") rec.lits.add(value);
    // A member checked against a value not known to be a step counts only when it is shaped as one.
    else if (mode === "member" && DOTTED_STEP_RE.test(value)) rec.lits.add(value);
  }
}

/**
 * Every step `sources` emit, each one's readers outside its writer files, and the write-only steps.
 * `sources` is `[{ path, text }]` and the ledger step registry is excluded. `known` is {@link readFacts}'s answer: a file it
 * holds is not parsed, and every step is still decided here from all the files.
 */
export function scanLedgerSteps(sources, known = null) {
  const recs = sources.filter(({ path }) => !REGISTRY_FILES.has(path)).map((source) => {
    const line = known?.get(factsKey(source));
    return recordOf(line === undefined ? fileFacts(source) : JSON.parse(line));
  });
  const byPath = new Map(recs.map((rec) => [rec.path, rec]));
  const declarers = new Map();
  for (const rec of recs) {
    for (const [name, id] of rec.exports) declarers.set(name, [...(declarers.get(name) ?? []), [rec, id]]);
  }

  function values(rec, expr, emit = false, seen = new Set()) {
    const options = alternatives(expr);
    if (options.length > 1) return options.flatMap((option) => values(rec, option, emit, seen));
    const node = options[0];
    if (!node || seen.has(node)) return [];
    const next = new Set(seen).add(node);
    if (node.type === "StringLiteral") return [node.value];
    if (node.type === "TemplateLiteral") {
      // `${REDESIGN_NAME}.scorecard`: each substitution resolves to its constants, as an emitted step does.
      if (node.quasis.some((quasi) => typeof quasi.cooked !== "string")) return [];
      let out = [node.quasis[0].cooked];
      node.expressions.forEach((part, index) => {
        const parts = values(rec, part, true, next);
        out = out.flatMap((prefix) => parts.map((value) => `${prefix}${value}${node.quasis[index + 1].cooked}`));
      });
      return out;
    }
    if (node.type === "RegExpLiteral" && !emit) return [node];
    if (node.type !== "Identifier") {
      return emit ? [] : (collection(node) ?? []).flatMap((member) => values(rec, member?.expression, false, next));
    }
    const key = bindingKey(node);
    if (rec.bindings.has(key)) return values(rec, rec.bindings.get(key), emit, next);
    const imported = rec.imports.get(key);
    if (imported) {
      const target = byPath.get(resolveSpecifier(rec.path, imported.from, byPath));
      return target ? values(target, target.exports.get(imported.name), emit, next) : [];
    }
    if (rec.destructured.has(key)) {
      return (declarers.get(rec.destructured.get(key)) ?? []).flatMap(([other, id]) => values(other, id, emit, next));
    }
    if (emit && node.ctxt === 1 && CONSTANT_NAME_RE.test(node.value)) {
      return (declarers.get(node.value) ?? []).flatMap(([other, id]) => values(other, id, true, next));
    }
    return [];
  }

  /** True when every value `expr` can take is a literal, locally or through its import: `at < 0 ? "" : line.slice(...)` is not. */
  function literalOnly(rec, expr, seen = new Set()) {
    return alternatives(expr).every((node) => {
      if (!node || seen.has(node)) return false;
      if (node.type === "StringLiteral" || (node.type === "TemplateLiteral" && node.expressions.length === 0)) return true;
      if (node.type !== "Identifier") return false;
      const key = bindingKey(node);
      const next = new Set(seen).add(node);
      if (rec.bindings.has(key)) return literalOnly(rec, rec.bindings.get(key), next);
      const imported = rec.imports.get(key);
      const target = imported && byPath.get(resolveSpecifier(rec.path, imported.from, byPath));
      return target ? literalOnly(target, target.exports.get(imported.name), next) : false;
    });
  }

  /** The members of `expr` when it resolves to a collection, locally or through its import; else nothing. */
  function memberValues(rec, expr, seen = new Set()) {
    const node = unwrap(expr);
    if (!node || seen.has(node)) return [];
    const next = new Set(seen).add(node);
    if (collection(node) !== undefined) return values(rec, node);
    if (node.type !== "Identifier") return [];
    const key = bindingKey(node);
    if (rec.bindings.has(key)) return memberValues(rec, rec.bindings.get(key), next);
    const imported = rec.imports.get(key);
    const target = imported && byPath.get(resolveSpecifier(rec.path, imported.from, byPath));
    return target ? memberValues(target, target.exports.get(imported.name), next) : [];
  }

  // A STEP HELPER is a function whose parameter reaches an emit, directly (`log(step)`, `{ step }`)
  // or through another helper's step argument; each call passes it the step, so the call emits it
  // and its writers are the caller's file and every file down the chain.
  const helpers = new Map();
  const paramOf = (rec, expr) => alternatives(expr).map((leaf) => leaf?.type === "Identifier" && rec.params.get(bindingKey(leaf))).find(Boolean);
  const mark = (rec, { fn, index }, shape, files) => {
    const key = `${rec.path}#${fn}`;
    const at = helpers.get(key) ?? new Map();
    helpers.set(key, at);
    if (at.has(index)) return false;
    at.set(index, { shape, files: new Set(files).add(rec.path) });
    return true;
  };
  function helperOf(rec, callee) {
    const key = bindingKey(callee);
    if (rec.functions.has(key)) return helpers.get(`${rec.path}#${key}`);
    const imported = rec.imports.get(key);
    const target = imported && byPath.get(resolveSpecifier(rec.path, imported.from, byPath));
    return target?.topFunctions.has(imported.name) ? helpers.get(`${target.path}#${target.topFunctions.get(imported.name)}`) : undefined;
  }
  for (const rec of recs) {
    for (const [shape, expr] of rec.emits) {
      const param = paramOf(rec, expr);
      if (param) mark(rec, param, shape, []);
    }
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const rec of recs) {
      for (const { callee, args } of rec.calls) {
        for (const [index, { shape, files }] of helperOf(rec, callee) ?? []) {
          const param = args[index] && !args[index].spread && paramOf(rec, args[index].expression);
          if (param && mark(rec, param, shape, files)) grew = true;
        }
      }
    }
  }
  for (const rec of recs) {
    for (const { callee, args } of rec.calls) {
      for (const [index, { shape, files }] of helperOf(rec, callee) ?? []) {
        const arg = args[index];
        if (arg && !arg.spread && isStatic(arg.expression)) rec.emits.push([shape, arg.expression, files]);
      }
    }
  }

  const writers = new Map();
  for (const rec of recs) {
    for (const [shape, expr, files = []] of rec.emits) {
      for (const step of values(rec, expr, true)) {
        const literal = unwrap(expr).type !== "Identifier";
        if (!(literal ? shape : STEP_RE).test(step)) continue;
        if (!writers.has(step)) writers.set(step, new Set());
        for (const path of [rec.path, ...files]) writers.get(step).add(path);
      }
    }
    for (const [mode, expr, arg] of rec.reads) {
      // `STEPS.has(SOME_STEP)` checks a constant, not a row: an argument that is only ever a literal reads nothing.
      if (mode === "member" && literalOnly(rec, arg)) continue;
      for (const value of mode === "member" ? memberValues(rec, expr) : values(rec, expr)) readValue(mode, value, rec);
    }
  }
  const emitted = new Map();
  const readers = new Map();
  for (const step of [...writers.keys()].sort()) {
    const own = writers.get(step);
    emitted.set(step, [...own].sort());
    readers.set(step, recs.filter((rec) => !own.has(rec.path) && (rec.lits.has(step) ||
      [...rec.prefixes].some((p) => step.startsWith(p)) || [...rec.suffixes].some((s) => step.endsWith(s)))).map((rec) => rec.path).sort());
  }
  const writeOnly = [...readers].filter(([, files]) => files.length === 0).map(([step]) => step);
  return { emitted, readers, writeOnly };
}

/** Parse and validate the baseline document: `writeOnly` step names and `recordOnly` step -> reason, no step twice. */
export function parseBaseline(text, label) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${e.message}`);
  }
  const { writeOnly, recordOnly } = doc ?? {};
  if (!Array.isArray(writeOnly) || !writeOnly.every((s) => typeof s === "string")) throw new Error(`${label}: "writeOnly" must be an array of step names`);
  if (recordOnly === null || typeof recordOnly !== "object" || Array.isArray(recordOnly)) throw new Error(`${label}: "recordOnly" must be an object of step -> reason`);
  for (const [step, reason] of Object.entries(recordOnly)) if (typeof reason !== "string") throw new Error(`${label}: recordOnly "${step}" needs a string reason`);
  const seen = new Set();
  for (const step of [...writeOnly, ...Object.keys(recordOnly)]) {
    if (seen.has(step)) throw new Error(`${label}: "${step}" is listed twice`);
    seen.add(step);
  }
  return { writeOnly, recordOnly };
}

/**
 * The baseline's keys out of order: `writeOnly` entries and `recordOnly` keys must each be in default sort order.
 * Sorted, two branches that each add a different key edit different lines and merge cleanly; an entry added at the
 * top of `recordOnly` (the old habit) made every such pair conflict. Returns the first misplaced key per list.
 */
export function baselineOrderViolations(baseline) {
  const firstMisplaced = (keys) => keys.find((key, i) => i > 0 && keys[i - 1] > key);
  return [["writeOnly", firstMisplaced(baseline.writeOnly)], ["recordOnly", firstMisplaced(Object.keys(baseline.recordOnly))]]
    .filter(([, key]) => key !== undefined).map(([list, key]) => ({ list, key }));
}

/** The refusal for an unsorted baseline, naming each misplaced key and the fix. */
export function formatOrderReport(violations, baselinePath) {
  return [`${GATE}: BLOCKED — ${baselinePath} is not in sorted order, so concurrent additions to it would conflict:`,
    ...violations.map(({ list, key }) => `  ${list}: "${key}" sorts before the entry above it`),
    `Keep "writeOnly" and the keys of "recordOnly" sorted: add a new entry at its sorted place, never at the top.`].join("\n");
}

/**
 * The ratchet. Refuses a write-only step recorded nowhere, a debt entry that is no longer write-only,
 * a debt entry that was not debt at the merge base, and a record-only entry with an empty reason.
 * `recordOnlyRead` is reported only. `baseWriteOnly` (the merge base tree's own write-only steps, or
 * null when not measured) moves main's drift into `inherited`: an unrecorded step already write-only
 * there, a stale entry not write-only there. With no baseline at the merge base (`baseBaseline` null, the
 * first landing), the debt the merge base had is its tree's write-only set: an entry still write-only
 * here but not there is new debt this diff brought in, which needs a `recordOnly` reason, never the list.
 */
export function ratchetVerdict({ writeOnly, baseline, baseBaseline, baseWriteOnly = null }) {
  const current = new Set(writeOnly);
  const debt = new Set(baseline.writeOnly);
  const atBase = new Set(baseWriteOnly ?? []);
  const recorded = Object.keys(baseline.recordOnly);
  const missing = writeOnly.filter((step) => !debt.has(step) && !Object.hasOwn(baseline.recordOnly, step));
  const noLongerWriteOnly = baseline.writeOnly.filter((step) => !current.has(step)).sort();
  // W1-T19382: a step the base's list held is missing here because this diff took its row out, so it is not inherited.
  const dropped = (step) => baseBaseline !== null && (baseBaseline.writeOnly.includes(step) || Object.hasOwn(baseBaseline.recordOnly, step));
  const unrecorded = baseWriteOnly === null ? missing : missing.filter((step) => !atBase.has(step) || dropped(step));
  const stale = baseWriteOnly === null ? noLongerWriteOnly : noLongerWriteOnly.filter((step) => atBase.has(step));
  const inherited = [...missing, ...noLongerWriteOnly].filter((step) => !unrecorded.includes(step) && !stale.includes(step)).sort();
  const grown = (baseBaseline !== null ? baseline.writeOnly.filter((step) => !baseBaseline.writeOnly.includes(step)) :
    baseWriteOnly === null ? [] : baseline.writeOnly.filter((step) => current.has(step) && !atBase.has(step))).sort();
  const emptyReasons = recorded.filter((step) => baseline.recordOnly[step].trim() === "").sort();
  const recordOnlyRead = recorded.filter((step) => !current.has(step)).sort();
  const ok = unrecorded.length + stale.length + grown.length + emptyReasons.length === 0;
  return { ok, unrecorded, stale, grown, emptyReasons, recordOnlyRead, inherited };
}

export function formatReport({ scan, verdict, baselinePath, base }) {
  const { unrecorded, stale, grown, emptyReasons, recordOnlyRead, inherited = [] } = verdict;
  const out = [
    `${GATE}: ${scan.emitted.size} step(s) emitted in src/, ${scan.emitted.size - scan.writeOnly.length} read outside their writer, ` +
      `${scan.writeOnly.length} write-only.`,
    base === null ? `${baselinePath}: no baseline at the merge base, so this first landing's "writeOnly" may hold only steps the merge base's own tree has write-only.` :
      `${baselinePath}: "writeOnly" is shrink-only against the merge base ${base}.`,
  ];
  if (!verdict.ok) {
    out.push(`${GATE}: BLOCKED — ${unrecorded.length} unrecorded, ${stale.length} stale, ${grown.length} grown, ${emptyReasons.length} empty reason(s).`);
  }
  const section = (steps, heading, advice) => {
    if (steps.length > 0) out.push("", heading, ...steps.map((step) => `  ${step}`), ...(advice ? [advice] : []));
  };
  section(unrecorded, `WRITE-ONLY — emitted in src/, read by no other src/ file, and absent from ${baselinePath}:`,
    'Give each a reader outside its writer, or add it to "recordOnly" with the reason nothing needs to read it.');
  section(stale, `STALE — listed in "writeOnly" but no longer write-only (it gained a reader, or nothing emits it):`,
    `Remove each from ${baselinePath}'s "writeOnly"; the debt list only shrinks.`);
  section(grown, `GROWN — listed in "writeOnly" but not debt at the merge base (absent from its list or, on a first landing, not write-only in its tree):`,
    'A new write-only step is declared in "recordOnly" with a reason, never added to the debt list.');
  section(emptyReasons, 'EMPTY REASON — a "recordOnly" entry must say why nothing reads it:');
  section(recordOnlyRead, 'FELL — declared record-only but now read, or no longer emitted; its "recordOnly" row can go:');
  section(inherited, "INHERITED — main's own drift: already write-only at the merge base, or a debt entry already read there:",
    `Not this diff's to answer for; re-record ${baselinePath} against the merge base to retire it.`);
  if (verdict.ok) out.push(recordOnlyRead.length + inherited.length > 0 ? "OK (with a recordable shrink above)." : "OK — unchanged.");
  return out.join("\n");
}

function gitText(root, args, what) {
  const res = git(args, { cwd: root });
  if (res.status !== 0) throw new Error(`${what}: ${String(res.stderr).trim()}`);
  return res.stdout;
}

/** Every src/ source at `rev`, read through one `git cat-file --batch` rather than a spawn per file. */
function readTreeSources(root, rev) {
  const paths = gitText(root, ["ls-tree", "-r", "-z", "--name-only", rev, "--", "src"], `cannot list src/ at ${rev}`)
    .split("\0").filter((p) => SOURCE_RE.test(p));
  // spawnSync encodes a string input with `encoding`, and "buffer" names no text encoding: pass bytes.
  const input = Buffer.from(paths.map((path) => `${rev}:${path}\n`).join(""), "utf8");
  const res = git(["cat-file", "--batch"], { cwd: root, input, encoding: "buffer", maxBuffer: 1024 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`cannot read src/ at ${rev}: ${String(res.stderr).trim()}`);
  let at = 0;
  return paths.map((path) => {
    const eol = res.stdout.indexOf(10, at);
    const [, type, size] = res.stdout.toString("utf8", at, eol).split(" ");
    if (type !== "blob") throw new Error(`cannot read ${rev}:${path}`);
    at = eol + 1 + Number(size) + 1;
    return { path, text: res.stdout.toString("utf8", eol + 1, at - 1) };
  });
}

function readText(path, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`cannot read ${label}: ${e.message}`);
  }
}

/** The CLI: 0 clean, 1 refused, 2 could not measure. A run that cannot measure never reports OK. */
export function main(argv, { log = console.log } = {}) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: { root: { type: "string", default: "." }, base: { type: "string", default: DEFAULT_BASE_REF }, baseline: { type: "string", default: BASELINE_PATH },
        facts: { type: "string" }, "write-facts": { type: "string" } },
    });
    const root = resolve(values.root);
    const known = values.facts ? readFacts(resolve(values.facts)) : null;
    if (values["write-facts"]) {
      // From the disk, without git: a repository's own config can name a command that git runs.
      const listed = readdirSync(join(root, "src"), { recursive: true }).map((name) => `src/${name.replaceAll("\\", "/")}`).filter((p) => SOURCE_RE.test(p)).sort();
      log(JSON.stringify(writeFacts(resolve(values["write-facts"]), listed.map((path) => ({ path, text: readText(join(root, path), path) })), known)));
      return 0;
    }
    const paths = gitText(root, ["ls-files", "-z", "--", "src"], "cannot list src/").split("\0").filter((p) => SOURCE_RE.test(p));
    const scan = scanLedgerSteps(paths.map((path) => ({ path, text: readText(join(root, path), path) })), known);
    if (scan.emitted.size === 0) {
      log(`${GATE}: REFUSING — the scan found no emitted ledger step in src/; a zero is a census that stopped seeing its corpus, not a clean sheet.`);
      return 2;
    }
    const baseline = parseBaseline(readText(join(root, values.baseline), values.baseline), values.baseline);
    // Only this checkout's own baseline: a merge base cut before the file was sorted is not this diff's to fix.
    const disorder = baselineOrderViolations(baseline);
    if (disorder.length > 0) {
      log(formatOrderReport(disorder, values.baseline));
      return 1;
    }
    const mergeBase = gitText(root, ["merge-base", values.base, "HEAD"], `cannot resolve the merge base against ${values.base}`).trim();
    const shown = git(["show", `${mergeBase}:${values.baseline}`], { cwd: root });
    const baseBaseline = shown.status === 0 ? parseBaseline(shown.stdout, `${mergeBase}:${values.baseline}`) : null;
    let verdict = ratchetVerdict({ writeOnly: scan.writeOnly, baseline, baseBaseline });
    const head = gitText(root, ["rev-parse", "HEAD"], "cannot resolve HEAD").trim();
    // A first landing always reads the base tree: its debt list has no list at the merge base to shrink against.
    // Otherwise a refusal only: a clean run never reads it, and the base's own tree has nothing to inherit. W1-T19382:
    // edits not committed yet leave HEAD at the base, so they are asked for too; the scan above already read them.
    const beyondBase = () => mergeBase !== head || git(["diff", "--quiet", "HEAD", "--", "src", values.baseline], { cwd: root }).status !== 0;
    if (baseBaseline === null || (verdict.unrecorded.length + verdict.stale.length > 0 && beyondBase())) {
      const baseWriteOnly = scanLedgerSteps(readTreeSources(root, mergeBase), known).writeOnly;
      verdict = ratchetVerdict({ writeOnly: scan.writeOnly, baseline, baseBaseline, baseWriteOnly });
    }
    log(formatReport({ scan, verdict, baselinePath: values.baseline, base: baseBaseline === null ? null : mergeBase }));
    return verdict.ok ? 0 : 1;
  } catch (e) {
    log(`${GATE}: MEASUREMENT FAILED — ${e.message}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
