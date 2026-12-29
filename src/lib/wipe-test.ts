import type { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  budgetLearningSourceChangeNotes,
  candidateShardFiles,
  DEFAULT_KNOWLEDGE_BUDGET_CHARS,
  loadLayeredLearningsForTaskFiles,
  observeLearningSourceChanges,
  renderMatchedLearnings,
  selectedLearningHandle,
  selectLearnings,
  type LearningSourceChangeInput,
  type LearningSourceChangeSummary,
} from "./learnings.js";
import { appendLedger } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { ledgerLineDigests, readLedgerUnionRecords } from "./ledger-union.js";
import { readLedgerLines } from "./status.js";
import { LoopBoundedChildTimeout } from "./loop-bounded-child.js";
import { execFileRouted } from "./spawn-helper.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import type { Config } from "./config.js";
import type { LayeredLearningsHomes, SelectedLearningHandle, LearningsIndex, LearningsSelectionContext, LearningMatchCounts } from "./learnings.js";
import type { RunResult } from "./run-result.js";
import type { ProofExecOutcome } from "./review.js";

/** `rmd wipe-test` — paired A/B harness measuring whether learnings injection
 *  (learnings.ts, W1-T19) changes a task's outcome (ratifies P12, MASTER-PLAN
 *  §Self-improvement, W1-T86).
 *
 *  Runs the same task twice: arm A unmasked (the real chain `runTaskBody` uses), arm B
 *  masked ({@link computeMatchedLearningsForArm} returns empty text without touching the
 *  learnings store). {@link WipeTestFactor} names which thing arm B masks; {@link
 *  wipeTestFactorMasksLearnings} / {@link wipeTestFactorMasksRecon} are the pure decisions
 *  `run-task.ts`'s dispatch reads.
 *
 *  Invariants: one pair is an anecdote, only {@link aggregateWipeTestPairs} is signal;
 *  `--repo` defaults to the sandbox ({@link resolveWipeTestTarget}); neither arm may arm
 *  or merge its own PR ({@link resolveWipeTestArmPermission}); a pair where neither arm
 *  did work is never ledgered ({@link isWipeTestNullPair}). Running the experiment is an
 *  operator action (Rule 18); this module is the harness. Why:
 *  docs/forensics/wipe-test.md#module-header (P12, W1-T86, W1-T1252, W1-T1253, W1-T1256, W1-T2512). */

// ── ARM A/B PROMPT ASSEMBLY ─────────────────────────────────────────────────

export type WipeTestArm = "A" | "B";

/** Which thing arm B masks (W1-T2512): `"learnings"` masks {@link
 *  computeMatchedLearningsForArm}'s injection; `"recon"` masks the recon worker spawn
 *  (`run-task.ts`'s `opts.maskRecon`); `"rules"` (W1-T2761) masks the policy-gated
 *  `rule_headlines` prompt part (`run-task.ts`'s `opts.maskRules`) — the first worker to ever
 *  see CLAUDE.md's headline index is measured through this factor, never assumed helpful.
 *  Why: docs/forensics/wipe-test.md#wipetestfactor. */
export type WipeTestFactor = "learnings" | "recon" | "rules";

/** Every factor `rmd wipe-test --factor <name>` accepts — the one source {@link
 *  resolveWipeTestFactor} validates against. Why: docs/forensics/wipe-test.md#wipe_test_factors. */
export const WIPE_TEST_FACTORS: readonly WipeTestFactor[] = ["learnings", "recon", "rules"];

/** True only for `factor: "learnings"`, arm `"B"` — the pure decision `run-task.ts`'s
 *  dispatch consults instead of hard-coding it. Why: docs/forensics/wipe-test.md#wipetestfactormaskslearnings. */
export function wipeTestFactorMasksLearnings(factor: WipeTestFactor, arm: WipeTestArm): boolean {
  return factor === "learnings" && arm === "B";
}

/** Sibling of {@link wipeTestFactorMasksLearnings} for the `"recon"` factor — same shape,
 *  opposite masked thing. Why: docs/forensics/wipe-test.md#wipetestfactormasksrecon. */
export function wipeTestFactorMasksRecon(factor: WipeTestFactor, arm: WipeTestArm): boolean {
  return factor === "recon" && arm === "B";
}

/** Sibling of {@link wipeTestFactorMasksLearnings}/{@link wipeTestFactorMasksRecon} for the
 *  `"rules"` factor (W1-T2761) — same shape, masks ONLY the `rule_headlines` prompt part and
 *  nothing else (`run-task.ts`'s `opts.maskRules`). Why: docs/forensics/wipe-test.md#wipetestfactormasksrules. */
export function wipeTestFactorMasksRules(factor: WipeTestFactor, arm: WipeTestArm): boolean {
  return factor === "rules" && arm === "B";
}

/** The load → select → render chain `runTaskBody` calls, as an injectable seam so a test
 *  can spy on each step and prove arm B calls none of them. */
export interface LearningsInjectionDeps {
  loadLayeredLearningsForTaskFiles: typeof loadLayeredLearningsForTaskFiles;
  selectLearnings: typeof selectLearnings;
  renderMatchedLearnings: typeof renderMatchedLearnings;
}

/** The real chain — what a live (non-test) call gets by default. */
export const REAL_LEARNINGS_INJECTION_DEPS: LearningsInjectionDeps = {
  loadLayeredLearningsForTaskFiles,
  selectLearnings,
  renderMatchedLearnings,
};

export interface MatchedLearningsInput {
  homes: LayeredLearningsHomes;
  taskFiles: string[] | undefined;
  selectionContext?: LearningsSelectionContext;
  budgetChars?: number;
  source?: LearningSourceChangeInput;
}

/** What one arm's learnings-injection step produced — the fields `run-task.ts`'s
 *  `learnings.injected` ledger line logs, so either arm logs identically. */
