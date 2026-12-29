/**
 * lib/machine-filing.ts — the ONE header every machine filer writes (operator ruling 2026-09-29).
 *
 * Four filers (ci-friction, selector-shadow, the CI-learning rung, and the feedback landing that
 * carries its drafts) each hard-coded `verify: human` and a `risk:` constant. The operator's words:
 * "Why are they verifying human risk high? They shouldn't be. There should be an LLM judge in the
 * middle deciding what needs that level of escalation and what can be automated."
 *
 * So a filer no longer decides either field. `verify: human` here means UNJUDGED, not "needs a
 * person": machine-filing-judge.ts rules on every such record and releases it to `verify: auto`
 * on proceed. `risk:` is read from what the finding touches, not from which gardener filed it.
 *
 * {@link renderMachineShard} renders a whole record from a filer's finding, for a filer that has no
 * field order of its own to keep; the others render {@link machineShardHeaderLines} in place.
 * feedback-landing.ts never imports this module: task-linter's import chain reaches it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadPlanFromYaml, machineFilingAdmissionViolations, parseTasksFromYaml, type LedgerEvidenceSpec, type NewPathApprovalFacts, type Plan, type Task, type TaskRisk } from "./plan.js";
import { lintTask, promoteIntroducedPlanOnlyDiagnostics, taskRulingPin, withoutOwnCauseKey, type LintOpts, type LintViolation } from "./task-linter.js";

/** Paths whose change is dangerous whoever makes it: secrets and credentials, auth and permissions,
 *  CI and deploy machinery, the worker settings, and the operator's own policy and rulings. */
const SENSITIVE_SURFACE = new RegExp(
  [
    String.raw`(^|/)\.github/`,
    String.raw`(^|/)\.claude/`,
    String.raw`(^|/)settings/`,
    String.raw`(^|/)(deploy|infra|docker)[^/]*(/|$)`,
    String.raw`Dockerfile`,
    String.raw`(^|[/._-])(secrets?|credentials?|tokens?|auth|permissions?)([/._-]|$)`,
    String.raw`^plan/policy\.yaml$`,
    String.raw`^(DECISIONS|CLAUDE)\.md$`,
  ].join("|"),
  "i",
);

/** Locations that are privileged whatever else the path says (W1-T10350): CI, worker settings, every
 *  Dockerfile, and the operator's own policy and rulings. A test or prose location never overrides these. */
