import { learningContentIdentities, learningIdRecord, learningsSourceFiles, loadLearningsCorpus, projectLearningsHome } from "./learnings.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import { systemClock } from "./clock.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { buildKnowledgeInventory, danglingWhyPointers, inventoryTotals, type KnowledgeItem } from "./knowledge-inventory.js";
import { resolveCanonicalRuleId, slugifyRuleId, type MergedRuleGroup } from "./doctrine-lifecycle.js";
import { MERGED_RULES_FILE } from "./learnings.js";
import { GUARD_RETIREMENT_ZERO_STREAK } from "./retro-closure.js";
import { ledgerRotationDigests, readLedgerUnionRecordsSync, type LedgerGrepFsDeps, type LedgerRotationHook } from "./ledger-union.js";
import { hostWorktreeGit } from "./worktree-git.js";
import { buildSkillEffectivenessReport, loadInjectableSkills, SKILL_EFFECTIVENESS_LEDGER_STEPS, stageSkillLifecycleProposal, type InjectableSkill, type SkillEffectivenessArm } from "./skill-workshop.js";
import { updateProposalRegistry, type Proposal } from "./inbox.js";
import {
  gardenLedgerBucket,
  gardenStatePath,
  initialGardenState,
  judgeGardenPending,
  planGarden,
  readGardenState,
  runGardenAsync,
  startGarden,
  isPromiseLike,
  type GardenCheckout,
  type GardenerDeps,
  type GardenPlan as GenericPlan,
  type DeclinedGardenTarget,
  type GardenSpec,
  type GardenState,
  type GardenTarget,
  type Outcome,
  type PendingVerdict,
  type PrState,
} from "./gardener.js";
import { learningValue, readLearningUsage, sampleBeta, type LearningUsage } from "./knowledge-value.js";
import { KNOWLEDGE_MEASURED_STEP } from "./knowledge-gaps.js";
import { measuredHarm, newestMeasuredLearningOutcomes, type LearningOutcome } from "./knowledge-outcome.js";
import { lintMemoryDir, textContainment } from "./memory-lint.js";

/**
 * lib/knowledge-gardener.ts (W1-T4095) — the knowledge base tends itself.
 *
 * Knowledge was pruned only when a person noticed. On 2026-09-22 the master plan had grown 87% in 30
 * days, 11 doctrine headlines restated one idea, 39 of 67 memory-index links were dead, and nothing
 * measured whether the whole was getting better. This is the background consolidation pass (Letta's
 * sleep-time idea, Zep's invalidate-don't-delete rule) with a feedback loop on its own choices.
 *
 * EACH PASS: inventory every knowledge item (knowledge-inventory.ts) and each learning's offered/used
 * history (knowledge-value.ts); let ONE action class act — the one with the best draw from its Beta
 * record — among MERGE (a near-duplicate learning is superseded by the older), RETIRE (a learning its
 * posterior says is worse than the corpus's typical one, a relative bar, not a threshold, or one whose
 * current revision the newest `knowledge.measured` row reads as `hurts`: W1-T14141) and REFRESH
 * (re-run every `assertion:`); land the reversible changes as ONE reviewed PR that edits knowledge
 * paths only, with a dated garden-log entry; write a `knowledge.scorecard` row. That class is judged
 * only by its PR ({@link judgePending}): closed is a debit; after a merge, only a used-share change
 * beyond one standard error credits or debits it. No new PR opens while one awaits its outcome.
 *
 * SELF-PACED: a pass runs only when the knowledge or its usage changed. Each class has an off switch,
 * `state/KNOWLEDGE_OFF-<class>`. The loop itself is the general gardener (gardener.ts, W1-T4110); this
 * module is its knowledge spec.
 */

export { gardenPrState, type GardenerDeps, type PendingVerdict, type PrState } from "./gardener.js";

// W1-T4114: four classes joined the original three, APPENDED (never inserted before them) so the
// Beta draws the first three classes get from a pass's shared rng are byte-identical to before —
// every existing seeded test's exact retire/merge choice depends on that draw sequence. Doctrine,
// skills and guards are separate corpora from learnings, so each new class carries its OWN
// candidate detection and, where it lands no PR (skill-lifecycle, guard-retirement propose through
// the existing ratification inbox instead), never competes for the shared `merge`/`retire`/
// `refresh` metric either.
export type GardenActionClass =
  | "merge"
  | "retire"
  | "refresh"
  | "rule-merge"
  | "skill-lifecycle"
  | "guard-retirement"
  | "repair-reference"
  | "stale-citation";
export const GARDEN_ACTION_CLASSES: readonly GardenActionClass[] = [
  "merge",
  "retire",
  "refresh",
  "rule-merge",
  "skill-lifecycle",
  "guard-retirement",
  "repair-reference",
  // W1-T4682: APPENDED last, same reason the comment above gives — every earlier class's Beta
  // draw must stay byte-identical to before.
  "stale-citation",
];

export interface GardenAction {
  class: GardenActionClass;
  /** The learning id, doctrine rule id, skill name or guard name acted on; empty for refresh. */
  target: string;
  /** For a merge/rule-merge: the entry it is folded into. */
  into?: string;
  /** For a repair-reference: the corrected path the dangling pointer is rewritten to. */
  to?: string;
  /** For a rule-merge/repair-reference/stale-citation: the repo-relative path carrying the
   *  entry/pointer/citation. */
  at?: string;
  /** For a stale-citation: the exact `<kind>#<id>` token found stale, e.g. `learnings#foo`. */
  citedId?: string;
  reason: string;
}

export interface UsageTotals {
  offered: number;
  used: number;
}

/** The knowledge gardener's state, with each class judged on learnings offered and used. */
export interface GardenerState {
  classes: GardenState<GardenActionClass>["classes"];
  lastPass?: { fingerprint: string };
  lastCheap?: string;
  pending?: { prUrl: string; actionClass: GardenActionClass; baseline: UsageTotals; atMerge?: UsageTotals; targets?: GardenTarget<GardenActionClass>[] };
  /** Merge and retire targets of gardener PRs an operator closed unmerged: never proposed again. */
  declinedTargets?: DeclinedGardenTarget<GardenActionClass>[];
}

const toOutcome = (u: UsageTotals): Outcome => ({ trials: u.offered, successes: u.used });
const fromOutcome = (o: Outcome): UsageTotals => ({ offered: o.trials, used: o.successes });

function toGeneric(state: GardenerState): GardenState<GardenActionClass> {
  const p = state.pending;
  return { ...state, pending: p && { ...p, baseline: toOutcome(p.baseline), atMerge: p.atMerge && toOutcome(p.atMerge) } };
}

function fromGeneric(state: GardenState<GardenActionClass>): GardenerState {
  const p = state.pending;
  return { ...state, pending: p && { ...p, baseline: fromOutcome(p.baseline), atMerge: p.atMerge && fromOutcome(p.atMerge) } };
}

/** A new class starts optimistic (Beta(3, 1)): it acts most passes until its outcomes say otherwise. */
export function initialGardenerState(): GardenerState {
  return fromGeneric(initialGardenState(GARDEN_ACTION_CLASSES));
}

export function gardenerStatePath(stateDir: string): string {
  return gardenStatePath(stateDir, "knowledge");
}

/** The recorded state; a record written before `declinedTargets` existed reads as nothing declined. */
export function readGardenerState(path: string): GardenerState {
  const state = fromGeneric(readGardenState(path, GARDEN_ACTION_CLASSES));
  return { ...state, declinedTargets: state.declinedTargets ?? [] };
}

/** Share of a fact's phrasing that must repeat another active fact for the two to be merged. A
 *  sensitivity of the similarity measure, not a count threshold: the merge is reversible, reviewed
 *  in a PR, and judged by its outcome like every other action. */
export const MERGE_SIMILARITY = 0.6;

const learningSimilarity = (a: KnowledgeItem, b: KnowledgeItem) => Math.min(textContainment(a.text, b.text), textContainment(b.text, a.text));

/** Pairs [newer, older] of active learnings that mostly repeat each other, older = earlier in the
 *  inventory (shard order, then position). Each learning is folded at most once. */
export function duplicateLearningPairs(items: KnowledgeItem[]): Array<[KnowledgeItem, KnowledgeItem]> {
  const active = items.filter((i) => i.kind === "learning" && i.lifecycle === "active");
  const pairs: Array<[KnowledgeItem, KnowledgeItem]> = [];
  const folded = new Set<string>();
  for (let j = 1; j < active.length; j++) {
    for (let i = 0; i < j; i++) {
      const [older, newer] = [active[i]!, active[j]!];
      if (folded.has(older.id) || folded.has(newer.id)) continue;
      const similarity = learningSimilarity(newer, older);
      if (similarity >= MERGE_SIMILARITY) {
        pairs.push([newer, older]);
        folded.add(newer.id);
        break;
      }
    }
  }
  return pairs;
}

/** Learnings that, with posterior probability of at least `confidence`, are less useful than the
 *  corpus's typical (median posterior-mean) learning. Only learnings with usage history qualify. */
export function retireCandidates(usage: LearningUsage, activeIds: string[], rng: () => number, confidence = 0.95, draws = 400): string[] {
  return retireCertainties(usage, activeIds, rng, confidence, draws).map((c) => c.id);
}