export interface MatchedLearningsResult {
  matchedLearnings: string;
  selectedIds: string[];
  /** W1-T11159: one frozen store+slug+payload handle per selected record, in `selectedIds` order. The rule tool serves from these, never from the bare ids. */
  selectedLearnings: readonly SelectedLearningHandle[];
  droppedIds: string[];
  matchedBy: LearningMatchCounts;
  globalRefusedReason?: string;
  propensity?: Record<string, number>;
  sourceChangeSummary?: LearningSourceChangeSummary;
}

const MASKED_RESULT: MatchedLearningsResult = {
  matchedLearnings: "",
  selectedIds: [],
  selectedLearnings: Object.freeze([]),
  droppedIds: [],
  matchedBy: { file: 0, symbol: 0, error: 0 },
};

/** Compute the matched-learnings text for one arm. Arm "B" returns {@link MASKED_RESULT}
 *  without calling `deps` — masking the text, never touching the store. Arm "A" runs the
 *  real chain `runTaskBody` uses for a normal run. Why:
 *  docs/forensics/wipe-test.md#computematchedlearningsforarm. */
export async function computeMatchedLearningsForArm(
  arm: WipeTestArm,
  input: MatchedLearningsInput,
  deps: LearningsInjectionDeps = REAL_LEARNINGS_INJECTION_DEPS,
): Promise<MatchedLearningsResult> {
  if (arm === "B") return MASKED_RESULT;
  const { entries, globalRefusedReason, sources, projectEntries } = deps.loadLayeredLearningsForTaskFiles(
    input.homes,
    input.taskFiles,
    input.selectionContext,
  );
  const { selected, dropped, matchedBy, propensity } = deps.selectLearnings(
    entries,
    input.taskFiles,
    input.budgetChars,
    input.selectionContext,
  );
  const baseText = deps.renderMatchedLearnings(selected);
  const result: MatchedLearningsResult = {
    matchedLearnings: baseText,
    selectedIds: selected.map((e) => e.id),
    selectedLearnings: Object.freeze(selected.map((e) => selectedLearningHandle(e, sources))),
    droppedIds: dropped.map((e) => e.id),
    matchedBy,
    globalRefusedReason,
    ...(propensity ? { propensity } : {}),
  };
  if (!input.source || selected.length === 0) return result;

  const applicability = createHash("sha256").update(JSON.stringify([input.taskFiles, input.source.applicability]));
  for (const entry of entries) applicability.update(JSON.stringify(entry)).update("\0");
  const observation = await observeLearningSourceChanges(selected, {
    ...input.source, projectEntries, applicability: applicability.digest("hex"),
  });
  const { notes, summary } = budgetLearningSourceChangeNotes(
    selected, observation, Buffer.byteLength(baseText), input.budgetChars ?? DEFAULT_KNOWLEDGE_BUDGET_CHARS,
  );
  return {
    ...result,
    matchedLearnings: notes.size === 0 ? baseText : deps.renderMatchedLearnings(selected, notes),
    sourceChangeSummary: summary,
  };
}

// ── PAIRED RESULTS + DELTAS ─────────────────────────────────────────────────

/** One arm's outcome: turns, cost, verdict, strikes, proof_exec — richer than {@link
 *  RunResult}. Why: docs/forensics/wipe-test.md#wipetestrunresult. */
export interface WipeTestRunResult {
  taskId: string;
  runId: string;
  verdict: RunResult["verdict"];
  numTurns: number;
  costUsd: number;
  strikes: number;
  proofExec: ProofExecOutcome[];
}

/** One wipe-test pair: the SAME task, arm A (unmasked) vs arm B (masked). */
export interface WipeTestPair {
  taskId: string;
  /** Which factor this pair varied. Optional — absent means "learnings" (see {@link
   *  wipeTestPairFactor}), the only factor that existed before W1-T2512. Why:
   *  docs/forensics/wipe-test.md#wipetestpair-factor-field. */
  factor?: WipeTestFactor;
  armA: WipeTestRunResult;
  armB: WipeTestRunResult;
}

/** {@link WipeTestPair.factor}, defaulted — the one place every reader (delta, ledger,
 *  aggregate) resolves "absent means learnings" identically. */
export function wipeTestPairFactor(pair: WipeTestPair): WipeTestFactor {
  return pair.factor ?? "learnings";
}

/** The deltas one pair yields — always B minus A, so a positive turns/cost delta means
 *  masking the factor made the run more expensive (i.e. that factor was helping). */