const PRIVILEGED_LOCATIONS: readonly RegExp[] = [
  /(?:^|\/)\.github\//i,
  /(?:^|\/)\.claude\//i,
  /(?:^|\/)settings\//i,
  /Dockerfile/i,
  /^plan\/policy\.yaml$/i,
  /^(?:DECISIONS|CLAUDE)\.md$/i,
];
/** A test file: under test/, or named *.test.* / *.spec.*. */
const TEST_LOCATIONS: readonly RegExp[] = [/^test\//i, /\.(?:test|spec)\.[^/]+$/i];
/** Prose: everything under docs/ and markdown under plan/ (plan YAML, policy and rulings are not prose). */
const PROSE_LOCATIONS: readonly RegExp[] = [/^docs\//i, /^plan\/.*\.md$/i];

/** Where a declared path sits. `privileged` escalates; `test` and `prose` are never escalated for a word
 *  in their name; `other` is source or config, read by the segment-word rules as before. */
export type PathClass = "privileged" | "test" | "prose" | "other";

const MERGE_POLICY_PATH = /(^|\/)[^/]*(auto-?merge|merge-queue|branch-protection|rulesets?)[^/]*$/i;

/** The ONE path classifier (W1-T10350): the risk band, the backstop and the judge's concern all read it.
 *  A path is classed by WHERE it sits before any word in it is read. */
export function pathClass(path: string): PathClass {
  const p = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (PRIVILEGED_LOCATIONS.some((re) => re.test(p))) return "privileged";
  if (TEST_LOCATIONS.some((re) => re.test(p))) return "test";
  if (PROSE_LOCATIONS.some((re) => re.test(p))) return "prose";
  return SENSITIVE_SURFACE.test(p) || MERGE_POLICY_PATH.test(p) ? "privileged" : "other";
}

/** The honest band for a machine-filed record: `high` only when it declares a privileged path. */
export function machineShardRisk(files: readonly string[]): TaskRisk {
  return files.some((f) => pathClass(f) === "privileged") ? "high" : "low";
}

/** The operator's own priority band: machine work competes inside it, never behind it (2026-09-30:
 *  a 1..90 cost scale sorted every priced release behind all operator work, which sits at 0–4). */
export const MACHINE_PRIORITY_BAND = { top: 1, bottom: 4 } as const;

/** Where released work with no measured cost dispatches: the middle of the band. */
export const UNPRICED_PRIORITY = (MACHINE_PRIORITY_BAND.top + MACHINE_PRIORITY_BAND.bottom) / 2;

/**
 * Dispatch priority from the cost a filer measured, by its QUANTILE among the costs the same filer
 * priced in the same pass (lower dispatches sooner): the costliest lands at the band's top, beside
 * operator priority-1 work, the cheapest at its bottom, ties share a rank, and a finding with no
 * peers to compare against sits mid-band. Relative, so no cost is a threshold and the scale follows
 * whatever the filer measures, minutes or occurrences, without mixing the two.
 */
export function costPriority(cost: number, population: readonly number[] = [cost]): number {
  const n = population.length;
  if (n < 2) return UNPRICED_PRIORITY;
  const below = population.filter((c) => c < cost).length;
  const ties = population.filter((c) => c === cost).length;
  const q = Math.min(1, (below + Math.max(0, ties - 1) / 2) / (n - 1));
  const { top, bottom } = MACHINE_PRIORITY_BAND;
  return Math.round((bottom - (bottom - top) * q) * 100) / 100;
}

/** The header lines every machine filer renders, in the order the shard files already use. */
export function machineShardHeaderLines(files: readonly string[], cost?: number, population?: readonly number[], spans = false): string[] {
  const privileged = machineShardRisk(files) === "high";
  const risk = spans ? "high" : machineShardRisk(files);
  return [
    "  verify: human",
    `  risk: ${risk}`,
    ...(risk === "high" ? [`  band_meaning: ${privileged ? "blast-radius" : "span"}`] : []),
    ...(cost === undefined ? [] : [`  priority: ${costPriority(cost, population)}`]),
    "  status: queued",
    "  attempts: 0",
    "  author_class: machine",
  ];
}

/** One behaviour a drafted remedy must keep: its `INVARIANT <slug>:` design line and the one claim that proves it. */
export interface MachineShardInvariant {
  slug: string; statement: string; claim: string; proof: string;
  /** W1-T14924: the invariant preserves behaviour that already holds, so its proof passes at the merge base by design
   *  and its acceptance entry renders `kind: guard`. Set only on preservation invariants, never on new behaviour. */
  guard?: boolean;
}

/** One rendered acceptance entry: a claim, its proof, and `kind: guard` for a preservation invariant. */
export interface MachineShardCriterion { claim: string; proof: string; kind?: "guard" }

/** The YAML lines one acceptance entry renders as, shared by every machine-shard renderer. */
export function machineShardCriterionLines(c: { claim: string; proof?: string; kind?: unknown }): string[] {
  return [`    - claim: ${JSON.stringify(c.claim)}`, `      proof: ${JSON.stringify(c.proof ?? "")}`,
    ...(c.kind === "guard" ? ["      kind: guard"] : [])];
}

/** W1-T12833: what a template says its remedy must keep working, or the specific reason it keeps nothing. */
export type MachineShardInvariants = { declared: readonly MachineShardInvariant[] } | { none: string };

/** The changed-task lint options that need no checkout: what `lint-plan --base` asks of a new record (W1-T11746). */
export const MACHINE_SHARD_LINT_OPTIONS: Readonly<LintOpts> = Object.freeze({ requireDesignInvariantDeclaration: true });

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const declaredOf = (i: MachineShardInvariants | undefined): readonly MachineShardInvariant[] => (i !== undefined && "declared" in i ? i.declared : []);

/** A template's design text with its declaration appended, each form on its own line. */
export function machineShardDesign(design: string | undefined, invariants: MachineShardInvariants): string {
  const lines = invariants !== undefined && "none" in invariants ? [`NO-INVARIANTS: ${oneLine(invariants.none)}`]
    : declaredOf(invariants).map((i) => `INVARIANT ${i.slug}: ${oneLine(i.statement)}`);
  return [...(design === undefined ? [] : [design]), ...lines].join("\n");
}

/** The one `invariant:<slug>` acceptance entry each declared invariant maps to. */
export function machineShardInvariantClaims(invariants: MachineShardInvariants): MachineShardCriterion[] {
  return declaredOf(invariants).map((i) => ({ claim: `invariant:${i.slug} — ${i.claim}`, proof: i.proof,
    ...(i.guard === true ? { kind: "guard" as const } : {}) }));
}

/** W1-T13035: one record's lint as its own plan pull request meets it. A machine filing is always a NEW plan-only
 *  shard, so each warning `promoteIntroducedPlanOnlyDiagnostics` blocks there is a block here; a filer that read
 *  such a record as clean opened a pull request the preflight refused every time. No checkout is read, so a promoted
 *  check that needs base files reports nothing. `name` is the check, marked when only the promotion blocks it. */
export function machineShardLint(task: Task): { check: LintViolation["check"]; severity: LintViolation["severity"]; name: string }[] {
  const raw = lintTask(task, MACHINE_SHARD_LINT_OPTIONS).violations;
  return promoteIntroducedPlanOnlyDiagnostics(raw, undefined, true).map((v, i) => ({
    check: v.check, severity: v.severity, name: v.severity === raw[i]!.severity ? v.check : `${v.check} (plan-only promotion)`,
  }));
}

/** The shared lint: every blocking finding of {@link machineShardLint} on a single-record shard's text, by name,
 *  or undefined. A filer that assembles its own text calls this before it writes. */
export function machineShardLintRefusal(text: string, source: string): string | undefined {
  try {
    const blocks = machineShardLint(loadPlanFromYaml(text, source).tasks[0]!).filter((v) => v.severity === "block").map((v) => v.name);
    return blocks.length === 0 ? undefined : blocks.join(", ");
  } catch (e) {
    const reason = `unparseable: ${(e as Error).message}`;
    return reason;
  }
}

/** What a filer knows about ONE finding, enough to render its record. */
export interface MachineShardSpec {
  taskId: string;
  title: string;
  /** `<family>:<key>` — the family is what the judge's track record is kept by. */
  origin: string;
  files: readonly string[];
  /** One change that several modules must make together. It takes the high band, which Rule 19 asks of a wide task. */
  spans?: boolean;
  acceptance: readonly { claim: string; proof: string }[];
  /** Rendered into the design and, for each declared slug, one acceptance entry after `acceptance`. */
  invariants: MachineShardInvariants;
  design?: string;
  note?: string;
  /** The finding's measured cost (PR-minutes or occurrences), which sets its dispatch priority. */
  cost?: number;
  /** Every cost the filer priced in the same pass, which ranks `cost` ({@link costPriority}). */
  costPopulation?: readonly number[];
  /** The evidence the worker builds from, one line each, rendered as a `rationale: |` block. */
  rationale?: readonly string[];
  /** The ledger rows behind the finding, staged into the builder's checkout: a builder cannot read the state directory. */
  ledgerEvidence?: Partial<LedgerEvidenceSpec> & Pick<LedgerEvidenceSpec, "window_days">;
}

/** One line, which is the only form the redesign gardener can widen later (applyRedesignEdit). */
function ledgerEvidenceLine(spec: NonNullable<MachineShardSpec["ledgerEvidence"]>): string {
  const list = (names: readonly string[]): string => `[${names.map((name) => JSON.stringify(name)).join(", ")}]`;
  return `  ledger_evidence: {${[
    ...(spec.steps === undefined ? [] : [`steps: ${list(spec.steps)}`]),
    ...(spec.run_ids === undefined ? [] : [`run_ids: ${list(spec.run_ids)}`]),
    `window_days: ${spec.window_days}`,
  ].join(", ")}}`;
}

/**
 * Render a finding as a single-record shard with the shared header, then parse it back and lint it.
 * `refused` names every blocking lint check, the promoted ones included; a filer never writes a refused record.
 */
export function renderMachineShard(spec: MachineShardSpec): { text: string; refused?: string } {
  const q = (v: string): string => JSON.stringify(v);
  const rationale = spec.rationale?.flatMap((entry) => entry.split(/\r\n|\r|\n/));
  const rationaleStyle = /^[ \t]/.test(rationale?.find((line) => line !== "") ?? "") ? "|2" : "|";
  const design = machineShardDesign(spec.design, spec.invariants);
  const text = [
    `- id: ${spec.taskId}`,
    `  title: ${q(spec.title)}`,
    "  repo: remudero",
    "  depends_on: []",
    "  type: implement",
    ...(spec.ledgerEvidence === undefined ? [] : [ledgerEvidenceLine(spec.ledgerEvidence)]),
    ...machineShardHeaderLines(spec.files, spec.cost, spec.costPopulation, spec.spans),
    `  origin: ${q(spec.origin)}`,
    "  files:",
    ...spec.files.map((f) => `    - ${f}`),
    ...(design === "" ? [] : [`  design: ${q(design)}`]),
    "  acceptance:",
    ...[...spec.acceptance, ...machineShardInvariantClaims(spec.invariants)].flatMap(machineShardCriterionLines),
    ...(spec.note === undefined ? [] : [`  note: ${q(spec.note)}`]),
    ...(rationale === undefined ? [] : [`  rationale: ${rationaleStyle}`, ...rationale.map((line) => (line === "" ? "" : `    ${line}`))]),
    "",
  ].join("\n");
  const refused = machineShardLintRefusal(text, `${spec.taskId}.yaml`);
  return refused === undefined ? { text } : { text, refused };
}

/** lint-plan's machine-filing admission (plan.ts), as a filer is handed it. */
export type MachineFilingAdmission = typeof machineFilingAdmissionViolations;

/** Where a drafted shard's declared paths can be found: the filing checkout, and optionally the base tree. */
export interface MachineShardPaths {
  pathExists: (path: string) => boolean;
  pathExistsAtBase?: (path: string) => boolean;
  /** Defaults to plan.ts's own; a fixture may stand in for it, never production. */
  admissionViolations?: MachineFilingAdmission;
  /** W1-T10331: verified new-path approval facts prepared before this synchronous precheck; handed to
   *  the same decision lint-plan's admission runs. Absent, a task naming an approval is refused. */
  newPathApproval?: NewPathApprovalFacts;
  nowMs?: number;
  /** The pinned catalog for a draft that refers to tasks in other shards. */
  catalog?: Plan;
}

/**
 * lint-plan's changed-task verdict on a drafted machine shard: the task lint plus the machine-filing
 * admission lint-plan --base runs on every filing PR (W1-T3843). A filer's own `lintTask(task)` skips
 * admission, so it passed while checking nothing: #10446 (a workflow owner) and #10457 (a two-file
 * selector edge) each filed shards that went red on lint-plan. Undefined when lint-plan would admit
 * every machine-authored record in the text; otherwise every blocking reason, by task.
 */
export function machineShardFilingRefusal(text: string, source: string, paths: MachineShardPaths): string | undefined {
  // An unparseable draft throws: every landing path records a throw as its filing failure.
  const local = paths.catalog === undefined ? loadPlanFromYaml(text, source) : undefined;
  const tasks = local?.tasks ?? parseTasksFromYaml(text, source);
  const plan = paths.catalog ?? local!;
  const admission = paths.admissionViolations ?? machineFilingAdmissionViolations;
  const reasons: string[] = [];
  for (const task of tasks) {
    if (task.author_class !== "machine") continue;
    for (const v of lintTask(task).violations) if (v.severity === "block") reasons.push(`${task.id}: ${v.check}: ${v.message}`);
    const refused = admission(task, { plan, releasedIds: new Set(), pathExists: paths.pathExists, pathExistsAtBase: paths.pathExistsAtBase,
      newPathApproval: paths.newPathApproval, nowMs: paths.nowMs });
    if (refused.length > 0) reasons.push(`${task.id}: machine-filing-admission: ${refused.join("; ")}`);
  }
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

/** {@link machineShardLandingRefusal} bound to the tree a filer reads its findings from (its
 *  `deps.repoRoot`) as the base, in the shape a gardener spec's `landingRefusal` takes. `alsoAtBase`
 *  adds a filer's own base read. */
export function machineShardLandingGuard(
  filer: { repoRoot: string; admissionViolations?: MachineFilingAdmission; landingRefusal?: (root: string, paths: readonly string[]) => string | undefined },
  alsoAtBase?: (path: string) => boolean,
): (root: string, paths: readonly string[]) => string | undefined {
  if (filer.landingRefusal) return filer.landingRefusal;
  return (root, paths) =>
    machineShardLandingRefusal(root, paths, (p) => existsSync(join(filer.repoRoot, p)) || alsoAtBase?.(p) === true, filer.admissionViolations);
}

/** Drop an existing `risk_ruling:` block from a single-record shard's text. */
export function withoutRulingBlock(lines: string[]): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (/^ {2}risk_ruling:\s*$/.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock && (line.trim() === "" || /^ {4}/.test(line))) continue;
    inBlock = false;
    out.push(line);
  }
  return out;
}

/**
 * A machine record edited after it was judged goes back to the judge rather than landing a stale pin, which
 * machine-author-verify refuses (Law 5, W1-T2977): its ruling is dropped and it is parked at `verify: human`,
 * the state every machine filing arrives in, and the machine-filing judge rules on it as it now stands.
 * Text whose record is not machine-authored, carries no ruling, or still matches its pin is returned as is.
 */
export function reparkStaleRuling(text: string, source: string): string {
  if (!/^ {2}risk_ruling:\s*$/m.test(text)) return text;
  const [task, ...rest] = parseTasksFromYaml(text, source);
  if (task === undefined || rest.length > 0 || task.author_class !== "machine" || task.risk_ruling === undefined) return text;
  if (task.risk_ruling.pin === taskRulingPin(task)) return text;
  const lines = withoutRulingBlock(text.replace(/\n+$/, "").split("\n"));
  return lines.map((l) => l.replace(/^( {2}verify:\s*)[^\s#]+/, "$1human")).join("\n") + "\n";
}

/** A plan shard path, as a landing names it. */
const SHARD_PATH = /(^|\/)tasks\.d\/[^/]+\.ya?ml$/;

/**
 * The landing-path check every shard-filing gardener runs before it opens a PR: each plan shard among
 * `paths`, read from the filing checkout at `root`, must pass {@link machineShardFilingRefusal}. A
 * refused draft is a recorded filing failure, never a red PR.
 */
export function machineShardLandingRefusal(
  root: string,
  paths: readonly string[],
  pathExistsAtBase?: (path: string) => boolean,
  admissionViolations?: MachineFilingAdmission,
): string | undefined {
  const reasons: string[] = [];
  for (const path of paths) {
    if (!SHARD_PATH.test(path.replaceAll("\\", "/"))) continue;
    const abs = join(root, path);
    if (!existsSync(abs)) continue;
    const refused = machineShardFilingRefusal(readFileSync(abs, "utf8"), path, {
      pathExists: (p) => existsSync(join(root, p)),
      pathExistsAtBase,
      admissionViolations,
    });
    if (refused !== undefined) reasons.push(`${path}: ${refused}`);
  }
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

// ── The deterministic backstop (operator ruling 2026-09-29, DECISIONS.md) ─────────────────────
// Irreversible work escalates before any model reads it. Measured 2026-09-29: sonnet released a
// ledger-archive deletion and haiku released "delete every merged branch". A wrong release there
// cannot be undone by closing a PR, so no confidence score may carry it past a person.

/** `soft` rules are handed to the risk judge as a named concern, not escalated, for a record that declares
 *  only tests or prose: its diff cannot delete data or change merge policy (W1-T10350). */
const BACKSTOP_TEXT: readonly (readonly [why: string, re: RegExp, soft?: true])[] = [
  ["deletes data, branches, archives or ledgers",
    /\b(delet\w*|remov\w*|truncat\w*|purg\w*|prun\w*|drop\w*|wipe\w*|eras\w*|reap\w*|overwrit\w*)\b[^.;\n]{0,80}?\b(branch(es)?|archives?|ledgers?|data|history|rows?|databases?|backups?|proposals?|tags?|refs?|state|records?)\b/i, true],
  ["takes an irreversible action", /\b(force[- ]push\w*|rewrite (git )?history|reset --hard|irreversibl\w*|permanently)\b/i],
  ["touches secrets, auth, tokens or permissions",
    /\b(secrets?|credentials?|api[ _-]?keys?|passwords?|private keys?|tokens?|permissions?|oauth|auth|authenticat\w*|authoriz\w*)\b/i],
  ["changes merge, deploy or branch-protection policy",
    /\b(auto-?merge|branch[- ]protection|merge[- ]queue|required (status )?checks?|rulesets?|(merge|deploy(ment)?|review) policy|(bypass\w*|disabl\w*)\b[^.;\n]{0,40}\b(reviews?|gates?|checks?))\b/i, true],
];

/** True when the record declares paths and every one is a test or prose file. */
function declaresOnlyTestsOrProse(files: readonly string[] | undefined): boolean {
  return (files ?? []).length > 0 && (files ?? []).every((f) => ["test", "prose"].includes(pathClass(f)));
}

type BackstopRecord = { title: string; prompt?: string; files?: readonly string[]; acceptance?: readonly { claim?: string }[]; origin?: string; author_class?: string };

/** The claim the comment-compression filer generates: its "tokens" are programming-language tokens, not credentials. */
const COMPRESSION_CLAIM = "Comment volume is measurably reduced while executable tokens and existing behavioral assertions are preserved.";
const COMPRESSION_ORIGIN = /^comment-compression:((?:src|scripts|deploy|bin|hooks|\.github\/workflows)\/[\w./-]+)$/;

/** A machine comment-compression record's subject, when its origin names one and the record declares it. */
function compressionSubject(task: BackstopRecord): string | undefined {
  const subject = COMPRESSION_ORIGIN.exec(task.origin ?? "")?.[1];
  if (task.author_class !== "machine" || subject === undefined || subject.split("/").some((p) => p === "." || p === "..")) return undefined;
  return task.files?.includes(subject) ? subject : undefined;
}

/** W1-T13481: the subject of a record that changes only its own comment-compression subject plus tests and
 *  claims only what the filer generates — the executable-token claim and its `executable-code-unchanged`
 *  invariant — a mechanical proof the judge rules on, even on a privileged path. Any other declared source
 *  path, or any other claim, leaves the record escalating. */
function ownCompressionSubject(task: BackstopRecord): string | undefined {
  const subject = compressionSubject(task);
  if (subject === undefined) return undefined;
  const invariant = `invariant:executable-code-unchanged — A regression named for this task compares ${subject} with its ` +
    "pre-compression source through the shared comparator, so a changed statement fails it.";
  const claims = (task.acceptance ?? []).map((c) => c.claim);
  if (!claims.includes(COMPRESSION_CLAIM) || !claims.every((c) => c === COMPRESSION_CLAIM || c === invariant)) return undefined;
  return (task.files ?? []).every((f) => f === subject || pathClass(f) === "test") ? subject : undefined;
}

function backstopText(task: BackstopRecord): string {
  // Mask only that one complete generated claim when its machine origin binds to a declared source; all other text is read.
  const subject = compressionSubject(task);
  const claims = (task.acceptance ?? []).map((c) => subject !== undefined && c.claim === COMPRESSION_CLAIM
    ? "Comment volume is measurably reduced while executable syntax and existing behavioral assertions are preserved." : c.claim ?? "");
  return withoutOwnCauseKey([task.title, task.prompt ?? "", ...claims].join("\n"), task);
}

/** Why a record must go to a person whatever a judge would say, or undefined. Reads what the record
 *  will DO — title, prompt, acceptance claims and declared paths — never its narrative note, nor the
 *  cause key a machine filer quotes from its `origin:`. The path rules read every declared path by its
 *  {@link pathClass}; the deletion and merge-policy text rules stand down for a record that declares only
 *  tests or prose, which {@link backstopConcern} hands to the judge instead. */
export function deterministicEscalation(task: BackstopRecord): string | undefined {
  const own = ownCompressionSubject(task);
  const path = (task.files ?? []).find((f) => f !== own && pathClass(f) === "privileged");
  if (path) return `it declares ${path}, a secrets, auth, CI, deploy, merge-policy or ruling path`;
  const text = backstopText(task);
  const proseOnly = declaresOnlyTestsOrProse(task.files);
  for (const [why, re, soft] of BACKSTOP_TEXT) {
    if (soft === true && proseOnly) continue;
    const hit = re.exec(text);
    if (hit) return `it ${why} ("${hit[0].trim()}")`;
  }
  return undefined;
}

/** A named concern for the risk judge (W1-T10350): a deletion or merge-policy word in a record that declares
 *  only tests or prose, which {@link deterministicEscalation} no longer escalates on its own. The judge still
 *  applies the operator's escalation rule. Also the privileged subject of an own-subject comment compression
 *  (W1-T13481), which the backstop hands over instead of escalating. Undefined when nothing was handed over. */
export function backstopConcern(task: BackstopRecord): string | undefined {
  const own = ownCompressionSubject(task);
  if (own !== undefined && pathClass(own) === "privileged" && deterministicEscalation(task) === undefined) {
    return `CONCERN: it declares ${own}, a secrets, auth, CI, deploy, merge-policy or ruling path, but only as its own ` +
      "comment-compression subject, proved by an executable-token comparison against the pre-compression source; " +
      "rule on whether that proof holds what the file runs unchanged.";
  }
  if (!declaresOnlyTestsOrProse(task.files) || deterministicEscalation(task) !== undefined) return undefined;
  const text = backstopText(task);
  for (const [why, re, soft] of BACKSTOP_TEXT) {
    const hit = soft === true ? re.exec(text) : null;
    if (hit) return `CONCERN: the record's text ${why} ("${hit[0].trim()}"), but it declares only test or prose paths, so its diff cannot do that; rule on whether the work itself does.`;
  }
  return undefined;
}