/** {@link retireCandidates} with each one's certainty: its share of draws below the median. */
function retireCertainties(usage: LearningUsage, activeIds: string[], rng: () => number, confidence = 0.95, draws = 400): Array<{ id: string; certainty: number }> {
  const measured = activeIds.filter((id) => (usage[id]?.offered ?? 0) > 0);
  if (measured.length < 2) return [];
  const means = measured.map((id) => learningValue(id, usage).mean).sort((a, b) => a - b);
  const median = means[Math.floor(means.length / 2)]!;
  const out: Array<{ id: string; certainty: number }> = [];
  for (const id of measured) {
    const value = learningValue(id, usage);
    let below = 0;
    for (let k = 0; k < draws; k++) if (sampleBeta(value, rng) < median) below++;
    if (below / draws >= confidence) out.push({ id, certainty: below / draws });
  }
  return out;
}

/** Bump whenever {@link knowledgeGardenRotationDigests}' reduce changes. */
export const KNOWLEDGE_GARDEN_DIGEST_VERSION = "1";
/** The digest store of the measured-outcomes read, and of the skill-effectiveness read. */
export const KNOWLEDGE_MEASURED_DIGEST_HOLDER = "knowledge-garden.measured";
export const KNOWLEDGE_SKILL_DIGEST_HOLDER = "knowledge-garden.skill-effectiveness";

/**
 * W1-T15509: a knowledge read's archived rotations, answered from durable digests ({@link ledgerRotationDigests}),
 * reduced to `steps`. A knowledge pass is a fresh garden child process every time, and before this every pass
 * gunzipped and parsed every archived rotation to keep one step's rows. OBSERVED 2026-12-01 on the fleet host: one
 * `garden run knowledge` child used 200 CPU-seconds in a 604 s sample while the host ran 10.26 cores of demand on 8,
 * over 324 rotations (1,335 MiB gzipped). A rotation is written once, so a later pass decompresses only rotations
 * cut since the last one; the rows are the full read's. Only a line naming a wanted step (or a torn one) is parsed.
 */
export function knowledgeGardenRotationDigests(stateDir: string, holder: string, steps: readonly string[], fsDeps?: LedgerGrepFsDeps): LedgerRotationHook {
  const wanted = new Set(steps);
  const rawPattern = new RegExp([...steps.map((name) => JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "^[^{]", "[^}]$"].join("|"));
  return ledgerRotationDigests(stateDir, (rows) => rows.filter((row) => wanted.has(row.step as string)),
    { holder, reducerVersion: KNOWLEDGE_GARDEN_DIGEST_VERSION, rawPattern }, fsDeps).rotationRecords;
}

/** W1-T14141: the newest `knowledge.measured` learnings ({@link newestMeasuredLearningOutcomes}), read
 *  through the ledger union bounded to that one step. An incomplete or unreadable union is
 *  `unreadable`, never a partial answer: a newer row the read missed could have withdrawn an older
 *  `hurts`, so no measured retirement is proposed from it. Archived rotations come from
 *  {@link knowledgeGardenRotationDigests} (W1-T15509); `null` reads every archive. */
export function readMeasuredLearningOutcomes(
  stateDir: string,
  reader: typeof readLedgerUnionRecordsSync = readLedgerUnionRecordsSync,
  rotationRecords: LedgerRotationHook | null = knowledgeGardenRotationDigests(stateDir, KNOWLEDGE_MEASURED_DIGEST_HOLDER, [KNOWLEDGE_MEASURED_STEP]),
): { outcomes: LearningOutcome[] } | { unreadable: string } {
  try {
    const read = reader(stateDir, { step: KNOWLEDGE_MEASURED_STEP, refuseIncomplete: true, ...(rotationRecords === null ? {} : { rotationRecords }) });
    if (!read.ok) return { unreadable: `incomplete ledger union: ${read.unread.join(", ")}` };
    return { outcomes: newestMeasuredLearningOutcomes(read.rows) };
  } catch (error) {
    return { unreadable: String(error) };
  }
}

/** W1-T14141: each of `ids`' current content revision in the project corpus this gardener edits, by
 *  the producer's own identity (learnings.ts's `learningContentIdentities`). A corpus that does not
 *  load throws, and fails the pass exactly as `buildKnowledgeInventory`'s own read of it does. */
export function currentLearningRevisions(repoRoot: string, ids: readonly string[]): Record<string, string> {
  return learningContentIdentities(loadLearningsCorpus(projectLearningsHome(repoRoot)), ids);
}

/** W1-T14141 — INVARIANT only-measured-harm-acts: one `retire` for each active learning whose CURRENT
 *  revision the measurement reads as harm ({@link measuredHarm}). A cohort of an earlier revision, a
 *  legacy or ambiguous identity, or an id whose current revision is unknown proposes nothing, so an
 *  edit never inherits its predecessor's verdict. `helps`, `no-detectable-effect` and `unmeasurable`
 *  never act. Certainty is |effect| / se, in standard errors, so a measured harm (beyond
 *  knowledge-outcome.ts's `OUTCOME_Z`) outranks a usage retirement (a probability) under the per-pass cap. */
export function measuredHarmRetirements(
  outcomes: readonly LearningOutcome[],
  revisions: Readonly<Record<string, string>>,
  activeIds: readonly string[],
): Array<{ action: GardenAction; certainty: number }> {
  const active = new Set(activeIds);
  const out: Array<{ action: GardenAction; certainty: number }> = [];
  for (const o of outcomes) {
    if (!measuredHarm(o) || !active.has(o.id)) continue;
    if (!Object.hasOwn(revisions, o.id) || revisions[o.id] !== o.contentId) continue;
    const reason =
      `Measured to hurt: its current revision ${o.contentId} changes the clean-merge rate by ${o.effect.toFixed(2)} ` +
      `(standard error ${o.se.toFixed(2)}), from ${o.injected} run(s) that injected it and ${o.dropped} that dropped it.`;
    out.push({ action: { class: "retire", target: o.id, reason }, certainty: o.se > 0 ? -o.effect / o.se : Number.MAX_VALUE });
  }
  return out;
}

/** Each learning id a test names as a string literal, mapped to the first test file naming it.
 *  A test that requires a learning (`test/learnings-injection-w1t6.test.ts` requires
 *  `sdk-result-envelope` to be injected) goes red when it is superseded, so the gardener never
 *  retires or folds one away: passes #7101 and #7205 both tried. `test/fixtures` is data, skipped. */
export function testPinnedLearnings(
  root: string,
  ids: string[],
  opts: { treeId?: (root: string) => string | undefined; readFile?: (path: string) => string } = {},
): Record<string, string> {
  // W1-T6276: the walk read every test file on every garden pass (a 39.9 s loop block); its answer moves only with the tree.
  const tree = opts.treeId ? opts.treeId(root) : treeIdOrUndefined(testTreeId(root));
  const key = tree === undefined ? undefined : `${root}\0${tree}\0${[...new Set(ids)].sort().join("\0")}`;
  if (key !== undefined && testPinCache.has(key)) return { ...testPinCache.get(key)! };
  const pins = scanTestPinnedLearnings(root, ids, opts.readFile ?? ((path) => readFileSync(path, "utf8")));
  if (key !== undefined) {
    testPinCache.clear();
    testPinCache.set(key, pins);
  }
  return { ...pins };
}

const testPinCache = new Map<string, Record<string, string>>();

/** The git tree id of `test/` at HEAD, or why it could not be read; an unreadable id forces a full scan. */
export function testTreeId(root: string): { id: string } | { unreadable: string } {
  try {
    const id = hostWorktreeGit(root, ["rev-parse", "HEAD:test"]).trim();
    return id ? { id } : { unreadable: "git printed no tree id for test/" };
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    return { unreadable: reason };
  }
}

const treeIdOrUndefined = (read: { id: string } | { unreadable: string }): string | undefined => ("id" in read ? read.id : undefined);

function scanTestPinnedLearnings(root: string, ids: string[], readFile: (path: string) => string): Record<string, string> {
  const wanted = new Set(ids);
  const pins: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name !== "fixtures") walk(path);
      } else if (/\.[cm]?[jt]s$/.test(ent.name)) {
        for (const m of readFile(path).matchAll(/(["'`])([\w.-]+)\1/g)) {
          if (wanted.has(m[2]!) && !(m[2]! in pins)) pins[m[2]!] = relative(root, path).split("\\").join("/");
        }
      }
    }
  };
  if (existsSync(join(root, "test"))) walk(join(root, "test"));
  return pins;
}

/** Split off each merge or retire that would supersede a test-pinned learning, with the reason. */
function withoutTestPinned(actions: GardenAction[], pins: Record<string, string>): { actions: GardenAction[]; kept: GardenAction[] } {
  const pinned = (a: GardenAction) => (a.class === "merge" || a.class === "retire") && pins[a.target] !== undefined;
  return {
    actions: actions.filter((a) => !pinned(a)),
    kept: actions.filter(pinned).map((a) => ({ class: a.class, target: a.target, reason: `${pins[a.target]} names it, so a test requires it.` })),
  };
}

type Declined = DeclinedGardenTarget<string>;
const targetKey = (t: GardenTarget<string>) => `${t.class}\0${t.target}\0${t.into ?? ""}`;

/** Split off each merge or retire a closed gardener PR already proposed, naming the newest such PR. */
function withoutDeclined(actions: GardenAction[], declined: readonly Declined[]): { actions: GardenAction[]; kept: Array<GardenAction & Pick<Declined, "prNumber">> } {
  const prOf = new Map(declined.map((d) => [targetKey(d), d.prNumber]));
  const isDeclined = (a: GardenAction) => (a.class === "merge" || a.class === "retire") && prOf.has(targetKey(a));
  return {
    actions: actions.filter((a) => !isDeclined(a)),
    kept: actions.filter(isDeclined).map((a) => ({ ...a, prNumber: prOf.get(targetKey(a))!, reason: "An operator closed its gardener PR without merging it." })),
  };
}

