import { operatorReleaseContractChanged } from "./operator-release.js";
import { createHash } from "node:crypto";
import { posix, relative, sep } from "node:path";
import { maskLiterals, stripComments } from "./test-impact-map.js";
import type { AcceptanceCriterion, MachineFilingAdmissionContext, Plan, Task, TaskStatus } from "./plan.js";
import { PlanError, RETIREMENT_REASONS, machineFilingAdmissionViolations, mergePlanBlobs, unmetDependencies, withoutOneMovedFromLine } from "./plan.js";
import { isInPlanScope } from "./plan-architect.js";
import {
  isDemonstrationProof,
  explainUnitTestProofRefusal,
  grepProofTargetRefusal,
  grepProofCanOnlyCertifyComments,
  isDialectPrefixed,
  parseWhitelistedProof,
  registeredSuiteTarget,
  wrappedGrepPattern,
  type GrepProofTargetReader,
  type NameFilterResolution,
  type WhitelistedProof,
} from "./review.js";
export { grepProofTargetRefusal, type GrepProofTargetKind } from "./review.js";
import {
  COMPANION_PATH_CLASSES,
  GENERATED_LEDGER_CLASSES,
  isCompanionPath,
  type CompanionPathClass,
} from "./companion-paths.js";
import { deriveTaskClass } from "./task-class.js";
// Re-exported so every pre-existing importer of task-linter.ts is byte-identical (W1-T2547).
export { COMPANION_PATH_CLASSES, GENERATED_LEDGER_CLASSES, isCompanionPath, type CompanionPathClass };
import {
  bestNearDuplicate,
  DEFAULT_DUPLICATE_CUTOFF,
  DEFAULT_SHINGLE_K,
  type DuplicateCorpusEntry,
} from "./knowledge-dedup.js";
import { BRE_CONSTRUCT_AFTER_BACKSLASH, breMetacharsIn } from "./bre-metachars.js";
export { breMetacharsIn };
import { classifyGrepZeroHit, type GrepZeroCause } from "./grep-zero-cause.js";
import { isRuleSuitePath } from "./rule-suites.js";
import { unresolvedDoctrineCitations, type DoctrineCitationFacts } from "./doctrine-citations.js";

/** Pure deterministic task linter (MASTER-PLAN §5C Layer A): no LLM, I/O or side effects.
 *  Disk/git/GitHub facts arrive through {@link LintOpts}; absent predicates stay silent.
 *  CI's `rmd lint-plan --base` supplies diff contexts; pre-dispatch `assertLintClean` refuses
 *  BLOCKs. WARNs are visibility-only; each check documents its severity and demotion knobs.
 *  Incidents: docs/forensics/task-linter.md#module-header
 *  (W1-T6/T9/T12, W1-T100/T101, W1-T180, W1-T246, W1-T310, W1-T326, W1-T519). */

export type LintCheck =
  | "operator-release-contract"
  | "sizing"
  | "headless-fitness"
  | "proof-shape"
  | "proof-dialect"
  | "proof-resolvability"
  | "proof-grep-safety"
  | "proof-grep-unmatchable"
  | "proof-grep-self-certifying"
  | "proof-grep-already-true"
  | "proof-grep-comment-only"
  | "grep-proof-bare-identifier"
  | "proof-engine-divergence"
  | "proof-scope"
  | "proof-self-path"
  | "record-task"
  | "proof-name-resolution"
  | "proof-unit-test-unresolvable"
  | "credited-test-path"
  | "credited-file-coverage"
  | "shared-proof"
  | "unbound-criterion"
  | "post-merge-amendment"
  | "post-merge-field-drift"
  | "post-merge-criterion-removed"
  | "post-merge-proof-changed"
  | "post-merge-correction-without-prompt"
  | "machine-author-verify"
  | "machine-filing-admission"
  | "blocked-task-disposition"
  | "status-done-without-retirement"
  | "blocked-record-unruled"
  | "blocked-without-disposition"
  | "provenance"
  | "call-site"
  | "monolith-filing"
  | "budget-sanity"
  | "ruling-verify"
  | "rule15-filing"
  | "created-path-undeclared"
  | "duplicate-title"
  | "duplicate-surface"
  | "pinning-tests"
  | "duplicate-learning"
  | "dispatch-priority"
  | "dispatch-expedite"
  | "declared-scope"
  | "advisory-routing"
  | "deferred-follow-up"
  | "proof-base-discrimination"
  | "proof-unit-test-base-wrapper"
  | "proof-test-only-discrimination"
  | "new-shard-rule-suite"
  | "rule-suite-precheck-scope"
  | "human-only-report"
  | "shard-shape"
  | "unminted-task-id"
  | "new-public-task-record"
  | "superseded-by"
  | "doctrine-citation-unresolved"
  | "design-invariant-proof"
  | "invariant-unguarded"
  | "guards-only"
  | "needs-input"
  | "after-check-missing"
  | "production-caller"
  | "operator-build"
  | "verb-registry-files";
export type LintSeverity = "block" | "warn";

export interface LintViolation {
  check: LintCheck;
  severity: LintSeverity;
  message: string;
}

export interface LintResult {
  /** true iff no BLOCKING violation — a WARN never flips this false. */
  ok: boolean;
  violations: LintViolation[];
}

export interface AddedExport {
  path: string;
  symbol: string;
}

const ADDED_EXPORT_DECLARATION = /^\s*export\s+(?:function|const|class)\s+([A-Za-z_$][\w$]*)\b/;

export function addedExportsFromPatch(
  diffText: string,
  pathExistsAtBase: (repoRelPath: string) => boolean = () => true,
): AddedExport[] {
  const out = new Map<string, AddedExport>();
  let path = "";
  let newFile = false;
  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("diff --git")) {
      const m = raw.match(/\sb\/(\S+)\s*$/);
      path = m ? m[1] : "";
      newFile = false;
      continue;
    }
    if (raw.startsWith("new file mode") || raw.startsWith("--- /dev/null")) {
      newFile = true;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const plusPath = raw.replace(/^\+\+\+\s+(?:b\/)?/, "").trim();
      path = plusPath === "/dev/null" ? "" : plusPath;
      continue;
    }
    if (!raw.startsWith("+") || raw.startsWith("+++") || !path) continue;
    if (!path.startsWith("src/") || !path.endsWith(".ts") || newFile || !pathExistsAtBase(path)) continue;
    const m = ADDED_EXPORT_DECLARATION.exec(raw.slice(1));
    if (!m) continue;
    out.set(`${path}\0${m[1]}`, { path, symbol: m[1] });
  }
  return [...out.values()];
}

// W1-T12173: a new function, class or module that only tests reach.
export interface ProductionCallerTree {
  filesMentioning(words: readonly string[]): string[];
  read(path: string): string | undefined;
}

export interface ProductionCallerFinding extends LintViolation {
  path: string;
  symbol?: string;
  testUsers: string[];
}

export const PRODUCTION_CALLER_SEVERITY: LintSeverity = "warn";
const CODE_PATH = /\.(?:ts|mts|cts|tsx|js|mjs|cjs)$/;
const TEST_SOURCE_EXTENSIONS = new Set(["ts", "mts", "cts", "tsx", "js", "mjs", "cjs"]);
const isTestPath = (p: string) => {
  const parts = p.split("/");
  const filename = parts.at(-1) ?? "";
  const inTestDirectory = parts.slice(0, -1).some((part) => ["test", "tests", "__tests__"].includes(part));
  const testNamedFile = [...TEST_SOURCE_EXTENSIONS].some((extension) =>
    ["test", "spec"].some((kind) => filename.endsWith(`.${kind}.${extension}`)),
  );
  return inTestDirectory || testNamedFile;
};
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// An identifier not read as a property (`x.name`); a spread (`...name`) still counts.
const NOT_PROPERTY = "(?<![\\w$])(?<!(?:^|[^.])\\.)";

/** `addedExports` less each one a `-` line of its file declared: an edited declaration is not a new export. */
export function exportsNewInPatch(addedExports: readonly AddedExport[], diffText: string): AddedExport[] {
  const flip = (l: string) => (/^(?:\+\+\+|---)/.test(l) ? l : l.startsWith("-") ? `+${l.slice(1)}` : l.startsWith("+") ? ` ${l.slice(1)}` : l);
  const removed = new Set(addedExportsFromPatch(diffText.split("\n").map(flip).join("\n")).map((e) => `${e.path}\0${e.symbol}`));
  return addedExports.filter((e) => !removed.has(`${e.path}\0${e.symbol}`));
}

export function addedModulesFromPatch(diffText: string): string[] {
  const out = new Set<string>();
  let fromNull = false;
  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("diff --git")) fromNull = false;
    else if (raw.startsWith("--- ")) fromNull = raw.trim() === "--- /dev/null";
    else if (raw.startsWith("+++ ") && fromNull) {
      const path = raw.replace(/^\+\+\+\s+(?:b\/)?/, "").trim();
      if (path.startsWith("src/") && CODE_PATH.test(path) && !path.endsWith(".d.ts") && !isTestPath(path)) out.add(path);
    }
  }
  return [...out];
}

interface ImportEdge { base: string | undefined; names: Set<string>; ns?: string; reexportAll: boolean; dynamic: boolean }
interface ParsedSource { edges: ImportEdge[]; code: string }

function specifierBase(from: string, spec: string): string | undefined {
  const alias = /^#([\w.-]+)\/(.+)$/.exec(spec);
  if (alias) return `${alias[1]}/${alias[2]}`;
  return spec.startsWith(".") ? posix.normalize(posix.join(posix.dirname(from), spec)) : undefined;
}

function baseNames(base: string | undefined, path: string): boolean {
  if (base === undefined) return false;
  const stem = base.replace(/\.(?:js|mjs|cjs|ts)$/, "");
  return [base, `${stem}.ts`, `${stem}.mts`, `${stem}.tsx`, `${base}.ts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`].includes(path);
}

