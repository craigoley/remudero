import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { isMap, isScalar, isSeq, parseDocument, stringify } from "yaml";

import { backlogEvidence, backlogLandingGuard, judgeBacklog, ownProofsHoldOnMain, satisfiedByMainFromRows, type BacklogDisposition } from "./backlog-gardener.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import type { Escalation } from "./escalate.js";
import { buildThatChangedOnlyItsTest, expectedSymptomAsk, expectedSymptomPrompt, parseExpectedSymptom, readSymptomRows, scoutSymptomStep, symptomRowKinds, symptomWriters,
  type ExpectedSymptomEvidence } from "./expected-symptom.js";
import { landTaskFilesAsync, PLAN_PREFLIGHT_REFUSED, type LandTaskFilesOpts, type TaskFileInput, type TaskFilesLandingResult } from "./feedback-landing.js";
import { writeAtomic } from "./fs-race-safe.js";
import { gardenLedgerBucket, gardenStatePath, readGardenState, type GardenAction, type GardenCheckout, type GardenerDeps, type GardenSpec, type GardenTaskIdMinter } from "./gardener.js";
import { gardenLedgerDigests } from "./gardener-runtime.js";
import { readMainHistory, standingPullRequestCommit } from "./main-history.js";
import { readOriginMainSha } from "./inbox.js";
import { recordedLedgerSteps } from "./ledger-evidence.js";
import { readLedgerUnionRecordsSync } from "./ledger-union.js";
import { machineShardFilingRefusal, reparkStaleRuling } from "./machine-filing.js";
import { preDispatchContractRevision, readPriorRefusal } from "./dispatch-repair.js";
import { readOperatorReleaseRecords, renderFilingRulingBlock, type MachineJudgement } from "./machine-filing-judge.js";
import { releasePinMatches } from "./operator-release.js";
import { isScoutDraftShape, parseTasksFromYaml, type LedgerEvidenceSpec, type Plan, type Task } from "./plan.js";
import { grepProofHeldAt, grepProofHolds, planCheapFingerprint, planInventory, type PlanGardenOps, type PlanInventory, type PlanOpsCatalog, type PlanOpsRead } from "./plan-gardener.js";
import { escapeGrepLiteral, planPrPreflightAtCommitAsync } from "./plan-pr-emitter.js";
import { PR_OPEN_SATISFIED_BY_MAIN_STEP } from "./pr-open.js";
import { raiseRiskToHigh } from "./proof-amendment.js";
import { ACCEPTANCE_PROOF_GRAMMAR } from "./proof-grammar.js";
import { liveRefusalClasses, liveRefusals, refusalHoldRecordChanged, refusalPointerAsRefused, refusalsByHold } from "./refusal-amendment.js";
import { materialiseBaseGrepTree } from "./proof-base-stale.js";
import { INSTRUMENT_SURFACE, certainHeadRefusals, commentOnlyGrepProofRefusal, isDialectPrefixed, parseWhitelistedProof, resolveNameFilteredCandidates, resolveProofTestPath } from "./review.js";
import { declaresDesignInvariant, designContractChanged, lintTask, promoteIntroducedPlanOnlyDiagnostics, sharedProofViolations, taskRulingPin } from "./task-linter.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/**
 * The redesign gardener lets the plan Architect amend a held task or propose retirement backed by main.
 *
 * A fix round that stands down ("fix needs design at this exact head", a refused criterion whose refusal-amendment
 * pointer says "an Architect must make the change above") holds its PR until the task's record changes. Nothing made
 * that change but a person, so on 2026-10-29 seven fleet PRs waited hours behind 149 needs-human issues. This garden
 * asks an LLM Architect for the smallest amendment that lets the next round build the SAME claims, and lands it as a
 * plan PR that review and auto-merge judge like any other. Standing rule 16 is enforced in code, never trusted to the
 * model: every claim survives verbatim and in order, `files:` only grows, and an instrument path, a workflow, a deploy
 * file or a plan file is never granted. A merged amendment changes the task's contract revision, which is exactly what
 * releases the sweep's design and stand-down holds. When the Architect answers GRILL, or the code refuses its edit, the
 * PR stays on the SLO ladder (HELD_ESCALATION_SLO_MS in sweep.ts), which judges a rebuild or a digest.
 */

export type RedesignClass = "amend" | "retire" | "split";
export const REDESIGN_CLASSES: readonly RedesignClass[] = ["amend", "retire", "split"];
export const REDESIGN_NAME = "redesign";
export const REDESIGN_JUDGED_STEP = "redesign.judged";
const REDESIGN_SCORECARD_STEP = `${REDESIGN_NAME}.scorecard`;
export const REDESIGN_OPS_LANDING_STEP = `${REDESIGN_NAME}.ops_landing_submitted`;
export const REDESIGN_OPS_LANDING_RESULT_STEP = `${REDESIGN_NAME}.ops_landing_result`;
/** W1-T17206: the steps a pass reads over the ledger's whole history. They are few rows, so they share one digest per archive. */
const REDESIGN_HISTORY_STEPS: readonly string[] = [
  REDESIGN_JUDGED_STEP, REDESIGN_SCORECARD_STEP, REDESIGN_OPS_LANDING_STEP, REDESIGN_OPS_LANDING_RESULT_STEP, PR_OPEN_SATISFIED_BY_MAIN_STEP,
];
/** A submitted ops record no landing result answered for this long was lost (a restart, a skipped landing), so is released. */
export const REDESIGN_OPS_LANDING_LOST_MS = 2 * 60 * 60_000;
/** A refusal that judged nothing about the record's bytes: another edit holds the path, or main moved under it. */
const UNJUDGED_REFUSAL = /^(?:another edit of .+ waits for its landing|another member of the atomic landing was removed or changed|origin\/main (?:does not hold|changed) )/;
/** A hold younger than this is left to the fix lane's own next pass; an hour also bounds re-asking on a flapping hold. */
export const REDESIGN_AFTER_MS = 60 * 60_000;
/** BACKSTOP on spend: how many tasks one pass asks about. A pass can also ask for one amendment repair.
 *  Each landing is one plan PR to review; the signature dedup is the primary control on re-asking. */
export const REDESIGN_MAX_PER_PASS = 2;
/** A held PR the sweep has not disposed for this long is no longer being swept (merged, closed or rebuilt). */
const SWEPT_RECENTLY_MS = 2 * 60 * 60_000;
const EVIDENCE_WINDOW_MS = 7 * 24 * 60 * 60_000;
const HOLD_REASON = /^(?:fix needs design at this exact head|fix stood down at )/;
/** W1-T13657: the sweep's wait on a task contract amendment (W1-T12714) is a hold too; nothing else makes the amendment. */
const AMENDMENT_WAIT = /^fix needs a task contract amendment at this exact head/;
const isHold = (r: Row): r is Row & { reason: string } => typeof r.reason === "string" &&
  ((r.disposition === "refused-escalate" && HOLD_REASON.test(r.reason)) || (r.disposition === "wait" && AMENDMENT_WAIT.test(r.reason)));
const POINTER = /^ {2}# refusal-amendment \(.*(?:\n {2}# {3}.*)*/gm;
/** The stamp refusal-amendment.ts writes into the pointer's head: `(<task>, run <run>, <iso>)`. */
export const POINTER_STAMP_RE = /^ {2}# refusal-amendment \([^,]+, run [^,]+, (\d{4}-\d\d-\d\dT[\d:.]+Z)\)/;
/** redesignEditRefusal's refusal of a rewrite of a proof that already resolves at a held head. */
const HELD_HEAD_PROOF_REFUSAL = /^criterion \d+'s proof already resolves at /;
const CHANGES_NOTHING = "the edit changes nothing";
/** The head of the evidence line a shard's pointers make; every other evidence line is a held open pull request's. */
const POINTER_EVIDENCE = "refusal-amendment pointer in the shard:";
const MARKER = (signature: string) => `  # redesign: signature=${signature}`;
/** One shard line recording the Architect's decision for this evidence signature. */
export const REDESIGN_MARKER_RE = /^ {2}# redesign: signature=([a-f0-9]{16})$/;
const FORBIDDEN_PREFIXES = [".github/", "deploy/", "plan/", "state/", "hooks/"];

type Row = Record<string, unknown>;
export type PathKind = "file" | "dir" | "none";

export interface RedesignEdit {
  filesAdd: string[];
  proofs: Array<{ criterion: number; proof: string }>;
  /** W1-T17184: the ledger rows the next builder needs staged, joined to the ones the record already names. */
  ledgerEvidence?: Pick<LedgerEvidenceSpec, "steps" | "window_days">;
  amendment: string;
  reason: string;
}

/** W1-T15406: one child of a split: the parent's criteria it carries (1-based), the parent files it declares, its approach. */
export interface RedesignSplitChild {
  criteria: number[];
  files: string[];
  amendment: string;
}

export interface RedesignSplit {
  children: RedesignSplitChild[];
  reason: string;
}

interface RedesignRetirement {
  retirement: Extract<BacklogDisposition, { kind: "retire" }>["retirement"];
  reason: string;
}

export type RedesignAction = GardenAction<RedesignClass> & {
  shard: string;
  signature: string;
  /** One key per evidence line ({@link RedesignCandidate.keys}), recorded with every verdict and landing. */
  keys: string[];
  /** W1-T17534: the record's one redraft after the ops landing's plan preflight refused its last draft. */
  lintRedraft?: true;
} & (
  | { class: "amend"; edit: RedesignEdit }
  | { class: "retire"; edit: RedesignRetirement; confirmation: string; original: string }
  | { class: "split"; edit: RedesignSplit; original: string }
);

export interface RedesignCandidate {
  id: string;
  shard: string;
  text: string;
  evidence: string[];
  signature: string;
  /** One key per evidence line: the candidate is asked only while one of them has no verdict and no landing. */
  keys: string[];
  /** W1-T15384: a held PR with no task trailer, keyed `PR-<n>`: no shard, so the Architect's answer is a recorded
   *  verdict (its threat model in the reason), never a landing. Present only when true. */
  trailerless?: true;
  /** W1-T15489: the held PR and head a trailerless candidate was asked about, recorded on its verdict row so the sweep
   *  reads the Architect's answer against that exact head. Present only with `trailerless`. */
  held?: { prNumber: number; prUrl?: string; headSha: string };
  heldHeads?: string[];
  /** W1-T17534: the held reason of an ops landing whose plan preflight refused this record's last draft, naming each
   *  violation it reported. Present only while that refusal releases the record for its one redraft. */
  lintRedraft?: string;
}

export interface RedesignInventory {
  candidates: number;
  actions: RedesignAction[];
  outcomes: Array<{ task_id: string; outcome: RedesignClass | "grill" | "refused" | "unparseable"; reason: string }>;
}

export interface RedesignSources {
  clock: Clock;
  plan: () => PlanInventory;
  readShard: (rel: string, taskId?: string) => string;
  /** Rows of exactly the named steps since `sinceIso`. */
  ledger: (steps: readonly string[], sinceIso: string) => readonly Row[];
  /** W1-T20150: rows of one step since `since`, or of one task, read off the event loop. Rejects when an archive can't be read. */
  symptomRows: (query: Parameters<typeof readSymptomRows>[1]) => Promise<readonly Row[]>;
  /** What the repo path is: a directory would grant every file under it, so only a file or a new test is declared. */
  pathKind: (rel: string) => PathKind;
  /** One tool-less Architect spawn. */
  judgeText: (prompt: string) => Promise<string>;
  /** The landing guard's verdict on the edited shard, checked before an amend is accepted, so an amendment the guard
   *  would refuse is a recorded refusal rather than a filing that fails on every pass. */
  landingRefusal: (rel: string, text: string, pinnedBase?: string, catalog?: Plan) => string | undefined;
  /** Signatures a landed PR carried, an open PR carries, or an operator's close declined: none is asked again. */
  settled: () => ReadonlySet<string>;
  /** A repo file's text at the Architect's head, or undefined when it is absent; lets the edit guard read a grep proof's
   *  target. Without it only a pattern that opens with a comment opener is judged. */
  readTarget?: (rel: string) => string | undefined;
  /** W1-T18767: when the operator released this task's present contract, or undefined. Throws when the releases cannot be read. */
  operatorReleasedAt?: (task: Task) => number | undefined;
  /** Whether the hold a refusal recorded still covers this task's present contract, as the daemon decides it. Undefined
   *  when no hold is on record: the comment is then the only evidence, as it was. */
  refusalHoldStands?: (task: Task) => boolean | undefined;
  /** Undefined means the head could not be read; it is not evidence that a proof is absent. */
  proofResolvesAt?: (proof: string, head: string) => boolean | undefined | Promise<boolean | undefined>;
  /** W1-T17184: every step the ledger's archives hold. Throws when none can be read. */
  ledgerSteps: () => Promise<ReadonlySet<string>>;
  /** W1-T15406: reserves one task id for a split child against the branch its landing files from. Absent, no split lands. */
  mintTaskId?: GardenTaskIdMinter;
  prepareSplitMinter?: () => Promise<GardenTaskIdMinter>;
  judgeSplitChild?: (task: Task, catalog: Plan) => Promise<MachineJudgement>;
}

const signatureOf = (id: string, evidence: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify([id, ...evidence])).digest("hex").slice(0, 16);

/** The verdict and landing keys a ledger row carries: its signature and, since round 8 of #15621, its evidence keys. */
const rowKeys = (r: Row, signatures: unknown): string[] => [
  ...(Array.isArray(signatures) ? signatures.map(String) : typeof signatures === "string" ? [signatures] : []),
  ...(Array.isArray(r.evidence_keys) ? r.evidence_keys.map(String) : []),
];

/** One submitted ops record, keyed by its path and bytes: the edit carries its signature marker, so the bytes name it. */
const opsRecordKey = (path: string, content: string) => ({ path, content_sha: createHash("sha256").update(content).digest("hex").slice(0, 16) });