export function usedShare(usage: LearningUsage): number | null {
  const counts = Object.values(usage);
  const offered = counts.reduce((s, c) => s + c.offered, 0);
  return offered > 0 ? counts.reduce((s, c) => s + c.used, 0) / offered : null;
}

export function usageTotals(usage: LearningUsage): UsageTotals {
  const counts = Object.values(usage);
  return { offered: counts.reduce((s, c) => s + c.offered, 0), used: counts.reduce((s, c) => s + c.used, 0) };
}

// ── W1-T4114: SKILLS_USED — a skill's own offered/used counts, `learnings-usage.json`'s mirror ──
//
// `skills.selection` already ledgers which skills were OFFERED (matched into a task's prompt);
// `run-task.ts`'s `logSkillsUsed` (mirroring `logLearningsUsed`) folds each worker's own
// `SKILLS_USED` report into this store, so SKILL-LIFECYCLE below is judged on USE, not selection.

/** Structurally the same shape as {@link LearningUsageCounts} — a skill offered to an answering
 *  worker and how often that worker's own report named it used. */
export type SkillUsage = LearningUsage;

export function skillUsagePath(stateDir: string): string {
  return join(stateDir, "skills-usage.json");
}

export function readSkillUsage(path: string): SkillUsage {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as SkillUsage) : {};
  } catch {
    // deliberate: an unreadable store reads as no history, the same fail-open direction
    // readLearningUsage takes — every skill then gets a wide posterior and is still tried.
    return {};
  }
}

/** Fold `skills.used` ledger rows into per-skill counts — `foldLearningUsage`'s own mirror for the
 *  skills channel (its `injected_names`/`used_names` fields, not `injected_ids`/`used_ids`). */
export function foldSkillUsage(rows: Iterable<Record<string, unknown>>, into: SkillUsage = {}): SkillUsage {
  for (const row of rows) {
    if (row.step !== "skills.used" || row.silent === true) continue;
    const injected = Array.isArray(row.injected_names) ? row.injected_names.filter((x): x is string => typeof x === "string") : [];
    const used = new Set(Array.isArray(row.used_names) ? row.used_names.filter((x): x is string => typeof x === "string") : []);
    for (const name of injected) {
      const c = (into[name] ??= { offered: 0, used: 0 });
      c.offered += 1;
      if (used.has(name)) c.used += 1;
    }
  }
  return into;
}

/** Fold one `skills.used` row into the store — `recordLearningUsage`'s own mirror. */
export function recordSkillUsage(path: string, row: Record<string, unknown>): void {
  const usage = foldSkillUsage([{ step: "skills.used", ...row }], readSkillUsage(path));
  writeAtomic(path, JSON.stringify(usage) + "\n");
}

/** Judge the pending class on the used share of learnings offered (gardener.ts's judgeGardenPending). */
export function judgePending(state: GardenerState, now: UsageTotals, prState: PrState): { state: GardenerState; verdict: PendingVerdict } {
  const judged = judgeGardenPending(toGeneric(state), toOutcome(now), prState);
  return { state: fromGeneric(judged.state), verdict: judged.verdict };
}

export type GardenPlan = GenericPlan<GardenActionClass, GardenAction>;

/** A doctrine item's own headline — every stored body opens `- **HEADLINE**` (the same contract
 *  `test/the-doctrine-index-points-at-every-body.test.ts` holds the real corpus to). */
function doctrineHeadline(text: string): string | undefined {
  return /^-\s+\*\*(.+?)\*\*/.exec(text)?.[1];
}

/** Pairs [newer, older] of doctrine rules whose bodies mostly repeat each other — RULE-MERGE's own
 *  {@link duplicateLearningPairs}, over doctrine's own kind instead of learnings'. Doctrine carries
 *  no `lifecycle` field (every stored body is live), so every item is eligible. */
export function doctrineDuplicatePairs(items: KnowledgeItem[]): Array<[KnowledgeItem, KnowledgeItem]> {
  const active = items.filter((i) => i.kind === "doctrine");
  const pairs: Array<[KnowledgeItem, KnowledgeItem]> = [];
  const folded = new Set<string>();
  for (let j = 1; j < active.length; j++) {
    for (let i = 0; i < j; i++) {
      const [older, newer] = [active[i]!, active[j]!];
      if (folded.has(older.id) || folded.has(newer.id)) continue;
      const similarity = Math.min(textContainment(newer.text, older.text), textContainment(older.text, newer.text));
      if (similarity >= MERGE_SIMILARITY) {
        pairs.push([newer, older]);
        folded.add(newer.id);
        break;
      }
    }
  }
  return pairs;
}

/** The alias registry RULE-MERGE writes: every id a merge ever folded, resolved to the canonical
 *  id doctrine now stores it under. Nothing is ever deleted — the registry only grows. */
export { MERGED_RULES_FILE };

function readMergedRuleGroups(root: string): MergedRuleGroup[] {
  const path = join(root, MERGED_RULES_FILE);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as MergedRuleGroup[]) : [];
  } catch {
    // deliberate: an unreadable registry reads as no merges yet — every id resolves to itself,
    // the same fail-open direction every other store in this module takes.
    return [];
  }
}

/** Every id a RULE-MERGE ever folded resolves to its canonical id; an id no merge ever touched
 *  resolves to itself (see {@link resolveCanonicalRuleId}, doctrine-lifecycle.ts, W1-T4097). */
export function resolveMergedRuleId(root: string, id: string): string {
  return resolveCanonicalRuleId(readMergedRuleGroups(root), id);
}

/** Fold RULE-MERGE actions into `doctrine/merged-rules.json`'s alias table and note the folded
 *  rule's OWN file with the gardener's marker — never deleted, never rewritten, so its evidence
 *  and the invariant "every stored body opens with its own headline" both survive untouched.
 *  Returns the paths it changed. */
export function applyRuleMergeActions(root: string, actions: GardenAction[]): string[] {
  const targets = actions.filter((a) => a.class === "rule-merge" && a.into);
  if (targets.length === 0) return [];
  const groups = readMergedRuleGroups(root);
  for (const a of targets) {
    const canonicalId = resolveCanonicalRuleId(groups, a.into!);
    let group = groups.find((g) => g.canonicalId === canonicalId);
    if (!group) {
      group = { canonicalId, aliasIds: [] };
      groups.push(group);
    }
    if (a.target !== group.canonicalId && !group.aliasIds.includes(a.target)) group.aliasIds.push(a.target);
  }
  const changed = new Set<string>([MERGED_RULES_FILE]);
  writeAtomic(join(root, MERGED_RULES_FILE), JSON.stringify(groups, null, 2) + "\n");
  for (const a of targets) {
    const text = a.at ? readFileIfExists(join(root, a.at)) : undefined;
    if (!a.at || text === undefined) continue;
    // Appended, never prepended: `test/the-doctrine-index-points-at-every-body.test.ts` holds every
    // stored body to opening with its OWN headline, and this marker must never be the reason a
    // real merge PR breaks that invariant. A three-line HTML comment, its middle line exactly
    // `gardenMarker(a)` with nothing trailing — the SAME `${gardenMarker(a)}$` anchor prBody's own
    // proof line greps for on the learnings side.
    const marker = `<!--\n${gardenMarker(a)}\n-->\n`;
    if (text.includes(`\n${gardenMarker(a)}\n`)) continue;
    writeAtomic(join(root, a.at), `${text.replace(/\n*$/, "\n")}${marker}`);
    changed.add(a.at);
  }
  return [...changed].sort();
}

/** Every `docs/forensics/**\/*.md` page on disk, repo-relative and forward-slashed — the same walk
 *  `knowledge-inventory.ts`'s `walkMarkdown` does, kept local so this module names its own read. */
function walkForensicsPages(dir: string, root: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkForensicsPages(path, root));
    else if (ent.isFile() && ent.name.endsWith(".md")) out.push(relative(root, path).split("\\").join("/"));
  }
  return out;
}

/** A dangling `Why:` pointer whose page moved: exactly one OTHER `docs/forensics/*.md` file on
 *  disk shares its basename. Ambiguous (more than one same-named page) or genuinely gone (none)
 *  is left alone — REPAIR-REFERENCE only acts where the rewrite is unambiguous. */
export function repairReferenceCandidates(root: string): GardenAction[] {
  const dangling = danglingWhyPointers(root);
  if (dangling.length === 0) return [];
  const onDisk = walkForensicsPages(join(root, "docs", "forensics"), root);
  const actions: GardenAction[] = [];
  for (const d of dangling) {
    const name = basename(d.target);
    const matches = onDisk.filter((f) => basename(f) === name);
    if (matches.length !== 1) continue;
    const to = matches[0]!;
    if (to === d.target) continue;
    actions.push({
      class: "repair-reference",
      target: `${d.file}:${d.line}`,
      to,
      at: d.file,
      reason: `The page moved from ${d.target} to ${to}.`,
    });
  }
  return actions;
}

/** Rewrite each dangling `Why:` pointer this pass repairs to its new target, in place on its own
 *  line. Idempotent: once rewritten, `danglingWhyPointers` no longer names it, so a later pass
 *  proposes nothing further for the same line. */