function parseSource(path: string, text: string): ParsedSource {
  const kept = stripComments(text);
  const code = maskLiterals(kept);
  const edges: ImportEdge[] = [];
  // Strings are blanked in `code`, so a keyword there at the same offset is real code.
  const live = (at: number, word: string) => code.startsWith(word, at);
  for (const m of kept.matchAll(/\b(import|export)(\s+type\b)?\s*([^'"`;]*?)\bfrom\s*["']([^"']+)["']/g)) {
    if (!live(m.index, m[1]!) || m[2]) continue;
    const clause = m[3]!;
    const names = new Set<string>();
    const braces = /\{([^}]*)\}/.exec(clause)?.[1] ?? "";
    for (const part of braces.split(",")) {
      const n = /^\s*(type\s+)?([\w$]+)/.exec(part);
      if (n && !n[1]) names.add(n[2]!);
    }
    edges.push({ base: specifierBase(path, m[4]!), names, ns: /\*\s*as\s+([\w$]+)/.exec(clause)?.[1],
      reexportAll: m[1] === "export" && /^\s*\*\s*$/.test(clause), dynamic: false });
  }
  const loads = /\b(?:import\s*\(\s*|require\s*\(\s*|createRequire\([^)]*\)\(\s*|new\s+URL\(\s*|import\s+)["'`]([^"'`]+)["'`]/g;
  for (const m of kept.matchAll(loads)) {
    if (live(m.index, m[0]!.slice(0, 3))) edges.push({ base: specifierBase(path, m[1]!), names: new Set(), reexportAll: false, dynamic: true });
  }
  return { edges, code };
}

/** Each added function/class export or added module no file outside test/ (and outside its own file) imports or calls. */
export function exportsWithoutProductionCaller(
  addedExports: readonly AddedExport[],
  addedModules: readonly string[],
  tree: ProductionCallerTree,
): ProductionCallerFinding[] {
  if (addedExports.length === 0 && addedModules.length === 0) return [];
  const texts = new Map<string, string>();
  const text = (f: string) => texts.get(f) ?? texts.set(f, tree.read(f) ?? "").get(f)!;
  const parsed = new Map<string, ParsedSource>();
  const parse = (f: string) => parsed.get(f) ?? parsed.set(f, parseSource(f, text(f))).get(f)!;
  const exports = addedExports.filter((e) => new RegExp(
    `\\bexport\\s+(?:default\\s+)?(?:async\\s+)?(?:function\\b\\s*\\*?|(?:abstract\\s+)?class\\s)\\s*${escapeRe(e.symbol)}(?![\\w$])`,
  ).test(parse(e.path).code));
  const modules = addedModules.filter((m) => !isTestPath(m));
  if (exports.length === 0 && modules.length === 0) return [];
  const stem = (p: string) => posix.basename(p.replace(/\/index\.[^/]+$/, "")).replace(/\.[^.]+$/, "");
  const words = new Set([...exports.flatMap((e) => [e.symbol, stem(e.path)]), ...modules.map(stem)]);
  const files = [...new Set(tree.filesMentioning([...words]))].filter((f) => CODE_PATH.test(f)).sort();
  const loads = (f: string, target: string) => text(f).includes(stem(target)) && parse(f).edges.some((e) => baseNames(e.base, target));
  // A new module counts as a caller only once something outside test/ reaches it.
  const added = new Set(modules);
  const reached = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const m of modules) {
      if (reached.has(m) || !files.some((f) => f !== m && !isTestPath(f) && (!added.has(f) || reached.has(f)) && loads(f, m))) continue;
      reached.add(m);
      grew = true;
    }
  }
  const counts = (f: string) => isTestPath(f) || !added.has(f) || reached.has(f);
  const findings: ProductionCallerFinding[] = [];
  const finding = (path: string, symbol: string | undefined, testUsers: string[], what: string, fix: string): ProductionCallerFinding => ({
    check: "production-caller", severity: PRODUCTION_CALLER_SEVERITY, path, symbol, testUsers,
    message: `${path}: ${what}, and no file outside test/${symbol ? ` or ${path}` : ""} imports or calls it` +
      `${testUsers.length ? `; only ${testUsers.join(", ")} use it` : ""}. ${fix}`,
  });
  for (const e of exports) {
    const via = [e.path, ...files.filter((f) => f !== e.path && /\bexport\s*\*/.test(text(f)) && parse(f).edges.some((x) => x.reexportAll && baseNames(x.base, e.path)))];
    const name = escapeRe(e.symbol);
    const uses = (f: string) => f !== e.path && counts(f) && text(f).includes(e.symbol) && parse(f).edges.some((x) => via.some((t) => baseNames(x.base, t)) && (
      x.names.has(e.symbol) ||
      (x.ns !== undefined && new RegExp(`${NOT_PROPERTY}${escapeRe(x.ns)}\\s*\\.\\s*${name}(?![\\w$])`).test(parse(f).code)) ||
      (x.dynamic && new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(parse(f).code))));
    const users = files.filter(uses);
    if (users.some((f) => !isTestPath(f))) continue;
    const own = (parse(e.path).code.match(new RegExp(`${NOT_PROPERTY}${name}(?![\\w$])`, "gm")) ?? []).length > 1;
    findings.push(finding(e.path, e.symbol, users, `the diff adds the export ${e.symbol}`,
      `Add a call to ${e.symbol} from the production code that needs it, or do not export it` +
      `${own ? ` (${e.path} calls it itself, so only a test needs the export)` : ""}.`));
  }
  for (const m of modules) {
    if (reached.has(m)) continue;
    findings.push(finding(m, undefined, files.filter((f) => isTestPath(f) && loads(f, m)), "the diff adds this module",
      `Add an import of ${m} to the production module that runs it, or remove it.`));
  }
  return findings;
}

// ── SIZING (Rule 19) ─────────────────────────────────────────────────────────
// Count distinct concerns from `files:` plus criteria naming outside modules, never criteria.
// Many criteria over one module pass; multiple modules at risk<high flag (W1-T4, W1-T3E).

/** Basename minus extension of a repo-relative path, with `.test` folded away so
 *  `test/review.test.ts` and `src/lib/review.ts` name the SAME module. */
export function moduleIdFromPath(path: string): string | undefined {
  const m = path.match(/([^/\\]+)\.[A-Za-z0-9]+$/);
  if (!m) return undefined;
  return m[1].replace(/\.test$/, "").toLowerCase();
}

/** Cross-cutting subsystem nouns for criteria naming modules outside `files:` (or no files).
 *  Extend by rows. Use distinctive nouns: generic basenames tag `plan` on every task.
 *  Why: docs/forensics/task-linter.md#subsystem_lexicon. */
export const SUBSYSTEM_LEXICON: ReadonlyArray<{ tag: string; pattern: RegExp }> = [
  { tag: "daemon", pattern: /\bdaemon\b/i },
  { tag: "launchd", pattern: /\blaunchd\b|\blaunchctl\b/i },
  { tag: "crash-recovery", pattern: /\bchaos-drill\b|\bcrash-recover(?:y|ed)?\b/i },
];

/** Data/config companions do not add a subsystem merely through a different basename (rule 2).
 *  Each row pairs a path prefix with an extension; discounts concern count only (#153, W1-T92). */
export interface DataArtifactClass {
  tag: string;
  pathPattern: RegExp;
  extPattern: RegExp;
}

export const DATA_ARTIFACT_CLASSES: ReadonlyArray<DataArtifactClass> = [
  { tag: "plan-data", pathPattern: /^plan\//, extPattern: /\.(?:ya?ml|json|md)$/i },
  { tag: "config-data", pathPattern: /^config\//, extPattern: /\.(?:ya?ml|json|md)$/i },
  { tag: "settings-data", pathPattern: /^settings\//, extPattern: /\.(?:ya?ml|json|md)$/i },
];

/** True iff `path` matches BOTH the path prefix and the extension of some row in `classes` — a
 *  discounted data/config artifact rather than a code subsystem. */
export function isDataArtifact(
  path: string,
  classes: ReadonlyArray<DataArtifactClass> = DATA_ARTIFACT_CLASSES,
): boolean {
  return classes.some((c) => c.pathPattern.test(path) && c.extPattern.test(path));
}

export function proofTargetPaths(task: Task): string[] {
  const out: string[] = [];
  for (const c of task.acceptance ?? []) {
    const proof = (c.proof ?? "").trim();
    const grep = /^grep: .+ in (\S+)$/.exec(proof)?.[1];
    const unit = /^unit test: (\S+\/\S+\.[A-Za-z0-9]+)$/.exec(proof)?.[1];
    for (const p of [grep, unit]) if (p !== undefined) out.push(p);
  }
  return out;
}

/** A machine filing's text with its own `origin:` cause key masked out. A filer quotes the key it measured
 *  (W1-T9042, 2026-10-13: W1-T5984's `own-red:required checks red`), which names an observed symptom, not
 *  what the record will do. Only a machine record is masked; an operator record is read as written. */
export function withoutOwnCauseKey(text: string, task: { origin?: string; author_class?: string }): string {
  const origin = task.origin?.trim() ?? "";
  if (task.author_class !== "machine" || origin === "") return text;
  const colon = origin.indexOf(":");
  const keys = [origin, colon < 0 ? "" : origin.slice(colon + 1).trim()].filter((k) => k !== "");
  return keys.reduce((t, k) => t.replace(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<cause key>"), text);
}

/** Criteria text with each declared or proof-target path blanked (plain or escaped): the files: tally counts that file.
 *  A machine record's own cause key is masked first: a red named `no-daemon-loop-path` is a quoted symptom, not a
 *  daemon concern. The key is quoted without its origin's `#r<n>` rung, and a proof title writes its " in " as " within ". */
export function sizedCriteriaText(task: Task): string {
  const criteria = (task.acceptance ?? []).map((c) => `${c.claim ?? ""} ${c.proof ?? ""}`).join("\n");
  const plainIn = (value: string): string => value.replace(/ within /g, " in ");
  let text = withoutOwnCauseKey(plainIn(criteria), { ...task, origin: task.origin && plainIn(task.origin).replace(/#r\d+$/, "") });
  const paths = [...new Set([...(task.files ?? []), ...proofTargetPaths(task)])].filter((p) => p.includes("/"));
  for (const path of paths.sort((a, b) => b.length - a.length)) {
    const source = [...path].map((ch) => (/[A-Za-z0-9_-]/.test(ch) ? ch : `\\\\?${ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`)).join("");
    text = text.replace(new RegExp(source, "g"), " ");
  }
  return text;
}

/** Distinct concerns: discount a `test/` path only when its {@link moduleIdFromPath} equals
 *  `ownFalsifierSlug` ({@link LintOpts.duplicateSlug}); other tests remain ordinary concerns.
 *  Unknown slug preserves W1-T2543's behaviour; supplying one can only NARROW the discount.
 *  Why: docs/forensics/task-linter.md#subsystemsof (W1-T2525, W1-T2543). */
export function subsystemsOf(
  task: Task,
  dataArtifactClasses: ReadonlyArray<DataArtifactClass> = DATA_ARTIFACT_CLASSES,
  companionClasses: ReadonlyArray<CompanionPathClass> = COMPANION_PATH_CLASSES,
  ownFalsifierSlug?: string,
): Set<string> {
  const ids = new Set<string>();
  // Companions are collected separately and folded in only if nothing else survives, so the
  // discount cannot empty the tally. Two passes, because whether a companion counts depends on the
  // WHOLE file list, not the companion (W1-T2543).
  const companions = new Set<string>();
  for (const f of task.files ?? []) {
    if (isDataArtifact(f, dataArtifactClasses)) continue; // a data/config artifact, not a concern
    const id = moduleIdFromPath(f);
    if (!id) continue;
    if (isCompanionPath(f, companionClasses)) {
      // A known slug this companion does not match means it is not the task's own falsifier, so
      // count it like an ordinary file and keep the vacuity guard below from sweeping it (W1-T2525).
      if (ownFalsifierSlug !== undefined && id !== ownFalsifierSlug) ids.add(id);
      else companions.add(id);
    } else ids.add(id);
  }
  // A task declaring ONLY companions (a test-only change) still counts them — otherwise it would
  // score zero concerns and pass sizing vacuously, which is a worse answer than the one being fixed.
  if (ids.size === 0) for (const id of companions) ids.add(id);
  const text = sizedCriteriaText(task);
  for (const entry of SUBSYSTEM_LEXICON) {
    if (entry.pattern.test(text)) ids.add(entry.tag);
  }
  return ids;
}

/** Declared rename candidates, in order, whose module id would bring the concern count below 2.
 *  Diagnostic only: never changes {@link sizingViolation}'s verdict. Exact name equality matters;
 *  a few words' difference reads as a real span.
 *  Why: docs/forensics/task-linter.md#ownfalsifierrenamecandidates. */
export function ownFalsifierRenameCandidates(
  task: Task,
  ownFalsifierSlug: string | undefined,
  dataArtifactClasses: ReadonlyArray<DataArtifactClass> = DATA_ARTIFACT_CLASSES,
  companionClasses: ReadonlyArray<CompanionPathClass> = COMPANION_PATH_CLASSES,
): string[] {
  if (ownFalsifierSlug === undefined) return [];
  const out: string[] = [];
  for (const f of task.files ?? []) {
    if (!isCompanionPath(f, companionClasses)) continue;
    const id = moduleIdFromPath(f);
    if (id === undefined || id === ownFalsifierSlug) continue; // already matching — nothing to rename
    if (subsystemsOf(task, dataArtifactClasses, companionClasses, id).size < 2) out.push(f);
  }
  return out;
}

/** The suite path a candidate would take so its stem equals the shard's slug: same folder, same
 *  final extension, stem `<slug>.test`. Undefined without a slug or a folder. */
export function ownFalsifierSuiteRename(candidate: string, ownFalsifierSlug: string | undefined): string | undefined {
  if (!ownFalsifierSlug) return undefined;
  const m = /^(.*)\/[^/]+\.([A-Za-z0-9]+)$/.exec(candidate);
  return m ? `${m[1]}/${ownFalsifierSlug}.test.${m[2]}` : undefined;
}

/** Offer a rename only when {@link ownFalsifierRenameCandidates} proves it resolves the span.
 *  State the discount's condition: renaming must not hide two genuine concerns. With the shard's
 *  slug known, name the suite rename first: an ops record can take it, while the ops gate counts a
 *  shard rename as a deletion (W1-T17546). */
export function ownFalsifierRenameExit(candidates: readonly string[], ownFalsifierSlug?: string): string {
  if (candidates.length === 0) return "";
  const named = candidates.map((c) => `\`${c}\``).join(", ");
  const id = moduleIdFromPath(candidates[0]);
  const suite = ownFalsifierSuiteRename(candidates[0], ownFalsifierSlug);
  const suiteExit = suite === undefined
    ? ""
    : `rename that suite to \`${suite}\` so its stem is this shard's filename slug (the rename an ops-catalog ` +
      `record can take: the ops gate counts a renamed shard as a deletion), or, for a public-plan record, `;
  return (
    ` — or, ONLY IF ${named} is THIS task's own falsifier (the suite written to prove THESE ` +
    `acceptance criteria, not a suite that already exists for another concern), ${suiteExit}rename this shard ` +
    `so its filename slug is \`${id}\` and the two match: the span here exists solely because those ` +
    `two names differ, and W1-T2525's own-falsifier discount then applies. If the suite is not this ` +
    `task's own falsifier, the span is REAL and renaming to silence it is gaming Rule 19, not ` +
    `satisfying it — decompose instead`
  );
}

/** ≥2 concerns at risk<high blocks. At high, `band_meaning: blast-radius` preserves exemption;
 *  `span` reports the count as a WARN. Missing meaning stays silent without `riskTransition`;
 *  with it, newly-high tasks block and already-high tasks warn, preserving the standing backlog.
 *  A record at a {@link LANDED_SIZING_STATUSES} status reads its block as a warn (W1-T15273).
 *  Why: docs/forensics/task-linter.md#sizingviolation. */
export function sizingViolation(task: Task, opts: LintOpts = {}): LintViolation | undefined {
  // Special-case: retired withdrawals never dispatch, downgrade sizing to a warning.
  if (task.retirement === "withdrawn") {
    return {
      check: "sizing",
      severity: "warn",
      message:
        `retired (withdrawn) shard ${task.id} will never be built — sizing observation downgraded to warn`,
    };
  }
  const verdict = sizingVerdict(task, opts);
  // Read at the record's CURRENT status, so a requeue (merged → queued) gets the block back.
  if (verdict?.severity !== "block" || !LANDED_SIZING_STATUSES.has(task.status)) return verdict;
  return {
    ...verdict,
    severity: "warn",
    message: `${verdict.message} (record at status ${task.status}: it never dispatches again, so the span is ` +
      `reported, not refused — W1-T15273)`,
  };
}

/** Today's sizing verdict for an unretired record, before the landed-status downgrade. */
function sizingVerdict(task: Task, opts: LintOpts): LintViolation | undefined {
  // Unscoped callers carry the shard path rather than duplicate-check options; derive it purely.
  const ownFalsifierSlug = opts.duplicateSlug?.trim().toLowerCase() ||
    (task.sourcePath ? shardSlugFromPath(task.sourcePath)?.text.toLowerCase() : undefined);
  if (task.risk !== "high") {
    const subsystems = subsystemsOf(task, undefined, undefined, ownFalsifierSlug);
    if (subsystems.size < 2) return undefined;
    // The third exit rides on THIS message alone (W1-T2814). The `band_meaning: span` warn below
    // has already admitted a wide span, so it offers no exit a reader can take wrongly.
    return {
      check: "sizing",
      severity: "block",
      message:
        `spans ${subsystems.size} distinct subsystems/concerns (${[...subsystems].sort().join(", ")}) ` +
        `at risk:${task.risk} — Rule 19: raise to risk:high or decompose into one task per concern` +
        ownFalsifierRenameExit(ownFalsifierRenameCandidates(task, ownFalsifierSlug), ownFalsifierSlug),
    };
  }

  if (task.band_meaning === "blast-radius") return undefined; // exempt, exactly as today

  if (task.band_meaning === "span") {
    const subsystems = subsystemsOf(task, undefined, undefined, ownFalsifierSlug);
    if (subsystems.size < 2) return undefined;
    return {
      check: "sizing",
      severity: "warn",
      message:
        `spans ${subsystems.size} distinct subsystems/concerns (${[...subsystems].sort().join(", ")}) ` +
        `at risk:high, band_meaning:span — reported, not refused (W1-T2503): a wide span is what ` +
        `declaring band_meaning: span already admits`,
    };
  }

  // No band_meaning declared.
  const transition = opts.riskTransition;
  if (!transition) return undefined; // not diff-scoped ⇒ no opinion, exactly as before this task
  const newOrMovedToHigh = transition.baseTask === undefined || transition.baseTask.risk !== "high";
  if (!newOrMovedToHigh) {
    return {
      check: "sizing",
      severity: "warn",
      message:
        `risk:high with no band_meaning declared — part of the standing baseline (W1-T2503): ` +
        `reported, not refused. Declare band_meaning: span (Rule 19 SPAN, ≥2 subsystems/concerns) ` +
        `or band_meaning: blast-radius (dangerous regardless of span) whenever this task is next touched`,
    };
  }
  return {
    check: "sizing",
    severity: "block",
    message:
      `risk:high with no band_meaning declared — W1-T2503: a task this diff files or promotes to ` +
      `high must say which of the two things the band means: band_meaning: span (Rule 19's SPAN ` +
      `measure, ≥2 subsystems/concerns — the count is then REPORTED, never a refusal) or ` +
      `band_meaning: blast-radius (a dangerous change regardless of span: a boot script, an auth ` +
      `path, a merge arm — keeps today's exemption)`,
  };
}

// ── HEADLESS-FITNESS (Rule 18) ───────────────────────────────────────────────
// Auto-verify cannot require a TTY/operator. Precision comes from NEGATION, SELF-REFERENCE by
// content shape (never task-id allowlists), SPAWN-OWNERSHIP and PHRASE rows. Ambiguity still flags:
// a false positive costs a reword; a false negative dispatches work that cannot pass.
// Why: docs/forensics/task-linter.md#headless_forbidden_lexicon.

export interface LexiconEntry {
  tag: string;
  pattern: RegExp;
  /** Optional SPAWN-OWNERSHIP qualifier — scope-as-data, never a reason to delete the row. A hit is
   *  exempted when `qualifier` matches anywhere in the criterion's claim+proof text, i.e. its own
   *  words say the test or fixture created the process acted upon; absent or no match, the row
   *  fires. Why: W1-T118, the #268 false positive. */
  qualifier?: RegExp;
}

/** Shared SPAWN-OWNERSHIP cue: the criterion's own text names the test or fixture as what CREATED
 *  the process being acted upon. 'a worker fixture spawns a detached child … the child's process
 *  group killed' qualifies; 'the LIVE daemon killed mid-task' names no such actor. A row may reuse
 *  this or supply its own — the field is per-row DATA. Why: W1-T118. */
export const SPAWN_OWNERSHIP_CUE = /\b(?:spawns?|spawned|spawning|seeds?|seeded|seeding|fixture|in-process|test-spawned)\b/i;

export const HEADLESS_FORBIDDEN_LEXICON: ReadonlyArray<LexiconEntry> = [
  { tag: "overnight", pattern: /\bovernight\b/i },
  { tag: "reboot", pattern: /\breboot\b/i },
  { tag: "launchctl", pattern: /\blaunchctl\b/i },
  { tag: "loads-at-boot", pattern: /\bloads?\s+at\s+boot\b/i },
  { tag: "killed", pattern: /\bkilled\b/i, qualifier: SPAWN_OWNERSHIP_CUE },
  { tag: "operator-confirms", pattern: /\boperator\s+confirms?\b/i },
  { tag: "user-selects", pattern: /\buser\s+selects?\b/i },
  { tag: "manual-eyeball", pattern: /\bmanual[- ]eyeball(?:ed|ing)?\b/i },
  // Phrase-level live-demonstration signals: an imperative no headless worker can perform,
  // regardless of whether any single word above appears. A bare 'screenshot' is DELIBERATELY not a
  // row — measured against the live plan, it false-positived on an automated capture and on a
  // falsifier citing past evidence. Why: the #146 sweep, W1-T25/26/27/28, W1-T153/T184.
  {
    tag: "paste-then-revert",
    pattern: /\bpaste\s+the\s+(?:\w+\s+){0,2}(?:red|green|score|check)\b[\s\S]{0,40}?\bthen\s+revert\b/i,
  },
  {
    tag: "against-live-repo",
    pattern: /\brun\b[\s\S]{0,15}\bagainst\b[\s\S]{0,30}\b(?:sandbox|repo|repository)\b/i,
  },
  { tag: "operator-observes", pattern: /\boperator\s+observ(?:es?|ing|ed)\b/i },
];

/** Clause-boundary punctuation that scopes how far left a negation cue can reach. */
const CLAUSE_BOUNDARY = /[.,;:()—]/;

/** no/not/never/without/... — a negation cue, scanned within the SAME clause as a hit. */
const NEGATION_CUE = /\b(?:no|not|never|without|non|isn't|doesn't|won't|cannot|can't|nor)\b/i;

/** A quoted span: '...' or "...", excluding a contraction/possessive apostrophe (no
 *  letter immediately outside either delimiter — 'isn't' and 'daemon's' don't count). */
const QUOTE_SPAN = /(?<![\w])['"]([^'"]{2,200}?)['"](?![\w])/g;

interface LexiconHit {
  tag: string;
  start: number;
  end: number;
}

/** Every occurrence of every lexicon entry in `text`, sorted by position. */
function findLexiconHits(text: string, lexicon: ReadonlyArray<LexiconEntry>): LexiconHit[] {
  const hits: LexiconHit[] = [];
  for (const entry of lexicon) {
    const flags = entry.pattern.flags.includes("g") ? entry.pattern.flags : `${entry.pattern.flags}g`;
    const re = new RegExp(entry.pattern.source, flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      hits.push({ tag: entry.tag, start: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) re.lastIndex++; // never loop on a zero-width match
    }
  }
  hits.sort((a, b) => a.start - b.start);
  return hits;
}

/** Indices of `hits` that are part of a bare-'/'-joined enumeration of >=2 terms — a listed
 *  lexicon excerpt, not an instruction. Why: W1-T20c's self-description. */
function enumerationExemptIndices(hits: LexiconHit[], text: string): Set<number> {
  const exempt = new Set<number>();
  for (let i = 1; i < hits.length; i++) {
    if (text.slice(hits[i - 1].end, hits[i].start) === "/") {
      exempt.add(i - 1);
      exempt.add(i);
    }
  }
  return exempt;
}

/** True iff [start, end) falls entirely inside a quoted span of `text`. */
function isQuoted(text: string, start: number, end: number): boolean {
  QUOTE_SPAN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = QUOTE_SPAN.exec(text))) {
    if (start >= m.index && end <= m.index + m[0].length) return true;
  }
  return false;
}

/** True iff a negation cue precedes `start` within the SAME clause. */
function isNegationScoped(text: string, start: number): boolean {
  let clauseStart = 0;
  for (let i = start - 1; i >= 0; i--) {
    if (CLAUSE_BOUNDARY.test(text[i])) {
      clauseStart = i + 1;
      break;
    }
  }
  return NEGATION_CUE.test(text.slice(clauseStart, start));
}

/** True iff `tag`'s row carries a `qualifier` matching somewhere in `text` — the criterion's own
 *  words establish spawn-ownership. Unscoped by clause, unlike {@link isNegationScoped}, since
 *  ownership is usually established earlier in the criterion, in a different clause. No qualifier
 *  or no match ⇒ false, so an ambiguous criterion still flags. Why: W1-T118, the #268 positive. */
function isSpawnOwnershipQualified(text: string, tag: string, lexicon: ReadonlyArray<LexiconEntry>): boolean {
  const entry = lexicon.find((e) => e.tag === tag);
  if (!entry?.qualifier) return false;
  const re = new RegExp(entry.qualifier.source, entry.qualifier.flags.replace(/g/g, ""));
  return re.test(text);
}

/** Every criterion of an auto-verify task that hits `lexicon` outside a negation scope, a quoted
 *  span, or a bare-'/' enumeration. The `lexicon` parameter exists so the DATA table can grow with
 *  no change to this function. */
export function headlessFitnessViolations(
  task: Task,
  lexicon: ReadonlyArray<LexiconEntry> = HEADLESS_FORBIDDEN_LEXICON,
): LintViolation[] {
  if (task.verify !== "auto") return []; // only an auto-verify task is dispatched headless
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    // Joined with an em-dash, a CLAUSE_BOUNDARY char, so a negation cue or a quoted span in one
    // field can never leak into the other: claim and proof are separate clauses (W1-T81).
    const text = `${c.claim ?? ""} — ${c.proof ?? ""}`;
    const hits = findLexiconHits(text, lexicon);
    if (hits.length === 0) return;
    const enumExempt = enumerationExemptIndices(hits, text);
    const hit = hits.find(
      (h, idx) =>
        !enumExempt.has(idx) &&
        !isQuoted(text, h.start, h.end) &&
        !isNegationScoped(text, h.start) &&
        !isSpawnOwnershipQualified(text, h.tag, lexicon),
    );
    if (hit) {
      violations.push({
        check: "headless-fitness",
        severity: "block",
        message:
          `criterion ${i + 1} ("${(c.claim ?? "").slice(0, 80)}") uses live-context term '${hit.tag}' ` +
          "on an auto-verify task — Rule 18: move to verify:human or redesign for headless verification",
      });
    }
  });
  return violations;
}

// ── PROOF-SHAPE ──────────────────────────────────────────────────────────────
// Every criterion needs an OBSERVABLE proof, not a vibe ("works" / "correct" / empty). DATA-driven,
// like the two lexicons above.

const VIBE_PROOFS = new Set([
  "",
  "works",
  "it works",
  "correct",
  "is correct",
  "looks correct",
  "works correctly",
  "should work",
  "passes",
  "looks good",
  "fine",
  "yes",
  "done",
  "trust me",
]);

function isVibeProof(proof: string): boolean {
  return VIBE_PROOFS.has(proof.trim().toLowerCase().replace(/[.!]+$/, ""));
}

/** Every criterion whose proof is missing or a vibe phrase, not an observable. */
export function proofShapeViolations(task: Task): LintViolation[] {
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; prior-merge credit stands in place of a proof.
    if (isVibeProof(c.proof ?? "")) {
      violations.push({
        check: "proof-shape",
        severity: "block",
        message: `criterion ${i + 1} ("${(c.claim ?? "").slice(0, 60)}") has no observable proof — proof is "${c.proof ?? ""}"`,
      });
    }
  });
  return violations;
}

// ── PROOF-DIALECT (moratorium finding 9 — the dead proof floor) ─────────────
// Reuse review.ts's dialect predicate: prose never executes and falls to the keyword floor;
// zero executable proofs caps review. Check `demonstration:` BEFORE that floor: it honestly
// declares unexecuted evidence on `verify: human`, but would be an escape on `verify: auto`.
// Why: docs/forensics/task-linter.md#proofdialectviolations.

/** A near-miss dialect prefix — close enough to the real `unit test:`/`grep:` labels to read as an
 *  authoring typo rather than deliberate prose. None of these match {@link parseWhitelistedProof},
 *  so the proof still falls through to free prose. Checked at the START of the trimmed proof only,
 *  because a dialect label is how a proof begins (mirrors review.ts's `isDialectPrefixed`). */
export const NEAR_MISS_PREFIX_RE = /^(?:unit tests\s*:|unit test over\b|integration test\s*:)/i;

/** True iff a `unit test:` body reads as a runtime narrative rather than a literal test-title
 *  substring. `--test-name-pattern` is a substring match against a real title, so a compound,
 *  multi-clause body matches ZERO tests at review time and degrades to the keyword floor even
 *  though the proof parses. WARN-only regardless of `opts.proofDialect`, since some real titles are
 *  genuinely long. Why: the W1-T79 criteria-3/4 shape, W1-T72. */
function looksLikeNonTitleBody(body: string): boolean {
  return body.includes(" -> ") || body.includes("; ") || body.length > 100;
}

/** Every non-`satisfied_by` criterion whose proof does not parse as a {@link parseWhitelistedProof}
 *  shape — the dead proof floor. BLOCK by default, and since impl-AK every call site takes that
 *  default. A proof that DOES parse but reads as a non-title `unit test:` body (see {@link
 *  looksLikeNonTitleBody}) draws a separate WARN, always, independent of `opts.proofDialect`. */
export function proofDialectViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const severity: LintSeverity = opts.proofDialect ?? "block";
  const target = opts.taskRepoOwner === undefined ? undefined : { owner: opts.taskRepoOwner, repo: task.repo };
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; never expected to be executable prose
    const proof = c.proof ?? "";
    const trimmed = proof.trim();
    const claimHead = (c.claim ?? "").slice(0, 60);

    // W1-T277: proofDialect may demote parse failures, never illegal demonstration:auto proofs.
    if (isDemonstrationProof(trimmed)) {
      if (task.verify === "human") return;
      const head = trimmed.slice(0, 80) + (trimmed.length > 80 ? "…" : "");
      violations.push({
        check: "proof-dialect",
        severity: "block",
        message:
          `criterion ${i + 1} ("${claimHead}") proof "${head}" uses \`demonstration:\` on a verify:${task.verify} ` +
          "task — that dialect is legal ONLY on verify:human tasks (it declares an operator action the harness " +
          "will never execute); on a verify:auto task it is an escape hatch from the executable-proof rule and " +
          "is refused",
      });
      return;
    }

    const whitelisted = parseWhitelistedProof(proof, target)
      ?? parseWhitelistedProof(proof, target, opts.grepProofTargetKind);
    if (whitelisted) {
      if (whitelisted.kind === "test" && whitelisted.nameFiltered && looksLikeNonTitleBody(whitelisted.label)) {
        violations.push({
          check: "proof-dialect",
          severity: "warn",
          message:
            `criterion ${i + 1} ("${claimHead}") \`unit test:\` body "${whitelisted.label.slice(0, 80)}" reads as a ` +
            "runtime narrative, not a literal test-title substring — the W1-T79-criteria-3/4 shape (0 tests will " +
            "match at review time, degrading to the keyword floor); name the actual test's title instead",
        });
      }
      return;
    }
    const head = trimmed.slice(0, 80) + (trimmed.length > 80 ? "…" : "");
    let why: string;
    if (/^grep-absent:/i.test(trimmed)) {
      // W1-T15604: the inverted-verdict sibling of `grep:` shares its parse, so it is refused for the same causes.
      why =
        "a `grep-absent:` proof needs an explicit `in <path>` clause naming an in-checkout file " +
        "(no `..` traversal, absolute path, or glob) — not executable as written";
    } else if (isDialectPrefixed(trimmed)) {
      // W1-T3073: reuse the parser's unit-test remedy. Keep grep's pinned catch-all wording;
      // detailed grep refusals also reach authors through `rmd check-proof`.
      why =
        explainUnitTestProofRefusal(trimmed, target) ??
        "dialect-prefixed but refused by parseWhitelistedProof (e.g. a `grep:` proof with no `in <path>` clause, " +
          "or a path attempting traversal/a glob) — not executable as written";
    } else if (NEAR_MISS_PREFIX_RE.test(trimmed)) {
      why = "near-miss dialect prefix — did you mean `unit test:` (or `grep: <pattern> in <path>`)?";
    } else {
      why = "free prose — not executable";
    }
    violations.push({
      check: "proof-dialect",
      severity,
      message:
        `criterion ${i + 1} ("${claimHead}") proof "${head}" cannot execute (${why}) — the dead proof floor ` +
        "(moratorium finding 9): rewrite as `unit test: <path-or-test-title>` or `grep: <pattern> in <path>`",
    });
  });
  return violations;
}

/** W1-T18828: what a proof starts with for remudero-ops' ops-gate (its PROOF_PREFIXES): the one copy core reads. */
export const PLAN_GATE_PROOF_PREFIXES = ["unit test:", "grep:"] as const;

/** Whether the plan PR's gate reads `proof` as executable: it starts, letter for letter, with one of the two prefixes. */
export const hasPlanGateProofPrefix = (proof: string): boolean => PLAN_GATE_PROOF_PREFIXES.some((prefix) => proof.startsWith(prefix));

/** W1-T18828 — a proof this linter can run and the plan PR's gate refuses. {@link parseWhitelistedProof} runs prose that names
 *  one test file; ops-gate reads the prefix alone, so two machine filings went red (ops #6704 and #7489) and #7489 held two
 *  good records back with it. Only the checks that run before a plan PR opens ask this; a filed record is not judged again. */
export function planGateProofViolations(task: Task): LintViolation[] {
  return (task.acceptance ?? []).flatMap((criterion, i): LintViolation[] => {
    const proof = criterion.proof ?? "";
    if (criterion.satisfied_by || isDemonstrationProof(proof) || hasPlanGateProofPrefix(proof) || !parseWhitelistedProof(proof)) return [];
    return [{ check: "proof-dialect", severity: "block", message:
      `criterion ${i + 1} ("${(criterion.claim ?? "").slice(0, 60)}") proof "${proof.trim().slice(0, 80)}" does not start with ` +
      "`unit test:` or `grep:`, so the plan PR's gate refuses it: rewrite as `unit test: <path-or-test-title>` or `grep: <pattern> in <path>`" }];
  });
}

// ── PROOF-RESOLVABILITY (W1-T101 — a dialect prefix is a promise) ───────────
// A dialect prefix promises a resolvable artifact ({@link PROOF_PAYLOAD_SHAPES}); no prefix is
// untouched. TRAP: parseTestTarget accepts any non-path `unit test:` body, including zero matches.
// Refuse those only when they read as multi-clause narratives; a lone `X -> Y` is a valid title.
// Why: docs/forensics/task-linter.md#proofresolvabilityviolations (W1-T100, W1-T101, W1-T246).

export interface ProofPayloadShape {
  tag: string;
  /** Which dialect prefix this shape resolves. */
  dialect: "unit test" | "grep";
  /** Tested against the BODY — the proof text AFTER the dialect prefix. */
  pattern: RegExp;
}

/** DATA table — a new resolvable payload SHAPE is a row here, with no engine change (mirrors
 *  {@link SUBSYSTEM_LEXICON} / {@link DATA_ARTIFACT_CLASSES} / {@link HEADLESS_FORBIDDEN_LEXICON}). */
export const PROOF_PAYLOAD_SHAPES: ReadonlyArray<ProofPayloadShape> = [
  // unit test: a path-like token (test/*.test.ts) anywhere in the body.
  { tag: "test-path", dialect: "unit test", pattern: /\btest\/[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?\b/ },
  // unit test: an explicit ::test-name token — a literal '::' followed by a
  // non-empty name, unambiguous even when the token before it isn't a path.
  { tag: "test-name-token", dialect: "unit test", pattern: /::\s*\S/ },
  // grep: a pattern AND a trailing `in <path>` clause — the same shape parseDialectGrep requires
  // to parse at all, re-declared as DATA so the remedy text stays uniform across both dialects.
  { tag: "grep-in-path", dialect: "grep", pattern: /\bin\s+\S*[./]\S*\s*$/i },
];

/** How a proof's text starts when written in the executable dialect, matched EXACTLY. A near-miss
 *  prefix ({@link NEAR_MISS_PREFIX_RE}) makes no promise this rule polices and is a separate hint. */
const RESOLVABILITY_DIALECT_RE = /^(unit test|grep-absent|grep):\s*([\s\S]*)$/i;

/** Shared narrative bounds for {@link looksLikeScenarioNarrative} and generated proof docs
 *  (scripts/generate-proof-dialect.mjs, test/proof-dialect-doc.test.ts; W1-T2762).
 *  KIND: BACKSTOP (W1-T1266): only consulted after {@link PROOF_PAYLOAD_SHAPES} fails, separating
 *  single titles from narratives. Cannot refuse a shape the primary control admits. The second
 *  caller uses the same bounds to suppress duplicate proof-dialect warnings. */
export const SCENARIO_NARRATIVE_BOUNDS = {
  /** This many commas or more, alone, reads as a multi-clause narrative. */
  commasToRefuseAlone: 2,
  /** A `"; "` PLUS this many comma(s) also reads as a narrative — fewer commas than {@link
   *  commasToRefuseAlone} alone requires, since the semicolon already signals a second clause. */
  commasToRefuseWithSemicolon: 1,
} as const;

/** True iff `body` reads as a multi-clause scenario narrative rather than a single test's title.
 *  See the module comment above for why a lone arrow does not, by itself, qualify. No LENGTH decides
 *  it (W1-T14653): a long single title is judged when the build runs the proof, not here. */
function looksLikeScenarioNarrative(body: string): boolean {
  // W1-T18867: a body whose FIRST thing is a task id (`W1-T123`, `CONSOLE-T12`) is one title, whatever its commas
  // and semicolons. Mirrored by review.ts `readsAsScenarioNarrative`; the two change together.
  if (/^[A-Z][A-Z0-9]*-T[0-9]+[A-Za-z]?(?![A-Za-z0-9])/.test(body)) return false;
  const commas = (body.match(/,/g) ?? []).length;
  return (
    commas >= SCENARIO_NARRATIVE_BOUNDS.commasToRefuseAlone ||
    (body.includes("; ") && commas >= SCENARIO_NARRATIVE_BOUNDS.commasToRefuseWithSemicolon)
  );
}

/** Every criterion whose proof STARTS with the executable dialect but whose payload matches NONE of
 *  {@link PROOF_PAYLOAD_SHAPES} for it — a prefix promising executability without naming a
 *  resolvable artifact. A proof with no dialect prefix is never touched. BLOCK by default;
 *  `opts.proofResolvability: "warn"` demotes them at the pre-dispatch site, so the legacy backlog
 *  does not brick overnight. */
export function proofResolvabilityViolations(
  task: Task,
  opts: LintOpts = {},
  shapes: ReadonlyArray<ProofPayloadShape> = PROOF_PAYLOAD_SHAPES,
): LintViolation[] {
  const severity: LintSeverity = opts.proofResolvability ?? "block";
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; never expected to be executable prose
    const proof = c.proof ?? "";
    const trimmed = proof.trim();
    const m = trimmed.match(RESOLVABILITY_DIALECT_RE);
    if (!m) return; // no dialect prefix promised — untouched, prose is legitimate by design
    const prefix = m[1]!.toLowerCase();
    const dialect = (prefix === "grep-absent" ? "grep" : prefix) as "unit test" | "grep"; // grep-absent shares grep's payload shape
    const body = m[2]!.trim();
    if (shapes.some((s) => s.dialect === dialect && s.pattern.test(body))) return; // resolvable
    if (dialect === "grep" && opts.grepProofTargetKind && parseWhitelistedProof(proof, undefined, opts.grepProofTargetKind)) return;
    if (dialect === "unit test" && !looksLikeScenarioNarrative(body)) return; // a plausible single test title
    const claimHead = (c.claim ?? "").slice(0, 60);
    const head = trimmed.slice(0, 80) + (trimmed.length > 80 ? "…" : "");
    const remedy =
      dialect === "unit test"
        ? 'name the whole test file ("unit test: test/foo.test.ts") or one exact test title on its own ' +
          '("unit test: exact test title") — never the two joined by ::, which proof-dialect refuses'
        : 'name a pattern with an `in <path>` clause (e.g. "grep: TODO in src/lib/foo.ts")';
    violations.push({
      check: "proof-resolvability",
      severity,
      message:
        `criterion ${i + 1} ("${claimHead}") proof "${head}" is \`${m[1]}:\`-prefixed but names no resolvable ` +
        `artifact — ${remedy}, or drop the \`${m[1]}:\` prefix and write it as prose`,
    });
  });
  return violations;
}

// ── PROOF-GREP-SAFETY (W1-T287) ──────────────────────────────────────────────
// `execWhitelistedProof` runs `grep -arn -- <pattern> <path>`: BASIC regex, not `grep -F`.
// Use the measured metacharacter union across both grep implementations. Never-match hazards
// block; match-widening hazards warn, preserving working proofs across hosts.
// Why: docs/forensics/task-linter.md#proofgrepsafetyviolations (W1-T287, PR #1071, W1-T253).

/** The remedy sentence for each warning-tier metacharacter — the character's OWN fix, never a
 *  generic one: `.` and `?` fail in opposite directions, so a shared sentence would help neither. */
const BRE_WARNING_REMEDY: Readonly<Record<string, string>> = {
  ".": "matches ANY character in a BRE — the proof still finds its own text but would also match text you did not intend. Escape it (\\.) to mean a literal dot.",
  "?": "is LITERAL under the executor's own `grep -arn` (a BRE) but a QUANTIFIER under an ERE, so this pattern matches today and silently finds NOTHING under any grep that defaults to ERE — a clean zero, not an error. Write `[?]`, which is literal under both. Do NOT write `\\?`: that INVERTS the failure (a quantifier in GNU BRE, a literal in an ERE) and breaks the engine that works today.",
};


// ── GREP-TARGET EXTENSIONLESS-FILE (W1-T3653) ───────────────────────────────
// An injected blob/tree reader accepts extensionless files (hooks/pre-push, deploy/ scripts).
// Without checkout facts, retain review.ts's pure has-an-extension heuristic. Directories and
// absent extensionless paths refuse with distinct remedies; a dotted path parses as before.

/** Searchable fallback label for callers without checkout facts, including repo-free tests. */
export const GREP_TARGET_EXTENSIONLESS = "grep-target-extensionless-heuristic";

/** Every criterion whose `grep:` proof carries an unescaped BRE metacharacter. */
export function proofGrepSafetyViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const violations: LintViolation[] = [];
  const declaredFiles = task.files ?? [];
  for (const [i, c] of (task.acceptance ?? []).entries()) {
    const proof = typeof c.proof === "string" ? c.proof : "";
    const m = proof.trim().match(/^grep(?:-absent)?:\s*([\s\S]*)$/i);
    if (!m) continue;
    // Match parseDialectGrep's trailing path split. No whole-body fallback: pathless proofs
    // cannot run; warning on them was spurious (W1-T66, W1-T90).
    const pathClause = opts.grepProofTargetKind ? /^([\s\S]*?)\s+in\s+(\S+)\s*$/i : /^([\s\S]*?)\s+in\s+(\S*[./]\S*)\s*$/i;
    const split = m[1].match(pathClause);
    if (!split) continue;
    const path = split[2];
    if (opts.grepProofTargetKind && (path.includes("..") || path.includes("*") || posix.isAbsolute(path))) continue;
    const pattern = split[1].trim();
    if (!pattern) continue;
    const kind = opts.grepProofTargetKind?.(path);
    // An absent bare word may be trailing prose. Let proof-resolvability handle it unless the task names it as a file.
    if (kind === "absent" && !/[./]/.test(path) && !declaredFiles.includes(path)) continue;
    const where = `criterion ${i + 1} ("${(c.claim ?? "").slice(0, 56)}")`;
    // R-12/W1-T3653: checkout facts distinguish extensionless files, directories and typos;
    // without them, GREP_TARGET_EXTENSIONLESS keeps parseDialectGrep's heuristic and wording.
    const noFile = grepProofTargetRefusal(path, () => kind);
    if (noFile !== undefined) {
      violations.push({
        check: "proof-grep-safety",
        severity: "block",
        message:
          `${where} \`grep:\` ${noFile}. Never certifiable as written — refused either at parse or by ` +
          `the executor against the real checkout, so it would never execute cleanly and could ` +
          `certify nothing; name a real file instead (R-12).`,
      });
      continue;
    }
    const { blocking, warning } = breMetacharsIn(pattern);
    if (blocking.length) {
      violations.push({
        check: "proof-grep-safety",
        severity: "block",
        message:
          `${where} \`grep:\` pattern "${pattern.slice(0, 70)}" contains unescaped BRE ` +
          `metacharacter(s) ${blocking.map((x) => `\`${x}\``).join(", ")} — the executor runs ` +
          `\`grep -arn -- <pattern> <path>\`, a BASIC REGULAR EXPRESSION (BRE), so this may never ` +
          `match the literal text you mean (PR #1071: \`[call-site]\` was read as a character class). Escape it (\\${blocking[0]}) ` +
          `or reword the pattern. Verify with \`rmd check-proof\`, never with \`grep -F\` — that is a ` +
          `different matcher and reports a false green.`,
      });
    }
    // One remedy per distinct character: `.` and `?` fail in opposite directions.
    for (const ch of warning) {
      violations.push({
        check: "proof-grep-safety",
        severity: "warn",
        message:
          `${where} \`grep:\` pattern "${pattern.slice(0, 70)}" contains an unescaped \`${ch}\`, which ` +
          `${BRE_WARNING_REMEDY[ch] ?? "is a BRE metacharacter — escape it or reword the pattern."}`,
      });
    }
  }
  return violations;
}

// ── PROOF-GREP-UNMATCHABLE (W1-T1225 — a grep: pattern that can NEVER match) ─
// Positive line-seam/case-only detections distinguish broken patterns from forward references.
// Pure via LintOpts.readGrepProofFile; delegate detection to classifyGrepZeroHit. WARN only, no
// override; excluded from lintTask's aggregate and called only where reads are diff-bounded.
// Why: docs/forensics/task-linter.md#proofgrepunmatchableviolations.

/** Dialect grep's (pattern, path), identified by `--` as in {@link proofScopePath}.
 *  Legacy fenced args lack that separator: their split is unrecoverable, never guessed. */
function proofGrepPatternAndPath(w: WhitelistedProof): { pattern: string; path: string } | undefined {
  if (w.kind !== "grep" || w.args[1] !== "--") return undefined;
  return { pattern: w.args[2], path: w.args[3] };
}

/** Locate the 0-based case-only quote with a literal search; classifyGrepZeroHit owns the verdict.
 *  Undefined omits the quote rather than guessing. */
function firstLineIndexCaseInsensitive(lines: readonly string[], pattern: string): number | undefined {
  const needle = pattern.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(needle)) return i;
  }
  return undefined;
}

/** Locate a 0-based line-seam quote using classifyGrepZeroHit's newline/indent collapse.
 *  The classifier owns the verdict; absent/single-line literal matches return undefined. */
function wrappedLineSpan(fileText: string, pattern: string): { startLine: number; endLine: number } | undefined {
  let normalized = "";
  const lineOfChar: number[] = [];
  let line = 0;
  let i = 0;
  while (i < fileText.length) {
    const ch = fileText[i];
    if (ch === "\n") {
      normalized += " ";
      lineOfChar.push(line);
      line++;
      i++;
      while (i < fileText.length && (fileText[i] === " " || fileText[i] === "\t")) i++;
      continue;
    }
    normalized += ch;
    lineOfChar.push(line);
    i++;
  }
  const idx = normalized.indexOf(pattern);
  if (idx === -1) return undefined;
  const startLine = lineOfChar[idx];
  const endLine = lineOfChar[Math.min(idx + pattern.length - 1, lineOfChar.length - 1)];
  if (startLine === undefined || endLine === undefined || startLine === endLine) return undefined;
  return { startLine, endLine };
}

/** Remove only this task's acceptance block; undefined means not its record. PURE.
 *  Match the YAML list-item id; files: is not the record's identity.
 *  Under-strip ambiguity: dropping a line can invent a warning. Preserve sibling records. */
function ownPlanRecordOutsideAcceptance(taskId: string, path: string, fileText: string): string | undefined {
  const isRecord = path === "plan/tasks.yaml" || (path.startsWith("plan/tasks.d/") && /\.ya?ml$/.test(path));
  if (!isRecord) return undefined;
  const lines = fileText.split("\n");
  const start = lines.findIndex((line) => {
    if (!line.startsWith("- id:")) return false; // a two-space `  id:` anchor reads 0 corpus-wide
    const rest = line.slice("- id:".length).trim();
    return rest === taskId || rest === `"${taskId}"` || rest === `'${taskId}'`;
  });
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < lines.length && !/^- \S/.test(lines[end])) end++;
  const kept: string[] = [];
  let dropIndent: number | undefined;
  let stripped = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i < start || i >= end) {
      kept.push(line);
      continue;
    }
    if (dropIndent !== undefined) {
      if (line.trim() === "") continue;
      if (line.length - line.trimStart().length > dropIndent) continue;
      dropIndent = undefined;
    }
    const header = /^(\s*)acceptance:\s*$/.exec(line);
    if (header) {
      dropIndent = header[1].length;
      stripped = true;
      continue;
    }
    kept.push(line);
  }
  return stripped ? kept.join("\n") : undefined;
}

/**
 * W1-T17645: the grep-proof verdicts below are pure in their pattern and file text, and an inbox reclassification
 * asks them again for every proposal whenever its key moves (OBSERVED 2026-12-21, RECON DN3: 4.8 s of every 15 s
 * busy minute of serve's slow lane). Each verdict is held per target slot (a path, or a path read as one task's
 * own record) under the digest of the text it was judged on; a slot whose text changed is judged afresh.
 */
const grepVerdicts = new Map<string, { digest: string; verdicts: Map<string, unknown> }>();
let grepJudgements = 0;

/** How many grep-proof verdicts were judged rather than read back held, since this module loaded. */
export function grepVerdictsJudged(): number {
  return grepJudgements;
}

function heldGrepVerdict<T>(slot: string, fileText: string, question: string, judge: () => T): T {
  const digest = createHash("sha1").update(fileText).digest("hex");
  let held = grepVerdicts.get(slot);
  if (held?.digest !== digest) grepVerdicts.set(slot, held = { digest, verdicts: new Map() });
  if (held.verdicts.has(question)) return held.verdicts.get(question) as T;
  const verdict = judge();
  grepJudgements++;
  held.verdicts.set(question, verdict);
  return verdict;
}

function grepZeroHitIn(slot: string, pattern: string, fileText: string): GrepZeroCause {
  return heldGrepVerdict(slot, fileText, `zero\u0000${pattern}`, () => classifyGrepZeroHit(pattern, fileText));
}

/** The slot a proof's text is held under: its path, or its path as `taskId`'s own record when that is what was read. */
function grepSlot(path: string, taskId: string, rawFileText: string, fileText: string): string {
  return fileText === rawFileText ? path : `${path}\u0000${taskId}`;
}

/** Every `grep:` proof aimed at the task's OWN plan record whose pattern finds nothing there but the
 *  criterion carrying it. A pattern is everything before `" in <path>"` (`parseDialectGrep`,
 *  review.ts), so such a proof matches its own `proof:` line BY CONSTRUCTION and certifies its own
 *  text rather than the record's. Cedes line-seam and case-only to {@link
 *  proofGrepUnmatchableViolations}, whose diagnosis is the sharper one, so the two never both
 *  report a criterion. WARN-only with no override, per the 2026-09-06 operator ruling (W1-T2983). */
export function proofGrepSelfCertifyingViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const readGrepProofFile = opts.readGrepProofFile;
  if (!readGrepProofFile) return [];
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to parse
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted) return; // does not parse — proof-dialect's concern, not this one
    const target = proofGrepPatternAndPath(whitelisted);
    if (!target) return; // not a dialect grep proof (see the helper's own doc comment)
    const fileText = readGrepProofFile(target.path);
    if (fileText === undefined) return; // not on disk yet — a legitimate forward reference
    const outside = ownPlanRecordOutsideAcceptance(task.id, target.path, fileText);
    if (outside === undefined) return; // not this task's own record
    if (grepZeroHitIn(target.path, target.pattern, fileText) !== "matched") return; // absent, or the sibling's
    if (grepZeroHitIn(grepSlot(target.path, task.id, fileText, outside), target.pattern, outside) !== "absent") return; // real evidence, or the sibling's
    const claimHead = (c.claim ?? "").slice(0, 60);
    const patternHead = target.pattern.slice(0, 70);
    violations.push({
      check: "proof-grep-self-certifying",
      severity: "warn",
      message:
        `criterion ${i + 1} ("${claimHead}") \`grep:\` pattern "${patternHead}" matches NOTHING in ` +
        `${target.path} outside ${task.id}'s own \`acceptance:\` block — the only line it finds is the ` +
        'proof that carries it. A pattern is everything before " in <path>", so a proof aimed at the ' +
        "record it lives in matches ITSELF and pins nothing the record actually says. Re-anchor on a " +
        "phrase from the rationale, design or note prose, then confirm it still reads a hit with the " +
        "acceptance block deleted.",
    });
  });
  return violations;
}

export function proofGrepAlreadyTrueViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const { readGrepProofFile, baseAcceptance } = opts;
  if (!readGrepProofFile || !baseAcceptance || task.verify !== "auto") return [];
  const current = task.acceptance ?? [];
  const judged = new Set([
    ...criteriaAdded(baseAcceptance, current),
    ...criteriaProofChanged(baseAcceptance, current).map((pair) => pair.current),
  ]);
  const violations: LintViolation[] = [];
  current.forEach((c, i) => {
    if (!judged.has(c) || c.satisfied_by || (c as { kind?: unknown }).kind === "guard") return;
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    const target = whitelisted && proofGrepPatternAndPath(whitelisted);
    if (!target) return;
    const rawFileText = readGrepProofFile(target.path);
    if (rawFileText === undefined) return;
    const fileText = ownPlanRecordOutsideAcceptance(task.id, target.path, rawFileText) ?? rawFileText;
    if (grepZeroHitIn(grepSlot(target.path, task.id, rawFileText, fileText), target.pattern, fileText) !== "matched") return;
    violations.push({
      check: "proof-grep-already-true",
      severity: "warn",
      message:
        `criterion ${i + 1} ("${(c.claim ?? "").slice(0, 60)}") \`grep:\` pattern "${target.pattern.slice(0, 70)}" ` +
        `ALREADY MATCHES in ${target.path} on this tree, so proof-discrimination (a proof must fail at ` +
        "the merge base and pass at head) grades it executed_stale and the build can never go green. " +
        "Re-anchor the pattern on text the build ADDS, or declare `kind: guard` on the criterion when " +
        "preservation of existing text is the point.",
    });
  });
  return violations;
}