export interface WipeTestDelta {
  taskId: string;
  /** Carried from the pair via {@link wipeTestPairFactor}, so a delta read in isolation
   *  still says what it measured. */
  factor: WipeTestFactor;
  turnsDelta: number;
  costDelta: number;
  strikesDelta: number;
  verdictA: RunResult["verdict"];
  verdictB: RunResult["verdict"];
  verdictChanged: boolean;
  proofExecPassA: number;
  proofExecPassB: number;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function countExecutedPass(outcomes: ProofExecOutcome[]): number {
  return outcomes.filter((o) => o === "executed_pass").length;
}

/** Pure delta computation for one pair — no I/O, so it is trivially unit-testable
 *  against a hand-seeded fixture pair. */
export function computeWipeTestDelta(pair: WipeTestPair): WipeTestDelta {
  return {
    taskId: pair.taskId,
    factor: wipeTestPairFactor(pair),
    turnsDelta: pair.armB.numTurns - pair.armA.numTurns,
    costDelta: round(pair.armB.costUsd - pair.armA.costUsd),
    strikesDelta: pair.armB.strikes - pair.armA.strikes,
    verdictA: pair.armA.verdict,
    verdictB: pair.armB.verdict,
    verdictChanged: pair.armA.verdict !== pair.armB.verdict,
    proofExecPassA: countExecutedPass(pair.armA.proofExec),
    proofExecPassB: countExecutedPass(pair.armB.proofExec),
  };
}

/** The ledger `step` a pair's deltas are recorded under, so {@link aggregateWipeTestPairs}
 *  can be recomputed from the ledger, not only from pairs held in memory. */
export const WIPE_TEST_PAIR_STEP = "wipetest.pair";

/** Every pair row, off the event loop. W1-T18008: each archive's are kept beside the ledger, so a restarted daemon
 *  unpacks only an archive it has not seen. */
export function readWipeTestPairRowsAsync(stateDir: string): Promise<Array<Record<string, unknown>>> {
  const rotationLines = ledgerLineDigests(stateDir, { holder: "wipe-test-pairs", version: "1", steps: [WIPE_TEST_PAIR_STEP] });
  return readLedgerUnionRecords(stateDir, { step: WIPE_TEST_PAIR_STEP, rotationLines });
}

/** Minimum same-factor pair count before a production report may call the aggregate signal.
 *  Below this floor, the report refuses and names the pair count instead of printing an
 *  anecdotal rate. */
export const WIPE_TEST_PAIRING_FLOOR = 2;

/** Did this arm do any measurable work? Zero turns and zero cost means no worker ran,
 *  whatever the verdict names as the cause. Why: docs/forensics/wipe-test.md#armdidnowork. */
function armDidNoWork(arm: WipeTestRunResult): boolean {
  return arm.numTurns === 0 && arm.costUsd === 0;
}

/** True iff neither arm did any work — a non-measurement whatever caused it; the
 *  ledger-time backstop behind {@link resolveWipeTestPreflight}. Why: docs/forensics/wipe-test.md#iswipetestnullpair. */
export function isWipeTestNullPair(pair: WipeTestPair): boolean {
  return armDidNoWork(pair.armA) && armDidNoWork(pair.armB);
}

/** Compute and ledger one pair's deltas (one `wipetest.pair` line). Writes nothing when
 *  {@link isWipeTestNullPair} holds — the ledger stays byte-for-byte unchanged, since
 *  averaging in a fabricated zero would be worse than fewer points. Why:
 *  docs/forensics/wipe-test.md#ledgerwipetestpair. */
export function ledgerWipeTestPair(ledgerPath: string, runId: string, pair: WipeTestPair): WipeTestDelta {
  const delta = computeWipeTestDelta(pair);
  if (isWipeTestNullPair(pair)) return delta;
  // Why: docs/forensics/wipe-test.md#ledgerwipetestpair (W1-T2512 — a pre-existing row
  // carries no `factor` key; wipeTestPairFactor's default still aggregates it correctly).
  appendLedger(ledgerPath, {
    run_id: runId,
    task_id: pair.taskId,
    step: WIPE_TEST_PAIR_STEP,
    // W1-T2512: named explicitly so a reader of the ledger — not just of the in-memory pair —
    // knows WHICH factor this row varied. A row written before this task carries no `factor`
    // key at all; `wipeTestPairFactor`'s "absent means learnings" default is what makes such a
    // row still aggregate correctly (see `aggregateWipeTestPairs`'s own doc).
    factor: delta.factor,
    arm_a_run_id: pair.armA.runId,
    arm_b_run_id: pair.armB.runId,
    verdict_a: delta.verdictA,
    verdict_b: delta.verdictB,
    verdict_changed: delta.verdictChanged,
    turns_delta: delta.turnsDelta,
    cost_delta: delta.costDelta,
    strikes_delta: delta.strikesDelta,
    proof_exec_pass_a: delta.proofExecPassA,
    proof_exec_pass_b: delta.proofExecPassB,
  });
  return delta;
}

// ── ATTEMPT CLASSIFICATION (W1-T15571) ──────────────────────────────────────

/** A remote run branch as the hygiene pass knows it: its name and its PR state. */
export interface WipeTestAttemptBranch {
  name: string;
  prState: string;
}

/** One verdict per wipe-test attempt branch. `measured` is true exactly when a pair row names the run id. */
export interface WipeTestAttemptVerdict {
  name: string;
  runId: string;
  taskId: string;
  measured: boolean;
  reason: "named_by_pair_row" | "no_pair_row_names_it";
  openPr: boolean;
}

/** W1-T17654: the arm-subject test lives in escalate.ts (which wipe-test.ts's imports reach, so it cannot import this
 *  file back without a cycle); it is re-exported here as the wipe-test module's one name for it. */
export { isWipeTestArmSubject } from "./escalate.js";

/** Classify wipe-test attempt branches against the pair rows that name their run id. PURE: it takes branch
 *  facts and parsed ledger rows and returns verdicts — no exec, push, close or delete. A branch outside the
 *  generated subject shape is never named; an attempt no pair row names is `measured: false` and is kept
 *  (a null pair writes no row, and a row written before arm run ids existed names no attempt). */
export function classifyWipeTestAttemptRefs(input: {
  branches: readonly WipeTestAttemptBranch[];
  pairRows: readonly Record<string, unknown>[];
}): WipeTestAttemptVerdict[] {
  const named = new Set<string>();
  for (const row of input.pairRows) {
    if (row.step !== WIPE_TEST_PAIR_STEP) continue;
    for (const id of [row.arm_a_run_id, row.arm_b_run_id]) {
      if (typeof id === "string" && id.length > 0) named.add(id);
    }
  }
  const verdicts: WipeTestAttemptVerdict[] = [];
  for (const b of input.branches) {
    // A generated subject's run branch: `run-wt-sbx-<n>-<epochMs>` (the `wt-sbx-<n>` id is emitted by
    // generateSandboxTask, the suffix by the run-task verb's `run-<taskId>-<epochMs>`).
    const m = /^run-(wt-sbx-\d+)-\d+$/.exec(b.name);
    if (!m) continue;
    const runId = b.name.slice("run-".length);
    const measured = named.has(runId);
    verdicts.push({
      name: b.name,
      runId,
      taskId: m[1],
      measured,
      reason: measured ? "named_by_pair_row" : "no_pair_row_names_it",
      openPr: b.prState === "open",
    });
  }
  return verdicts;
}

/** Only the classifier's measured attempts may enter the archive lane. Keep the pair's arm ids in the close reason. */
export function planMeasuredWipeTestAttemptDisposition(input: {
  branches: readonly WipeTestAttemptBranch[];
  pairRows: readonly Record<string, unknown>[];
  shaByName: ReadonlyMap<string, string>;
}) {
  return classifyWipeTestAttemptRefs(input).filter((a) => a.measured).flatMap((a) => {
    const sha = input.shaByName.get(a.name);
    const pair = input.pairRows.find((r) => r.step === WIPE_TEST_PAIR_STEP &&
      (r.arm_a_run_id === a.runId || r.arm_b_run_id === a.runId))!;
    const arms = [pair.arm_a_run_id, pair.arm_b_run_id].filter((id) => typeof id === "string" && id.length > 0);
    return sha === undefined ? [] : [{ name: a.name, sha, taskId: a.taskId, ageMs: 0,
      reason: "wipe_test_measured" as const, prState: input.branches.find((b) => b.name === a.name)!.prState,
      closeReason: `measured wipe-test pair arm runs ${arms.join(", ")}` }];
  });
}

// ── AGGREGATION ──────────────────────────────────────────────────────────────

/** The aggregate over N pairs — the publishable learning-utility number. A single pair
 *  is an anecdote; this is signal. Why: docs/forensics/wipe-test.md#wipetestaggregate. */
export interface WipeTestAggregate {
  /** Which factor every pair in this aggregate varied — `null` only for the empty
   *  aggregate. Never a mix: {@link aggregateWipeTestPairs} refuses to average two. */
  factor: WipeTestFactor | null;
  pairs: number;
  avgTurnsDelta: number;
  avgCostDelta: number;
  avgStrikesDelta: number;
  verdictChangedCount: number;
  verdictChangedRate: number;
}

const EMPTY_AGGREGATE: WipeTestAggregate = {
  factor: null,
  pairs: 0,
  avgTurnsDelta: 0,
  avgCostDelta: 0,
  avgStrikesDelta: 0,
  verdictChangedCount: 0,
  verdictChangedRate: 0,
};

/** Aggregate many seeded pairs into one report (map → reduce → round). Zero pairs is a
 *  well-defined empty aggregate, never NaN. Refuses to average pairs across factors —
 *  throws if they name more than one {@link wipeTestPairFactor}, since a learnings delta
 *  and a recon delta share no unit; filter `pairs` to one factor first. Why:
 *  docs/forensics/wipe-test.md#aggregatewipetestpairs. */
export function aggregateWipeTestPairs(pairs: WipeTestPair[]): WipeTestAggregate {
  if (pairs.length === 0) return EMPTY_AGGREGATE;
  const deltas = pairs.map(computeWipeTestDelta);
  const factors = new Set(deltas.map((d) => d.factor));
  if (factors.size > 1) {
    throw new Error(
      `aggregateWipeTestPairs: pairs vary more than one factor (${[...factors].sort().join(", ")}) — ` +
        "an aggregate is only ever signal for ONE factor at a time; filter to a single factor " +
        "(e.g. pairs.filter((p) => wipeTestPairFactor(p) === \"recon\")) before aggregating.",
    );
  }
  const n = deltas.length;
  const sum = (f: (d: WipeTestDelta) => number) => deltas.reduce((s, d) => s + f(d), 0);
  const verdictChangedCount = deltas.filter((d) => d.verdictChanged).length;
  return {
    factor: deltas[0].factor,
    pairs: n,
    avgTurnsDelta: round(sum((d) => d.turnsDelta) / n),
    avgCostDelta: round(sum((d) => d.costDelta) / n),
    avgStrikesDelta: round(sum((d) => d.strikesDelta) / n),
    verdictChangedCount,
    verdictChangedRate: round(verdictChangedCount / n),
  };
}

// ── SANDBOX SUBJECT GENERATION (W1-T1253) ────────────────────────────────────

/** One synthetic wipe-test subject for the sandbox target: a `files:` list a generated task
 *  record would carry, plus the shard filenames those files actually select. Why:
 *  docs/forensics/wipe-test.md#sandboxsubject. */
export interface SandboxSubject {
  /** Ever-distinct id (see {@link generateSandboxTask}'s `seq`) — never drawn from a
   *  fixed roster, so it never runs out. */
  id: string;
  /** The `files:` a task record built from this subject would carry. */
  files: string[];
  /** The shard filenames `files` actually select, per {@link candidateShardFiles} — the
   *  real lookup's output, since one path can select more than one shard. */
  selectedShards: string[];
}

/** The literal (glob-free) entries of `index.files[shard].globs` — a glob containing `*` can
 *  match paths this generator never names, so only literal globs are usable as a path. */
function literalGlobsFor(index: LearningsIndex, shard: string): string[] {
  return (index.files[shard]?.globs ?? []).filter((glob) => !glob.includes("*"));
}

/** One literal path per shard in `index` that selects that shard and no other, found by
 *  running {@link candidateShardFiles} rather than reasoning about paths. A shard with no
 *  isolating path in the current corpus is absent from the returned map. Why:
 *  docs/forensics/wipe-test.md#isolatingpathsbyshard. */
function isolatingPathsByShard(index: LearningsIndex): Map<string, string> {
  const out = new Map<string, string>();
  for (const shard of Object.keys(index.files)) {
    for (const path of literalGlobsFor(index, shard)) {
      const selected = candidateShardFiles(index, [path]);
      if (selected.length === 1 && selected[0] === shard) {
        out.set(shard, path);
        break;
      }
    }
  }
  return out;
}

/** A single literal path in `index` whose real selection equals `shards` EXACTLY (sorted) —
 *  e.g. `src/lib/review.ts` alone selects exactly `["ci.yaml","failures.yaml"]`. `undefined`
 *  if no single literal path reaches that exact combination in one hop. */
function exactMultiShardPath(index: LearningsIndex, shards: string[]): string | undefined {
  const want = shards.join(" ");
  for (const shard of shards) {
    for (const path of literalGlobsFor(index, shard)) {
      if (candidateShardFiles(index, [path]).join(" ") === want) return path;
    }
  }
  return undefined;
}

/** Generate one fresh sandbox subject selecting exactly `shards`, synthesized from the
 *  real project-layer corpus rather than a fixed roster that runs out (W1-T1253). Pure —
 *  `seq` is the caller's job. Prefers a single literal path reaching `shards` in one hop,
 *  falling back to one isolating path per shard; throws rather than returning a wrong
 *  subject. Why: docs/forensics/wipe-test.md#generatesandboxtask. */
export function generateSandboxTask(index: LearningsIndex, shards: string[], seq: number): SandboxSubject {
  if (shards.length === 0) {
    throw new Error("generateSandboxTask: 'shards' must name at least one shard.");
  }
  const known = new Set(Object.keys(index.files));
  for (const shard of shards) {
    if (!known.has(shard)) {
      throw new Error(
        `generateSandboxTask: unknown shard '${shard}' (index carries: ${[...known].sort().join(", ")}).`,
      );
    }
  }
  const sortedShards = [...new Set(shards)].sort();
  const exact = exactMultiShardPath(index, sortedShards);
  let files: string[];
  if (exact) {
    files = [exact];
  } else {
    const isolating = isolatingPathsByShard(index);
    files = sortedShards.map((shard) => {
      const path = isolating.get(shard);
      if (!path) {
        throw new Error(`generateSandboxTask: shard '${shard}' has no isolating literal path in this corpus.`);
      }
      return path;
    });
  }
  return {
    id: `wt-sbx-${seq}`,
    files,
    selectedShards: candidateShardFiles(index, files),
  };
}

// ── NO-MERGE BOUNDARY (design note (iv), (vi), (ix) of W1-T1256) ────────────

/** Operator ruling (W1-T1256): neither wipe-test arm may arm or merge its own PR — a
 *  merged arm A moves `origin/main`, flipping arm B's own already-merged read (`runTask`'s
 *  W1-T319 guard) and refusing arm B at zero cost. The ruling instead measures a pair at
 *  the verdict (turns, cost, verdict, strikes, proof_exec are all determined before any
 *  merge), so refusing to arm loses no signal. `run-task.ts` consults this immediately
 *  before it would otherwise arm auto-merge. Falsifier: test/wipe-test-arm-isolation.test.ts.
 *  Why: docs/forensics/wipe-test.md#resolvewipetestarmpermission. */
export interface WipeTestArmDecision {
  armed: boolean;
  reason?: string;
}

export function resolveWipeTestArmPermission(noMerge: boolean): WipeTestArmDecision {
  if (!noMerge) return { armed: true };
  return {
    armed: false,
    reason:
      "wipe-test no-merge boundary (W1-T1256): neither arm may arm or merge its own PR — the pair " +
      "is measured at the verdict, not at the merge, because a merged arm A moves origin/main and " +
      "flips arm B's own already-merged read, a remote channel no local reset can reach.",
  };
}

// ── ARM ORDER ALTERNATION (design note (vii) of W1-T1256) ───────────────────

/** A guard against a residual leak the no-merge boundary above does not name — arm A
 *  dispatching first on every pair would make such a leak systematic; alternating turns
 *  a fixed bias into scatter. Pure: `pairIndex` is the caller's own ledgered-pair count
 *  (parity decides order; it never changes which arm is "A" vs "B"). Why:
 *  docs/forensics/wipe-test.md#resolvewipetestarmorder. */
export function resolveWipeTestArmOrder(pairIndex: number): [WipeTestArm, WipeTestArm] {
  return pairIndex % 2 === 0 ? ["A", "B"] : ["B", "A"];
}

// ── SANDBOX-ONLY GUARD ───────────────────────────────────────────────────────

/** The default (and, without an override, only) repo `rmd wipe-test` targets — a run
 *  dispatches a real task twice, so it must never silently land on the primary repo. Why:
 *  docs/forensics/wipe-test.md#wipe_test_sandbox_default. */
export const WIPE_TEST_SANDBOX_DEFAULT = "remudero-sandbox";

export interface WipeTestTarget {
  repo: string;
}

/** `--flag value` lookup over a raw argv tail, duplicated from `run-task.ts` (not
 *  imported — `src/lib` may not import the CLI entrypoint). */
function flagValue(rest: string[], flag: string): string | undefined {
  const i = rest.indexOf(flag);
  return i >= 0 ? rest[i + 1] : undefined;
}

/** Resolve which repo `rmd wipe-test` targets. Pure. Defaults to {@link
 *  WIPE_TEST_SANDBOX_DEFAULT}; any other `--repo` is refused unless `--allow-non-sandbox`
 *  is also passed — experiments never burn a non-sandbox repo unflagged. */
export function resolveWipeTestTarget(
  rest: string[],
  sandboxDefault: string = WIPE_TEST_SANDBOX_DEFAULT,
): { target: WipeTestTarget } | { error: string } {
  const repoFlag = flagValue(rest, "--repo");
  const allowNonSandbox = rest.includes("--allow-non-sandbox");
  const repo = repoFlag ?? sandboxDefault;
  if (repo !== sandboxDefault && !allowNonSandbox) {
    return {
      error:
        `rmd wipe-test: refusing non-sandbox target '${repo}' — a wipe-test run dispatches a ` +
        `real task TWICE (real budget, real PRs) and must not burn the primary repo unflagged. ` +
        `Default target is the sandbox: \`rmd wipe-test <task-id> --repo ${sandboxDefault}\`. To ` +
        `target a different repo deliberately, pass --allow-non-sandbox.`,
    };
  }
  return { target: { repo } };
}

/** Resolve which factor `rmd wipe-test --factor <name>` varies (W1-T2512); pure, same
 *  shape as {@link resolveWipeTestTarget}. Omitted defaults to `"learnings"`; unrecognized
 *  is refused, never silently coerced. Why: docs/forensics/wipe-test.md#resolvewipetestfactor. */
export function resolveWipeTestFactor(rest: string[]): { factor: WipeTestFactor } | { error: string } {
  const raw = flagValue(rest, "--factor");
  if (raw === undefined) return { factor: "learnings" };
  if ((WIPE_TEST_FACTORS as readonly string[]).includes(raw)) return { factor: raw as WipeTestFactor };
  return {
    error:
      `rmd wipe-test: unknown --factor '${raw}' — must be one of: ${WIPE_TEST_FACTORS.join(", ")}. ` +
      `Omitting --factor defaults to "learnings".`,
  };
}

// ── PRE-FLIGHT REFUSAL (design note (i)) ─────────────────────────────────────

/** What the caller already knows about `taskId` from the same projection `runTask`'s own
 *  W1-T319 already-merged guard consults, derived before either arm dispatches — this
 *  module never re-derives it, nor imports the CLI-only pieces that would take
 *  (`src/lib` may not import the CLI entrypoint). */
export interface WipeTestMergedState {
  merged: boolean;
  prUrl?: string;
}

/** Pre-flight for `rmd wipe-test`: refuse before either arm dispatches when the
 *  projection already reports `taskId` merged, naming the reason — instead of paying
 *  for two arms `runTask`'s own W1-T319 guard would refuse anyway. Pure: takes the
 *  already-derived {@link WipeTestMergedState}. Why:
 *  docs/forensics/wipe-test.md#resolvewipetestpreflight. */
export function resolveWipeTestPreflight(taskId: string, state: WipeTestMergedState): { ok: true } | { error: string } {
  if (!state.merged) return { ok: true };
  return {
    error:
      `rmd wipe-test: refusing ${taskId} — it is already merged${state.prUrl ? ` (${state.prUrl})` : ""}, so ` +
      `runTask's own already-merged guard (W1-T319) would refuse BOTH arms at zero cost and the pair ` +
      `would ledger two refusals, not a measurement. Neither arm was dispatched and no wipetest.pair ` +
      `line was written.`,
  };
}

// ── REAL-RUN DERIVATION (CLI glue) ───────────────────────────────────────────

const DONE_STEPS = new Set(["recon.done", "implement.done", "implement.resumed"]);

/** Best-effort derivation of a {@link WipeTestRunResult} from a real {@link RunResult} plus
 *  the ledger. `numTurns` sums this run's own `DONE_STEPS`; `strikes`/`proofExec` are
 *  task-scoped best-effort reads. CLI glue only. Why:
 *  docs/forensics/wipe-test.md#derivewipetestrunresult. */
export function deriveWipeTestRunResult(
  result: RunResult,
  ledgerLines: Array<Record<string, unknown>>,
): WipeTestRunResult {
  const numTurns = ledgerLines
    .filter((l) => l.run_id === result.runId && typeof l.step === "string" && DONE_STEPS.has(l.step as string))
    .reduce((s, l) => s + (typeof l.num_turns === "number" ? l.num_turns : 0), 0);
  const strikes = ledgerLines.filter(
    (l) => l.task_id === result.taskId && l.step === "fix.dispatch" && typeof l.strike === "number",
  ).length;
  let proofExec: ProofExecOutcome[] = [];
  for (const l of ledgerLines) {
    if (l.task_id === result.taskId && l.step === "review.posted" && Array.isArray(l.proof_exec)) {
      proofExec = l.proof_exec as ProofExecOutcome[]; // last one wins — the CURRENT posted verdict
    }
  }
  return {
    taskId: result.taskId,
    runId: result.runId,
    verdict: result.verdict,
    numTurns,
    costUsd: result.costUsd,
    strikes,
    proofExec,
  };
}

export interface WipeTestPairSubject {
  id: string;
  files?: readonly string[];
  selectedShards?: readonly string[];
}

export interface WipeTestRunTaskOptions {
  planPath?: string;
  config?: Config;
  skipGitSync?: boolean;
  maskLearnings?: boolean;
  maskRecon?: boolean;
  maskRules?: boolean;
  noMerge?: boolean;
  onArmWorktreeProvisioned?: (worktreePath: string) => void;
  /** W1-T17007: the generated subject's record text, which exists only in this clone. */
  sealedSubjectRecord?: string;
}

export type WipeTestRunTask = (taskId: string, opts: WipeTestRunTaskOptions) => Promise<RunResult>;

interface WipeTestSandboxGitBound {
  boundMs: number;
  basis: string;
  samples: number;
  childRunId: string;
}

export interface WipeTestPairRunDeps {
  config: Config;
  repoRoot: string;
  owner: string;
  selfRepo: string;
  targetArgs?: string[];
  runTaskFn: WipeTestRunTask;
  execFileSyncFn?: typeof execFileSync;
  gitStatusFn?: (checkoutPath: string) => { headSha: string; entries: string[] };
  sandboxGitBound?: WipeTestSandboxGitBound;
  ledgerPath?: string;
  runId?: string;
  pairIndex?: number;
  resolveMergedState: (taskId: string, planPath: string, config: Config) => WipeTestMergedState;
  now?: () => Date;
}

export type WipeTestPairRunResult =
  | {
      status: "measured";
      target: WipeTestTarget;
      planPath: string;
      runId: string;
      pair: WipeTestPair;
      delta: WipeTestDelta;
    }
  | {
      status: "refused";
      reason: string;
      target?: WipeTestTarget;
      planPath?: string;
      runId?: string;
    };

function ledgerPathForRoot(root: string): string {
  return join(root, "state", LEDGER_FILENAME);
}

/** The plan record a generated subject is dispatched from. It names its `origin:`, which the pre-dispatch linter
 *  requires of every task (Rules 16/17): without it every cadence fire from 2026-09-25 to 2026-10-26 was refused
 *  (`[provenance] missing origin:`), and the refusal's escalation then failed on a sandbox repo with issues disabled. */
export function renderGeneratedSubjectTask(subject: WipeTestPairSubject, repo: string): string {
  const [target] = subject.files ?? [];
  if (!target || subject.files?.some((path) => !path || /[\s*?\[\]]/.test(path))) {
    throw new Error(`renderGeneratedSubjectTask: ${subject.id} must select at least one literal file path and no globs`);
  }
  const marker = `wipe-test-subject ${subject.id}`;
  // The word boundary keeps wt-sbx-1 from matching a line for wt-sbx-10.
  const proof = `grep: ${marker}\\> in ${target}`;
  return [
    `- id: ${JSON.stringify(subject.id)}`,
    `  title: ${JSON.stringify(`wipe-test sandbox subject ${subject.id}`)}`,
    `  repo: ${JSON.stringify(repo)}`,
    "  depends_on: []",
    "  type: implement",
    "  verify: auto",
    "  risk: low",
    `  origin: ${JSON.stringify(`wipe-test cadence: synthetic subject ${subject.id} generated from the learnings index (W1-T1256)`)}`,
    `  files: ${JSON.stringify(subject.files)}`,
    "  design: |",
    `    Append one line containing \`${marker}\` to \`${target}\`.`,
    "    Create the file if it does not exist. Use a non-comment line that keeps the file's syntax valid.",
    "  acceptance:",
    `    - claim: ${JSON.stringify(`${target} gains one line containing ${marker}.`)}`,
    `      proof: ${JSON.stringify(proof)}`,
    "  note: |",
    "    Synthetic wipe-test cadence subject, generated from the learnings index.",
  ].join("\n") + "\n";
}

function materializeGeneratedSubject(planPath: string, subject: WipeTestPairSubject, repo: string): void {
  if (!subject.files) return;
  const shardDir = join(dirname(planPath), "tasks.d");
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(join(shardDir, `${subject.id}.yaml`), renderGeneratedSubjectTask(subject, repo), "utf8");
}

async function prepareWipeTestSandbox(
  repoDir: string, repo: string, taskId: string, ledgerPath: string, deps: WipeTestPairRunDeps,
): Promise<string | undefined> {
  const { execFileSyncFn, sandboxGitBound } = deps;
  if (!existsSync(repoDir)) {
    mkdirSync(dirname(repoDir), { recursive: true });
    const args = ["repo", "clone", `${deps.owner}/${repo}`, repoDir];
    if (execFileSyncFn) execFileSyncFn("gh", args, { stdio: "inherit" });
    else await execFileRouted("gh", args, { encoding: "utf8" });
    return;
  }

  const timeout = sandboxGitBound?.boundMs;
  const options = { timeout, configReadTimeoutMs: timeout, killSignal: "SIGKILL" as const, processGroup: timeout !== undefined };
  let operation = "fetch";
  try {
    if (execFileSyncFn) {
      execFileSyncFn("git", ["-C", repoDir, "fetch", "--quiet", "origin"], { stdio: "pipe" });
      execFileSyncFn("git", ["-C", repoDir, "reset", "--hard", "--quiet", "origin/main"], { stdio: "pipe" });
      return;
    }
    const started = performance.now();
    await hostWorktreeGitAsync(repoDir, ["fetch", "--quiet", "origin"], options);
    if (sandboxGitBound) {
      const { boundMs, basis, samples, childRunId } = sandboxGitBound;
      appendLedger(ledgerPath, {
        step: "wipetest.child", run_id: childRunId, task_id: taskId, outcome: "fetch_settled",
        fetch_elapsed_ms: Math.ceil(performance.now() - started),
        bound_ms: boundMs, bound_basis: basis, bound_samples: samples,
      });
    }
    operation = "reset";
    await hostWorktreeGitAsync(repoDir, ["reset", "--hard", "--quiet", "origin/main"], options);
  } catch (e) {
    if (!(e instanceof LoopBoundedChildTimeout) || !sandboxGitBound) throw e;
    const { boundMs, basis, samples } = sandboxGitBound;
    return `wipe-test sandbox ${operation} exceeded its ${boundMs} ms bound (${basis}, ${samples} samples)`;
  }
}

// ── ARM PR CLOSE ─────────────────────────────────────────────────────────────

/** The ledger step one closed (or unclosable) arm PR writes. */
export const WIPE_TEST_ARM_PR_CLOSED_STEP = "wipetest.arm_pr_closed";
const WIPE_TEST_ARM_GIT_STATUS_STEP = "wipetest.arm_git_status";

function readArmGitStatus(checkoutPath: string): { headSha: string; entries: string[] } {
  const headSha = hostWorktreeGit(checkoutPath, ["--no-optional-locks", "rev-parse", "HEAD"]).trim();
  const status = hostWorktreeGit(checkoutPath, ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"]);
  return { headSha, entries: status.split("\n").filter((line) => line.length > 0) };
}

function ledgerArmGitStatus(
  ledgerPath: string, runId: string, taskId: string, arm: WipeTestArm,
  phase: "source_before" | "worktree_provisioned" | "arm_finished", checkoutPath: string | undefined,
  gitStatusFn: NonNullable<WipeTestPairRunDeps["gitStatusFn"]>,
): void {
  const row = { step: WIPE_TEST_ARM_GIT_STATUS_STEP, run_id: runId, task_id: taskId, arm, phase,
    checkout_path: checkoutPath ?? null };
  let snapshot;
  try {
    if (checkoutPath === undefined || !statSync(checkoutPath, { throwIfNoEntry: false })) {
      appendLedger(ledgerPath, { ...row, head_sha: null, status: "absent",
        reason: checkoutPath === undefined ? "arm worktree was not provisioned" : `checkout does not exist: ${checkoutPath}` });
      return;
    }
    snapshot = gitStatusFn(checkoutPath);
  } catch (error) {
    appendLedger(ledgerPath, { ...row, head_sha: null, status: "unreadable", reason: String(error) });
    return;
  }
  appendLedger(ledgerPath, { ...row, head_sha: snapshot.headSha, status: "read",
    entries: snapshot.entries.slice(0, 200), total_entries: snapshot.entries.length });
}

/** The comment a pair leaves on the arm PR it closes. It names the run ids so the pair row can be found. */
export function wipeTestArmPrCloseComment(subjectId: string, pairRunId: string, armRunId: string): string {
  return `Closed by wipe-test pair ${pairRunId} (subject ${subjectId}, arm run ${armRunId}). ` +
    "Neither arm merges its own PR (W1-T1256): the pair is measured at the verdict. The branch is kept.";
}

/** Close every PR the pair's arms opened, keeping their branches. No instance manages the sandbox, so a PR
 *  left open stays open for ever. A merged arm is skipped. One ledger row per PR; a failed close is
 *  recorded as `failed` with its error and never stops the next close or changes the pair. */
async function closeWipeTestArmPrs(
  ledgerPath: string, pairRunId: string, subjectId: string,
  results: readonly (RunResult | undefined)[], deps: Pick<WipeTestPairRunDeps, "execFileSyncFn">,
): Promise<void> {
  for (const result of results) {
    if (result === undefined || !result.prUrl || result.verdict === "merged") continue;
    const args = ["pr", "close", result.prUrl, "--comment", wipeTestArmPrCloseComment(subjectId, pairRunId, result.runId)];
    let error: string | undefined;
    try {
      if (deps.execFileSyncFn) deps.execFileSyncFn("gh", args, { stdio: "pipe" });
      else await execFileRouted("gh", args, { encoding: "utf8" });
    } catch (err) {
      // Recorded on the row below as outcome failed; the pair and the next close go on.
      error = String((err as Error)?.message ?? err);
    }
    appendLedger(ledgerPath, {
      run_id: pairRunId, task_id: subjectId, step: WIPE_TEST_ARM_PR_CLOSED_STEP,
      arm_run_id: result.runId, pr_url: result.prUrl, outcome: error === undefined ? "closed" : "failed",
      ...(error === undefined ? {} : { error }),
    });
  }
}

/** Run one wipe-test pair. This is the shared core behind the operator CLI verb and the cadence
 *  rung: both paths resolve the target, prepare the sandbox checkout, preflight the subject, run
 *  the two isolated arms, and ledger through {@link ledgerWipeTestPair}. */
export async function runWipeTestPair(
  subject: WipeTestPairSubject,
  factor: WipeTestFactor,
  deps: WipeTestPairRunDeps,
): Promise<WipeTestPairRunResult> {
  const targetArgs = deps.targetArgs ?? [];
  const resolved = resolveWipeTestTarget(targetArgs);
  if ("error" in resolved) return { status: "refused", reason: resolved.error };
  const { repo } = resolved.target;

  const ledgerPath = deps.ledgerPath ?? ledgerPathForRoot(deps.config.root);
  const isSelf = repo === deps.selfRepo;
  const reposDir = join(deps.config.root, "repos");
  const planPath = isSelf ? join(deps.repoRoot, "plan", "tasks.yaml") : join(reposDir, repo, "plan", "tasks.yaml");

  if (!isSelf) {
    const reason = await prepareWipeTestSandbox(join(reposDir, repo), repo, subject.id, ledgerPath, deps);
    if (reason) return { status: "refused", reason, target: resolved.target, planPath };
  }
  materializeGeneratedSubject(planPath, subject, repo);
  // W1-T17007: the record is never committed, so each arm's review reads this text, not the base's missing copy.
  const sealedSubjectRecord = subject.files ? renderGeneratedSubjectTask(subject, repo) : undefined;

  const preflight = resolveWipeTestPreflight(subject.id, deps.resolveMergedState(subject.id, planPath, deps.config));
  if ("error" in preflight) {
    return { status: "refused", reason: preflight.error, target: resolved.target, planPath };
  }

  // ledger-read-intent: live — arm ordering matches the original CLI path, which deliberately
  // counts only already-written live pair rows before dispatching either arm.
  const priorLedgerLines = readLedgerLines(ledgerPath);
  const pairIndex =
    deps.pairIndex ??
    priorLedgerLines.filter((l) => l.task_id === subject.id && l.step === WIPE_TEST_PAIR_STEP).length;
  const dispatchOrder = resolveWipeTestArmOrder(pairIndex);
  const runId = deps.runId ?? `WIPETEST-${deps.now?.().getTime() ?? Date.now()}`;

  const rawResults: Partial<Record<WipeTestArm, RunResult>> = {};
  const gitStatusFn = deps.gitStatusFn ?? readArmGitStatus;
  const sourcePath = isSelf ? deps.repoRoot : join(reposDir, repo);
  try {
    for (const arm of dispatchOrder) {
      const label = `${factor}${arm === "A" ? " ON" : " MASKED"}`;
      console.log(`### rmd wipe-test — ${subject.id} on ${deps.owner}/${repo}: arm ${arm} (${label})`);
      ledgerArmGitStatus(ledgerPath, runId, subject.id, arm, "source_before", sourcePath, gitStatusFn);
      let armWorktreePath: string | undefined;
      try {
        rawResults[arm] = await deps.runTaskFn(subject.id, {
          planPath,
          config: deps.config,
          skipGitSync: true,
          ...(wipeTestFactorMasksLearnings(factor, arm) ? { maskLearnings: true } : {}),
          ...(wipeTestFactorMasksRecon(factor, arm) ? { maskRecon: true } : {}),
          ...(wipeTestFactorMasksRules(factor, arm) ? { maskRules: true } : {}),
          ...(sealedSubjectRecord === undefined ? {} : { sealedSubjectRecord }),
          noMerge: true,
          onArmWorktreeProvisioned: (worktreePath) => {
            armWorktreePath = worktreePath;
            ledgerArmGitStatus(ledgerPath, runId, subject.id, arm, "worktree_provisioned", worktreePath, gitStatusFn);
          },
        });
      } finally {
        ledgerArmGitStatus(ledgerPath, runId, subject.id, arm, "arm_finished", armWorktreePath, gitStatusFn);
      }
    }
  } finally {
    // An arm that threw still has its sibling's PR closed.
    await closeWipeTestArmPrs(ledgerPath, runId, subject.id, dispatchOrder.map((arm) => rawResults[arm]), deps);
  }

  // ledger-read-intent: live — derive arm metrics from the same live ledger rows the original
  // CLI path read immediately after both arms completed.
  const ledgerLines = readLedgerLines(ledgerPath);
  const pair: WipeTestPair = {
    taskId: subject.id,
    factor,
    armA: deriveWipeTestRunResult(rawResults.A!, ledgerLines),
    armB: deriveWipeTestRunResult(rawResults.B!, ledgerLines),
  };
  const delta = ledgerWipeTestPair(ledgerPath, runId, pair);
  return { status: "measured", target: resolved.target, planPath, runId, pair, delta };
}