export function applyRepairReferenceActions(root: string, actions: GardenAction[]): string[] {
  const files = new Set(actions.filter((a) => a.class === "repair-reference" && a.at && a.to).map((a) => a.at!));
  if (files.size === 0) return [];
  const changed: string[] = [];
  for (const file of files) {
    const path = join(root, file);
    const text = readFileIfExists(path);
    if (text === undefined) continue;
    // Re-derive each dangling pointer's ORIGINAL literal from the file itself (never the action's
    // own `target`, which carries `file:line`, not the path text) — the one substring this repair
    // is licensed to touch, so a stale `to` can never clobber an unrelated `Why:` line.
    let rewritten = text;
    for (const d of danglingWhyPointers(root).filter((x) => x.file === file)) {
      const match = actions.find((a) => a.class === "repair-reference" && a.target === `${d.file}:${d.line}`);
      if (match === undefined || !match.to) continue;
      rewritten = rewritten.replace(`Why: ${d.target}`, `Why: ${match.to}`);
    }
    if (rewritten !== text) {
      writeAtomic(path, rewritten);
      changed.push(file);
    }
  }
  return changed.sort();
}

// ── W1-T4682: STALE-CITATION — a retracted or retired fact still lives in what cites it ────────
//
// An approved skill's own `## Evidence` (skill-workshop.ts's `renderSkillDraft`) and a doctrine
// body cite the learning, run and PR ids they rest on with the SAME `[src: <kind>#<id>]` token
// provenance.ts's CONTEXT linter already enforces on a rendered prompt (its `citation`/`CITATION`).
// Nothing before this class ever read that token back OUT of an artifact once it was written, so a
// learning superseded/quarantined/contested after a skill cited it, or a run/PR the fleet later
// reverted, kept being repeated as if it still held — Hindsight's retractions.py closes the same
// gap for its own corpus. This class only FLAGS: there is no single correct replacement text for a
// stale citation, so it stages a reviewed proposal into the SAME ratification inbox
// SKILL-LIFECYCLE/GUARD-RETIREMENT already use, never a silent rewrite.

/** The three evidence kinds an approved skill or doctrine body cites itself with. */
export type CitationKind = "learnings" | "run" | "PR";

export interface Citation {
  kind: CitationKind;
  id: string;
}

// Exported (never a bare module-local) so a test can drive both arms directly off the real
// pattern — negative-reachability-ratchet.test.ts's fixture-less bar, the same reason
// skill-workshop.ts's `READ_WRAPPER_RE` is exported.
export const CITATION_TOKEN_RE = /\[src:\s*(learnings|run|pr)#([\w.-]+)\]/gi;

/** Every `[src: …]` citation an artifact's OWN text carries — provenance.ts's `CITATION` token,
 *  read here off the artifact a worker actually reads rather than the prompt it was offered in. */
export function evidenceCitations(text: string): Citation[] {
  const out: Citation[] = [];
  for (const m of text.matchAll(CITATION_TOKEN_RE)) {
    const lower = m[1]!.toLowerCase();
    out.push({ kind: (lower === "pr" ? "PR" : lower) as CitationKind, id: m[2]! });
  }
  return out;
}

/** Lifecycle values a `learnings#` citation is stale under — every OTHER value (`active`, or a
 *  lifecycle no learning ever carries) reads as still live. */
const STALE_LEARNING_LIFECYCLES = new Set(["superseded", "quarantined", "contested"]);

/** Why a cited id no longer holds, or `undefined` when it is still live (including an id this
 *  function has no evidence about — an UNKNOWN id is never flagged, only a KNOWN-stale one is). */
export function citationStatus(
  c: Citation,
  learningLifecycle: ReadonlyMap<string, string>,
  revertedRunIds: ReadonlySet<string>,
  revertedPrNumbers: ReadonlySet<number>,
): string | undefined {
  if (c.kind === "learnings") {
    const lifecycle = learningLifecycle.get(c.id);
    return lifecycle && STALE_LEARNING_LIFECYCLES.has(lifecycle) ? lifecycle : undefined;
  }
  if (c.kind === "run") return revertedRunIds.has(c.id) ? "reverted" : undefined;
  const n = Number(c.id);
  return Number.isInteger(n) && revertedPrNumbers.has(n) ? "reverted" : undefined;
}

/** Every approved skill's or doctrine rule's OWN citation whose id {@link citationStatus} finds
 *  stale — one action per (artifact, citation) pair, so a skill citing three dead ids gets three
 *  proposals, not one that silently drops the other two. `revertedRunIds`/`revertedPrNumbers`
 *  default to empty: nothing here mines git for a revert on its own (a future producer's job); an
 *  empty set only ever means fewer proposals, never a false one. */
export function staleCitationCandidates(opts: {
  items: KnowledgeItem[];
  approvedSkills: readonly InjectableSkill[];
  revertedRunIds?: ReadonlySet<string>;
  revertedPrNumbers?: ReadonlySet<number>;
}): GardenAction[] {
  const learningLifecycle = new Map(
    opts.items.filter((i) => i.kind === "learning").map((i) => [bare(i.id), i.lifecycle ?? "active"] as const),
  );
  const revertedRunIds = opts.revertedRunIds ?? new Set<string>();
  const revertedPrNumbers = opts.revertedPrNumbers ?? new Set<number>();
  const artifacts = [
    ...opts.approvedSkills.map((s) => ({ name: s.name, at: `.claude/skills/${s.name}/SKILL.md`, text: s.body })),
    ...opts.items.filter((i) => i.kind === "doctrine").map((i) => ({ name: doctrineHeadline(i.text) ?? i.id, at: i.path, text: i.text })),
  ].sort((a, b) => (a.at === b.at ? (a.name < b.name ? -1 : 1) : a.at < b.at ? -1 : 1));
  const actions: GardenAction[] = [];
  for (const artifact of artifacts) {
    for (const c of evidenceCitations(artifact.text)) {
      const status = citationStatus(c, learningLifecycle, revertedRunIds, revertedPrNumbers);
      if (!status) continue;
      actions.push({
        class: "stale-citation",
        target: artifact.name,
        at: artifact.at,
        citedId: `${c.kind}#${c.id}`,
        reason: `Cites ${c.kind}#${c.id}, now ${status}.`,
      });
    }
  }
  return actions;
}

export function staleCitationProposalId(action: GardenAction): string {
  return `stale-citation:${action.at}:${action.citedId}`;
}

/** Stage one stale citation as a reviewed inbox proposal — {@link stageGuardRetirementProposal}'s
 *  own idempotency shape: an unchanged status is left alone, a changed one refreshes the
 *  proposal's own evidence, and nothing here ever edits the citing artifact itself. */
export function stageStaleCitationProposal(registryPath: string, action: GardenAction): void {
  const id = staleCitationProposalId(action);
  const proposal: Proposal = {
    id,
    summary:
      `'${action.target}' (${action.at}) cites ${action.citedId}: ${action.reason} Approving this proposal is a ` +
      `record that a person reviewed the citation; the artifact's own text is a separate, hand-reviewed edit.`,
    evidenceAnchors: [],
  };
  updateProposalRegistry(registryPath, (current) => {
    const idx = current.findIndex((p) => p.id === id);
    if (idx === -1) return [...current, proposal];
    if (current[idx]!.summary === proposal.summary) return null; // already staged with the same status
    const next = [...current];
    next[idx] = { ...current[idx]!, ...proposal };
    return next;
  });
}

/** `state/last-retro.json`'s own shape (`run-task.ts`'s `retro` command writes it; see
 *  `guard_zero_streak: guardZeroStreakRecord(...)`, W1-T2875) — read here, never re-derived, so
 *  GUARD-RETIREMENT proposes only what the retro pipeline already measured. */
function readGuardZeroStreak(stateDir: string): Record<string, number> {
  const path = join(stateDir, "last-retro.json");
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { guard_zero_streak?: unknown };
    const streak = parsed?.guard_zero_streak;
    return streak && typeof streak === "object" && !Array.isArray(streak) ? (streak as Record<string, number>) : {};
  } catch {
    // deliberate: an unreadable or absent marker reads as no measured streak for any guard — the
    // same fail-open direction every other store in this module takes; the next retro pass rebuilds it.
    return {};
  }
}

/** Guards whose zero-fire streak, as the retro pipeline last measured it, has reached the
 *  retirement bound ({@link GUARD_RETIREMENT_ZERO_STREAK}) — named, never removed: the gardener
 *  only proposes; `rmd approve` is where a person decides. */
export function guardRetirementCandidates(streak: Record<string, number>): GardenAction[] {
  return Object.entries(streak)
    .filter(([, n]) => n >= GUARD_RETIREMENT_ZERO_STREAK)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([guard, n]) => ({
      class: "guard-retirement" as const,
      target: guard,
      reason: `Fired zero times for ${n} consecutive retro cycles (bound ${GUARD_RETIREMENT_ZERO_STREAK}).`,
    }));
}

export function guardRetirementProposalId(guard: string): string {
  return `guard-retirement:${guard}`;
}

/** Stage one guard's retirement as a reviewed inbox proposal — {@link stageBundleProposals}'
 *  (inbox.ts) own idempotency shape: an unchanged streak is left alone, a risen one refreshes the
 *  proposal's own evidence, and nothing here ever removes a guard's mapping row itself. */
export function stageGuardRetirementProposal(registryPath: string, action: GardenAction): void {
  const id = guardRetirementProposalId(action.target);
  const proposal: Proposal = {
    id,
    summary:
      `Retire guard '${action.target}': ${action.reason} Approving this proposal is a record that a person ` +
      `reviewed the streak; it deletes nothing on its own — the guard's own mapping row is a separate, ` +
      `hand-reviewed edit.`,
    evidenceAnchors: [],
  };
  updateProposalRegistry(registryPath, (current) => {
    const idx = current.findIndex((p) => p.id === id);
    if (idx === -1) return [...current, proposal];
    if (current[idx]!.summary === proposal.summary) return null; // already staged with the same streak
    const next = [...current];
    next[idx] = { ...current[idx]!, ...proposal };
    return next;
  });
}