/** (W1-T11376) Every NEW or CHANGED `grep:` proof that can only certify comment text in its target: the pattern opens
 *  with the target's comment opener, or every line it matches at head is a comment ({@link
 *  grepProofCanOnlyCertifyComments}, review's own rule). Review grades such a proof `executed_stale` whatever the build
 *  does, so it is refused where it is written. A target not on disk yet is judged by the opener arm alone. A `kind: guard`
 *  criterion is out of scope, as it is for {@link proofGrepAlreadyTrueViolations}. */
export function proofGrepCommentOnlyViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const { readGrepProofFile, baseAcceptance } = opts;
  if (!baseAcceptance || task.verify !== "auto") return [];
  const current = task.acceptance ?? [];
  const judged = new Set([
    ...criteriaAdded(baseAcceptance, current),
    ...criteriaProofChanged(baseAcceptance, current).map((pair) => pair.current),
  ]);
  const violations: LintViolation[] = [];
  current.forEach((c, i) => {
    if (!judged.has(c) || c.satisfied_by || (c as { kind?: unknown }).kind === "guard") return;
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    const target = whitelisted && proofGrepPatternAndPath(whitelisted);
    if (!target) return;
    const rawFileText = readGrepProofFile?.(target.path);
    const fileText = rawFileText === undefined ? undefined : (ownPlanRecordOutsideAcceptance(task.id, target.path, rawFileText) ?? rawFileText);
    const commentOnly = fileText === undefined || rawFileText === undefined
      ? grepProofCanOnlyCertifyComments(target.pattern, target.path, fileText)
      : heldGrepVerdict(grepSlot(target.path, task.id, rawFileText, fileText), fileText, `comment\u0000${target.pattern}`,
        () => grepProofCanOnlyCertifyComments(target.pattern, target.path, fileText));
    if (!commentOnly) return;
    violations.push({
      check: "proof-grep-comment-only",
      severity: "block",
      message:
        `criterion ${i + 1} ("${(c.claim ?? "").slice(0, 60)}") \`grep:\` pattern "${target.pattern.slice(0, 70)}" can only ` +
        `match comment text in ${target.path}: review grades a grep proof whose every matching line is a comment ` +
        "executed_stale, so the criterion can never pass whatever the build does. Use a `unit test:` proof, or grep " +
        "a code line the build adds.",
    });
  });
  return violations;
}

/** (W1-T14426) Every NEW or CHANGED `grep:` proof whose pattern {@link wrappedGrepPattern} finds wrapped in quote marks. */
export function proofGrepWrappedPatternViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const { baseAcceptance } = opts;
  if (!baseAcceptance) return [];
  const current = task.acceptance ?? [];
  const judged = new Set([
    ...criteriaAdded(baseAcceptance, current),
    ...criteriaProofChanged(baseAcceptance, current).map((pair) => pair.current),
  ]);
  const violations: LintViolation[] = [];
  current.forEach((c, i) => {
    if (!judged.has(c) || c.satisfied_by) return;
    const proof = c.proof ?? "";
    const wrapped = wrappedGrepPattern(proof);
    if (!wrapped) return;
    const path = /\s+in\s+(\S+)\s*$/.exec(proof)?.[1] ?? "<path>";
    violations.push({
      check: "proof-grep-safety",
      severity: "block",
      message:
        `criterion ${i + 1} wraps its grep pattern in ${wrapped.delimiter}; use: grep: ${wrapped.bare} in ${path}. ` +
        "The executor runs grep with no -F, so the quote marks become text the file must contain. The " +
        "acceptance-author gate refuses this proof shape when the PR opens.",
    });
  });
  return violations;
}

function proofGrepBareIdentifierViolations(task: Task, opts: LintOpts): LintViolation[] {
  const { baseAcceptance } = opts;
  if (!baseAcceptance) return [];
  const current = task.acceptance ?? [];
  const judged = new Set([
    ...criteriaAdded(baseAcceptance, current),
    ...criteriaProofChanged(baseAcceptance, current).map((pair) => pair.current),
  ]);
  const violations: LintViolation[] = [];
  for (const [i, criterion] of current.entries()) {
    if (!judged.has(criterion) || criterion.satisfied_by) continue;
    const proof = parseWhitelistedProof(criterion.proof ?? "");
    if (!proof || proof.authorSelectedArgv) continue;
    const target = proofGrepPatternAndPath(proof);
    if (!target || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(target.pattern)) continue;
    violations.push({
      check: "grep-proof-bare-identifier",
      severity: "block",
      message:
        `criterion ${i + 1} \`grep: ${target.pattern} in ${target.path}\` uses a bare identifier that can match ` +
        `inside a longer identifier. Use the call form \`${target.pattern}(\` or a word-bounded pattern.`,
    });
  }
  return violations;
}

/** Every `grep:` proof whose named file exists and whose pattern is a POSITIVE detection of
 *  unmatchability: {@link classifyGrepZeroHit} returns "line-seam" or "case-only". Silent otherwise
 *  — not on disk yet, absent in every probed form (both legitimate forward references), or already
 *  matching today (`executed_stale`'s business, W1-T273). WARN-only, with no override. */
export function proofGrepUnmatchableViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const readGrepProofFile = opts.readGrepProofFile;
  if (!readGrepProofFile) return [];
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to parse
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted) return; // does not parse — proof-dialect's concern, not this one
    const target = proofGrepPatternAndPath(whitelisted);
    if (!target) return; // not a dialect grep proof (see the helper's own doc comment)
    const rawFileText = readGrepProofFile(target.path);
    if (rawFileText === undefined) return; // not on disk yet — a legitimate forward reference
    // W1-T2990: a proof aimed at its OWN record supplies its own match, so every line-seam in that
    // family read "matched" here and this check stayed silent about it. Judge such a proof against
    // the record MINUS its own acceptance block; every other target is unchanged.
    const fileText = ownPlanRecordOutsideAcceptance(task.id, target.path, rawFileText) ?? rawFileText;
    const cause = grepZeroHitIn(grepSlot(target.path, task.id, rawFileText, fileText), target.pattern, fileText);
    if (cause !== "line-seam" && cause !== "case-only") return; // matched / absent: both silent
    const claimHead = (c.claim ?? "").slice(0, 60);
    const where = `criterion ${i + 1} ("${claimHead}")`;
    const patternHead = target.pattern.slice(0, 70);
    if (cause === "line-seam") {
      const lines = fileText.split("\n");
      const span = wrappedLineSpan(fileText, target.pattern);
      const quoted = span
        ? "\n" +
          Array.from({ length: span.endLine - span.startLine + 1 }, (_, k) => `    ${lines[span.startLine + k]}`).join(
            "\n",
          )
        : "";
      violations.push({
        check: "proof-grep-unmatchable",
        severity: "warn",
        message:
          `${where} \`grep:\` pattern "${patternHead}" IS present in ${target.path}, but a line break ` +
          "falls inside it — grep is line-based and this can NEVER match, no matter how long the work " +
          `is waited on.${quoted}\nAnchor the pattern on a phrase that fits entirely on one line.`,
      });
    } else {
      const lines = fileText.split("\n");
      const lineIdx = firstLineIndexCaseInsensitive(lines, target.pattern);
      const quoted = lineIdx !== undefined ? `\n    ${lines[lineIdx]}` : "";
      violations.push({
        check: "proof-grep-unmatchable",
        severity: "warn",
        message:
          `${where} \`grep:\` pattern "${patternHead}" IS present in ${target.path} only under ` +
          "DIFFERENT CAPITALISATION — grep has no case-fold by default and this can NEVER match as " +
          `written.${quoted}\nCopy the file's own capitalisation into the proof verbatim.`,
      });
    }
  });
  return violations;
}

// ── PROOF-ENGINE-DIVERGENCE (W1-T2294 — a pattern whose meaning depends on the engine) ──────
// The house `grep:` DIALECT always compiles to `["-arn", "--", pattern, path]`, so it is BRE and
// only BRE, author-unselectable: that arm cannot diverge and is not this check's business. The
// LEGACY fenced shape passes the author's own argv through, so `-E` is reachable there and nothing
// inspects it — `proofGrepSafetyViolations` matches `^grep:` first, so a backticked proof never
// reaches `breMetacharsIn`. This check finds that arm through {@link
// WhitelistedProof.authorSelectedArgv}, set only by that branch, never re-derived from `args`.
// BEHAVIOURAL, NOT LEXICAL: a pattern valid under both engines that MEANS DIFFERENT THINGS carries
// nothing in its text to distinguish it, so it is compiled both ways and lines counted. `?` MUST
// NOT move from `BRE_WARNING_METACHARS`. Why: W1-T2294 (measured on `mergeConflict?:`).

/** The 7 characters that are METACHARACTERS in a POSIX EXTENDED regular expression but LITERAL in a
 *  BASIC one unless escaped — the set `grep-zero-cause.ts`'s `JS_METACHAR_LITERAL_IN_BRE` tracks,
 *  kept in sync by both being the measured BRE/ERE difference rather than by an import. `.`, `*`,
 *  `^`, `$`, `[`, `]` are absent: they mean the same in both engines and cannot diverge. */
const ERE_ONLY_METACHARS = new Set(["?", "+", "|", "(", ")", "{", "}"]);

/** `pattern` rewritten so a JS `RegExp` reads it the way a BRE does. It reuses {@link
 *  BRE_CONSTRUCT_AFTER_BACKSLASH}, named rather than counted so the two cannot drift again. */
function breEmulatingSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        out += "\\\\";
        break;
      }
      out += BRE_CONSTRUCT_AFTER_BACKSLASH.includes(next) ? next : "\\" + next;
      i++; // the escape consumes its next char
      continue;
    }
    out += ERE_ONLY_METACHARS.has(ch) ? "\\" + ch : ch;
  }
  return out;
}

/** Longest translated regex source this check compiles — the bound `grep-zero-cause.ts` and
 *  `ledger-grep.ts` use, for the same reason: a pattern arrives as free-form proof text, and this
 *  module compiles it into a backtracking `RegExp` with no timeout. */
const MAX_ENGINE_PROBE_SOURCE_LENGTH = 200;

/** Compile `source` as a `RegExp`, declining rather than guessing when it is too long, is
 *  ReDoS-shaped (the nested-quantifier `(a+)+`/`(a*)*` trigger), or is not valid JS regex. */
function boundedRegExp(source: string, flags: string): RegExp | undefined {
  if (source.length > MAX_ENGINE_PROBE_SOURCE_LENGTH) return undefined;
  if (/\([^()]*[+*][^()]*\)[+*]/.test(source)) return undefined;
  try {
    return new RegExp(source, flags);
  } catch {
    return undefined;
  }
}

/** Count of lines in `fileText` the compiled pattern matches — the same unit `grep -n` reports. */
function lineHitCount(re: RegExp, fileText: string): number {
  let hits = 0;
  for (const line of fileText.split("\n")) if (re.test(line)) hits++;
  return hits;
}

/** The (pattern, path) a LEGACY fenced `grep:` proof's raw argv names. Flags before the `--`
 *  separator are the author's own and irrelevant to WHAT is searched: the first non-flag token is
 *  the pattern, the last the path, and `undefined` when the argv carries no path. */
function legacyGrepPatternAndPath(args: readonly string[]): { pattern: string; path: string } | undefined {
  const sepIdx = args.indexOf("--");
  const rest = sepIdx === -1 ? args.filter((a) => !a.startsWith("-")) : args.slice(sepIdx + 1);
  if (rest.length < 2) return undefined;
  return { pattern: rest[0], path: rest[rest.length - 1] };
}

/** Every LEGACY (author-argv) `grep:` proof whose pattern reads a DIFFERENT hit count under BRE
 *  than under ERE against its named file. Silent whenever: no `opts.readGrepProofFile` reader, the
 *  proof is the house dialect form (which never diverges), the file is not on disk yet, either
 *  engine declines to compile the pattern, or both engines agree. WARN-only, like {@link
 *  proofGrepUnmatchableViolations}: a proof pinned to one engine on purpose is not necessarily
 *  wrong, so this names the disagreement for a human to judge. */
export function proofEngineDivergenceViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const readGrepProofFile = opts.readGrepProofFile;
  if (!readGrepProofFile) return [];
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to parse
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted || whitelisted.kind !== "grep" || !whitelisted.authorSelectedArgv) return;
    const target = legacyGrepPatternAndPath(whitelisted.args);
    if (!target || target.path.includes("..")) return;
    const fileText = readGrepProofFile(target.path);
    if (fileText === undefined) return; // not on disk yet — a legitimate forward reference
    const bre = boundedRegExp(breEmulatingSource(target.pattern), "");
    const ere = boundedRegExp(target.pattern, "");
    if (!bre || !ere) return; // declines rather than guesses
    const breHits = lineHitCount(bre, fileText);
    const ereHits = lineHitCount(ere, fileText);
    if (breHits === ereHits) return; // same meaning under either engine — nothing to report
    const claimHead = (c.claim ?? "").slice(0, 60);
    const where = `criterion ${i + 1} ("${claimHead}")`;
    violations.push({
      check: "proof-engine-divergence",
      severity: "warn",
      message:
        `${where} \`grep\` proof pattern "${target.pattern.slice(0, 70)}" against ${target.path} ` +
        `reads ${breHits} hit(s) under a BASIC regular expression (grep's default) and ${ereHits} ` +
        `under an EXTENDED one (\`-E\`) — this proof's fenced \`` + "`grep ...`" + `\` form passes ` +
        "the author's own argv through, so the engine is whichever flags happen to be present " +
        "(unlike the house `grep:` dialect, which is always BRE and cannot diverge), and nothing " +
        "records which one actually ran when this proof was last judged pass. Rewrite it as the " +
        `house dialect (\`grep: ${target.pattern} in ${target.path}\`) — fixed BRE, no engine ` +
        "choice — or reword the pattern so it means the same thing under both.",
    });
  });
  return violations;
}

// ── PROOF-SCOPE (W1-T310 — a proof naming a path the task never declared) ───
// `scopeGuardOutOfScopeFiles` compares a branch's diff against the declared `files:` by EXACT Set
// membership, never a prefix or glob, so a proof naming a path outside that set is guaranteed to
// trip it once the work is done. `lint-plan` used to pass such a task: it validates proof SHAPE and
// RESOLVABILITY, never whether the artifact a proof names is inside the task's own scope.
// THE REAL CONSEQUENCE IS A VERDICT, NOT A REFUSAL: `judgeCriterion` grades a pure-path
// `unit test:` proof `not_yet_built` only when its path is in `forwardReferenceFiles`, built from
// this task's `files:`, so a path outside it grades `executed_fail` when absent at review,
// overriding keyword coverage and failing the PR. It REUSES parseWhitelistedProof, so it cannot
// disagree with `rmd check-proof`. SEVERITY DEFAULTS TO WARN, measured; ONE CONJUNCTION
// AUTO-ESCALATES to block — a mis-declared path ALSO absent at head AND `verify: auto`.
// Why: docs/forensics/task-linter.md#proofscopeviolations (W1-T310, W1-T309, W1-T2287).

/** The repo-relative path a {@link WhitelistedProof} names, or `undefined` when it names none. It
 *  mirrors how parseTestTarget/parseDialectGrep build `label`/`args`: a test-kind proof's `label`
 *  IS the literal path unless `nameFiltered`, and a grep-kind proof's path is the token after the
 *  `--` separator. A legacy fenced proof carries none, so it names no path here. */
function proofScopePath(w: WhitelistedProof): string | undefined {
  if (w.fileState) return w.fileState.path;
  if (w.kind === "test") return w.nameFiltered ? undefined : w.label;
  return w.args[1] === "--" ? w.args[3] : undefined;
}

/** Every criterion whose proof names a path OUTSIDE the task's declared `files:`. WARN by default,
 *  auto-escalated to "block" only when the path is also absent at head (per `opts.moduleExists`)
 *  and the task is `verify: auto`. See the section comment above. */
export function proofScopeViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const declared = new Set(task.files ?? []);
  const dispatchable = task.verify === "auto";
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to parse
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted) return; // does not parse — proof-dialect's concern, not this one
    const path = proofScopePath(whitelisted);
    if (!path) return; // names no path (design point 4) — nothing to compare
    if (declared.has(path)) return; // inside the declared scope — silent
    // NO PREDICATE ⇒ NO ESCALATION: absent `opts.moduleExists` this stays the plain warn default
    // rather than guessing at disk state (W1-T2287).
    const absentAtHead = opts.moduleExists ? !opts.moduleExists(path) : false;
    const severity: LintSeverity = opts.proofScope ?? (absentAtHead && dispatchable ? "block" : "warn");
    const claimHead = (c.claim ?? "").slice(0, 60);
    violations.push({
      check: "proof-scope",
      severity,
      message:
        `criterion ${i + 1} ("${claimHead}") proof names "${path}", which is OUTSIDE this task's ` +
        `declared files: [${[...declared].join(", ")}]. The scope guard (run-task.ts's ` +
        "scopeGuardOutOfScopeFiles) does NOT refuse this — it pushes the branch and logs " +
        "scope_guard.overrun, flagged rather than blocked. The real consequence is graded, not " +
        `refused: judgeCriterion (review.ts) can only carve this proof out as not_yet_built when ` +
        `"${path}" is a member of this task's declared files: — since it is not, if "${path}" is ` +
        "still absent when this is reviewed, the criterion grades executed_fail instead, which " +
        "overrides keyword coverage and fails the PR. " + (opts.moduleExists && absentAtHead
          ? `"${path}" does not exist in the tree, so do NOT add it to files: — name an existing ` +
            "in-scope path in the proof, or drop the criterion (W1-T9307)."
          : `Add "${path}" to files: or rewrite the proof to name a path already in scope.`),
    });
  });
  return violations;
}

// ── PROOF-SELF-PATH (W1-T1070 — a proof naming the shard's OWN record) ──────
// A proof at the task's OWN shard/monolith path (`task.sourcePath`, set once at parse time by
// parseTasksFromYaml from the file the record actually lives in) is a DIFFERENT defect from an
// ordinary out-of-scope proof, and `proofScopeViolations`' own first-listed remedy ("add the path
// to files:") is actively harmful here: the shard is read ONLY through an implementing PR's
// `Remudero-Task:` trailer, on a diff Rule 15 refuses to let a worker touch at all
// (criterionFieldTampered), so a self-path proof matches base and head IDENTICALLY at implement
// time regardless of what files: says, and grades executed_stale by construction. Declaring the
// path does not change that — it only silences the generic warning (design point (ii); two shards
// already took that "fix" and are now scoped to nothing but their own YAML). This check therefore
// does NOT consult declared files: at all, and proofScopeViolations above is left untouched (design
// point (vi)) — a self-path proof may still ALSO trip proof-scope when it is not declared, and that
// is fine: the two checks answer different questions. WARN by default so no queued task is refused
// at dispatch; the changed-tasks pass raises it to block (see LintOpts.proofSelfPath).
// Why: docs/forensics/task-linter.md#proofselfpathviolations (W1-T1070, W1-T310, W1-T1056).

/** Every criterion whose `grep:`/`unit test:` proof names THIS task's own shard or monolith record
 *  — `task.sourcePath`. See the section comment above; `undefined` sourcePath (a hand-built fixture
 *  Task, never parsed from disk) has no file to compare against and is silent. */
export function proofSelfPathViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const ownPath = task.sourcePath;
  if (!ownPath) return [];
  const severity: LintSeverity = opts.proofSelfPath ?? "warn";
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to parse
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted) return; // does not parse — proof-dialect's concern, not this one
    const path = proofScopePath(whitelisted);
    if (!path) return; // names no path (a name-filtered unit test:, or bare prose) — nothing to compare
    if (path !== ownPath) return; // names some other file — proof-scope's business, not this one
    const claimHead = (c.claim ?? "").slice(0, 60);
    violations.push({
      check: "proof-self-path",
      severity,
      message:
        `criterion ${i + 1} ("${claimHead}") proof names "${path}" — THIS TASK'S OWN shard/record ` +
        "file. That path is read only through an implementing PR's Remudero-Task: trailer, on a " +
        "diff that never touches the shard itself (Rule 15's criterionFieldTampered refuses a " +
        "worker who edits criteria at all), so the proof matches base and head identically at " +
        "implement time and grades executed_stale by construction, no matter what files: says. " +
        `Adding "${path}" to files: does NOT fix this — that only silences the generic proof-scope ` +
        "warning without changing the proof, which stays exactly as stale. Move this proof to the " +
        "FILING PR's own ## Acceptance body block, where it discriminates real bytes, and give this " +
        "criterion a proof about the code the task will actually change.",
    });
  });
  return violations;
}

/** W1-T4818: every proof is a `grep:` of the task's own shard — nothing to build. WARN ONLY (operator 2026-09-30). */
export function isRecordTask(task: Task): boolean {
  const ownPath = task.sourcePath;
  const criteria = task.acceptance ?? [];
  if (!ownPath || criteria.length === 0) return false;
  return criteria.every((c) => {
    if (c.satisfied_by) return false;
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    return whitelisted?.kind === "grep" && proofScopePath(whitelisted) === ownPath;
  });
}

export function recordTaskViolations(task: Task): LintViolation[] {
  if (!isRecordTask(task)) return [];
  return [
    {
      check: "record-task",
      severity: "warn",
      message:
        `task ${task.id}: every acceptance proof greps its OWN shard (${task.sourcePath}), so there is ` +
        "nothing for a worker to build — the drain routes it to the judge and never dispatches it. " +
        "Either file it as verify: human (a ruling or a record), or give it real proofs about the " +
        "implementation it implies.",
    },
  ];
}

function proofTestPath(w: WhitelistedProof): string | undefined {
  const path = proofScopePath(w);
  return path?.startsWith("test/") ? path : undefined;
}

function creditedTestPathViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  if (opts.creditedBuild !== true || opts.planOnlyFiling === true || !opts.moduleExists) return [];
  const paths = new Set<string>();
  for (const path of task.files ?? []) if (path.startsWith("test/")) paths.add(path);
  for (const criterion of task.acceptance ?? []) {
    if (criterion.satisfied_by) continue;
    const proof = parseWhitelistedProof(criterion.proof ?? "");
    const path = proof ? proofTestPath(proof) : undefined;
    if (path) paths.add(path);
  }
  const violations: LintViolation[] = [];
  for (const path of paths) {
    if (opts.moduleExists(path)) continue;
    violations.push({
      check: "credited-test-path",
      severity: "block",
      message:
        `task ${task.id} is credited as a build, but its test path ${path} is absent from the PR head. ` +
        "The task record's declared test suite and every path-form test proof must name a file that " +
        "really shipped; add the file or repoint the task's proofs to the suite that did. Plan-only " +
        "filings are exempt because their test paths are forward references.",
    });
  }
  return violations;
}

// ── CREDITED-FILE-COVERAGE (W1-T3748 — a task declaring two surfaces is credited in full when
// one ships) ──────────────────────────────────────────────────────────────────────────────────
// `ownsBranch`/etc (status.ts) ask "which task does this PR belong to" — right for ATTRIBUTION,
// wrong for COMPLETION, and the fleet uses one answer for both: a task's `files:` can declare two
// surfaces, a build ship only one, and the branch-name credit path marks the whole task done with
// no signal in the CREDITING path itself (W1-T3727 built only its alert_fix half; the retro half
// was refiled as W1-T3746 only because a human happened to re-read the shard). review.ts's
// `inverseScopeUntouchedFiles` (W1-T458) already renders this same gap, but only as a REVIEW-time
// PR-comment advisory `unwiredAdvisoriesFor` itself says is "never consulted by state" — outside
// the linter this repo's credit-time tooling calls. This gives the same comparison a linter home.
//
// ADVISORY, NO SEVERITY KNOB, DELIBERATELY: `files:` is already advisory elsewhere by design (see
// `creditedTestPathViolations`'s plan-only exemption), so this must not refuse on first landing.
// Ship a loud named warning; measure how often it fires on recent merges; let that decide whether
// it ever ratchets to block — unlike every other severity-bearing check here, no `LintOpts` field
// can escalate this one, because "advisory until measured" is not a default to override away.
//
// Gated on the SAME `opts.creditedBuild` contract {@link creditedTestPathViolations} uses (a build
// actually being credited, never a queued task or whole-plan pass) plus a NEW `opts.creditedDiffFiles`
// — the diff's changed-file list, from the one caller holding a real diff. Absent either ⇒ silent.
// `plan/` paths are excluded from "declared": the FILES NOTE precedent (W1-T3730) has a filing's
// own shard ride in `files:`, and a shard is never something an implementation PR re-touches.

/** Every non-`plan/` path this task's `files:` declares that the diff crediting this task never
 *  touched. See the section comment above for why this is warn-only with no severity override. */
export function creditedFileCoverageViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  if (opts.creditedBuild !== true || opts.planOnlyFiling === true) return [];
  const diffFiles = opts.creditedDiffFiles;
  if (!diffFiles) return [];
  const touched = new Set(diffFiles);
  const declared = (task.files ?? []).filter((f) => !f.startsWith("plan/"));
  const uncovered = declared.filter((f) => !touched.has(f));
  if (uncovered.length === 0) return [];
  return [
    {
      check: "credited-file-coverage",
      severity: "warn",
      message:
        `task ${task.id} is credited as a build, but its declared files: name path(s) this diff never ` +
        `touched: ${uncovered.join(", ")}. The branch-name credit path asks only which task a PR belongs ` +
        "to, never whether the diff covered the declared scope, so this task would otherwise be marked " +
        "done by a diff that shipped a strict subset of it. Either extend this build to cover the " +
        "remaining path(s), or state in the PR which ones were deliberately left and why so the " +
        "under-coverage is a recorded decision rather than a silent one. Advisory only — files: is " +
        "advisory elsewhere by design and this does not refuse the build.",
    },
  ];
}

// ── OPERATOR-BUILD (W1-T13159 — a task the fleet cannot push says so when it is filed) ──

/** W1-T5351: the `files:` entries under `.github/workflows/`, which the fleet App cannot push. drain.ts holds a task by
 *  this same predicate and re-exports it, so the finding and the hold cannot disagree. */
export function workflowPaths(t: Task): string[] {
  return (t.files ?? []).filter((f) => f.trim().replace(/^\.\//, "").startsWith(".github/workflows/"));
}

/** WARN only, and only for a record this diff adds or changes: `blockedDisposition` is the context those passes set.
 *  `operator_build: true` acknowledges the wait and lifts this finding, never the hold. */
function operatorBuildViolations(task: Task, opts: LintOpts): LintViolation[] {
  if (opts.blockedDisposition === undefined || NON_OPEN_FILING_STATUSES.has(task.status)) return [];
  if (task.operator_build === true) return [];
  const paths = workflowPaths(task);
  if (paths.length === 0) return [];
  const one = paths.length === 1;
  return [{
    check: "operator-build",
    severity: "warn",
    message: `${paths.join(", ")} ${one ? "is a workflow file" : "are workflow files"}: the fleet cannot push ${one ? "it" : "them"} (W1-T5351), ` +
      "so this task waits for an operator build. Split the workflow edit into its own task, or declare `operator_build: true`.",
  }];
}

// ── VERB-REGISTRY-FILES (W1-T13382 — a task adding a COMMANDS verb declares the registries it touches) ──
// A new `rmd <verb>` must also land a console-parity row and its baseline, an operator-guide row, the
// regenerated CLI reference and the reviewed inventory name in the help suite; a task that declared none
// of them built red on files outside its scope. WARN only: the text match is a heuristic.

/** The registries a new COMMANDS verb must touch beyond src/run-task.ts. */
export const VERB_REGISTRY_FILES: readonly string[] = [
  "scripts/console-parity-ratchet.mjs",
  "scripts/console-parity-baseline.json",
  "docs/operator-guide.md",
  "docs/cli-reference.md",
  "test/help-renders-a-summary-not-a-paragraph.test.ts",
];
/** True when one sentence of the task text says it adds a verb: an add cue beside a verb noun, and the
 *  sentence names an `rmd <verb>` or COMMANDS. A sentence about a flag or option is not a new verb. */
function textAddsVerb(text: string): boolean {
  const addCue = /\b(?:add|adds|adding|new|introduc\w*|regist\w*|ship|ships)\b[^.\n]{0,60}\b(?:verb|subcommand|command|COMMANDS)\b/i;
  // Designs commonly state the addition as an imperative invocation alone (for example,
  // "Add `rmd judge-replay --model <id> --corpus <name>`."), without calling it a verb.
  const directInvocation = /\badd(?:s|ed|ing)?\s+`?rmd\s+[a-z][a-z0-9-]*/i;
  const verbNamed = /\brmd\s+[a-z][a-z0-9-]*|\bCOMMANDS\b/;
  // A sentence can mention both the invocation and COMMANDS while explicitly forbidding the addition.
  const negatedAddition = /\b(?:do|does|did|must|should|will|can|may)\s+not\s+(?:add|adds|adding|introduc\w*|regist\w*|ship\w*)\b|\b(?:don't|doesn't|didn't|mustn't|shouldn't|won't|can't|may not)\s+(?:add|adds|adding|introduc\w*|regist\w*|ship\w*)\b/i;
  const notNew = /\b(?:flag|option|argument)s?\b/i;
  return text.split(/(?<=[.!?])\s+|\n+/).some((sentence) =>
    !negatedAddition.test(sentence) &&
    (directInvocation.test(sentence) || (addCue.test(sentence) && verbNamed.test(sentence) && !notNew.test(sentence))));
}

export function verbRegistryFilesViolations(task: Task): LintViolation[] {
  if (task.status === "done") return [];
  const text = [task.title, task.design ?? "", ...(task.acceptance ?? []).map((c) => c.claim ?? "")].join("\n");
  if (!textAddsVerb(text)) return [];
  const declared = new Set(task.files ?? []);
  const missing = VERB_REGISTRY_FILES.filter((path) => !declared.has(path));
  if (missing.length === 0) return [];
  return [{
    check: "verb-registry-files",
    severity: "warn",
    message:
      `task ${task.id} adds a COMMANDS verb but its files: omit ${missing.join(", ")}. A new verb needs a ` +
      "console-parity row and baseline, an operator-guide row, the regenerated CLI reference and its name in " +
      "the reviewed command inventory; without them the build is red on files outside its scope.",
  }];
}

// ── PROOF-BASE-DISCRIMINATION (W1-T2835 — the proof that cannot tell head from base) ─────────
//
// `proof-dialect` asks whether a proof PARSES, `proof-resolvability` whether it resolves TODAY, and
// `proof-scope` whether its path is inside `files:`. None consults a BASE ref, so the fourth
// question — can this proof tell head from base — is answered only at review, weeks later, by
// `classifyBaseProofOutcome` re-running it at the merge-base. A pure-path `unit test:` proof naming
// a file that ALREADY EXISTS at base passes on both trees, grades `executed_stale`, and the
// criterion degrades to the keyword floor SILENTLY: no red check, no message, a green PR.
//
// WARN, NEVER BLOCK, and the reason is a false positive this check cannot rule out: "the file exists
// at base" is a HEURISTIC for "the proof PASSES at base". A task REPAIRING a currently-RED test names
// a file that exists at base and discriminates perfectly. Refusing that shape would be wrong, so the
// severity default is "warn" and no call site passes "block".
//
// THE HEALTHY MAJORITY MUST STAY SILENT. A proof naming the test its own PR will create is the whole
// point of the pure-path form and is the common case (measured 2026-09-06 over every filed shard at
// its own filing base: 3582 forward references against 828 already-present). A check that fired on
// those would train readers to ignore the row, which is worse than the gap it closes.

/** W1-T2835 — every pure-path `unit test:` proof whose file ALREADY EXISTED at the base ref, and so
 *  cannot discriminate head from base. Silent without {@link LintOpts.pathExistsAtBase} (the
 *  whole-plan and pre-dispatch passes have no base), silent on a forward reference, and WARN-only. */
export function proofBaseDiscriminationViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const pathExistsAtBase = opts.pathExistsAtBase;
  if (!pathExistsAtBase) return []; // no base fact ⇒ no opinion (see the opt's own doc)
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to parse
    if ((c as { kind?: unknown }).kind === "guard") return;
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted) return; // does not parse — proof-dialect's concern, not this one
    // ONLY the pure-path test form. A name-filtered proof's discrimination turns on whether the
    // TITLE matches at base, which a path predicate cannot answer, and a `grep:` proof's turns on
    // the PATTERN — both are outside what this check can see, so both stay silent rather than guess.
    if (whitelisted.kind !== "test" || whitelisted.nameFiltered) return;
    const path = whitelisted.label;
    if (!pathExistsAtBase(path)) return; // forward reference — the healthy TDD case, silent
    const claimHead = (c.claim ?? "").slice(0, 60);
    violations.push({
      check: "proof-base-discrimination",
      severity: opts.proofBaseDiscrimination ?? "warn",
      message:
        `criterion ${i + 1} ("${claimHead}") proof names "${path}", which ALREADY EXISTS at the base ` +
        "ref. At review time classifyBaseProofOutcome (review.ts) re-runs this proof against the " +
        "merge-base: a proof that passes on BOTH trees discriminates nothing and grades " +
        "executed_stale, and the criterion then falls back to the keyword floor SILENTLY — no red " +
        "check names it and the PR can merge on prose. This is a WARN, not a refusal, because file " +
        "presence at base is only a HEURISTIC for passing there: a task REPAIRING a currently-failing " +
        `test legitimately names an existing file. If this criterion is proving NEW behaviour in ` +
        `"${path}", prove it with a \`grep:\` on the changed line instead, which can miss at base. ` +
        "If it protects behaviour the build must not break, declare `kind: guard` (review still " +
        "executes it at head) and keep a discriminating `grep:` on the new test title beside it.",
    });
  });
  return violations;
}

