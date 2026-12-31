import { stripTypeScriptTypes } from "node:module";
import { posix } from "node:path";
import { parse, type AnyNode, type Token } from "acorn";
import { judgeSelfServeRound, WRITE_ONLY_LEDGER_BASELINE, type LedgerStepScanner, type SelfServeGit } from "./baseline-self-serve.js";
import { ratchetEmittedSteps } from "./merged-ratchet-worker.js";
import { isAdditiveRegistrationChange, REVIEW_ADMITTED_ROW_PATHS, SHRINKING_LIST_PATHS } from "./sweep.js";

/**
 * W1-T17470 invariant only-judged-edits-leave-the-scope-check: the paths outside an ops record's plain files: that review's
 * scope check may drop, because a merged judge admits their edit. A self-serve ledger row passes only when
 * judgeSelfServeRound admits it; a file#key grant passes only when the edit is confined to that key's one element.
 * W1-T17883: a declared new test passes at its computed folder only when the W1-T11501 placement rule admits it.
 * W1-T19000: a new test passes when it declares the title of one of the record's own proofs, as the commit admits it.
 * A list of old exceptions passes when rows were taken out of it and nothing else changed, as the commit and the push admit it.
 * A registry of ledger readers passes when whole new rows were added and nothing else changed, by that same judge.
 * Every refused, unread or unproven edit admits nothing, so the scope check judges it as before.
 */
export interface ScopeAdmission {
  paths: Set<string>;
  notes: string[];
}