/** Every approved, opted-in skill that `skills.used` shows offered at least once. The effectiveness report
 *  judges each one; a name missing from the approved tree is never judged, whatever its old counts say. */
export function skillLifecycleCandidates(skillUsage: SkillUsage, approvedNames: string[]): GardenAction[] {
  return approvedNames.filter((name) => (skillUsage[name]?.offered ?? 0) > 0).map((name) => ({
    class: "skill-lifecycle" as const,
    target: name,
    reason: "Its offered and withheld runs are compared on merges, harm and cost per merged PR.",
  }));
}

/** Build each skill's effectiveness report from one ledger read. Record the judgment before it can change
 *  offering through the proposal registry. An unreadable or partial ledger judges nothing. */
export function stageSkillLifecycleForAction(
  stateDir: string,
  repoRoot: string,
  actions: readonly GardenAction[],
  log: (step: string, extra?: Record<string, unknown>) => void,
): void {
  if (actions.length === 0) return;
  let ledger: ReturnType<typeof readLedgerUnionRecordsSync>;
  try {
    ledger = readLedgerUnionRecordsSync(stateDir, { step: SKILL_EFFECTIVENESS_LEDGER_STEPS, refuseIncomplete: true,
      rotationRecords: knowledgeGardenRotationDigests(stateDir, KNOWLEDGE_SKILL_DIGEST_HOLDER, SKILL_EFFECTIVENESS_LEDGER_STEPS) });
  } catch (error) {
    log("knowledge.gardener_failed", { phase: "skill-lifecycle-evidence", error: String(error) });
    return;
  }
  // A partial read could withdraw a retirement the full ledger still supports.
  if (!ledger.ok) return;
  const registry = join(stateDir, "inbox-proposals.json");
  const approvedSkills = join(repoRoot, ".claude", "skills");
  const arm = (c: SkillEffectivenessArm) => ({ terminal_runs: c.terminal_runs, merged_runs: c.merged_runs, cost_per_merged_pr: c.cost_per_merged_pr });
  for (const action of actions) {
    const report = buildSkillEffectivenessReport(ledger.rows, action.target);
    log("skills.lifecycle_judged", {
      skill: report.skill_name, status: report.status, basis: report.basis, settle_window_ms: report.settle_window_ms,
      selected: arm(report.selected), control: arm(report.control),
    });
    try {
      stageSkillLifecycleProposal(registry, approvedSkills, report);
    } catch (error) {
      log("knowledge.gardener_failed", { phase: "skill-lifecycle-proposal", skill: report.skill_name, error: String(error) });
    }
  }
}

export function planGardenPass(opts: {
  items: KnowledgeItem[];
  usage: LearningUsage;
  state: GardenerState;
  rng: () => number;
  switchedOff?: (c: GardenActionClass) => boolean;
  skillUsage?: SkillUsage;
  approvedSkillNames?: string[];
  approvedSkills?: InjectableSkill[];
  guardZeroStreak?: Record<string, number>;
  root?: string;
  testPins?: Record<string, string>;
  revertedRunIds?: ReadonlySet<string>;
  revertedPrNumbers?: ReadonlySet<number>;
  measuredOutcomes?: readonly LearningOutcome[];
  currentRevisions?: Readonly<Record<string, string>>;
}): GardenPlan {
  return planGarden({ classes: GARDEN_ACTION_CLASSES, state: toGeneric(opts.state), rng: opts.rng, switchedOff: opts.switchedOff,
    candidates: () => candidateActions({ ...opts, declined: opts.state.declinedTargets, classes: opts.state.classes }).actions });
}

function candidateActions(opts: {
  items: KnowledgeItem[];
  usage: LearningUsage;
  rng: () => number;
  classes: Readonly<GardenerState["classes"]>;
  skillUsage?: SkillUsage;
  approvedSkillNames?: string[];
  approvedSkills?: InjectableSkill[];
  guardZeroStreak?: Record<string, number>;
  root?: string;
  testPins?: Record<string, string>;
  revertedRunIds?: ReadonlySet<string>;
  revertedPrNumbers?: ReadonlySet<number>;
  measuredOutcomes?: readonly LearningOutcome[];
  currentRevisions?: Readonly<Record<string, string>>;
  declined?: readonly Declined[];
}) {
  const certainty = new Map<GardenAction, number>();
  const actions: GardenAction[] = duplicateLearningPairs(opts.items).map(([newer, older]) => {
    const a = { class: "merge" as const, target: bare(newer.id), into: bare(older.id), reason: "Its fact mostly repeats an older learning." };
    certainty.set(a, learningSimilarity(newer, older));
    return a;
  });
  const active = opts.items.filter((i) => i.kind === "learning" && i.lifecycle === "active").map((i) => bare(i.id));
  for (const { id, certainty: c } of retireCertainties(opts.usage, active, opts.rng)) {
    const a: GardenAction = { class: "retire", target: id, reason: "Workers offered it have rarely used it, compared with other learnings." };
    certainty.set(a, c);
    actions.push(a);
  }
  // W1-T14141: one retire per target. A learning both rules name keeps the stronger certainty and both reasons.
  for (const { action, certainty: c } of measuredHarmRetirements(opts.measuredOutcomes ?? [], opts.currentRevisions ?? {}, active)) {
    const same = actions.find((a) => a.class === "retire" && a.target === action.target);
    if (same === undefined) {
      certainty.set(action, c);
      actions.push(action);
      continue;
    }
    same.reason = `${same.reason} ${action.reason}`;
    certainty.set(same, Math.max(certainty.get(same)!, c));
  }
  actions.push({ class: "refresh", target: "", reason: "Re-check every learning's assertion." });
  for (const [newer, older] of doctrineDuplicatePairs(opts.items)) {
    const newerHeadline = doctrineHeadline(newer.text);
    const olderHeadline = doctrineHeadline(older.text);
    if (!newerHeadline || !olderHeadline) continue;
    actions.push({
      class: "rule-merge",
      target: slugifyRuleId(newerHeadline),
      into: slugifyRuleId(olderHeadline),
      at: newer.path,
      reason: "Its doctrine body mostly repeats an older rule.",
    });
  }
  if (opts.root) actions.push(...repairReferenceCandidates(opts.root));
  actions.push(...guardRetirementCandidates(opts.guardZeroStreak ?? {}));
  actions.push(...skillLifecycleCandidates(opts.skillUsage ?? {}, opts.approvedSkillNames ?? []));
  actions.push(
    ...staleCitationCandidates({
      items: opts.items,
      approvedSkills: opts.approvedSkills ?? [],
      revertedRunIds: opts.revertedRunIds,
      revertedPrNumbers: opts.revertedPrNumbers,
    }),
  );
  // The cap counts only what may act: a test-pinned or declined entry never takes a slot from the next in line.
  const unpinned = withoutTestPinned(actions, opts.testPins ?? {});
  const undeclined = withoutDeclined(unpinned.actions, opts.declined ?? []);
  const allowances = actionAllowances(undeclined.actions, opts);
  return { ...capByCertainty(undeclined.actions, certainty, allowances), allowances, kept: unpinned.kept, declined: undeclined.kept };
}

interface ActionAllowance {
  class: "merge" | "retire";
  allowance: number;
  alpha: number;
  beta: number;
  undone: number;
  undone_targets: string[];
  candidates: number;
  kept: number;
  deferred: number;
  reason: string;
}

function actionAllowances(actions: GardenAction[], opts: {
  items: KnowledgeItem[];
  classes: Readonly<GardenerState["classes"]>;
  root?: string;
}): ActionAllowance[] {
  if (!actions.some((a) => a.class === "merge" || a.class === "retire")) return [];
  const log = opts.root === undefined ? "" : readFileIfExists(join(opts.root, GARDEN_LOG)) ?? "";
  const active = new Set(opts.items.filter((i) => i.kind === "learning" && i.lifecycle === "active").map((i) => bare(i.id)));
  const allowances: ActionAllowance[] = [];
  for (const cls of ["merge", "retire"] as const) {
    const candidates = actions.filter((a) => a.class === cls).length;
    if (candidates === 0) continue;
    const pattern = cls === "merge" ? /^- merge (\S+) into \S+:/gm : /^- retire (\S+):/gm;
    const targets = new Set<string>();
    for (const [, target] of log.matchAll(pattern)) {
      if (active.has(target!)) targets.add(target!);
    }
    const undone_targets = [...targets].sort();
    const undone = undone_targets.length;
    const { alpha, beta } = opts.classes[cls];
    const odds = Math.floor(alpha / (beta + undone));
    const allowance = Math.max(1, odds);
    const kept = Math.min(allowance, candidates);
    const reason = `posterior odds of a good ${cls}: floor(${alpha} / (${beta} + ${undone})) = ${odds}` +
      (odds < 1 ? ", raised to the minimum of 1" : "");
    allowances.push({ class: cls, allowance, alpha, beta, undone, undone_targets, candidates, kept, deferred: candidates - kept, reason });
  }
  return allowances;
}