// ── PROOF-NAME-RESOLUTION (W1-T488 — the literal-substring trap) ────────────
// A name-filtered `unit test: <title>` proof is NOT a regex against real test titles.
// parseTestTarget runs `escapeRegExp` on the body FIRST, so every metacharacter matches only ITSELF.
// A title written with `.` standing in for a symbol resolves to ZERO real tests and reads
// `not_executable` — silently, while the criterion falls back to the keyword floor looking healthy.
// It REUSES resolveNameFilteredCandidates, the resolver `execWhitelistedProof` itself calls, so lint
// and review cannot disagree; that resolver greps a real checkout, so it is INJECTED. THE ZERO-MATCH
// WARN IS NARROWED, measured, to "carries a metacharacter AND does not read as a narrative".
// Why: docs/forensics/task-linter.md#proofnameresolutionviolations (W1-T488, W1-T245/#651).

/** Mirrors the character class `escapeRegExp` (review.ts, not exported) makes inert on a
 *  name-filtered proof's raw title. Detection only, used to NAME which characters a title carries
 *  for the warning message; the resolution decision comes from the injected resolver alone. */
const LITERAL_ONLY_METACHARS_RE = /[.*+?^${}()|[\]\\]/g;

/** The distinct regex metacharacters `rawName` contains, in first-seen order — what the title would
 *  have meant as a wildcard, anchor, group or class had escaping not made it literal. */
export function literalOnlyMetacharsIn(rawName: string): string[] {
  return [...new Set(rawName.match(LITERAL_ONLY_METACHARS_RE) ?? [])];
}

/**
 * Is a name-filtered `unit test:` title that resolved to ZERO tests worth REPORTING, or is it the
 * ordinary forward reference of a task whose test is not written yet?
 *
 * THE NARROWING IS THE WHOLE SIGNAL. Zero-match is the normal, correct state for an open task
 * authored test-first, so reporting it unconditionally reports correct authoring at scale. What is
 * actually diagnostic is a title carrying a regex metacharacter: this dialect ESCAPES the body and
 * matches it as a LITERAL substring (`parseTestTarget`, review.ts), so such a title can only ever
 * match itself — the author near-certainly meant a pattern. A multi-clause narrative is excluded
 * because `proofResolvabilityViolations` already warns on that shape and would double-report it.
 *
 * Exported so {@link proofQueueAudit} (lib/proof-queue-audit.ts) asks the SAME question on the SAME
 * population rather than carrying a second, stricter opinion of its own — measured 2026-09-13, the
 * two instruments disagreed 96-to-0 over one shared resolver and 146 open tasks.
 */
export function zeroMatchTitleIsReportable(rawName: string): boolean {
  // Not the high-precision case — see this function's own doc, and the module comment above.
  if (literalOnlyMetacharsIn(rawName).length === 0) return false;
  return !looksLikeScenarioNarrative(rawName);
}

/** Every name-filtered `unit test:` proof whose raw title resolves to ZERO tests (narrowed as
 *  above) or into MANY test files. WARN-only with no override ever: zero is legitimately a forward
 *  reference, so blocking would refuse correct authoring at scale. Silent absent the resolver. */
export function proofNameResolutionViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  // The reviewer's own resolver, called directly, so lint and review cannot disagree.
  const resolveNameFilteredCandidates = opts.resolveNameFilteredCandidates;
  if (!resolveNameFilteredCandidates) return [];
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to resolve
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted || whitelisted.kind !== "test" || !whitelisted.nameFiltered) return;
    const rawName = whitelisted.label;
    const resolution = resolveNameFilteredCandidates(rawName);
    const claimHead = (c.claim ?? "").slice(0, 60);
    const head = rawName.slice(0, 70) + (rawName.length > 70 ? "…" : "");
    if (resolution.status === "absent") {
      if (!zeroMatchTitleIsReportable(rawName)) return; // see the predicate's own doc
      const metachars = literalOnlyMetacharsIn(rawName);
      violations.push({
        check: "proof-name-resolution",
        severity: "warn",
        message:
          `criterion ${i + 1} ("${claimHead}") \`unit test:\` proof "${head}" resolves to ZERO tests today ` +
          `and contains ${metachars.map((m) => `\`${m}\``).join(", ")} — a regex would read ${metachars.length === 1 ? "that" : "those"} ` +
          `as a wildcard/anchor/group, but this dialect ESCAPES the body first and matches it as a LITERAL ` +
          `substring (parseTestTarget, src/lib/review.ts), so it matches only itself. If a real test is titled ` +
          "exactly this, copy its plain prose out of the title verbatim with no metacharacters, or switch to " +
          `the whole-file \`unit test: test/*.test.ts\` path form. If the test does not exist yet, this may be ` +
          "a legitimate forward reference (CLAUDE.md) — this is a WARN, never a BLOCK, for exactly that reason.",
      });
    } else if (resolution.status === "resolved" && resolution.files.length > 1) {
      violations.push({
        check: "proof-name-resolution",
        severity: "warn",
        message:
          `criterion ${i + 1} ("${claimHead}") \`unit test:\` proof "${head}" resolves into ` +
          `${resolution.files.length} DIFFERENT test files (${resolution.files.join(", ")}) — it executes, but ` +
          "the literal substring is not unique to one test, so the run certifies a wider set than the single " +
          "test the author likely meant to name. Narrow the title so it identifies one test uniquely, or " +
          "confirm the breadth is intended.",
      });
    }
  });
  return violations;
}

// ── PROOF-UNIT-TEST-UNRESOLVABLE (W1-T3639 — the `unit test:` half of an asymmetry) ─────────
// proofGrepUnmatchableViolations refuses (warns on) a `grep:` proof that cannot match; a
// name-filtered `unit test:` proof had no equivalent at all — ANY title parsed, however wrong,
// and review was the first thing to notice, one full build and CI round later (measured: 4 PRs
// refused for exactly this in one night, #5639/#5680/#5687/#5683). This closes that half, reusing
// the SAME injected resolver {@link proofNameResolutionViolations} already calls
// (`opts.resolveNameFilteredCandidates`, the reviewer's OWN resolver, review.ts) so lint and
// review cannot disagree about what a raw title resolves to — MATCH THE EXECUTOR, NOT AN
// APPROXIMATION. `run-task.ts` wires that resolver ONLY in `--base` (changed-tasks) mode, so this
// check is structurally silent on the whole-plan pass and at pre-dispatch — no second gate needed.
//
// UNLIKE proofNameResolutionViolations, THIS BLOCKS, UNCONDITIONALLY on "absent" — no metachar or
// narrative narrowing. That check stays WARN-forever because a zero-match title is ordinarily a
// task that has not written its test yet. This one ALSO requires the task's own `files:` to name a
// test/ path — i.e., THIS diff ships the suite the title claims to name. On such a diff a title
// that still resolves to nothing has no forward-reference excuse left: review already refuses it,
// later and at the cost of a full build and CI round, which is the exact asymmetry this task
// exists to close. Why: docs task-linter.ts (W1-T3639, W1-T488/W1-T497 for the shared resolver).

/** Does this task's declared `files:` include a test/ path — i.e., is this diff shipping the
 *  suite its `unit test:` proofs would resolve against? Absent/empty `files:` ⇒ false, and {@link
 *  proofUnitTestUnresolvableViolations} skips the task entirely: a task that is only filed, whose
 *  suite is not written yet, gets no opinion here. */
function declaresTestFile(task: Task): boolean {
  return (task.files ?? []).some((f) => f.startsWith("test/"));
}

/** Every name-filtered `unit test:` proof whose raw title resolves to ZERO tests, on a task whose
 *  `files:` names a test/ path (this diff ships the suite). BLOCK, unconditionally — see the
 *  section comment above for why this differs from {@link proofNameResolutionViolations}'s WARN.
 *  Silent absent the injected resolver, which `run-task.ts` wires ONLY in `--base` mode, so the
 *  whole-plan pass and pre-dispatch never see this check fire. */
export function proofUnitTestUnresolvableViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const resolveNameFilteredCandidates = opts.resolveNameFilteredCandidates;
  if (!resolveNameFilteredCandidates) return [];
  // W1-T3730 — A FILING SHIPS NO SUITE, WHATEVER ITS `files:` DECLARES. This check's whole premise
  // is "this diff ships the suite the title claims", derived from the TASK's `files:`. On a build
  // those are the same statement; on a FILING they are not — `files:` is what the future build will
  // touch. MEASURED on #5901, a diff of three files all under `plan/tasks.d/`: five criteria across
  // two shards were refused for "shipping" a suite the diff did not contain, and the only exits were
  // to omit the test path (making the shard lie about its scope) or renumber.
  //
  // The premise is checkable against the diff the caller is already holding, so it is checked.
  if (opts.planOnlyFiling === true) return [];
  if (!declaresTestFile(task)) return []; // suite not part of this diff — a legitimate forward reference
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to resolve
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted || whitelisted.kind !== "test" || !whitelisted.nameFiltered) return;
    const rawName = whitelisted.label;
    // The SAME literal-substring resolver `execWhitelistedProof` itself calls — this function
    // does no matching of its own, so it cannot disagree with the reviewer over what "matches"
    // means (the falsifier this check exists to satisfy: a regex re-interpretation here would
    // read a metacharacter-bearing title differently than the reviewer does).
    const resolution = resolveNameFilteredCandidates(rawName);
    if (resolution.status !== "absent") return; // resolved, or unresolvable (not evidence — same contract as proof-name-resolution)
    const claimHead = (c.claim ?? "").slice(0, 60);
    const head = rawName.slice(0, 70) + (rawName.length > 70 ? "…" : "");
    violations.push({
      check: "proof-unit-test-unresolvable",
      severity: "block",
      message:
        `criterion ${i + 1} ("${claimHead}") \`unit test:\` proof "${head}" resolves to ZERO tests in the ` +
        "head tree — refused. This task's own files: names a test/ path, so this diff ships the suite the " +
        "title claims; a title that still resolves to nothing has no forward-reference excuse left, and " +
        "review already refuses it (parseTestTarget, src/lib/review.ts) later, at the cost of a full build " +
        "and CI round. The match is a LITERAL SUBSTRING against real test titles, never a regex — copy the " +
        "test's exact title out of the file it lives in, with no reinterpretation.",
    });
  });
  return violations;
}

// ── PROOF-UNIT-TEST-BASE-WRAPPER (W1-T3651 — a title proof that reads pass on an empty base) ──
// `proofBaseDiscriminationViolations` (W1-T2835) judges only the PATH form; a name-filtered
// (TITLE-form) `unit test:` proof stays silent there because its base outcome turns on whether
// the title matches SOMETHING at base, not on one file's presence. TRAP, reproduced directly
// (#5739, this task's own rationale): at base a title's file is absent, `node --test
// --test-name-pattern` matches zero tests, and node STILL exits 0 (`ok 1 - <file>`) — the proof
// reads pass on a base with none of the behaviour it claims, and `classifyBaseProofOutcome`
// (review.ts) grades it `executed_stale` a CI round later, silently.
//
// SHAPE, NOT EXECUTION: reuses the SAME injected `resolveNameFilteredCandidates` {@link
// proofUnitTestUnresolvableViolations} already calls, only to learn WHICH file a title resolves
// into TODAY — never running a test itself. When that resolution is unambiguous, the file is a
// member of THIS task's own `files:` (the diff holds it), and {@link LintOpts.pathExistsAtBase}
// reports it absent, the base reading is structurally dishonest: no tree makes it true.
//
// BLOCK, unlike proof-base-discrimination's WARN: that check's false positive is a legitimate
// REPAIR of an already-existing test; this one names a file absent at base ENTIRELY, so there is
// no honest reading to protect. Silent absent either injected predicate, same as its sibling.

/** W1-T3651 — every name-filtered `unit test:` proof whose raw title resolves, UNAMBIGUOUSLY, into
 *  a file this task's own `files:` declares, when that file is ABSENT at the base ref. BLOCK,
 *  unconditionally: see the section comment above for why this differs from {@link
 *  proofBaseDiscriminationViolations}'s WARN. Silent absent either injected predicate. */
export function proofUnitTestBaseWrapperViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const resolveNameFilteredCandidates = opts.resolveNameFilteredCandidates;
  const pathExistsAtBase = opts.pathExistsAtBase;
  if (!resolveNameFilteredCandidates || !pathExistsAtBase) return [];
  const declared = new Set(task.files ?? []);
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to resolve
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted || whitelisted.kind !== "test" || !whitelisted.nameFiltered) return;
    const rawName = whitelisted.label;
    // The SAME resolver `execWhitelistedProof` itself calls — this reads WHERE the title lives at
    // HEAD, never runs a test, and can never disagree with the reviewer over what "resolves" means.
    const resolution = resolveNameFilteredCandidates(rawName);
    // Zero matches is proof-unit-test-unresolvable's own concern (or a legitimate forward
    // reference); more than one match means this title is not uniquely THIS file's, so "only
    // home" cannot be claimed. Neither shape licenses a refusal here.
    if (resolution.status !== "resolved" || resolution.files.length !== 1) return;
    const path = resolution.files[0]!;
    if (!declared.has(path)) return; // not THIS diff's own file — some other task's concern
    if (pathExistsAtBase(path)) return; // already present at base — the legitimate repair case
    const claimHead = (c.claim ?? "").slice(0, 60);
    const head = rawName.slice(0, 70) + (rawName.length > 70 ? "…" : "");
    violations.push({
      check: "proof-unit-test-base-wrapper",
      severity: "block",
      message:
        `criterion ${i + 1} ("${claimHead}") \`unit test:\` proof "${head}" resolves ONLY into ` +
        `"${path}" today, a file this task's own files: declares and which does NOT exist at the ` +
        "base ref. A zero-name-pattern match still prints `ok 1 - <file>` and exits 0 (node's own " +
        "TAP wrapper, load-bearing elsewhere per CLAUDE.md's ledger section), so this proof reads " +
        "PASS on a base that has none of the behaviour it claims, and classifyBaseProofOutcome " +
        "(review.ts) grades it executed_stale one CI round later, degrading the criterion to the " +
        `keyword floor SILENTLY. Unlike a pure-path reference, there is no tree on which this ` +
        `TITLE reading is honest — rewrite it as the PATH form (\`unit test: ${path}\`), whose ` +
        "absence at base exits non-zero and genuinely discriminates, or as a `grep:` proof on a " +
        "line this diff introduces.",
    });
  });
  return violations;
}

// ── PROOF-TEST-ONLY-DISCRIMINATION (W1-T5662 — a task that changes only test/ cannot fail at base) ──
// buildBaseProofDir copies added tests to base (W1-T3098); test-only unit proofs therefore pass
// both trees as executed_stale. W1-T5527 (#9103), W1-T5622 (#9120) needed grep proofs on new files.
// WARN; PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS promotes new/changed shards to BLOCK. Use grep that
// misses at base, or kind:guard for deliberate preservation criteria.

/** W1-T5662 — a `verify: auto` task whose every non-`plan/` `files:` entry is under `test/` and
 *  whose every judged criterion (not `kind: guard`, no `satisfied_by`) is a `unit test:` proof,
 *  with no `grep:` proof among them. When every criterion is a guard, the guards are read instead: they pass at base
 *  too, so the review counts 0 proofs executed and holds the pull request for good (#23969). WARN; see the section comment above for the promotion. */
export function proofTestOnlyDiscriminationViolations(task: Task): LintViolation[] {
  if (task.verify !== "auto") return [];
  const declared = (task.files ?? []).filter((f) => !f.startsWith("plan/"));
  if (declared.length === 0 || !declared.every((f) => f.startsWith("test/"))) return [];
  const checked = (task.acceptance ?? []).filter((c) => !c.satisfied_by);
  const judged = checked.filter((c) => (c as { kind?: unknown }).kind !== "guard");
  const onlyGuards = judged.length === 0;
  const kinds = (onlyGuards ? checked : judged).map((c) => parseWhitelistedProof(c.proof ?? "")?.kind);
  if (kinds.length === 0 || kinds.some((k) => k !== "test")) return []; // a grep (or unparsed) proof is another check's concern
  return [
    {
      check: "proof-test-only-discrimination",
      severity: "warn",
      message:
        `task ${task.id} declares only test/ files (${declared.join(", ")}) and every ${onlyGuards ? "criterion is a `kind: guard`" : "judged criterion is a"} ` +
        "`unit test:` proof, so it discriminates nothing: buildBaseProofDir copies the diff's added test " +
        "files into the merge-base checkout, the proof passes on BOTH trees, grades executed_stale, and " +
        "the build cannot go green without a plan amendment (W1-T5527 #9103, W1-T5622 #9120). Add a " +
        "`grep:` criterion on a line the new test file introduces, which misses at base, and mark the " +
        "census/preservation criterion `kind: guard`.",
    },
  ];
}

/** W1-T13439 — A REPORT ONLY A PERSON CAN VERIFY NEVER MERGES ITSELF. A new verify: human shard whose every proof is
 *  `demonstration:` and every file is under docs/ gives remudero-review nothing to execute: it posts success CAPPED
 *  (0 proofs executed) and decideAutoMergeArm never arms, so the operator merges by hand (#19122, W1-T13352,
 *  2026-11-17). Refused at filing unless the prose says `NO-AUTO-VERIFY: <reason>`; existing backlog is untouched. */
export function humanOnlyReportViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const isNew = opts.riskTransition
    ? opts.riskTransition.baseTask === undefined
    : opts.postMergeAmendment !== undefined &&
      opts.postMergeAmendment.baseTask === undefined &&
      opts.baseAcceptance !== undefined;
  if (!isNew || task.verify !== "human") return [];
  const proofs = (task.acceptance ?? []).filter((c) => !c.satisfied_by).map((c) => (c.proof ?? "").trim());
  const files = task.files ?? [];
  if (proofs.length === 0 || !proofs.every(isDemonstrationProof)) return [];
  if (files.length === 0 || !files.every((f) => f.startsWith("docs/"))) return [];
  const prose = [task.rationale, task.note, task.prompt, (task as Task & { design?: string }).design].join("\n");
  if (/^[ \t]*NO-AUTO-VERIFY:[ \t]*\S/m.test(prose)) return [];
  const reportPath = files.find((f) => f.endsWith(".md")) ?? files[0]!;
  return [
    {
      check: "human-only-report",
      severity: "block",
      message:
        `task ${task.id} is verify: human with only \`demonstration:\` proofs over docs/ files, so remudero-review executes ` +
        "0 proofs (CAPPED) and auto-merge never arms: the operator must merge it by hand (#19122). File it verify: auto " +
        `with \`grep:\` proofs over the report's own lines, one physical line each, e.g. \`grep: ## Recommendation in ${reportPath}\`; ` +
        "or keep the human gate and say why on a `NO-AUTO-VERIFY: <reason>` line in the rationale",
    },
  ];
}

/** The task's prose, and the header a suite it files will carry: the design promises that future header,
 *  so only a reasoned `@not-a-rule-suite` marker is used as it. */
function plannedSuiteProse(task: Task): { prose: string; header: string } {
  const prose = [task.rationale, task.note, task.prompt, (task as Task & { design?: string }).design].join("\n");
  const marker = prose.match(/@not-a-rule-suite[ \t]*:[ \t]*\S[^\r\n]*/)?.[0];
  return { prose, header: marker ? `// ${marker}` : "" };
}

export function newShardRuleSuiteViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const isNew = opts.riskTransition
    ? opts.riskTransition.baseTask === undefined
    : opts.postMergeAmendment !== undefined &&
      opts.postMergeAmendment.baseTask === undefined &&
      opts.baseAcceptance !== undefined;
  if (!isNew) return [];
  const proofs = (task.acceptance ?? []).map((c) => c.proof ?? "").filter((p) => /^\s*`?unit test:/i.test(p));
  const named = [...(task.files ?? []), ...proofs.flatMap((p) => p.match(/test\/[^\s"'`,;()]+\.test\.ts/g) ?? [])];
  const { prose, header } = plannedSuiteProse(task);
  const paths = [...new Set(named)].filter((p) => isRuleSuitePath(p, header) && !opts.pathExistsAtBase?.(p));
  if (paths.length === 0) return [];
  const parityRow = (p: string): boolean =>
    (task.files ?? []).includes("scripts/census-precheck.mjs") &&
    [...prose.matchAll(/PRECHECK_PARITY/g)].some((m) =>
      prose.slice(Math.max(0, m.index! - 300), m.index! + 300).includes(p.slice(p.lastIndexOf("/") + 1)),
    );
  const refused = paths.filter((p) => !parityRow(p));
  if (refused.length === 0) return [];
  return [
    {
      check: "new-shard-rule-suite",
      severity: "block",
      message:
        `new shard ${task.id} names ${refused.join(", ")}, which listRuleSuites reads as a CI rule suite ` +
        "(test/rules/, census roster, or census/ratchet/baseline basename) and every-ci-census-is-asked-before-the-push refuses with no " +
        "parity row — for a legacy name match rename the slug or declare `@not-a-rule-suite: <reason>` in the design; otherwise list " +
        "scripts/census-precheck.mjs in files and name the test's basename beside PRECHECK_PARITY",
    },
  ];
}

// ── RULE-SUITE-PRECHECK-SCOPE (W1-T17563 — the check above never reads an amended record) ──
// WARN; PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS promotes a finding a plan-only change introduces to BLOCK.

/** A record whose `files:` adds a rule suite but leaves out scripts/census-precheck.mjs cannot write the
 *  suite's parity row. The base lint of an edited record carries only `moduleExists`, so that is the
 *  fallback: a finding the record already had then reads as inherited, not as this edit's own. */
export function ruleSuitePrecheckScopeViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const exists = opts.pathExistsAtBase ?? opts.moduleExists;
  const files = task.files ?? [];
  if (!exists || files.includes("scripts/census-precheck.mjs")) return [];
  const { header } = plannedSuiteProse(task);
  const paths = files.filter((p) => isRuleSuitePath(p, header) && !exists(p));
  if (paths.length === 0) return [];
  return [
    {
      check: "rule-suite-precheck-scope",
      severity: "warn",
      message:
        `task ${task.id} adds the CI rule suite ${paths.join(", ")} without scripts/census-precheck.mjs in files:, so its ` +
        "build cannot write the parity row every-ci-census-is-asked-before-the-push requires. Add " +
        "scripts/census-precheck.mjs to files:, or place the suite where `rmd test-place` puts it outside test/rules/ " +
        "(a census, ratchet or baseline basename must be renamed too)",
    },
  ];
}

function exactUnitTestTargetPath(proof: string): string | undefined {
  const whitelisted = parseWhitelistedProof(proof);
  if (!whitelisted || whitelisted.kind !== "test" || whitelisted.nameFiltered) return undefined;
  return whitelisted.label;
}

// ── SHARED-PROOF (W1-T2967 — one proof cannot answer several claims) ──────────────────────
// Advisory: identical proofs may not answer distinct claims; path proofs can also pass at base.
// One falsifier may legitimately prove several claims, but authors should state that choice.

export function sharedProofViolations(task: Task): LintViolation[] {
  const byProof = new Map<string, number[]>();
  (task.acceptance ?? []).forEach((c, index) => {
    if (c.satisfied_by) return;
    const proof = (c.proof ?? "").trim();
    if (!proof) return;
    if (!parseWhitelistedProof(proof)) return; // malformed proofs are proof-dialect's concern.
    const entries = byProof.get(proof) ?? [];
    entries.push(index + 1);
    byProof.set(proof, entries);
  });

  const declaredFiles = new Set(task.files ?? []);
  const violations: LintViolation[] = [];
  for (const [proof, indices] of byProof) {
    if (indices.length < 2) continue;
    const path = exactUnitTestTargetPath(proof);
    const declaredWholeFile =
      path !== undefined && declaredFiles.has(path)
        ? ` Because this is a whole-file unit-test proof for ${path}, and ${path} is also in files:, it is likely to pass at the merge base too; a proof that passes on both trees cannot carry the positive override.`
        : "";
    violations.push({
      check: "shared-proof",
      severity: "warn",
      message:
        `criteria ${indices.join(", ")} share the identical proof ${JSON.stringify(proof)}. ` +
        "That asks the reviewer different claims with the same evidence, so the proof may be non-responsive to one of them. " +
        "Use a distinct per-criterion test-title proof such as `unit test: <exact test title>` for each claim, or keep the shared proof only when one falsifier deliberately answers every named criterion." +
        declaredWholeFile,
    });
  }
  return violations;
}

// ── UNBOUND-CRITERION (W1-T3217 — file-level proof targets hide sibling gaps) ───────────────
// Whole-file proofs can certify unnamed siblings. Bind each criterion to a title carrying task id
// plus criterion index, or an explicit tag. WARN; supplied per-file baselines block only growth.

export type UnboundCriterionBaseline = Readonly<Record<string, number>>;

// W1-T3217 round 2: escape/ordinary branches MUST be disjoint. The old [\s\S] ordinary branch
// also matched backslashes: 35 before an unclosed quote took ~55s and CI hung without summaries.
// [^\\] excludes them, keeping unterminated-string backtracking linear.
const TEST_TITLE_PATTERN = /\b(?:test|it)\s*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*?)\1/g;

function decodeTestTitle(raw: string): string {
  return raw.replace(/\\(["'`\\])/g, "$1").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
}

export function literalTestTitlesIn(fileText: string): string[] {
  const titles: string[] = [];
  TEST_TITLE_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TEST_TITLE_PATTERN.exec(fileText))) {
    titles.push(decodeTestTitle(m[2] ?? ""));
  }
  return titles;
}

function criterionDeclaredTags(c: AcceptanceCriterion): string[] {
  const tagged = c as AcceptanceCriterion & { tag?: unknown; criterion_tag?: unknown; marker?: unknown };
  return [tagged.tag, tagged.criterion_tag, tagged.marker]
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim().toLowerCase());
}

function criterionBindingMarkers(taskId: string, criterionIndex: number, c: AcceptanceCriterion): string[] {
  const n = criterionIndex + 1;
  const id = taskId.toLowerCase();
  return [
    `${id} criterion ${n}`,
    `${id} criteria ${n}`,
    `${id} acceptance ${n}`,
    `${id} c${n}`,
    `${id}#${n}`,
    `${id}-${n}`,
    `${id}.${n}`,
    ...criterionDeclaredTags(c),
  ];
}

function titleBindsCriterion(title: string, taskId: string, criterionIndex: number, c: AcceptanceCriterion): boolean {
  const lowered = title.toLowerCase();
  return criterionBindingMarkers(taskId, criterionIndex, c).some((marker) => lowered.includes(marker));
}

/** Every path-form `unit test:` criterion whose target file exists but carries no test title naming
 *  that criterion. Silent without a file reader, on non-test proofs, on name-filtered proofs, and on
 *  absent targets so legitimate forward references stay legal. */
export function unboundCriterionViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const readFile = opts.readGrepProofFile;
  if (!readFile) return [];

  const byTarget = new Map<string, Array<{ criterion: AcceptanceCriterion; index: number }>>();
  (task.acceptance ?? []).forEach((c, index) => {
    if (c.satisfied_by) return; // Architect-only; no target test is expected here.
    const path = exactUnitTestTargetPath(c.proof ?? "");
    if (!path) return;
    const entries = byTarget.get(path) ?? [];
    entries.push({ criterion: c, index });
    byTarget.set(path, entries);
  });

  const violations: LintViolation[] = [];
  for (const [path, entries] of byTarget) {
    const text = readFile(path);
    if (text === undefined) continue;
    const titles = literalTestTitlesIn(text);
    if (titles.length === 0) continue; // no literal titles to judge; avoid guessing.
    const unbound = entries.filter(({ criterion, index }) => !titles.some((title) => titleBindsCriterion(title, task.id, index, criterion)));
    if (unbound.length === 0) continue;

    const baseline = opts.unboundCriterionBaseline;
    const recorded = baseline === undefined ? undefined : (baseline[path] ?? 0);
    const severity: LintSeverity = recorded !== undefined && unbound.length > recorded ? "block" : "warn";
    const named = unbound.map(({ index }) => `criterion ${index + 1}`).join(", ");
    const baselineText =
      recorded === undefined
        ? "no recorded baseline was supplied, so this is advisory-only"
        : `${unbound.length} unbound criterion(s) vs recorded baseline ${recorded}`;
    violations.push({
      check: "unbound-criterion",
      severity,
      message:
        `${path} has ${unbound.length} criterion/proof binding gap(s): no test title names ${named} ` +
        `for task ${task.id}. A path-form \`unit test:\` proof executes the whole file, so a sibling ` +
        `test can otherwise certify this criterion. Add a title marker such as "${task.id} criterion ` +
        `${unbound[0]!.index + 1}" to the test that proves it, or declare a criterion tag and name that ` +
        `tag in the title. ${baselineText}.`,
    });
  }
  return violations;
}

// ── POST-MERGE-AMENDMENT (§5C, W1-T180) ──────────────────────────────────────
// An amendment to an ALREADY-MERGED task's criteria is unreachable by every rung: MERGED is
// terminal in the status layer, the drain skips a merged id outright, and the retro's plan-health
// sweep scopes itself away from a closed task. So a claim added after the fact sits in the plan
// looking authoritative and is never dispatched, reviewed, or proven. Standing rule 21 names the
// house answer in prose; this check makes that answer CHECKED rather than conventional.
// THE INJECTION PROBLEM: merge state and the base-ref criteria set are I/O and this module is pure,
// so both arrive through {@link LintOpts.postMergeAmendment}, and nothing here imports status.ts or
// an exec surface. Why: docs/forensics/task-linter.md#postmergeamendmentviolations.

/** Trim-and-collapse-whitespace key for a criterion, keyed on the CLAIM ALONE. Set membership, not
 *  positional equality, so reordering the `acceptance:` list or a reflow never trips this check.
 *  WHY CLAIM-ONLY: rule 21 exists to stop a criterion orphaning silently, and rewording a proof
 *  orphans nothing — the contract is unchanged, only how it is checked. Keying on claim+proof made
 *  a proof reword indistinguishable from a new criterion.
 *  WHAT THIS ALONE STOPS CATCHING, named rather than hidden: a claim kept with its proof swapped
 *  for a WEAKER one. {@link criteriaProofChanged} is that comparison. Why: W1-T1098, W1-T2254. */
function criterionKey(c: AcceptanceCriterion): string {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ");
  return norm(c.claim ?? "");
}

/** Criteria in `currentCriteria` whose claim appears nowhere in `baseCriteria` — covering both an
 *  outright ADDITION and a semantic CHANGE, since by set membership a changed claim is a new one. A
 *  claim held constant while only its proof is reworded is NOT an addition (see {@link
 *  criterionKey}). `baseCriteria` undefined ⇒ no additions: nothing to diff against. */
export function criteriaAdded(
  baseCriteria: AcceptanceCriterion[] | undefined,
  currentCriteria: AcceptanceCriterion[],
): AcceptanceCriterion[] {
  if (!baseCriteria) return [];
  const baseKeys = new Set(baseCriteria.map(criterionKey));
  return currentCriteria.filter((c) => !baseKeys.has(criterionKey(c)));
}

/** Which of the follow-ups filed in this PR actually carry an added criterion — keyed on {@link
 *  criterionKey}, the same normalisation {@link followUpCarriesCriteria} decides `followUpFiled`
 *  with, so a message can never name a task the decision did not consider.
 *  MESSAGE PRECISION ONLY, no verdict moves: the refusal fires on `added.length > 0 &&
 *  !escapeAvailable` and neither term reads this. It exists because `ctx.followUpTaskIds` is EVERY
 *  new task in the PR, while `followUpFiled` turns on which of them carry the criteria (W1-T2375). */