export async function admittedOutsideScope(input: {
  files: readonly string[];
  diffPaths: readonly string[];
  mergeBase: string;
  headSha: string;
  git: SelfServeGit;
  scan?: LedgerStepScanner;
  /** The new tests the placement rule admits as a declared test's computed-folder home, judged against `files`. */
  placedTests?: ReadonlySet<string>;
  /** The new tests that declare one of the record's own proof titles: the rule commitWorkerEdits commits them by. */
  proofTests?: ReadonlySet<string>;
}): Promise<ScopeAdmission> {
  const paths = new Set<string>();
  const notes: string[] = [];
  const plain = new Set(input.files.filter((entry) => !entry.includes("#")));
  if (input.diffPaths.includes(WRITE_ONLY_LEDGER_BASELINE) && !input.files.includes(WRITE_ONLY_LEDGER_BASELINE)) {
    try {
      const verdict = await judgeSelfServeRound(input.git, { priorHead: input.mergeBase, nextHead: input.headSha,
        declaredFiles: input.files, scan: input.scan ?? ratchetEmittedSteps });
      if (verdict.kind === "admitted") {
        paths.add(verdict.path);
        const steps = [...verdict.recordedSteps, ...verdict.removedDebt.map((s) => `-${s}`),
          ...verdict.removedRecordOnly.map((s) => `-${s}`)];
        notes.push(`self-serve baseline row admitted: ${steps.join(", ")}`);
      } else if (verdict.kind === "refused") {
        notes.push(`self-serve baseline edit refused: ${verdict.reasons.join("; ")}`);
      }
    } catch (error) {
      // An unread judgement admits nothing: the ledger stays in the scope check and is refused as before.
      notes.push(`self-serve baseline edit unread: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
    }
  }
  for (const path of input.diffPaths) {
    const addsRows = REVIEW_ADMITTED_ROW_PATHS.includes(path);
    if (plain.has(path) || !(addsRows || SHRINKING_LIST_PATHS.includes(path))) continue;
    try {
      const [before, after] = [await input.git(["show", `${input.mergeBase}:${path}`]), await input.git(["show", `${input.headSha}:${path}`])];
      const admitted = isAdditiveRegistrationChange({ path, before, after });
      if (admitted) paths.add(path);
      if (addsRows) notes.push(admitted ? `new registry rows admitted: ${path}` : `edit of ${path} not admitted: it does more than add whole new rows`);
      else notes.push(admitted ? `rows taken out of a shrinking list admitted: ${path}` : `edit of ${path} not admitted: it does more than take rows out`);
    } catch (error) {
      // Either copy unread, a deleted list included: nothing is admitted, and the path is judged as before.
      notes.push(`edit of ${path} unread: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    }
  }
  for (const path of input.diffPaths) {
    if (plain.has(path) || input.placedTests?.has(path) !== true) continue;
    const declared = [...plain].filter((entry) => posix.basename(entry) === posix.basename(path));
    paths.add(path);
    notes.push(`declared test admitted in its computed folder: ${path} stands for ${declared.join(", ")}`);
  }
  for (const path of input.diffPaths) {
    if (plain.has(path) || paths.has(path) || input.proofTests?.has(path) !== true) continue;
    paths.add(path);
    notes.push(`new test admitted by the proof title it declares: ${path}`);
  }
  for (const entry of input.files) {
    const at = entry.indexOf("#");
    if (at <= 0) continue;
    const file = entry.slice(0, at);
    const key = entry.slice(at + 1);
    if (key === "" || paths.has(file) || plain.has(file) || !input.diffPaths.includes(file)) continue;
    const why = await keyConfinement(input.git, file, key, input.mergeBase, input.headSha);
    if (why === undefined) {
      paths.add(file);
      notes.push(`keyed grant admitted: ${entry}`);
    } else notes.push(`keyed grant ${entry} not admitted: ${why}`);
  }
  return { paths, notes };
}

/** undefined when `file`'s edit from base to head is exactly `key`'s one element; otherwise why it is not. */
async function keyConfinement(git: SelfServeGit, file: string, key: string, base: string, head: string): Promise<string | undefined> {
  let before: string, after: string;
  try {
    before = await git(["show", `${base}:${file}`]);
    after = await git(["show", `${head}:${file}`]);
  } catch (error) {
    // Either copy unread: no confinement is proven, so the caller admits nothing and the path is judged as before.
    return `unreadable: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
  }
  const atBase = withoutKey(before, key);
  const atHead = withoutKey(after, key);
  if (typeof atHead === "string") return `at the head: ${atHead}`;
  if (typeof atBase === "string") return `at the merge base: ${atBase}`;
  if (atHead.count !== 1) return `the head holds ${atHead.count} elements keyed ${key}`;
  if (atBase.count > 1) return `the merge base holds ${atBase.count} elements keyed ${key}`;
  return atHead.rest === atBase.rest ? undefined : "the edit reaches outside that key's element";
}

const literalValue = (node: AnyNode | null | undefined): string | undefined =>
  node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

/**
 * `text` with K's element removed, and how many elements match K. An element is a Property keyed K, the [K, v] entry
 * of a `new Map([...])` literal, or an array's object element with a property whose value is the string K. Its removal
 * runs from the token before it (keeping that token) through one adjoining comma, so the comments and whitespace
 * leading the element go with it and nothing but tokens of the element and that comma is removed.
 */
function withoutKey(text: string, key: string): { rest: string; count: number } | string {
  const tokens: Token[] = [];
  let tree: AnyNode;
  try {
    tree = parse(stripTypeScriptTypes(text, { mode: "strip" }), { ecmaVersion: "latest", sourceType: "module", onToken: tokens }) as AnyNode;
  } catch (error) {
    // Return the reader's reason so the scope check can still judge the file.
    const message = String((error as Error)?.message ?? error).slice(0, 200);
    if ((error as { code?: unknown })?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
      return `strip mode cannot read this TypeScript syntax: ${message}`;
    }
    return `does not parse: ${message}`;
  }
  const found: AnyNode[] = [];
  const walk = (node: AnyNode) => {
    if (node.type === "Property" && (node.key.type === "Identifier" && !node.computed ? node.key.name : literalValue(node.key)) === key) {
      found.push(node);
    }
    if (node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.name === "Map" &&
      node.arguments[0]?.type === "ArrayExpression") {
      for (const entry of node.arguments[0].elements) {
        if (entry?.type === "ArrayExpression" && literalValue(entry.elements[0]) === key) found.push(entry);
      }
    }
    if (node.type === "ArrayExpression") {
      for (const element of node.elements) {
        if (element?.type === "ObjectExpression" &&
          element.properties.some((p) => p.type === "Property" && literalValue(p.value as AnyNode) === key)) found.push(element);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === "string") walk(child as AnyNode);
      } else if (value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string") walk(value as AnyNode);
    }
  };
  walk(tree);
  if (found.length !== 1) return { rest: text, count: found.length };
  const element = found[0]!;
  const prev = tokens.filter((t) => t.end <= element.start).at(-1);
  const next = tokens.find((t) => t.start >= element.end);
  const isComma = (t: Token | undefined) => t !== undefined && t.type.label === ",";
  const [from, to] = isComma(next) ? [prev?.end ?? element.start, next!.end]
    : isComma(prev) ? [prev!.start, element.end] : [element.start, element.end];
  return { rest: text.slice(0, from) + text.slice(to), count: 1 };
}