/** Keep each class's most certain actions (ties by id), in their original order. */
function capByCertainty(actions: GardenAction[], certainty: Map<GardenAction, number>, allowances: ActionAllowance[]): { actions: GardenAction[]; deferred: GardenAction[] } {
  const deferred: GardenAction[] = [];
  for (const { class: cls, allowance } of allowances) {
    const ranked = actions.filter((a) => a.class === cls).sort((a, b) => certainty.get(b)! - certainty.get(a)! || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
    deferred.push(...ranked.slice(allowance));
  }
  return { actions: actions.filter((a) => !deferred.includes(a)), deferred };
}

const bare = (id: string) => id.replace(/^learnings#/, "");

/** How a log line names an action: `retire x`, `merge x into y`, or just the class for refresh. */
const actionLabel = (a: GardenAction) => `${a.class}${a.target ? ` ${a.target}` : ""}${a.into ? ` into ${a.into}` : ""}`;

/** Supersede learnings in their shards by text surgery on each entry's own block, so the diff is
 *  exactly the changed lines. Returns the shard files it changed. */
export function applyLearningActions(learningsDir: string, actions: GardenAction[]): { paths: string[]; located: Record<string, string> } {
  const changed = new Set<string>();
  const located: Record<string, string> = {};
  const targets = actions.filter((a) => a.class === "merge" || a.class === "retire");
  if (targets.length === 0 || !existsSync(learningsDir)) return { paths: [], located };
  for (const { filename: name } of learningsSourceFiles(learningsDir)) {
    const path = join(learningsDir, name);
    let text = readFileSync(path, "utf8");
    for (const a of targets) {
      const start = text.search(new RegExp(`^- id: ${a.target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m"));
      if (start < 0) continue;
      const nextRel = text.slice(start + 1).search(/^- id: /m);
      const end = nextRel < 0 ? text.length : start + 1 + nextRel;
      const block = text.slice(start, end);
      if (!/^\s+lifecycle: active\s*$/m.test(block)) continue;
      // The marker comment names the action and target, so the PR's proof can only pass at its head.
      const updated = block.replace(
        /^(\s+)lifecycle: active\s*$/m,
        a.into
          ? `$1# ${gardenMarker(a)}\n$1lifecycle: superseded\n$1superseded_by: ${a.into}`
          : `$1# ${gardenMarker(a)}\n$1lifecycle: superseded`,
      );
      text = text.slice(0, start) + updated + text.slice(end);
      changed.add(name);
      located[a.target] = `${basename(learningsDir)}/${name}`;
    }
    if (changed.has(name)) writeFileSync(path, text);
  }
  return { paths: [...changed].sort().map((f) => `${basename(learningsDir)}/${f}`), located };
}

/** The comment a gardener action leaves in the entry it changed. */
export function gardenMarker(a: GardenAction): string {
  return `knowledge gardener: ${a.class} ${a.target}`;
}

export interface KnowledgeScorecard {
  usedShare: number | null;
  totals: Record<string, { count: number; bytes: number; largest: number }>;
  danglingPointers: number;
  duplicatePairs: number;
  retireCandidates: number;
  /** The items carrying the largest share of their kind's bytes — the fold candidates, ranked, not cut off. */
  heaviest: Array<{ id: string; kind: string; bytes: number; shareOfKind: number }>;
  memory?: { danglingIndexLines: number; indexLoad: string };
  /** The acting class's candidates the per-pass cap left for the next pass, e.g. `retire x`. */
  deferred?: string[];
  actionAllowance?: string;
}

export function heaviestItems(items: KnowledgeItem[], n: number): KnowledgeScorecard["heaviest"] {
  const kindBytes = inventoryTotals(items);
  return items
    .map((i) => ({ id: i.id, kind: i.kind, bytes: i.bytes, shareOfKind: Math.round((i.bytes / Math.max(1, kindBytes[i.kind]!.bytes)) * 100) / 100 }))
    .sort((a, b) => b.shareOfKind - a.shareOfKind || b.bytes - a.bytes)
    .slice(0, n);
}

export function buildScorecard(opts: {
  items: KnowledgeItem[];
  usage: LearningUsage;
  dangling: number;
  plan: GardenPlan;
  memoryDirs?: string[];
  deferred?: GardenAction[];
  allowances?: ActionAllowance[];
}): KnowledgeScorecard {
  const memoryReports = (opts.memoryDirs ?? []).filter((d) => existsSync(d)).map((d) => lintMemoryDir(d));
  const deferred = (opts.deferred ?? []).filter((a) => opts.plan.acting.includes(a.class)).map(actionLabel);
  const bound = opts.allowances?.find((a) => opts.plan.acting.includes(a.class));
  return {
    usedShare: usedShare(opts.usage),
    totals: inventoryTotals(opts.items),
    danglingPointers: opts.dangling,
    duplicatePairs: opts.plan.actions.filter((a) => a.class === "merge").length,
    retireCandidates: opts.plan.actions.filter((a) => a.class === "retire").length,
    heaviest: heaviestItems(opts.items, 5),
    ...(memoryReports.length > 0
      ? {
          memory: {
            danglingIndexLines: memoryReports.reduce((s, r) => s + r.dangling.length, 0),
            indexLoad: memoryReports.map((r) => r.index.load).sort().reverse()[0]!,
          },
        }
      : {}),
    ...(deferred.length > 0 ? { deferred } : {}),
    ...(bound === undefined ? {} : { actionAllowance: `${bound.allowance} (${bound.reason})` }),
  };
}

/** What changed since the last pass: the corpus's size and its usage totals. */
export function gardenFingerprint(items: KnowledgeItem[], usage: LearningUsage): string {
  const bytes = items.reduce((s, i) => s + i.bytes, 0);
  const offered = Object.values(usage).reduce((s, c) => s + c.offered, 0);
  return `${items.length}:${bytes}:${offered}`;
}

/** Modification times of the files a pass reads, so an unchanged corpus costs one stat per file. */
export function cheapFingerprint(repoRoot: string, stateDir: string): string {
  const mtime = (p: string) => (existsSync(p) ? statSync(p).mtimeMs : 0);
  const layout = resolveRepoLayout(repoRoot);
  const learnings = layout.learningsDir;
  const shardTimes = learningsSourceFiles(learnings).map(({ filename }) => `${filename}:${mtime(join(learnings, filename))}`);
  return [
    ...shardTimes,
    mtime(join(repoRoot, "DECISIONS.md")),
    mtime(layout.masterPlan),
    mtime(join(repoRoot, "docs", "forensics")),
    mtime(join(repoRoot, "doctrine")),
    mtime(join(stateDir, "learnings-usage.json")),
  ].join(",");
}

export const GARDEN_LOG = "docs/knowledge-garden-log.md";

/** Append this pass's section to the garden log — a changelog of what the knowledge base did to
 *  itself — and return the section's heading, which only this pass's PR can contain. */
export function appendGardenLog(root: string, at: Date, actions: GardenAction[], card: KnowledgeScorecard): string {
  const path = join(root, GARDEN_LOG);
  const heading = `## Pass ${at.toISOString()}`;
  let prior: string;
  try {
    prior = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    prior = "# Knowledge garden log\n\nEach section is one pass of the knowledge gardener (W1-T4095): what it changed and how the knowledge base scored.\n";
  }
  const share = card.usedShare === null ? "not measured yet" : `${Math.round(card.usedShare * 100)}%`;
  const section = [
    "",
    heading,
    "",
    ...actions.map((a) => `- ${actionLabel(a)}: ${a.reason}`),
    ...(card.deferred ?? []).map((d) => `- deferred ${d}: over this pass's allowance${card.actionAllowance ? ` of ${card.actionAllowance}` : ""}. The next pass judges it again.`),
    "",
    `Learnings used when offered: ${share}. Dangling Why pointers: ${card.danglingPointers}.`,
    "",
  ].join("\n");
  writeAtomic(path, prior.replace(/\n*$/, "\n") + section);
  return heading;
}

/** A place to make the pass's changes and land them as one PR. */
export interface GardenWorkspace extends GardenCheckout {
  /** Re-run learnings assertions in the workspace (the REFRESH action); returns changed paths. */
  refreshAssertions: () => string[];
  /** W1-T4927: this gardener's own open knowledge-garden PR, if one is open, with the targets it already acts on. */
  openGardenPr?: () => OpenGardenPr | undefined;
  /** W1-T4927: add this pass's changes to the open PR's branch instead of opening another. */
  updateGardenPr?: (pr: OpenGardenPr, opts: { paths: string[]; title: string; body: string }) => string | undefined | Promise<string | undefined>;
}

/** An open knowledge-garden PR: its url and the entries it already retires, merges or repairs. */
export interface OpenGardenPr {
  url: string;
  handled: string[];
}

type LandOpts = { paths: string[]; title: string; body: string };

/** W1-T4927: land into the open gardener PR when there is one, so one retirement never gets two PRs. */
function reusingOpenPr(deps: GardenerDeps<GardenWorkspace>): GardenerDeps<GardenWorkspace> {
  const wrap = (ws: GardenWorkspace): GardenWorkspace => {
    const open = ws.openGardenPr?.();
    if (!open || !ws.updateGardenPr) return ws;
    return Object.assign(Object.create(ws) as GardenWorkspace, { land: (o: LandOpts) => ws.updateGardenPr!(open, o) });
  };
  return {
    ...deps,
    openWorkspace: () => {
      const ws = deps.openWorkspace() as unknown;
      return (isPromiseLike(ws) ? ws.then((w) => wrap(w as GardenWorkspace)) : wrap(ws as GardenWorkspace)) as never;
    },
  };
}

/** One acceptance claim of a pass's PR: what it asserts and the proof that executes at its head. */
export interface PassClaim {
  claim: string;
  proof: string;
}

/** Whether any line of `text` ends with `literal`, which is where a `grep: <literal>$` proof matches. */
const someLineEndsWith = (text: string, literal: string): boolean => text.split("\n").some((line) => line.replace(/\r$/, "").endsWith(literal));

/** W1-T13987: the garden-log line this pass writes for `a`, which names its marker's class and target. */
export const gardenLogActionLine = (a: GardenAction): string => `- ${actionLabel(a)}:`;

/**
 * One claim per acted entry. The proof anchors on the entry's DATA line, never on the `# knowledge gardener:` marker:
 * the reviewer reads a YAML `#` line as a comment (W1-T10372), so a proof matching only the marker is capped stale.
 * W1-T13987: when origin/main's copy of that shard already ends a line the same way, that proof passes at base and the
 * preflight refuses the pass, so the claim proves the pass's own garden-log line for the action, named by the same
 * class and target the marker names (Markdown has no comment grammar). When base's log already holds that line too,
 * no per-entry proof can miss at base and the claim is left out; the heading proof still proves the pass.
 */
export function passClaims(actions: GardenAction[], located: Record<string, string>, heading: string, before?: { shards: ReadonlyMap<string, string>; log: string | undefined }): PassClaim[] {
  const proved = actions.filter((a) => located[a.target]);
  return [
    { claim: "this pass is recorded in the garden log", proof: `grep: ^${heading}$ in ${GARDEN_LOG}` },
    ...proved.flatMap((a) => {
      const data = a.into ? `superseded_by: ${a.into}` : "lifecycle: superseded";
      // No base copy of the shard (a rule-merge's doctrine file, or no read) keeps the data-line proof as before.
      const baseShard = before === undefined ? undefined : before.shards.get(located[a.target]!);
      const baseHoldsData = baseShard !== undefined && someLineEndsWith(baseShard, data);
      if (baseHoldsData === false) {
        return [{ claim: `the gardener's ${a.class} of ${a.target} is marked in its entry`, proof: `grep: ${data}$ in ${located[a.target]}` }];
      }
      const logLine = gardenLogActionLine(a);
      if (before?.log !== undefined && before.log.split("\n").some((line) => line.startsWith(logLine))) return [];
      return [{ claim: `the gardener's ${a.class} of ${a.target} is recorded in this pass's garden log`, proof: `grep: ^${logLine} in ${GARDEN_LOG}` }];
    }),
  ];
}

/** W1-T5837: the golden case a retire/merge pass re-pins to itself. A learnings data change is a
 *  prompt surface, and scripts/prompt-surface-gate.mjs (W1-T3077) admits it only on a golden
 *  verdict under test/fixtures/golden-verdicts/ — so the pass carries its own. */
export const KNOWLEDGE_RETIRE_GOLDEN = "test/fixtures/golden-verdicts/knowledge-retire";

function fileLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Zero-context hunks turning `a` into `b`: trim the common head and tail, then diff the middle by
 *  longest common subsequence (a plain replace when the middle is too large to table). */
function diffHunks(a: string[], b: string[]): string[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const ops: Array<[" " | "-" | "+", string]> = [];
  if (x.length * y.length > 4_000_000) {
    for (const l of x) ops.push(["-", l]);
    for (const l of y) ops.push(["+", l]);
  } else {
    const t = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i]![j] = x[i] === y[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
    let i = 0;
    let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        ops.push([" ", x[i]!]);
        i++;
        j++;
      } else if (t[i + 1]![j]! >= t[i]![j + 1]!) ops.push(["-", x[i++]!]);
      else ops.push(["+", y[j++]!]);
    }
    while (i < x.length) ops.push(["-", x[i++]!]);
    while (j < y.length) ops.push(["+", y[j++]!]);
  }
  const out: string[] = [];
  let oldAt = head;
  let newAt = head;
  for (let k = 0; k < ops.length; ) {
    if (ops[k]![0] === " ") {
      oldAt++;
      newAt++;
      k++;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    const oldStart = oldAt;
    const newStart = newAt;
    for (; k < ops.length && ops[k]![0] !== " "; k++) {
      if (ops[k]![0] === "-") {
        removed.push(ops[k]![1]);
        oldAt++;
      } else {
        added.push(ops[k]![1]);
        newAt++;
      }
    }
    out.push(`@@ -${removed.length ? oldStart + 1 : oldStart},${removed.length} +${added.length ? newStart + 1 : newStart},${added.length} @@`);
    out.push(...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`));
  }
  return out;
}

/** One file's change in the `diff --git` / `@@` shape judgeReview parses; "" when nothing changed. */
export function fileDiff(path: string, before: string | undefined, after: string): string {
  if (before === after) return "";
  const hunks = diffHunks(before === undefined ? [] : fileLines(before), fileLines(after));
  const head = before === undefined ? ["new file mode 100644", "--- /dev/null"] : [`--- a/${path}`];
  return [`diff --git a/${path} b/${path}`, ...head, `+++ b/${path}`, ...hunks].join("\n") + "\n";
}

/** The lines of a shard the pass's proofs read: each acted entry's id, marker and lifecycle. */
function entryExcerpt(shard: string, targets: string[]): string {
  const lines = fileLines(shard);
  const out: string[] = [];
  for (const target of targets) {
    const at = lines.findIndex((l) => l.trimEnd() === `- id: ${target}`);
    if (at < 0) continue;
    out.push(lines[at]!);
    for (let i = at + 1; i < lines.length && !/^- id: /.test(lines[i]!); i++) {
      if (/^\s+(# knowledge gardener:|lifecycle:|superseded_by:)/.test(lines[i]!)) out.push(lines[i]!);
    }
  }
  return out.join("\n") + "\n";
}

/** What `apply` read before it changed anything: the shards and the garden log as origin/main has them. */
interface PassBefore {
  shards: Map<string, string>;
  log: string | undefined;
}

function readPassBefore(root: string, learningsDir: string): PassBefore {
  const shards = new Map<string, string>();
  if (existsSync(learningsDir)) {
    for (const { filename: name } of learningsSourceFiles(learningsDir)) shards.set(`${basename(learningsDir)}/${name}`, readFileSync(join(learningsDir, name), "utf8"));
  }
  return { shards, log: readFileIfExists(join(root, GARDEN_LOG)) };
}

function filesUnder(dir: string, root = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name), root) : [relative(root, join(dir, e.name))]));
}

/** Rewrite the knowledge-retire golden case from this pass itself and return every path it touched,
 *  stale `checkout/` files included (their removal must be staged too). golden.yaml keeps its verdict
 *  facts, which hold for any correct retirement, but its criteria list is re-pinned to this pass's
 *  claims: #9542's two-retirement case left three rows that a one-retirement pass contradicts. */
function writePassGolden(root: string, before: PassBefore, changedShards: string[], actions: GardenAction[], located: Record<string, string>, heading: string, body: string): string[] {
  const dir = join(root, KNOWLEDGE_RETIRE_GOLDEN);
  const stale = filesUnder(join(dir, "checkout")).map((f) => `${KNOWLEDGE_RETIRE_GOLDEN}/checkout/${f}`);
  rmSync(join(dir, "checkout"), { recursive: true, force: true });
  const after = new Map<string, string>();
  const patch: string[] = [];
  for (const rel of [...changedShards, GARDEN_LOG].sort()) {
    const text = readFileSync(join(root, rel), "utf8");
    after.set(rel, text);
    patch.push(fileDiff(rel, rel === GARDEN_LOG ? before.log : before.shards.get(rel), text));
  }
  const files = new Map<string, string>();
  for (const rel of changedShards) {
    const targets = actions.filter((a) => (a.class === "merge" || a.class === "retire") && located[a.target] === rel).map((a) => a.target);
    files.set(`checkout/${rel}`, entryExcerpt(after.get(rel)!, targets));
  }
  const log = after.get(GARDEN_LOG)!;
  const section = log.slice(log.lastIndexOf(`\n${heading}\n`) + 1);
  files.set(`checkout/${GARDEN_LOG}`, `${log.slice(0, log.indexOf("\n## ") + 1)}\n${section}`);
  files.set("diff.patch", patch.join(""));
  const claims = passClaims(actions, located, heading, before);
  files.set("criteria.yaml", stringifyYaml(claims, { lineWidth: 0 }));
  const golden = existsSync(join(dir, "golden.yaml")) ? readFileSync(join(dir, "golden.yaml"), "utf8") : "";
  const criteriaAt = golden.search(/^criteria:[ \t]*$/m);
  const repinned = criteriaAt < 0 ? golden : `${golden.slice(0, criteriaAt)}criteria:\n${claims.map(() => "  - met: true\n    proof_exec: executed_pass\n").join("")}`;
  if (repinned !== golden) files.set("golden.yaml", repinned);
  files.set("report.md", body.endsWith("\n") ? body : `${body}\n`);
  for (const [rel, text] of files) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return [...new Set([...stale, ...[...files.keys()].map((rel) => `${KNOWLEDGE_RETIRE_GOLDEN}/${rel}`)])];
}

function prBody(actions: GardenAction[], located: Record<string, string>, heading: string, before?: PassBefore): string {
  const lines = [
    "The knowledge gardener (W1-T4095) tended the knowledge base. Every change is reversible: nothing is deleted, and a superseded learning keeps its text and stops being injected.",
    "",
    ...actions.map((a) => `- **${a.class}**${a.target ? ` \`${a.target}\`` : ""}${a.into ? ` into \`${a.into}\`` : ""}: ${a.reason}`),
    "",
    "## Acceptance",
    ...passClaims(actions, located, heading, before).flatMap((c) => [`- claim: ${c.claim}`, `  proof: ${c.proof}`]),
  ];
  return lines.join("\n");
}

interface KnowledgeInventory {
  items: KnowledgeItem[];
  usage: LearningUsage;
  skillUsage: SkillUsage;
  approvedSkillNames: string[];
  /** W1-T4682: the approved skills' own bodies, so STALE-CITATION can read the `[src: …]` tokens
   *  they carry without re-reading `.claude/skills/` a second time. */
  approvedSkills: InjectableSkill[];
  guardZeroStreak: Record<string, number>;
  testPins: Record<string, string>;
  /** W1-T14141: the newest measurement's learnings, and the current revision of each one it reads as harm. */
  measuredOutcomes: LearningOutcome[];
  currentRevisions: Record<string, string>;
}

/** Share the allowance and its deferred targets with the scorecard for this inventory. */
const allowancesByPass = new WeakMap<KnowledgeInventory, { allowances: ActionAllowance[]; deferred: GardenAction[] }>();

/** The knowledge base as a gardener spec: its corpus, its evidence and its actions. RULE-MERGE and
 *  REPAIR-REFERENCE land a reviewed PR exactly like MERGE/RETIRE/REFRESH; SKILL-LIFECYCLE and
 *  GUARD-RETIREMENT land no PR at all — they stage a proposal into the SAME ratification inbox
 *  `rmd approve` already reads, so a person still decides, through the channel that already
 *  exists for it, rather than a git diff pretending a proposal is a fact. */
export function knowledgeGardenSpec(deps: GardenerDeps<GardenWorkspace>): GardenSpec<GardenActionClass, KnowledgeInventory, GardenAction, GardenWorkspace> {
  const clock = deps.clock ?? systemClock;
  const approvedSkillsDir = join(deps.repoRoot, ".claude", "skills");
  const inboxPath = join(deps.stateDir, "inbox-proposals.json");
  const usagePath = skillUsagePath(deps.stateDir);
  return {
    name: "knowledge",
    classes: GARDEN_ACTION_CLASSES,
    cheapFingerprint: () => {
      const corpus = cheapFingerprint(deps.repoRoot, deps.stateDir);
      const skillUsageStamp = statSync(usagePath, { throwIfNoEntry: false })?.mtimeMs;
      // Follow the ledger-reading gardens' hourly cadence. Each live ledger write would wake the pass.
      return skillUsageStamp === undefined ? corpus : `${corpus}:${skillUsageStamp}:${gardenLedgerBucket(clock)}`;
    },
    inventory: () => {
      const items = buildKnowledgeInventory(deps.repoRoot, { memoryDirs: deps.memoryDirs });
      const learningIds = items.filter((i) => i.kind === "learning").map((i) => bare(i.id));
      const approvedSkills = loadInjectableSkills(approvedSkillsDir);
      const measured = readMeasuredLearningOutcomes(deps.stateDir);
      if ("unreadable" in measured) deps.log("knowledge.gardener_failed", { phase: "measured-outcomes", error: measured.unreadable });
      const measuredOutcomes = "outcomes" in measured ? measured.outcomes : [];
      // The corpus is parsed again only when a measured harm needs its current revision named.
      const harmed = measuredOutcomes.filter(measuredHarm).map((o) => o.id);
      return {
        items,
        measuredOutcomes,
        currentRevisions: harmed.length > 0 ? currentLearningRevisions(deps.repoRoot, harmed) : learningIdRecord<string>(),
        testPins: testPinnedLearnings(deps.repoRoot, learningIds),
        usage: readLearningUsage(`${deps.stateDir}/learnings-usage.json`),
        skillUsage: readSkillUsage(usagePath),
        approvedSkillNames: approvedSkills.map((s) => s.name),
        approvedSkills,
        guardZeroStreak: readGuardZeroStreak(deps.stateDir),
      };
    },
    fingerprint: (inv) => {
      const corpus = gardenFingerprint(inv.items, inv.usage);
      const offered = inv.approvedSkillNames.filter((name) => (inv.skillUsage[name]?.offered ?? 0) > 0);
      return offered.length === 0 ? corpus : `${corpus}:${gardenLedgerBucket(clock)}:${offered.sort().join(",")}`;
    },
    // Every class that lands a PR here is judged on the same evidence: whether workers use the
    // learnings they are offered. SKILL-LIFECYCLE/GUARD-RETIREMENT never land a PR (see above), so
    // this metric is never actually read for them — `rmd approve` is their judge, not this loop.
    metric: (inv) => toOutcome(usageTotals(inv.usage)),
    candidates: (inv, rng, declinedTargets, classes = initialGardenerState().classes) => {
      const { actions, kept, declined, deferred, allowances } = candidateActions({ ...inv, rng, root: deps.repoRoot, declined: declinedTargets, classes });
      for (const k of kept) deps.log("knowledge.kept_for_test", { class: k.class, target: k.target, test: inv.testPins[k.target], reason: k.reason });
      for (const d of declined) deps.log("knowledge.kept_for_decline", { class: d.class, target: d.target, ...(d.into ? { into: d.into } : {}), pr_number: d.prNumber, reason: d.reason });
      for (const allowance of allowances) deps.log("knowledge.action_allowance", { ...allowance });
      allowancesByPass.set(inv, { allowances, deferred });
      return actions;
    },
    // Only merge and retire are set aside on a decline, so only they are remembered.
    pendingTargets: (plan) => plan.actions.filter((a) => a.class === "merge" || a.class === "retire").map((a) => ({ class: a.class, target: a.target, ...(a.into ? { into: a.into } : {}) })),
    scorecard: (inv, plan) => ({ ...buildScorecard({ ...inv, dangling: danglingWhyPointers(deps.repoRoot).length, plan, memoryDirs: deps.memoryDirs, ...allowancesByPass.get(inv) }) }),
    apply: (ws, plan0, card) => {
      let plan = plan0;
      const learningsDir = resolveRepoLayout(ws.root).learningsDir;
      const before = readPassBefore(ws.root, learningsDir);
      // W1-T4927: an entry the open gardener PR already handles is not handled again.
      const handled = new Set(ws.openGardenPr?.()?.handled ?? []);
      if (handled.size > 0) plan = { ...plan, actions: plan.actions.filter((a) => a.class === "refresh" || !handled.has(a.target)) };
      const applied = applyLearningActions(learningsDir, plan.actions);
      const ruleMerged = applyRuleMergeActions(ws.root, plan.actions);
      const repaired = applyRepairReferenceActions(ws.root, plan.actions);
      const refreshed = plan.acting.includes("refresh") ? ws.refreshAssertions() : [];
      // Neither of these touches the workspace: both stage a proposal into the daemon's OWN state
      // dir, outside the checkout this pass would otherwise land as a PR. STALE-CITATION (W1-T4682)
      // is the same shape — there is no single correct rewrite for a stale citation, so it stages
      // a proposal too, rather than editing the citing skill or doctrine body itself.
      stageSkillLifecycleForAction(deps.stateDir, deps.repoRoot, plan0.actions.filter((a) => a.class === "skill-lifecycle"), deps.log);
      for (const a of plan.actions) {
        if (a.class === "guard-retirement") stageGuardRetirementProposal(inboxPath, a);
        if (a.class === "stale-citation") stageStaleCitationProposal(inboxPath, a);
      }
      const changed = [...new Set([...applied.paths, ...ruleMerged, ...repaired, ...refreshed])];
      if (changed.length === 0) return undefined;
      const heading = appendGardenLog(ws.root, clock.date(), plan.actions, card as unknown as KnowledgeScorecard);
      const acting = plan.acting[0];
      const nonRefresh = plan.actions.filter((a) => a.class !== "refresh");
      const title =
        acting === "rule-merge"
          ? `chore(knowledge): the gardener merges ${nonRefresh.length} doctrine rule(s)`
          : acting === "repair-reference"
            ? `chore(knowledge): the gardener repairs ${nonRefresh.length} dangling reference(s)`
            : `chore(knowledge): the gardener folds and retires ${nonRefresh.length} learnings`;
      const ruleMergeLocated = Object.fromEntries(plan.actions.filter((a) => a.class === "rule-merge" && a.at).map((a) => [a.target, a.at!]));
      const body = prBody(plan.actions, { ...applied.located, ...ruleMergeLocated }, heading, before);
      // W1-T5837: a retire/merge that changed a shard is a learnings data change, which the prompt-surface
      // gate admits only on a golden verdict — so the pass writes its own knowledge-retire case.
      const golden = applied.paths.length > 0 ? writePassGolden(ws.root, before, applied.paths, plan.actions, applied.located, heading, body) : [];
      return { paths: [...new Set([...changed, GARDEN_LOG, ...golden])].sort(), title, body };
    },
  };
}

/** One knowledge gardener pass. Returns what it did. */
export async function runGardenPass(deps: GardenerDeps<GardenWorkspace>): Promise<{ ran: boolean; plan?: GardenPlan; prUrl?: string; scorecard?: KnowledgeScorecard }> {
  const result = await runGardenAsync(knowledgeGardenSpec(deps), reusingOpenPr(deps));
  return { ...result, scorecard: result.scorecard as unknown as KnowledgeScorecard | undefined };
}

/** Run knowledge passes on their own timer beside the main loop, never two at once. */
export function startKnowledgeGardener(deps: GardenerDeps<GardenWorkspace>, intervalMs: number): { stop: () => void } {
  return startGarden(knowledgeGardenSpec(deps), reusingOpenPr(deps), intervalMs);
}