function followUpTaskIdsCarrying(added: AcceptanceCriterion[], candidateTasks: Task[]): string[] {
  const addedKeys = new Set(added.map(criterionKey));
  return candidateTasks.filter((t) => (t.acceptance ?? []).some((c) => addedKeys.has(criterionKey(c)))).map((t) => t.id);
}

/** True iff EVERY criterion in `added` is carried by at least one task in `candidateTasks` — Rule
 *  21's follow-up escape hatch, so the amended criteria have a home that will be dispatched.
 *  Matched by {@link criterionKey}, claim only, and vacuously true when `added` is empty. The
 *  caller scopes `candidateTasks`; this function does no scoping of its own. */
export function followUpCarriesCriteria(added: AcceptanceCriterion[], candidateTasks: Task[]): boolean {
  if (added.length === 0) return true;
  // EVERY added criterion, not just one. This read `some`/`some` until 2026-08-26, so a PR could
  // add five criteria to a MERGED task, carry one, and pass -- the exact orphaning Rule 21 exists
  // to stop, reached through its own escape. Retrofit over 823 plan commits: tightening refuses
  // nothing that has ever happened. Why: docs/forensics/task-linter.md#followupcarriescriteria.
  const carried = new Set(candidateTasks.flatMap((t) => (t.acceptance ?? []).map(criterionKey)));
  return added.every((c) => carried.has(criterionKey(c)));
}

/** The phrase a PR uses to state that an amended parent is only PARTLY superseded: the follow-up
 *  carries the amended criteria, but the parent's own criteria still stand, so it stays
 *  dispatchable. Deliberately a MARKER rather than free prose — the check must be unable to guess,
 *  and nobody can satisfy it by accident. Named in the refusal so it is discoverable. */
export const PARENT_SURVIVES_MARKER = "PARENT SURVIVES:";

/** Whether this PR has STATED the amended parent's disposition. Two ways, accepted equally: FULLY
 *  SUPERSEDED, the parent out of dispatch at `status: "blocked"`; or PARTLY SUPERSEDED, the parent
 *  still dispatchable with {@link PARENT_SURVIVES_MARKER} in its prose naming what remains.
 *  KEYED ON DISPATCHABILITY, NOT ON THE FIELD: `isDispatchEligible` reads `t.status === "blocked"`
 *  and drain.ts references `retirement` zero times, so a `retirement:` field alone leaves the parent
 *  selectable — and one instance did exactly that and was dispatched anyway. READS THE HEAD STATE,
 *  NOT THE DELTA, so `baseTask` is unused, kept only so a future arm need not re-thread it.
 *  NEVER WRITES OR INFERS A DISPOSITION — a retirement is an operator act. Why: W1-T2375. */
export function parentDispositionStated(task: Task, _baseTask?: Task): boolean {
  if (task.status === "blocked") return true;
  const prose = `${task.note ?? ""}\n${task.rationale ?? ""}`;
  return prose.includes(PARENT_SURVIVES_MARKER);
}

/** Context for {@link blockedDispositionViolations} — the task's shard at the PR's base ref, the
 *  same value {@link PostMergeAmendmentContext.baseTask} carries, resolved once per task by the
 *  caller. It is a DEDICATED context rather than a field on that interface because this check has
 *  nothing to do with merge status: sharing would let an unrelated concern's presence gate it by
 *  accident. Undefined ⇒ silent. Why: W1-T2487. */
export interface BlockedDispositionContext {
  /** Undefined when the task is new in this PR, or the caller could not resolve a base version —
   *  the "nothing to diff against" contract every base-ref context in this file uses. */
  baseTask?: Task;
}

/** A `status: "blocked"` task must NAME its disposition — one of {@link RETIREMENT_REASONS} — the
 *  moment THIS DIFF is what puts it there. W1-T2474 made the field load-bearing, so an absent field
 *  is no longer untidiness: a consumer reading a field missing on half its population is defaulting.
 *  TRANSITION-SCOPED, NOT A THIRD SWEEP. `opts.blockedDisposition` is populated only in the
 *  changed-tasks (`--base`) pass, so the whole-plan pass returns `[]` for every task; refusing the
 *  standing population at once would redden every PR that touches the plan. Within that pass a
 *  `ctx.baseTask` that was also blocked warns, and anything else blocks. A VALUE OUTSIDE {@link
 *  RETIREMENT_REASONS} IS TREATED AS ABSENT — "present" means present AND legal, so a bogus string
 *  cannot slip past, and nothing here writes or infers one. Why: W1-T2487, W1-T2474. */
/** Endings that make a dotted word a file or a site. */
const FILE_OR_SITE_WORD = /\.(?:[cm]?[jt]sx?|json|ndjson|ya?ml|md|sh|py|css|html|txt|com|org|io)$/;

/** W1-T18047: a title that names a ledger step says which failure the task should reduce, so the record can say it too.
 *  A step is read by its shape, `area.what_happened`: the step registry is not loaded here, because every process that
 *  lints a task would then load it, and the daemon must not (SERVE_OWN_CODE_DAEMON_INERT_PATHS). */
function afterCheckMissingViolations(task: Task): LintViolation[] {
  if (task.after_check !== undefined || task.retirement !== undefined) return [];
  // The author gate lints a record built from its own fields only, which may hold no title.
  const words = (task.title ?? "").match(/(?<![\w./-])[a-z][a-z0-9_:-]*(?:\.[a-z0-9_:-]*[a-z0-9_])*\.[a-z0-9_:-]+[a-z0-9_](?![\w/(-])/g) ?? [];
  const step = words.find((word) => !FILE_OR_SITE_WORD.test(word));
  if (step !== undefined) return [{ check: "after-check-missing", severity: "warn",
    message: `task ${task.id}'s title names ${step}; if that is a ledger step this work should make rarer, add after_check: {step: ${step}}` }];
  const inWords = [task.design, task.rationale, task.note].some((text) => /\bAFTER-CHECK\b|\bEFFECT,? measured after\b/.test(text ?? ""));
  return !inWords ? [] : [{ check: "after-check-missing", severity: "warn",
    message: `task ${task.id} describes its after-check in words, which nothing reads. If a ledger row shows it, add ` +
      "after_check: {step: <rows that should become rarer>}, or after_check: {step: <rows the new behaviour writes>, appears_when: {step: <rows that show it had a chance to>}}" }];
}

/** W1-T12715: a needs_input block holds a queued task until its question is answered, so it must ask something. */
function needsInputViolations(task: Task): LintViolation[] {
  if (task.needs_input === undefined) return [];
  const out: LintViolation[] = [];
  if (task.needs_input.question.trim() === "") {
    out.push({ check: "needs-input", severity: "block", message: `task ${task.id} has a needs_input block with an empty question` });
  }
  const writtenStatus = task.retired_status ?? task.status;
  if (writtenStatus !== "queued") {
    out.push({ check: "needs-input", severity: "block",
      message: `task ${task.id} carries needs_input at status: ${writtenStatus}; only a queued task can wait for an answer` });
  }
  return out;
}

export function blockedDispositionViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const ctx = opts.blockedDisposition;
  if (!ctx) return []; // whole-plan pass: no base to compare against, so no opinion at all
  // A disposition on a still-runnable record is inert at every retirement consumer. Diagnose
  // the changed record before publication; only the operator performs the status transition.
  const writtenStatus = task.retired_status ?? task.status; // W1-T18606: the plan reader turns an open one into `blocked`
  if (task.retirement !== undefined && writtenStatus !== "blocked") {
    return [{ check: "blocked-task-disposition", severity: "block", message:
      `task ${task.id} carries retirement: ${task.retirement} at status: ${writtenStatus}; ` +
      "retirement requires status: blocked to reach its reader and stop dispatch" }];
  }
  if (task.status !== "blocked") return [];
  const hasLegalDisposition = task.retirement !== undefined && (RETIREMENT_REASONS as readonly string[]).includes(task.retirement);
  if (hasLegalDisposition) return [];
  const legalValues = RETIREMENT_REASONS.join("|");
  const wasAlreadyBlocked = ctx.baseTask?.status === "blocked";
  if (wasAlreadyBlocked) {
    return [
      {
        check: "blocked-task-disposition",
        severity: "warn",
        message:
          `task ${task.id} is status: blocked with no \`retirement:\` naming its disposition (one of ` +
          `${legalValues}) — reported, not refused: it was already blocked before this PR, and W1-T2487 ` +
          "gates only the transition INTO blocked, never the standing population.",
      },
    ];
  }
  return [
    {
      check: "blocked-task-disposition",
      severity: "block",
      message:
        `task ${task.id} moves to status: blocked in this PR with no \`retirement:\` naming its ` +
        `disposition — refused. Name one of ${legalValues} (a retirement is an operator act; nothing ` +
        "here infers one for you).",
    },
  ];
}

// ── BLOCKED-RECORD DISPOSITION CENSUS (W1-T2634) ────────────────────────────────────────────────
// {@link blockedDispositionViolations} above fires only inside the changed-tasks pass, and only for
// a task the diff touches — deliberately, since refusing the whole standing population at once is
// the wedge W1-T2481 measured, but that leaves the STANDING population invisible to every pass.
// This closes the gap without reopening that one: it runs UNCONDITIONALLY, with no `LintOpts`
// field, and reads the LOADED `Task`'s own `status`/`retirement` rather than raw plan text.
// WARN-ONLY BY CONSTRUCTION, since a blocking arm would reproduce that wedge one field over.
// IT NAMES; IT DOES NOT RULE, inferring nothing from prose.
// Why: docs/forensics/task-linter.md#blockedrecordunruledviolations (W1-T2634, W1-T391).

/** A `status: "blocked"` task carrying no LEGAL `retirement:` value is NAMED, unconditionally, in
 *  every lint pass; length is always 0 or 1. WARN-ONLY BY CONSTRUCTION: no `opts` parameter, so no
 *  caller can run it blocking. The message names both remedies, so the fix is discoverable. */
export function blockedRecordUnruledViolations(task: Task): LintViolation[] {
  if (task.status !== "blocked") return [];
  const hasLegalDisposition = task.retirement !== undefined && (RETIREMENT_REASONS as readonly string[]).includes(task.retirement);
  if (hasLegalDisposition) return [];
  return [
    {
      check: "blocked-record-unruled",
      severity: "warn",
      message:
        `task ${task.id} is status: blocked with no \`retirement:\` naming its disposition — named, ` +
        `never ruled on (W1-T2634 only reports; it does not decide for you). Either record a ` +
        `\`retirement:\` ruling (one of ${RETIREMENT_REASONS.join("|")}), or state in prose why the ` +
        "record is waiting rather than retired.",
    },
  ];
}

// ── BLOCKED-WITHOUT-DISPOSITION CENSUS (W1-T3686) ───────────────────────────────────────────────
// {@link blockedRecordUnruledViolations} above (W1-T2634) names every `status: blocked` task with
// no legal `retirement:`, unconditionally — but it never asks whether `depends_on` is WHY the task
// is blocked, so an ORDINARILY blocked task (one a real, unmet dependency explains) is reported
// identically to one parked by NOTHING at all. This closes that gap: a task is named here only
// when BOTH mechanisms this repo already has for moving a blocked task past it — dispatch's
// `status: queued` gate, and W1-T1287's `retirement:` unparking — pass through it untouched. It
// reads {@link unmetDependencies} (`plan.ts`), the SAME predicate the runner's own admission gate
// (`assertRunnable`) uses, so "unmet" here means exactly what it means everywhere else in this
// repo: not merged, not retired. WARN-ONLY BY CONSTRUCTION, like its sibling above — refusing here
// would fail `lint-plan` over a task the contributor's diff never touched.
// Why: plan/tasks.d/W1-T3686-a-task-blocked-by-nothing-and-retired-by-nothing-has-no-path-back.yaml.

/** A prose fragment that READS like a retirement ruling, used ONLY to pick which message
 *  {@link blockedWithoutDispositionViolations} emits below — NEVER to decide whether the task is
 *  reported. Design point (i) of the task record: prose is not parsed to determine disposition, so
 *  a task carrying this language is reported exactly as one carrying none; only the wording of the
 *  report differs, distinguishing "no disposition at all" from "a disposition no mechanism can
 *  read" (design point (iv)). */
function proseReadsLikeRetirement(task: Task): boolean {
  const prose = `${task.title}\n${task.note ?? ""}\n${task.rationale ?? ""}`;
  return /\bretir(?:e|ed|ement|ing)\b|\bsupersede[ds]?\b|\bsuperseded\b|\bwithdraw(?:n)?\b/i.test(prose);
}

/** A `status: "blocked"` task carrying no LEGAL `retirement:` value AND no unmet `depends_on`
 *  entry is NAMED — a park with no exit: dispatch skips it (its `status` is not `queued`) and
 *  W1-T1287's retirement machinery never touches it (nothing depends on it needing to unpark).
 *  A task blocked by a GENUINELY unmet dependency stays silent, deliberately — that is what
 *  `status: blocked` means when a real dependency explains it, and reporting it would be the false
 *  positive design point (ii) of the task record forbids. Length is always 0 or 1. WARN-ONLY BY
 *  CONSTRUCTION: this function never returns `severity: "block"`, so it can never fail `lint-plan`
 *  over a task the running diff did not touch. */
export function blockedWithoutDispositionViolations(task: Task, plan: Plan): LintViolation[] {
  if (task.status !== "blocked") return [];
  const hasLegalDisposition = task.retirement !== undefined && (RETIREMENT_REASONS as readonly string[]).includes(task.retirement);
  if (hasLegalDisposition) return [];
  if (unmetDependencies(plan, task).length > 0) return []; // an ordinary block — a real dependency explains it
  const legalValues = RETIREMENT_REASONS.join("|");
  if (proseReadsLikeRetirement(task)) {
    return [
      {
        check: "blocked-without-disposition",
        severity: "warn",
        message:
          `task ${task.id} is status: blocked with no unmet dependency, and its retirement is recorded ` +
          `only in prose — reported as UNREADABLE, not accepted: W1-T1287 made \`retirement:\` (one of ` +
          `${legalValues}) the machine-readable field, and prose is not a second spelling of it. Move ` +
          "the ruling into that field so it stops being invisible to every mechanical pass.",
      },
    ];
  }
  return [
    {
      check: "blocked-without-disposition",
      severity: "warn",
      message:
        `task ${task.id} is status: blocked with no unmet dependency and no \`retirement:\` at all — ` +
        "parked by nothing, reachable by nothing: dispatch skips it because its status is not " +
        `queued, and retirement review never sees it because nothing depends on it needing to ` +
        `unpark. Record a \`retirement:\` ruling (one of ${legalValues}), or return it to \`status: queued\`.`,
    },
  ];
}

/** W1-T9729: `superseded_by` hands a RETIRED record's origin to another task, so it is refused on a
 *  record with no `retirement:`, and on an id `planTaskIds` (when known) does not carry. */
export function supersededByViolations(task: Task, planTaskIds?: Pick<ReadonlySet<string>, "has">): LintViolation[] {
  if (task.superseded_by === undefined) return [];
  const refuse = (message: string): LintViolation => ({ check: "superseded-by", severity: "block", message });
  if (task.retirement === undefined) {
    return [refuse(`task ${task.id} names superseded_by ${task.superseded_by} but carries no \`retirement:\` — only a retired record hands its origin on`)];
  }
  if (planTaskIds !== undefined && !planTaskIds.has(task.superseded_by)) {
    return [refuse(`task ${task.id} is superseded_by ${task.superseded_by}, which is not in the plan`)];
  }
  return [];
}

/** Context the CALLER resolves via I/O and injects through {@link LintOpts} — see the section
 *  comment above for why it cannot be fetched here. */
export interface PostMergeAmendmentContext {
  /** False iff the derived merge status could not be resolved at all (`gh` unavailable, no token,
   *  `loadConfig`'s CI trap). FAIL OPEN, deliberately: an unreadable status never produces a
   *  violation, so a GitHub outage never reds the one lane — plan-only PRs — that still works. */
  statusResolvable: boolean;
  /** This task's derived status is MERGED. Only a merged task can be amended post-merge; an
   *  open task's criteria changing is ordinary authoring. */
  merged: boolean;
  /** This task's acceptance criteria at the PR's base ref. Undefined when the task is new here or
   *  the caller could not resolve a base version — either way {@link criteriaAdded} is a no-op. */
  baseAcceptance?: AcceptanceCriterion[];
  /** Whether some OTHER task in the same changed set already carries the added criteria — the
   *  follow-up escape hatch. The caller computes it across the whole changed set, since a single
   *  task's lint cannot see its siblings. */
  followUpFiled: boolean;
  /** The ids of the tasks that satisfied {@link followUpFiled}, resolved by the same call site
   *  that already builds `followUpTasks`. Used only to NAME the follow-up in the refusal; the
   *  decision never reads it. */
  followUpTaskIds?: string[];
  /** The follow-up TASKS behind {@link followUpFiled} — the array the call site already builds, so
   *  carrying it needs no new resolution. Supplied ⇒ the refusal names only those that actually
   *  carry an added criterion ({@link followUpTaskIdsCarrying}); omitted ⇒ it falls back to {@link
   *  followUpTaskIds} verbatim. The decision never reads either. Why: W1-T2375. */
  followUpTasks?: Task[];
  /** This task's WHOLE shard at the PR's base ref, not just its `acceptance:`. The call site
   *  already resolves this task to read {@link baseAcceptance} off it, so carrying the whole object
   *  costs no new git read. Undefined under the same conditions as {@link baseAcceptance}.
   *  Why: W1-T2254. */
  baseTask?: Task;
}

/** Diff-scoped base-ref state for {@link sizingViolation}'s risk:high `band_meaning` obligation.
 *  INVARIANT: presence of THIS OBJECT, not a non-undefined `baseTask` inside it, is the "this is a
 *  diff" signal — so a genuinely NEW task is distinguishable from a caller with no diff context,
 *  even though both read `baseTask === undefined`. A caller already resolving {@link
 *  PostMergeAmendmentContext.baseTask} reuses that same lookup here. Why: W1-T2503, W1-T2254. */
export interface RiskTransitionContext {
  /** This task's record in the base-ref plan snapshot. `undefined` ⇒ the task is NEW in this diff,
   *  and always means "looked it up, found nothing", never "didn't look". */
  baseTask: Task | undefined;
}

/** Fields on a merged task's shard that something ELSE still reads AFTER the task merges, so a
 *  post-merge edit silently changes live behaviour nobody signed off on: `status` feeds dispatch
 *  eligibility, `files` overlap serialization, `depends_on` the DAG, `priority` the comparator,
 *  `risk`/`verify`/`type`/`principles`/`budget_usd` a lane, gate or spend cap, and `retirement`
 *  the board's bucketing. DELIBERATELY EXCLUDED, named rather than left implicit: `title`, `note`
 *  and `rationale` are prose an amendment is expected to touch, `hand_built` has zero consumers,
 *  and the rest have no documented post-merge consumer. THE TEST FOR MEMBERSHIP is "does anything
 *  read this after the task merges", never "is this field conceptually final". Why: W1-T2254 §Q1. */
const REPORTED_MERGED_FIELDS: readonly (keyof Task)[] = [
  "status",
  "files",
  "depends_on",
  "priority",
  "risk",
  "verify",
  "type",
  "principles",
  "budget_usd",
  "retirement",
];

/** Human-readable rendering of a reported field's value for a violation message. Never used to
 *  compare — only to display both sides once `JSON.stringify` equality has detected a change. */
function reportedFieldDisplay(v: unknown): string {
  if (v === undefined) return "(absent)";
  if (typeof v === "string") return JSON.stringify(v);
  return JSON.stringify(v);
}

/** Every {@link REPORTED_MERGED_FIELDS} entry whose value differs between `baseTask` and `task`.
 *  REPORT ONLY, never a block: W1-T2248 ruled that a merged `files:` can be provably wrong and must
 *  stay correctable, so this is a DETECTOR, not a lock — the change becomes a declared, visible act
 *  rather than a forbidden one. `baseTask` undefined ⇒ no violations. */
export function mergedFieldChangeViolations(task: Task, baseTask: Task | undefined): LintViolation[] {
  if (!baseTask) return [];
  const violations: LintViolation[] = [];
  for (const field of REPORTED_MERGED_FIELDS) {
    const before = baseTask[field];
    const after = task[field];
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    violations.push({
      check: "post-merge-field-drift",
      severity: "warn",
      message:
        `task ${task.id} is already MERGED, but this PR changes \`${String(field)}:\` from ` +
        `${reportedFieldDisplay(before)} to ${reportedFieldDisplay(after)} — reported, not blocked ` +
        "(a merged shard's declared fields can still be corrected, W1-T2248; this makes the " +
        "correction a declared, visible act instead of a silent one).",
    });
  }
  return violations;
}

/** Criteria in `baseCriteria` whose claim appears nowhere in `currentCriteria` — the mirror of
 *  {@link criteriaAdded}: a merged criterion REMOVED outright. `criteriaAdded` cannot see this,
 *  because removing an entry shrinks the current set, so nothing in it fails to match a base key
 *  and the check reads as "no delta". Keyed on {@link criterionKey}. Why: W1-T2254 §(4). */
export function criteriaRemoved(
  baseCriteria: AcceptanceCriterion[] | undefined,
  currentCriteria: AcceptanceCriterion[],
): AcceptanceCriterion[] {
  if (!baseCriteria) return [];
  const currentKeys = new Set(currentCriteria.map(criterionKey));
  return baseCriteria.filter((c) => !currentKeys.has(criterionKey(c)));
}

/** Criteria present in BOTH sets under the same {@link criterionKey} whose `proof` text differs —
 *  the gap `criterionKey`'s own doc names as unstopped: a claim kept with its proof swapped for a
 *  WEAKER one is invisible to `criteriaAdded`, which compares claims and never proofs. */
export function criteriaProofChanged(
  baseCriteria: AcceptanceCriterion[] | undefined,
  currentCriteria: AcceptanceCriterion[],
): Array<{ base: AcceptanceCriterion; current: AcceptanceCriterion }> {
  if (!baseCriteria) return [];
  const baseByKey = new Map(baseCriteria.map((c) => [criterionKey(c), c]));
  const normProof = (p?: string) => (p ?? "").trim();
  const changed: Array<{ base: AcceptanceCriterion; current: AcceptanceCriterion }> = [];
  for (const c of currentCriteria) {
    const base = baseByKey.get(criterionKey(c));
    if (!base) continue; // no matching base claim — new/added, criteriaAdded's territory
    if (normProof(base.proof) !== normProof(c.proof)) changed.push({ base, current: c });
  }
  return changed;
}

/** The phrase a rationale uses to record that a title-level claim was later falsified and
 *  corrected. `renderImplementPrompt` renders `task.prompt ?? task.title` — the frozen title, for
 *  every dispatched build — so a correction recorded only in `rationale:` never reaches a worker.
 *  Rule 21 permits the correction to land in `rationale:` post-merge but does not permit the title
 *  to change, so the remedy is a field the worker actually reads, never a relaxed freeze. A MARKER,
 *  not a heuristic, for the same reason {@link PARENT_SURVIVES_MARKER} is one. Why: W1-T2438. */
export const RATIONALE_CORRECTION_MARKER = "CORRECTS TITLE:";

/** Whether `task.rationale` states, via {@link RATIONALE_CORRECTION_MARKER}, that a title-level
 *  claim was later falsified. Exported so a test can drive the marker directly. */
export function rationaleRecordsCorrection(task: Task): boolean {
  return (task.rationale ?? "").includes(RATIONALE_CORRECTION_MARKER);
}

/** A task whose rationale records a correction but carries no `prompt:` — the composition W1-T2438
 *  catches: the only field Rule 21 lets an amendment change is not the field
 *  `renderImplementPrompt` reads, so the correction is invisible to every dispatched build. REPORT
 *  ONLY, like {@link mergedFieldChangeViolations}: it never blocks and never writes a `prompt:` for
 *  anyone. `task.prompt` present and non-blank ⇒ no violation. It gates on NOTHING about the
 *  title's own text: only a recorded, marker-stated correction with no `prompt:` trips it. */
export function correctionWithoutPromptViolation(task: Task): LintViolation | undefined {
  if (!rationaleRecordsCorrection(task)) return undefined;
  if (task.prompt && task.prompt.trim()) return undefined;
  return {
    check: "post-merge-correction-without-prompt",
    severity: "warn",
    message:
      `task ${task.id} is already MERGED and its rationale records a correction (carries ` +
      `"${RATIONALE_CORRECTION_MARKER}") but declares no \`prompt:\` — \`renderImplementPrompt\` ` +
      "(run-task.ts) renders `task.prompt ?? task.title`, so a dispatched build reads only the " +
      "frozen title and never sees this correction. The title stays frozen (Rule 21); add a " +
      "`prompt:` carrying the corrected brief instead.",
  };
}

/** Every acceptance criterion this PR adds or changes on an ALREADY-MERGED task, absent a follow-up
 *  in the same PR to carry it. No {@link LintOpts.postMergeAmendment} ⇒ skipped entirely, since the
 *  pre-dispatch site never dispatches a merged task and so never supplies it. Four REPORT-ONLY
 *  checks run under the same three early exits (no context, unresolvable status, not merged) but
 *  are NOT gated by `followUpFiled`: that escape is specific to the criteria-orphaning harm the
 *  BLOCK prevents, and a warn never blocks anyway. See {@link mergedFieldChangeViolations}, {@link
 *  criteriaRemoved}, {@link criteriaProofChanged} and {@link correctionWithoutPromptViolation}. */
export function postMergeAmendmentViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const ctx = opts.postMergeAmendment;
  if (!ctx) return [];
  if (!ctx.statusResolvable) return []; // fail OPEN on an unreadable derived status
  if (!ctx.merged) return []; // only a merged task's criteria can orphan this way
  const currentCriteria = task.acceptance ?? [];
  const violations: LintViolation[] = [];
  const added = criteriaAdded(ctx.baseAcceptance, currentCriteria);
  // The escape has TWO conditions, not one: filing a follow-up gives the amended criteria a second
  // home, it does not take the first away. Measured once, a follow-up left its parent dispatchable
  // for 12h37m and the fleet built both in parallel. This is A CONDITION ON THE ESCAPE, not a
  // fourth violation, so the blocking surface stays one predicate wide (W1-T2375, W1-T2248).
  const dispositionStated = parentDispositionStated(task, ctx.baseTask);
  const escapeAvailable = ctx.followUpFiled && dispositionStated;
  if (added.length > 0 && !escapeAvailable) {
    // Prefer the CARRYING subset when the caller supplies the tasks, else the id list. An empty
    // carrying subset falls back too rather than naming nothing: this narrows a message, it never
    // blanks one (W1-T2375).
    const carrying = ctx.followUpTasks ? followUpTaskIdsCarrying(added, ctx.followUpTasks) : [];
    const followUps = carrying.length > 0 ? carrying : ctx.followUpTaskIds ?? [];
    const namedFollowUps = followUps.length > 0 ? followUps.join(", ") : "the follow-up filed here";
    violations.push(
      ...added.map((c) => ({
        check: "post-merge-amendment" as const,
        severity: "block" as const,
        message: ctx.followUpFiled
          ? `task ${task.id} is already MERGED, and this PR adds/changes acceptance criterion ` +
            `("${(c.claim ?? "").slice(0, 80)}") with a follow-up (${namedFollowUps}) carrying it — but ` +
            `${task.id}'s own disposition is unstated, so BOTH stay dispatchable and the fleet can build ` +
            `both. Standing rule 21's follow-up escape gives the criteria a second home; it does not take ` +
            `the first away. State which case this is: move ${task.id} to status: blocked if it is fully ` +
            `superseded, or say what remains in its own note with "${PARENT_SURVIVES_MARKER}" if it is ` +
            "partly superseded. Nothing here retires anything for you — a retirement is an operator act."
          : `task ${task.id} is already MERGED, but this PR adds/changes acceptance criterion ` +
            `("${(c.claim ?? "").slice(0, 80)}") with no follow-up task carrying it filed in the same PR — ` +
            "Standing rule 21: MERGED is terminal (an amendment does not re-queue the task), the drain " +
            "skips a merged id outright, and the retro sweep skips a closed one, so this criterion would " +
            "orphan silently; file a follow-up task carrying it in this SAME PR",
      })),
    );
  }
  // Report-only widening past the single guarded field. Nothing here rewrites a field back to its
  // base value; it only names the drift (W1-T2254).
  violations.push(...mergedFieldChangeViolations(task, ctx.baseTask));
  violations.push(
    ...criteriaRemoved(ctx.baseAcceptance, currentCriteria).map((c) => ({
      check: "post-merge-criterion-removed" as const,
      severity: "warn" as const,
      message:
        `task ${task.id} is already MERGED, but this PR removes acceptance criterion ` +
        `("${(c.claim ?? "").slice(0, 80)}") that existed at the base ref — reported rather than ` +
        "passing as no delta, since a removed criterion is invisible to the claim-added check above.",
    })),
  );
  violations.push(
    ...criteriaProofChanged(ctx.baseAcceptance, currentCriteria).map(({ base, current }) => ({
      check: "post-merge-proof-changed" as const,
      severity: "warn" as const,
      message:
        `task ${task.id} is already MERGED, but this PR rewrites the proof of acceptance criterion ` +
        `("${(current.claim ?? "").slice(0, 80)}") from ${JSON.stringify(base.proof ?? "")} to ` +
        `${JSON.stringify(current.proof ?? "")} — the claim is unchanged, so this is invisible to ` +
        "the claim-added check above, but the executable half of the criterion moved and that is " +
        "reported here.",
    })),
  );
  // The frozen title is the only field renderImplementPrompt reads, so a correction Rule 21 permits
  // in `rationale:` reaches no dispatched build until it also lands in `prompt:` (W1-T2438).
  const correction = correctionWithoutPromptViolation(task);
  if (correction) violations.push(correction);
  return violations;
}

// ── PROVENANCE (Rules 16/17) ─────────────────────────────────────────────────
// plan.ts's loader already guarantees `risk:` — it validates against TASK_RISKS and defaults an
// omitted one, a load-time contract rather than a linter concern. The remaining gap is `origin:`,
// which the loader does NOT default: every task must name where it came from.

/** Missing `origin:` ⇒ a provenance violation. */
export function provenanceViolation(task: Task): LintViolation | undefined {
  if (!task.origin || !task.origin.trim()) {
    return {
      check: "provenance",
      severity: "block",
      message: "missing origin: — Rules 16/17 require every task to name where it came from",
    };
  }
  return undefined;
}

// ── RULING-VERIFY (W1-T326 — a ruling needs an operator, not a grep) ────────
// Writing a ruling is not ratification: require verify:human so isDispatchEligible parks it.
// Trigger only on exact files: DECISIONS.md, including mixed diffs. Title-word triggers misfire
// on the task introducing this check and are deliberately excluded.
// Why: docs/forensics/task-linter.md#rulingverifyviolation (W1-T326, #1302/#1303, W1-T353).

/** The exact repo-relative path this repo's decision log lives at — the literal `files:` entry
 *  {@link rulingVerifyViolation} looks for. */
const DECISIONS_LOG_PATH = "DECISIONS.md";

/** A task whose `files:` includes the decision log but is not verify:human — W1-T326's exact shape.
 *  TRIGGER A only; see the section comment for why the title-word trigger B is not shipped. */
export function rulingVerifyViolation(task: Task): LintViolation | undefined {
  if (task.verify === "human") return undefined;
  if (!(task.files ?? []).includes(DECISIONS_LOG_PATH)) return undefined;
  return {
    check: "ruling-verify",
    severity: "block",
    message:
      `task ${task.id} declares files: including ${DECISIONS_LOG_PATH} at verify:${task.verify} — ` +
      "a ruling-shaped task must be verify: human — the operator judges rulings; isDispatchEligible " +
      "parks it until then.",
  };
}

/** W1-T2959 / Law 5: machine conclusions park at verify:human unless a pinned judge clears them.
 *  Filing remains legal; unratified dispatch does not. Absent author_class passes: legacy records
 *  predate machine authorship. Falsifier: test/a-machine-filed-shard-reads-as-an-operator-ruling.test.ts. */
