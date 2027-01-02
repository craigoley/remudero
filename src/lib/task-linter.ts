import { operatorReleaseContractChanged } from "./operator-release.js";
import { createHash } from "node:crypto";
import { posix, relative, sep } from "node:path";
import { maskLiterals, stripComments } from "./test-impact-map.js";
import type { AcceptanceCriterion, MachineFilingAdmissionContext, Plan, Task, TaskStatus } from "./plan.js";
import { PlanError, RETIREMENT_REASONS, computedTestFolder, isPlacedTestPath, machineFilingAdmissionViolations, mergePlanBlobs, placementImports, placementSubsystemMap, unmetDependencies, withoutOneMovedFromLine } from "./plan.js";
import { placeTest } from "./test-placement.js";
import { isInPlanScope } from "./plan-architect.js";
import { proofTargetFor } from "./proof-grammar.js";
import {
  isDemonstrationProof,
  explainGrepProofRefusal,
  explainUnitTestProofRefusal,
  grepProofTargetRefusal,
  grepProofCanOnlyCertifyComments,
  isDialectPrefixed,
  parseWhitelistedProof,
  PROOF_DIALECT,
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
 *  CI's `rmd lint-plan --base` supplies diff contexts; pre-dispatch `assertLintClean` refuses BLOCKs.
 *  Each check documents its severity. Incidents: docs/forensics/task-linter.md#module-header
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
  | "criterion-conflict"
  | "record-task"
  | "proof-name-resolution"
  | "proof-unit-test-unresolvable"
  | "proof-existing-test-file"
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
  | "placement-divergence"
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
  | "guard-review-rests-on-body"
  | "needs-input"
  | "after-check-missing"
  | "production-caller"
  | "operator-build"
  | "verb-registry-files"
  | "task-title";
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
// Count concerns from `files:` and outside modules named in criteria, never criteria (W1-T4, W1-T3E).

/** Extensionless basename with `.test` folded away: a test and its module share one name. A golden verdict is
 *  always `criteria.yaml`, so its folder names it: a lesson and its own verdict are one concern. */
export function moduleIdFromPath(path: string): string | undefined {
  const verdict = /^test\/fixtures\/golden-verdicts\/([^/]+)\/criteria\.yaml$/.exec(path)?.[1];
  if (verdict !== undefined) return verdict.toLowerCase();
  const m = path.match(/([^/\\]+)\.[A-Za-z0-9]+$/);
  if (!m) return undefined;
  return m[1].replace(/\.test$/, "").toLowerCase();
}

/** Subsystem nouns for criteria naming modules outside `files:`. Extend by rows with distinctive
 *  nouns: generic ones tag `plan` on every task. Why: docs/forensics/task-linter.md#subsystem_lexicon. */
export const SUBSYSTEM_LEXICON: ReadonlyArray<{ tag: string; pattern: RegExp }> = [
  { tag: "daemon", pattern: /\bdaemon\b/i },
  { tag: "launchd", pattern: /\blaunchd\b|\blaunchctl\b/i },
  { tag: "crash-recovery", pattern: /\bchaos-drill\b|\bcrash-recover(?:y|ed)?\b/i },
];

/** Data/config companions, by path prefix and extension, add no concern (rule 2, #153, W1-T92). */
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

/** True iff one row of `classes` matches both the prefix and the extension of `path`. */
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

/** `text` with a machine record's own `origin:` cause key masked: a quoted key names a symptom, not
 *  the work (W1-T9042, W1-T5984). Operator records are read as written. */
export function withoutOwnCauseKey(text: string, task: { origin?: string; author_class?: string }): string {
  const origin = task.origin?.trim() ?? "";
  if (task.author_class !== "machine" || origin === "") return text;
  const colon = origin.indexOf(":");
  const keys = [origin, colon < 0 ? "" : origin.slice(colon + 1).trim()].filter((k) => k !== "");
  return keys.reduce((t, k) => t.replace(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<cause key>"), text);
}

/** Criteria text with each declared or proof-target path blanked, since the files: tally counts it.
 *  The cause key is masked first, without its `#r<n>` rung; a proof title writes " in " as " within ". */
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

/** Distinct concerns. A `test/` path is discounted only when its {@link moduleIdFromPath} equals
 *  `ownFalsifierSlug`; an unknown slug keeps W1-T2543's behaviour, and a slug only narrows it.
 *  Why: docs/forensics/task-linter.md#subsystemsof (W1-T2525, W1-T2543). */
export function subsystemsOf(
  task: Task,
  dataArtifactClasses: ReadonlyArray<DataArtifactClass> = DATA_ARTIFACT_CLASSES,
  companionClasses: ReadonlyArray<CompanionPathClass> = COMPANION_PATH_CLASSES,
  ownFalsifierSlug?: string,
): Set<string> {
  const ids = new Set<string>();
  // Companions fold in only if nothing else survives, which depends on the whole list (W1-T2543).
  const companions = new Set<string>();
  for (const f of task.files ?? []) {
    if (isDataArtifact(f, dataArtifactClasses)) continue; // a data/config artifact, not a concern
    const id = moduleIdFromPath(f);
    if (!id) continue;
    if (isCompanionPath(f, companionClasses)) {
      // A companion that misses a known slug is not the task's own falsifier: count it (W1-T2525).
      if (ownFalsifierSlug !== undefined && id !== ownFalsifierSlug) ids.add(id);
      else companions.add(id);
    } else ids.add(id);
  }
  // A test-only task still counts its companions, so it cannot pass sizing vacuously.
  if (ids.size === 0) for (const id of companions) ids.add(id);
  const text = sizedCriteriaText(task);
  for (const entry of SUBSYSTEM_LEXICON) {
    if (entry.pattern.test(text)) ids.add(entry.tag);
  }
  return ids;
}

/** Rename candidates whose module id would bring the concern count below 2. Diagnostic only; names
 *  must match exactly. Why: docs/forensics/task-linter.md#ownfalsifierrenamecandidates. */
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

/** The candidate suite renamed to `<slug>.test` in its folder; undefined without a slug or folder. */
export function ownFalsifierSuiteRename(candidate: string, ownFalsifierSlug: string | undefined): string | undefined {
  if (!ownFalsifierSlug) return undefined;
  const m = /^(.*)\/[^/]+\.([A-Za-z0-9]+)$/.exec(candidate);
  return m ? `${m[1]}/${ownFalsifierSlug}.test.${m[2]}` : undefined;
}

/** Offered only when {@link ownFalsifierRenameCandidates} proves a rename resolves the span, with the
 *  condition that keeps real spans visible. The suite rename comes first: the ops gate counts a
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

/** Two or more concerns at risk<high block. At high, `band_meaning: blast-radius` exempts and `span`
 *  warns. A missing meaning is silent without `riskTransition`; with it, newly-high blocks and
 *  already-high warns. A {@link LANDED_SIZING_STATUSES} record warns (W1-T15273).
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
    // Only this message carries the third exit; the `span` warn already admits the span (W1-T2814).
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
// Auto-verify cannot require a TTY/operator. NEGATION, SELF-REFERENCE by content shape (never task-id
// allowlists), SPAWN-OWNERSHIP and PHRASE rows give precision. Ambiguity still flags: a false
// negative dispatches work that cannot pass. Why: docs/forensics/task-linter.md#headless_forbidden_lexicon.

export interface LexiconEntry {
  tag: string;
  pattern: RegExp;
  /** SPAWN-OWNERSHIP qualifier, scope-as-data: a match in claim+proof exempts the hit, because the
   *  criterion says its test created the process. Why: W1-T118, the #268 false positive. */
  qualifier?: RegExp;
}

/** Shared SPAWN-OWNERSHIP cue: the criterion names the test or fixture that created the process acted
 *  upon; "the LIVE daemon killed mid-task" names none. Why: W1-T118. */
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
  // Live-demonstration phrases no headless worker can perform. A bare 'screenshot' is deliberately
  // not a row: it false-positived on live plan text. Why: #146, W1-T25/26/27/28, W1-T153/T184.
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

/** A quoted span '...' or "...", excluding contraction and possessive apostrophes. */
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

/** Indices of hits inside a bare-'/' enumeration, a listed excerpt. Why: W1-T20c. */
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

/** True iff `tag`'s row has a `qualifier` matching anywhere in `text`. It ignores clauses, unlike
 *  {@link isNegationScoped}, and an ambiguous criterion still flags. Why: W1-T118, the #268 positive. */
function isSpawnOwnershipQualified(text: string, tag: string, lexicon: ReadonlyArray<LexiconEntry>): boolean {
  const entry = lexicon.find((e) => e.tag === tag);
  if (!entry?.qualifier) return false;
  const re = new RegExp(entry.qualifier.source, entry.qualifier.flags.replace(/g/g, ""));
  return re.test(text);
}

/** Every auto-verify criterion hitting `lexicon` outside negation, quotes and '/' enumerations. */
export function headlessFitnessViolations(
  task: Task,
  lexicon: ReadonlyArray<LexiconEntry> = HEADLESS_FORBIDDEN_LEXICON,
): LintViolation[] {
  if (task.verify !== "auto") return []; // only an auto-verify task is dispatched headless
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    // The em-dash is a CLAUSE_BOUNDARY, so no cue or quote leaks between claim and proof (W1-T81).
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
// Every criterion needs an OBSERVABLE proof, not a vibe or an empty string. DATA-driven.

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
// Reuse review.ts's dialect predicate: prose never executes, and zero executable proofs caps review.
// `demonstration:` is checked first: honest on `verify: human`, an escape on `verify: auto`.
// Why: docs/forensics/task-linter.md#proofdialectviolations.

/** The suite `unit test:` proofs are judged against: a resolved owner's, else that of the task's own repository when it
 *  is the one being linted (`localRepoName`). Any other task keeps the core default. */
function lintProofTarget(task: Task, opts: LintOpts): ReturnType<typeof proofTargetFor> {
  if (opts.taskRepoOwner === undefined && opts.localRepoName !== task.repo) return undefined;
  return proofTargetFor(task.repo, opts.taskRepoOwner);
}

/** A typo-like dialect prefix at the start of a proof; it still falls through to free prose. */
export const NEAR_MISS_PREFIX_RE = /^(?:unit tests\s*:|unit test over\b|integration test\s*:)/i;

/** True iff a `unit test:` body reads as a runtime narrative, which `--test-name-pattern` matches to
 *  zero tests. WARN-only, since some real titles are long. Why: W1-T79 criteria 3/4, W1-T72. */
function looksLikeNonTitleBody(body: string): boolean {
  return body.includes(" -> ") || body.includes("; ") || body.length > 100;
}

/** Every non-`satisfied_by` criterion whose proof does not parse ({@link parseWhitelistedProof});
 *  BLOCK by default. A parsed non-title `unit test:` body ({@link looksLikeNonTitleBody}) always
 *  draws a separate WARN. */
export function proofDialectViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const severity: LintSeverity = opts.proofDialect ?? "block";
  const target = lintProofTarget(task, opts);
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
      why =
        explainGrepProofRefusal(trimmed, opts.grepProofTargetKind) ??
        "a `grep-absent:` proof needs an explicit `in <path>` clause naming an in-checkout file " +
        "(no `..` traversal, absolute path, or glob) — not executable as written";
    } else if (isDialectPrefixed(trimmed)) {
      // W1-T3073: reuse the parser's unit-test remedy and keep grep's pinned catch-all wording.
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
export const PLAN_GATE_PROOF_PREFIXES = ["unit test:", "grep:", "grep-absent:"] as const;

/** Whether the plan PR's gate reads `proof` as executable: it starts, letter for letter, with one of the supported prefixes. */
export const hasPlanGateProofPrefix = (proof: string): boolean => PLAN_GATE_PROOF_PREFIXES.some((prefix) => proof.startsWith(prefix));

/** W1-T18828 — this linter runs prose naming one test file, but ops-gate reads the prefix alone
 *  (ops #6704, #7489). Only pre-PR checks ask this; a filed record is not judged again. */
export function planGateProofViolations(task: Task): LintViolation[] {
  return (task.acceptance ?? []).flatMap((criterion, i): LintViolation[] => {
    const proof = criterion.proof ?? "";
    if (criterion.satisfied_by || isDemonstrationProof(proof) || hasPlanGateProofPrefix(proof) || !parseWhitelistedProof(proof)) return [];
    return [{ check: "proof-dialect", severity: "block", message:
      `criterion ${i + 1} ("${(criterion.claim ?? "").slice(0, 60)}") proof "${proof.trim().slice(0, 80)}" does not start with ` +
      "`unit test:` or `grep:`, so the plan PR's gate refuses it: rewrite as `unit test: <path-or-test-title>`, `grep: <pattern> in <path>` or `grep-absent: <pattern> in <path>`" }];
  });
}

// ── PROOF-RESOLVABILITY (W1-T101 — a dialect prefix is a promise) ───────────
// A dialect prefix promises a resolvable artifact ({@link PROOF_PAYLOAD_SHAPES}). TRAP:
// parseTestTarget accepts any non-path `unit test:` body, even one matching nothing. Refuse only
// multi-clause narratives; `X -> Y` is a valid title.
// Why: docs/forensics/task-linter.md#proofresolvabilityviolations (W1-T100, W1-T101, W1-T246).

export interface ProofPayloadShape {
  tag: string;
  /** Which dialect prefix this shape resolves. */
  dialect: "unit test" | "grep";
  /** Tested against the BODY — the proof text AFTER the dialect prefix. */
  pattern: RegExp;
}

/** DATA table: a new payload shape is one row, with no engine change. */
export const PROOF_PAYLOAD_SHAPES: ReadonlyArray<ProofPayloadShape> = [
  // unit test: a path-like token (test/*.test.ts) anywhere in the body.
  { tag: "test-path", dialect: "unit test", pattern: /\btest\/[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?\b/ },
  // unit test: a literal '::' followed by a non-empty test name.
  { tag: "test-name-token", dialect: "unit test", pattern: /::\s*\S/ },
  // grep: a pattern and a trailing `in <path>`, the shape parseDialectGrep requires.
  { tag: "grep-in-path", dialect: "grep", pattern: /\bin\s+\S*[./]\S*\s*$/i },
];

/** Exact executable prefixes; a near miss ({@link NEAR_MISS_PREFIX_RE}) is only a hint. */
const RESOLVABILITY_DIALECT_RE = /^(unit test|grep-absent|grep):\s*([\s\S]*)$/i;

/** Narrative bounds shared with generated proof docs (scripts/generate-proof-dialect.mjs,
 *  test/proof-dialect-doc.test.ts; W1-T2762).
 *  KIND: BACKSTOP (W1-T1266): consulted only after {@link PROOF_PAYLOAD_SHAPES} fails, so it cannot
 *  refuse an admitted shape. It also suppresses duplicate proof-dialect warnings. */
export const SCENARIO_NARRATIVE_BOUNDS = {
  /** This many commas or more, alone, reads as a multi-clause narrative. */
  commasToRefuseAlone: 2,
  /** A `"; "` plus this many commas also reads as a narrative. */
  commasToRefuseWithSemicolon: 1,
} as const;

/** True iff `body` reads as a scenario narrative. No length decides it (W1-T14653). */
function looksLikeScenarioNarrative(body: string): boolean {
  // W1-T18867: a body opening with a task id is one title. Mirrors review.ts
  // `readsAsScenarioNarrative`; the two change together.
  if (/^[A-Z][A-Z0-9]*-T[0-9]+[A-Za-z]?(?![A-Za-z0-9])/.test(body)) return false;
  const commas = (body.match(/,/g) ?? []).length;
  return (
    commas >= SCENARIO_NARRATIVE_BOUNDS.commasToRefuseAlone ||
    (body.includes("; ") && commas >= SCENARIO_NARRATIVE_BOUNDS.commasToRefuseWithSemicolon)
  );
}

/** Proofs with a dialect prefix whose payload matches no {@link PROOF_PAYLOAD_SHAPES}. BLOCK by
 *  default; `opts.proofResolvability: "warn"` demotes them pre-dispatch, sparing the legacy backlog. */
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
    const grepRefusal = prefix === "grep-absent" ? explainGrepProofRefusal(trimmed, opts.grepProofTargetKind) : undefined;
    const remedy =
      dialect === "unit test"
        ? 'name the whole test file ("unit test: test/foo.test.ts") or one exact test title on its own ' +
          '("unit test: exact test title") — never the two joined by ::, which proof-dialect refuses'
        : grepRefusal ?? 'name a pattern with an `in <path>` clause (e.g. "grep: TODO in src/lib/foo.ts")';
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
// `execWhitelistedProof` runs `grep -arn -- <pattern> <path>`: BASIC regex, not `grep -F`. Across
// both grep implementations, never-match hazards block and match-widening ones warn.
// Why: docs/forensics/task-linter.md#proofgrepsafetyviolations (W1-T287, PR #1071, W1-T253).

/** Each warning-tier metacharacter's own remedy: `.` and `?` fail in opposite directions. */
const BRE_WARNING_REMEDY: Readonly<Record<string, string>> = {
  ".": "matches ANY character in a BRE — the proof still finds its own text but would also match text you did not intend. Escape it (\\.) to mean a literal dot.",
  "?": "is LITERAL under the executor's own `grep -arn` (a BRE) but a QUANTIFIER under an ERE, so this pattern matches today and silently finds NOTHING under any grep that defaults to ERE — a clean zero, not an error. Write `[?]`, which is literal under both. Do NOT write `\\?`: that INVERTS the failure (a quantifier in GNU BRE, a literal in an ERE) and breaks the engine that works today.",
};


// ── GREP-TARGET EXTENSIONLESS-FILE (W1-T3653) ───────────────────────────────
// An injected blob/tree reader accepts extensionless files; without checkout facts, review.ts's
// has-an-extension heuristic stands. Directories and absent paths refuse with distinct remedies.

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
    // Match parseDialectGrep's path split, with no whole-body fallback: a pathless proof cannot
    // run, and warning on it was spurious (W1-T66, W1-T90).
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
    // R-12/W1-T3653: checkout facts tell extensionless files, directories and typos apart.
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
// Positive line-seam/case-only detection (classifyGrepZeroHit) separates broken patterns from forward
// references. WARN only, outside lintTask's aggregate: it is called only where reads are diff-bounded.
// Why: docs/forensics/task-linter.md#proofgrepunmatchableviolations.

/** Dialect grep's (pattern, path) via `--`. Legacy args lack it, so their split is never guessed. */
function proofGrepPatternAndPath(w: WhitelistedProof): { pattern: string; path: string } | undefined {
  if (w.kind !== "grep" || w.args[1] !== "--") return undefined;
  return { pattern: w.args[2], path: w.args[3] };
}

const CRITERION_REMOVAL_PHRASE = /\b(?:removes|no\s+longer|replaces|instead\s+of|drops)\b/i;

/** Find removal claims that name the text of a merged task's positive grep proof. */
export function criterionConflict(task: Task, mergedTasks: readonly Task[]): {
  mergedTask: Task;
  criterion: number;
  token: string;
  path: string;
}[] {
  const files = new Set(task.files);
  if (files.size === 0) return [];
  const claims = (task.acceptance ?? []).flatMap(({ claim }, i) =>
    CRITERION_REMOVAL_PHRASE.test(claim) ? [{ claim, criterion: i + 1 }] : []);
  if (claims.length === 0) return [];

  return mergedTasks.flatMap((mergedTask) => {
    if (mergedTask.id === task.id || mergedTask.repo !== task.repo) return [];
    return (mergedTask.acceptance ?? []).flatMap((pinned) => {
      if (pinned.satisfied_by) return [];
      const body = pinned.proof.trimStart().replace(/^`+\s*/, "");
      if (!PROOF_DIALECT.grep.prefixRe.test(body)) return [];
      const proof = parseWhitelistedProof(pinned.proof);
      const target = proof && proofGrepPatternAndPath(proof);
      if (!target || !files.has(target.path)) return [];
      const { pattern: token, path } = target;
      return claims.flatMap(({ claim, criterion }) =>
        claim.includes(token) ? [{ mergedTask, criterion, token, path }] : []);
    });
  });
}

function criterionConflictViolations(task: Task, opts: LintOpts): LintViolation[] {
  const admission = opts.machineFilingAdmission;
  if (!admission || (!admission.dependencyEvidence && !opts.mergedTaskIds) ||
      NON_OPEN_FILING_STATUSES.has(task.status) || opts.mergedTaskIds?.has(task.id)) return [];

  // Changed-task lint carries the filing plan and its merge-evidence reader. Resolve credit only
  // for text matches, since the offline reader loads durable credit lazily.
  return criterionConflict(task, admission.plan.tasks).flatMap<LintViolation>(({ mergedTask, criterion, token, path }) => {
    if (opts.mergedTaskIds?.has(mergedTask.id) !== true &&
        admission.dependencyEvidence?.(mergedTask).state !== "merged") return [];
    return [{
      check: "criterion-conflict",
      severity: "warn",
      message: `task ${task.id} criterion ${criterion} may remove ${JSON.stringify(token)}, ` +
        `which merged task ${mergedTask.id} still pins in ${path} with a grep proof. Reconcile the criteria before filing.`,
    }];
  });
}

/** The 0-based line of a case-only match, by literal search; undefined omits the quote. */
function firstLineIndexCaseInsensitive(lines: readonly string[], pattern: string): number | undefined {
  const needle = pattern.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(needle)) return i;
  }
  return undefined;
}

/** The 0-based line of a line-seam match under classifyGrepZeroHit's newline/indent collapse. */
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

/** PURE: remove this task's acceptance block, keyed by list-item id; undefined means not its record.
 *  Under-strip when ambiguous, since a dropped line can invent a warning. Keep sibling records. */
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
 * W1-T17645: grep-proof verdicts are pure in pattern and text, and inbox reclassification re-asks them
 * (RECON DN3: 4.8 s of every 15 s in serve's slow lane). Each is held per target slot (a path, or a
 * path read as one task's own record) under its text's digest; changed text is judged afresh.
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

/** Each `grep:` proof at the task's own record that finds only the criterion carrying it: it matches
 *  its own `proof:` line by construction (`parseDialectGrep`, review.ts). Line-seam and case-only go to
 *  {@link proofGrepUnmatchableViolations}. WARN-only, no override (operator 2026-09-06, W1-T2983). */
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
    if (!whitelisted) return;
    const target = proofGrepPatternAndPath(whitelisted);
    if (!target) return;
    const rawFileText = readGrepProofFile(target.path);
    if (rawFileText === undefined) return;
    const fileText = ownPlanRecordOutsideAcceptance(task.id, target.path, rawFileText) ?? rawFileText;
    const matched = grepZeroHitIn(grepSlot(target.path, task.id, rawFileText, fileText), target.pattern, fileText) === "matched";
    const absenceProof = whitelisted.absent === true;
    if (matched === absenceProof) return;
    const criterion = `criterion ${i + 1} ("${(c.claim ?? "").slice(0, 60)}")`;
    const pattern = target.pattern.slice(0, 70);
    violations.push({
      check: "proof-grep-already-true",
      severity: "warn",
      message: absenceProof
        ? `${criterion} \`grep-absent:\` pattern "${pattern}": the text is already gone from ${target.path}, ` +
          "so the proof passes before the build. Re-anchor the pattern on text the build removes."
        : `${criterion} \`grep:\` pattern "${pattern}" ` +
          `ALREADY MATCHES in ${target.path} on this tree, so proof-discrimination (a proof must fail at ` +
          "the merge base and pass at head) grades it executed_stale and the build can never go green. " +
          "Re-anchor the pattern on text the build ADDS, or declare `kind: guard` on the criterion when " +
          "preservation of existing text is the point.",
    });
  });
  return violations;
}

/** (W1-T11376) NEW or CHANGED `grep:` proofs that can only certify comment text: review grades them
 *  `executed_stale` ({@link grepProofCanOnlyCertifyComments}). An absent target is judged by the
 *  opener arm alone. `kind: guard` is out of scope, as in {@link proofGrepAlreadyTrueViolations}. */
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

/** Every `grep:` proof on an existing file that {@link classifyGrepZeroHit} reads as "line-seam" or
 *  "case-only". Forward references and matches (W1-T273) stay silent. WARN-only, no override. */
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
    // W1-T2990: a proof at its own record supplies its own match, so judge it against the record
    // minus its acceptance block.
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
// Dialect `grep:` always compiles to `["-arn", "--", pattern, path]`, so it is BRE only. A LEGACY
// fenced proof passes the author's argv, so `-E` is reachable and `proofGrepSafetyViolations` never
// sees it. That arm is found by {@link WhitelistedProof.authorSelectedArgv}, never from `args`.
// BEHAVIOURAL, NOT LEXICAL: each pattern runs under both engines and the line counts are compared.
// `?` MUST NOT move from `BRE_WARNING_METACHARS`. Why: W1-T2294 (measured on `mergeConflict?:`).

/** Metacharacters in ERE but literal in BRE unless escaped, matching `grep-zero-cause.ts`'s
 *  `JS_METACHAR_LITERAL_IN_BRE`. `.`, `*`, `^`, `$`, `[`, `]` mean the same in both. */
const ERE_ONLY_METACHARS = new Set(["?", "+", "|", "(", ")", "{", "}"]);

/** `pattern` rewritten so a JS `RegExp` reads it as a BRE, via {@link BRE_CONSTRUCT_AFTER_BACKSLASH}. */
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

/** Longest regex source compiled: proof text is free-form and `RegExp` has no timeout. */
const MAX_ENGINE_PROBE_SOURCE_LENGTH = 200;

/** Compile `source`, declining when it is too long, ReDoS-shaped (`(a+)+`) or invalid. */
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

/** A legacy `grep:` argv's pattern (first non-flag token after `--`) and path (last), if it has one. */
function legacyGrepPatternAndPath(args: readonly string[]): { pattern: string; path: string } | undefined {
  const sepIdx = args.indexOf("--");
  const rest = sepIdx === -1 ? args.filter((a) => !a.startsWith("-")) : args.slice(sepIdx + 1);
  if (rest.length < 2) return undefined;
  return { pattern: rest[0], path: rest[rest.length - 1] };
}

/** Legacy `grep:` proofs whose BRE and ERE hit counts differ on the named file. Silent without a
 *  reader or file, on dialect proofs, or when an engine declines. WARN-only: a human judges. */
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
// `scopeGuardOutOfScopeFiles` matches the diff to `files:` by exact membership, so a proof path
// outside it will trip the guard. `judgeCriterion` also grades an absent pure-path `unit test:`
// outside `files:` as `executed_fail`, not `not_yet_built`, failing the PR. Parsing reuses
// parseWhitelistedProof. WARN by default; a path also absent at head on `verify: auto` blocks.
// Why: docs/forensics/task-linter.md#proofscopeviolations (W1-T310, W1-T309, W1-T2287).

/** The path a {@link WhitelistedProof} names: a test's `label` unless `nameFiltered`, or the grep
 *  token after `--`. A legacy fenced proof names none. */
function proofScopePath(w: WhitelistedProof): string | undefined {
  if (w.fileState) return w.fileState.path;
  if (w.kind === "test") return w.nameFiltered ? undefined : w.label;
  return w.args[1] === "--" ? w.args[3] : undefined;
}

/** Criteria whose proof path is outside `files:`; WARN unless also absent at head on `verify: auto`. */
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
    // Without `opts.moduleExists`, never escalate or guess at disk state (W1-T2287).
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
// A proof at the task's own record (`task.sourcePath`) matches base and head identically at
// implement time, since Rule 15 forbids a worker to touch it (criterionFieldTampered). It grades
// executed_stale whatever `files:` says, and adding the path there only silences proof-scope. So this
// ignores `files:`, and a proof may trip both checks. WARN by default; the changed-tasks pass blocks.
// Why: docs/forensics/task-linter.md#proofselfpathviolations (W1-T1070, W1-T310, W1-T1056).

/** Criteria whose proof names this task's own record. Silent without a `task.sourcePath`. */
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
  const { moduleExists } = opts;
  if (opts.creditedBuild !== true || opts.planOnlyFiling === true || !moduleExists) return [];
  const paths = new Set<string>();
  const proofPaths = new Set<string>();
  for (const path of task.files ?? []) if (path.startsWith("test/")) paths.add(path);
  for (const criterion of task.acceptance ?? []) {
    if (criterion.satisfied_by) continue;
    const proof = parseWhitelistedProof(criterion.proof ?? "");
    const path = proof ? proofTestPath(proof) : undefined;
    if (path) proofPaths.add(path);
  }
  for (const path of proofPaths) paths.add(path);
  const deletedPaths = new Set(opts.creditedDeletedFiles);
  const hasSurvivingProof = deletedPaths.size > 0 && [...proofPaths].some(moduleExists);
  const violations: LintViolation[] = [];
  for (const path of paths) {
    if (moduleExists(path)) continue;
    if (hasSurvivingProof && deletedPaths.has(path) && !proofPaths.has(path)) continue;
    violations.push({
      check: "credited-test-path",
      severity: "block",
      message:
        `task ${task.id} is credited as a build, but its test path ${path} is absent from the PR head. ` +
        "A deleted suite declared only in files: is allowed when a test proof still resolves. " +
        "Add the missing file or repoint the task's proofs to the suite that shipped. Plan-only " +
        "filings are exempt because their test paths are forward references.",
    });
  }
  return violations;
}

// ── CREDITED-FILE-COVERAGE (W1-T3748 — a task declaring two surfaces is credited in full when
// one ships) ──────────────────────────────────────────────────────────────────────────────────
// Branch-name credit (status.ts `ownsBranch`) marks a whole task done although a build may ship only
// some of its `files:` (W1-T3727's retro half was refiled as W1-T3746). review.ts's
// `inverseScopeUntouchedFiles` (W1-T458) shows the gap only as a review-time advisory.
//
// ADVISORY, NO SEVERITY KNOB, DELIBERATELY: measure how often it fires before any ratchet to block.
//
// Gated on `opts.creditedBuild`, as {@link creditedTestPathViolations} is, plus
// `opts.creditedDiffFiles`; absent either, silent. `plan/` paths are not "declared": a filing's own
// shard rides in `files:` and an implementation never re-touches it (W1-T3730).

/** Non-`plan/` `files:` entries the crediting diff never touched; warn-only, as above. */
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

/** W1-T5351: `files:` entries under `.github/workflows/`, which the fleet App cannot push. drain.ts
 *  holds a task by this same predicate and re-exports it. */
export function workflowPaths(t: Task): string[] {
  return (t.files ?? []).filter((f) => f.trim().replace(/^\.\//, "").startsWith(".github/workflows/"));
}

/** WARN only, on added or changed records (`blockedDisposition` set). `operator_build: true` lifts
 *  this finding, never the hold. */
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

// ── TASK-TITLE (W1-T12039: docs/plain-language.md, "Task title") ──

const TITLE_MAX_WORDS = 15;

/** Words of four or more letters in capitals. Inline code, a file name and a constant keep their exact form. */
function titleCapitalWords(title: string): string[] {
  return title.replace(/`[^`]*`/g, " ").split(/\s+/)
    .filter((token) => !/_|\.\p{Ll}/u.test(token))
    .flatMap((token) => token.match(/(?<![\p{L}\p{N}])\p{Lu}(?:['’]?\p{Lu}){3,}(?![\p{L}\p{N}])/gu) ?? []);
}

/** WARN only, on added or changed records (`blockedDisposition` set), so no existing title is reported. */
function taskTitleViolations(task: Task, opts: LintOpts): LintViolation[] {
  if (opts.blockedDisposition === undefined) return [];
  const title = task.title ?? "";
  const words = title.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
  const capitals = titleCapitalWords(title);
  const defects = [
    ...(words > TITLE_MAX_WORDS ? [`has ${words} words, more than ${TITLE_MAX_WORDS}`] : []),
    ...(capitals.length > 0 ? [`has words in capitals (${capitals.join(", ")})`] : []),
  ];
  if (defects.length === 0) return [];
  return [{
    check: "task-title",
    severity: "warn",
    message: `task ${task.id}: the title ${defects.join(" and ")}. Write one sentence of ${TITLE_MAX_WORDS} words or fewer that states ` +
      "what will be true when the task is done, and put the evidence in rationale (docs/plain-language.md)",
  }];
}

// ── VERB-REGISTRY-FILES (W1-T13382 — a task adding a COMMANDS verb declares the registries it touches) ──
// A new `rmd <verb>` also lands a console-parity row and baseline, an operator-guide row, the CLI
// reference and the help suite's inventory name. WARN only: the text match is a heuristic.

/** The registries a new COMMANDS verb must touch beyond src/run-task.ts. */
export const VERB_REGISTRY_FILES: readonly string[] = [
  "scripts/console-parity-ratchet.mjs",
  "scripts/console-parity-baseline.json",
  "docs/operator-guide.md",
  "docs/cli-reference.md",
  "test/help-renders-a-summary-not-a-paragraph.test.ts",
];
/** True when one sentence pairs an add cue with a verb noun and names `rmd <verb>` or COMMANDS. */
function textAddsVerb(text: string): boolean {
  const addCue = /\b(?:add|adds|adding|new|introduc\w*|regist\w*|ship|ships)\b[^.\n]{0,60}\b(?:verb|subcommand|command|COMMANDS)\b/i;
  // Designs often give an imperative invocation alone, without calling it a verb.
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
// Other proof checks never consult a base ref. A pure-path `unit test:` proof on a file already at
// base passes on both trees, grades `executed_stale` in review (`classifyBaseProofOutcome`), and the
// criterion silently falls to the keyword floor.
//
// WARN, NEVER BLOCK: "exists at base" only approximates "passes at base", and repairing a red test
// discriminates fine. Forward references, the common case, MUST stay silent.

/** W1-T2835 — pure-path `unit test:` proofs on files that existed at base. Silent without
 *  {@link LintOpts.pathExistsAtBase} or on a forward reference; WARN-only. */
export function proofBaseDiscriminationViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const pathExistsAtBase = opts.pathExistsAtBase;
  if (!pathExistsAtBase) return []; // no base fact ⇒ no opinion (see the opt's own doc)
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to parse
    if ((c as { kind?: unknown }).kind === "guard") return;
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted) return; // does not parse — proof-dialect's concern, not this one
    // Only the pure-path form: a title or grep pattern cannot be judged by a path predicate.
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
// parseTestTarget runs `escapeRegExp` on a `unit test: <title>` body, so a title using `.` as a
// wildcard matches zero tests and the criterion silently falls to the keyword floor. It reuses the
// injected resolveNameFilteredCandidates that `execWhitelistedProof` calls, so lint and review agree.
// The zero-match warn is narrowed to "has a metacharacter and is not a narrative".
// Why: docs/forensics/task-linter.md#proofnameresolutionviolations (W1-T488, W1-T245/#651).

/** The characters `escapeRegExp` (review.ts) makes inert; used only to name them in the warning. */
const LITERAL_ONLY_METACHARS_RE = /[.*+?^${}()|[\]\\]/g;

/** The distinct regex metacharacters in `rawName`, in first-seen order. */
export function literalOnlyMetacharsIn(rawName: string): string[] {
  return [...new Set(rawName.match(LITERAL_ONLY_METACHARS_RE) ?? [])];
}

/**
 * Whether a title resolving to zero tests is worth reporting. Zero is normal for a test-first task,
 * so only a metacharacter title counts: the dialect matches it literally (`parseTestTarget`), though
 * the author likely meant a pattern. Narratives are left to `proofResolvabilityViolations`.
 *
 * Exported so {@link proofQueueAudit} (lib/proof-queue-audit.ts) asks the same question; the two
 * instruments once disagreed 96-to-0.
 */
export function zeroMatchTitleIsReportable(rawName: string): boolean {
  // Not the high-precision case — see this function's own doc, and the module comment above.
  if (literalOnlyMetacharsIn(rawName).length === 0) return false;
  return !looksLikeScenarioNarrative(rawName);
}

/** Titles resolving to zero tests (narrowed as above) or many files. WARN-only with no override,
 *  since zero may be a forward reference. Silent without the resolver. */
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
// A `unit test:` title, however wrong, parsed until review refused it (#5639/#5680/#5687/#5683).
// This reuses `opts.resolveNameFilteredCandidates`, the reviewer's resolver: MATCH THE EXECUTOR.
// `run-task.ts` wires it only in `--base` mode, so the whole-plan pass and pre-dispatch are silent.
//
// UNLIKE proofNameResolutionViolations, THIS BLOCKS, UNCONDITIONALLY on "absent": it also requires
// `files:` to name a test/ path, so this diff ships the suite and no forward-reference excuse is
// left. Why: docs task-linter.ts (W1-T3639, W1-T488/W1-T497 for the shared resolver).

/** Does `files:` include a test/ path, meaning this diff ships the suite? Absent or empty is false,
 *  and {@link proofUnitTestUnresolvableViolations} then skips the task. */
function declaresTestFile(task: Task): boolean {
  return (task.files ?? []).some((f) => f.startsWith("test/"));
}

/** Name-filtered proofs resolving to zero tests on a task whose `files:` names test/. BLOCK. Silent
 *  without the resolver. */
export function proofUnitTestUnresolvableViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const resolveNameFilteredCandidates = opts.resolveNameFilteredCandidates;
  if (!resolveNameFilteredCandidates) return [];
  // W1-T3730 — A FILING SHIPS NO SUITE, WHATEVER ITS `files:` DECLARES: they name the future build's
  // paths. #5901, a plan-only diff, was refused for "shipping" a suite it did not contain.
  if (opts.planOnlyFiling === true) return [];
  if (!declaresTestFile(task)) return []; // suite not part of this diff — a legitimate forward reference
  const violations: LintViolation[] = [];
  (task.acceptance ?? []).forEach((c, i) => {
    if (c.satisfied_by) return; // Architect-only; no proof text to resolve
    const whitelisted = parseWhitelistedProof(c.proof ?? "");
    if (!whitelisted || whitelisted.kind !== "test" || !whitelisted.nameFiltered) return;
    const rawName = whitelisted.label;
    // The resolver `execWhitelistedProof` calls, so no matching here can disagree with review.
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
// {@link proofBaseDiscriminationViolations} (W1-T2835) judges only paths. TRAP (#5739): when a
// title's file is absent at base, `--test-name-pattern` matches nothing and node still exits 0, so
// the proof reads pass there and review later grades it `executed_stale`.
//
// SHAPE, NOT EXECUTION: the injected resolver only says which file the title is in today. It fires
// when that one file is in this task's `files:` and {@link LintOpts.pathExistsAtBase} says absent.
//
// BLOCK, unlike proof-base-discrimination: no honest base reading exists. Silent absent either.

/** W1-T3651 — titles resolving unambiguously into a `files:` member absent at base. BLOCK; silent
 *  without either injected predicate. */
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
    // The resolver `execWhitelistedProof` calls: it locates the title at HEAD and runs no test.
    const resolution = resolveNameFilteredCandidates(rawName);
    // Zero matches belongs to proof-unit-test-unresolvable; several mean no single home.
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
// buildBaseProofDir copies added tests to base (W1-T3098), so test-only unit proofs read
// executed_stale (#9103, #9120). WARN; PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS promotes new/changed
// shards to BLOCK. Use a grep that misses at base, or kind:guard for preservation.

/** W1-T5662 — a `verify: auto` task whose non-`plan/` `files:` are all under `test/` and whose judged
 *  criteria are all `unit test:` with no `grep:`. If all are guards, those are read: they too pass at
 *  base and the review holds the PR (#23969). WARN; promotion as above. */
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

/** W1-T13439 — A REPORT ONLY A PERSON CAN VERIFY NEVER MERGES ITSELF. A new verify: human shard of
 *  `demonstration:` proofs over docs/ is CAPPED, so auto-merge never arms (#19122, W1-T13352).
 *  Refused at filing unless the prose says `NO-AUTO-VERIFY: <reason>`. */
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

/** The task's prose plus the header its suite will carry, so only a reasoned `@not-a-rule-suite`
 *  marker is used as it. */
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

/** A `files:` adding a rule suite without scripts/census-precheck.mjs cannot write its parity row. An
 *  edited record's base lint carries only `moduleExists`, so that fallback reads old findings as
 *  inherited. */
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

/** Whole-file proofs discriminate only when the task creates the file. Keep old findings advisory;
 *  plan-only promotion blocks newly introduced ones. As with rule-suite scope, base lint uses moduleExists. */
function proofExistingTestFileViolations(task: Task, opts: LintOpts): LintViolation[] {
  const exists = opts.pathExistsAtBase ?? opts.moduleExists;
  if (!exists) return [];
  return (task.acceptance ?? []).flatMap((c, index): LintViolation[] => {
    if (c.satisfied_by || (c as { kind?: unknown }).kind === "guard") return [];
    const path = exactUnitTestTargetPath(c.proof ?? "");
    if (!path || !exists(path)) return [];
    return [{
      check: "proof-existing-test-file",
      severity: "warn",
      message:
        `task ${task.id} criterion ${index + 1} proves its work with the whole test file ${path}, which main already has. ` +
        `Use \`unit test: ${task.id} criterion ${index + 1}\` and give the new test that title; a whole-file proof may pass at base too. ` +
        "For a task that changes only tests, use a grep proof for the new title in that file, because the base run copies test files.",
    }];
  });
}

// ── SHARED-PROOF (W1-T2967 — one proof cannot answer several claims) ──────────────────────
// Advisory: identical proofs may not answer distinct claims, though one falsifier may legitimately
// prove several; say so.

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
// Bind each criterion to a title with task id plus index, or a tag. WARN; baselines block only growth.

export type UnboundCriterionBaseline = Readonly<Record<string, number>>;

// W1-T3217 round 2: the escape and ordinary branches MUST be disjoint. [\s\S] also matched
// backslashes, taking ~55s on an unclosed quote; [^\\] keeps backtracking linear.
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

/** Path-form `unit test:` criteria whose existing file has no title naming them. Silent without a
 *  reader, and on name-filtered proofs and absent targets. */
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
// A criterion added to a MERGED task is never dispatched, reviewed or proven. This checks standing
// rule 21. Merge state and base criteria are I/O, so they arrive through
// {@link LintOpts.postMergeAmendment}; nothing here imports status.ts or an exec surface.
// Why: docs/forensics/task-linter.md#postmergeamendmentviolations.

/** Whitespace-collapsed key on the CLAIM ALONE, so reorders, reflows and proof rewords are not new
 *  criteria. {@link criteriaProofChanged} catches a weakened proof. Why: W1-T1098, W1-T2254. */
function criterionKey(c: AcceptanceCriterion): string {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ");
  return norm(c.claim ?? "");
}

/** Criteria whose claim is absent from `baseCriteria` (added or changed; see {@link criterionKey}).
 *  No base means no additions. */
export function criteriaAdded(
  baseCriteria: AcceptanceCriterion[] | undefined,
  currentCriteria: AcceptanceCriterion[],
): AcceptanceCriterion[] {
  if (!baseCriteria) return [];
  const baseKeys = new Set(baseCriteria.map(criterionKey));
  return currentCriteria.filter((c) => !baseKeys.has(criterionKey(c)));
}

/** Follow-ups that carry an added criterion, keyed like {@link followUpCarriesCriteria}. For message
 *  precision only: `ctx.followUpTaskIds` is every new task in the PR (W1-T2375). */
function followUpTaskIdsCarrying(added: AcceptanceCriterion[], candidateTasks: Task[]): string[] {
  const addedKeys = new Set(added.map(criterionKey));
  return candidateTasks.filter((t) => (t.acceptance ?? []).some((c) => addedKeys.has(criterionKey(c)))).map((t) => t.id);
}

/** True iff every `added` criterion is carried by some candidate, Rule 21's escape hatch. Vacuously
 *  true when empty; the caller scopes `candidateTasks`. */
export function followUpCarriesCriteria(added: AcceptanceCriterion[], candidateTasks: Task[]): boolean {
  if (added.length === 0) return true;
  // EVERY added criterion: `some` let a PR add five to a merged task and carry one.
  // Why: docs/forensics/task-linter.md#followupcarriescriteria.
  const carried = new Set(candidateTasks.flatMap((t) => (t.acceptance ?? []).map(criterionKey)));
  return added.every((c) => carried.has(criterionKey(c)));
}

/** States that an amended parent is only PARTLY superseded and stays dispatchable. A marker, so
 *  nothing is guessed. */
export const PARENT_SURVIVES_MARKER = "PARENT SURVIVES:";

/** Whether the PR states the parent's disposition: blocked (fully superseded), or dispatchable with
 *  {@link PARENT_SURVIVES_MARKER}. Keyed on dispatchability: a `retirement:` field alone leaves it
 *  selectable. Reads head state (`baseTask` unused) and never writes a disposition. Why: W1-T2375. */
export function parentDispositionStated(task: Task, _baseTask?: Task): boolean {
  if (task.status === "blocked") return true;
  const prose = `${task.note ?? ""}\n${task.rationale ?? ""}`;
  return prose.includes(PARENT_SURVIVES_MARKER);
}

/** The task's base-ref shard for {@link blockedDispositionViolations}. Dedicated, so merge-status
 *  context cannot gate it. Undefined means silent. Why: W1-T2487. */
export interface BlockedDispositionContext {
  /** Undefined for a new task or an unresolved base version. */
  baseTask?: Task;
}

/** A `status: "blocked"` task must name one of {@link RETIREMENT_REASONS} when this diff blocks it,
 *  since consumers read the field (W1-T2474). Only the `--base` pass sets the context; an
 *  already-blocked base warns, else it blocks. An illegal value counts as absent. Why: W1-T2487. */
/** Endings that make a dotted word a file or a site. */
const FILE_OR_SITE_WORD = /\.(?:[cm]?[jt]sx?|json|ndjson|ya?ml|md|sh|py|css|html|txt|com|org|io)$/;

/** W1-T18047: a title naming a ledger step says which failure to reduce. A step is read by shape
 *  (`area.what_happened`): loading the registry would reach the daemon
 *  (SERVE_OWN_CODE_DAEMON_INERT_PATHS). */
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
  // A disposition on a runnable record is inert; flag it, and leave the status to the operator.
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
// {@link blockedDispositionViolations} sees only diffed tasks, hiding the standing population. This
// runs unconditionally on the loaded `status`/`retirement`. WARN-ONLY, to avoid the W1-T2481 wedge.
// It names and does not rule.
// Why: docs/forensics/task-linter.md#blockedrecordunruledviolations (W1-T2634, W1-T391).

/** Names each `status: "blocked"` task with no legal `retirement:`. No `opts`, so it can never
 *  block; the message gives both remedies. */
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
// The census above ignores why a task is blocked. This names only tasks that neither an unmet
// dependency ({@link unmetDependencies}, as `assertRunnable` uses) nor `retirement:` unparking
// (W1-T1287) can move. WARN-ONLY: it must not fail a diff that never touched the task.
// Why: plan/tasks.d/W1-T3686-a-task-blocked-by-nothing-and-retired-by-nothing-has-no-path-back.yaml.

/** Ruling-like prose only picks the message below, never whether the task is reported. */
function proseReadsLikeRetirement(task: Task): boolean {
  const prose = `${task.title}\n${task.note ?? ""}\n${task.rationale ?? ""}`;
  return /\bretir(?:e|ed|ement|ing)\b|\bsupersede[ds]?\b|\bsuperseded\b|\bwithdraw(?:n)?\b/i.test(prose);
}

/** A blocked task with no legal `retirement:` and no unmet `depends_on`: a park with no exit. A
 *  genuinely unmet dependency stays silent. Never blocks. */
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

/** W1-T9729: `superseded_by` needs a `retirement:` record and, when known, an id in `planTaskIds`. */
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

/** Merge facts the caller resolves and injects through {@link LintOpts}. */
export interface PostMergeAmendmentContext {
  /** False iff merge status is unresolvable. FAIL OPEN, so a GitHub outage cannot red plan PRs. */
  statusResolvable: boolean;
  /** Derived status is MERGED; only then is an amendment post-merge. */
  merged: boolean;
  /** Base-ref acceptance criteria; undefined makes {@link criteriaAdded} a no-op. */
  baseAcceptance?: AcceptanceCriterion[];
  /** Another changed task carries the added criteria; the caller computes this across the set. */
  followUpFiled: boolean;
  /** Ids of the {@link followUpFiled} tasks, used only to name them in the refusal. */
  followUpTaskIds?: string[];
  /** The follow-up tasks, so the refusal names only carriers ({@link followUpTaskIdsCarrying});
   *  else {@link followUpTaskIds}. Never read by the decision. Why: W1-T2375. */
  followUpTasks?: Task[];
  /** The whole base-ref shard, undefined as {@link baseAcceptance} is. Why: W1-T2254. */
  baseTask?: Task;
}

/** Base-ref state for {@link sizingViolation}'s risk:high `band_meaning` duty.
 *  INVARIANT: this OBJECT's presence, not `baseTask`'s, signals a diff, so a new task differs from a
 *  caller with no diff. Why: W1-T2503, W1-T2254. */
export interface RiskTransitionContext {
  /** `undefined` means looked up and new in this diff, never "didn't look". */
  baseTask: Task | undefined;
}

/** Merged-shard fields something still reads after merge (dispatch, overlap, DAG, ordering, gates,
 *  spend, board), so an edit changes live behaviour. Prose and `hand_built` are excluded. THE TEST is
 *  "does anything read this after the task merges". Why: W1-T2254 §Q1. */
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

/** Renders a value for a message; never used to compare. */
function reportedFieldDisplay(v: unknown): string {
  if (v === undefined) return "(absent)";
  if (typeof v === "string") return JSON.stringify(v);
  return JSON.stringify(v);
}

/** {@link REPORTED_MERGED_FIELDS} entries that differ from base. REPORT ONLY: a merged `files:` must
 *  stay correctable (W1-T2248). */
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

/** Base claims missing now: merged criteria removed, which {@link criteriaAdded} cannot see.
 *  Why: W1-T2254 §(4). */
export function criteriaRemoved(
  baseCriteria: AcceptanceCriterion[] | undefined,
  currentCriteria: AcceptanceCriterion[],
): AcceptanceCriterion[] {
  if (!baseCriteria) return [];
  const currentKeys = new Set(currentCriteria.map(criterionKey));
  return baseCriteria.filter((c) => !currentKeys.has(criterionKey(c)));
}

/** Same {@link criterionKey}, different `proof`: a weakened proof `criteriaAdded` cannot see. */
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

/** Records in `rationale:` that a title claim was falsified. `renderImplementPrompt` reads
 *  `task.prompt ?? task.title`, so the fix must reach `prompt:`. A marker like
 *  {@link PARENT_SURVIVES_MARKER}. Why: W1-T2438. */
export const RATIONALE_CORRECTION_MARKER = "CORRECTS TITLE:";

/** Whether `task.rationale` carries {@link RATIONALE_CORRECTION_MARKER}. */
export function rationaleRecordsCorrection(task: Task): boolean {
  return (task.rationale ?? "").includes(RATIONALE_CORRECTION_MARKER);
}

/** A marked correction with no `prompt:` never reaches a build (W1-T2438). REPORT ONLY; it never
 *  writes a `prompt:`, and ignores the title's text. */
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

/** Criteria a PR adds or changes on a merged task with no follow-up carrying them. Skipped without
 *  {@link LintOpts.postMergeAmendment}. Four report-only checks share the early exits, but
 *  `followUpFiled` does not gate them: {@link mergedFieldChangeViolations}, {@link criteriaRemoved},
 *  {@link criteriaProofChanged} and {@link correctionWithoutPromptViolation}. */
export function postMergeAmendmentViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const ctx = opts.postMergeAmendment;
  if (!ctx) return [];
  if (!ctx.statusResolvable) return []; // fail OPEN on an unreadable derived status
  if (!ctx.merged) return []; // only a merged task's criteria can orphan this way
  const currentCriteria = task.acceptance ?? [];
  const violations: LintViolation[] = [];
  const added = criteriaAdded(ctx.baseAcceptance, currentCriteria);
  // The escape has a second condition: a follow-up alone once left the parent dispatchable for 12h37m
  // and both got built. It conditions the escape, not a new violation (W1-T2375, W1-T2248).
  const dispositionStated = parentDispositionStated(task, ctx.baseTask);
  const escapeAvailable = ctx.followUpFiled && dispositionStated;
  if (added.length > 0 && !escapeAvailable) {
    // Name the carrying subset, else the id list, so the message is never blank (W1-T2375).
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
  // Report-only: name drift past the guarded field and rewrite nothing (W1-T2254).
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
  // Only the frozen title or `prompt:` reaches a build, never `rationale:` (W1-T2438).
  const correction = correctionWithoutPromptViolation(task);
  if (correction) violations.push(correction);
  return violations;
}

// ── PROVENANCE (Rules 16/17) ─────────────────────────────────────────────────
// plan.ts's loader validates and defaults `risk:` but not `origin:`, which every task must name.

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
// Writing a ruling is not ratification, so require verify:human. Trigger only on exact files:
// DECISIONS.md; title-word triggers misfire on the task introducing this check.
// Why: docs/forensics/task-linter.md#rulingverifyviolation (W1-T326, #1302/#1303, W1-T353).

/** The decision log's `files:` path that {@link rulingVerifyViolation} looks for. */
const DECISIONS_LOG_PATH = "DECISIONS.md";

/** A task touching the decision log without verify:human (W1-T326). Trigger A only. */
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
 *  Filing stays legal; unratified dispatch does not. Absent author_class is legacy and passes.
 *  Falsifier: test/a-machine-filed-shard-reads-as-an-operator-ruling.test.ts. */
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
    // DRIFT: the record changed after judgement, so the ruling is stale. Refuse (W1-T2694).
    return {
      check: "machine-author-verify",
      severity: "block",
      message:
        `task ${task.id} carries a risk ruling that does NOT match the record it rides on — ` +
        "the pin is stale, so this shard was edited after it was judged. A ruling clears the " +
        "record it judged and no other. To repark it, in the same change set set verify: human " +
        "and delete the risk_ruling block; the machine-filing judge rules again after merge. " +
        "Never recompute the pin. machine-filing-admission can still refuse the repark: it lands " +
        "only where that check admits a parked record. If isParkedMachineProposal does not " +
        "recognise its origin, take it to the operator (Law 5, W1-T2977).",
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
 * W1-T2977 / W1-T3344 — the digest a `risk_ruling` pins: what the task may do, its authority and
 * evidence context, its proofs and worker instructions. Narrative, bookkeeping and `risk_ruling`
 * are out. Values are NUL-separated and set-like lists have section markers against aliasing.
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
// `overlappingPaths` fails closed on an undeclared `files:`, serialising the lane;
// `undeclaredScopeLast` only demotes. The predicate is restated from it, pinned by test.
// EXEMPT where `isDispatchEligible` refuses first (`t.verify !== "auto"`); it lapses when re-banded.
// Why: docs/forensics/task-linter.md#declaredscopeviolation (W1-T504, W1-T476, W1-T1030).

/** A task with absent or empty `files:`. Exempt while `verify: human`, as above. */
export function declaredScopeViolation(task: Task): LintViolation | undefined {
  if (!(task.files === undefined || task.files.length === 0)) return undefined;
  if (task.verify === "human") return undefined;
  // Dispatch refuses `status: "blocked"` before reading paths, so a blocked record cannot serialise.
  // Keying on `status`, not `retirement:`, breaks a deadlock; un-blocking re-lints it (W1-T2481).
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
// `judgeReview` computes `planOnly = diffFiles.every(isInPlanScope)` and
// `criteriaTampered = !planOnly && criterionFieldTampered(evidence.diff)`. Repairing a record removes
// a `claim:`/`proof:` line, so one path outside plan scope gets the PR refused.
// Only the monolith or a `plan/tasks.d/` shard triggers: broader matching hits ~18 legitimate pairs.
// Why: docs/forensics/task-linter.md#rule15filingviolation (W1-T384, #1295/#1416, W1-T399/#1060).

/** The monolith path {@link rule15FilingViolation} keys on, with {@link TASKS_SHARD_PATH_RE}. */
const TASKS_MONOLITH_PATH = "plan/tasks.yaml";

/** A `plan/tasks.d/` shard (W1-T399), matched like review.ts's `isTaskRecordPath`. It takes `.ya?ml`
 *  as the loader does (R-14, docs/audits/recon-2026-09-05.md), so `.yml` cannot slip past. */
const TASKS_SHARD_PATH_RE = /^plan\/tasks\.d\/[^/]+\.ya?ml$/;

/** True for the monolith or a shard — the two places {@link rule15FilingViolation} treats
 *  as "declares a task record". */
function isTaskRecordFile(f: string): boolean {
  return f === TASKS_MONOLITH_PATH || TASKS_SHARD_PATH_RE.test(f);
}

/** Retired or landed records skip {@link rule15FilingViolation}, so a plan-only withdrawal is not
 *  blocked. Declared locally, as W1-T369 did. */
const NON_OPEN_FILING_STATUSES = new Set<TaskStatus>(["blocked", "merged", "done"]);

/** Landed statuses where {@link sizingViolation} only warns: they never dispatch again (W1-T15273).
 *  `blocked` stays open here. */
const LANDED_SIZING_STATUSES = new Set<TaskStatus>(["merged", "done"]);

/** A task record declared with an out-of-plan path at a `verify` no operator judges: review can only
 *  refuse it. */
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
// A path the design CREATES must be in `files:`, which the scope guard and overlap check read.
// INVARIANT only-a-created-path-is-added: only the first path token after a line-opening `CREATES:`
// is read.

const DESIGN_CREATES_LINE = /^[ \t]*CREATES:[ \t]*(\S+)/gm;

/** The first token of each design line opening `CREATES:`, unquoted and unpunctuated; non-path
 *  tokens such as `<path>` are skipped. */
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

/** A changed, unlanded record that CREATES an uncovered path. Changed-task pass only
 *  ({@link LintOpts.requireDesignInvariantDeclaration}). */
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
// Warns when a mount turn-budget is below the class mean, always injected from real calibration.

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
// Warns on a `priority:` (compareDispatch's first key) that is out of band or on a closed task
// ({@link NON_OPEN_FILING_STATUSES}). It only degrades ordering, so it never blocks. Why: W1-T422.

/** Sanctioned `priority` band; a value outside it still sorts but is likely a typo. */
export const DISPATCH_PRIORITY_MIN = 0;
export const DISPATCH_PRIORITY_MAX = 99;

/** ADVISORY: `priority` outside [0, 99] or on a closed task. Absent is silent. */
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

/** W1-T9328: warn below other open tasks' minimum, to avoid priority inflation (W1-T9323). */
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
// Filing publishes a weakness; SECURITY.md's private-advisory route applies. Match phrases, since
// single words hit 63% of the corpus. The parser drops `design:`. WARN-only, the operator decides.
// Why: docs/forensics/task-linter.md#advisoryroutingviolations (W1-T519).

export interface AdvisoryRoutingMatcher {
  /** Surfaced in the warn message — the category text acceptance criterion 1 checks for. */
  category: string;
  /** PRECISION-FIRST: fire only on a named weakness shape, never a benign bare noun. */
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

/** First matching category of {@link ADVISORY_ROUTING_LEXICON} in title/rationale/note; WARN-only. */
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
// Prose-only promises leave work unowned (W1-T470). REPORT-ONLY with no override: prose cannot tell a
// promise from discussion, and blocking would punish honest wording.

export interface DeferredFollowUpMatcher {
  /** Surfaced in the warn message — the phrase shape acceptance criterion 1 checks for
   *  ("a second PR" / "a follow-up", the two shapes the commissioning session actually saw). */
  category: string;
  /** Require a governing preposition, so bare "follow-up" mentions do not match. */
  pattern: RegExp;
}

/** One row per phrase shape; "the" is excluded, as it usually names a known thing. */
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

/** Any id-shaped token, including sub-shards like W1-T12a; looser than {@link citesTaskId}. */
export const FILED_TASK_ID_IN_TEXT_RE = /\bW\d+-T\d+[a-z]?\b/;

/** The sentence around `text[index]`, whitespace collapsed. */
export function sentenceAround(text: string, index: number): string {
  const before = text.slice(0, index);
  const after = text.slice(index);
  const startBoundary = Math.max(before.lastIndexOf(". "), before.lastIndexOf(".\n"), before.lastIndexOf("\n\n"));
  const start = startBoundary === -1 ? 0 : startBoundary + 1;
  const endMatch = /[.!?](?:\s|$)/.exec(after);
  const end = endMatch ? index + endMatch.index + 1 : text.length;
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

/** Quote each lexicon-matching sentence with no id-shaped token, deduplicated; WARN-only. */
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
// Shared `bestNearDuplicate` over injected corpora. Title similarity is advisory (siblings score
// high); only unanswered near-certain matches block. Learning duplicates block but are unwired.
// Why: docs/forensics/task-linter.md#duplicate-closure (W1-T420, W1-T2486, W1-T403/W1-T1062).

/** Slug shingle width: k=3 missed a duplicate pair and k=1 had 10x false positives.
 *  Why: docs/forensics/task-linter.md#duplicate_slug_shingle_k. */
export const DUPLICATE_SLUG_SHINGLE_K = 2;

/** PURE: a shard path's id and SLUG as a corpus entry; undefined for any other path. */
export function shardSlugFromPath(path: string): DuplicateCorpusEntry | undefined {
  const m = /(?:^|\/)tasks\.d\/(W1-T\d+[a-z]?)-(.+)\.ya?ml$/.exec(path.trim());
  return m ? { id: m[1], text: m[2] } : undefined;
}

/** Slug corpus from changed paths, first per id. Never join titles: they dilute the signal. */
export function planShardSlugCorpus(paths: readonly string[]): DuplicateCorpusEntry[] {
  const byId = new Map<string, DuplicateCorpusEntry>();
  for (const path of paths) {
    const entry = shardSlugFromPath(path);
    if (entry && !byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

/** Caller corpus; `text` is the added slug since W1-T1076, or a legacy title (W1-T420). */
export type OpenTaskTitleCorpus = readonly DuplicateCorpusEntry[];

/** ADVISORY: scores >= cutoff against another entry. Uses `duplicateSlug`/`duplicateShingleK`, else
 *  the title at {@link DEFAULT_SHINGLE_K}. */
export function duplicateTitleViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  const corpus = opts.openTaskTitles;
  if (!corpus || corpus.length === 0) return [];
  const cutoff = opts.duplicateTitleCutoff ?? DEFAULT_DUPLICATE_CUTOFF;
  // Slug else title, never joined; see {@link planShardSlugCorpus}.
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
// W1-T2589's files were a subset of W1-T2581's and lint was silent, so `files:` are compared.

/** A candidate this task's `files:` is compared against; `merged` is external credit from status.ts. */
export interface DuplicateSurfaceCorpusEntry {
  id: string;
  files?: readonly string[];
  status?: string;
  merged?: boolean;
}

/** Statuses that are not live work, so history is not flagged. */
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

/** Minimum overlap: a subset alone flags legitimate single-module pairs. Falsifier: "a pair whose
 *  overlap is a single shared module with different concerns is not reported". Do not add a
 *  task.files.length guard: it cannot see the smaller other shard. */
export const DUPLICATE_SURFACE_MIN_FILES = 2;

/** The trimmed, de-duplicated `files:` set. */
function surfaceOf(files: readonly string[] | undefined): string[] {
  return [...new Set((files ?? []).map((f) => f.trim()).filter(Boolean))].sort();
}

/**
 * ADVISORY: this task's `files:` is a subset of another live shard's. WARN, since legitimate overlaps
 * exist and a human rules. Silent without `opts.openTaskSurfaces` or for a non-live task.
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
    // A subset in either direction counts.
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

/** Cutoff for {@link unansweredDuplicateTitleViolations}'s BLOCKING arm: far above
 *  {@link DEFAULT_DUPLICATE_CUTOFF}'s sibling ceiling, so only near-verbatim restatements block. */
export const NEAR_IDENTITY_DUPLICATE_CUTOFF = 0.9;

/** A corpus entry that can show the other shard answered; `Task` carries no `plan_refs`. */
export interface DuplicateAnswerCorpusEntry extends DuplicateCorpusEntry {
  /** Verbatim `plan_refs`; the other task's exact id clears it. */
  planRefs?: readonly string[];
  /** Rationale prose; naming the other id clears it. */
  rationale?: string;
}

/** `id` is in `refs` exactly, or delimiter-bounded in `text` (`W1-T25` is not `W1-T250`). */
export function citesTaskId(refs: readonly string[] | undefined, text: string | undefined, id: string): boolean {
  if (refs?.includes(id)) return true;
  if (!text) return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^A-Za-z0-9-])${escaped}(?:$|[^A-Za-z0-9-])`, "i").test(text);
}

/** BLOCKING: score >= {@link NEAR_IDENTITY_DUPLICATE_CUTOFF} and neither shard cites the other.
 *  Silent without `opts.openTaskRecords`. Narrowing `files:` cannot answer it. Why: W1-T2486. */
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

/** A distinction naming the matched id, the W1-T365 answerable refusal. */
export interface DuplicateLearningDistinction {
  /** Must equal the matched entry's id for the exemption to apply. */
  existingId: string;
  /** Non-empty prose explaining how the new entry differs. */
  statement: string;
}

/** BLOCKING: a new learning `fact` scores >= cutoff against the active corpus, unless `distinction`
 *  names the match with a non-empty statement. Inputs arrive by parameter. */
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

/** W1-T17982: rendering `<WorldDrive` reaches a component; a type argument (`useRef<Car`) does not. */
const JSX_OPENING = /(?:^|[^\w$])<([A-Z][\w$]*)/;

/** CALL-SITE: code must be REACHED, not merely exist. Tests import it, so no other gate asks. A task
 *  creating a src/ module or adding an export needs a criterion proving a call in another src/ file.
 *  A pattern without the open paren passes on a comment. Only the proof's shape is checked.
 *  Why: docs/forensics/task-linter.md#callsiteviolations (impl-DO, recon-DL, W1-T267, PR #1066). */
export function callSiteViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  // Without a predicate, no opinion: guessing would flag every task that edits a module.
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
 * W1-T3814: a plan-only filing must not add authoring diagnostics and auto-merge. These checks stay
 * WARN elsewhere; this adapter promotes only new findings or those on new shards. Without a base it
 * fails closed.
 */
export const PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS: ReadonlySet<LintCheck> = new Set([
  "shared-proof",
  "proof-existing-test-file",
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

/** MONOLITH-FILING: new tasks go in shards. PR #1060 only prompted an LLM, and `decideTriage` passes a
 *  monolith append. Compare ID SETS, never diff lines, against the base monolith blob. Silent without
 *  `--base`. */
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

/** W1-T9292 — a minted id: prefix, `-T`, digits, optional letter, as `HAND_WORKTREE_TASK_ID_RE` and
 *  `materializeDraftTaskIds` require. */
export const MINTED_TASK_ID_RE = /^[A-Z][A-Z0-9]*-T[0-9]+[A-Za-z]?$/;

/**
 * W1-T9292 — AN UNMINTED ID NEVER LANDS IN THE PLAN (#11378, #11402): id-shaped readers skip it.
 * BLOCK when the diff adds it ({@link LintOpts.addedTaskIds}), else WARN.
 */
export function unmintedTaskIdViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  // No set, no opinion: drafts carry NEW-<n> placeholders by design.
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
 * W1-T14343 — the public catalog takes no new task record ({@link LintOpts.newPublicTaskRecordIds}).
 * The message names the filing verbs, never a repository.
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
  /** W1-T11746 — require `INVARIANT <slug>:` or `NO-INVARIANTS:` design lines. Set only by the
   *  `--base` pass; absent silences {@link invariantSlugViolations}. */
  requireDesignInvariantDeclaration?: boolean;
  /** This checkout's repo name; call-site analysis skips other repos' tasks. */
  localRepoName?: string;
  /** Resolved owner of the task's repository; absent, {@link lintProofTarget} reads it from `localRepoName`. */
  taskRepoOwner?: string;
  /** The task's resolved mount turn-budget — only needed to opt INTO budget-sanity. */
  mountMaxTurns?: number;
  /** The observed class mean, from a real Calibration row — never hardcoded. */
  calibration?: ClassCalibration;
  /** Observed per-class dollar spend for budget_usd calibration. Absent means no opinion. */
  declaredBudgetCalibration?: DeclaredBudgetCalibrationByClass;
  /** {@link proofDialectViolations} severity; default "block". */
  proofDialect?: LintSeverity;
  /** Does a repo path exist? Absent silences {@link callSiteViolations}. */
  moduleExists?: (repoRelPath: string) => boolean;
  /** Exports the diff adds to existing src modules; absent falls back to the new-module trigger. */
  addedExports?: readonly AddedExport[];
  /** Severity for {@link callSiteViolations}. Default "warn" — see the report's retrofit count. */
  callSite?: LintSeverity;
  /** {@link proofResolvabilityViolations} severity; default "block". Pre-dispatch passes "warn",
   *  since a proof may forward-reference a test its PR will create. */
  proofResolvability?: LintSeverity;
  /** Merge state for {@link postMergeAmendmentViolations}; absent skips it. */
  postMergeAmendment?: PostMergeAmendmentContext;
  /** Base context for {@link blockedDispositionViolations}; absent is silent. */
  blockedDisposition?: BlockedDispositionContext;
  /** Base state for {@link sizingViolation}'s `band_meaning` duty ({@link RiskTransitionContext}). */
  riskTransition?: RiskTransitionContext;
  /** Monolith ids new against base (`--base` only); undefined silences
   *  {@link monolithFilingViolations}. */
  newMonolithIds?: ReadonlySet<string>;
  /** W1-T9292 — ids the diff adds, which BLOCK in {@link unmintedTaskIdViolations}; other unminted
   *  ids WARN. From `lint-plan` only; absent is silent. */
  addedTaskIds?: ReadonlySet<string>;
  /** W1-T14343 — ids new to the public catalog while its `catalog.newTasks` row is closed
   *  (src/cli/commands/lint-plan.ts); absent silences {@link newPublicTaskRecordViolations}. */
  newPublicTaskRecordIds?: ReadonlySet<string>;
  /** Severity for {@link monolithFilingViolations}. Default "block" — retrofit cost is zero. */
  monolithFiling?: LintSeverity;
  /** {@link proofScopeViolations} severity; default "warn". */
  proofScope?: LintSeverity;
  /** {@link proofSelfPathViolations} severity; default "warn", "block" under `lint-plan --base`. */
  proofSelfPath?: LintSeverity;
  /** W1-T3730 — is this diff a filing? From `planOnlyDiff` (review.ts), the rule 15 predicate; used by
   *  {@link proofUnitTestUnresolvableViolations}. */
  planOnlyFiling?: boolean;
  creditedBuild?: boolean;
  /** W1-T2835 — did the path exist at base? Absent silences
   *  {@link proofBaseDiscriminationViolations}, {@link proofUnitTestBaseWrapperViolations}
   *  and {@link testPlacementViolations}. */
  pathExistsAtBase?: (repoRelPath: string) => boolean;
  /** W1-T3748 — changed files for {@link creditedFileCoverageViolations}; absent is silent. */
  creditedDiffFiles?: readonly string[];
  /** Paths deleted by the credited build's merge-base diff. */
  creditedDeletedFiles?: readonly string[];
  /** {@link proofBaseDiscriminationViolations} severity; default "warn", and no caller blocks. */
  proofBaseDiscrimination?: LintSeverity;
  baseAcceptance?: AcceptanceCriterion[];
  /** The reviewer's `resolveNameFilteredCandidates`. Absent silences
   *  {@link proofNameResolutionViolations}, {@link proofUnitTestUnresolvableViolations} and
   *  {@link proofUnitTestBaseWrapperViolations}. */
  resolveNameFilteredCandidates?: (rawName: string) => NameFilterResolution;
  /** Open tasks for {@link duplicateTitleViolations}; absent or empty is silent. */
  openTaskTitles?: OpenTaskTitleCorpus;
  /** {@link duplicateTitleViolations} cutoff; default {@link DEFAULT_DUPLICATE_CUTOFF}. */
  duplicateTitleCutoff?: number;
  /** This shard's slug, scored over the title; {@link sizingViolation} falls back to the path. */
  duplicateSlug?: string;
  /** Shingle width; the live caller passes {@link DUPLICATE_SLUG_SHINGLE_K}. */
  duplicateShingleK?: number;
  /** Other shards' declared surfaces, for {@link duplicateSurfaceViolations}. Absent ⇒ silent. */
  openTaskSurfaces?: readonly DuplicateSurfaceCorpusEntry[];
  /** Ids credited merged (`projectPlan`), since a shipped shard keeps `status: queued`. Only the
   *  `--base` pass supplies them, so `lint-plan` stays offline (W1-T367). */
  mergedTaskIds?: ReadonlySet<string>;
  /** Corpus for {@link unansweredDuplicateTitleViolations}, with `planRefs`/`rationale`. */
  openTaskRecords?: readonly DuplicateAnswerCorpusEntry[];
  /** Its cutoff; default {@link NEAR_IDENTITY_DUPLICATE_CUTOFF}. */
  nearIdentityCutoff?: number;
  /** This task's `plan_refs`, passed separately; absent checks only `task.rationale`. */
  taskPlanRefs?: readonly string[];
  /** Today's text of a `grep:` path, for {@link proofGrepUnmatchableViolations},
   *  {@link proofEngineDivergenceViolations} and {@link unboundCriterionViolations}. */
  readGrepProofFile?: (repoRelPath: string) => string | undefined;
  /** W1-T3653 — is a `grep:` target a file, directory or absent ({@link grepProofTargetRefusal})?
   *  Unknown falls back to {@link GREP_TARGET_EXTENSIONLESS}. */
  grepProofTargetKind?: GrepProofTargetReader;
  /** Unbound-criterion counts per test file; growth above them blocks. */
  unboundCriterionBaseline?: UnboundCriterionBaseline;
  machineFilingAdmission?: MachineFilingAdmissionContext;
  /** Repository names a task's `repo:` may carry. Absent ⇒ {@link shardShapeViolations}' repo rule is silent. */
  knownRepos?: ReadonlySet<string>;
  /** Doctrine resolver for {@link doctrineCitationViolations}; changed-tasks pass only. */
  doctrineCitations?: DoctrineCitationFacts;
}

/** Lint one task, aggregating every check below. Injected-predicate checks are no-ops without their
 *  `opts` field. Dispatch-priority, advisory-routing, deferred-follow-up and blocked-record-unruled
 *  always run, and the last three never block. */
/** The build-verification checks, the only ones {@link downgradeBuildVerificationForRetired} lowers.
 *  Retirement discipline, provenance, rule15 and duplicate-title still block a retired record. */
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
  "proof-existing-test-file",
  "proof-unit-test-base-wrapper",
  "proof-test-only-discrimination",
  "rule-suite-precheck-scope",
  "shared-proof",
  "unbound-criterion",
]);

/**
 * A RETIRED RECORD IS NOT GRADED ON PROOFS IT WILL NEVER RUN: a non-open record naming a legal
 * `retirement:` gets the build-verification checks as `warn`, still reported. #5718 showed old-proof
 * debt blocking its own cleanup.
 *
 * Not a {@link STATUS_FLIP_CARVE_TARGETS} carve (W1-T3274): `blocked` must stay in scope so
 * `blockedDispositionViolations` still refuses a flip naming no disposition.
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

/** #12389 — refuses a cited `doctrine/` page that neither exists nor is aliased, unless `files:`
 *  declares it as a forward reference. */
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
// A guarantee living only in design prose can break while proofs stay green (PR #17212). Each
// `INVARIANT <slug>: <statement>` (or `NO-INVARIANTS: <reason>`) maps to exactly one
// `invariant:<slug>` claim with a proof. Only these markers are read, and only when
// {@link LintOpts.requireDesignInvariantDeclaration} is set.
export const INVARIANT_DECL_RE = /^[ \t]*INVARIANT[ \t]+([a-z0-9][a-z0-9-]*)[ \t]*:[ \t]*(\S.*)$/m;
export const NO_INVARIANTS_RE = /^[ \t]*NO-INVARIANTS[ \t]*:[ \t]*([^<\s].*)$/m;
export const INVARIANT_CLAIM_RE = /\binvariant:([a-z0-9][a-z0-9-]*)/;

/** Templates are not declarations: a slug is lower-case alphanumerics and hyphens, and a reason may
 *  not open with `<`. */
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
    const target = lintProofTarget(task, opts);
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

/** W1-T14915 — a unit-tested `invariant:<slug>` claim usually passes at base, so it needs
 *  `kind: guard` or `satisfied_by` (W1-T14876, W1-T14877, W1-T14913). W1-T14817:
 *  PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS blocks it on new or changed shards. The filer picks the kind.
 *  Changed-task pass only. */
function unguardedInvariantViolations(task: Task, opts: LintOpts = {}): LintViolation[] {
  if (opts.requireDesignInvariantDeclaration !== true) return [];
  const out: LintViolation[] = [];
  // The task's registered repo comes from the suite registry, not the checkout's origin, so satellite
  // suite paths read as test proofs. Only this warn uses it.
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

/** W1-T14817 — guards skip head-vs-base, so a source change judged only by guards could merge with
 *  nothing failing on main; test-only tasks are exempt (#13796). WARN, promoted as above. W1-T19879: a diagnose
 *  record's `files:` name the source it reads, and the review holds its pass the same way (#25343). */
function guardsOnlyViolations(task: Task): LintViolation[] {
  if (task.type !== "implement" && task.type !== "diagnose") return [];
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

/** W1-T12832 — was the contract text (design bytes, acceptance length or claims) authored in this
 *  diff, or the task new? Bookkeeping and proofs do not count, so pre-W1-T11746 tasks are not asked.
 *  A declaring task is always checked ({@link declaresDesignInvariant}). */
export function designContractChanged(base: Task | undefined, task: Task): boolean {
  if (base === undefined) return true;
  if ((base.design ?? "") !== (task.design ?? "")) return true;
  const before = base.acceptance ?? [];
  const after = task.acceptance ?? [];
  return before.length !== after.length || before.some((c, i) => c.claim !== after[i]!.claim);
}

/** W1-T16030: a done record without retirement warns unless merged credit says it merged; a `pr:`
 *  number is no evidence, since that PR may have closed. */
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

/** The folder map a computed placement comes from. A tree without it (another repo, a fixture) has no folders to judge. */
const TEST_PLACEMENT_MAP = "scripts/test-placement/subsystem-map.json";

/** W1-T20222: judged at filing only. A task the diff adds, unlanded, with a test known to be new; an edit to a record
 *  that already waits is never refused for a folder it chose earlier. */
function testPlacementViolations(task: Task, opts: LintOpts): LintViolation[] {
  if (!opts.pathExistsAtBase || (task.status !== "queued" && task.status !== "blocked")) return [];
  if (opts.addedTaskIds?.has(task.id) !== true || !opts.pathExistsAtBase(TEST_PLACEMENT_MAP)) return [];
  if (opts.mergedTaskIds?.has(task.id) === true) return [];
  if (opts.postMergeAmendment?.statusResolvable === true && opts.postMergeAmendment.merged) return [];
  const files = task.files ?? [];
  const out: LintViolation[] = [];
  for (const path of files) {
    if (!/^test\/[\w./-]+\.test\.ts$/.test(path) || opts.pathExistsAtBase(path)) continue;
    const slug = posix.basename(path, ".test.ts");
    const folder = computedTestFolder(slug, files, slug);
    if (posix.dirname(path) === `test/${folder}`) continue;
    // W1-T20431: with no evidence the computed folder is a fallback, not a finding. The draft rule takes any mapped folder then too.
    if (isPlacedTestPath(path) &&
      placeTest({ imports: placementImports(files), name: slug, kind: "unit" }, placementSubsystemMap()).confidence === "none") continue;
    out.push({
      check: "placement-divergence",
      severity: "block",
      message: `task ${task.id}: new test ${JSON.stringify(path)} is outside its computed folder; ` +
        `use ${JSON.stringify(`test/${folder}/${slug}.test.ts`)} (\`rmd test-place\` prints placement for an existing test)`,
    });
  }
  return out;
}

function guardReviewRestsOnBodyWarnings(task: Task): LintViolation[] {
  return (task.acceptance ?? []).flatMap((c, i) =>
    (c as { kind?: unknown }).kind === "guard" ? [{
      check: "guard-review-rests-on-body" as const,
      severity: "warn" as const,
      message: `criterion ${i + 1} ("${c.claim}") is a guard: the reviewer re-runs its proof at the merge base, ` +
        "where it passes by design, so the criterion is judged on the PR body's keyword floor; " +
        `state the claim and name its proof (${c.proof ?? "no proof supplied"}) in the PR body before the first review.`,
    }] : []);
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
  violations.push(...criterionConflictViolations(task, opts));
  violations.push(...recordTaskViolations(task));
  violations.push(...proofNameResolutionViolations(task, opts));
  violations.push(...proofUnitTestUnresolvableViolations(task, opts));
  violations.push(...proofExistingTestFileViolations(task, opts));
  violations.push(...creditedTestPathViolations(task, opts));
  violations.push(...creditedFileCoverageViolations(task, opts));
  violations.push(...verbRegistryFilesViolations(task));
  violations.push(...operatorBuildViolations(task, opts));
  violations.push(...taskTitleViolations(task, opts));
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
  violations.push(...guardReviewRestsOnBodyWarnings(task));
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
  violations.push(...testPlacementViolations(task, opts));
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
  // LAST, so it sees every violation and lowers only retired records' build-verification blocks.
  const graded = downgradeBuildVerificationForRetired(task, violations);
  return { ok: graded.every((v) => v.severity !== "block"), violations: graded };
}

/** Lint in plan order. Derives the surface corpus unless `optsFor` supplies one (`[]` opts out;
 *  W1-T2676). `only` narrows results, never the comparison corpus (W1-T3710). Warn-only findings
 *  cannot fail a task (W1-T3686). */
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

/** Split plan yaml into per-task raw blocks by id (first-line `- id:`, else `  id:`), trailing
 *  whitespace trimmed; a block with neither is skipped. Why: W1-T428, W1-T15674. */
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
 *  fixture_forensics, so a design-only edit once checked zero tasks. */
export function rawChangedTaskIds(oldTexts: readonly string[], newTexts: readonly string[]): Set<string> {
  const oldBlocks = mergeTaskBlockTexts(oldTexts);
  const newBlocks = mergeTaskBlockTexts(newTexts);
  const changed = new Set<string>();
  for (const [id, block] of newBlocks) if (oldBlocks.get(id) !== block) changed.add(id);
  for (const id of oldBlocks.keys()) if (!newBlocks.has(id)) changed.add(id);
  return changed;
}

/** Id→raw-block fold shared by {@link rawChangedTaskIds} and {@link statusFlipOnlyTaskIds}; later
 *  texts win. */
function mergeTaskBlockTexts(texts: readonly string[]): Map<string, string> {
  const all = new Map<string, string>();
  for (const t of texts) for (const [id, block] of splitTaskRecordBlocks(t)) all.set(id, block);
  return all;
}

/** Matches a top-level `status:` line; the indent excludes nested prose (W1-T3274). Exported for
 *  test/a-status-flip-is-not-a-task-edit.test.ts (W1-T2317). */
export const STATUS_LINE_RE = /^( {2}status:)[ \t]*(\S+)[ \t]*$/m;

/** Carvable landed statuses, narrower than {@link NON_OPEN_FILING_STATUSES}. NEVER carve `blocked`:
 *  blockedDispositionViolations must see it. Falsifier:
 *  test/a-blocked-task-must-name-its-disposition.test.ts criterion 1. */
const STATUS_FLIP_CARVE_TARGETS = new Set<TaskStatus>(["merged", "done"]);

/** W1-T3274: ids whose ONLY raw edit flips status to `merged`/`done`; `lint-plan --base` drops them
 *  so reconciliation inherits no old debt (#4846). Compares raw bytes outside the status line. Never
 *  carves new, removed, open-status or `blocked` ids. */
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

/** Ids new or changed between snapshots by deep value, scoping CI to the PR's own edit (W1-T20d). */
export function changedTaskIds(oldTasks: Task[], newTasks: Task[]): Set<string> {
  const oldById = new Map(oldTasks.map((t) => [t.id, t]));
  const changed = new Set<string>();
  for (const t of newTasks) {
    const old = oldById.get(t.id);
    if (!old || comparableRecord(old) !== comparableRecord(t)) changed.add(t.id);
  }
  return changed;
}

/** Declared content only: parser provenance like {@link Task.sourcePath} differs by read path and once
 *  checked all 1592 tasks (W1-T2920). */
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
// #271 false-green: bin/rmd linted its install tree, not cwd's worktree. Refuse an out-of-root
// --plan and print the opened file's path and hash.

/** True iff `candidate` is outside `root`. Both must be absolute; no symlinks are followed. */
export function isPathOutsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === ".." || rel.startsWith(`..${sep}`);
}

/** `<abs path> (sha256:<12 hex>)`, printed so a gate's output shows which file it opened. */
export function formatReadIdentity(absPath: string, raw: string): string {
  const hash = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12);
  return `${absPath} (sha256:${hash})`;
}

/** W1-T3099 — `lint-plan --base` uses `rmd preflight`'s rule-15 function, re-exported so two copies
 *  cannot drift. */
export { rule15SplitViolation, RULE_15_SPLIT_REMEDY, type Rule15SplitVerdict } from "./ci-parity.js";

// ── A PLAN APART FROM ITS CODE (W1-T12171) ──────────────────────────────────
// `lint-plan --code-root <dir>`: the plan lives in one checkout and the code it names in another.

/** Plan files of one checkout: the path relative to the checkout, to the file's text. The monolith comes first. */
export type PlanFiles = ReadonlyMap<string, string>;

/** The plan in `files`, labelling source paths `label(rel)`. {@link assertDependenciesKnown} judges
 *  dependencies across both plans. */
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

/** Moved tasks: files equal to the code root plan's, or equal once the one moved_from line is removed
 *  (W1-T13680). `root` holds `task.sourcePath`. */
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

/** Ids both plans hold with different record bytes, with paths, sorted by id. A record equal once its
 *  moved_from line is removed is a move (W1-T13680). */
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