export interface RedesignOpsRecordOutcome { path: string; content_sha: string; outcome: "held" | "released"; reason: string }

/**
 * W1-T14882: what one landing call did with one submitted ops record, read from that record's own entries in the
 * result, never from the queue's counts (they cover every staged file of the repository). A record the landing
 * carries, queues, or refused on its own bytes (a preflight red main does not share, the same bytes set aside, a
 * closed landing PR) stays held: it is in flight or declined. A record the landing never judged is released for
 * another attempt: the preflight timed out, main was red or its probe could not run, another edit or main moved under
 * it, or nothing was staged for it at all.
 */
function unjudgedRefusal(refusal: TaskFilesLandingResult["refused"][number]): boolean {
  return refusal.timedOut === true || refusal.mainRed === true || refusal.mainRedProbeError !== undefined ||
    UNJUDGED_REFUSAL.test(refusal.reason);
}

export function redesignOpsRecordOutcome(result: TaskFilesLandingResult, input: Pick<TaskFileInput, "relPath" | "content">): RedesignOpsRecordOutcome {
  const key = opsRecordKey(input.relPath, input.content);
  const refusal = [...result.refused, ...result.setAside].find((r) => r.path === input.relPath);
  if (refusal !== undefined) return { ...key, outcome: unjudgedRefusal(refusal) ? "released" : "held", reason: refusal.reason };
  if (result.landed.includes(input.relPath)) return { ...key, outcome: "held", reason: `carried by ${result.prUrl ?? "the landing pull request"}` };
  if (result.waiting.includes(input.relPath)) return { ...key, outcome: "held", reason: result.error ?? "staged behind the landing" };
  return { ...key, outcome: "released", reason: result.error ?? "the landing staged nothing for it" };
}

/**
 * W1-T14882: the sealed landing the redesign pass's ops edits go through (productionPlanGardenOps' `landTaskFiles`),
 * recording each submitted record's own outcome so the next pass holds or releases exactly that record's signatures.
 */
export function redesignOpsLandTaskFiles(
  log: GardenerDeps["log"], land: typeof landTaskFilesAsync = landTaskFilesAsync, mainProbe?: RedesignOpsMainProbe,
): typeof landTaskFilesAsync {
  return async (root, inputs, opts) => {
    let result: TaskFilesLandingResult;
    try {
      result = await land(root, inputs, mainProbe === undefined ? opts : { ...opts, planPrPreflight: mainProbePreflight(root, opts.planPrPreflight, mainProbe, log) });
    } catch (error) {
      // The owner logs the throw too; here it only releases the records it never judged.
      const reason = `the landing threw: ${String((error as Error)?.message ?? error)}`;
      log(REDESIGN_OPS_LANDING_RESULT_STEP, { records: inputs.map((i) => ({ ...opsRecordKey(i.relPath, i.content), outcome: "released", reason })) });
      throw error;
    }
    // A record an earlier call left waiting or carried can be set aside by this call. Only an unjudged set-aside
    // (origin/main moved under it, a preflight timeout or red main) releases it by path; a closed-PR decline or a
    // refusal of its own bytes is a judgement that keeps it held, so a declined record is never asked again (a plan
    // preflight's refusal is redrafted once, W1-T17534: opsLandingHolds).
    const own = new Set(inputs.map((i) => i.relPath));
    const later = [...result.refused, ...result.setAside].filter((r) => !own.has(r.path) && unjudgedRefusal(r))
      .map((r) => ({ path: r.path, outcome: "released" as const, reason: r.reason }));
    log(REDESIGN_OPS_LANDING_RESULT_STEP, { pr_url: result.prUrl ?? null, records: [...inputs.map((input) => redesignOpsRecordOutcome(result, input)), ...later] });
    return result;
  };
}

/** The plan PR preflight the ops landing's main-red probe runs on ops main itself, and the public code root it reads. */
export interface RedesignOpsMainProbe {
  codeRoot: string;
  inner?: typeof planPrPreflightAtCommitAsync;
}

/**
 * W1-T14882: the ops landing's preflight with its main-red probe let through the unmoved-records guard. The guard
 * judges a candidate by its parent; the probe's commit is ops main itself, whose parent at ops main == pin is older
 * than the pin, so the guard threw and every own-red refusal came back unjudged. Main overwrites nothing of its own,
 * so a commit equal to the checkout's origin/main runs the plan preflight directly; every other commit keeps the guard.
 */
function mainProbePreflight(
  root: string, guarded: LandTaskFilesOpts["planPrPreflight"], probe: RedesignOpsMainProbe, log: GardenerDeps["log"],
): LandTaskFilesOpts["planPrPreflight"] {
  if (guarded === undefined) return undefined;
  const inner = probe.inner ?? planPrPreflightAtCommitAsync;
  return async (sha, pr) => {
    let main: string;
    try { main = (await hostWorktreeGitAsync(root, ["rev-parse", "--verify", "origin/main^{commit}"])).trim(); }
    catch { return guarded(sha, pr); /* an unreadable main leaves every commit to the guard */ }
    return sha === main ? inner(root, sha, { ...pr, codeRoot: probe.codeRoot, bodyProofRoot: "plan" }, { log }) : guarded(sha, pr);
  };
}

/**
 * W1-T14882: the signatures and evidence keys ops landings still hold. Each submitted record is answered by the first
 * result naming its path and bytes after it: held stays held, released frees it. A later result naming only the path
 * (another call set the waiting or carried file aside) releases it too. One no result answered is in flight
 * until REDESIGN_OPS_LANDING_LOST_MS, after which it was lost. Rows tie on `ts` in ledger order. A held plan-preflight
 * refusal of a first draft is released for one redraft once it is old enough (W1-T17534, {@link opsLandingHolds}).
 */
export function redesignOpsHeld(rows: readonly Row[], now: number): string[] {
  return opsLandingHolds(rows, now).held;
}

/**
 * The keys ops landings hold, and (W1-T17534) the keys a lint hold releases for the record's one redraft, each with the
 * held reason that names the violations. A record the landing held because its plan preflight refused the record's own
 * bytes was declined by no person, and only a redraft that reads those violations can change it; that redraft's own
 * submission records `lint_redraft`, so a second refusal of it stays held. The release waits REDESIGN_AFTER_MS from the
 * refusal, as a fix-lane hold waits before it is first asked, so a later pass redrafts it and a flapping refusal is not
 * re-asked. Every other held outcome (carried, staged, declined by a closed pull request) holds as before.
 */
function opsLandingHolds(rows: readonly Row[], now: number): { held: string[]; redrafts: Map<string, string> } {
  const records = new Map<string, { keys: string[]; at: number; outcome?: unknown; reason?: unknown; answeredAt?: number; redraft: boolean }>();
  const ordered = rows.map((row, index) => ({ row, index }))
    .sort((a, b) => String(a.row.ts ?? "").localeCompare(String(b.row.ts ?? "")) || a.index - b.index);
  for (const { row } of ordered) {
    if (!Array.isArray(row.records)) continue;
    for (const entry of row.records as unknown[]) {
      if (entry === null || typeof entry !== "object") continue;
      const record = entry as Row;
      // A later call's set-aside names only the path: it releases every record held there, whatever its bytes.
      if (row.step === REDESIGN_OPS_LANDING_RESULT_STEP && record.content_sha === undefined && record.outcome === "released") {
        for (const [key, held] of records) if (key.startsWith(`${String(record.path)}\0`) && held.outcome !== "released") held.outcome = "released";
        continue;
      }
      const id = `${String(record.path)}\0${String(record.content_sha)}`;
      if (row.step === REDESIGN_OPS_LANDING_STEP) {
        records.set(id, { keys: rowKeys(record, record.signatures), at: Date.parse(String(row.ts)), redraft: record.lint_redraft === true });
      }
      const submitted = records.get(id);
      if (row.step === REDESIGN_OPS_LANDING_RESULT_STEP && submitted !== undefined && submitted.outcome === undefined) {
        Object.assign(submitted, { outcome: record.outcome, reason: record.reason, answeredAt: Date.parse(String(row.ts)) });
      }
    }
  }
  const redraftDue = (r: { outcome?: unknown; reason?: unknown; answeredAt?: number; redraft: boolean }) => r.outcome === "held" && !r.redraft &&
    typeof r.reason === "string" && r.reason.startsWith(PLAN_PREFLIGHT_REFUSED) && now - r.answeredAt! >= REDESIGN_AFTER_MS;
  const held = [...records.values()].filter((r) => (r.outcome === "held" && !redraftDue(r)) ||
    (r.outcome === undefined && Number.isFinite(r.at) && now - r.at <= REDESIGN_OPS_LANDING_LOST_MS)).flatMap((r) => r.keys);
  // A key another record still holds (the redraft itself, in flight or refused again) is never released by an older hold.
  const holding = new Set(held);
  const redrafts = new Map<string, string>();
  for (const r of records.values()) if (redraftDue(r)) for (const key of r.keys) if (!holding.has(key)) redrafts.set(key, r.reason as string);
  return { held, redrafts };
}

/** W1-T15384: the marker the sweep's design hold carries when every review round found a new issue (fix-progress-judge.ts
 *  NEW_FINDINGS_REDESIGN_REASON, which this module does not import: that module reaches sweep.ts's dependents). */
const NEW_FINDINGS_MARKER = "(new findings each round)";

/** W1-T15489: where the sweep's hold row appends what the Architect answered for a trailerless PR (sweep.ts
 *  REDESIGN_ANSWER_MARKER, which this module does not import). The hold is the evidence; the answer is not new evidence,
 *  so it is cut before the evidence line is signed and the Architect is not asked again about its own answer. */
const REDESIGN_ANSWER_MARKER = " — redesign answer (W1-T15489): ";
const holdEvidence = (reason: string) => reason.split(REDESIGN_ANSWER_MARKER)[0]!;

/** W1-T15384: the identity a PR with no Remudero-Task trailer is held under. The sweep writes such a PR's hold under
 *  task "SWEEP", which names no record, so the gardener keys it by the PR itself, as the review and fix lanes do. */
const PR_KEY = /^PR-\d+$/;
export function redesignHoldId(row: Row): string | undefined {
  if (typeof row.task_id === "string" && row.task_id !== "SWEEP") return row.task_id;
  return typeof row.pr_number === "number" ? `PR-${row.pr_number}` : undefined;
}

/** W1-T15384: a trailerless PR has no plan record to amend: its body's Acceptance block is its contract. */
const trailerlessText = (id: string, prUrl: string | undefined) =>
  `${id} (${prUrl ?? "url unrecorded"}) carries no Remudero-Task trailer: its body's Acceptance block is its contract, ` +
  "and no plan record exists to amend.";

/** W1-T18767: the pointer stays in the record as history after the refusal is settled. An operator's release of the present
 *  contract that is newer than it answers it, and an amendment now would void that release. A hold line that still stands
 *  ends only when the record changes, so its task stays the Architect's. */
function releasedSinceRefusal(sources: RedesignSources, task: Task, shardText: string, refusedAt: number): boolean {
  if (liveRefusalClasses(shardText).size > 0) return false;
  // A record corrected by hand has no live hold line and a contract the recorded hold no longer covers, so the daemon
  // offers it again. Its comment is history: read as evidence, the edited line signed as a new refusal and was asked
  // about a second time (W1-T19612, 2026-12-29).
  if (sources.refusalHoldStands?.(task) === false) return true;
  const releasedAt = sources.operatorReleasedAt?.(task);
  return releasedAt !== undefined && releasedAt > refusedAt;
}

/** The tasks a person was asked to redesign and has not: a refusal-amendment pointer, or a PR the sweep holds. A
 *  trailerless PR held on new findings each round (W1-T15384) is a candidate too, keyed `PR-<n>` with no shard. */