export function machineAuthorVerifyViolation(task: Task): LintViolation | undefined {
  if (task.author_class !== "machine") return undefined;
  if (task.verify === "human") return undefined;

  // W1-T2977: only pinned proceed clears; absent, drifted and escalated rulings still block.
  const ruling = task.risk_ruling;
  const unjudged =
    `task ${task.id} is marked author_class: machine at verify:${task.verify} — ` +
    "a machine-concluded shard must be verify: human so isDispatchEligible parks it for an " +
    "operator, unless a recorded risk-judge ruling clears it. A machine may propose work into " +
    "the plan; only a person, or a judge the operator ratified, releases it (Law 5).";

  if (!ruling) return { check: "machine-author-verify", severity: "block", message: unjudged };

  if (ruling.pin !== taskRulingPin(task)) {
    // DRIFT. The record changed after it was judged, so the ruling describes text that is no
    // longer here. Refusing is the whole reason the pin exists (W1-T2694).
    return {
      check: "machine-author-verify",
      severity: "block",
      message:
        `task ${task.id} carries a risk ruling that does NOT match the record it rides on — ` +
        "the pin is stale, so this shard was edited after it was judged. A ruling clears the " +
        "record it judged and no other; re-judge the record as it now stands (Law 5, W1-T2977).",
    };
  }

  if (ruling.action !== "proceed") {
    // The judge's OWN words, verbatim (W1-T186): a refusal must be diagnosable without the ledger.
    const reasons = ruling.reasons.length > 0 ? ruling.reasons.join("; ") : "(the judge recorded no reason)";
    return {
      check: "machine-author-verify",
      severity: "block",
      message:
        `task ${task.id} was judged ${ruling.verdict} and the ruling is ${ruling.action}, not proceed — ` +
        `it stays verify: human until an operator releases it. The judge's reasons: ${reasons} (Law 5, W1-T2977).`,
    };
  }

  return undefined;
}

/**
 * W1-T2977 / W1-T3344 — the digest a `risk_ruling` pins itself to: what the task may DO, what
 * authority and evidence context it carries, what it must PROVE, and what it TELLS a worker.
 * Narrative and bookkeeping fields are OUT, so editing prose forces no re-judgment;
 * `risk_ruling` is out too, or the pin could never be recomputed for comparison. Values remain
 * NUL-separated, and every set-like list has its own section marker so adjacent lists cannot alias.
 */
export function taskRulingPin(task: Task): string {
  const h = createHash("sha256");
  const field = (v: string): void => {
    h.update(v);
    h.update("\0");
  };
  const section = (name: string): void => field(`\x01${name}`);
  const stableValue = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableValue(record[key])}`)
        .join(",")}}`;
    }
    return value === undefined ? "undefined" : (JSON.stringify(value) ?? String(value));
  };

  field(task.id);
  field(task.title);
  field(task.repo);
  field(task.type);
  field(task.verify);
  field(task.risk ?? "");
  field(task.band_meaning ?? "");
  field(task.priority === undefined ? "" : String(task.priority));
  field(task.author_class ?? "");
  field(task.budget_usd === undefined ? "" : String(task.budget_usd));
  field(task.prompt ?? "");
  field(stableValue(task.principles ?? null));
  field(stableValue(task.context ?? null));

  section("depends_on");
  for (const dependency of [...task.depends_on].sort()) field(dependency);
  section("plan_refs");
  for (const ref of [...(task.plan_refs ?? [])].sort()) field(ref);
  section("files");
  for (const f of [...(task.files ?? [])].sort()) field(f);
  section("acceptance");
  for (const c of task.acceptance ?? []) {
    field(c.claim);
    field(c.proof ?? "");
    field(c.satisfied_by ?? "");
    field(c.holdout === undefined ? "" : String(c.holdout));
  }
  return h.digest("hex");
}

// ── DECLARED SCOPE (W1-T504 — an undeclared files: lints clean and then serializes the fleet) ─
// An undeclared `files:` lints clean and then serialises the lane: `overlappingPaths` is
// fail-closed on it, and `undeclaredScopeLast` only demotes such a task to the end of its priority
// tier. Demotion is not containment — a demoted total-blocker that becomes the only eligible
// candidate still serialises everything behind it. THE PREDICATE IS `undeclaredScopeLast`'s OWN,
// restated rather than imported, and the two are pinned by test rather than by coupling.
// DISPATCHER-UNREACHABLE EXEMPTION: `isDispatchEligible` refuses at `t.verify !== "auto"` BEFORE
// any path is read. It gates on `verify`, not `type: manual`, and is SELF-LAPSING, so a re-banded
// record blocks again on the next run.
// Why: docs/forensics/task-linter.md#declaredscopeviolation (W1-T504, W1-T476, W1-T1030).

/** A task whose `files:` is absent, or present and empty. EXEMPT when `verify: human`: such a task
 *  never reaches `isDispatchEligible`'s path-reading step, and the exemption lapses the instant
 *  `verify` reads `auto` again. See the section comment for why this blocks. */
export function declaredScopeViolation(task: Task): LintViolation | undefined {
  if (!(task.files === undefined || task.files.length === 0)) return undefined;
  if (task.verify === "human") return undefined;
  // `isDispatchEligible` refuses `t.status === "blocked"` before it reaches `overlappingPaths`, the
  // only place an undeclared scope can serialise the lane, so a blocked record cannot produce that
  // harm. The exemption keys on the SAME `status` field the dispatcher gates on, not on
  // `retirement:` — which a blocked-and-unscoped record cannot acquire without first tripping this
  // rule, the deadlock this breaks. Un-blocking is a plan edit, so a `--base` pass re-lints the
  // record the moment it becomes dispatchable: the check moves, it is not removed (W1-T2481).
  if (task.status === "blocked") return undefined;
  return {
    check: "declared-scope",
    severity: "block",
    message:
      `task ${task.id} declares no files: (absent or empty) — an undeclared scope lints clean ` +
      "today and then overlaps every co-dispatched candidate at the dispatcher (overlappingPaths " +
      "is fail-closed on it), serializing the lane. Declare at least one repo-relative path this " +
      "task touches.",
  };
}

// ── RULE-15 FILING (W1-T384 — a filing shape the review guard can only refuse) ─
// THE MECHANISM. `judgeReview` computes `planOnly = diffFiles.every(isInPlanScope)`, then
// `criteriaTampered = !planOnly && criterionFieldTampered(evidence.diff)`. Withdrawing or repairing
// a record NECESSARILY removes a `claim:`/`proof:` line, which is what `criterionFieldTampered`
// fires on, so the moment ONE declared path falls outside plan scope the carve-out is gone and the
// PR is refused however good the work is — and a dispatched worker gets one PR per run.
// A LITERAL PATH, NOT "ANY PLAN-SCOPE PATH": broadening the clause fires on ~18 legitimate
// config-plus-reader pairings. ONE TRIGGER ONLY, the monolith path and a `plan/tasks.d/` shard.
// Why: docs/forensics/task-linter.md#rule15filingviolation (W1-T384, #1295/#1416, W1-T399/#1060).

/** The exact repo-relative path this repo's task monolith lives at — the literal `files:` entry
 *  {@link rule15FilingViolation} keys on, alongside {@link TASKS_SHARD_PATH_RE}. */
const TASKS_MONOLITH_PATH = "plan/tasks.yaml";

/** A `plan/tasks.d/<id>-<slug>.yaml` (or `.yml`) shard — the ONLY other place a task record
 *  lives (W1-T399). Matched structurally (a `plan/tasks.d/` prefix, one path segment, a
 *  `.yaml`/`.yml` suffix) rather than a loose glob, mirroring `src/lib/review.ts`'s
 *  `isTaskRecordPath`. Widened to `.ya?ml` (R-14, docs/audits/recon-2026-09-05.md): the loader
 *  (`listShardFiles` in plan.ts, `materializeOriginShards` in run-task.ts) accepts both
 *  extensions, so a `.yaml`-only match here let a task declare an out-of-plan-scope file
 *  alongside its own `.yml` shard and pass this filing-time check the identical `.yaml` shape
 *  would have blocked. */
const TASKS_SHARD_PATH_RE = /^plan\/tasks\.d\/[^/]+\.ya?ml$/;

/** True for the monolith or a shard — the two places {@link rule15FilingViolation} treats
 *  as "declares a task record". */
function isTaskRecordFile(f: string): boolean {
  return f === TASKS_MONOLITH_PATH || TASKS_SHARD_PATH_RE.test(f);
}

/** Retired or landed records, excluded from {@link rule15FilingViolation}. A withdrawal preserves
 *  the record, `files:` included, so without this exclusion the operator's plan-only PR withdrawing
 *  such a task would be blocked by the very check that task earned. Declared locally rather than
 *  imported, following W1-T369: a 3-literal Set carries none of an algorithm's drift risk. */
const NON_OPEN_FILING_STATUSES = new Set<TaskStatus>(["blocked", "merged", "done"]);

/** Landed statuses at which {@link sizingViolation} reports a Rule 19 block as a warn. A landed
 *  record never dispatches again (planTaskLanded, planHealthSweep), the same reason the withdrawn
 *  arm downgrades: its span is an observation, and an ops status landing that flips it to merged
 *  must not be refused for it (W1-T15273). `blocked` is open here, unlike the filing set above. */
const LANDED_SIZING_STATUSES = new Set<TaskStatus>(["merged", "done"]);

/** A task that declares a task record — the monolith or its own shard — alongside a path outside
 *  plan scope, at a `verify` the operator will not be asked to judge: the shape `remudero-review`
 *  can only ever refuse. See the section comment for the measured population behind the trigger. */
export function rule15FilingViolation(task: Task): LintViolation | undefined {
  if (NON_OPEN_FILING_STATUSES.has(task.status)) return undefined;
  if (task.verify === "human") return undefined;
  const files = task.files ?? [];
  const recordFile = files.find(isTaskRecordFile);
  if (!recordFile) return undefined;
  const outOfScope = files.filter((f) => !isInPlanScope(f));
  if (outOfScope.length === 0) return undefined;
  return {
    check: "rule15-filing",
    severity: "block",
    message:
      `task ${task.id} declares ${recordFile} alongside ${outOfScope.join(", ")} at ` +
      `verify:${task.verify} — editing a task record removes a claim:/proof: line, and with a path ` +
      "outside plan scope the reviewer's planOnly carve-out is gone, so criteriaTampered refuses the " +
      "PR however good the work is. A dispatched worker gets ONE PR and cannot split it. Remedy: " +
      "file it as two tasks (a plan-only record edit, and the code/test work), or set verify: human " +
      "so the operator makes the edit by hand.",
  };
}

// ── CREATED-PATH-UNDECLARED (W1-T16628) ──────────────────────────────────────
// A path the design says the task CREATES is a path the task touches, so `files:` must cover it: the
// scope guard and the dispatcher's overlap check read `files:` alone. INVARIANT only-a-created-path-is-added:
// only the FIRST path token after `CREATES:` at the start of a design line is read, never a path mentioned later.

const DESIGN_CREATES_LINE = /^[ \t]*CREATES:[ \t]*(\S+)/gm;

/** The path each design line opening with `CREATES:` names: its first token, so trailing prose on the line is ignored
 *  and a path mentioned later on the line or elsewhere in the design is never read. Surrounding quotes, backticks and
 *  closing punctuation are not part of the path; a token that is not path-shaped (a `<path>` template) is skipped. */
export function designCreatedPaths(design: string | undefined): string[] {
  const out: string[] = [];
  for (const m of (design ?? "").matchAll(DESIGN_CREATES_LINE)) {
    const token = m[1].replace(/^[`'"]+/, "").replace(/[`'",.;:]+$/, "");
    if (/^[\w@+./-]+$/.test(token) && !out.includes(token)) out.push(token);
  }
  return out;
}

/** True when some `files:` entry is `path`, a directory holding it (`dir` or `dir/`), or a glob matching it. */
export function filesCoverPath(files: readonly string[], path: string): boolean {
  const target = path.trim().replace(/^\.\//, "");
  return files.some((entry) => {
    const declared = entry.trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (declared === "") return false;
    if (declared === target || target.startsWith(`${declared}/`)) return true;
    if (!declared.includes("*")) return false;
    const source = declared.split("**").map((part) => part.split("*").map((s) => s.replace(/[|\\{}()[\]^$+?.]/g, "\\$&")).join("[^/]*")).join(".*");
    return new RegExp(`^${source}$`).test(target);
  });
}

/** A changed record whose design CREATES a path that no `files:` entry covers. Runs only on the changed-task pass
 *  ({@link LintOpts.requireDesignInvariantDeclaration}), as {@link invariantSlugViolations} does, and never on a landed record. */
export function createdPathUndeclaredViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  if (opts.requireDesignInvariantDeclaration !== true) return [];
  if (LANDED_SIZING_STATUSES.has(task.status)) return [];
  // Merge credit resolved from the ledger/GitHub outranks the YAML status, which a credited shard may still leave `queued`.
  if (opts.mergedTaskIds?.has(task.id) === true) return [];
  if (opts.postMergeAmendment?.statusResolvable === true && opts.postMergeAmendment.merged) return [];
  const files = task.files ?? [];
  const missing = designCreatedPaths(task.design).filter((path) => !filesCoverPath(files, path));
  if (missing.length === 0) return [];
  return [{
    check: "created-path-undeclared",
    severity: "block",
    message: `task ${task.id}: design CREATES ${missing.join(", ")} but no files: entry covers ${missing.length === 1 ? "it" : "them"}; ` +
      "a path the task creates is a path it touches, so add each to files:",
  }];
}

// ── BUDGET-SANITY (soft) ─────────────────────────────────────────────────────
// A WARNING, never a block, when a task's resolved mount turn-budget sits below the observed class
// mean. The mean is ALWAYS an injected argument, read by the caller from MASTER-PLAN's
// current-cycle Calibration row or the retro's aggregate — never a hardcoded literal.

export interface ClassCalibration {
  avgTurns: number;
}

export interface DeclaredBudgetClassCalibration {
  medianCostUsd: number;
  maxCostUsd: number;
  sampleCount: number;
  minSamples: number;
  multiplier: number;
}

export type DeclaredBudgetCalibrationByClass = Readonly<Record<string, DeclaredBudgetClassCalibration>>;

export function budgetSanityWarning(
  mountMaxTurns: number,
  calibration: ClassCalibration | undefined,
): LintViolation | undefined {
  if (!calibration) return undefined;
  if (mountMaxTurns >= calibration.avgTurns) return undefined;
  return {
    check: "budget-sanity",
    severity: "warn",
    message:
      `mount max_turns=${mountMaxTurns} is below the observed class mean ${calibration.avgTurns} turns ` +
      "— consider raising risk or the mount's max_turns",
  };
}

function formatUsd(n: number): string {
  return n.toFixed(2);
}

export function declaredBudgetSanityWarning(
  task: Task,
  calibrationByClass: DeclaredBudgetCalibrationByClass | undefined,
): LintViolation | undefined {
  if (task.budget_usd === undefined) return undefined;
  if (!calibrationByClass) return undefined;

  const taskClass = deriveTaskClass(task);
  const calibration = calibrationByClass[taskClass];
  if (!calibration) return undefined;
  if (calibration.sampleCount < calibration.minSamples) return undefined;
  if (calibration.medianCostUsd <= 0 || calibration.maxCostUsd <= 0 || calibration.multiplier <= 0) {
    return undefined;
  }

  const budget = task.budget_usd;
  const medianCeiling = calibration.medianCostUsd * calibration.multiplier;
  if (budget <= calibration.maxCostUsd || budget <= medianCeiling) return undefined;

  return {
    check: "budget-sanity",
    severity: "warn",
    message:
      `task ${task.id} declares budget_usd=$${formatUsd(budget)} for class ${taskClass}, above ` +
      `that class's observed distribution: median $${formatUsd(calibration.medianCostUsd)}, ` +
      `max $${formatUsd(calibration.maxCostUsd)}, n=${calibration.sampleCount}, warning floor ` +
      `${calibration.multiplier}x median=$${formatUsd(medianCeiling)}. This is advisory only ` +
      "and does not affect dispatch.",
  };
}

// ── DISPATCH-PRIORITY (W1-T422, soft) ────────────────────────────────────────
// A WARNING, never a block, on the optional `priority:` field that `compareDispatch` reads as its
// FIRST sort key. Two ways it rots silently: a value far outside the sanctioned band (a typo — a
// risk number or turn budget pasted into the wrong column), and a value left on a task that can no
// longer dispatch ({@link NON_OPEN_FILING_STATUSES}, reused unchanged). Neither can produce a
// WRONG verdict — a bad priority only degrades ORDERING — so blocking would overreach the failure
// mode. Why: W1-T422 design (iii).

/** Sanctioned `priority` band — wide enough to rank the whole open queue without doubling as an
 *  unbounded knob. A value outside it still sorts exactly where the comparator says; the warning
 *  exists because a value that far out is very likely a typo. */
export const DISPATCH_PRIORITY_MIN = 0;
export const DISPATCH_PRIORITY_MAX = 99;

/** ADVISORY (never blocks): this task's `priority` is out of the [0, 99] band, or set
 *  on a task that is no longer OPEN, where it can never again affect dispatch order and
 *  is pure noise. Absent `priority` ⇒ silent — most tasks carry none, by design. */
export function dispatchPriorityViolations(task: Task): LintViolation[] {
  if (task.priority === undefined) return [];
  const violations: LintViolation[] = [];
  if (task.priority < DISPATCH_PRIORITY_MIN || task.priority > DISPATCH_PRIORITY_MAX) {
    violations.push({
      check: "dispatch-priority",
      severity: "warn",
      message:
        `task ${task.id} carries priority ${task.priority}, outside the sanctioned ` +
        `[${DISPATCH_PRIORITY_MIN}, ${DISPATCH_PRIORITY_MAX}] band — dispatchOrder (lib/drain.ts) ` +
        "still honours it exactly as written, but a value this far out is usually a typo.",
    });
  }
  if (NON_OPEN_FILING_STATUSES.has(task.status)) {
    violations.push({
      check: "dispatch-priority",
      severity: "warn",
      message:
        `task ${task.id} carries priority ${task.priority} but is status:${task.status} — a ` +
        "gravestone with a priority is noise: it can never again affect dispatch order.",
    });
  }
  return violations;
}

function dispatchExpediteViolations(task: Task): LintViolation[] {
  if (task.expedite_invalid === undefined) return [];
  return [{
    check: "dispatch-expedite",
    severity: "block",
    message: `task ${task.id}: expedite must be a string or boolean, got ${task.expedite_invalid}`,
  }];
}

/** W1-T9328: warn below the other open tasks' minimum; filing at the head avoids priority inflation.
 *  Absent/equal priorities, closed tasks, and queues without another priority stay silent (W1-T9323). */
function priorityBelowQueueHeadViolations(task: Task, plan: Plan): LintViolation[] {
  if (task.priority === undefined || NON_OPEN_FILING_STATUSES.has(task.status)) return [];
  let head: number | undefined;
  let atHead = 0;
  for (const other of plan.tasks) {
    if (other.id === task.id || other.priority === undefined) continue;
    if (NON_OPEN_FILING_STATUSES.has(other.status)) continue;
    if (head === undefined || other.priority < head) {
      head = other.priority;
      atHead = 1;
    } else if (other.priority === head) atHead++;
  }
  if (head === undefined || !(task.priority < head)) return [];
  return [
    {
      check: "dispatch-priority",
      severity: "warn",
      message:
        `task ${task.id} carries priority ${task.priority}, below the open queue head ${head} ` +
        `(${atHead} other open task(s) sit at ${head}) — file at ${head} instead: a value below ` +
        "the head buys at most one rank (W1-T9323). Advisory only.",
    },
  ];
}

// ── ADVISORY-ROUTING (W1-T519 — a security-shaped filing is PUBLISHED before it's fixed) ────
// Filing publishes a potentially unfixed weakness; SECURITY.md's private-advisory route applies.
// Match phrases, not nouns: single-word scans hit 63% of the corpus. Read title/rationale/note;
// the parser drops `design:`. Permanently WARN-only, routing stays the operator's decision.
// Why: docs/forensics/task-linter.md#advisoryroutingviolations (W1-T519).

export interface AdvisoryRoutingMatcher {
  /** Surfaced in the warn message — the category text acceptance criterion 1 checks for. */
  category: string;
  /** PRECISION-FIRST: must fire only on phrasing that names an actual weakness shape, never on
   *  a bare noun this repo also uses benignly (scope/route/session/grant/tier). */
  pattern: RegExp;
  /** Reviewer-facing reason, unused by the matcher (T427; review.ts's ENFORCEMENT_DATA). */
  reason: string;
}

/** Extend weakness categories by phrase rows; see the section's precision measurement. */
export const ADVISORY_ROUTING_LEXICON: ReadonlyArray<AdvisoryRoutingMatcher> = [
  {
    category: "authentication/authorization weakness",
    pattern: /\b(?:auth(?:entication|orisation|orization)?|privilege)[- ]?(?:bypass|escalation|gap|hole|flaw)\b/i,
    reason:
      "names a bypass/escalation/gap/hole/flaw IN the auth model or a privilege boundary, not an " +
      "ordinary passing mention of 'authentication' or 'authorization'",
  },
  {
    category: "token or credential leakage",
    pattern:
      /\b(?:token|credential|pat|api[- ]key)[- ]?(?:leak(?:age|ed|s)?|exfiltrat\w*|expos(?:ure|ed|es)|injection)\b/i,
    reason:
      "names a token/credential/PAT/API key that leaks, is exfiltrated, exposed, or injected — " +
      "not a routine token refresh or rotation",
  },
  {
    category: "secret handling",
    pattern: /\b(?:hardcoded|plaintext)[- ]secret\b|\bsecret[- ](?:handling|exposure|leak(?:age)?)\b/i,
    reason: "names a secret that is hardcoded, stored in plaintext, mishandled, or exposed",
  },
  {
    category: "sandbox/containment escape or bypass",
    pattern: /\b(?:sandbox|containment|symlink)[- ](?:escape|bypass)\b/i,
    reason:
      "names an escape from or bypass of a sandbox/containment/symlink boundary — deliberately " +
      "NOT a bare 'escape' (a mutation-testing 'escape count', W1-T393, uses the same word for an " +
      "unrelated concept and must not match)",
  },
  {
    category: "scope enforcement on a reachable route",
    pattern:
      /\b(?:unscoped|unauthenticated|unauthorized)[- ](?:route|endpoint)\b|\broute[- ]scope[- ](?:audit|enforcement|gap|bypass)\b|\bscope[- ]enforcement[- ](?:gap|bypass|missing|audit)\b|\broute(?:'s)?\s+scope\s+(?:is\s+)?enforced\b/i,
    reason:
      "names a reachable route/endpoint with missing, bypassable, or newly-audited scope " +
      "enforcement — not an ordinary 'in scope' or 'route' mention",
  },
  {
    category: "prompt-injection escalation",
    pattern: /\bprompt[- ]injection[- ](?:escalation|attack|exploit)\b/i,
    reason: "names prompt injection escalating into a further exploit, not a routine prompting mention",
  },
];

/** Match title/rationale/note against {@link ADVISORY_ROUTING_LEXICON}; return only the first
 *  matching category in table order (0–1 violations). Permanently WARN-only. */
export function advisoryRoutingViolations(task: Task): LintViolation[] {
  const text = [task.title, task.rationale, task.note].filter(Boolean).join("\n");
  for (const entry of ADVISORY_ROUTING_LEXICON) {
    if (!entry.pattern.test(text)) continue;
    return [
      {
        check: "advisory-routing",
        severity: "warn",
        message:
          `task ${task.id}'s text names a ${entry.category} (${entry.reason}) — filing a task IS ` +
          "publishing on this public repo, before any fix lands. Consider routing this finding to a " +
          'private security advisory (SECURITY.md, "Report a vulnerability") with public disclosure ' +
          "after the fix ships, instead of — or alongside — a public task shard. This is ADVISORY " +
          "ONLY: the fleet cannot act on a finding held in a private advisory (loadPlan reads " +
          "plan/tasks.d/ on origin/main), so the routing decision, and any resulting fix, remains " +
          "the operator's to make; this check never blocks dispatch or a filing.",
      },
    ];
  }
  return [];
}

// ── DEFERRED FOLLOW-UP NAMES NO FILED ID (W1-T2687) ─────────────────────────
// Prose-only promises leave work unowned: W1-T470's unfiled CI follow-up, three unfiled PR-body
// follow-ups and coverage left unwired for weeks. Permanently REPORT-ONLY like advisory routing:
// prose cannot reliably distinguish a promise from discussion or a legitimate scope exclusion.
// Blocking would punish honest wording and encourage laundering; there is no severity override.

export interface DeferredFollowUpMatcher {
  /** Surfaced in the warn message — the phrase shape acceptance criterion 1 checks for
   *  ("a second PR" / "a follow-up", the two shapes the commissioning session actually saw). */
  category: string;
  /** Require a governing preposition; bare "follow-up"/"PR", "no follow-up task exists" and
   *  "the follow-up escape" must not match. Precision over recall. */
  pattern: RegExp;
}

/** One row per phrase shape. Exclude "the": "to the follow-up" usually refers to a known thing,
 *  not a fresh promise (see {@link deferredFollowUpViolations} for false-positive handling). */
export const DEFERRED_FOLLOW_UP_LEXICON: ReadonlyArray<DeferredFollowUpMatcher> = [
  {
    category: "a second PR",
    pattern: /\b(?:in|to|as|via|for)\s+(?:a|another)\s+(?:second|later|next)\s+(?:PR|pull request)\b/i,
  },
  {
    category: "a follow-up",
    pattern: /\b(?:in|to|as|via)\s+(?:a|another)\s+follow-?up\b/i,
  },
];

/** Presence of an id-shaped token, including sub-shards like W1-T12a; unlike {@link citesTaskId},
 *  this does not verify a specific id and needs no tighter non-alnum boundary. */
export const FILED_TASK_ID_IN_TEXT_RE = /\bW\d+-T\d+[a-z]?\b/;

/** Sentence around `text[index]`, bounded by punctuation/paragraph breaks, whitespace collapsed.
 *  Slice around the hit to avoid anchoring on an unrelated period elsewhere in the rationale. */
export function sentenceAround(text: string, index: number): string {
  const before = text.slice(0, index);
  const after = text.slice(index);
  const startBoundary = Math.max(before.lastIndexOf(". "), before.lastIndexOf(".\n"), before.lastIndexOf("\n\n"));
  const start = startBoundary === -1 ? 0 : startBoundary + 1;
  const endMatch = /[.!?](?:\s|$)/.exec(after);
  const end = endMatch ? index + endMatch.index + 1 : text.length;
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

/** Match title/rationale/note against {@link DEFERRED_FOLLOW_UP_LEXICON}. An id-shaped token in
 *  the SAME sentence silences it; otherwise quote that sentence so the author can file or reword.
 *  Deduplicate by sentence text. Always WARN-only; see the section's precision limitation. */
export function deferredFollowUpViolations(task: Task): LintViolation[] {
  const text = [task.title, task.rationale, task.note].filter(Boolean).join("\n\n");
  if (!text.trim()) return [];
  const violations: LintViolation[] = [];
  const seen = new Set<string>();
  for (const entry of DEFERRED_FOLLOW_UP_LEXICON) {
    const re = new RegExp(entry.pattern.source, entry.pattern.flags.includes("g") ? entry.pattern.flags : `${entry.pattern.flags}g`);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const sentence = sentenceAround(text, m.index);
      if (FILED_TASK_ID_IN_TEXT_RE.test(sentence)) continue; // cites an id — complete and silent
      if (seen.has(sentence)) continue;
      seen.add(sentence);
      violations.push({
        check: "deferred-follow-up",
        severity: "warn",
        message:
          `task ${task.id}'s text defers work to ${entry.category} without naming a filed id in the ` +
          `same sentence, so the deferred half is owned by nobody once this merges. Sentence: ` +
          `"${sentence}"\nMint a task id for the deferred work and name it in this sentence, or ` +
          "reword it to state the excluded scope as a decision rather than a promise. This is " +
          "REPORT-ONLY, permanently: it never blocks dispatch or a filing, on any input.",
      });
    }
  }
  return violations;
}

// ── DUPLICATE-CLOSURE AT KNOWLEDGE INTAKE (W1-T420, narrowed W1-T2486) ───────
// Shared pure `bestNearDuplicate`, injected corpora and measured cutoffs. Title similarity is
// permanently advisory (siblings score high); only unanswered near-certain matches block.
// Learning duplicates block but are unwired: Task carries no learning fact/id. Answerable (W1-T365).
// Why: docs/forensics/task-linter.md#duplicate-closure (W1-T420, W1-T2486, W1-T403/W1-T1062).

/** Open-PR slug shingle width: k=3 missed a measured duplicate pair; k=1 had 10x false positives.
 *  At k=2 the missed pair sits exactly on the cutoff. Keep learnings' {@link DEFAULT_SHINGLE_K}.
 *  Why: docs/forensics/task-linter.md#duplicate_slug_shingle_k. */
export const DUPLICATE_SLUG_SHINGLE_K = 2;

/** A plan shard path's `<id>` and filename `<slug>`, as a corpus entry whose `text` is the SLUG.
 *  `undefined` for any path that is not a `plan/tasks.d/<id>-<slug>.yaml` shard — a PR's changed-
 *  file list carries every kind of path, and only shard additions belong in the corpus. PURE. */
export function shardSlugFromPath(path: string): DuplicateCorpusEntry | undefined {
  const m = /(?:^|\/)tasks\.d\/(W1-T\d+[a-z]?)-(.+)\.ya?ml$/.exec(path.trim());
  return m ? { id: m[1], text: m[2] } : undefined;
}

/** Slug corpus from caller-supplied changed paths; first path per id wins. Never join title:
 *  long title prose dilutes slug signal to roughly a quarter on the measured duplicate pairs. */
export function planShardSlugCorpus(paths: readonly string[]): DuplicateCorpusEntry[] {
  const byId = new Map<string, DuplicateCorpusEntry>();
  for (const path of paths) {
    const entry = shardSlugFromPath(path);
    if (entry && !byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

/** Caller corpus: absent/empty stays silent. Since W1-T1076, live `text` is the added shard's
 *  filename slug ({@link planShardSlugCorpus}); legacy title callers retain W1-T420 behaviour. */
export type OpenTaskTitleCorpus = readonly DuplicateCorpusEntry[];

/** ADVISORY, never blocking: this task scores >= cutoff against some OTHER entry in the supplied
 *  corpus. Absent `opts.openTaskTitles` ⇒ silent. It scores `opts.duplicateSlug` at
 *  `opts.duplicateShingleK` when the caller supplies them, and otherwise falls back byte for byte
 *  to W1-T420's title-at-{@link DEFAULT_SHINGLE_K} behaviour. */
export function duplicateTitleViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const corpus = opts.openTaskTitles;
  if (!corpus || corpus.length === 0) return [];
  const cutoff = opts.duplicateTitleCutoff ?? DEFAULT_DUPLICATE_CUTOFF;
  // THE SLUG WHEN THERE IS ONE, THE TITLE OTHERWISE — never the two joined; {@link
  // planShardSlugCorpus} carries the measurement that rules the join out.
  const scored = opts.duplicateSlug?.trim();
  const candidateText = scored && scored.length > 0 ? scored : task.title;
  const k = opts.duplicateShingleK ?? DEFAULT_SHINGLE_K;
  const match = bestNearDuplicate({ id: task.id, text: candidateText }, corpus, { k });
  if (!match || match.score < cutoff) return [];
  return [
    {
      check: "duplicate-title",
      severity: "warn",
      message:
        `task ${task.id} scores ${match.score.toFixed(2)} (>= cutoff ${cutoff}, k=${k}) against ` +
        `${match.id} — possible duplicate of ${match.id}. This is ADVISORY, never blocking: sibling ` +
        "tasks in the same arc legitimately score high. TWO ANSWERS BOTH CLEAR IT, and both are " +
        `additive: CITE ${match.id} (name it in plan_refs and say what it already covers), or SAY ` +
        `WHY IT DIFFERS in the rationale. Never answer this by deleting a proof, narrowing files:, ` +
        "or removing any other evidence — this check asks for a citation, never for less work.",
    },
  ];
}

// ── DUPLICATE SURFACE (W1-T2676) ─────────────────────────────────────────────
//
// 2026-09-01: W1-T2589's four files were a subset of W1-T2581's seven; both dispatchable, lint
// silent. Different titles hid duplicate work. Compare files: to expose potential PR conflicts.

/** A candidate this task's `files:` is compared against; `merged` is external credit from status.ts. */
export interface DuplicateSurfaceCorpusEntry {
  id: string;
  files?: readonly string[];
  status?: string;
  merged?: boolean;
}

/** Statuses that are NOT live work; reporting history as a duplicate would flag follow-ups. */
const DUPLICATE_SURFACE_INERT_STATUSES: ReadonlySet<string> = new Set(["merged", "done", "blocked"]);

function duplicateSurfaceEntryIsInert(
  entry: { id: string; status?: string; merged?: boolean },
  mergedTaskIds: ReadonlySet<string> | undefined,
): boolean {
  return (
    entry.merged === true ||
    mergedTaskIds?.has(entry.id) === true ||
    (entry.status !== undefined && DUPLICATE_SURFACE_INERT_STATUSES.has(entry.status))
  );
}

/** Minimum overlap, not task size: subset alone flags legitimate single-module concerns.
 *  Falsifier: "a pair whose overlap is a single shared module with different concerns is not
 *  reported"; observed duplicate was 4-of-7. Do not add a task.files.length guard: it cannot see
 *  the smaller OTHER shard, and the falsifier matrix found mutually masking redundant guards. */
export const DUPLICATE_SURFACE_MIN_FILES = 2;

/** Normalised, de-duplicated `files:` set. Paths are compared as written after trimming, because
 *  `files:` is repo-relative by construction everywhere the linter reads it. */
function surfaceOf(files: readonly string[] | undefined): string[] {
  return [...new Set((files ?? []).map((f) => f.trim()).filter(Boolean))].sort();
}

/**
 * ADVISORY, never blocking: this task's `files:` is a subset of (or identical to) another live
 * shard's, so both declare one surface and both sit dispatch-eligible.
 *
 * WARN AND NOT BLOCK, DELIBERATELY: legitimate overlaps exist (a wiring task and the module it
 * wires, a filing and its amendment), so this names the pair and leaves the ruling to a human --
 * the disposition `scope_violation` already takes for review-ratified widenings. Silent absent
 * `opts.openTaskSurfaces`, and for a task that is not itself live.
 */
export function duplicateSurfaceViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const corpus = opts.openTaskSurfaces;
  if (!corpus || corpus.length === 0) return [];
  if (duplicateSurfaceEntryIsInert(task, opts.mergedTaskIds)) return [];

  const mine = surfaceOf(task.files);
  if (mine.length === 0) return [];
  const mineSet = new Set(mine);

  const out: LintViolation[] = [];
  for (const other of corpus) {
    if (other.id === task.id) continue;
    if (duplicateSurfaceEntryIsInert(other, opts.mergedTaskIds)) continue;
    const theirs = surfaceOf(other.files);
    if (theirs.length === 0) continue;
    const theirSet = new Set(theirs);
    // Subset in EITHER direction: the observed case was the smaller shard filed second, but
    // nothing makes that the only order, and a check that only looked one way would miss it.
    const mineInTheirs = mine.every((f) => theirSet.has(f));
    const theirsInMine = theirs.every((f) => mineSet.has(f));
    if (!mineInTheirs && !theirsInMine) continue;
    const shared = mine.filter((f) => theirSet.has(f));
    if (shared.length < DUPLICATE_SURFACE_MIN_FILES) continue;
    const relation = mine.length === theirs.length ? "the same files as" : mineInTheirs ? "a subset of" : "a superset of";
    out.push({
      check: "duplicate-surface",
      severity: "warn",
      message:
        `task ${task.id} declares ${relation} ${other.id}: ${shared.length} shared file(s) — ` +
        `${shared.join(", ")}. Both are live, so both are dispatch-eligible and the fleet can build ` +
        `this surface twice; two workers editing the same files produce CONFLICTING PRs, not merely ` +
        `redundant ones. This is ADVISORY, never blocking, because legitimate overlaps exist (a ` +
        `wiring task and the module it wires, a filing and its amendment). TO CLEAR IT: retire ` +
        `whichever shard the other supersedes, or cite ${other.id} in plan_refs and say in the ` +
        `rationale what this task does that ${other.id} does not. Never by narrowing files: — that ` +
        `hides the overlap instead of ruling on it, and leaves the dispatcher just as blind.`,
    });
  }
  return out;
}

/** The near-identity cutoff for {@link unansweredDuplicateTitleViolations}'s BLOCKING arm. It sits
 *  far above {@link DEFAULT_DUPLICATE_CUTOFF}, above that constant's measured sibling ceiling, and
 *  above its reworded-near-duplicate band, so this arm catches only a near-VERBATIM restatement —
 *  never a paraphrase or a legitimate sibling. Raising the stakes to `block` therefore costs no
 *  false refusal against either measured population. NOT a change to {@link
 *  DEFAULT_DUPLICATE_CUTOFF} or to the scorer knowledge-dedup.ts owns: a separate, higher bar for a
 *  separate, narrower arm. */
export const NEAR_IDENTITY_DUPLICATE_CUTOFF = 0.9;

/** A near-duplicate corpus entry carrying what a plain {@link OpenTaskTitleCorpus} entry cannot
 *  answer: did the OTHER shard already clear this pair from its side? `Task` carries no
 *  `plan_refs` field, so a caller assembles this the way `opts.duplicateSlug` already threads slug
 *  data `Task` lacks. Both fields are optional and independently checked. */
export interface DuplicateAnswerCorpusEntry extends DuplicateCorpusEntry {
  /** This candidate's own `plan_refs` list, verbatim. Cleared when it contains the OTHER task's
   *  id exactly (an exact-string check — plan_refs is a flat list of citations, not prose). */
  planRefs?: readonly string[];
  /** This candidate's own `rationale` prose. Cleared when it NAMES the other task's id — the
   *  deterministic proxy for "says why it differs". A linter cannot grade whether prose correctly
   *  explains a difference; it can tell whether the id is named at all. */
  rationale?: string;
}

/** True iff `id` is named in `refs` by exact-string membership, or mentioned in `text` by a
 *  delimiter-bounded, case-insensitive match. The delimiter matters: `W1-T25` must never match a
 *  mention of `W1-T250`. Either surface clearing is enough; both directions of the citation check
 *  share this predicate. */
export function citesTaskId(refs: readonly string[] | undefined, text: string | undefined, id: string): boolean {
  if (refs?.includes(id)) return true;
  if (!text) return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^A-Za-z0-9-])${escaped}(?:$|[^A-Za-z0-9-])`, "i").test(text);
}

/** BLOCKING, the narrow arm: this task scores >= {@link NEAR_IDENTITY_DUPLICATE_CUTOFF} against
 *  some OTHER entry in `opts.openTaskRecords`, AND neither shard has answered — this task does not
 *  cite the match (in `opts.taskPlanRefs` or its own `task.rationale`) and the matched entry does
 *  not cite this task back. Either citation, from either side, clears it, so a legitimate sibling
 *  pair is untouched; absent `opts.openTaskRecords` it is silent. NEVER answered by narrowing
 *  `files:` or deleting a proof, since it reads only the citation surfaces. Why: W1-T2486. */
export function unansweredDuplicateTitleViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const corpus = opts.openTaskRecords;
  if (!corpus || corpus.length === 0) return [];
  const cutoff = opts.nearIdentityCutoff ?? NEAR_IDENTITY_DUPLICATE_CUTOFF;
  const scored = opts.duplicateSlug?.trim();
  const candidateText = scored && scored.length > 0 ? scored : task.title;
  const k = opts.duplicateShingleK ?? DEFAULT_SHINGLE_K;
  const match = bestNearDuplicate({ id: task.id, text: candidateText }, corpus, { k });
  if (!match || match.score < cutoff) return [];
  const matchEntry = corpus.find((e) => e.id === match.id);
  const thisCites = citesTaskId(opts.taskPlanRefs, task.rationale, match.id);
  const otherCites = citesTaskId(matchEntry?.planRefs, matchEntry?.rationale, task.id);
  if (thisCites || otherCites) return [];
  return [
    {
      check: "duplicate-title",
      severity: "block",
      message:
        `task ${task.id} scores ${match.score.toFixed(2)} (>= near-identity cutoff ${cutoff}, k=${k}) ` +
        `against ${match.id} and NEITHER shard cites the other — an UNANSWERED near-certain match, ` +
        `refused rather than merely flagged. TWO ANSWERS BOTH CLEAR THIS, and both are additive: CITE ` +
        `${match.id} (name it in plan_refs and say what it already covers), or SAY WHY IT DIFFERS in ` +
        `the rationale. Never answer this by deleting a proof, narrowing files:, or removing any other ` +
        "evidence — this check asks for a citation, never for less work.",
    },
  ];
}

/** A stated distinction naming the SAME id `bestNearDuplicate` matched — the W1-T365 exemption
 *  shape: an answerable refusal, cleared by the author explaining the difference. */
export interface DuplicateLearningDistinction {
  /** Must equal the matched entry's id for the exemption to apply. */
  existingId: string;
  /** Non-empty prose explaining how the new entry differs. */
  statement: string;
}

/** BLOCKING: a NEW active learning entry's `fact` scores >= cutoff against an entry already in the
 *  ACTIVE corpus. Clears when no match reaches cutoff, or when `distinction` names the matched id
 *  with a non-empty statement. Corpus and candidate arrive by parameter, so a real
 *  `learnings/*.yaml` read and a test fixture behave identically. */
export function learningDuplicateViolation(
  candidate: DuplicateCorpusEntry,
  activeCorpus: readonly DuplicateCorpusEntry[],
  opts: { cutoff?: number; distinction?: DuplicateLearningDistinction } = {},
): LintViolation | undefined {
  const cutoff = opts.cutoff ?? DEFAULT_DUPLICATE_CUTOFF;
  const match = bestNearDuplicate(candidate, activeCorpus);
  if (!match || match.score < cutoff) return undefined;
  const distinction = opts.distinction;
  if (distinction && distinction.existingId === match.id && distinction.statement.trim()) {
    return undefined; // answerable exemption: the author named the match and stated the difference
  }
  return {
    check: "duplicate-learning",
    severity: "block",
    message:
      `possible duplicate of ${match.id} (score ${match.score.toFixed(2)} >= cutoff ${cutoff}) — ` +
      `state the distinction from ${match.id} in the PR body to clear this, or drop the new entry.`,
  };
}

// ── Aggregator ────────────────────────────────────────────────────────────────

/** W1-T17982: a React component is reached by rendering it, `<WorldDrive`. A type argument (`useRef<Car`) is not a render,
 *  so nothing word-like may stand before the bracket. */
const JSX_OPENING = /(?:^|[^\w$])<([A-Z][\w$]*)/;

/** CALL-SITE — the code is REACHED, not merely that it exists. NO EXISTING GATE CATCHES IT:
 *  `lint-plan` never opens src/, `tsc` is satisfied because a TEST is an importer,
 *  `coverage-ratchet` because a unit test covers 100% of it, and the reviewer runs those same tests.
 *  Every gate asks whether the code WORKS; none asks whether anything CALLS it. THE RULE: a task
 *  that will CREATE a src/ module or ADD an export to an existing one must carry a criterion
 *  proving a CALL SITE in a DIFFERENT src/ file.
 *  CALL vs MENTION, AND THE EXACT LIMIT: a pattern without the open paren passes on a COMMENT,
 *  which is how one proof exited 0 against entirely unbuilt work. This enforces THE SHAPE OF THE
 *  PROOF, which is mechanically decidable, and cannot verify the eventual hit is code.
 *  Why: docs/forensics/task-linter.md#callsiteviolations (impl-DO, recon-DL, W1-T267, PR #1066). */
export function callSiteViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  // NO PREDICATE ⇒ NO OPINION. Whether a module already exists, or whether an export line is new,
  // is the caller's to answer; a wrong guess here would flag every task that merely EDITS a module.
  if (!opts.moduleExists) return [];
  const taskRepoName = task.repo?.split("/").at(-1)?.replace(/\.git$/i, "").toLowerCase();
  if (opts.localRepoName && taskRepoName && taskRepoName !== opts.localRepoName.toLowerCase()) return [];
  const severity: LintSeverity = opts.callSite ?? "warn";
  const declaredSrc = (task.files ?? []).filter((f) => f.startsWith("src/") && (f.endsWith(".ts") || f.endsWith(".tsx")) && !f.includes("*"));
  const declaredSrcSet = new Set(declaredSrc);
  const created = declaredSrc.filter((f) => !opts.moduleExists!(f));
  const addedExports = (opts.addedExports ?? []).filter(
    (e) => declaredSrcSet.has(e.path) && !created.includes(e.path) && opts.moduleExists!(e.path),
  );
  if (created.length === 0 && addedExports.length === 0) return [];

  const parsedGrepCallProof = (c: AcceptanceCriterion): { pattern: string; path: string } | undefined => {
    const parsed = parseWhitelistedProof(c.proof);
    if (!parsed || parsed.kind !== "grep") return undefined;
    const m = /^grep:\s*(.+?)\s+in\s+(\S+)\s*$/i.exec(String(c.proof).trim());
    if (!m) return undefined;
    const [, pattern, path] = m;
    // A CALL, not a mention: the pattern must demand an invocation, or in a .tsx file a rendered component…
    if (!pattern.includes("(") && !(path.endsWith(".tsx") && JSX_OPENING.test(pattern))) return undefined;
    // …in a src/ file, not a test. Tests prove behavior; they do not prove production reachability.
    if (!path.startsWith("src/") || (!path.endsWith(".ts") && !path.endsWith(".tsx")) || path.includes("*")) return undefined;
    return { pattern, path };
  };
  const proofs = (task.acceptance ?? []).map(parsedGrepCallProof).filter((p): p is { pattern: string; path: string } => !!p);
  // W1-T9307: a caller the tree does not hold is not a call site — only an existing src file counts.
  const heldProofs = proofs.filter((p) => opts.moduleExists!(p.path));
  const createdCovered = created.length === 0 || heldProofs.some((p) => !created.includes(p.path));
  const missingExports = addedExports.filter(
    (e) => !heldProofs.some((p) => p.path !== e.path &&
      (p.pattern.includes(`${e.symbol}(`) || (p.path.endsWith(".tsx") && JSX_OPENING.exec(p.pattern)?.[1] === e.symbol))),
  );

  if (createdCovered && missingExports.length === 0) return [];
  const subjects = [
    ...created.map((path) => `new module ${path}`),
    ...missingExports.map((e) => `new exported value ${e.symbol} in ${e.path}`),
  ];
  const rejectedTestProofs = (task.acceptance ?? [])
    .map((c) => /^grep:\s*(.+?)\s+in\s+(\S+)\s*$/i.exec(String(c.proof).trim())?.[2])
    .filter((path): path is string => !!path && path.startsWith("test/"));
  const testNote = rejectedTestProofs.length > 0 ? ` Test proofs do not count as call sites: ${rejectedTestProofs.join(", ")}.` : "";
  return [
    {
      check: "call-site",
      severity,
      message:
        `task ${task.id} adds ${subjects.join(", ")} but no acceptance criterion proves a CALL SITE ` +
        `for it. Add one of the form: grep: <symbol>( in <the file that calls it> — the open paren is ` +
        `required (a bare symbol name passes on a comment), or grep: <Component in <the .tsx file that renders it>, and the path must be a different src/ ` +
        `file that EXISTS in the tree today; never invent a caller file or add one to files:. A task ` +
        `that adds no src module (a recon or docs task) removes the src path from files: and drops ` +
        `the claim.${testNote} WHAT "UNREACHED" MEANS HERE, because the word names three different sets and a ` +
        `count without its definition is unusable: MEASURED across src/ at 167c6844, ZERO modules ` +
        `have no importer at all, THREE have only TEST importers, and 77 of 2081 exported values ` +
        `are referenced nowhere outside their own file (43 of those are SCREAMING_CASE constants). ` +
        `This check targets the second set — a new module reached only by its own tests. Quote a ` +
        `definition with any number you carry from here, and re-measure rather than citing these.`,
    },
  ];
}

/**
 * W1-T3814 — plan-only filings may not introduce substantive authoring diagnostics and still
 * auto-merge. These three checks are intentionally WARN in the whole-plan and implementation
 * paths: existing backlog carries measured findings, and a global severity flip would strand it.
 * The caller supplies base diagnostics so this pure adapter promotes only NEW findings (or any
 * finding on a newly added shard). Inherited findings stay visible; an absent base fails closed.
 */
export const PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS: ReadonlySet<LintCheck> = new Set([
  "shared-proof",
  "call-site",
  "proof-scope",
  "shard-shape",
  "proof-grep-already-true",
  "proof-test-only-discrimination",
  "invariant-unguarded",
  "guards-only",
  "rule-suite-precheck-scope",
]);

/** W1-T4700 (#7608): verify in the enum, a known repo, criteria unless human. WARN; promoted above when introduced. */
export function shardShapeViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const verify: unknown = task.verify;
  const defects: string[] = [];
  if (verify !== "auto" && verify !== "human") defects.push(`verify must be "auto" or "human", got ${JSON.stringify(verify)}`);
  if (opts.knownRepos && !opts.knownRepos.has(task.repo)) {
    defects.push(`repo ${JSON.stringify(task.repo)} is not a repository the plan knows (${[...opts.knownRepos].sort().join(", ")})`);
  }
  if (task.type === "implement" && verify !== "human" && (task.acceptance ?? []).length === 0) {
    defects.push("an implement task not at verify: human needs at least one acceptance criterion");
  }
  return defects.map((d) => ({ check: "shard-shape", severity: "warn", message: `task ${task.id}: ${d}` }));
}

export function promoteIntroducedPlanOnlyDiagnostics(
  head: readonly LintViolation[],
  base: readonly LintViolation[] | undefined,
  newlyAdded: boolean,
): LintViolation[] {
  const baseDiagnostics = new Set((base ?? []).map((violation) => `${violation.check}\u0000${violation.message}`));
  return head.map((violation) => {
    if (!PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS.has(violation.check)) return violation;
    const signature = `${violation.check}\u0000${violation.message}`;
    if (!newlyAdded && base !== undefined && baseDiagnostics.has(signature)) return violation;
    return {
      ...violation,
      severity: "block",
      message: `${violation.message} — introduced by this plan-only shard; resolve it before filing (W1-T3814)`,
    };
  });
}

/** MONOLITH-FILING — one storage convention for new tasks. PR #1060 redirected `rmd triage` to
 *  propose a new task as its own shard, but that is ONLY A PROMPT INSTRUCTION TO AN LLM:
 *  `decideTriage` filters `!f.startsWith("plan/")`, so a shard passes and so does a monolith append.
 *  THIS IS NOT A SIZE EMERGENCY, and the old framing should not be repeated: the reason to enforce
 *  it is CONSISTENCY. ID SETS, NEVER DIFF LINES: a reformat, rename or whitespace change leaves the
 *  id set untouched, and keying on the base's MONOLITH blob catches the REVERSE migration too.
 *  REQUIRES `--base`: "new" has no meaning without one, so this check is silent in whole-plan mode
 *  — said out loud, rather than letting a check that cannot run look like one that passed. */
export function monolithFilingViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  if (!opts.newMonolithIds?.has(task.id)) return [];
  const severity: LintSeverity = opts.monolithFiling ?? "block";
  return [
    {
      check: "monolith-filing",
      severity,
      message:
        `task ${task.id} is NEW and was filed into plan/tasks.yaml. New tasks belong in their own ` +
        `shard: create plan/tasks.d/${task.id}-<kebab-slug>.yaml holding a single-element YAML list ` +
        `and remove the entry from the monolith. One task per file is the convention every new ` +
        `filing has followed since PR #1060, and it is what keeps two concurrent filings from ` +
        `colliding at end-of-file.`,
    },
  ];
}

/** W1-T9292 — THE SHAPE OF A MINTED TASK ID: a prefix, `-T`, digits and an optional single letter (W1-T12e and
 *  W1-T1B are real). The same shape `HAND_WORKTREE_TASK_ID_RE` (hand-worktree.ts) names; `materializeDraftTaskIds`
 *  (inbox.ts) refuses a fragment declaring anything else, and {@link unmintedTaskIdViolations} lints it. */
export const MINTED_TASK_ID_RE = /^[A-Z][A-Z0-9]*-T[0-9]+[A-Za-z]?$/;

/**
 * W1-T9292 — AN UNMINTED ID NEVER LANDS IN THE PLAN. `rmd approve` landed NEW-1A and NEW-1B (#11378) and NEW-1a and
 * NEW-1b (#11402) on main, and no lint checked an id's shape: every reservation, ownership check and id-shaped reader
 * skips such a task rather than reporting it. BLOCK when the diff adds the task ({@link LintOpts.addedTaskIds});
 * WARN otherwise, so the shards already on main stay visible without reddening main or an unrelated PR.
 * `lint-plan` without `--base` passes an empty set, so it WARNS for every unminted id.
 */
export function unmintedTaskIdViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  // NO SET ⇒ NO OPINION: only `lint-plan` knows which ids a diff adds, and a fragment still being drafted carries
  // NEW-<n> placeholders by design, so every other caller (dispatch, the draft relint, fixtures) stays silent.
  if (!opts.addedTaskIds) return [];
  const id = String(task.id);
  if (MINTED_TASK_ID_RE.test(id)) return [];
  const added = opts.addedTaskIds.has(id);
  return [
    {
      check: "unminted-task-id",
      severity: added ? "block" : "warn",
      message:
        `task id ${JSON.stringify(id)} is not a minted task id (expected ${MINTED_TASK_ID_RE.source}, e.g. W1-T123). ` +
        (added
          ? "This diff adds it: mint and reserve a real id (`rmd next-task-id`) and rename the shard and every depends_on reference to it."
          : "No diff being linted adds it (it is on the base, or there is no base), so this only warns; renumbering or retiring it is its own change."),
    },
  ];
}

/**
 * W1-T14343 — THE PUBLIC CATALOG TAKES NO NEW TASK RECORD. A new task is filed in the plan destination; this blocks a
 * record the caller found new to the public catalog ({@link LintOpts.newPublicTaskRecordIds}). Pure: the row, the
 * origin and the history are read by the caller. The message names the verbs that file it, never a repository.
 */
export function newPublicTaskRecordViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const newIds = opts.newPublicTaskRecordIds;
  if (newIds === undefined || !newIds.has(String(task.id))) return [];
  return [{
    check: "new-public-task-record",
    severity: "block",
    message:
      `${String(task.id)} is a new task record, and this catalog takes none (plan/policy.yaml catalog.newTasks is closed). ` +
      "File it in the plan destination: `rmd plan-destination task` names the repository and checkout that take a new task, " +
      "`rmd next-task-id --branch <filing branch>` reserves its id there, and this record leaves this pull request. " +
      "An edit to an existing record, or a restore of an id this catalog's history holds, is not refused.",
  }];
}

export interface LintOpts {
  /** W1-T11746 — require a new/changed implementation task's design to declare `INVARIANT <slug>:` lines
   *  or `NO-INVARIANTS: <reason>`, with each slug mapped to its own `invariant:<slug>` acceptance claim.
   *  Set only by the changed-task (`lint-plan --base`) pass; absent ⇒ {@link invariantSlugViolations} is
   *  silent, so the whole-plan pass and dispatch never refuse the historical population. */
  requireDesignInvariantDeclaration?: boolean;
  /** Resolved repository name of this checkout; when known, call-site analysis skips tasks
   *  targeting a different repository because their source tree is not present here. */
  localRepoName?: string;
  /** Resolved owner of the task's repository; absent retains the parser's legacy core default. */
  taskRepoOwner?: string;
  /** The task's resolved mount turn-budget — only needed to opt INTO budget-sanity. */
  mountMaxTurns?: number;
  /** The observed class mean, from a real Calibration row — never hardcoded. */
  calibration?: ClassCalibration;
  /** Observed per-class dollar spend for budget_usd calibration. Absent means no opinion. */
  declaredBudgetCalibration?: DeclaredBudgetCalibrationByClass;
  /** Severity for {@link proofDialectViolations}. Default "block", and since impl-AK every call
   *  site takes it: a proof that cannot execute is refused before a worker spawns. */
  proofDialect?: LintSeverity;
  /** Does this repo-relative path already exist? Supplied by the caller because the linter is pure.
   *  Absent ⇒ {@link callSiteViolations} is silent. */
  moduleExists?: (repoRelPath: string) => boolean;
  /** Exports added by this diff to existing src modules. Supplied only by callers holding diff
   *  facts; absent means the call-site check falls back to the older new-module trigger. */
  addedExports?: readonly AddedExport[];
  /** Severity for {@link callSiteViolations}. Default "warn" — see the report's retrofit count. */
  callSite?: LintSeverity;
  /** Severity for {@link proofResolvabilityViolations}. Default "block", but the pre-dispatch site
   *  DELIBERATELY passes "warn": a queued task's proof legitimately forward-references the test its
   *  own PR will create, and pre-dispatch cannot tell that from a dead reference. */
  proofResolvability?: LintSeverity;
  /** Injected merge-state context for {@link postMergeAmendmentViolations}; see {@link
   *  PostMergeAmendmentContext} for why it arrives by injection. Absent ⇒ the check is skipped. */
  postMergeAmendment?: PostMergeAmendmentContext;
  /** Injected base-ref context for {@link blockedDispositionViolations}. Absent ⇒ silent: the
   *  whole-plan pass must never refuse the standing population of already-blocked tasks. */
  blockedDisposition?: BlockedDispositionContext;
  /** Diff-scoped base-ref state for {@link sizingViolation}'s risk:high `band_meaning` obligation;
   *  see {@link RiskTransitionContext}. Absent ⇒ an undeclared `band_meaning` stays silent. */
  riskTransition?: RiskTransitionContext;
  /** Ids present in THIS branch's `plan/tasks.yaml` and absent from the base ref's monolith.
   *  Supplied only in `--base` mode; undefined ⇒ {@link monolithFilingViolations} is silent. */
  newMonolithIds?: ReadonlySet<string>;
  /** W1-T9292 — ids this diff ADDS to the plan (absent at the base ref), for {@link unmintedTaskIdViolations}: an
   *  unminted id in the set BLOCKS, any other unminted id WARNS. Supplied only by `lint-plan` (empty without a base);
   *  absent ⇒ that check is silent. */
  addedTaskIds?: ReadonlySet<string>;
  /** W1-T14343 — ids this diff adds that the public catalog's history never held, while that catalog's committed row
   *  (`catalog.newTasks` in plan/policy.yaml) is closed. Supplied only by `lint-plan --base` for a checkout whose origin
   *  is the catalog's repository (src/cli/commands/lint-plan.ts); absent ⇒ {@link newPublicTaskRecordViolations} is silent. */
  newPublicTaskRecordIds?: ReadonlySet<string>;
  /** Severity for {@link monolithFilingViolations}. Default "block" — retrofit cost is zero. */
  monolithFiling?: LintSeverity;
  /** Severity for {@link proofScopeViolations}. Default "warn" — see that check's section comment
   *  for the measured retrofit count driving the default. */
  proofScope?: LintSeverity;
  /** Severity for {@link proofSelfPathViolations}. Default "warn" — the engine-wide default, so the
   *  32 shards already carrying this shape are not refused at dispatch overnight. The changed-tasks
   *  pass (`lint-plan --base`) sets this to "block" so a newly filed or edited shard is refused. */
  proofSelfPath?: LintSeverity;
  /** W1-T3730 — is THIS diff a filing (plan-only) rather than a build? Supplied only by
   *  `lint-plan --base`, the one caller holding the diff; absent ⇒ {@link
   *  proofUnitTestUnresolvableViolations} behaves exactly as it did before this field existed, so
   *  the whole-plan pass and pre-dispatch are untouched. Derived from `planOnlyDiff` (review.ts),
   *  the SAME predicate Standing rule 15 uses to tell a filing from a build — never a second
   *  notion of it, which could disagree with rule 15 about what a filing is. */
  planOnlyFiling?: boolean;
  creditedBuild?: boolean;
  /** W1-T2835 — did this repo-relative path exist at the BASE ref? The base-tree counterpart of
   *  {@link LintOpts.moduleExists}, and the only way the base fact reaches this pure module: the
   *  linter never reads disk and never shells git. ABSENT ⇒ {@link proofBaseDiscriminationViolations}
   *  AND {@link proofUnitTestBaseWrapperViolations} (W1-T3651, its BLOCK-severity title-form sibling)
   *  are both SILENT, the same contract `blockedDisposition` and `newMonolithIds` already follow, and
   *  for the same reason — a whole-plan run has no base and must not report the standing population. */
  pathExistsAtBase?: (repoRelPath: string) => boolean;
  /** W1-T3748 — the diff's changed-file list, for {@link creditedFileCoverageViolations}. Supplied
   *  only by the one caller holding a real diff; absent ⇒ that check is silent. */
  creditedDiffFiles?: readonly string[];
  /** Severity for {@link proofBaseDiscriminationViolations}. Default "warn", and NO call site wires
   *  "block": path-presence at base is a HEURISTIC for "the proof passes at base", so a repair whose
   *  target test is RED at base discriminates correctly and a blocking arm would refuse it wrongly. */
  proofBaseDiscrimination?: LintSeverity;
  baseAcceptance?: AcceptanceCriterion[];
  /** The reviewer's OWN `resolveNameFilteredCandidates` (review.ts), bound to a real checkout, so
   *  lint and review cannot disagree. Absent ⇒ {@link proofNameResolutionViolations}, {@link
   *  proofUnitTestUnresolvableViolations} (W1-T3639, the block-severity sibling that also
   *  requires the task's `files:` to name a test/ path), and {@link
   *  proofUnitTestBaseWrapperViolations} (W1-T3651, which also needs {@link
   *  LintOpts.pathExistsAtBase}) are all silent. */
  resolveNameFilteredCandidates?: (rawName: string) => NameFilterResolution;
  /** Other OPEN tasks' corpus entries for {@link duplicateTitleViolations} to compare this task
   *  against. Supplied by the caller, never fetched. Absent or empty ⇒ silent. */
  openTaskTitles?: OpenTaskTitleCorpus;
  /** Jaccard cutoff for {@link duplicateTitleViolations}. Default {@link DEFAULT_DUPLICATE_CUTOFF}.
   *  The check is WARN-only regardless of it, and has no severity override. */
  duplicateTitleCutoff?: number;
  /** THIS task's own shard filename slug, for {@link duplicateTitleViolations} to score instead of
   *  the title; supplied by the caller without reading disk.
   *  Absent or blank ⇒ the title is scored. {@link sizingViolation} falls back to the task path. */
  duplicateSlug?: string;
  /** Shingle width for {@link duplicateTitleViolations}. The live caller passes {@link
   *  DUPLICATE_SLUG_SHINGLE_K}; absent ⇒ {@link DEFAULT_SHINGLE_K}. */
  duplicateShingleK?: number;
  /** Other shards' declared surfaces, for {@link duplicateSurfaceViolations}. Absent ⇒ silent. */
  openTaskSurfaces?: readonly DuplicateSurfaceCorpusEntry[];
  /** Task ids CREDITED as merged — the GitHub-derived projection (`projectPlan`), NOT a `status:`
   *  field read. A shard that shipped keeps `status: queued` (nothing updates it on merge), so
   *  `status:` alone reports landed work as a live duplicate. Supplied ONLY by
   *  `lintPlanCommand`'s `--base` pass, which already resolves that projection for
   *  `postMergeAmendment.merged` — no new network call, no new git read. Absent everywhere else,
   *  which is deliberate: W1-T367 ruled `rmd lint-plan` stays an OFFLINE, DETERMINISTIC linter,
   *  so the network-free default keeps reading `status:` alone and this only ever narrows. */
  mergedTaskIds?: ReadonlySet<string>;
  /** The richer corpus {@link unansweredDuplicateTitleViolations}'s BLOCKING arm scores against:
   *  each entry carries its own `planRefs`/`rationale`, so the check can tell whether the OTHER
   *  shard already answered. Absent or empty ⇒ silent. */
  openTaskRecords?: readonly DuplicateAnswerCorpusEntry[];
  /** Jaccard cutoff for {@link unansweredDuplicateTitleViolations}. Default {@link
   *  NEAR_IDENTITY_DUPLICATE_CUTOFF}. */
  nearIdentityCutoff?: number;
  /** THIS task's own `plan_refs` list, supplied independently to preserve the existing pure
   *  duplicate-detection call contract even though {@link Task.plan_refs} now survives plan load.
   *  Absent ⇒ only `task.rationale` is checked on this side. */
  taskPlanRefs?: readonly string[];
  /** A `grep:` proof's named path -> that file's text, or `undefined` when the path is not on
   *  disk, for {@link proofGrepUnmatchableViolations}, {@link proofEngineDivergenceViolations},
   *  and {@link unboundCriterionViolations}: one contract for checks that need today's text.
   *  Absent ⇒ those checks are silent. */
  readGrepProofFile?: (repoRelPath: string) => string | undefined;
  /** W1-T3653 — does a `grep:` proof's target resolve to a real blob, a tree, or nothing at all?
   *  Consumed by {@link proofGrepSafetyViolations} through {@link grepProofTargetRefusal}: a
   *  `"file"` verdict accepts the target even when its final segment carries no extension (a
   *  tracked file such as `hooks/pre-push`), while `"directory"`/`"absent"` still refuse, each with
   *  its own sentence. Absent, or `undefined` for a given path, ⇒ the pure has-a-dot heuristic
   *  ({@link GREP_TARGET_EXTENSIONLESS}) decides exactly as before — this module never shells git
   *  itself. */
  grepProofTargetKind?: GrepProofTargetReader;
  /** Recorded unbound-criterion count by path-form unit-test target. Absent ⇒
   *  {@link unboundCriterionViolations} reports warnings only; present ⇒ growth above the recorded
   *  per-file count blocks while at-or-below baseline remains advisory. */
  unboundCriterionBaseline?: UnboundCriterionBaseline;
  machineFilingAdmission?: MachineFilingAdmissionContext;
  /** Repository names a task's `repo:` may carry. Absent ⇒ {@link shardShapeViolations}' repo rule is silent. */
  knownRepos?: ReadonlySet<string>;
  /** The checkout's doctrine sections and resolver. Absent ⇒ {@link doctrineCitationViolations} is silent; lint-plan
   *  supplies it on its changed-tasks pass only, so a new or edited shard is judged and the standing plan is not. */
  doctrineCitations?: DoctrineCitationFacts;
}