export function redesignCandidates(sources: RedesignSources): RedesignCandidate[] {
  const now = sources.clock.now();
  const plan = sources.plan();
  const open = new Map(plan.open.map((t) => [t.id, t]));
  const evidence = new Map<string, string[]>();
  const trailerless = new Map<string, NonNullable<RedesignCandidate["held"]>>();
  const heldHeads = new Map<string, Set<string>>();
  const add = (id: string, line: string) => {
    if (!(open.has(id) && plan.shards.has(id) || trailerless.has(id))) return;
    const list = evidence.get(id) ?? [];
    if (!list.includes(line)) list.push(line);
    evidence.set(id, list);
  };
  const rows = sources.ledger(["sweep.disposed"], fixedClock(now - EVIDENCE_WINDOW_MS).iso());
  const newest = new Map<number, Row>();
  for (const row of rows) {
    if (row.step !== "sweep.disposed" || typeof row.pr_number !== "number") continue;
    const prior = newest.get(row.pr_number);
    if (prior === undefined || String(row.ts) >= String(prior.ts)) newest.set(row.pr_number, row);
  }
  // A PR the sweep still disposes is its task's to judge: the task's pointer waits until EVERY such PR's hold qualifies,
  // so a qualifying older PR never speaks for a younger one. A pointer holds its task from dispatch until the record
  // changes (readWorkerRefusalHold), so once no live PR owns the task, nothing but an amendment moves it, and the
  // pointer is the Architect's whatever became of an earlier PR. The sweep writes no row when a PR closes, so "live" is
  // read as disposed within SWEPT_RECENTLY_MS; a closed PR's task waits at most that long.
  const waiting = new Set<string>();
  for (const row of newest.values()) {
    const at = Date.parse(String(row.ts));
    const holdId = redesignHoldId(row);
    if (holdId === undefined || !Number.isFinite(at) || now - at > SWEPT_RECENTLY_MS) continue;
    // Every live PR waits its task's pointer until its own hold qualifies below.
    waiting.add(`${holdId}#${row.pr_number}`);
    if (!isHold(row)) continue;
    // The hold is aged from the start of its unbroken run: walking back from the newest row, any other disposition, an
    // unrelated refusal or another head ends it, so an interrupted hold restarts its hour.
    const history = rows.filter((r) => r.step === "sweep.disposed" && r.pr_number === row.pr_number)
      .sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
    let heldSince = at;
    for (const r of history) {
      const ts = Date.parse(String(r.ts));
      if (!isHold(r) || r.head_sha !== row.head_sha || !Number.isFinite(ts)) break;
      heldSince = Math.min(heldSince, ts);
    }
    if (now - heldSince < REDESIGN_AFTER_MS) continue;
    waiting.delete(`${holdId}#${row.pr_number}`);
    if (typeof row.head_sha === "string" && row.head_sha.length > 0) {
      const heads = heldHeads.get(holdId) ?? new Set<string>();
      heads.add(row.head_sha);
      heldHeads.set(holdId, heads);
    }
    if (PR_KEY.test(holdId) && !open.has(holdId) && row.reason.includes(NEW_FINDINGS_MARKER)) {
      trailerless.set(holdId, { prNumber: row.pr_number as number, headSha: String(row.head_sha),
        ...(typeof row.pr_url === "string" ? { prUrl: row.pr_url } : {}) });
    }
    add(holdId, `PR #${row.pr_number} at head ${String(row.head_sha).slice(0, 7)} is held: ${holdEvidence(row.reason).slice(0, 1500)}`);
  }
  for (const [id, task] of open) {
    const rel = plan.shards.get(id);
    if (rel === undefined || [...waiting].some((key) => key.startsWith(`${id}#`))) continue;
    // refusal-amendment.ts appends each run's pointer above `status:`, so a shard can hold several: every one is
    // evidence, and the NEWEST stamp is when the lane last stood down. A pointer set younger than the fix lane's hour,
    // or one with no stamp to age, is not yet the Architect's.
    const shardText = sources.readShard(rel, id);
    const pointers = [...shardText.matchAll(POINTER)].map((m) => refusalPointerAsRefused(m[0]));
    const stamps = pointers.map((p) => Date.parse(POINTER_STAMP_RE.exec(p)?.[1] ?? ""));
    if (pointers.length > 0 && stamps.every(Number.isFinite) && now - Math.max(...stamps) >= REDESIGN_AFTER_MS &&
      !releasedSinceRefusal(sources, task, shardText, Math.max(...stamps))) {
      add(id, `${POINTER_EVIDENCE}\n${pointers.map((p) => p.trim()).join("\n")}`);
    }
  }
  // A verdict is never windowed: an unchanged pointer is the same evidence a week later, and is not asked again. It is
  // kept per evidence line, because the set of lines is windowed: a hold row leaving the seven days changes the set,
  // and a set that only lost lines, or reordered them, holds no line a verdict has not already seen.
  const judged = new Set(sources.ledger([REDESIGN_JUDGED_STEP], fixedClock(0).iso())
    .filter((r) => r.retryable !== true).flatMap((r) => rowKeys(r, r.signature)));
  // An accepted decision is recorded by its landing: the open PR holds it, a merge marks the shard, a close
  // declines it, and a filing that failed leaves it free to be asked again.
  const settled = sources.settled();
  // W1-T17534: a record whose last draft the ops landing's plan preflight refused is redrafted once, with its violations.
  const redrafts = evidence.size === 0 ? new Map<string, string>()
    : opsLandingHolds(sources.ledger([REDESIGN_OPS_LANDING_STEP, REDESIGN_OPS_LANDING_RESULT_STEP], fixedClock(0).iso()), now).redrafts;
  const out: RedesignCandidate[] = [];
  for (const [id, unordered] of evidence) {
    const pr = trailerless.has(id);
    const shard = pr ? "" : plan.shards.get(id)!;
    const held = trailerless.get(id);
    const text = pr ? trailerlessText(id, held?.prUrl) : sources.readShard(shard, id);
    const lines = [...unordered].sort();
    const signature = signatureOf(id, lines);
    const keys = lines.map((line) => signatureOf(id, [line]));
    const marked = text.split("\n").some((line) => REDESIGN_MARKER_RE.exec(line)?.[1] === signature);
    const known = (key: string) => judged.has(key) || settled.has(key);
    if (!marked && !known(signature) && !keys.every(known)) {
      const lintRedraft = [signature, ...keys].map((key) => redrafts.get(key)).find((reason) => reason !== undefined);
      out.push({ id, shard, text, evidence: lines, signature, keys,
        ...(heldHeads.has(id) ? { heldHeads: [...heldHeads.get(id)!] } : {}),
        ...(lintRedraft === undefined ? {} : { lintRedraft }),
        ...(pr ? { trailerless: true as const, held: held! } : {}) });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
}

/** W1-T15384: what a hold on new findings each round asks the Architect for: the threat model the rounds never had. */
const THREAT_MODEL_ASK = [
  "",
  "THREAT MODEL REQUIRED: this PR's fix rounds each found a NEW review finding (new findings each round), so the design",
  "is unsound, not nearly done; another amendment of the same shape buys another round. The amendment must state an",
  "explicit threat model the next builder builds against, naming each of:",
  "- the identity key every write of the contested state is keyed on;",
  "- the single writer allowed to change that state;",
  "- the lease on the last-read tip, and what a writer does when the tip moved under it;",
  "- the locked re-read of the state under that lease before any write.",
  "If the claims cannot hold under such a model, answer GRILL.",
];

/** W1-T16983: a needs-operator-input pointer proposes recording the decision as a precondition, which decides nothing. */
const OPERATOR_INPUT_ASK = [
  "",
  "OPERATOR INPUT MISSING: a worker refused a criterion as needs-operator-input. Writing the missing input down as a",
  "precondition does not supply it, and an amendment of words alone is refused.",
  "First ask whether the missing input is rows of the fleet's ledger, which no worker can read: an extract, an aggregate, a",
  "count, an error text or a reason that some recorded step carries. Then no person is needed: answer amend, and name the",
  "rows in a `ledger_evidence` field of the JSON object. Words in the amendment stage nothing; only the field does:",
  '{"verdict":"amend","reason":"one sentence","files_add":[],"proofs":[],"ledger_evidence":{"steps":["run.start"],"window_days":7},"amendment":"plain text"}',
  "The daemon is authorized to read those rows and puts them in the next builder's checkout. Name every step the criterion",
  "counts or joins, and a window in whole days that covers the period it measures. Code checks each name, so choose the",
  "likeliest ones instead of asking a person to confirm them.",
  "Otherwise: Change a proof or add a file so the next build can satisfy the same claim without that input, or answer GRILL",
  "and say in the reason what a person must decide. Only a `unit test:` proof counts as a changed proof here: a `grep:` shows",
  "that a text is there, never that the missing input was supplied.",
];

/** For a criterion that an earlier amendment already answered: {@link statedPreconditionRefusal} refuses another one. */
const OPERATOR_INPUT_ASKED_AGAIN = [
  "",
  "OPERATOR INPUT STILL MISSING: a worker refused a criterion as needs-operator-input, an amendment answered it, and the next",
  "worker refused the same criterion for the same lack. Another amendment is refused. Answer GRILL and say in the reason, in",
  "one plain sentence, what a person must decide or supply, or answer RETIRE when main already satisfies the claims.",
];

const PREMISE_GONE_ASK = [
  "",
  "PREMISE GONE: a worker refused a criterion as premise-rotted: what the task sets out to change is not there, or main",
  "already has it. A reworded proof or a new test does not bring the premise back, and an amendment of those alone is",
  "refused, because the next build would meet the same refusal.",
  "Answer RETIRE when main already does the work or the claims are overtaken. Answer amend only when the claims still have",
  "work to do at another place: add the source file that holds it to files_add. Otherwise answer GRILL and say what is gone.",
];

/** The step names to choose from, whole, so the Architect copies a name instead of building or recalling one. */
async function ledgerStepMenu(sources: RedesignSources): Promise<string> {
  try {
    return `LEDGER STEPS, every one the ledger holds; copy names from here exactly:\n${[...await sources.ledgerSteps()].sort().join(" ")}`;
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    return `LEDGER STEPS could not be read (${reason}), so a ledger_evidence cannot be accepted now.`;
  }
}

export function redesignPrompt(candidate: RedesignCandidate, stepMenu = "", symptom?: ExpectedSymptomEvidence): string {
  return [
    "You are the plan Architect (MASTER-PLAN §5B). A fix worker could not build this task and stood down, so its PR waits on",
    "a person. Propose the SMALLEST amendment to the task record that lets the next build satisfy the SAME claims.",
    "",
    "Standing rule 16: the Architect may correct a mis-specified task through a plan PR, and NO criterion is dropped or",
    "weakened. You may: add paths to `files:` (never remove one), restate a criterion's proof so it tests that SAME claim",
    "more directly, and write an `amendment:` that tells the next builder what changed and how to approach the work.",
    "An amendment must preserve every claim in order and leave status, priority, verify and depends_on untouched.",
    "Never add a path under .github/, deploy/, plan/, state/ or hooks/, nor a CI instrument (a ratchet, baseline or gate",
    "script, src/lib/review.ts): those grants are the operator's alone. If the fix needs one of them, a credential, a policy",
    "or security decision, answer GRILL.",
    "The amended record must pass the plan linter as it lands, and a record with `author_class: machine` may add only paths",
    "that already exist. Add only the paths the claims need: when they span a second subsystem, code raises the record to",
    "risk: high (Rule 19 sizing) and sends a machine record back to its judge.",
    "Answer SPLIT when the claims are right but too much for one build: name two or more child tasks, give each a",
    "non-empty set of the task's criterion numbers (every criterion in exactly one child; code copies each claim and proof",
    "verbatim), a non-empty subset of the task's `files:` (never a new path) and an amendment telling its builder the approach.",
    "Answer RETIRE if the work is already done or overtaken on main. Use closed for completed work and withdrawn for a",
    "superseded task. Code must confirm the retirement through the task's proofs, a build satisfied by main, or a merged",
    "replacement that covers the declared files and satisfies the proofs. Give a one-sentence reason. Otherwise GRILL",
    "when the claims cannot be preserved by an amendment.",
    "",
    ...ACCEPTANCE_PROOF_GRAMMAR,
    "",
    "Answer with exactly one line starting `REDESIGN:` followed by a JSON object:",
    '{"verdict":"amend"|"grill","reason":"one sentence","files_add":["path"],"proofs":[{"criterion":1,"proof":"unit test: ..."}],"amendment":"plain text"}',
    '{"verdict":"retire","retirement":"closed"|"withdrawn","reason":"one sentence"}',
    '{"verdict":"split","reason":"one sentence","children":[{"criteria":[1],"files":["path"],"amendment":"plain text"}]}',
    "",
    ...(candidate.trailerless ? [
      "THIS PR HAS NO TASK RECORD: no amendment or retirement can land for it. Answer GRILL, and put the threat model",
      "below in the reason, so the person who rebuilds or re-scopes the PR builds against it.",
      `${candidate.id} is the case and ledger key only, never a plan task ID.`,
      "Do not invent a W1-T ID or infer a contract from a missing task record.",
      `The contract is the PR body's Acceptance block at held head ${candidate.held?.headSha}.`,
      "If the operator chooses to file remediation work, present it as a ratification candidate with a NEW-* placeholder;",
      "rmd approve reserves the real task ID.",
      "",
    ] : []),
    `${candidate.trailerless ? "PR" : "TASK"} ${candidate.id}${candidate.trailerless ? "" : ` (shard ${candidate.shard})`}:`,
    candidate.text.trimEnd(),
    "",
    "WHY IT IS HELD:",
    ...candidate.evidence.map((e) => `- ${e}`),
    ...(candidate.evidence.some((e) => e.includes(NEW_FINDINGS_MARKER)) ? THREAT_MODEL_ASK : []),
    ...(premiseGone(candidate.text) ? PREMISE_GONE_ASK : []),
    ...(!awaitsOperatorInput(candidate.text) ? []
      : inputAskedAgain(candidate.text).length > 0 ? OPERATOR_INPUT_ASKED_AGAIN : [...OPERATOR_INPUT_ASK, "", stepMenu]),
    ...(symptom === undefined ? [] : expectedSymptomAsk(symptom)),
  ].join("\n");
}

type Parsed =
  | { verdict: "amend"; edit: RedesignEdit }
  | { verdict: "split"; edit: RedesignSplit }
  | { verdict: "retire"; edit: RedesignRetirement }
  | { verdict: "grill" | "unparseable"; reason: string };

export function parseRedesignAnswer(text: string): Parsed {
  const line = text.split("\n").find((l) => l.trim().startsWith("REDESIGN:"));
  if (line === undefined) return { verdict: "unparseable", reason: "no REDESIGN: line" };
  let decoded: unknown;
  try { decoded = JSON.parse(line.trim().slice("REDESIGN:".length)); }
  catch (error) { return { verdict: "unparseable", reason: `REDESIGN: is not JSON (${String(error)})` }; }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    return { verdict: "unparseable", reason: "REDESIGN: needs a JSON object" };
  }
  const value = decoded as Row;
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  if (value.verdict === "grill") return { verdict: "grill", reason: reason || "no reason given" };
  if (value.verdict === "retire") {
    const { retirement } = value;
    return (retirement === "closed" || retirement === "withdrawn") && reason
      ? { verdict: "retire", edit: { retirement, reason: reason.replace(/\s+/g, " ") } }
      : { verdict: "unparseable", reason: "retire needs a closed or withdrawn retirement and a reason" };
  }
  if (value.verdict === "split") {
    const children = value.children;
    if (!Array.isArray(children)) return { verdict: "unparseable", reason: "split needs a children array" };
    const shaped = children.every((c) => c !== null && typeof c === "object" && !Array.isArray(c) &&
      Array.isArray((c as Row).criteria) && ((c as Row).criteria as unknown[]).every(Number.isSafeInteger) &&
      Array.isArray((c as Row).files) && ((c as Row).files as unknown[]).every((f) => typeof f === "string") &&
      typeof (c as Row).amendment === "string" && ((c as Row).amendment as string).trim() !== "");
    if (!reason || !shaped) return { verdict: "unparseable", reason: "split needs a reason and children of {criteria, files, amendment}" };
    return { verdict: "split", edit: { reason: reason.replace(/\s+/g, " "), children: children.map((c) => ({
      criteria: [...(c as Row).criteria as number[]], files: [...(c as Row).files as string[]], amendment: ((c as Row).amendment as string).trim() })) } };
  }
  if (value.verdict !== "amend") return { verdict: "unparseable", reason: `verdict ${JSON.stringify(value.verdict)}` };
  const filesAdd = Array.isArray(value.files_add) ? value.files_add : [];
  const proofs = Array.isArray(value.proofs) ? value.proofs : [];
  const amendment = typeof value.amendment === "string" ? value.amendment.trim() : "";
  if (!filesAdd.every((p) => typeof p === "string") ||
      !proofs.every((p) => typeof p === "object" && p !== null && Number.isSafeInteger((p as Row).criterion) && typeof (p as Row).proof === "string") ||
      !amendment || !reason) return { verdict: "unparseable", reason: "amend needs reason, amendment, string files_add and {criterion, proof} proofs" };
  const evidence = value.ledger_evidence ?? undefined;
  if (evidence !== undefined && !isEvidenceAsk(evidence)) {
    return { verdict: "unparseable", reason: "ledger_evidence needs steps (exact ledger step names) and window_days (a positive whole number)" };
  }
  return { verdict: "amend", edit: { filesAdd: filesAdd as string[], proofs: proofs as RedesignEdit["proofs"], amendment, reason,
    ...(evidence === undefined ? {} : { ledgerEvidence: { steps: evidence.steps, window_days: evidence.window_days } }) } };
}

/** The names are written into the record's text, so only plain step names pass. */
function isEvidenceAsk(value: unknown): value is NonNullable<RedesignEdit["ledgerEvidence"]> {
  const { steps, window_days: days } = value as Row;
  return Array.isArray(steps) && steps.length > 0 && steps.every((s) => typeof s === "string" && /^[\w.:-]+$/.test(s)) &&
    Number.isSafeInteger(days) && (days as number) > 0;
}

/** The record's `ledger_evidence` after this edit: the steps of both and the longer window, so it only grows. */
function grownEvidence(task: Task, edit: RedesignEdit): LedgerEvidenceSpec | undefined {
  const had = task.ledger_evidence;
  const ask = edit.ledgerEvidence;
  if (ask === undefined) return had;
  return { ...had, steps: [...new Set([...had?.steps ?? [], ...ask.steps])], window_days: Math.max(had?.window_days ?? 0, ask.window_days) };
}

const evidenceGrows = (task: Task, edit: RedesignEdit): boolean =>
  JSON.stringify(grownEvidence(task, edit)) !== JSON.stringify(task.ledger_evidence);

/** W1-T17184: the reason the asked rows are refused, or undefined. A made-up step would stage nothing and still release the hold. */
async function ledgerEvidenceRefusal(task: Task, edit: RedesignEdit, sources: RedesignSources): Promise<string | undefined> {
  const had = task.ledger_evidence;
  if (edit.ledgerEvidence === undefined && had === undefined && /\bledger[ _]evidence\b/i.test(edit.amendment)) {
    return "the amendment says the next builder gets ledger evidence, but the answer has no ledger_evidence field, so nothing would be staged";
  }
  if (!evidenceGrows(task, edit)) return undefined;
  if (had !== undefined && had.steps.length === 0 && had.step_pattern === undefined) {
    return "ledger_evidence already selects every step of the runs it names, and a step name would narrow it";
  }
  try {
    const known = new Set([...await sources.ledgerSteps(), ...had?.steps ?? []]);
    const unknown = edit.ledgerEvidence!.steps.filter((step) => !known.has(step));
    return unknown.length === 0 ? undefined : `the ledger holds no step named ${unknown.join(", ")}; name steps from the list`;
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    return `the ledger steps could not be checked (${reason})`;
  }
}

/** Rule 16 and the operator's grants, checked in code: the reason an edit is refused, or undefined. */
export function redesignEditRefusal(
  task: Task, edit: RedesignEdit, pathKind: (rel: string) => PathKind, readTarget?: (rel: string) => string | undefined,
  held?: { heads: readonly string[]; resolves: (proof: string, head: string) => boolean | undefined },
): string | undefined {
  const instruments = INSTRUMENT_SURFACE.map((re) => new RegExp(re));
  for (const path of edit.filesAdd) {
    // Only the canonical spelling is compared against the grant lists: ./deploy/x or src//lib/x would slip a prefix match.
    if (path.startsWith("/") || posix.normalize(path) !== path || path.startsWith("./") || path.endsWith("/") ||
        path.split("/").includes("..") || path.includes("*") || !/^[\w./-]+$/.test(path)) return `files_add ${path} is not a plain repo path`;
    if (FORBIDDEN_PREFIXES.some((p) => path.startsWith(p)) || instruments.some((re) => re.test(path))) return `files_add ${path} is an operator-only grant`;
    const kind = pathKind(path);
    if (kind !== "file" && !(kind === "none" && path.startsWith("test/"))) return `files_add ${path} is not an existing file and is not a new test`;
  }
  const criteria = task.acceptance ?? [];
  for (const { criterion, proof } of edit.proofs) {
    if (criterion < 1 || criterion > criteria.length) return `proof for criterion ${criterion}, which the task does not have`;
    if (!isDialectPrefixed(proof) || proof.includes("\n")) return `criterion ${criterion}'s proof has no dialect prefix or spans lines`;
    const current = criteria[criterion - 1]!.proof;
    if (current !== proof && held !== undefined) {
      const head = held.heads.find((sha) => held.resolves(current, sha) === true);
      if (head !== undefined) return `criterion ${criterion}'s proof already resolves at ${head}; it is not what held the PR`;
    }
    // W1-T11376: lint-plan's comment-only rule, applied before the edit is written, so a proof review can only grade executed_stale is a recorded refusal.
    const commentOnly = commentOnlyGrepProofRefusal(proof, readTarget);
    if (commentOnly !== undefined) return `criterion ${criterion}'s proof is refused: ${commentOnly}`;
  }
  if (edit.filesAdd.length === 0 && edit.proofs.length === 0 && !evidenceGrows(task, edit) && task.amendment?.includes(edit.amendment)) return CHANGES_NOTHING;
  return undefined;
}

const awaitsOperatorInput = (shardText: string): boolean => liveRefusalClasses(shardText).has("needs-operator-input");

/** The criteria a worker refused as needs-operator-input again, after a redesign had amended the record for that refusal. */
const inputAskedAgain = (shardText: string): number[] => {
  const { live, amended } = refusalsByHold(shardText);
  const answered = new Set(amended.filter((one) => one.class === "needs-operator-input").map((one) => one.criterion));
  return [...new Set(live.filter((one) => one.class === "needs-operator-input" && answered.has(one.criterion)).map((one) => one.criterion))];
};

/** W1-T16983: any amendment changes the record, and a changed record releases its hold. When a worker refused for input
 *  only a person can give, an edit of words alone supplies none of it, so the next build meets the same refusal.
 *
 *  OBSERVED 2026-12-15 to 2027-01-02: a first amendment often supplied the input, but one that answered the same criterion a
 *  second time never did. A design that waited for a person's ruling was "answered" twice with ledger steps, and a missing
 *  outside value with `grep:` proofs for placeholder text. So a second refusal is the person's question, and a proof that
 *  only looks for a text never stands for the input. */
export function statedPreconditionRefusal(shardText: string, task: Task, edit: RedesignEdit): string | undefined {
  const again = inputAskedAgain(shardText);
  if (again.length > 0) {
    return `a worker refused criterion ${again.join(", ")} as needs-operator-input again, after an amendment had answered that refusal: ` +
      "another amendment would buy another refused build. Answer GRILL and say what a person must decide or supply";
  }
  const changes = evidenceGrows(task, edit) || edit.filesAdd.some((path) => !(task.files ?? []).includes(path)) ||
    edit.proofs.some(({ criterion, proof }) => proof.trimStart().startsWith("unit test:") && task.acceptance?.[criterion - 1]?.proof !== proof);
  if (changes || !awaitsOperatorInput(shardText)) return undefined;
  return "a worker refused this task as needs-operator-input, and the amendment adds no file, no `unit test:` proof and no ledger row: stating the " +
    "missing input does not supply it, so the next build would be refused again. Answer GRILL when a person must decide";
}

const premiseGone = (shardText: string): boolean => liveRefusalClasses(shardText).has("premise-rotted");

/** When a worker found nothing left to build, a reworded proof or a new test releases the hold without giving the next
 *  build any work. OBSERVED 2026-12-26: six records were amended that way, and none of them merged. */
export function gonePremiseRefusal(shardText: string, task: Task, edit: RedesignEdit): string | undefined {
  const newPlace = edit.filesAdd.some((path) => !path.startsWith("test/") && !(task.files ?? []).includes(path));
  if (newPlace || evidenceGrows(task, edit) || !premiseGone(shardText)) return undefined;
  return "a worker refused this task as premise-rotted, and the amendment adds no source file and no ledger row: a reworded proof or a " +
    "new test does not bring the premise back, so the next build would be refused again. Answer RETIRE or GRILL";
}

/** The subsystems an edit newly spans below risk: high, as the plan linter's sizing block names them. */
function sizingSpan(before: Task, after: Task): string | undefined {
  const block = (task: Task) => lintTask(task).violations.find((v) => v.check === "sizing" && v.severity === "block");
  const added = after.risk === "high" || block(before) !== undefined ? undefined : block(after);
  return added === undefined ? undefined : /\((.*?)\) at risk:/.exec(added.message)?.[1];
}

/** The edited shard text, or why the edit cannot be applied to this shard's text safely. `raisedFor` names the
 *  subsystems when an added file raised the record to risk: high. */
export function applyRedesignEdit(text: string, rel: string, edit: RedesignEdit, signature: string, date: string): { text: string; raisedFor?: string } | { refused: string } {
  const before = parseTasksFromYaml(text, rel);
  if (before.length !== 1) return { refused: `the shard holds ${before.length} records` };
  let next = text;
  const files = /^ {2}files:[ \t]*\n((?: {4}- .*\n)+)/m.exec(next);
  // A record may also write its files on one line, `files: [a, b]`. A path YAML could misread there is quoted.
  const inline = /^( {2}files:[ \t]*\[.*?)[ \t]*,?[ \t]*(\][ \t]*(?:#[^\]\n]*)?)$/m.exec(next);
  const fresh = [...new Set(edit.filesAdd)].filter((p) => !(before[0]!.files ?? []).includes(p));
  // A scout record is recognised by its new test being the LAST declared file, so an added file goes in front of it.
  const testLast = isScoutDraftShape(before[0]!);
  if (fresh.length > 0) {
    if (files !== null) {
      const at = files.index + (testLast ? files[0].lastIndexOf("    - ") : files[0].length);
      next = next.slice(0, at) + fresh.map((p) => `    - ${p}\n`).join("") + next.slice(at);
    } else if (inline !== null) {
      const added = fresh.map((p) => (/^\w[\w@./-]*$/.test(p) ? p : JSON.stringify(p))).join(", ");
      const lastAt = testLast ? inline[1]!.search(/["']?[^\s"',[]+["']?$/) : -1;
      const line = lastAt < 0 ? `${inline[1]}${(before[0]!.files ?? []).length > 0 ? ", " : ""}${added}${inline[2]}`
        : `${inline[1]!.slice(0, lastAt)}${added}, ${inline[1]!.slice(lastAt)}${inline[2]}`;
      next = next.slice(0, inline.index) + line + next.slice(inline.index + inline[0].length);
    } else return { refused: "the shard has no files: list, on one line or one path to a line, to add a path to" };
  }
  const evidence = grownEvidence(before[0]!, edit);
  if (evidence !== undefined && evidenceGrows(before[0]!, edit)) {
    const fields = [`steps: [${evidence.steps.join(", ")}]`,
      ...(evidence.step_pattern === undefined ? [] : [`step_pattern: ${JSON.stringify(evidence.step_pattern)}`]),
      ...(evidence.run_ids === undefined ? [] : [`run_ids: [${evidence.run_ids.join(", ")}]`]), `window_days: ${evidence.window_days}`];
    const at = before[0]!.ledger_evidence === undefined ? /^ {2}type:.*$/m.exec(next) : /^ {2}ledger_evidence: \{.*\}[ \t]*$/m.exec(next);
    if (at === null) return { refused: "the record's ledger_evidence is not written on one line, or it has no type: line" };
    const line = `  ledger_evidence: {${fields.join(", ")}}`;
    next = next.slice(0, at.index) + (before[0]!.ledger_evidence === undefined ? `${at[0]}\n${line}` : line) + next.slice(at.index + at[0].length);
  }
  const proofLines = [...next.matchAll(/^ {6}proof:.*$/gm)];
  if (proofLines.length !== (before[0]!.acceptance ?? []).length && edit.proofs.length > 0) return { refused: "a proof is not on one line" };
  for (const { criterion, proof } of [...edit.proofs].sort((a, b) => b.criterion - a.criterion)) {
    const line = proofLines[criterion - 1];
    // The inventory dry run reaches this before redesignEditRefusal range-checks the judge's answer.
    if (line === undefined) return { refused: `proof for criterion ${criterion}, which the task does not have` };
    next = next.slice(0, line.index) + `      proof: ${JSON.stringify(proof)}` + next.slice(line.index + line[0].length);
  }
  // The reason is one line of the scalar: a newline in it would end the block and start a new key.
  const paragraph = [`${date}, by the redesign Architect (machine, rule 16): ${edit.reason.replace(/\s+/g, " ").trim()}`, ...edit.amendment.split("\n")]
    .map((l) => (l.trim() ? `    ${l.trimEnd()}` : "")).join("\n");
  const amendment = /^ {2}amendment: \|[-+]?[ \t]*\n((?: {4}.*\n| *\n)*)/m.exec(next);
  if (amendment !== null) {
    const at = amendment.index + amendment[0].length;
    next = `${next.slice(0, at)}\n${paragraph}\n${next.slice(at)}`;
  } else {
    next = `${next.trimEnd()}\n  amendment: |\n${paragraph}\n`;
  }
  const status = /^ {2}status:/m.exec(next);
  if (status === null) return { refused: "the shard has no status: line" };
  next = `${next.slice(0, status.index)}${MARKER(signature)}\n${next.slice(status.index)}`;
  // W1-T13398: the pointer's hold line says when and under which signature the record changed, in this same edit.
  next = refusalHoldRecordChanged(next, signature, date);
  let after: Task[];
  let raisedFor: string | undefined;
  try {
    after = parseTasksFromYaml(next, rel);
    // Adding a file is the edit that adds a subsystem, so Rule 19 sizing refuses it by construction, and no draft could
    // answer that: the Architect may not write risk. The rule's own remedy is applied, as amendScopeShard does (W1-T7959).
    raisedFor = fresh.length > 0 && after.length === 1 ? sizingSpan(before[0]!, after[0]!) : undefined;
    const raised = raisedFor === undefined ? undefined : raiseRiskToHigh(next, before[0]!.id, raisedFor, "the redesign Architect");
    if (raised === undefined) raisedFor = undefined;
    else after = parseTasksFromYaml(next = raised, rel);
  } catch (error) { return { refused: `the edited shard does not parse: ${String(error)}` }; }
  const [a, b] = [before[0]!, after[0]];
  if (after.length !== 1 || b === undefined || b.id !== a.id) return { refused: "the edited shard is not the same one record" };
  const claims = (t: Task) => JSON.stringify((t.acceptance ?? []).map((c) => c.claim));
  if (claims(a) !== claims(b)) return { refused: "a claim changed" };
  if (!(a.files ?? []).every((p) => (b.files ?? []).includes(p))) return { refused: "a declared file was removed" };
  if (!fresh.every((p) => (b.files ?? []).includes(p))) return { refused: "an added file does not read back from the edited shard" };
  if (a.status !== b.status || a.priority !== b.priority || a.verify !== b.verify ||
      JSON.stringify(a.depends_on ?? []) !== JSON.stringify(b.depends_on ?? [])) return { refused: "status, priority, verify or depends_on changed" };
  // Every other field is the record's own: only files, proofs, the amendment, the grown ledger rows and a raised risk may differ.
  const rest = (t: Task) => JSON.stringify(Object.entries({ ...t, files: undefined, amendment: undefined, acceptance: undefined })
    .filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y)));
  const span = raisedFor === undefined ? {} : { risk: "high" as const, band_meaning: a.band_meaning ?? "span" as const };
  if (rest({ ...a, ledger_evidence: evidence, ...span }) !== rest(b)) return { refused: "a field other than files, a proof or the amendment changed" };
  // A machine record edited after it was judged goes back to its judge (reparkStaleRuling): the stale ruling is
  // dropped and the record parks at verify: human, as every machine filing arrives, so the landing never carries a pin
  // machine-author-verify refuses.
  return { text: reparkStaleRuling(next, rel), ...(raisedFor === undefined ? {} : { raisedFor }) };
}

export function applyRedesignRetirement(text: string, rel: string, edit: RedesignRetirement, signature: string, date: string): { text: string; task: Task } | { refused: string } {
  const [task, ...others] = parseTasksFromYaml(text, rel);
  const queued = /^( {2}status:[ \t]+)(queued|'queued'|"queued")([ \t]*(?:#[^\r\n]*)?)(\r?)$/m;
  if (others.length > 0 || task?.status !== "queued" || task.retirement || !queued.test(text)) {
    return { refused: "retirement needs one queued task with a status line and no retirement" };
  }
  const retired = text.replace(queued, (_, key, status, comment, cr) =>
    [`${key}${status.replace("queued", "blocked")}${comment}`, `  retirement: ${edit.retirement}`, MARKER(signature), `  # redesign Architect: ${edit.reason}`].join(`${cr}\n`) + cr);
  // W1-T13398: the pointer's hold line says when and under which signature the record changed, in this same edit.
  const next = refusalHoldRecordChanged(retired, signature, date);
  return { text: reparkStaleRuling(next, rel), task };
}

/**
 * W1-T15406: the split rung's rules, checked in code (Craig 2026-11-30: a split that keeps every claim verbatim is not
 * narrowing). Two or more children; every parent criterion in exactly one child; each child declares a non-empty subset
 * of the parent's `files:` and grants nothing new. Only a queued, unretired ops record splits: core's public plan takes
 * no new record. Each child carries fewer criteria than its parent, so repeated splits end at single-criterion tasks.
 */
export function redesignSplitRefusal(task: Task, split: RedesignSplit, isOpsRecord: boolean): string | undefined {
  if (!isOpsRecord) return "only an ops record splits: the public plan takes no new task record";
  if (task.status !== "queued" || task.retirement !== undefined) return "only a queued, unretired task splits";
  const count = (task.acceptance ?? []).length;
  if (split.children.length < 2) return "a split needs two or more children";
  const seen = new Map<number, number>();
  for (const [at, child] of split.children.entries()) {
    if (child.criteria.length === 0) return `child ${at + 1} carries no criterion`;
    for (const n of child.criteria) {
      if (n < 1 || n > count) return `child ${at + 1} names criterion ${n}, which the task does not have`;
      if (seen.has(n)) return `criterion ${n} is in child ${seen.get(n)! + 1} and child ${at + 1}`;
      seen.set(n, at);
    }
    if (child.files.length === 0) return `child ${at + 1} declares no file`;
    const extra = child.files.find((f) => !(task.files ?? []).includes(f));
    if (extra !== undefined) return `child ${at + 1} declares ${extra}, which the task does not`;
    if (new Set(child.files).size !== child.files.length) return `child ${at + 1} declares a file twice`;
  }
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !seen.has(n));
  if (missing.length > 0) return `criterion ${missing.join(", ")} is in no child`;
  // A design invariant is a task-wide linter obligation. Because split criteria have exactly one
  // owner, copying that design to multiple children would leave at least one child without its
  // required invariant claim. Keep the normal task lint unchanged and refuse this incompatible
  // partition before any child ids are reserved or any landing is submitted.
  const invariantSlugs = [...(task.design ?? "").matchAll(/^[ \t]*INVARIANT[ \t]+([a-z0-9][a-z0-9-]*)[ \t]*:/gm)].map((m) => m[1]!);
  for (const slug of invariantSlugs) {
    const owners = (task.acceptance ?? []).flatMap((criterion, index) =>
      new RegExp(`\\binvariant:${slug}\\b`).test(criterion.claim) ? [index + 1] : []);
    if (owners.length !== 1 || split.children.some((child) => !child.criteria.includes(owners[0]!))) {
      return `design invariant ${slug} cannot be split across children while each child keeps the parent's design and each criterion has one owner`;
    }
  }
  return undefined;
}

/** The record's lines after `- id:` as top-level blocks: a `  key:` line and its deeper or blank continuation lines.
 *  An indent-2 comment is its own block, keyed "#". */
function topLevelBlocks(lines: readonly string[]): Array<{ key: string; lines: string[] }> {
  const blocks: Array<{ key: string; lines: string[] }> = [];
  for (const line of lines) {
    const key = /^ {2}([A-Za-z_][\w-]*):/.exec(line)?.[1] ?? (/^ {2}#/.test(line) ? "#" : undefined);
    if (key !== undefined || blocks.length === 0) blocks.push({ key: key ?? "?", lines: [line] });
    else blocks.at(-1)!.lines.push(line);
  }
  return blocks;
}

function splitDesignWithLine(design: string, line: string): string {
  const kept = design.replace(/\s+$/, "");
  return kept === "" ? `${line}\n` : `${kept}\n${line}\n`;
}

/** Child fields a split never copies: the parent's progress, pointers, ruling and retirement are its own. */
const SPLIT_DROPPED = new Set(["#", "title", "status", "attempts", "pr", "retirement", "retired_status", "superseded_by", "risk_ruling",
  "hand_built", "expedite", "expedite_invalid", "amendment", "files", "acceptance", "dispatch_hold", "origin", "moved_from"]);

export interface RedesignSplitDraft {
  parent: string;
  children: Array<{ id: string; rel: string; text: string }>;
}

/**
 * W1-T15406: the withdrawn parent and its children, or why the split cannot be drawn safely. Each child's acceptance is
 * the parent's own YAML items, byte for byte, in the parent's order; the drafted children are parsed back and their
 * criteria, taken together, must equal the parent's exactly, so no claim or proof can drift in the copy.
 */
export function applyRedesignSplit(
  text: string, rel: string, split: RedesignSplit, signature: string, childIds: readonly string[], date: string,
): RedesignSplitDraft | { refused: string } {
  const [task, ...others] = parseTasksFromYaml(text, rel);
  if (task === undefined || others.length > 0) return { refused: "a split needs a shard holding one record" };
  if (childIds.length !== split.children.length || new Set(childIds).size !== childIds.length) return { refused: "a split needs one fresh id per child" };
  const lines = text.replace(/\n+$/, "").split("\n");
  const idAt = lines.findIndex((line) => /^- id:/.test(line));
  if (idAt === -1) return { refused: "the shard does not open with its record's id" };
  const blocks = topLevelBlocks(lines.slice(idAt + 1));
  const document = parseDocument(text, { keepSourceTokens: true });
  if (document.errors.length > 0 || !isSeq(document.contents) || !isMap(document.contents.items[0])) {
    return { refused: "the task has no parseable block-list acceptance:" };
  }
  const acceptancePair = document.contents.items[0].items.find((pair) => isScalar(pair.key) && pair.key.value === "acceptance");
  if (acceptancePair === undefined || !isSeq(acceptancePair.value)) {
    return { refused: "the task has no sequence acceptance:" };
  }
  // Read the actual YAML sequence nodes instead of assuming block-list indentation or rejecting
  // flow sequences. Node ranges keep each item's original spelling; flow-item comments live in
  // the range's `after` portion and must travel with that item when the child list is rendered.
  const items: string[][] = [];
  const sequenceToken = acceptancePair.value.srcToken;
  const dashes = sequenceToken?.type === "block-seq"
    ? sequenceToken.items.map((entry) => entry.start.find((token) => token.type === "seq-item-ind")?.offset)
    : [];
  let at = 0;
  for (const item of acceptancePair.value.items) {
    const range = item.range;
    if (range === null) return { refused: "the acceptance block is not one item per criterion" };
    if (acceptancePair.value.flow) {
      const suffix = item.comment === undefined ? "" : text.slice(range[1], range[2]);
      items.push([`    - ${text.slice(range[0], range[1])}${suffix}`]);
    } else {
      // The item's own `-` indicator opens its bytes: a valid item may put its map on the next line, so the value's
      // range alone would drop the dash and the child would parse that item as a map.
      const lineStart = text.lastIndexOf("\n", (dashes[at] ?? range[0]) - 1) + 1;
      items.push([text.slice(lineStart, range[1]).replace(/\n$/, "")]);
    }
    at++;
  }
  const criteria = task.acceptance ?? [];
  if (items.length !== criteria.length) return { refused: "the acceptance block is not one item per criterion" };
  // W1-T15406: each child is a new record, so the changed-task lint asks its design for INVARIANT or NO-INVARIANTS.
  // A design filed before W1-T11746 declares neither; each child gains the one line the rule asks for, and nothing else.
  const declaration = declaresDesignInvariant(task) ? undefined
    : `NO-INVARIANTS: ${task.id} was filed before declared invariants (W1-T11746) and declares none; this split only moves its criteria.`;
  const childDesign = declaration === undefined ? task.design : splitDesignWithLine(task.design ?? "", declaration);
  const designBlock = declaration === undefined ? undefined
    : stringify({ design: childDesign }, { lineWidth: 0 }).replace(/\n$/, "").split("\n").map((line) => (line ? `  ${line}` : line));
  const kept = blocks.filter((b) => !SPLIT_DROPPED.has(b.key))
    .map((b) => (b.key === "design" && designBlock !== undefined ? { key: b.key, lines: designBlock } : b));
  if (designBlock !== undefined && !kept.some((b) => b.key === "design")) kept.push({ key: "design", lines: designBlock });
  const dir = posix.dirname(rel);
  const children = split.children.map((child, at) => {
    const id = childIds[at]!;
    const order = [...child.criteria].sort((a, b) => a - b);
    const paragraph = [`${date}, by the redesign Architect (machine, split of ${task.id}, W1-T15406): ${split.reason}`, ...child.amendment.split("\n")]
      .map((l) => (l.trim() ? `    ${l.trimEnd()}` : "")).join("\n");
    const out = [
      `- id: ${id}`,
      `  title: ${JSON.stringify(`${task.title} (part ${at + 1} of ${split.children.length})`)}`,
      ...kept.flatMap((b) => b.lines),
      `  origin: ${JSON.stringify(`redesign-split:${task.id}#${at + 1}`)}`,
      "  files:", ...child.files.map((f) => `    - ${f}`),
      `  # redesign split: part ${at + 1} of ${split.children.length} of ${task.id}, signature=${signature}`,
      "  status: queued", "  attempts: 0",
      "  acceptance:", ...order.flatMap((n) => items[n - 1]!),
      "  amendment: |", paragraph,
    ];
    return { id, rel: posix.join(dir, `${id}-split-of-${task.id.toLowerCase()}.yaml`), text: `${out.join("\n")}\n` };
  });
  const parent = applyRedesignRetirement(text, rel, { retirement: "withdrawn", reason: `split into ${childIds.join(", ")}: ${split.reason}` }, signature, date);
  if ("refused" in parent) return parent;
  const copied: Array<{ n: number; criterion: unknown }> = [];
  for (const [at, child] of children.entries()) {
    let parsed: Task[];
    try { parsed = parseTasksFromYaml(child.text, child.rel); } catch (error) { return { refused: `child ${at + 1} does not parse: ${String(error)}` }; }
    const [c] = parsed;
    if (parsed.length !== 1 || c === undefined || c.id !== child.id) return { refused: `child ${at + 1} is not one record` };
    if (c.risk !== task.risk || c.verify !== task.verify || c.priority !== task.priority || c.repo !== task.repo || c.type !== task.type ||
        JSON.stringify(c.depends_on ?? []) !== JSON.stringify(task.depends_on ?? [])) return { refused: `child ${at + 1} changed risk, verify, priority, repo, type or depends_on` };
    const order = [...split.children[at]!.criteria].sort((a, b) => a - b);
    (c.acceptance ?? []).forEach((criterion, i) => copied.push({ n: order[i]!, criterion }));
    if ((c.acceptance ?? []).length !== order.length) return { refused: `child ${at + 1} does not carry its criteria` };
  }
  copied.sort((a, b) => a.n - b.n);
  if (JSON.stringify(copied.map((c) => c.criterion)) !== JSON.stringify(criteria)) return { refused: "the children's criteria are not the task's, verbatim" };
  return { parent: parent.text, children };
}

/** The pull requests of the task's own repository that a text cites. A link to another repository's drops its number: the two count apart. PURE. */
export function citedPullRequests(text: string, repo: string): number[] {
  const links = [...text.matchAll(/https:\/\/[^\s()<>[\]"'`]+/g)].flatMap(([address]) => {
    const url = URL.parse(address);
    const [, name, n] = (url?.host === "github.com" && /^\/[^/]+\/([^/]+)\/pull\/(\d+)(?:\/|$)/.exec(url.pathname)) || [];
    return n === undefined ? [] : [{ own: name === repo, n: Number(n) }];
  });
  const foreign = new Set(links.filter((link) => !link.own).map((link) => link.n));
  const bare = [...text.matchAll(/(?<![\w/-])#(\d+)\b/g)].map(([, n]) => Number(n)).filter((n) => !foreign.has(n));
  return [...new Set([...links.filter((link) => link.own).map((link) => link.n), ...bare])];
}

/**
 * W1-T20052: a task whose proofs name tests of its own can't show on main that another pull request did its work. The
 * worker's refusal can: it found every criterion gone, and it cites the pull request that did it. That confirms an
 * Architect's retirement when that pull request stands on main and changed a source file the task declares.
 */
async function overtakenByCitedPullRequest(task: Task, shardText: string, repoRoot: string, main: string): Promise<string | undefined> {
  const refusals = liveRefusals(shardText);
  const criteria = task.acceptance ?? [];
  if (criteria.length === 0 || refusals.some((r) => r.class !== "premise-rotted") ||
      !criteria.every((_, i) => refusals.some((r) => r.criterion === i + 1))) return undefined;
  const sources = new Set((task.files ?? []).filter((file) => !file.startsWith("test/")));
  for (const pr of citedPullRequests(refusals.map((r) => r.evidence).join("\n"), task.repo)) {
    const commit = await standingPullRequestCommit(repoRoot, main, pr);
    const changed = commit?.files.filter((file) => sources.has(file)) ?? [];
    if (changed.length > 0) return `The worker refused every criterion as premise-rotted and cites #${pr}, which is on origin/main ` +
      `(${commit!.sha.slice(0, 12)}) and changed ${changed.join(", ")}.`;
  }
  return undefined;
}

async function retirementConfirmation(
  task: Task, shard: string, shardText: string, sources: RedesignSources, repoRoot: string,
): Promise<string | undefined> {
  const satisfied = satisfiedByMainFromRows(sources.ledger([PR_OPEN_SATISFIED_BY_MAIN_STEP], fixedClock(0).iso())).get(task.id);
  if (satisfied) return `Build ${satisfied.branch} (${satisfied.headSha.slice(0, 12)}) was recorded satisfied by main.`;
  const main = readOriginMainSha(repoRoot);
  const acceptance = task.acceptance;
  if (main === undefined || acceptance === undefined) return undefined;
  if (!ownProofsHoldOnMain(repoRoot, task, shard) || !acceptance.every(({ proof }) => grepProofHeldAt(repoRoot, main, proof) === true)) {
    return overtakenByCitedPullRequest(task, shardText, repoRoot, main);
  }
  const history = readMainHistory(repoRoot, fixedClock(sources.clock.now() - EVIDENCE_WINDOW_MS).iso());
  const evidence = backlogEvidence(task, repoRoot, new Map(), [], history, sources.clock.date(), () => false, false, undefined, () => true);
  return evidence.overtaken ? judgeBacklog(evidence).reason : `Every acceptance proof holds on origin/main (${main.slice(0, 12)}).`;
}

/**
 * W1-T20150: what shows whether a held scout task's step is a fault at all, or undefined when the step can't end the task
 * that way: a live pull request, a build that changed more than its own test, or no code on main that names the step.
 */
async function expectedSymptomEvidence(
  candidate: RedesignCandidate, task: Task | undefined, sources: RedesignSources, repoRoot: string,
): Promise<ExpectedSymptomEvidence | undefined> {
  const step = task === undefined || candidate.heldHeads !== undefined ? undefined : scoutSymptomStep(task);
  if (task === undefined || step === undefined) return undefined;
  const build = buildThatChangedOnlyItsTest(task, await sources.symptomRows({ steps: ["pr.open_refused"], taskIds: [task.id] }));
  const main = build === undefined ? undefined : readOriginMainSha(repoRoot);
  if (build === undefined || main === undefined) return undefined;
  const writers = await symptomWriters(repoRoot, main, step, task.files ?? []);
  const rows = writers === "" ? [] : await sources.symptomRows({ steps: [step], since: fixedClock(sources.clock.now() - EVIDENCE_WINDOW_MS).iso() });
  return rows.length === 0 ? undefined : { step, ...build, writers, rows: symptomRowKinds(rows) };
}

/**
 * W1-T13398: the one question a held task the Architect could not amend or retire gives the operator. It names the task,
 * the Architect's reason (or the code's refusal) and the worker's pointer, and carries the evidence signature, so the
 * judged row that records its url is the key a later pass with the same evidence finds.
 */
export function redesignQuestion(candidate: RedesignCandidate, outcome: string, reason: string, proposal?: string): Escalation {
  return {
    class: "GRILL",
    taskId: candidate.id,
    summary: `${candidate.id} is held from dispatch and the redesign Architect could not amend or retire it`,
    detail: [
      `Task ${candidate.id} (shard ${candidate.shard}) has no open pull request, and a fix lane's refusal pointer holds it from dispatch until its record changes.`,
      `The redesign Architect's outcome was ${outcome}: ${reason}`,
      ...(proposal === undefined ? [] : [`Its proposal, which the code refused: ${proposal}`]),
      "",
      "The worker's pointer:",
      ...candidate.evidence.flatMap((line) => line.split("\n").map((l) => `    ${l}`)),
      "",
      `Evidence signature: ${candidate.signature}. This is the only question asked for that evidence; new evidence is a new signature.`,
    ].join("\n"),
    options: [
      { label: "amend-record", detail: `change ${candidate.id}'s record (files, a proof, an amendment) so the next build can satisfy its claims; the pointer's hold ends when the record changes` },
      { label: "retire-record", detail: `retire ${candidate.id} (closed or withdrawn) if main already satisfies it or the claims are overtaken` },
      { label: "leave-held", detail: "leave the record as it is; it stays held from dispatch" },
    ],
    recommendation: premiseGone(candidate.text) ? "retire-record" : "amend-record",
    headDedup: "independent",
    consequence: `${candidate.id} stays held from dispatch and nothing else moves it: the Architect asks about this evidence once.`,
  };
}

export async function redesignInventory(sources: RedesignSources, deps: GardenerDeps): Promise<RedesignInventory> {
  const candidates = redesignCandidates(sources);
  // W1-T13398: an unparseable answer is not a verdict. Its row is retryable, so the same evidence is asked again; the
  // second one is the verdict. This counts the first by evidence signature.
  const unreadable = new Map<string, number>();
  if (candidates.length > 0) {
    for (const row of sources.ledger([REDESIGN_JUDGED_STEP], fixedClock(0).iso())) {
      if (row.outcome === "unparseable" && row.retryable === true && typeof row.signature === "string") {
        unreadable.set(row.signature, (unreadable.get(row.signature) ?? 0) + 1);
      }
    }
  }
  const plan = sources.plan();
  const actions: RedesignAction[] = [];
  const outcomes: RedesignInventory["outcomes"] = [];
  let repairUsed = false;
  for (const candidate of candidates.slice(0, REDESIGN_MAX_PER_PASS)) {
    const symptom = await expectedSymptomEvidence(candidate, plan.open.find((t) => t.id === candidate.id), sources, deps.repoRoot);
    const prompt = redesignPrompt(candidate, awaitsOperatorInput(candidate.text) ? await ledgerStepMenu(sources) : undefined, symptom);
    const answer = await sources.judgeText(prompt);
    const parsed = parseRedesignAnswer(answer);
    const action = { target: candidate.id, shard: candidate.shard, signature: candidate.signature, keys: candidate.keys,
      ...(candidate.lintRedraft === undefined ? {} : { lintRedraft: true as const }) };
    const pinnedBase = plan.ops?.shards.has(candidate.id) ? candidate.text : undefined;
    let outcome: RedesignInventory["outcomes"][number];
    if (candidate.trailerless && (parsed.verdict === "amend" || parsed.verdict === "retire")) {
      // W1-T15384: nothing to amend or retire; the answer's reason is still recorded for the PR's next builder.
      outcome = { task_id: candidate.id, outcome: "refused",
        reason: `a trailerless PR has no task record to ${parsed.verdict}: ${parsed.edit.reason}` };
    } else if (parsed.verdict === "amend") {
      const task = plan.open.find((t) => t.id === candidate.id)!;
      const holds = new Map<string, boolean | undefined>();
      const lint = async (edit: RedesignEdit) => {
        for (const { criterion, proof } of edit.proofs) {
          const current = task.acceptance?.[criterion - 1]?.proof;
          if (current === undefined || current === proof) continue;
          for (const head of candidate.heldHeads ?? []) {
            const key = JSON.stringify([current, head]);
            if (holds.get(key) === undefined) holds.set(key, await sources.proofResolvesAt?.(current, head));
          }
        }
        const dryRun = applyRedesignEdit(candidate.text, candidate.shard, edit, candidate.signature, "0000-00-00");
        return await ledgerEvidenceRefusal(task, edit, sources) ?? statedPreconditionRefusal(candidate.text, task, edit) ??
          gonePremiseRefusal(candidate.text, task, edit) ?? redesignEditRefusal(task, edit, sources.pathKind, sources.readTarget,
          { heads: candidate.heldHeads ?? [], resolves: (proof, head) => holds.get(JSON.stringify([proof, head])) }) ??
          ("refused" in dryRun ? dryRun.refused : sources.landingRefusal(candidate.shard, dryRun.text, pinnedBase));
      };
      /** W1-T17354: the draft's rewrites of a proof that already resolves at a held head, with the head that resolves it. */
      const resolvingRewrites = (edit: RedesignEdit) => edit.proofs.flatMap(({ criterion, proof }) => {
        const current = task.acceptance?.[criterion - 1]?.proof;
        const head = current === undefined || current === proof ? undefined
          : (candidate.heldHeads ?? []).find((sha) => holds.get(JSON.stringify([current, sha])) === true);
        return head === undefined ? [] : [{ criterion, head }];
      });
      /** The draft as it can land: one refused only for those rewrites keeps the rest. A second refusal is named beside the first. */
      const judged = async (draft: RedesignEdit): Promise<{ edit: RedesignEdit; refused?: string; resolving: { criterion: number; head: string }[] }> => {
        const refusal = await lint(draft);
        if (refusal === undefined || !HELD_HEAD_PROOF_REFUSAL.test(refusal)) return { edit: draft, refused: refusal, resolving: [] };
        const resolving = resolvingRewrites(draft);
        const rest = { ...draft, proofs: draft.proofs.filter((p) => !resolving.some((r) => r.criterion === p.criterion)) };
        const left = await lint(rest);
        if (left === undefined) return { edit: rest, resolving };
        return { edit: draft, refused: left === CHANGES_NOTHING ? refusal : `${refusal}\n${left}`, resolving };
      };
      let { edit, refused, resolving } = await judged(parsed.edit);
      const onlyResolving = refused !== undefined && resolving.length > 0 && candidate.lintRedraft === undefined;
      // W1-T17534: this lint passed the last draft and the ops landing's plan preflight refused it, so a redraft is
      // repaired once against the violations that preflight named, beside whatever this lint finds in it now.
      if (candidate.lintRedraft !== undefined) {
        refused = [`The ops landing refused this record's last draft: ${candidate.lintRedraft}`, ...(refused === undefined ? [] : [refused])].join("\n");
      }
      if (refused !== undefined) {
        if (repairUsed) continue; // Leave this evidence eligible for a later pass.
        repairUsed = true;
        const repair = parseRedesignAnswer(await sources.judgeText([
          prompt,
          "",
          "Your amendment draft was refused. Return one corrected REDESIGN amendment, preserving every claim.",
          ...resolving.map(({ criterion, head }) =>
            `Criterion ${criterion}'s current proof already resolves at the held head ${head}: leave it unchanged and do not list it in proofs.`),
          onlyResolving ? "Change something else the record needs: files_add, a ledger_evidence ask, or the amendment text."
            : "Use distinct per-criterion test titles or greps on those titles for proofs.",
          "files_add may name only existing files or new tests. All earlier path restrictions still apply.",
          "",
          "REFUSED DRAFT",
          answer,
          "",
          "PLAN LINT REFUSAL",
          refused,
        ].join("\n")));
        let repairRefusal: string | undefined;
        if (repair.verdict === "amend") ({ edit, refused: repairRefusal } = await judged(repair.edit));
        else repairRefusal = `repair returned ${repair.verdict} (${"reason" in repair ? repair.reason : repair.edit.reason})`;
        refused = repairRefusal === undefined ? undefined : `Initial draft refused\n${refused}\nRepair refused\n${repairRefusal}`;
      }
      outcome = refused === undefined
        ? { task_id: candidate.id, outcome: "amend", reason: edit.reason }
        : { task_id: candidate.id, outcome: "refused", reason: refused };
      if (refused === undefined) actions.push({ ...action, class: "amend", reason: edit.reason, edit });
    } else if (parsed.verdict === "split") {
      const task = plan.open.find((t) => t.id === candidate.id)!;
      const placeholders = parsed.edit.children.map((_, i) => `${candidate.id}-S${i + 1}`);
      const draft = applyRedesignSplit(candidate.text, candidate.shard, parsed.edit, candidate.signature, placeholders, "0000-00-00");
      const catalog = { tasks: plan.all, byId: new Map(plan.all.map((record) => [record.id, record])) };
      const refused = redesignSplitRefusal(task, parsed.edit, plan.ops?.shards.has(candidate.id) === true) ?? ("refused" in draft ? draft.refused
        : sources.landingRefusal(candidate.shard, draft.parent, pinnedBase, catalog) ??
          (task.author_class === "machine" && task.verify === "auto" ? undefined
            : draft.children.map((c) => sources.landingRefusal(c.rel, c.text, "", catalog)).find((r) => r !== undefined)));
      if (refused === undefined) actions.push({ ...action, class: "split", reason: parsed.edit.reason, edit: parsed.edit, original: candidate.text });
      outcome = refused === undefined
        ? { task_id: candidate.id, outcome: "split", reason: parsed.edit.reason }
        : { task_id: candidate.id, outcome: "refused", reason: refused };
    } else if (parsed.verdict === "retire") {
      const draft = applyRedesignRetirement(candidate.text, candidate.shard, parsed.edit, candidate.signature, "0000-00-00");
      let confirmation = "refused" in draft ? undefined : await retirementConfirmation(draft.task, candidate.shard, candidate.text, sources, deps.repoRoot);
      let unconfirmed = "origin/main does not confirm the task is done or overtaken";
      // W1-T20150: a scout task about a step that is no fault. A separate model, told nothing of this answer, must agree.
      if (!("refused" in draft) && confirmation === undefined && symptom !== undefined && parsed.edit.retirement === "withdrawn") {
        const second = parseExpectedSymptom(await sources.judgeText(expectedSymptomPrompt(symptom)), symptom);
        if ("agreed" in second) {
          confirmation = `Build ${symptom.branch} (${symptom.headSha.slice(0, 12)}) changed only its own test, and a second check agrees: ${second.agreed}`;
          parsed.edit.reason += ` A second check agrees: ${second.agreed}`;
        } else unconfirmed = `${unconfirmed}, and ${second.refused}`;
      }
      const refused = "refused" in draft ? draft.refused : confirmation === undefined
        ? unconfirmed : sources.landingRefusal(candidate.shard, draft.text, pinnedBase);
      if (refused === undefined && confirmation !== undefined) {
        actions.push({ ...action, class: "retire", reason: parsed.edit.reason, edit: parsed.edit, confirmation, original: candidate.text });
      }
      outcome = refused === undefined
        ? { task_id: candidate.id, outcome: "retire", reason: parsed.edit.reason }
        : { task_id: candidate.id, outcome: "refused", reason: refused };
    } else {
      outcome = { task_id: candidate.id, outcome: parsed.verdict, reason: parsed.reason };
    }
    outcomes.push(outcome);
    // W1-T13398: a task whose evidence is a held open pull request stays on the SLO ladder and is asked no question.
    const heldByPr = candidate.evidence.some((line) => !line.startsWith(POINTER_EVIDENCE));
    const settledAnswer = outcome.outcome !== "unparseable" || (unreadable.get(candidate.signature) ?? 0) >= 1;
    const unreadableFirst = !settledAnswer;
    const unanswered = outcome.outcome === "grill" || outcome.outcome === "refused" || outcome.outcome === "unparseable";
    const proposal = parsed.verdict === "amend" || parsed.verdict === "retire" || parsed.verdict === "split" ? parsed.edit.reason : undefined;
    let question: { issue_url: string | null } | { question_failed: string } | undefined;
    if (unanswered && settledAnswer && !heldByPr && deps.escalate !== undefined) {
      try {
        question = { issue_url: deps.escalate(redesignQuestion(candidate, outcome.outcome, outcome.reason, proposal)) || null };
      } catch (error) {
        // The judged row carries why no question opened; it is final, so the Architect is not asked this evidence twice.
        const reason = String((error as Error)?.message ?? error);
        question = { question_failed: reason };
      }
    }
    // A judged signature is never asked again: new evidence (a new hold, a new pointer) is a new signature.
    // W1-T15489: a trailerless PR's verdict names the PR and head it answers, so the sweep consumes a GRILL at that head
    // only, and a superseded head's answer changes nothing.
    // W1-T16375: a task-backed verdict names every held head it judged, so the sweep reads a refusal or a GRILL there.
    const held = candidate.held === undefined
      ? (candidate.heldHeads?.length ? { held_heads: [...candidate.heldHeads].sort() } : {})
      : { pr_number: candidate.held.prNumber, head_sha: candidate.held.headSha,
        ...(candidate.held.prUrl === undefined ? {} : { pr_url: candidate.held.prUrl }) };
    if (outcome.outcome !== "amend" && outcome.outcome !== "retire" && outcome.outcome !== "split") {
      deps.log(REDESIGN_JUDGED_STEP, { ...outcome, ...held, signature: candidate.signature, evidence_keys: candidate.keys,
        ...(unreadableFirst ? { retryable: true } : {}), ...question });
    }
  }
  return { candidates: candidates.length, actions, outcomes };
}

async function proofResolvesAt(repoRoot: string, proof: string, head: string): Promise<boolean | undefined> {
  const resolved = resolveProofTestPath(proof, repoRoot, { tree: head });
  const parsed = parseWhitelistedProof(resolved.proof);
  if (parsed === null) return false;
  if (parsed.kind === "test" && !parsed.nameFiltered) return resolved.resolution !== undefined && "path" in resolved.resolution;
  let targets: string[];
  if (parsed.kind === "test" && parsed.runner !== "vitest") {
    // Search the commit first: materialise only candidate suites, never the whole test corpus.
    let hits: string;
    try {
      hits = await hostWorktreeGitAsync(repoRoot, ["grep", "-l", "-z", "-F", "-e", parsed.label, head, "--", "test/"]);
    } catch (error) {
      if ((error as { code?: number }).code === 1) return false;
      return undefined; // A broken ref or read proves neither presence nor absence.
    }
    targets = hits.split("\0").filter(Boolean).map((p) => p.slice(head.length + 1))
      .filter((p) => p.endsWith(".test.ts") && !p.split("/").some((part) => part.startsWith("mutants-")));
  } else if (parsed.kind === "grep" && parsed.args[0] === "-arn") targets = [parsed.args[3]!];
  else return false;
  const tree = mkdtempSync(join(tmpdir(), "rmd-redesign-proof-"));
  try {
    const read = materialiseBaseGrepTree(repoRoot, head, targets, tree);
    if (read.unreadable.length > 0 || read.needsCheckout.length > 0) return undefined;
    if (parsed.kind === "grep") return grepProofHolds(tree, resolved.proof);
    return resolveNameFilteredCandidates(tree, parsed.label).status === "resolved" &&
      certainHeadRefusals([{ claim: "held proof", proof: resolved.proof }], tree).length === 0;
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

export function buildRedesignSources(deps: GardenerDeps, overrides: Partial<RedesignSources> = {}, opsRead?: PlanOpsRead): RedesignSources {
  const ops = opsRead?.outcome === "ok" ? opsRead : undefined;
  const readPublicShard = overrides.readShard ?? ((rel) => readFileSync(join(deps.repoRoot, rel), "utf8"));
  let recordedSteps: Promise<ReadonlySet<string>> | undefined;
  let releases: ReadonlyMap<string, unknown> | undefined;
  const sources: Omit<RedesignSources, "settled"> = {
    clock: deps.clock ?? systemClock,
    plan: () => {
      const inv = planInventory(deps.repoRoot, deps.stateDir, ops);
      if (inv.ops) inv.shards = new Map([...inv.shards, ...inv.ops.shards]);
      return inv;
    },
    ledger: (steps, sinceIso) => {
      // W1-T17206: each read unpacked every archive in its window again. The dispositions keep a digest of their own:
      // they are read over seven days only, and their rows would fill the whole history's digest.
      const history = steps.every((step) => REDESIGN_HISTORY_STEPS.includes(step));
      const digests = gardenLedgerDigests(deps.stateDir, {
        holder: history ? "redesign-history" : "redesign-window", reducerVersion: "1", steps: history ? REDESIGN_HISTORY_STEPS : steps,
      });
      const read = readLedgerUnionRecordsSync(deps.stateDir, {
        step: [...steps], refuseIncomplete: true, sinceTs: sinceIso, rotationRecords: digests.rotationRecords,
      }, digests.fs);
      digests.done();
      if (!read.ok) throw new Error(`redesign: incomplete ledger union: ${read.unread.join(", ")}`);
      return read.rows;
    },
    pathKind: (rel) => {
      const stat = statSync(join(deps.repoRoot, rel), { throwIfNoEntry: false });
      return stat === undefined ? "none" : stat.isFile() ? "file" : "dir";
    },
    readTarget: (rel) => {
      // Read directly and take the absence from the read itself: no stat-then-read window.
      try {
        return readFileSync(join(deps.repoRoot, rel), "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return undefined;
        throw error;
      }
    },
    symptomRows: (query) => readSymptomRows(deps.stateDir, query),
    proofResolvesAt: (proof, head) => proofResolvesAt(deps.repoRoot, proof, head),
    ledgerSteps: () => recordedSteps ??= recordedLedgerSteps(deps.stateDir),
    operatorReleasedAt: (task) => {
      releases ??= readOperatorReleaseRecords(deps.stateDir);
      const { at, pin } = (releases.get(task.id) ?? {}) as { at?: unknown; pin?: unknown };
      const ms = Date.parse(String(at));
      return Number.isFinite(ms) && releasePinMatches(task, pin) ? ms : undefined;
    },
    refusalHoldStands: (task) => {
      const held = readPriorRefusal(deps.stateDir, task.id);
      if (held?.escalated !== true || held.preDispatchContractRevision === undefined) return undefined;
      return held.preDispatchContractRevision === preDispatchContractRevision(task);
    },
    judgeText: () => Promise.reject(new Error("the redesign Architect's spawn is not wired")),
    // backlogLandingGuard's two arms over the drafted text: a machine record is linted whole with admission, any
    // other record only for block violations its base did not already have.
    landingRefusal: (rel, text, pinnedBase, catalog) => {
      const exists = (p: string) => existsSync(join(deps.repoRoot, p));
      const head = parseTasksFromYaml(text, rel);
      // W1-T15406: an empty base is a new shard (a split child): every block violation in it is its own.
      const base = pinnedBase === "" ? [] : parseTasksFromYaml(pinnedBase ?? readFileSync(join(deps.repoRoot, rel), "utf8"), rel);
      const sharedProofs = head.flatMap((task) => {
        const prior = base.find((b) => b.id === task.id);
        return promoteIntroducedPlanOnlyDiagnostics(
          sharedProofViolations(task), prior && sharedProofViolations(prior), prior === undefined,
        ).filter((v) => v.severity === "block").map((v) => `${task.id}: ${v.check}: ${v.message}`);
      });
      if (sharedProofs.length > 0) return sharedProofs.join("; ");
      if (head.some((t) => t.author_class === "machine")) return machineShardFilingRefusal(text, rel, { pathExists: exists, pathExistsAtBase: exists, catalog });
      // The changed-task pass's own rule (W1-T12832): a new or re-authored contract must declare its invariants.
      const blocks = (t: Task | undefined, requireDesignInvariantDeclaration: boolean) => new Map((t === undefined ? []
        : lintTask(t, { moduleExists: exists, requireDesignInvariantDeclaration }).violations)
        .filter((v) => v.severity === "block").map((v) => [v.check, v.message]));
      const reasons = head.flatMap((t) => {
        const prior = base.find((b) => b.id === t.id);
        const require = designContractChanged(prior, t) || declaresDesignInvariant(t);
        const had = blocks(prior, require);
        return [...blocks(t, require)].filter(([check]) => !had.has(check)).map(([check, message]) => `${t.id}: ${check}: ${message}`);
      });
      return reasons.length > 0 ? reasons.join("; ") : undefined;
    },
    ...overrides,
    readShard: (rel, id) => id !== undefined && ops?.shards.get(id) === rel ? ops.sources.get(rel)! : readPublicShard(rel, id),
  };
  return {
    ...sources,
    settled: overrides.settled ?? (() => {
      const state = readGardenState(gardenStatePath(deps.stateDir, REDESIGN_NAME), REDESIGN_CLASSES);
      // The framework releases a decision pending after 24 h while its PR is still open, so a landing's own scorecard
      // row, which only a filed PR carries a url on, is what keeps that PR's signatures from a second PR.
      const landed = sources.ledger([REDESIGN_SCORECARD_STEP], fixedClock(0).iso())
        .filter((r) => typeof r.pr_url === "string" && Array.isArray(r.signatures)).flatMap((r) => rowKeys(r, r.signatures));
      // Ops landings have their own PR lifecycle and are deliberately absent from the public scorecard: a submitted ops
      // record's signatures and evidence keys are held only while its own landing outcome holds them (redesignOpsHeld),
      // and the public PR never settles them on the ops catalog's behalf.
      const ops = redesignOpsHeld(sources.ledger([REDESIGN_OPS_LANDING_STEP, REDESIGN_OPS_LANDING_RESULT_STEP], fixedClock(0).iso()), sources.clock.now());
      return new Set([...(state.pending?.targets ?? []), ...(state.declinedTargets ?? [])].map((t) => t.target).concat(landed, ops));
    }),
  };
}

function redesignLandingClaim(action: RedesignAction): string {
  return `${action.target} carries the Architect's ${action.class === "retire" ? "retirement" : "amendment"}`;
}

function opsRedesignLandingProof(action: RedesignAction, original: string, edited: string): string | undefined {
  // The sealed landing checks the body proof against the pin and the edited shard. The signature is a YAML comment.
  const prior = new Set(original.split("\n").map((line) => line.trimEnd()));
  const line = action.class === "retire" ? `  retirement: ${action.edit.retirement}` :
    edited.split("\n").map((raw) => raw.trimEnd()).find((text) => text !== "" && !text.trimStart().startsWith("#") && !prior.has(text));
  return line === undefined ? undefined : `grep: ^${escapeGrepLiteral(line)}[[:space:]]*$ in ${action.shard}`;
}

export function redesignGardenSpec(
  deps: GardenerDeps, overrides: Partial<RedesignSources> = {}, opsSeam?: Pick<PlanGardenOps, "read" | "land" | "landingBranch">,
): GardenSpec<RedesignClass, RedesignInventory, RedesignAction, GardenCheckout> {
  const sources = buildRedesignSources(deps, overrides);
  let readOps: PlanOpsCatalog | undefined;
  let catalog: Plan;
  type SplitLanding = { inputs: TaskFileInput[] } | { refused: string; retryable?: true };
  const preparedSplits = new Map<string, SplitLanding>();
  const isPublic = (action: RedesignAction) => readOps === undefined || !readOps.shards.has(action.target);
  /** W1-T15406: a split's one landing: the withdrawn parent and every child, each child under an id reserved against
   *  the ops landing's own branch. Refused before any id is reserved when the record moved or nothing can reserve. */
  const splitLandingInputs = async (
    action: Extract<RedesignAction, { class: "split" }>, mint: GardenTaskIdMinter | undefined,
  ): Promise<SplitLanding> => {
    const opsPath = readOps?.shards.get(action.target);
    if (opsPath === undefined) return { refused: "only an ops record splits: the public plan takes no new task record" };
    const original = readOps?.sources.get(opsPath);
    if (original !== action.original) return { refused: "the shard changed after the split was judged", retryable: true };
    const branch = opsSeam?.landingBranch?.();
    if (mint === undefined || branch === undefined) return { refused: "no task-id minter for the ops landing", retryable: true };
    const ids: string[] = [];
    const refuse = async (refused: string, retryable?: true): Promise<SplitLanding> => {
      for (const id of ids) {
        if (mint.releaseAsync) await mint.releaseAsync(id, refused);
        else mint.release?.(id, refused);
      }
      return { refused, retryable };
    };
    try {
      for (const _child of action.edit.children) ids.push(mint(branch));
    } catch (error) {
      const reason = `a child id could not be reserved: ${String((error as Error)?.message ?? error)}`;
      return refuse(reason, true);
    }
    const draft = applyRedesignSplit(original, opsPath, action.edit, action.signature, ids, sources.clock.date().toISOString().slice(0, 10));
    if ("refused" in draft) return refuse(draft.refused);
    for (const child of draft.children) {
      const [task] = parseTasksFromYaml(child.text, child.rel);
      if (task!.author_class === "machine" && task!.verify === "auto") {
        const judge = overrides.judgeSplitChild;
        if (judge === undefined) return refuse("no risk judge for the machine split children", true);
        const pin = taskRulingPin(task!);
        const decision = await judge(task!, catalog).catch((error: unknown) => {
          const reason = `the split child's risk judgment failed: ${String(error)}`;
          return { kind: "unavailable" as const, reason };
        });
        if (decision.kind === "unavailable") return refuse(`${child.id}: ${decision.reason}`, true);
        if (decision.ruling.action !== "proceed" || decision.ruling.verdict !== "low") {
          return refuse(`${child.id}: the risk judge did not clear this split child: ${decision.ruling.reasons.join("; ")}`);
        }
        if (taskRulingPin(decision.task) !== pin) return refuse(`${child.id}: the split child changed before its ruling was written`, true);
        child.text += renderFilingRulingBlock(task!, decision.ruling);
      }
      const reason = sources.landingRefusal(child.rel, child.text, "", catalog);
      if (reason !== undefined) return refuse(reason);
    }
    const claim = (id: string) => `${id} is a split child of ${action.target} carrying its claims verbatim`;
    return { inputs: [
      { relPath: opsPath, content: draft.parent, claim: `${action.target} is withdrawn into its split children`,
        proof: `grep: ^  retirement: withdrawn[[:space:]]*$ in ${opsPath}` },
      ...draft.children.map((c) => ({ relPath: c.rel, content: c.text, claim: claim(c.id), proof: `grep: ^- id: ${escapeGrepLiteral(c.id)}[[:space:]]*$ in ${c.rel}`, newFile: true as const })),
    ].map((input) => ({ ...input, atomicGroup: action.signature })) };
  };
  return {
    name: REDESIGN_NAME,
    classes: REDESIGN_CLASSES,
    review: {
      amend: "a task amendment is the Architect's judgement call; close this PR to decline it.",
      retire: "a task retirement is the Architect's judgement call backed by main; close this PR to decline it.",
      split: "a task split is the Architect's judgement call; every claim is kept verbatim (checked in code); close this PR to decline it.",
    },
    landingRefusal: backlogLandingGuard(deps),
    cheapFingerprint: () => `${planCheapFingerprint(deps.repoRoot, deps.stateDir)}:${gardenLedgerBucket(sources.clock)}`,
    inventory: () => { throw new Error("the redesign Architect answers asynchronously: drive it with runGardenAsync"); },
    inventoryAsync: async () => {
      const snapshot = await opsSeam?.read();
      readOps = snapshot?.outcome === "ok" ? snapshot : undefined;
      const active = readOps ? buildRedesignSources(deps, overrides, snapshot) : sources;
      const plan = active.plan();
      catalog = { tasks: plan.all, byId: new Map(plan.all.map((task) => [task.id, task])) };
      return redesignInventory({ ...active, plan: () => plan }, deps);
    },
    prepare: async (_ws, plan) => {
      preparedSplits.clear();
      const splits = plan.actions.filter((action) => action.class === "split");
      if (splits.length === 0) return [];
      const mint = overrides.prepareSplitMinter === undefined ? sources.mintTaskId : await overrides.prepareSplitMinter();
      for (const action of splits) preparedSplits.set(action.signature, await splitLandingInputs(action, mint));
      return [];
    },
    fingerprint: (i) => i.actions.map((a) => a.signature).join(",") || "none",
    unfinished: (i) => i.actions.length > 0,
    candidates: (i, _rng, declined = []) => {
      const no = new Set(declined.map((d) => d.target));
      return i.actions.filter((a) => !no.has(a.signature) && !a.keys.every((k) => no.has(k)));
    },
    pendingTargets: (plan) => plan.actions.filter(isPublic).flatMap((a) => [a.signature, ...a.keys].map((target) => ({ class: a.class, target }))),
    scorecard: (i, plan) => {
      // The framework attaches the public PR's URL to this card. Its decision covers only those signatures.
      const publicActions = plan.actions.filter(isPublic);
      const card = { candidates: i.candidates, outcomes: i.outcomes, acting: plan.acting, signatures: publicActions.map((a) => a.signature),
        evidence_keys: publicActions.flatMap((a) => a.keys) };
      deps.log(REDESIGN_SCORECARD_STEP, card);
      return card;
    },
    apply: (ws, plan) => {
      const date = sources.clock.date().toISOString().slice(0, 10);
      const landed: RedesignAction[] = [];
      const raised = new Map<string, string>();
      const opsInputs: Array<{ input: TaskFileInput; action: RedesignAction }> = [];
      for (const action of plan.actions) {
        const opsPath = readOps?.shards.get(action.target);
        const abs = join(ws.root, action.shard);
        const original = opsPath === undefined ? readFileSync(abs, "utf8") : readOps!.sources.get(opsPath)!;
        if (action.class === "retire" && original !== action.original) {
          deps.log(REDESIGN_JUDGED_STEP, { task_id: action.target, outcome: "refused", reason: "the shard changed after retirement was confirmed",
            signature: action.signature, evidence_keys: action.keys, retryable: true });
          continue;
        }
        if (action.class === "split") {
          const split = preparedSplits.get(action.signature)!;
          if ("refused" in split) {
            deps.log(REDESIGN_JUDGED_STEP, { task_id: action.target, outcome: "refused", reason: split.refused, signature: action.signature,
              evidence_keys: action.keys, ...(split.retryable ? { retryable: true } : {}) });
          } else opsInputs.push(...split.inputs.map((input) => ({ input, action })));
          continue;
        }
        const edited = action.class === "retire"
          ? applyRedesignRetirement(original, action.shard, action.edit, action.signature, date)
          : applyRedesignEdit(original, action.shard, action.edit, action.signature, date);
        if ("refused" in edited) { deps.log(REDESIGN_JUDGED_STEP, { task_id: action.target, outcome: "refused", reason: edited.refused, signature: action.signature, evidence_keys: action.keys }); continue; }
        if (opsPath === undefined) {
          writeAtomic(abs, edited.text);
          landed.push(action);
          if ("raisedFor" in edited && edited.raisedFor !== undefined) raised.set(action.signature, edited.raisedFor);
        } else {
          const proof = opsRedesignLandingProof(action, original, edited.text);
          if (proof === undefined) {
            deps.log(REDESIGN_JUDGED_STEP, { task_id: action.target, outcome: "refused", reason: "the ops edit adds no data line for its landing proof",
              signature: action.signature, evidence_keys: action.keys });
            continue;
          }
          opsInputs.push({ input: { relPath: opsPath, content: edited.text, claim: redesignLandingClaim(action), proof }, action });
        }
      }
      if (opsSeam && readOps && opsInputs.length > 0) {
        // Only the records this landing carries are submitted; each is answered by its own outcome (redesignOpsHeld).
        const records = opsInputs.map(({ input, action }) => ({ ...opsRecordKey(input.relPath, input.content), signatures: [action.signature], evidence_keys: action.keys,
          ...(action.lintRedraft ? { lint_redraft: true } : {}) }));
        deps.log(REDESIGN_OPS_LANDING_STEP, {
          pin: readOps.pin,
          paths: opsInputs.map(({ input }) => input.relPath),
          signatures: opsInputs.map(({ action }) => action.signature),
          evidence_keys: opsInputs.flatMap(({ action }) => action.keys),
          records,
        });
        try {
          opsSeam.land(opsInputs.map(({ input }) => input), readOps.pin);
        } catch (error) {
          const reason = `the landing threw: ${String((error as Error)?.message ?? error)}`;
          deps.log(REDESIGN_OPS_LANDING_RESULT_STEP, {
            failure: true, error: String((error as Error)?.message ?? error),
            records: records.map(({ path, content_sha }) => ({ path, content_sha, outcome: "released", reason })),
          });
        }
      }
      if (landed.length === 0) return undefined;
      const retiring = landed[0]!.class === "retire";
      return {
        paths: landed.map((a) => a.shard),
        title: `docs(plan): the Architect ${retiring ? "retires" : "amends"} ${landed.map((a) => a.target).join(", ")} after its fix lane stood down`,
        body: [
          ...(retiring ? [
            "The redesign Architect proposes retiring held tasks after checking main. Each record keeps its acceptance criteria",
            "and records the retirement and the Architect's reason. Close this PR to decline a retirement.",
          ] : [
            "The redesign gardener's Architect amends tasks whose fix lane stood down and held a PR on a person. Every claim",
            "is unchanged (standing rule 16, checked in code); `files:` only grows; no workflow, deploy, plan or CI-instrument",
            "path is granted. A merged amendment changes the task's contract revision, which releases the held PR's next fix round.",
            "Close this PR to decline an amendment.",
          ]), "",
          ...landed.map((a) => [
            `- **${a.target}** (\`${a.shard}\`): ${a.reason}`,
            ...(a.class === "retire" ? [`  - ${a.edit.retirement}: ${a.confirmation}`] : a.class === "split" ? [] : [
              ...(a.edit.filesAdd.length ? [`  - files added: ${a.edit.filesAdd.map((p) => `\`${p}\``).join(", ")}`] : []),
              ...(raised.has(a.signature) ? [`  - risk raised to high: the files now span ${raised.get(a.signature)} (Rule 19 sizing)`] : []),
              ...a.edit.proofs.map((p) => `  - criterion ${p.criterion}'s proof is now \`${p.proof}\``),
            ]),
          ].join("\n")),
          "", "## Acceptance",
          ...landed.map((a) => `- claim: ${redesignLandingClaim(a)}\n  proof: "grep: # redesign: signature=${a.signature} in ${a.shard}"`),
        ].join("\n"),
      };
    },
  };
}