/** Lint one task, aggregating every check below. The hard checks — sizing, headless-fitness,
 *  proof-shape, proof-dialect, proof-resolvability, provenance, ruling-verify — always run. Each
 *  injected-predicate check is a no-op absent its own `opts` field: post-merge-amendment,
 *  blocked-disposition, budget-sanity, duplicate-title and its narrow arm, proof-name-resolution,
 *  proof-unit-test-unresolvable.
 *  Dispatch-priority, advisory-routing, deferred-follow-up and blocked-record-unruled always run
 *  with no `opts` field at all, and the last three can never block. */
/** The checks whose SUBJECT is how a task will be verified WHEN IT IS BUILT — the proof families
 *  and the criterion/proof bindings that grade them. They are the only ones {@link
 *  downgradeBuildVerificationForRetired} touches.
 *
 *  Everything NOT in this set stays blocking on a retired record, deliberately: the retirement
 *  DISCIPLINE checks (`blocked-task-disposition`, `blocked-record-unruled`) exist precisely to
 *  police this transition and must keep refusing it, and provenance/rule15/duplicate-title govern
 *  the record as a filed artifact rather than as future work. */
const BUILD_VERIFICATION_CHECKS = new Set<LintCheck>([
  "proof-shape",
  "proof-dialect",
  "proof-resolvability",
  "proof-grep-safety",
  "proof-grep-unmatchable",
  "proof-grep-self-certifying",
  "proof-grep-already-true",
  "proof-grep-comment-only",
  "grep-proof-bare-identifier",
  "proof-engine-divergence",
  "proof-scope",
  "proof-self-path",
  "proof-name-resolution",
  "proof-unit-test-unresolvable",
  "proof-base-discrimination",
  "proof-unit-test-base-wrapper",
  "proof-test-only-discrimination",
  "rule-suite-precheck-scope",
  "shared-proof",
  "unbound-criterion",
]);

/**
 * A RETIRED RECORD IS NOT GRADED ON PROOFS IT WILL NEVER RUN — the build-verification checks above
 * are downgraded to `warn` on a record whose status is non-open AND which names a legal
 * `retirement:` disposition. They are still REPORTED, every one of them; they simply stop deciding
 * the exit code, because `ok` is false only on a blocking violation.
 *
 * WHY, MEASURED: #5718 retires 25 console tasks written before the proof dialect existed. Ten of
 * them carry 66 `proof-dialect` violations between them, every one annotated by the report itself as
 * `pre-existing on base` — and the retirement edit is what drags them into the changed-tasks scope.
 * So the gate refused the cleanup because of debt the cleanup was removing, and the only way to land
 * it was to invent executable proofs for work nobody will ever do. That is not proof discipline; it
 * is the gate holding its own cleanup hostage.
 *
 * WHY NOT THE EXISTING CARVE. W1-T3274's {@link STATUS_FLIP_CARVE_TARGETS} already subtracts a
 * status-flip-only id from `scope`, but deliberately EXCLUDES `blocked` and proves why: carving it
 * removes the id from the changed-tasks loop entirely, so `blockedDispositionViolations` — which
 * fires only on the TRANSITION into `blocked` — never runs and its refusal silently vanishes. This
 * keeps the id in scope for exactly that reason. Nothing is carved; one severity is lowered, and
 * the transition check still runs and still refuses.
 *
 * It also cannot be reached by a flip ALONE: `blockedDispositionViolations` refuses a move into
 * `blocked` that names no disposition, so the very field this predicate requires is the field that
 * check mandates. The two rules now agree instead of being jointly unsatisfiable.
 */
export function downgradeBuildVerificationForRetired(task: Task, violations: LintViolation[]): LintViolation[] {
  const retiring =
    NON_OPEN_FILING_STATUSES.has(task.status) &&
    task.retirement !== undefined &&
    (RETIREMENT_REASONS as readonly string[]).includes(task.retirement);
  if (!retiring) return violations;
  return violations.map((v) =>
    v.severity === "block" && BUILD_VERIFICATION_CHECKS.has(v.check)
      ? { ...v, severity: "warn" as const, message: `${v.message} — DOWNGRADED: this record is retired (${task.retirement}), so it will never be built and this proof will never run` }
      : v,
  );
}

/** #12389 — a shard citing `doctrine/<section>/<page>.md` that neither exists nor is aliased is refused at filing, unless
 *  its own `files:` declares the page: then its build creates it, and the citation is a forward reference. */
export function doctrineCitationViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const facts = opts.doctrineCitations;
  if (!facts) return [];
  const own = new Set(task.files ?? []);
  const missing = unresolvedDoctrineCitations([JSON.stringify(task)], facts.sections, (path) => own.has(path) || facts.resolves(path));
  return missing.map((path) => ({
    check: "doctrine-citation-unresolved",
    severity: "block" as const,
    message:
      `cites ${path}, which is not on disk and not aliased in doctrine/merged-rules.json. Cite a page that exists, or ` +
      `declare it in this shard's files: when its build creates it; the census of doctrine citations turns main red otherwise`,
  }));
}

// ── DESIGN INVARIANTS NEED THEIR OWN ACCEPTANCE PROOF (W1-T11746) ───────────────────────────────
// A compatibility guarantee that lives only in design prose can be broken while every acceptance
// proof stays green (PR #17212). An implementation task declares each guarantee as a design line
// `INVARIANT <slug>: <statement>` (or the single line `NO-INVARIANTS: <reason>`), and each slug must
// map to exactly one acceptance claim `invariant:<slug>` carrying its own non-empty proof. This reads
// only those structured markers — never arbitrary prose, never a keyword count — and only when the
// changed-task pass sets {@link LintOpts.requireDesignInvariantDeclaration}.
export const INVARIANT_DECL_RE = /^[ \t]*INVARIANT[ \t]+([a-z0-9][a-z0-9-]*)[ \t]*:[ \t]*(\S.*)$/m;
export const NO_INVARIANTS_RE = /^[ \t]*NO-INVARIANTS[ \t]*:[ \t]*([^<\s].*)$/m;
export const INVARIANT_CLAIM_RE = /\binvariant:([a-z0-9][a-z0-9-]*)/;

/** The `invariant:<slug>` and `INVARIANT <slug>:` templates in prose are not declarations: a slug is
 *  lower-case alphanumerics and hyphens, and a NO-INVARIANTS reason may not open with a `<` placeholder. */
export function invariantSlugViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  if (opts.requireDesignInvariantDeclaration !== true) return [];
  if (task.type !== "implement") return [];
  const design = task.design ?? "";
  const out: LintViolation[] = [];
  const block = (message: string): void => {
    out.push({ check: "design-invariant-proof", severity: "block", message: `task ${task.id}: ${message}` });
  };
  const declared = [...design.matchAll(new RegExp(INVARIANT_DECL_RE.source, "gm"))].map((m) => m[1]!);
  const noInvariants = [...design.matchAll(new RegExp(NO_INVARIANTS_RE.source, "gm"))];
  if (declared.length === 0 && noInvariants.length === 0) {
    block(
      "design declares neither `INVARIANT <slug>: <statement>` nor `NO-INVARIANTS: <reason>`; inventory the prior " +
        "behavior (output buckets, legacy receipts, defaults, error/unknown paths, public side effects) and declare one form",
    );
  }
  if (declared.length > 0 && noInvariants.length > 0) {
    block("design declares both INVARIANT lines and NO-INVARIANTS; declare exactly one form");
  }
  if (noInvariants.length > 1) block("design carries more than one NO-INVARIANTS line; declare it once");
  const seen = new Set<string>();
  for (const slug of declared) {
    if (seen.has(slug)) block(`invariant slug "${slug}" is declared more than once in the design`);
    seen.add(slug);
  }
  const claimsBySlug = new Map<string, number[]>();
  (task.acceptance ?? []).forEach((criterion, index) => {
    const slugs = [...new Set([...criterion.claim.matchAll(new RegExp(INVARIANT_CLAIM_RE.source, "g"))].map((m) => m[1]!))];
    if (slugs.length > 1) {
      block(`acceptance claim ${index + 1} maps more than one invariant (${slugs.join(", ")}); each slug needs its own claim`);
    }
    for (const slug of slugs) claimsBySlug.set(slug, [...(claimsBySlug.get(slug) ?? []), index]);
  });
  const proofOwner = new Map<string, string>();
  for (const [slug, indexes] of claimsBySlug) {
    if (!seen.has(slug)) {
      block(`acceptance claim invariant:${slug} has no matching \`INVARIANT ${slug}:\` declaration in the design (orphaned)`);
      continue;
    }
    if (indexes.length > 1) {
      block(`invariant "${slug}" is mapped by ${indexes.length} acceptance claims; map it exactly once`);
      continue;
    }
    const proof = (task.acceptance![indexes[0]!]!.proof ?? "").trim();
    if (proof === "") {
      block(`acceptance claim invariant:${slug} has an empty proof`);
      continue;
    }
    const target = opts.taskRepoOwner === undefined ? undefined : { owner: opts.taskRepoOwner, repo: task.repo };
    if (!parseWhitelistedProof(proof, target) && !parseWhitelistedProof(proof, target, opts.grepProofTargetKind)) {
      block(`acceptance claim invariant:${slug} needs an executable proof dialect even when satisfied_by supplies prior credit`);
    }
    const other = proofOwner.get(proof);
    if (other !== undefined) block(`invariants "${other}" and "${slug}" share one proof; each needs its own distinct proof`);
    else proofOwner.set(proof, slug);
  }
  for (const slug of seen) {
    if (!claimsBySlug.has(slug)) block(`invariant "${slug}" has no acceptance claim \`invariant:${slug}\` (missing)`);
  }
  return out;
}

/** W1-T14915 — an `invariant:<slug>` claim proved by a unit test usually passes at the merge base by design, so
 *  proof-discrimination refuses it unless the criterion declares `kind: guard` or carries `satisfied_by`. Three filed
 *  tasks needed a guard amendment after filing (W1-T14876, W1-T14877, W1-T14913). W1-T14817: PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS
 *  promotes it to BLOCK on a new or changed shard, because the warn left six finished builds without a pull request. The kind
 *  is never inferred from the label: the filer says whether the behaviour holds on main or the build creates it.
 *  Runs on the changed-task pass, as {@link invariantSlugViolations} does. */
function unguardedInvariantViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  if (opts.requireDesignInvariantDeclaration !== true) return [];
  const out: LintViolation[] = [];
  // The task's own registered repository, resolved from the suite registry and never from the checkout's origin, so a
  // satellite's suite path (a Console `tests/unit/*.test.tsx` proof) classifies as the test proof the target-aware
  // review executor runs in any clone. Only this warn reads it: every other check sees the options it saw before.
  const target = registeredSuiteTarget(task.repo);
  (task.acceptance ?? []).forEach((criterion, index) => {
    if (!INVARIANT_CLAIM_RE.test(criterion.claim)) return;
    if (criterion.satisfied_by || (criterion as { kind?: unknown }).kind !== undefined) return;
    // Read as the review executor reads it, so a code-span-wrapped `unit test:` proof is a test proof too.
    if (parseWhitelistedProof(criterion.proof ?? "", target)?.kind !== "test") return;
    out.push({
      check: "invariant-unguarded",
      severity: "warn",
      message: `task ${task.id}: acceptance claim ${index + 1} is an invariant proved by a unit test with no kind and no ` +
        "satisfied_by; this invariant probably passes at the merge base by design; declare `kind: guard` or prove it " +
        "with a grep on text the build adds. Declare the guard only when the behaviour already holds on main: a behaviour " +
        "this build creates is not a guard",
    });
  });
  return out;
}

/** W1-T14817 — a guard skips the head-vs-base comparison, so an implement task that changes source and marks EVERY judged
 *  criterion `kind: guard` could merge with nothing that fails on main. A test-only task is exempt: its regression test is
 *  the deliverable (#13796). WARN; PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS promotes a new or changed shard to BLOCK. */
function guardsOnlyViolations(task: Task): LintViolation[] {
  if (task.type !== "implement") return [];
  if (!(task.files ?? []).some((f) => !f.startsWith("plan/") && !isTestPath(f))) return [];
  const judged = (task.acceptance ?? []).filter((c) => !c.satisfied_by);
  if (judged.length === 0 || judged.some((c) => (c as { kind?: unknown }).kind !== "guard")) return [];
  return [{
    check: "guards-only",
    severity: "warn",
    message: `task ${task.id}: every judged criterion is \`kind: guard\`, so none has to fail on main and the build could change ` +
      "nothing; add a criterion for what the build changes, with a proof that fails on main",
  }];
}

/** W1-T12832 — does the design carry a declaration {@link invariantSlugViolations} reads, in either form? */
export function declaresDesignInvariant(task: Pick<Task, "design">): boolean {
  const design = task.design ?? "";
  return INVARIANT_DECL_RE.test(design) || NO_INVARIANTS_RE.test(design);
}

/** W1-T12832 — was this task's contract text authored in the diff? True for a task absent at the base, a design
 *  that differs by a byte, or acceptance that differs in length or in any claim. Bookkeeping (priority, verify,
 *  risk_ruling, status, attempts, note, depends_on) is not contract text, and neither is a proof: re-pointing one
 *  promises nothing new, and the proof checks judge it. So an edit to a task filed before W1-T11746 is not asked for
 *  a declaration it never touched. A task that already declares is always checked ({@link declaresDesignInvariant}). */
export function designContractChanged(base: Task | undefined, task: Task): boolean {
  if (base === undefined) return true;
  if ((base.design ?? "") !== (task.design ?? "")) return true;
  const before = base.acceptance ?? [];
  const after = task.acceptance ?? [];
  return before.length !== after.length || before.some((c, i) => c.claim !== after[i]!.claim);
}

/** W1-T16030: a done record with no retirement warns unless the injected merged credit says its id merged.
 *  A `pr:` number is not that evidence: it names a pull request, which may have closed unmerged. */
function statusDoneWithoutRetirementViolations(task: Task, opts: LintOpts): LintViolation[] {
  if (task.status !== "done" || task.retirement !== undefined) return [];
  const credit = opts.postMergeAmendment;
  if (credit?.statusResolvable === true && credit.merged) return [];
  return [{
    check: "status-done-without-retirement",
    severity: "warn",
    message: `task ${task.id} is status: done with no merged credit and no retirement. ` +
      "To close without a merge, use status: blocked with a retirement.",
  }];
}

export function lintTask(task: Task, opts: LintOpts = {}): LintResult {
  const violations: LintViolation[] = [];
  const sizing = sizingViolation(task, opts);
  if (sizing) violations.push(sizing);
  violations.push(...headlessFitnessViolations(task));
  violations.push(...proofShapeViolations(task));
  violations.push(...proofDialectViolations(task, opts));
  violations.push(...proofResolvabilityViolations(task, opts));
  violations.push(...proofGrepSafetyViolations(task, opts));
  violations.push(...proofScopeViolations(task, opts));
  violations.push(...proofSelfPathViolations(task, opts));
  violations.push(...recordTaskViolations(task));
  violations.push(...proofNameResolutionViolations(task, opts));
  violations.push(...proofUnitTestUnresolvableViolations(task, opts));
  violations.push(...creditedTestPathViolations(task, opts));
  violations.push(...creditedFileCoverageViolations(task, opts));
  violations.push(...verbRegistryFilesViolations(task));
  violations.push(...operatorBuildViolations(task, opts));
  violations.push(...sharedProofViolations(task));
  violations.push(...unboundCriterionViolations(task, opts));
  violations.push(...proofBaseDiscriminationViolations(task, opts));
  violations.push(...proofGrepAlreadyTrueViolations(task, opts));
  violations.push(...proofGrepCommentOnlyViolations(task, opts));
  violations.push(...proofGrepWrappedPatternViolations(task, opts));
  violations.push(...proofGrepBareIdentifierViolations(task, opts));
  violations.push(...proofUnitTestBaseWrapperViolations(task, opts));
  violations.push(...proofTestOnlyDiscriminationViolations(task));
  violations.push(...newShardRuleSuiteViolations(task, opts));
  violations.push(...ruleSuitePrecheckScopeViolations(task, opts));
  violations.push(...humanOnlyReportViolations(task, opts));
  violations.push(...postMergeAmendmentViolations(task, opts));
  violations.push(...blockedDispositionViolations(task, opts));
  violations.push(...statusDoneWithoutRetirementViolations(task, opts));
  violations.push(...needsInputViolations(task));
  violations.push(...afterCheckMissingViolations(task));
  violations.push(...invariantSlugViolations(task, opts));
  violations.push(...unguardedInvariantViolations(task, opts));
  violations.push(...guardsOnlyViolations(task));
  violations.push(...blockedRecordUnruledViolations(task));
  violations.push(...callSiteViolations(task, opts));
  violations.push(...monolithFilingViolations(task, opts));
  violations.push(...newPublicTaskRecordViolations(task, opts));
  violations.push(...duplicateTitleViolations(task, opts));
  violations.push(...unansweredDuplicateTitleViolations(task, opts));
  violations.push(...duplicateSurfaceViolations(task, opts));
  if (operatorReleaseContractChanged(task)) violations.push({ check: "operator-release-contract", severity: "block",
    message: `task ${task.id} changed its operator-approved contract; explicit reapproval required` });
  const prov = provenanceViolation(task);
  if (prov) violations.push(prov);
  const ruling = rulingVerifyViolation(task);
  if (ruling) violations.push(ruling);
  const machineAuthor = machineAuthorVerifyViolation(task);
  if (machineAuthor) violations.push(machineAuthor);
  if (opts.machineFilingAdmission) {
    const reasons = machineFilingAdmissionViolations(task, opts.machineFilingAdmission);
    if (reasons.length > 0) {
      violations.push({
        check: "machine-filing-admission",
        severity: "block",
        message: reasons.join("; "),
      });
    }
  }
  const rule15 = rule15FilingViolation(task);
  if (rule15) violations.push(rule15);
  violations.push(...createdPathUndeclaredViolations(task, opts));
  const declaredScope = declaredScopeViolation(task);
  if (declaredScope) violations.push(declaredScope);
  violations.push(...dispatchPriorityViolations(task));
  violations.push(...dispatchExpediteViolations(task));
  violations.push(...advisoryRoutingViolations(task));
  violations.push(...deferredFollowUpViolations(task));
  violations.push(...shardShapeViolations(task, opts));
  violations.push(...unmintedTaskIdViolations(task, opts));
  violations.push(...supersededByViolations(task));
  violations.push(...doctrineCitationViolations(task, opts));
  if (opts.mountMaxTurns !== undefined) {
    const warn = budgetSanityWarning(opts.mountMaxTurns, opts.calibration);
    if (warn) violations.push(warn);
  }
  const declaredBudget = declaredBudgetSanityWarning(task, opts.declaredBudgetCalibration);
  if (declaredBudget) violations.push(declaredBudget);
  // LAST, so it sees every violation this function produced: a retired record keeps its report and
  // loses only the BLOCKING severity of the build-verification families. See the function's doc.
  const graded = downgradeBuildVerificationForRetired(task, violations);
  return { ok: graded.every((v) => v.severity !== "block"), violations: graded };
}

/** Lint in plan declaration order. Derive the whole-plan surface corpus unless `optsFor`
 *  supplies one (including `[]` to opt out; W1-T2676). Inbox/onboard callers need no extra reads.
 *  Plan-dependent checks belong here, keeping {@link lintTask} isolated to one Task; warn-only
 *  blocked-disposition findings cannot fail a passing task (W1-T3686).
 *  `only` narrows computed results, NEVER their comparison corpus: duplicates outside the subset
 *  remain visible. Omitted means all tasks; unknown ids are skipped (W1-T3710). */
export function lintPlan(
  plan: Plan,
  optsFor: (task: Task) => LintOpts = () => ({}),
  only?: ReadonlySet<string>,
): Map<string, LintResult> {
  // Whole-plan comparison corpus, even when `only` filters results: owners outside it still count.
  const surfaceCorpus: DuplicateSurfaceCorpusEntry[] = plan.tasks.map((t) => ({
    id: t.id,
    files: t.files,
    status: t.status,
  }));
  const out = new Map<string, LintResult>();
  for (const task of plan.tasks) {
    if (only !== undefined && !only.has(task.id)) continue;
    const opts = optsFor(task);
    const withSurfaces = opts.openTaskSurfaces !== undefined ? opts : { ...opts, openTaskSurfaces: surfaceCorpus };
    const base = lintTask(task, withSurfaces);
    const planOnly = [...blockedWithoutDispositionViolations(task, plan), ...priorityBelowQueueHeadViolations(task, plan), ...(task.retirement === undefined ? [] : supersededByViolations(task, plan.byId))];
    const violations = planOnly.length > 0 ? [...base.violations, ...planOnly] : base.violations;
    out.set(task.id, { ok: base.ok && violations.every((v) => v.severity !== "block"), violations });
  }
  return out;
}

/** Split a raw plan yaml corpus into per-task RECORD blocks, keyed by id. A block runs from its
 *  top-level `- ` line to the next one or EOF, trimmed of trailing whitespace so a record moved to a
 *  file's tail never differs by its final newline alone. The id comes from a first-line `- id:`, else
 *  the record's own two-space `  id:`; a record with neither is skipped. Why: W1-T428, W1-T15674. */
export function splitTaskRecordBlocks(text: string): Map<string, string> {
  const blocks = new Map<string, string>();
  const starts = [...text.matchAll(/^- /gm)];
  for (let i = 0; i < starts.length; i++) {
    const to = i + 1 < starts.length ? starts[i + 1].index! : text.length;
    const record = text.slice(starts[i].index!, to);
    const id = record.match(/^- id:[ \t]*(\S+)/)?.[1] ?? record.match(/^ {2}id:[ \t]*["']?([^"'\s#]+)/m)?.[1];
    if (id !== undefined) blocks.set(id, record.trimEnd());
  }
  return blocks;
}

/** Raw-record diff, UNIONED with {@link changedTaskIds}, never replacing it (W1-T428, #1544).
 *  TRAP: parsed comparison drops design, plan_refs, queue_note, amendment_note, cycle_residual and
 *  fixture_forensics; a design-only edit once checked zero tasks. Byte comparison catches dropped
 *  fields, present and future; the parsed companion still owns semantic equivalence. */
export function rawChangedTaskIds(oldTexts: readonly string[], newTexts: readonly string[]): Set<string> {
  const oldBlocks = mergeTaskBlockTexts(oldTexts);
  const newBlocks = mergeTaskBlockTexts(newTexts);
  const changed = new Set<string>();
  for (const [id, block] of newBlocks) if (oldBlocks.get(id) !== block) changed.add(id);
  for (const id of oldBlocks.keys()) if (!newBlocks.has(id)) changed.add(id);
  return changed;
}

/** Shared id→raw-block fold for {@link rawChangedTaskIds} and {@link statusFlipOnlyTaskIds}.
 *  Later corpus texts override earlier ones, keeping both readers on identical task bytes. */
function mergeTaskBlockTexts(texts: readonly string[]): Map<string, string> {
  const all = new Map<string, string>();
  for (const t of texts) for (const [id, block] of splitTaskRecordBlocks(t)) all.set(id, block);
  return all;
}

/** Match top-level `status:` structurally for arbitrary edits, including reconcileShardStatus's.
 *  Two-space indent excludes nested prose (W1-T3274). Exported for both-arm fixtures in
 *  test/a-status-flip-is-not-a-task-edit.test.ts (negative-reachability ratchet, W1-T2317). */
export const STATUS_LINE_RE = /^( {2}status:)[ \t]*(\S+)[ \t]*$/m;

/** Carvable landed statuses; deliberately narrower than {@link NON_OPEN_FILING_STATUSES}.
 *  NEVER carve `blocked`: blockedDispositionViolations must see that transition in changed scope.
 *  Falsifier: test/a-blocked-task-must-name-its-disposition.test.ts criterion 1 went red when
 *  `blocked` was included (2026-09-10, coverage shards 3/4). `merged`/`done` have no transition
 *  check; reconcileShardStatus writes only `merged`. */
const STATUS_FLIP_CARVE_TARGETS = new Set<TaskStatus>(["merged", "done"]);

/** W1-T3274: ids whose ONLY raw-text edit is a status value flipping to `merged`/`done`.
 *  `lint-plan --base` subtracts these from changed scope so reconciliation does not inherit old
 *  lint debt (#4846); this helper decides no exit code. Compare RAW bytes outside the status line:
 *  a parsed-only comparison would miss accompanying design/plan_refs edits (see rawChangedTaskIds).
 *  Never carve new/removed ids, open-status flips or `blocked` (see STATUS_FLIP_CARVE_TARGETS). */
export function statusFlipOnlyTaskIds(oldTexts: readonly string[], newTexts: readonly string[]): Set<string> {
  const oldBlocks = mergeTaskBlockTexts(oldTexts);
  const newBlocks = mergeTaskBlockTexts(newTexts);
  const withoutStatusLine = (block: string, m: RegExpMatchArray): string =>
    block.slice(0, m.index!) + block.slice(m.index! + m[0].length);
  const carved = new Set<string>();
  for (const [id, newBlock] of newBlocks) {
    const oldBlock = oldBlocks.get(id);
    if (oldBlock === undefined || oldBlock === newBlock) continue; // new task, or byte-identical
    const oldMatch = oldBlock.match(STATUS_LINE_RE);
    const newMatch = newBlock.match(STATUS_LINE_RE);
    if (!oldMatch || !newMatch) continue; // no (or malformed) status field on either side
    if (oldMatch[2] === newMatch[2]) continue; // the status VALUE itself did not move
    if (!STATUS_FLIP_CARVE_TARGETS.has(newMatch[2] as TaskStatus)) continue; // flip to an OPEN status
    if (withoutStatusLine(oldBlock, oldMatch) === withoutStatusLine(newBlock, newMatch)) carved.add(id);
  }
  return carved;
}

/** The task ids NEW or CHANGED between two plan snapshots, by deep value rather than reference — a
 *  pure diff, no git I/O. This is what scopes the CI check to the PR's OWN edit rather than the
 *  whole historical queue; re-grading the whole open queue is the retro's separate plan-health
 *  sweep (W1-T20d), not every PR's gate. */
export function changedTaskIds(oldTasks: Task[], newTasks: Task[]): Set<string> {
  const oldById = new Map(oldTasks.map((t) => [t.id, t]));
  const changed = new Set<string>();
  for (const t of newTasks) {
    const old = oldById.get(t.id);
    if (!old || comparableRecord(old) !== comparableRecord(t)) changed.add(t.id);
  }
  return changed;
}

/** Declared content only: exclude parser provenance such as {@link Task.sourcePath} (W1-T2920).
 *  Working-tree vs git-blob reads stamp different paths; comparing them once checked all 1592
 *  tasks and surfaced 174 old failures. Parser-added metadata is never an author's edit. */
function comparableRecord(task: Task): string {
  const { sourcePath: _sourcePath, ...declared } = task as Task & { sourcePath?: string };
  return JSON.stringify(declared);
}

/** Thrown by {@link assertLintClean} — carries only the BLOCKING violations. */
export class TaskLintError extends Error {
  public readonly taskId: string;
  public readonly violations: LintViolation[];
  constructor(taskId: string, violations: LintViolation[]) {
    super(
      `task ${taskId} failed the pre-dispatch linter (§5C Layer A) — ${violations.length} violation(s):\n` +
        violations.map((v) => `  • [${v.check}] ${v.message}`).join("\n"),
    );
    this.name = "TaskLintError";
    this.taskId = taskId;
    this.violations = violations;
  }
}

/** FAIL-CLOSED pre-dispatch guard: throws {@link TaskLintError} on any blocking violation. */
export function assertLintClean(task: Task, opts: LintOpts = {}): void {
  const { ok, violations } = lintTask(task, opts);
  if (!ok) throw new TaskLintError(task.id, violations.filter((v) => v.severity === "block"));
}

// ── READ-IDENTITY & ROOT-CONTAINMENT (gate integrity, W1-T120) ──────────────
// #271 false-green: bin/rmd linted its install tree instead of cwd's worktree. Refuse out-of-root
// --plan by name and print the opened file's absolute path/hash, making wrong-file reads visible.

/** True iff `candidate` resolves OUTSIDE `root`; `root` itself and anything under it is IN. Both
 *  arguments must already be absolute — this does no resolving or symlink-following of its own. */
export function isPathOutsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === ".." || rel.startsWith(`..${sep}`);
}

/** `<abs path> (sha256:<first 12 hex chars>)` — the read-identity assertion a gate's summary line
 *  carries, so the file it opened is legible in its own output rather than inferred from cwd. */
export function formatReadIdentity(absPath: string, raw: string): string {
  const hash = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12);
  return `${absPath} (sha256:${hash})`;
}

/** W1-T3099 — `lint-plan --base` reaches its rule-15 verdict through the SAME function
 *  `rmd preflight` calls. Re-exported, never re-implemented: two copies are two things to drift. */
export { rule15SplitViolation, RULE_15_SPLIT_REMEDY, type Rule15SplitVerdict } from "./ci-parity.js";

// ── A PLAN APART FROM ITS CODE (W1-T12171) ──────────────────────────────────
// `lint-plan --code-root <dir>`: the plan lives in one checkout and the code it names in another.

/** Plan files of one checkout: the path relative to the checkout, to the file's text. The monolith comes first. */
export type PlanFiles = ReadonlyMap<string, string>;

/** The plan in `files`, with `label(rel)` as each task's source path. A dependency may name a task in the
 *  other plan, so {@link assertDependenciesKnown} judges dependencies against both plans. */
export function planFromFiles(files: PlanFiles, label: (rel: string) => string): Plan {
  const blobs = [...files].map(([rel, text]) => ({ label: label(rel), text }));
  return mergePlanBlobs(blobs, {}, { dependencyMode: "preserve-external", verify: "keep-raw" }); // W1-T13460: shard-shape judges verify
}

/** Refuses a dependency that no plan in `known` holds, with the message `loadPlan` gives. */
export function assertDependenciesKnown(tasks: readonly Task[], known: ReadonlySet<string>): void {
  for (const task of tasks) {
    for (const dep of task.depends_on) {
      if (!known.has(dep)) throw new PlanError(`task ${task.id}: depends_on unknown task '${dep}'`);
    }
  }
}

/** The tasks whose file has the same bytes as the file at the same path in the code root's plan: moved tasks.
 *  W1-T13680: a file equal to it once its one moved_from line is removed (the ops gate's strip rule) is moved too.
 *  `root` is the plan checkout that `task.sourcePath` is under. */
export function movedTaskIds(tasks: readonly Task[], root: string, planFiles: PlanFiles, codeFiles: PlanFiles): Set<string> {
  const moved = new Set<string>();
  for (const task of tasks) {
    if (task.sourcePath === undefined) continue;
    const rel = relative(root, task.sourcePath);
    const text = planFiles.get(rel), code = codeFiles.get(rel);
    if (text !== undefined && code !== undefined && (code === text || withoutOneMovedFromLine(text) === code)) moved.add(task.id);
  }
  return moved;
}

export interface PlanSourceConflict { id: string; planPath: string; codePath: string }

/** The ids that both plans hold with different record bytes, with the path of each record, sorted by id.
 *  W1-T13680: a plan record equal to the code root's once its one moved_from line is removed is a move, not a conflict. */
export function planSourceConflicts(planFiles: PlanFiles, codeFiles: PlanFiles): PlanSourceConflict[] {
  const records = (files: PlanFiles) => {
    const byId = new Map<string, { path: string; block: string }>();
    for (const [path, text] of files) for (const [id, block] of splitTaskRecordBlocks(text)) byId.set(id, { path, block });
    return byId;
  };
  const code = records(codeFiles);
  const conflicts: PlanSourceConflict[] = [];
  for (const [id, held] of records(planFiles)) {
    const other = code.get(id);
    if (other === undefined || other.block === held.block || withoutOneMovedFromLine(held.block)?.trimEnd() === other.block) continue;
    conflicts.push({ id, planPath: held.path, codePath: other.path });
  }
  return conflicts.sort((a, b) => a.id.localeCompare(b.id));
}
