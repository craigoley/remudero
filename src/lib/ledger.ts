import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
  writeSync as fsWriteSync,
  type BigIntStats,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import type { ExternalEffectResult } from "./action-reconciliation.js";
import { defaultIsPidAlive, parseDrainLockInfo, type DrainLockInfo } from "./drain-lock.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { sameHost } from "./host-identity.js";
import { isHolderStale, reclaimStaleLock, writeAtomic, type FileIdentity } from "./fs-race-safe.js";
import { LEDGER_CARRIED_PREFIX_SUFFIX, LEDGER_FILENAME, LEDGER_RETAINED_STEPS_SUFFIX } from "./ledger-path.js";
import { assertLedgerPathNotLive } from "./live-write-guard.js";
import { isValidRetainedStepsMetadata, rotationStampIso } from "./ledger-union.js";
import {
  carriedStepEnd, type CarriedStepEnd, droppedSettledLaps, isMergedLedgerRow, isOpenPrReceiptRow, neededReviewerCalls, OWN_FILES_LAP_STEP, PLAN_ONLY_REVIEW_MARKER_STEP, planOnlyReviewMarkers,
  prUrlKey, PR_TERMINAL_STEP, pruneCarriedRows, recordedOpenPrTest, REVIEW_PROVIDER_SEED_STEP, RISK_RECORDED_STEP, riskGateRowTest, riskOutcomeRowTest, settledLapRow, SWEEP_MERGED_PRS_STEP, SWEEP_OPEN_PRS_STEP,
} from "./ledger-carry.js";
import { resolveProducerIdentity, type ProducerIdentity } from "./producer-identity.js";
import { WORKER_SCOPE_ENV, readGardenerOrigin } from "./worker-containment.js";
import {
  assertStateRestorePaths, isEngineDependencyLinkPath, preserveEngineDependencyLinks,
  restoreEngineDependencyLinks, validateEngineDependencyLinks, ENGINE_LINK_MANIFEST,
  engineTreePath, isEngineEvidenceName, omitVanishedEngines, stateEntryVanished,
} from "./state-backup-engine-links.js";

/** Append-only NDJSON keyed by task id (MASTER-PLAN §9); stamp ts/host at write time.
 * Worker/brain telemetry: {@link import("./worker.js").workerLedgerFields} (W1-T6). */
export interface LedgerLine {
  run_id: string;
  task_id: string;
  step: string;
  [k: string]: unknown;
}

export const EXTERNAL_EFFECT_RECONCILED_STEP = "external_effect.reconciled" as const;

/** The durable, redacted projection of an external-effect truth read. */
export interface ExternalEffectLedgerIdentity {
  runId: string;
  taskId: string;
}

/** Append reconciliation evidence without allowing a connector's raw response into the ledger. */
export function appendExternalEffectLedger(
  path: string,
  identity: ExternalEffectLedgerIdentity,
  effect: ExternalEffectResult,
  opts: { ceilingBytes?: number; identity?: () => string; actor?: () => LedgerActor } = {},
): void {
  appendLedger(path, {
    run_id: identity.runId,
    task_id: identity.taskId,
    step: EXTERNAL_EFFECT_RECONCILED_STEP,
    external_effect: effect,
    reconciliation_state: effect.reconciliationState,
    action_id: effect.originatingActionId,
    capability_grant_id: effect.capabilityGrantId,
    evidence_reference: effect.evidenceReference,
  }, opts);
}

/** Duck-type worker.ts ClaudeToolchainBlockedError, keeping this module fs + JSON only. No launch or billing, so
 * {@link isRealStrike} excludes it (W1-T127, #212/#213; docs/forensics/ledger.md#isspawninfrablockederror). */
export function isSpawnInfraBlockedError(err: unknown): err is { reasonClass: "blocked_toolchain"; message: string } {
  return typeof err === "object" && err !== null && (err as { reasonClass?: unknown }).reasonClass === "blocked_toolchain";
}

// W1-T429: shared task ids require repo-scoped decisions; only run.start originally carried repo.

/** Decision read/write key: <repo>:<task_id>, or bare task_id for legacy rows (W1-T429 note i). */
export function repoScopedTaskKey(repo: string | undefined, taskId: string): string {
  return repo ? `${repo}:${taskId}` : taskId;
}

/** Match repo/task: reject a different repo, accept legacy repo-less markers (W1-T429; test/ledger-repo-scope.test.ts). */
export function matchesRepoScopedTask(line: { task_id?: unknown; repo?: unknown }, repo: string | undefined, taskId: string): boolean {
  if (typeof line.task_id !== "string") return false;
  const lineRepo = typeof line.repo === "string" ? line.repo : undefined;
  if (repoScopedTaskKey(lineRepo, line.task_id) === repoScopedTaskKey(repo, taskId)) return true;
  return lineRepo === undefined && line.task_id === taskId;
}

/** W1-T127: task = billed work; infra = $0 spawn refusal ({@link isSpawnInfraBlockedError}), outside task spend. */
export const LEDGER_COST_TAG_TASK = "task" as const;
export const LEDGER_COST_TAG_INFRA = "infra" as const;
export type LedgerCostTag = typeof LEDGER_COST_TAG_TASK | typeof LEDGER_COST_TAG_INFRA;

/** follow-up-policy-v1 events, retained so a restart keeps human stops, dedup and delivery receipts. */
export const FOLLOW_UP_CANDIDATE_STEP = "panel.follow_up_candidate";
export const FOLLOW_UP_STATE_STEP = "panel.follow_up_state";
export const FOLLOW_UP_CONTROL_STEP = "panel.follow_up_control";
export const FOLLOW_UP_RECEIPT_STEP = "panel.follow_up_receipt";
export const FOLLOW_UP_POLICY_STEP = "panel.follow_up_policy";

export const HUMAN_HANDOFF_LEDGER_STEP = "panel.human_handoff";

/** #212 (W1-T127): a strike only if the worker RAN AND a judgment was POSTED. Pure and total. */
export function isRealStrike(evidence: { workerRan: boolean; judgmentPosted: boolean }): boolean {
  return evidence.workerRan && evidence.judgmentPosted;
}

// W1-T2697 note i: stamp actor from process context at write time, never caller claims/inference.
/** Who wrote a ledger row, as {@link deriveLedgerActor} derives it. */
export type LedgerActor = "daemon" | "worker" | "service" | "host_automation" | "test" |
  "operator_human" | "operator_ai" | "unknown" | "operator" | "run_child";

export function markLedgerProcessActor(actor: "daemon" | "service" | "host_automation" | "run_child"): void {
  process.env.REMUDERO_PROCESS_ACTOR = actor;
}

/** Set only by the daemon's own boot command via {@link markDaemonProcessActor}. */
const DAEMON_PROCESS_ACTOR_ENV = "REMUDERO_DAEMON_PROCESS";

export const DAEMON_PID_ENV = "REMUDERO_DAEMON_PID";

/** W1-T9085: stamp this process's rows as run_child; drop its inherited daemon marker.
 * Return a restorer for both (src/run-child-main.ts; ADR 0007 A.3). */
export function markRunChildProcessActor(env: NodeJS.ProcessEnv = process.env): () => void {
  const kind = env.REMUDERO_PROCESS_ACTOR;
  const daemon = env[DAEMON_PROCESS_ACTOR_ENV];
  env.REMUDERO_PROCESS_ACTOR = "run_child";
  delete env[DAEMON_PROCESS_ACTOR_ENV];
  return () => {
    if (kind === undefined) delete env.REMUDERO_PROCESS_ACTOR;
    else env.REMUDERO_PROCESS_ACTOR = kind;
    if (daemon !== undefined) env[DAEMON_PROCESS_ACTOR_ENV] = daemon;
  };
}

/** Mark the daemon once at daemonCommand boot, before its first appendLedger.
 * In-process calls inherit this actor; worker markers win in {@link deriveLedgerActor}. */
export function markDaemonProcessActor(): void {
  markLedgerProcessActor("daemon");
  process.env[DAEMON_PROCESS_ACTOR_ENV] = "1";
  process.env[DAEMON_PID_ENV] = String(process.pid); // children read the daemon's /proc growth (host-memory-shadow.ts)
}

/** W1-T4068: tests > inherited markers; workers > service kind.
 * Operator needs a Claude session marker or terminal; otherwise unknown. */
export function deriveLedgerActor(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = env === process.env && process.stdin.isTTY === true,
): LedgerActor {
  if (env.NODE_TEST_CONTEXT) return "test";
  if (env[WORKER_SCOPE_ENV]) return "worker";
  const kind = env.REMUDERO_PROCESS_ACTOR;
  if (kind === "service" || kind === "host_automation" || kind === "daemon" || kind === "run_child") return kind;
  if (env[DAEMON_PROCESS_ACTOR_ENV]) return "daemon";
  if (env.CLAUDECODE === "1" || env.CLAUDE_CODE_SESSION_ID) return "operator_ai";
  return isTTY ? "operator_human" : "unknown";
}

/** Historical `operator` rows remain readable but cannot establish positive operator evidence. */
export type LedgerRowActor = LedgerActor;

/** Missing/malformed actor is unknown, never inferred from other fields.
 * Falsifier: test/the-operator-is-a-positive-signal.test.ts. */
export function ledgerRowActor(line: { actor?: unknown }): LedgerRowActor {
  switch (line.actor) {
    case "daemon": case "worker": case "service": case "host_automation": case "test":
    case "operator_human": case "operator_ai": case "operator": case "run_child": return line.actor;
    default: return "unknown";
  }
}

/** W1-T13151: a review whose lane signal aborted ends here with no remudero-review verdict, so the next sweep
 *  reviews the head again. reviewCommand (src/cli/commands/review.ts) writes pr_number, pr_url, head_sha, phase
 *  ("plan-lint" or "posting") and reason. */
export const REVIEW_LANE_ABORTED_STEP = "review.lane_aborted";

export const LEDGER_FUTURE_STAMP_TOLERANCE_MS = 10 * 60_000;
export const LEDGER_FUTURE_STAMP_STEP = "ledger.future_stamp";

/** W1-T5407: the flag for a row whose `ts` runs past `mtimeMs`, a kernel clock no skewed process clock moves. */
function futureStampRow(record: Record<string, unknown>, mtimeMs: number): Record<string, unknown> | undefined {
  const skewMs = Date.parse(String(record.ts)) - mtimeMs;
  if (!(skewMs > LEDGER_FUTURE_STAMP_TOLERANCE_MS)) return undefined;
  return {
    ts: fixedClock(mtimeMs).iso(),
    host: record.host,
    actor: record.actor,
    actor_pid: record.actor_pid,
    run_id: record.run_id,
    task_id: record.task_id,
    step: LEDGER_FUTURE_STAMP_STEP,
    claimed_ts: record.ts,
    skew_ms: skewMs,
    flagged_step: record.step,
    flagged_actor: record.actor,
    flagged_host: record.host,
  };
}

/** W1-T4107: the shared shape of every "append a row, spy on the writer in a test" seam. */
export interface LedgerWriterDeps {
  ledgerPath: string;
  writeLedger?: typeof appendLedger;
}

export class LedgerAppendConflict extends RmdError {
  /** `unwritten`: the row is not in the ledger (never written, or withdrawn), so a caller may decide again. */
  constructor(message: string, readonly unwritten = false) {
    super("read-model", GENERIC_EXIT_CODE, message);
  }
}

export function ledgerFileVersion(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** The rows appended to the same live file since the {@link ledgerFileVersion} `since`, and the version they end at. */
export function readLiveLedgerGrowth(path: string, since: string):
  { rows: Record<string, unknown>[]; version: string } | { refused: string } {
  let fd: number | undefined;
  try {
    const [dev, ino, size] = since.split(":");
    const from = BigInt(size ?? "");
    fd = openSync(path, "r");
    const stat = fstatSync(fd, { bigint: true });
    const version = ledgerFileVersion(stat);
    if (String(stat.dev) !== dev || String(stat.ino) !== ino) return { refused: "the live ledger was replaced" };
    if (stat.size < from) return { refused: "the live ledger shrank" };
    if (stat.size === from) return version === since ? { rows: [], version } : { refused: "the live ledger was rewritten" };
    const tail = Buffer.alloc(Number(stat.size - from));
    if (readSync(fd, tail, 0, tail.length, from) !== tail.length) return { refused: "short read of the appended rows" };
    if (tail[tail.length - 1] !== 0x0a) return { refused: "the appended rows end without a newline" };
    const rows: Record<string, unknown>[] = [];
    for (const line of tail.toString("utf8").split("\n")) {
      if (line.trim() === "") continue;
      const row = JSON.parse(line) as unknown;
      if (row === null || typeof row !== "object" || Array.isArray(row)) return { refused: "an appended row is not an object" };
      rows.push(row as Record<string, unknown>);
    }
    return { rows, version };
  } catch (error) {
    return { refused: `could not read the appended rows: ${String(error)}` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function openLedgerForAppend(path: string, expectedLiveVersion: string | undefined): number {
  if (expectedLiveVersion === undefined) return openSync(path, "a+");
  try {
    return openSync(path, constants.O_RDWR | constants.O_APPEND);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new LedgerAppendConflict("live ledger is missing before the decline append");
  }
}

function verifyLedgerBeforeAppend(fd: number, expectedLiveVersion: string): bigint {
  const { size } = fstatSync(fd, { bigint: true });
  const tail = Buffer.alloc(1);
  if (size > 0n && (readSync(fd, tail, 0, 1, size - 1n) !== 1 || tail[0] !== 0x0a)) {
    throw new LedgerAppendConflict("live ledger has an unterminated tail");
  }
  if (ledgerFileVersion(fstatSync(fd, { bigint: true })) !== expectedLiveVersion) {
    throw new LedgerAppendConflict("live ledger changed before the decline append", true);
  }
  return size;
}

/**
 * W1-T13859: a lock-free writer can append between the version check and this row. So check after the write:
 * the row must sit exactly at the checked size, else the decision read a stale ledger; withdraw and refuse.
 */
function verifyAppendAtCheckedSize(path: string, fd: number, checkedSize: bigint, row: Buffer): void {
  const end = fstatSync(fd, { bigint: true }).size;
  const span = Buffer.alloc(Number(end - checkedSize));
  const read = span.length === 0 ? 0 : readSync(fd, span, 0, span.length, checkedSize);
  const at = span.subarray(0, read).indexOf(row);
  if (at === 0) return;
  if (at < 0) throw new LedgerAppendConflict("live ledger lost the decline row after the append");
  const torn = span[at - 1] !== 0x0a;
  withdrawAppendedRow(path, fd, checkedSize + BigInt(at), row.length, torn);
  throw new LedgerAppendConflict(torn
    ? "live ledger gained an unterminated row before the decline append"
    : "live ledger gained a row before the decline append", true);
}

/**
 * Overwrite only this row's own bytes. A complete row becomes a blank line, which readers skip; after an
 * unterminated row it becomes spaces, leaving that tail as it was. Linux ignores the position on an O_APPEND
 * descriptor, so reopen the path and write only while it is still the same file.
 */
function withdrawAppendedRow(path: string, appendFd: number, offset: bigint, length: number, torn: boolean): void {
  const filler = Buffer.alloc(length, 0x20);
  if (!torn) filler[length - 1] = 0x0a;
  const appended = fstatSync(appendFd, { bigint: true });
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY);
  } catch (error) {
    throw new LedgerAppendConflict(`could not withdraw the decline row: ${String(error)}`);
  }
  try {
    const current = fstatSync(fd, { bigint: true });
    if (current.dev !== appended.dev || current.ino !== appended.ino) {
      throw new LedgerAppendConflict("could not withdraw the decline row: the live ledger was replaced");
    }
    if (writeSync(fd, filler, 0, length, Number(offset)) !== length) {
      throw new LedgerAppendConflict("could not withdraw the decline row: short write");
    }
  } finally {
    closeSync(fd);
  }
}

const NEWLINE = Buffer.from("\n", "utf8");

/** W1-T15438 C2: whether the file open at `fd` ends in a row with no newline: the mark of an earlier short write. */
function endsUnterminated(fd: number): boolean {
  const { size } = fstatSync(fd, { bigint: true });
  if (size === 0n) return false;
  const tail = Buffer.alloc(1);
  return readSync(fd, tail, 0, 1, size - 1n) === 1 && tail[0] !== 0x0a;
}

export function appendLedger(path: string, line: LedgerLine, opts: AppendLedgerOptions = {}): void {
  appendLedgerWhole(path, line, opts);
}

export interface AppendLedgerOptions {
  ceilingBytes?: number;
  identity?: () => string;
  actor?: () => LedgerActor;
  clock?: Clock;
  fstat?: (fd: number) => { mtimeMs: number };
  /** Append only to the complete live file version used to make the decision. */
  expectedLiveVersion?: string;
  /** W1-T15438: the row's own write, injectable because a SHORT write cannot be provoked on a regular file. */
  writeSync?: (fd: number, buffer: Buffer, offset: number, length: number) => number;
}

/** W1-T15438: {@link appendLedger}, answering whether the row's bytes landed whole. Evidence callers (the review
 *  decision record) cannot re-read, since this append may rotate the row away. A failed open or write throws. */
export function appendLedgerWhole(path: string, line: LedgerLine, opts: AppendLedgerOptions = {}): boolean {
  const actor = (opts.actor ?? deriveLedgerActor)();
  if (deriveLedgerActor() === "test" || actor === "test") {
    const outside = (rel: string) => rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    let ancestor = resolve(path);
    while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
    // Compare canonical paths: on macOS tmpdir() can spell the same directory as
    // /var/... while a caller supplies its realpath under /private/var/....
    const rel = relative(realpathSync(tmpdir()), realpathSync(ancestor));
    if (outside(rel)) {
      throw new Error(`ledger: REFUSED test append outside the temporary root: ${path}`);
    }
    assertLedgerPathNotLive(path, { ...process.env, NODE_TEST_CONTEXT: "test", RMD_ALLOW_LIVE_WRITES: undefined });
  } else {
    assertLedgerPathNotLive(path);
  }
  mkdirSync(dirname(path), { recursive: true });
  const record = {
    ts: (opts.clock ?? systemClock).iso(),
    host: (opts.identity ?? hostname)(),
    actor_pid: process.pid,
    ...line,
    gardener_origin: readGardenerOrigin(),
    actor,
  };
  const buf = Buffer.from(JSON.stringify(record) + "\n", "utf8");
  const rows = [buf];
  let behind: Buffer[];
  let whole = false;
  // The row's own write, through the seam when a test supplies one; named as the import so the call reads as on main.
  const writeSync = opts.writeSync ?? fsWriteSync;
  const fd = openLedgerForAppend(path, opts.expectedLiveVersion);
  try {
    const checkedSize = opts.expectedLiveVersion === undefined ? undefined : verifyLedgerBeforeAppend(fd, opts.expectedLiveVersion);
    // W1-T15438 C2: open with a newline if an earlier short write left the tail unterminated, or that torn
    // line would swallow this row. (A checked append already refuses such a tail.)
    const out = checkedSize === undefined && endsUnterminated(fd) ? Buffer.concat([NEWLINE, buf]) : buf;
    const written = writeSync(fd, out, 0, out.length);
    whole = written === out.length;
    if (checkedSize !== undefined && whole) verifyAppendAtCheckedSize(path, fd, checkedSize, buf);
    if (!whole) {
      console.error(
        `ledger: short write for ${path} (${written}/${out.length} bytes written) — ` +
          `the record may be torn; see readLedgerLines' torn-line handling`,
      );
    }
    let flag: Record<string, unknown> | undefined;
    try {
      flag = futureStampRow(record, (opts.fstat ?? fstatSync)(fd).mtimeMs);
    } catch (err) {
      console.error(`ledger: could not stat ${path} to check the row's ts for future skew: ${String(err)}`);
    }
    if (flag) {
      rows.push(Buffer.from(JSON.stringify(flag) + "\n", "utf8"));
      writeSync(fd, rows[1]!, 0, rows[1]!.length);
    }
    behind = rowsBehindRotationSeal(fd, rows);
  } finally {
    closeSync(fd);
  }
  if (behind.length > 0) reappendBehindSeal(path, behind);
  // W1-T209: check growth here via stat/sidecar; read and rewrite only above the effective ceiling.
  // W1-T13236: a backstop-only process (serve) rotates only past the backstop; below it the daemon rotates.
  const due = ledgerRotationRole() === "backstop-only"
    ? ledgerExceedsRotationBackstop(path, opts.ceilingBytes)
    : ledgerExceedsRotationCeiling(path, opts.ceilingBytes);
  if (due) {
    rotateLedger(path, { ceilingBytes: opts.ceilingBytes });
  }
  return whole;
}

/**
 * W1-T15455: a fix round held for review precedence voids its route's dispatch record (codeqlBlockerDispatched in
 * sweep.ts, codeScanningDispatchRead's `preparing` intent). Those are retained, so the voiding yield must be too,
 * or rotation leaves an unchanged head read as dispatched. Claim-time yields (other surfaces) void nothing.
 */
function isChildAdmissionYield(parsed: ParsedLedgerLine): boolean {
  return parsed.step === "sweep.fix.claim_yielded" && parsed.json?.surface === "child-admission";
}

/**
 * W1-T13236: which appends may rotate the live ledger. "rotator" (default) rotates at the effective ceiling;
 * "backstop-only" only past ceiling x {@link LEDGER_ROTATION_BACKSTOP_MULTIPLIER}. serve takes the latter,
 * because rotation blocks the caller's thread, which there is the request loop.
 */
export type LedgerRotationRole = "rotator" | "backstop-only";
/** Everything in this process that has asked for "backstop-only" and not let go of it. */
const rotationBackstopHolders = new Set<symbol>();

/** W1-T13236: makes this process {@link LedgerRotationRole} "backstop-only" until the returned release is called. The
 *  role lasts while anyone holds it. A release that comes late or twice ends only its own hold. */
export function holdLedgerRotationBackstop(): () => void {
  const holder = Symbol("backstop-only");
  rotationBackstopHolders.add(holder);
  return () => { rotationBackstopHolders.delete(holder); };
}

/** W1-T13236: this process's {@link LedgerRotationRole}. */
export function ledgerRotationRole(): LedgerRotationRole {
  return rotationBackstopHolders.size > 0 ? "backstop-only" : "rotator";
}

/** Forgets every hold, as a fresh process has none. For tests: a closed server lets go only once its connections end. */
export function resetLedgerRotationRole(): void {
  rotationBackstopHolders.clear();
}

/** W1-T13236: true iff `path` is past the backstop, ceiling x {@link LEDGER_ROTATION_BACKSTOP_MULTIPLIER}. */
function ledgerExceedsRotationBackstop(path: string, ceilingBytes: number = LEDGER_ROTATION_CEILING_BYTES): boolean {
  if (!realRotationFs.existsSync(path)) return false;
  return realRotationFs.statSize(path) > ceilingBytes * LEDGER_ROTATION_BACKSTOP_MULTIPLIER;
}

/** Append for a pseudo sender registered in producer-identity.ts; refuses undeclared ones (W1-T2495). */
export function appendProducerLedger(
  path: string,
  senderId: string,
  line: Omit<LedgerLine, "task_id">,
  opts: { ceilingBytes?: number; identity?: () => string } = {},
): ProducerIdentity {
  const identity = resolveProducerIdentity(senderId);
  appendLedger(path, { ...line, task_id: senderId } as LedgerLine, opts);
  return identity;
}

// W1-T268 (MASTER-PLAN §9): REFUSE pre-epoch account attribution, never guess
// (docs/forensics/ledger.md#account_attribution_epoch).

/** W1-T265 keychain re-provisioning boot after the manual account switch.
 * Earlier rows lack attribution; readers must use this shared epoch. */
export const ACCOUNT_ATTRIBUTION_EPOCH = "2026-07-31T16:39:00.582Z";

/** One account's summed, attributed spend — an entry of {@link AccountSpendSummary.byAccount}. */
export interface AccountSpendGroup {
  accountLabel: string;
  totalCostUsd: number;
  lineCount: number;
}

/** Spend {@link groupSpendByAccount} refused to attribute, counted by reason. */
export interface RefusedSpend {
  /** Lines older than {@link ACCOUNT_ATTRIBUTION_EPOCH} (or with no parseable `ts`, which
   *  is treated identically — an unattributable line is never guessed to be recent). */
  preEpochCount: number;
  preEpochCostUsd: number;
  /** Lines AT/AFTER the epoch that still carry no `account_label` — a caller that bypassed
   *  the ledgering helpers ({@link import("./worker.js").workerLedgerFields} and friends). */
  unlabelledCount: number;
  unlabelledCostUsd: number;
}

/** Result of {@link groupSpendByAccount}. */
export interface AccountSpendSummary {
  byAccount: AccountSpendGroup[];
  refused: RefusedSpend;
}

/** Group spend by `account_label`, REFUSING pre-{@link ACCOUNT_ATTRIBUTION_EPOCH} or unlabelled spend (W1-T268).
 *  Lines with no cost are skipped. Falsifier: test/ledger-account-dimension.test.ts. */
export function groupSpendByAccount(lines: readonly LedgerLine[]): AccountSpendSummary {
  const epochMs = Date.parse(ACCOUNT_ATTRIBUTION_EPOCH);
  const totals = new Map<string, { totalCostUsd: number; lineCount: number }>();
  const refused: RefusedSpend = { preEpochCount: 0, preEpochCostUsd: 0, unlabelledCount: 0, unlabelledCostUsd: 0 };

  for (const line of lines) {
    const cost =
      typeof line.total_cost_usd === "number"
        ? line.total_cost_usd
        : typeof line.cost_usd === "number"
        ? line.cost_usd
        : undefined;
    if (cost === undefined) continue; // not a spend-carrying line — no claim to refuse or credit

    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const tsMs = ts ? Date.parse(ts) : NaN;
    if (!Number.isFinite(tsMs) || tsMs < epochMs) {
      refused.preEpochCount++;
      refused.preEpochCostUsd += cost;
      continue;
    }

    const label = typeof line.account_label === "string" && line.account_label.length > 0 ? line.account_label : undefined;
    if (!label) {
      refused.unlabelledCount++;
      refused.unlabelledCostUsd += cost;
      continue;
    }

    const entry = totals.get(label) ?? { totalCostUsd: 0, lineCount: 0 };
    entry.totalCostUsd += cost;
    entry.lineCount++;
    totals.set(label, entry);
  }

  const byAccount = [...totals.entries()].map(([accountLabel, v]) => ({ accountLabel, ...v }));
  return { byAccount, refused };
}

// W1-T4100: rank writers by bytes; pure over raw lines, so callers choose the corpus.
/** One step's measured share of a ledger-line corpus — the unit {@link topLedgerWriters} ranks. */
export interface LedgerWriterShare {
  step: string;
  bytes: number;
  lineCount: number;
  /** This step's share of the WHOLE corpus's measured bytes, 0..1. */
  shareOfBytes: number;
}

/** Rank each `step` in `lines` by bytes written (newline included), heaviest first. Unparseable and step-less
 *  lines count as `"(unparseable)"`/`"(unknown)"`, so noise stays visible. */
export function topLedgerWriters(lines: readonly string[], limit = 10): LedgerWriterShare[] {
  const byStep = new Map<string, { bytes: number; lineCount: number }>();
  let totalBytes = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    totalBytes += bytes;
    let step = "(unparseable)";
    try {
      const json = JSON.parse(line) as Record<string, unknown>;
      step = typeof json.step === "string" && json.step.length > 0 ? json.step : "(unknown)";
    } catch {
      // step stays "(unparseable)" — a torn/corrupt line still counts toward the total
    }
    const entry = byStep.get(step) ?? { bytes: 0, lineCount: 0 };
    entry.bytes += bytes;
    entry.lineCount += 1;
    byStep.set(step, entry);
  }
  return [...byStep.entries()]
    .map(([step, v]) => ({ step, bytes: v.bytes, lineCount: v.lineCount, shareOfBytes: totalBytes > 0 ? v.bytes / totalBytes : 0 }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, limit);
}

/** Flag growth against each step's own baseline (W1-T4100), not merely the largest step. */
export interface LedgerWriterFlag extends LedgerWriterShare {
  aboveHistoricalShare: boolean;
}

/** {@link topLedgerWriters} over `current`, flagging shares at least `thresholdMultiplier` times the `baseline`
 *  share. A step absent from `baseline` is flagged as soon as it writes anything. */
export function flagAnomalousLedgerWriters(
  current: readonly string[],
  baseline: readonly string[],
  opts: { limit?: number; thresholdMultiplier?: number } = {},
): LedgerWriterFlag[] {
  const thresholdMultiplier = opts.thresholdMultiplier ?? 2;
  const currentTop = topLedgerWriters(current, opts.limit ?? 10);
  const baselineShares = new Map(topLedgerWriters(baseline, Number.MAX_SAFE_INTEGER).map((w) => [w.step, w.shareOfBytes]));
  return currentTop.map((w) => {
    const baselineShare = baselineShares.get(w.step) ?? 0;
    const aboveHistoricalShare = baselineShare > 0 ? w.shareOfBytes >= baselineShare * thresholdMultiplier : w.shareOfBytes > 0;
    return { ...w, aboveHistoricalShare };
  });
}

/** W1-T209: above one run's appends, below unrotated growth (docs/forensics/ledger.md#ledger_rotation_ceiling_bytes). */
export const LEDGER_ROTATION_CEILING_BYTES = 4 * 1024 * 1024; // 4 MiB

/** W1-T4100: minimum real interval between ordinary rotations of one ledger; the backstop still bounds growth.
 * Five minutes collapses sub-minute bursts (369 archives/day, 2026-09-23). */
export const LEDGER_ROTATION_SMOOTHING_WINDOW_MS = 5 * 60_000;

/** W1-T4100: rotate at this ceiling multiple despite smoothing, lest corpus reads exhaust memory. */
export const LEDGER_ROTATION_BACKSTOP_MULTIPLIER = 4;

/** W1-T4393: least real time since the last archive that measures an append rate; less is a burst. */
export const LEDGER_ROTATION_MIN_RATE_SAMPLE_MS = 60_000;

/** W1-T2244: operator override, head-bound by riskOverrideFromLedger. RECORDING ONLY: no dispatch or merge. */
export const RISK_OVERRIDE_RECORDED_STEP = "panel.risk_override_recorded";

/** Personal-context governance rows are deciding state: losing one to rotation restores revoked memory. */
export const CONTEXT_ITEM_LEDGER_STEP = "panel.context_item";
export const CONTEXT_REVOKED_LEDGER_STEP = "panel.context_revoked";
export const CONTEXT_DELETED_LEDGER_STEP = "panel.context_deleted";

/** W1-T3900: an emergency stop must survive a restart. Only issuance and clear decide; receipts are audit. */
export const EMERGENCY_STOP_ISSUED_LEDGER_STEP = "panel.emergency_stop_issued";
export const EMERGENCY_STOP_CLEARED_LEDGER_STEP = "panel.emergency_stop_cleared";

export const OPERATOR_PREFERENCE_PROPOSED_LEDGER_STEP = "panel.operator_preference_proposed";
export const OPERATOR_PREFERENCE_EVENT_LEDGER_STEP = "panel.operator_preference_event";

/** W1-T2244: judge_wrong = miscalibration; risk_accepted = correct but accepted. Keep the signals distinct. */
export const RISK_OVERRIDE_REASON_CLASSES = ["judge_wrong", "risk_accepted"] as const;
export type RiskOverrideReasonClass = (typeof RISK_OVERRIDE_REASON_CLASSES)[number];

/** W1-T2244: the closed set of what the operator did with the escalated head. */
export const RISK_OVERRIDE_DISPOSITIONS = ["merged_by_hand", "redispatched", "abandoned"] as const;
export type RiskOverrideDisposition = (typeof RISK_OVERRIDE_DISPOSITIONS)[number];

export const DISPATCH_PICK_SCORED_STEP = "dispatch.pick_scored";

export const PARKED_PR_REMEDY_LEDGER_STEP = "parked_pr.remedy";

export function isDispatchPickWait(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** W1-T15362: the once-per-dispatch row saying no task record path resolved; it names the task and the resolver, never a path. */
export const TASK_RECORD_ABSENT_STEP = "task_record.absent";

/** Steps no rotation carries any more. The last one is still written: its readers take the archives too (W1-T19708). */
export const RETIRED_LEDGER_STEPS: ReadonlySet<string> = new Set(["pr.rehome.started", "pr.rehomed", "hand_run.census_proposed",
  "selector-shadow.observation"]);

/** Deciding readers' steps: retained through rotation, bounded by MAX_RETAINED_LINES_PER_STEP. Losing them resets
 * breakers and dedup. Display history uses RENDER_RELEVANT_LEDGER_STEPS; daemon.boot/deploy.* also have
 * HEALTH_STEP_RETENTION_WINDOW_MS. Falsifier: test/ledger-rotation.test.ts.
 * W1-T244: docs/forensics/ledger.md#decision_relevant_ledger_steps. */
export const DECISION_RELEVANT_LEDGER_STEPS: ReadonlySet<string> = new Set([
  "pr.recovery.opened", "pr.recovery.evidence", "pr.recovery.acted", "pr.recovery.woke", "pr.recovery.terminal", "pr.recovery.operation",
  "docs_garden.shadow", // The docs garden reads completed days to avoid repeating a pass after restart.
  "docs_garden.unreadable", // Failed daily attempts also participate in the daily guard.
  "provider.refusal_hold", // Claude eligibility must retain unexpired refusals through rotation.
  // deployTickCadenceMs derives freshness rebuild handoff deadlines; deploy rows retain their health window.
  "deploy.pulled",
  "deploy.skip",
  "deploy.abort_dirty_tree",
  "deploy.not_idle",
  "sweep.owner_merge_wait.escalated", // escalateOwnerMergeWait dedups delivered owner notifications per PR and head.
  "sweep.blocker_cleared", // W1-T15382: each blocker class's SLO deadline is the p95 of these cleared dwell episodes.
  "sweep.blocker_open", // W1-T15382: an episode still open when rotation pruned its polls, so a later end can close it.
  "sweep.plan_filing_file_bound", // planFilingFileReadCost needs hydration timings after rotation to learn the next read budget.
  "auto_triage.fired", // W1-T15095: failedFireBackoff pairs daemon fire rows with terminal errors to count one fire once.
  "auto_triage.run_failed", // W1-T9853: failedFireBackoff derives the per-entry retry from these rows.
  "retro_triggered", // W1-T9119: the retro cadence reader learns the persistent-deferral interval from these rows.
  "implement.preopen_gate", // preopen-gate.ts counts the fleet streak across rotations.
  "redesign.judged", // W1-T15489: the sweep reads a trailerless PR's GRILL at its head to escalate its redesign hold once.
  "implement.preopen_gate.alert", // preopen-gate.ts dedups raises and clears on recovery.
  "run.start",
  "panel.question_answered", // W1-T13940: taskInputAnswerWithLedger releases a needs_input task from this row.
  "queue_judge.scorecard", // W1-T12551: the machine dispatch share reads the last completed queue-judge pass.
  "queue_judge.unavailable", // W1-T12551: and the unavailable passes after it.
  "routing.aa.result", // W1-T12155: an experiment result withholds a winner inside the newest weekly noise floor.
  "queue_judge.packs_left_out", // W1-T15361: queue-judge-gardener.ts:869 carries the newest left-out packs into the next pass; pruned, the carry silently resets.
  "daemon.in_flight_review_abandoned", // W1-T12229: restart-cycle recovery needs the pre-cancel review identity and age after rotation.
  DISPATCH_PICK_SCORED_STEP, // W1-T15198: boot restores measured waits even after a quiet week.
  "dispatch.claim", // W1-T9001: promise recovery uses the earliest claim to bound its archive read.
  // reclaimSilentDispatchClaim (dispatch-claim.ts) dedups by judged sha; daemon.ts's claim reader finds the last row by ref and sha.
  "dispatch.claim_unrenewed",
  "memory_read.recovered", // W1-T7720: past recovery durations derive the sustained-unreadable bound.
  "sweep.fix.owner_residue_preserved", // W1-T6434: the next fix round reads the preserved patch it names.
  "host_resource.janitor_pass", // Recover the cursor if the gardener stopped after appending the row.
  // The sweep reads these exact-head security decisions; archived, they are re-judged or repairs repeat.
  "code_scanning.judged_fix",
  "code_scanning.judged_false_positive",
  "code_scanning.fix_dispatch",
  // W1-T13470: a capture once per head and check id, an escalation once per head; archived, each would repeat.
  "security.codeql_configuration_warning_captured",
  "security.codeql_configuration_warning_escalated",
  "security.codeql_summary_wording_captured",
  "security.codeql_summary_wording_escalated",
  "security.producer_redispatched", // W1-T13787: keep recent claims live; older claims are read from rotations.
  "automerge.rearmed_after_disarm",
  "automerge.rearm_exhausted",
  "automerge.stale_rollup_refreshed", // W1-T6404: the once-per-PR refresh bound; forgotten, it loops.
  "automerge.stale_rollup_refresh_exhausted",
  "automerge.stale_check_rerun", // W1-T8620: the once-per-(head, run id) job re-run; forgotten, it loops.
  "automerge.merge_refusal_escalated", // W1-T8620: once per (head, refusal text); forgotten, it re-escalates.
  "automerge.risk_override_observed",
  "incident.event", // W1-T4385: sre-lane.ts files once per fingerprint from these two;
  "incident.sampled", // rotated away, a still-burning incident reads as new and is re-filed.
  // W1-T8264: sre-lane.ts routeOperatorInterventions dedupes by this row, or re-routes the hand action.
  "operator.intervention",
  "intervention.share", // the SRE lane publishes each day once, by finding that day's row
  "verify_human.mechanical_ruling", // W1-T10371: verifyHumanCadence reads these rows (priorMechanicalKeys) so a ruled shard is not re-written.
  // W1-T3646: the advisory repair lease; `priorRepairLease` reads it before a second fix lane claims a PR.
  "repair.lease_posted",
  PARKED_PR_REMEDY_LEDGER_STEP, // W1-T13405: standDownHoldRemedied/openEscalationRelease/takeParkedPrRemedy; boundParkedPrRemedyRows carries the newest row per outcome and key.
  "pr.opened",
  "pr.open_refused", // W1-T17685: the next identical refusal is compared with it; rotated away, the task is rebuilt unchanged.
  "pr.open_satisfied_by_main", // the backlog gardener retires the task from it; rotated away, a satisfied task is rebuilt.
  "pr.identity_trailer.started", // W1-T9055: a retried trailer commit on the same head reuses its started row; rotated away, it writes a second.
  "pr.identity_trailered", // W1-T9055: a completed trailer commit is never repeated for the same head.
  "pr.identity_trailer.refused", // W1-T19149: a hold is re-recorded only when its kind changes; rotated away, it repeats.
  "pr.stuck", // W1-T5900: runSweep dedupes a stalled stage across passes and rotation.
  "pr.stuck.resolved", // Retain its resolution so rotation cannot resolve the same stage again.
  // W1-T2594: provider-diverse reviewer routing resolves this row by exact task + PR + head.
  // Rotating it away would make an unchanged head route differently after maintenance.
  "pr.head_provider",
  // W1-T15447: withheldEvaluatorsForInput (sweep.ts) joins the latest withheld attempt to this row by review_attempt_id;
  // its sticky_exclude_providers keeps an unhonoured exclusion off the W1-T13945 withhold ladder.
  "sweep.post_review.attempt",
  // W1-T2425: `seedCountFromCircuitBreak` (status.ts) reads this row's `freshCount` for the
  // baseline a restarted process cannot carry; archived away, a rotation un-trips a tripped breaker.
  "dispatch.circuit_broken",
  "dispatch.circuit_broken.escalated",
  "dispatch.circuit_broken.verified", // W1-T4678 dedup survives rotation.
  // W1-T4691: `rmd release`'s row, read as forward progress by `seedCountFromCircuitBreak` and
  // `dispatchStreakTally` (status.ts); rotated away, the breaker re-seeds as halted.
  "dispatch.breaker_released",
  "dispatch.breaker_judged", // W1-T7742: a judge's continue resets the streak like a release; its rulings dedup.
  "run.freshness_handoff", // W1-T7747: a parked checkpoint's resume receipt (daemon.ts pendingWorkerBoundaryHandoffs).
  "implement.checkpoint_dropped", // Retain the resolution too, so rotation cannot revive a dropped handoff receipt.
  // W1-T8676: pendingWorkerBoundaryHandoffs (daemon.ts) re-pends the receipt a worker-error verdict consumed from
  // this row; rotated away while that receipt stayed, the receipt would read consumed again.
  "implement.checkpoint_kept",
  "implement.refused_head_kept", // refusedBuildToReopen (refused-build-head.ts): the finished branch a corrected record reopens.
  // W1-T8676: independentFailureLatch (status.ts) reads it as the release's receipt; rotated away, it is re-written.
  "dispatch.independent_block_released",
  // W1-T2910: status.ts derives an independent-failure block from this row; rotated away, the failed subtree
  // is re-dispatched.
  "dispatch.blocked_independent",
  // W1-T3978: the implement refusal and its one-time re-offer marker; together they stop a restart retry loop.
  "implement.harness_commit_refused",
  "dispatch.harness_commit_retry",
  // W1-T3758: lifetime pressure subtracts capacity refusals and dedups infra-only markers
  // (taskAttributableLifetimeDispatches, routeAdaptiveLifetimePressure).
  "daemon.spawn_infra_blocked",
  "dispatch.lifetime_pressure.infra_only",
  "dispatch.cost_of_delay.fallback", // W1-T4064: dispatchValueContextForSelection dedups on the last of
  "dispatch.cost_of_delay.ready", // these two; rotated away, a restart re-logs the same fallback.
  // W1-T7814: these observations calibrate the memory governor's dispatch floor.
  "dispatch_memory_observed",
  // W1-T316: `escalateLifetimeCapExceeded`'s (run-task.ts) dedup marker.
  "dispatch.lifetime_capped.escalated",
  // W1-T215: `escalateCrashLoop`'s (run-task.ts) dedup marker; dropping it re-opens an issue every boot.
  "daemon.crashloop.escalated",
  // W1-T18045: `createSharedRunFailureWatch`'s dedup marker; dropping it repeats the notice for an error already reported.
  "daemon.shared_run_failure.escalated",
  // W1-T11421: the crash sentinel learns clean lifetimes and finds open incidents from these.
  "daemon.crash.abnormal_exit",
  "daemon.clean_exit.observed",
  "daemon.crashloop.cleared",
  // …and DAEMON_CLEAN_EXIT_STEPS (daemon.ts): archived, the next boot judges a clean end a crash.
  "daemon.summary",
  "daemon.stop",
  "daemon.stop_drain.completed",
  "daemon.freshness_exit",
  "daemon.freshness_decision", // restartCycleRow joins the decision and material-change time across lifetimes.
  "daemon_selfrestart_for_freshness",
  "daemon.admission_held",
  "daemon.sweep_light.held", // reportStuckStage reads fleet holds; archived rows cover older stage evidence.
  "daemon.detached_action_abandoned", // restartCycleRow uses the bounded age after admission cancellation removes the wait row.
  "daemon.blocked_on_loaded_code", // W1-T15462: restartCycleRow sums its intervals into blocked_on_loaded_code_ms.
  "daemon.restart_cycle",
  // W1-T14547: restartCycleRow marks a handed-off cycle by these and times it to the successor's first tick.
  "daemon.handoff_yielded",
  "daemon.standby_promoted",
  "daemon.boot_phases",
  "daemon.freshness_drain.completed",
  "daemon.memory_exit",
  "daemon.memory_drain.completed",
  "daemon.signal_exit",
  // W1-T15427: stoppedCycleRow reads how a signal stop's drain went from these.
  "daemon.signal_drain.started",
  "daemon.signal_drain.completed",
  "daemon.headroom_reserve.escalated",
  // W1-T12440: `buildHeadroomRecoveryCandidates` (lib/headroom-recovery.ts) skips escalations retired here.
  "daemon.headroom_reserve.retired",
  // `escalateHeadroomParkCeiling` (run-task.ts) dedups on this against the newest `daemon.headroom`.
  "daemon.headroom.park_ceiling.escalated",
  // …and the row that ENDS a blind stretch, which that dedup compares against.
  "daemon.headroom",
  // W1-T372: `escalateQuotaExhaustion`'s (run-task.ts) per-bucket dedup marker.
  "daemon.quota_exhausted.escalated",
  // W1-T13690: `deliverQuotaExhaustionLate`'s marker; dropping it re-sends the late notice after a restart.
  "daemon.quota_exhausted.delivered_late",
  // W1-T1082: `escalateDiskHeadroomBreach`'s (run-task.ts) episode dedup marker.
  "daemon.disk_headroom.escalated",
  // W1-T3368: `lastLedgerCompactionFiredAtMs` (run-task.ts) feeds the compaction throttle; rotated away,
  // compaction re-fires every tick. Outcome rows ("ledger_compaction.ran" etc.) decide nothing.
  "ledger_compaction.fired",
  // W1-T2988: `escalateRetroPublicationFailure`'s (retro.ts) episode dedup marker.
  "retro.publication.escalated",
  "dispatch.starvation.escalated",
  // `escalateStarvationCleared`'s (run-task.ts) boundary, read with "dispatch.starvation.escalated".
  "dispatch.starvation.cleared",
  "verdict",
  "verdict.merged",
  PR_TERMINAL_STEP, // W1-T5318: pruneCarriedRows' terminal fact, and runPrTerminalReconcile's live dedup
  "correction.provenance",
  // W1-T11445: cadence derives start-to-start intervals from completed light-pass pairs.
  "sweep.pass",
  SWEEP_OPEN_PRS_STEP,
  SWEEP_MERGED_PRS_STEP, // W1-T20684: pruneCarriedRows' merge fact for a pull request whose pr.terminal row has left
  "sweep.summary",
  "sweep.disposed",
  "sweep.repeat_escalated",
  "sweep.merge_probe", // W1-T9578: exact head/main conflict evidence selects the regeneration route.
  "sweep.conflict_regenerated", // W1-T9578: retain the once-per-(head, main) attempt receipt.
  "sweep.coverage_ledger_cancel.claimed", // W1-T17017: the sweep's once-per-head coverage-ledger-cancellation remedy claim.
  "sweep.coverage_shard_rerun.claimed", // W1-T17009: the sweep's once-per-head cancelled-coverage-shard rerun claim.
  // W1-T4351: sweep.ts's `decideBaseRed` reads these, lest a red main read as the PR's own.
  "main.health.observed",
  "sweep.base_red.stood_down",
  "sweep.base_red.refresh",
  "sweep.base_fixed.refresh", // baseRedHistoryFromLedger and refreshRecordsFromLedger read prior refreshes.
  "sweep.contract_amended.refresh", // A failed narrative-adoption attempt remains a decision input after rotation.
  "sweep.head_contract_refresh.attempted", // An interrupted intent refuses a repeat refresh across rotation.
  "refresh.clearance", // refusedRefreshClearancesFromLedger memoizes refusal evidence across passes.
  "sweep.base_red.refresh_admission", // W1-T9595: the light pass replays its held heads; pacing reads its cohort.
  "sweep.ratchet_judge.decided", // W1-T9962: the armed re-judge's once-per-(head, main tip) memo reads it back.
  "sweep.ci_timeout_refresh.attempted",
  "sweep.ci_timeout_refresh.outcome",
  "sweep.ci_timeout_refresh.escalated",
  "sweep.own_task_record.refresh", // W1-T9232: the sweep's once-per-PR refresh bound reads it back.
  "review.reviewer.skipped", // W1-T9232: ownTaskRecordMissingRow reads the cause row for the PR's head.
  "sweep.actions_incident_hold",
  "sweep.actions_incident_hold.escalated",
  "sweep.base_reproduction", // W1-T5528: sweep.ts's probe cache and prior reproduced verdict
  "main.rule_checks.observed", // W1-T7848: mainLatestRunFromLedger folds it into main's reading; lost, an inherited rule red reads green.
  "sweep.fold_debt_pull.ingested", // W1-T7853: foldDebtRunIdsFromLedger dedups on it; lost, CI fold debt is pulled and landed again.
  "sweep.fold_debt_pull.dropped", // W1-T7853: the same dedup for a run whose PR closed unmerged or merged at a later head.
  "sweep.reviewer_freshness_probe", // W1-T5771: freshnessBackoff's held re-probe backoff; lost, it resets
  "sweep.capped_host_gap_rereview", // W1-T7837: releases the delivered-review key; demand alone never spends an admitted attempt.
  "sweep.review_host_gap_rereview", // W1-T7850: same demand release for a refused POST, not completed review work.
  "sweep.fix.checkout_claim_declined",
  "sweep.fix.checkout_refused", // A checkout refusal confirms the handed-off repair reached its own checkout.
  "sweep.fix.dispatch_failed",
  "sweep.fix.prepare_timing", // The scanner fold reads the latest preparation owner across rotation.
  "fix.strike_refunded", // W1-T5528: `fixLedgerRowsForHead` drops each refunded strike by this row
  "escalation.issue_opened",
  "escalation.deduped", // An observation after a snooze brings the escalation back to Now.
  // The primary-shadow channel and board acknowledge only the selection delivered to this issue.
  "primary_shadow.issue_published",
  // W1-T3166/W1-T3167: whether the judge ran and what it demoted; the re-judge rung must not re-ask.
  "escalation.judged",
  // W1-T8868: the stale re-judge pass skips settled states; the attempt row is where an undo starts.
  "escalation.rejudged",
  "escalation.auto_resolve_attempted",
  // W1-T15393: operatorVerdictEvidence (sweep.ts) reads the fleet's answer and refuses a second at one head.
  "unstick.answered",
  // W1-T15408: sweepEscalationTriage (run-task.ts) skips an issue whose auto-resolve already started (by url).
  "escalation.auto_resolve_started",
  // W1-T15408: pendingAutoResolveHandoffs (escalate.ts) owes a refused undo handoff until this posts.
  "escalation.auto_resolve_handed_off",
  // W1-T15408: pendingAutoResolveHandoffs (escalate.ts) posts a retried undo comment only once.
  "escalation.auto_resolve_handoff_commented",
  // W1-T3212: the only record of the ruling judge's decisions, needed to measure its calibration.
  "ruling.judged",
  // W1-T3188: `isSettled` (verify-human-judge.ts) reads these to avoid re-judging every pass.
  "verify_human.judged",
  "escalation.demoted",
  // impl-FL: daemon.ts dedups announced reset strings by this exact name; dotted children inherit nothing.
  "daemon.usage_reset_unrecognised",
  // impl-EV: ops.ts's `priorReconciledAlertFeedbackIds` dedups closed alert-feedback entries.
  "ops.feedback_reconciled",
  // W1-T16429: the same reader; without it an archived recapture reads as still retired.
  "ops.feedback_recaptured",
  "ops.alert_escalation_retired",
  "ops.alert_poll",
  "ops.alert_inbox",
  "inbox.drafted",
  "inbox.draft_cache_missing",
  // 2026-11-29: scripts/fleet-heartbeat.sh reads only the live file, for batch age and the recall sum.
  "inbox.draft_batch",
  "inbox.draft_shortlist_recall",
  // 2026-12-04: the beat reads the newest 100 draft accounts for attempts, redrafts and cost.
  "inbox.draft_account",
  // 2026-12-03: the beat names the newest non-batch draft outcome: idle, deferred or stalled.
  "inbox.draft_batch.skipped",
  "inbox.draft_batch.deferred",
  "inbox.draft_rung.error",
  "ratify.approved",
  "ratify.approve_refused", // `rmd approve --each` tells the ids already answered from those to try again (W1-T18376).
  "approve.error", // The fleet lane tells a refused draft from another failure by it (W1-T18636).
  "approve.id_materialized", // The saved improvement filing receipt recovers the actual task identities from this row.
  "ratify.reframed",
  // W1-T2604: inbox.ts's `declinedReasonInLedger` reads this, the decline's one receipt.
  "panel.proposal_declined",
  // W1-T3407: the restore half; one latest-wins pass reads both, so losing either inverts the answer.
  "panel.proposal_restored",
  "fix.dispatch",
  "fix.remedy_path_execution", // The daily component observer joins invocation receipts to later repair work.
  "fix.retrigger",
  "fix.review",
  // W1-T1110: sweep.ts's `fixRungStalledWithoutNewHead` reads "fix.ci_not_green"/"fix.resolved" beside
  // "fix.review". W1-T1211: `runIsAwaitingExternal` (run-task.ts) reads "run.awaiting_external", or a
  // waiting run reads as working and freezes its fix rung.
  "run.awaiting_external",
  "fix.ci_not_green",
  // W1-T3868: sweep.ts reads this refusal to release the unchanged-head claim.
  "fix.commit_refused",
  // W1-T4207: `lastCommitRefusalPromptLines` (run-task.ts) reads its `subtype` to name the last refused paths.
  "fix.done",
  "fix.learnings_shadow",
  "fix.learnings_outcome",
  "fix.ci_wait_handoff", // A settled check resumes this round across a daemon restart or ledger rotation.
  "fix.live_round_resumed", // The sweep uses this row to end the round's CI wait.
  "fix.self_check", // W1-T14136: what a fix round's pre-push review left uncleared, kept for the after-deploy measure.
  "fix.progress_judged", // the sweep labels each judged PR from its newest judgement; rotated away, the label reverts to the stale strike ratio.
  "fix.stall_remedy", // W1-T12710: the remedies a stalled criterion had; the operator is asked once.
  "fix.progress_reused", // fixSeedRead distinguishes reused judgment metadata from an owning worker rung.
  "fix.progress_rerun", // W1-T12711: the once-per-head rerun and its red mark a harness claim refuted at that head.
  "fix.needs_design", // W1-T5532: preserve the explicit hand-off for the next fix-lane decision.
  "run_child.settled", // fixSeedRead ends unreadable-PR stand-downs only after their child settles.
  "run_child.boot_settlement", // The boot backlog's settlement counts stay live for the next sweep (W1-T15838).
  "fix.contract_hold", // The sweep compares the actual refused head contract with the approved amendment.
  "fix.scope_amendment", // W1-T5534: runFixRung and lookupIdentity resume pending amendments after rotation.
  "fix.resolved",
  "fix.exhausted", // W1-T5966: with fix.done/resolved, status.ts FIX_LANE_TERMINAL_STEPS ends a fix.dispatch
  "fix.stood_down", // round on these; lost, a finished round reads in flight. autonomy.ts strikeCount reads
  "fix.superseded", // fix.exhausted beside fix.resolved, and a fix.stood_down's issue_url as human evidence.
  "fix.superseded_unknown",
  "fix.spawn_abandoned",
  "sweep.fix.error", // the same round's crashed-spawn outcome, with its cost.
  "fix.base_refreshed", // ci-friction-gardener prices a round by it (CI_FRICTION_LEDGER_STEPS).
  "sweep.check_requeued", // W1-T5935: requeuedCheckKeysFromLedger (sweep.ts) bounds one requeue per head and check.
  "sweep.check_requeue.deferred", // W1-T5920: voids a spent key in that same fold.
  "fix.flake_requeue_failed", // W1-T20112: checksFailedAgainAfterRerun; forgotten, a request that failed reads as a re-run.
  "sweep.ci_gate_reaggregated", // W1-T5958: reaggregatedCiGateKeysFromLedger, once per head and sibling run.
  "main.run_gap.dispatched", // mainRunGapHistoryFromLedger: lost, a gap commit's workflows dispatch again.
  "main.repair.bisecting", // W1-T7760 mainBisectionFromLedger: lost, a probe in flight is dispatched a second time.
  "main.repair.probe_concluded", // W1-T7760 mainBisectionFromLedger: lost, a concluded probe is re-run and the bisection restarts.
  "main.repair.proof_pending", // W1-T15292: a restarted comparison reuses this announcement instead of writing it again.
  "main.repair.fix_opened", // W1-T8575 mainRepairPrUrlsFromLedger (sweep.ts): lost, a red-main repair PR is held for the red it repairs.
  "main.repair.located", // W1-T8042 mainRepairRedsFromLedger (sweep.ts): lost, a red shared across PRs opens a second record.
  "main.repair.resolved", // W1-T8042 same fold: lost, a repaired red's record reads open and absorbs a new red.
  "main.repair.inherited", // W1-T8042 same fold and mainRepairRecordsFromLedger: lost, the shared red is handed over again.
  // mainRepairRecordsFromLedger reconstructs the repair lane's decisions from the live ledger.
  "main.repair.fix_dispatched", // Lost: the lane forgets an attempt and its dispatching daemon.
  "main.repair.fix_refused", // Lost: a completed or lost fix run reads as still in flight.
  "main.repair.progress_judged", // Lost: the lane judges the same ended attempt again.
  "main.repair.rerouted", // W1-T15292: retain the first-parent failure and both local outcomes behind the fixture repair.
  "main.repair.revert_opened", // Lost: the lane can open a second revert for the same offending merge.
  "main.repair.revert_refused", // Lost: the lane retries a revert that was already refused.
  "main.repair.revert_unreadable", // Lost: the lane forgets how often it could not read a revert's merge base.
  "main.repair.revert_withheld", // Lost: the lane retries a revert whose culprit could not be proven.
  "refusal_amendment.drafted", // noPrVerdictRowsFromLedger: lost, a settled no_pr refusal is re-drafted.
  "sre.governor", // governorTiersFromLedger: lost, a stopped runbook re-pauses and re-pages; on change only.
  "sweep.plan_repair", // planRepairHistoryFromLedger: the per-head repair and once-per-PR stale-base key.
  "plan_repair.dispatch", // priorPlanRepairStrikesFromLedger: lost, the plan-repair strike budget resets.
  "sweep.missing_task_trailer_repaired", // priorActionsFromLedger: one body edit per PR, head and task.
  "sweep.codeql_blocker.dispatch", // codeqlBlockerDispatched: one CodeQL repair per PR, head and alert.
  "sweep.fix_deferred_review_in_flight", // W1-T15005 codeqlBlockerDispatched, fixAttemptYieldedToReview: lost, a deferred fix stays deduped.
  // W1-T1095: `fixRebaseAlreadySpent` (run-task.ts) enforces at most one rebase per blocked PR.
  "fix.rebased",
  // W1-T2436: `priorPrerequisitePrFor` (run-task.ts) folds these, or a second prerequisite PR opens.
  "fix.prerequisite_opened",
  "fix.prerequisite_dispatch_failed", // completed no-PR attempts are reused at unchanged repair inputs.
  // W1-T3309: `previousInstrumentEntanglementFromLedger` (run-task.ts) compares fix rounds' paths across
  // head_sha; rotated away, an unmoved dispatch repeats.
  "fix.instrument_entangled",
  "dep-review.decided",
  "dispatch", // W1-T9818: dependency holds read owned-build dispatches as proposal progress.
  // W1-T2705: `depReviewOutcomeFor` (run-task.ts) dedups a submitted migration per PR and head.
  "dep-review.migrate.completed",
  "review.posted",
  // W1-T10221: hostGapRereviewFacts joins library-owned refusals through this unique
  // per-review carrier. Dropping it makes a completed admitted attempt look unfinished.
  "review.provider_provenance",
  // W1-T11149: sustainedReviewJudgeConcurrency (sweep.ts) seeds the provider bound from these rows.
  "review.reviewer",
  "sweep.repeat_review_held", // W1-T18830: names the failure whose repair had its turn; without it the repeat waits again.
  "sweep.repeat_review_hold_ended", // W1-T18830: closes the row above.
  "sweep.review_requeued", // W1-T9970: sweep and review read this per-head image request after rotation.
  "review.skipped_stale_reviewer_code", // W1-T3691: preserve the daemon's freshness restart history across boots.
  // status.ts's plan-only credit refusal reads it once rotation stops carrying a merged PR's review rows.
  PLAN_ONLY_REVIEW_MARKER_STEP,
  "review.post_refused",
  "review.post_failed", // the sweep asks whether a capped hold's own post failed
  "review.capped_pass_held", // W1-T16614: a settled capped hold must not reopen its claim after rotation.
  "review.dispatch_hold_held", // W1-T17940: the retry wait counts these rows, so a rotation must not reset it.
  // review.ts and sweep.ts need these receipts to settle claims retained by review.pending_posted.
  "review.stood_down",
  "review.replay_input",
  "review.skipped_closed_lifecycle",
  "review.run_threw", // W1-T15804: a review that threw after its claim; settles that claim, so a rotation must not reopen it
  REVIEW_LANE_ABORTED_STEP, // W1-T18989: sweep and board end the review claim and its fix wait.
  "review.in_process_reclaimed", // W1-T18989: REVIEW_IN_PROCESS_RECLAIMED_STEP settles the reclaimed review on both readers.
  "review.cannot_evaluate_escalated",
  "review.promise_source_retry", // postReviewStatusGuarded retries once per head; rotation must not reset the retry.
  // W1-T913: `lastPendingReviewStatusFromLedger` (review.ts) reads it for dedup and the staleness clock.
  "review.pending_posted",
  // W1-T12047: W1-T11930 counts a repeated review-claim takeover per input in this row; a later reader needs it.
  "review.claim_repeated",
  // PR-13355: the stalled-stage backstop (sweep.ts) reads it; a review refusing at a head is no live owner.
  "review.semantic_setup_refused",
  "review.task_metadata_recovered",
  // W1-T13380: the sweep retries a reviewer start failure once and holds a repeated one (sweep.ts reviewStartFailures).
  "review.semantic_incomplete",
  // PR-21708: record-only judges write shadow-named withheld verdicts (W1-T15438); runReview counts their
  // duration-tail stops to widen the next bound.
  "shadow.review.semantic_incomplete",
  // PR-21708: the record-only run receipt (review-record.ts REVIEW_RECORDED_STEP), which alone tells apart
  // unmarked judge rows from comparison shadows.
  "review.recorded",
  REVIEW_PROVIDER_SEED_STEP,
  // reviewerDurationTail fits stops and a record-only judge's shadow-named calls and stops too (reviewer-duration-tail.ts).
  "review.reviewer.tail_stopped",
  "shadow.review.reviewer",
  "shadow.review.reviewer.tail_stopped",
  "review.ran_from_healed_tree",
  // W1-T1017: W1-T322's advisory floor line, read by the operator deciding W1-T323's blocking flip.
  "review.unwired_advisory",
  "automerge.capped_override_granted",
  // W1-T2244: the override record. `panel.escalation_marked_handled` stays out: nothing to calibrate on.
  RISK_OVERRIDE_RECORDED_STEP,
  "daemon.boot",
  "daemon.boot_held",
  // fixSeedRead needs the empty boot census and later ownership/uncertainty rows.
  "run_child.adoption_pass",
  "run_child.adopted",
  "run_child.adoption_unreadable",
  "run_child.adoption_misidentified",
  // impl-DF: the idle reason tally a human reads; emitted only on change.
  "daemon.idle_reasons",
  // W1-T4939: `rmd status` sums these scarce rows over 24 hours.
  "lane.idle_summary",
  "sweep.post_fix_redriven",
  "sweep.stale_red_redrive.released",
  "sweep.strike_ladder.refreshed",
  "sweep.strike_ladder.requeued",
  "sweep.strike_ladder.digest_opened",
  "sweep.strike_ladder.digest_appended",
  "sweep.strike_ladder.held", // W1-T5635: a conflict hold at this main tip counts as already refreshed
  "sweep.plan_round.pushed",
  "sweep.plan_round.refused",
  // W1-T15388: round economics count this as a plan round's spawn evidence.
  "sweep.plan_round.worker",
  // W1-T970/W1-T5403: sweep.ts's `riskRefused` set and `handedOffHeadAwaitingJudgment` read these.
  "risk_judge.escalated",
  "risk_judge.decision",
  "risk_judge.recorded",
  "risk_judge.stop_outcome",
  "risk_judge.stop_checked", // W1-T19073: a labelled stop is not checked again
  "risk_stop.drop_asked", // W1-T19179: the machine-filing judge withdraws the tasks these name
  "risk_stop.overdue", // W1-T19179: named once per head
  // W1-T186: `priorActionsFromLedger` counts these to enforce ABSENT_REPUSH_CAP.
  "sweep.absent_repush",
  // `escalatePostReviewStall` (run-task.ts) episode key; archived, it pages every sweep tick.
  "sweep.post_review.stalled.escalated",
  // `detectPostReviewStall` counts `.failed` and resets on `.done`; rotation must not reset its streak.
  "sweep.post_review.done",
  "sweep.post_review.failed",
  // Exact-input delay joins retain the per-step bound; missing source receipts remain unmeasured.
  "sweep.review_eligible",
  "sweep.review_admitted",
  "sweep.update_head_confirmed",
  // W1-T393: retro.ts's `mutationGateLifetime` folds this into the lifetime record.
  "mutation.ratchet_verdict",
  // W1-T435: sweep.ts's `operatorVerdictEvidence` quotes steering notes into the next fix dispatch.
  "operator_feedback",
  // W1-T470: `injectCoverageImprovementTask`'s dedup marker, read from the ledger union.
  "coverage.improvement.filed",
  // W1-T2862: the source-size follow-up consumer dedups filings by this signature.
  "source_size.followup.filed",
  // W1-T949: the reservation-refusal record per id-filing lane; a human reads it, so the
  // derived-from-consumers test never sees these.
  "triage.id_reservation_failed",
  "plan.id_reservation_failed",
  "approve.id_reservation_failed",
  // W1-T1029: `latestManualCompletion` (status.ts) reads hand-execution credit from this row.
  "manual.completed",
  // W1-T1000002: review.ts's `automergeHoldFromLedger` reads both, last wins, not sha-bound.
  "automerge.hold_engaged",
  "automerge.hold_released",
  // W1-T15461: review.ts's `fixHoldFromLedger` reads the per-PR fix hold the same way.
  "fix.hold_engaged",
  "fix.hold_released",
  // W1-T1215: attribution for arms merged behind a refused verdict. W1-T16859: unreadable-guard receipts.
  "automerge.armed",
  "automerge.direct_merge_updated", // W1-T17015: OWN_FILES_REFRESH_BOUND's count; see OPEN_PR_RECEIPT_STEPS (ledger-carry.ts).
  "automerge.plan_pr_mergeability_settled", // The plan arm learns its p90 wait from these samples after rotation.
  "automerge.clean_status_direct_merge", // W1-T17015: a merge that settles W1-T17010's own-file hold.
  OWN_FILES_LAP_STEP, // W1-T17010: the settled-lap sample the own-file hold's expiry reads.
  "automerge.arm_skipped",
  "automerge.arm_failed",
  "automerge.shared_commits_refused",
  // W1-T968: `priorArmOnHead` (run-task.ts) reads a same-head withdrawal as superseding the arm.
  "automerge.disarmed",
  // W1-T1212: run-task.ts derives `updatedForWorkflow` from this row's `stale_workflow`.
  "sweep.update_branch.updated",
  // W1-T1015: reviewOrphansFor joins the update row to the reviewed old head. Its W1-T5949 siblings are kept
  // as evidence that an update ran; only `.updated` suppresses an orphan.
  "sweep.update_branch.attempted",
  "sweep.update_branch.pending_guard",
  "sweep.update_branch.conflict",
  "sweep.update_branch.error",
  "sweep.update_branch.head-moved",
  "sweep.update_branch.up-to-date",
  // W1-T5903: runSweep writes one skipped_queue row per PR and head.
  "sweep.update_branch.skipped_queue",
  // W1-T14315: the slot found its PR merged, closed or moved; evidence that no update ran.
  "sweep.update_branch.skipped_not_open",
  // W1-T7735: the refresh value test reads these back: rulings spent once per head, skips written once,
  // requests consumed once, outcomes weighting the benefit.
  "sweep.refresh.decided",
  "sweep.refresh.outcome",
  "sweep.refresh.requested",
  // W1-T1235: `latestGhRateLimitRefusalsFromLedger` (run-task.ts) reads the newest per bucket for
  // `rmd status`; GitHub's resets outlast the render window.
  "automerge.rate_limit_refused",
  // W1-T2558: cost-anomaly.ts's `alreadyLedgeredCostAnomalyRunIds` dedups flagged runs
  // (docs/forensics/ledger.md#decision_relevant_ledger_steps).
  "cost.anomaly",
  // W1-T3879: follow-up-policy-v1 folds these after restart, or reminders re-arm.
  FOLLOW_UP_CANDIDATE_STEP,
  FOLLOW_UP_STATE_STEP,
  FOLLOW_UP_CONTROL_STEP,
  FOLLOW_UP_RECEIPT_STEP,
  FOLLOW_UP_POLICY_STEP,
  HUMAN_HANDOFF_LEDGER_STEP,
  CONTEXT_ITEM_LEDGER_STEP,
  CONTEXT_REVOKED_LEDGER_STEP,
  CONTEXT_DELETED_LEDGER_STEP,
  EMERGENCY_STOP_ISSUED_LEDGER_STEP,
  EMERGENCY_STOP_CLEARED_LEDGER_STEP,
  OPERATOR_PREFERENCE_PROPOSED_LEDGER_STEP,
  OPERATOR_PREFERENCE_EVENT_LEDGER_STEP,
  // W1-T12114: `rmd pr-owner-recover` (stale-fix-dispatch-recovery-apply.ts) reads both back.
  "pr_owner.recovery_authorized",
  "pr_owner.recovery_receipt",
  "review.finding_routed", // Next-action ownership and follow-up harvest.
  "review.finding", // W1-T5019: verifiedReviewFindingsForFix (run-task.ts) feeds repair prompts.
  // W1-T14448: createPlanTaskMover (plan-task-move-janitor.ts) seeds its awaited step PR from the newest
  // janitor_step row; stand-down and plan.move.step rows say why no step runs. Literals avoid an import cycle.
  "plan.move.janitor_step",
  "plan.move.stand_down",
  "plan.move.step",
  "plan_move.stalled", // The mover uses these receipts to suppress duplicate stall reports.
  // W1-T14536: PLAN_TASK_MOVE_IN_FLIGHT_STEP (daemon.ts) names an unsettled tick's phase and age.
  "plan.move.tick_in_flight",
  // buildGather reports why absent-record checks were inactive, including after a retro marker advances.
  "followup.record_check_unavailable",
  // W1-T8621: steps read back from the live file through a constant. Without its row, each reader named here acts again.
  "worker.state", // findStalledWorkers: a quiet run's stall is never seen. Kept as each run's newest row (ledger-carry.ts).
  "worker.stalled", // findStalledWorkers: the same quiet episode is escalated again.
  "pr.open_stale_proof_amendment", // commentOnlyStaleProofCandidates: a checked proof correction is never proposed.
  "sre.runbook", // runMatchingRunbook and the SRE governor: a failed runbook runs again and its record is forgotten.
  "sweep.owned_conflict.ownership_escalated", // runSweep: the same head's unclear branch owner is escalated again.
  "sweep.owned_conflict.escalated", // runSweep: a conflict that waits on an operator gets another round.
  "sweep.owned_conflict.round", // runSweep: a failed conflict round is repeated without the fix progress judge.
  "sweep.fix.seed_orphaned", // fixSeedSettlementAt: a settled fix seed reads as live, so its head gets no fix.
  "sweep.task_hold_comment", // startTaskHoldReads: a lifted hold's comment stays up.
  "review.withheld_exhausted", // reviewWithheldExhaustedRecorded: the same head and input is escalated again.
  "review.status_restored", // restorableDeliveredVerdict: a verdict restored once is restored again.
  "review.plan_lint_retry", // planLintRetrySpent: a spent retry is chosen again.
  "dep-review.refused_ask.retired", // runSweep: a retired ask is looked up and closed again.
  "fix.pin_request", // pinRequestRefusedBefore: a refused request is put to the filing judge again.
  "verify_human.release_escalated", // releaseEscalatedKeys: a release already sent to a person is judged again.
  "flake_incident.main_inherited", // mainInheritedHintReader: a hint that main is red is dropped unanswered.
  // The answers to those hints: a hint kept without its answer would be answered again on every rotation.
  "main.health.inherited_hint_covered",
  "main.health.inherited_hint_resolved",
  "main.health.inherited_hint_confirmed",
  "daemon.crashloop.updated", // runDaemonCrashSentinel: a status comment that failed to post is never retried.
  "dispatch.claim_stall.escalated", // the daemon's boot arms the page's close from this row.
  "escalation.answered_by_link", // presence.ts: replyLatenciesMs learns how long an answer takes.
  "panel.escalation_replied", // presence.ts: the same reader, for an answer given in the console.
  "account.credit_state", // lastRecordedCreditState: an unchanged state is recorded as a new change.
  "wipetest.pair", // runWipeTestPair: the order of a hand-run pair's two arms starts over.
  // KEEP THE W1-T964 TRIO LAST: test/ledger-rotation.test.ts anchors its mutation check on those three lines
  // followed by `]);`, and needs them EXACTLY once.
  // W1-T964: `mineFollowups` (retro.ts) matches harvest marks to source entries. All three land together:
  // source without marks re-mints, marks without source lose. Falsifier: test/followup-rotation-idempotency.test.ts.
  "report.followups",
  "followup.harvested",
  "followup.deduped",
]);

/** W1-T19707: the only retained steps a rotation may drop by age once the live file is full, each with why losing a row
 * loosens nothing. Every other retained step stays, a new one from its first day: a dropped hold, strike or spent limit
 * reads as permission. OBSERVED 2026-12-27 12:07Z: 3,080 rows of every step went by age alone. */
export const AGE_SHED_LEDGER_STEPS: ReadonlyMap<string, string> = new Map([
  ["implement.preopen_gate", "its readers take the archives as well as the live file"],
  ["review.unwired_advisory", "an advisory line a person reads; no code decides from it"],
  ["daemon.freshness_decision", "restartCycleRow measures a restart from it; the host watchdog reads only the newest one, and without it waits less, never longer"],
  ["daemon.boot_phases", "restartCycleRow measures a restart from it; a missing row leaves the figure empty"],
  ["inbox.draft_account", "the heartbeat counts draft cost from it; it starts and stops no draft"],
  ["inbox.draft_shortlist_recall", "the heartbeat measures a shadow shortlist from it; it changes no draft"],
  ["automerge.plan_pr_mergeability_settled", "old GitHub settle-time samples are historical; recent samples teach the plan arm"],
]);

/** W1-T2244: one operator override of a risk-judge escalation. VERDICT and CONFIDENCE are copied at write
 *  time, so the row stays self-contained after the escalation rotates away. */
export interface RiskOverrideRecord {
  taskId: string;
  issueUrl: string;
  headSha: string;
  verdict: "low" | "high";
  confidence: number;
  disposition: RiskOverrideDisposition;
  reasonClass: RiskOverrideReasonClass;
  reason?: string;
}

/** Last valid override for the caller's headSha wins (W1-T2244); unknown dispositions and reason classes are
 * skipped. Display only. Falsifier: test/risk-override-reader-refusals.test.ts. */
export function riskOverrideFromLedger(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  headSha: string,
): RiskOverrideRecord | undefined {
  let found: RiskOverrideRecord | undefined;
  for (const line of lines) {
    if (line.step !== RISK_OVERRIDE_RECORDED_STEP || line.task_id !== taskId) continue;
    if (typeof line.head_sha !== "string" || line.head_sha !== headSha) continue;
    if (line.verdict !== "low" && line.verdict !== "high") continue;
    if (typeof line.confidence !== "number") continue;
    if (typeof line.issue_url !== "string") continue;
    if (typeof line.disposition !== "string" || !(RISK_OVERRIDE_DISPOSITIONS as readonly string[]).includes(line.disposition)) continue;
    if (typeof line.reason_class !== "string" || !(RISK_OVERRIDE_REASON_CLASSES as readonly string[]).includes(line.reason_class)) continue;
    found = {
      taskId,
      issueUrl: line.issue_url,
      headSha: line.head_sha,
      verdict: line.verdict,
      confidence: line.confidence,
      disposition: line.disposition as RiskOverrideDisposition,
      reasonClass: line.reason_class as RiskOverrideReasonClass,
      ...(typeof line.reason === "string" ? { reason: line.reason } : {}),
    };
  }
  return found;
}

/** Steps matched by PREFIX, so a future `deploy.*` step (deployer.ts) is covered automatically. */
const HEALTH_RELEVANT_LEDGER_STEP_PREFIXES: readonly string[] = ["deploy."];

/** Completed and held boots and any `deploy.*` step share the health retention window. */
function isHealthOrDeployStep(step: string): boolean {
  return step === "daemon.boot" || step === "daemon.boot_held" || HEALTH_RELEVANT_LEDGER_STEP_PREFIXES.some((prefix) => step.startsWith(prefix));
}

/** W1-T19726: when the rows of a carried step leave the live log; undefined when no rule but the newest-N cap ends them. */
export function retainedStepEnd(step: string): CarriedStepEnd | undefined {
  return carriedStepEnd(step, (s) => s === RISK_RECORDED_STEP || AGE_SHED_LEDGER_STEPS.has(s) || isHealthOrDeployStep(s) || (isRenderRelevantStep(s) && !isModelAttributionStep(s)));
}

/** How far back a health-bounded step survives rotation: well beyond deployer.ts's 45s health window, while
 *  bounding a restart storm's boot rows. */
export const HEALTH_STEP_RETENTION_WINDOW_MS = 15 * 60 * 1000;

const OPS_CATALOG_HOLD_STEP = "dispatch.ops_catalog_held";
/** Each surviving boot run keeps its newest row of these steps. */
const BOOT_LIFETIME_EVIDENCE_STEPS: ReadonlySet<string> = new Set([
  "daemon.memory", "daemon.memory_policy", "github.budget.configured", OPS_CATALOG_HOLD_STEP,
]);

/**
 * Rows retained for per-model attribution (W1-T3080: `served_model`/`routed_model`), not daemon decisions,
 * so `implement.done` stays outside {@link DECISION_RELEVANT_LEDGER_STEPS}.
 */
export const MODEL_ATTRIBUTION_LEDGER_STEPS: ReadonlySet<string> = new Set(["implement.done"]);

/** Keep all worker measurements for each retained run start, including retries and resumptions. */
export const RETRO_COMPLETION_LEDGER_STEPS: ReadonlySet<string> = new Set(["recon.done", "implement.done", "implement.resumed"]);
const RUN_START_LEDGER_STEP = "run.start";

function isModelAttributionStep(step: string): boolean {
  return MODEL_ATTRIBUTION_LEDGER_STEPS.has(step);
}

/** Recency-bounded console history, never decisions. Falsifier: test/ledger-render-retention.test.ts
 * (docs/forensics/ledger.md#render_relevant_ledger_steps). */
export const RENDER_RELEVANT_LEDGER_STEPS: ReadonlySet<string> = new Set([
  "daemon.headroom",
  "console.kick_refused",
  "console.kick_dispatched",
  // W1-T282: LANE_START_STEPS (status.ts). The window matches `deriveRunState`'s 30-minute liveness bound.
  // `run.start` and `plan.start` are deliberately absent.
  "daemon.start",
  "drain.start",
  "retro.start",
  "serve.start",
  "triage.start",
  // The governor's "cannot read usage" signals, exact names because membership is `Set.has`. A blind
  // governor idles the fleet; `degraded` re-fires every tick. Protected for an unmerged consumer.
  "daemon.headroom.degraded",
  "daemon.headroom.unavailable",
  // W1-T329: dispatch-deferring governors' heartbeats, so a human can see why the fleet looks idle.
  "daemon.cost_governor",
  "daemon.queue_governor",
  // W1-T333: history of console writes to the daily-cost-ceiling override; policy.ts reads current state.
  "console.ceiling_override_written",
  // W1-T1237: doctor.ts's `judgeSweepLiveness` derives two faults from this PAIR.
  "sweep.pass",
  "sweep.summary",
  // W1-T3080: union-retention-census reads this set; MODEL_ATTRIBUTION_LEDGER_STEPS governs rotation.
  "implement.done",
]);

/** True for any step in {@link RENDER_RELEVANT_LEDGER_STEPS}. */
function isRenderRelevantStep(step: string): boolean {
  return RENDER_RELEVANT_LEDGER_STEPS.has(step);
}

/** Render-step retention window, matching account-usage.ts's `USAGE_CACHE_MAX_AGE_MS` (30 minutes). Restated,
 *  not imported: account-usage.ts already depends on this module. */
export const RENDER_STEP_RETENTION_WINDOW_MS = 30 * 60 * 1000;

// ── CONSOLE WRITE AUDIT: the daily-cost-ceiling override (W1-T333), one line per write ─────────

/** The step for a console write to the daily-cost-ceiling override; render-relevant, not deciding. */
export const CEILING_OVERRIDE_WRITTEN_STEP = "console.ceiling_override_written";

/** Audit who/from/to and the resulting effective ceiling. appendLedger stamps when as ts;
 * a caller-supplied timestamp could drift from the actual write. */
export interface DailyCostCeilingOverrideAudit {
  runId: string;
  taskId: string;
  /** Who performed the write — an operator identity/session label, never blank. */
  who: string;
  fromUsd: number;
  toUsd: number;
  /** policy.ts resolveDailyCostCeiling after writing; record independently of toUsd so a refused
   * override stays visible as a mismatch rather than an assumed success. */
  effectiveUsd: number;
}

/** Ledger one console write to the daily cost ceiling override. The console write control (not built by
 *  W1-T333) must call this alongside policy.ts's `writeDailyCostCeilingOverride`. */
export function appendDailyCostCeilingOverrideAudit(ledgerPath: string, audit: DailyCostCeilingOverrideAudit): void {
  appendLedger(ledgerPath, {
    run_id: audit.runId,
    task_id: audit.taskId,
    step: CEILING_OVERRIDE_WRITTEN_STEP,
    who: audit.who,
    from_usd: audit.fromUsd,
    to_usd: audit.toUsd,
    effective_usd: audit.effectiveUsd,
  });
}

/** Keep newest-N per decision step (sweep.disposed and health steps have their own bounds). Uncapped, every
 * append re-rotates (docs/forensics/ledger.md#max_retained_lines_per_step). */
export const MAX_RETAINED_LINES_PER_STEP = 200;

/** W1-T15427: a stopped restart cycle (`kind` not `freshness`) takes its own quota, never evicting a freshness
 *  sample the restart bounds read. A row with no `kind` is a freshness cycle. */
const STOPPED_CYCLE_QUOTA_KEY = "daemon.restart_cycle#stopped";
const PER_MODEL_QUOTA_STEPS: ReadonlySet<string> = new Set(["review.reviewer", "review.reviewer.tail_stopped", // reviewerDurationTail fits
  "shadow.review.reviewer", "shadow.review.reviewer.tail_stopped"]); // each model's own latest calls: one quota per routed model
const MODEL_QUOTA_SEPARATOR = "\u0000";
function restartCycleQuotaKey(p: { step?: string; json?: Record<string, unknown> }, recordedRuns: ReadonlySet<unknown> = new Set()): string {
  const step = p.step ?? "";
  const judged = p.json?.record_only === true || recordedRuns.has(p.json?.run_id); // a comparison shadow's rows never evict
  if (PER_MODEL_QUOTA_STEPS.has(step) && typeof p.json?.routed_model === "string") return step + MODEL_QUOTA_SEPARATOR + p.json.routed_model +
    (step.startsWith("shadow.") && judged ? MODEL_QUOTA_SEPARATOR + "judged" : ""); // a record-only judge's: separate quotas
  return step === "daemon.restart_cycle" && p.json?.kind !== undefined && p.json.kind !== "freshness"
    ? STOPPED_CYCLE_QUOTA_KEY : step;
}

export const REVIEW_POSTED_RETAINED_ROWS = 140; // W1-T5517 PRIMARY CONTROL: 200 x the 70% of rows newest for their task
export const SWEEP_DISPOSED_RECENT_WINDOW_MS = 24 * 3_600_000; // W1-T5517: every sweep.disposed row inside it carries
export const SWEEP_DISPOSED_STANDING_WINDOW_MS = 7 * 24 * 3_600_000; // W1-T5517: dueRepairFilings' default window
const LEDGER_SHED_TARGET_SHARE = 0.9; // a full file is cut to this share of its limit, so the next append does not refill it
export const LEDGER_CORE_SHED_SHARE = 0.9; // W1-T5517: droppable history is cut to this share of the fixed ceiling
export const LEDGER_CORE_TARGET_SHARE = 0.8; // of the largest limit a rotation allows; LEDGER_SHED_TARGET_SHARE of it is the alarm's
const SWEEP_REPAIR_DISPOSITIONS: ReadonlySet<unknown> = new Set(["blocked-fixable", "blocked-ambiguous", "stale", "conflicted"]);

/** Minimal fs surface {@link ledgerExceedsRotationCeiling} and {@link rotateLedger} need,
 *  injectable so a test proves the ceiling check without ever touching a real file. */
export interface LedgerRotationFsDeps {
  existsSync: (path: string) => boolean;
  statSize: (path: string) => number;
}

const realRotationFs: LedgerRotationFsDeps = {
  existsSync: (path) => existsSync(path),
  statSize: (path) => statSync(path).size,
};

/** True iff `path` exceeds its carried effective ceiling, base `ceilingBytes` (default {@link
 *  LEDGER_ROTATION_CEILING_BYTES}). An absent ledger never "exceeds" anything: nothing to rotate. */
export function ledgerExceedsRotationCeiling(
  path: string,
  ceilingBytes: number = LEDGER_ROTATION_CEILING_BYTES,
  fsDeps: LedgerRotationFsDeps = realRotationFs,
): boolean {
  if (!fsDeps.existsSync(path)) return false;
  const carried = readCarriedPrefix(path);
  const effective = carried?.effectiveCeilingBytes;
  const rate = carried?.rateBytesPerHour;
  const limit = typeof effective === "number" && Number.isSafeInteger(effective) &&
    typeof rate === "number" && Number.isFinite(rate) && rate > 0
    ? Math.min(ceilingBytes * LEDGER_ROTATION_BACKSTOP_MULTIPLIER, Math.max(ceilingBytes, effective))
    : ceilingBytes;
  return fsDeps.statSize(path) > Math.max(limit, protectedCeilingBytes(carried));
}

/** Parsed once; every retention pass tracks identity, so file order is recoverable without re-matching. */
interface ParsedLedgerLine {
  raw: string;
  json?: Record<string, unknown>;
  step?: string;
  /** `Date.parse(json.ts)` when `ts` is a valid ISO string; `undefined` otherwise — a line
   *  with no parseable timestamp is never guessed at (see the health-window/shed passes). */
  tsMs?: number;
}

function parseLedgerLine(raw: string): ParsedLedgerLine {
  try {
    const json = JSON.parse(raw.trim()) as Record<string, unknown>;
    const step = typeof json.step === "string" ? json.step : undefined;
    const tsMs = typeof json.ts === "string" ? Date.parse(json.ts) : NaN;
    return { raw, json, step, tsMs: Number.isFinite(tsMs) ? tsMs : undefined };
  } catch {
    return { raw };
  }
}

function readSyncRange(path: string, start: number, end: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(end - start);
    readSync(fd, buf, 0, end - start, start);
    return buf;
  } finally {
    closeSync(fd);
  }
}

const ROTATION_SEAL_STEP = "ledger.rotation_sealed";
const ROTATION_SEAL_MARK = Buffer.from(`"step":"${ROTATION_SEAL_STEP}"`, "utf8");

/** W1-T5514: seal the replaced inode (`fd`, O_APPEND), then copy every row before the seal from
 *  `from` on into the NEW live `path`, a torn tail newline-terminated (see {@link rotateLedger}). */
function drainReplacedInode(fd: number, from: number, path: string, nowIso: string): void {
  const seal = Buffer.from(rotationRow(ROTATION_SEAL_STEP, { nonce: randomUUID() }, nowIso), "utf8");
  writeSync(fd, seal, 0, seal.length);
  const buf = Buffer.alloc(fstatSync(fd).size - from);
  const view = buf.subarray(0, readSync(fd, buf, 0, buf.length, from));
  const sealAt = view.indexOf(seal);
  let rows = view.subarray(0, sealAt < 0 ? view.length : sealAt);
  if (rows.length > 0 && rows[rows.length - 1] !== 0x0a) {
    console.error(`ledger: rotation drained a torn ${rows.length}-byte tail into ${path}; kept, newline-terminated`);
    rows = Buffer.concat([rows, Buffer.from("\n")]);
  }
  if (rows.length > 0) reappendBehindSeal(path, [rows]);
}

/** W1-T5514: `rows` this appender wrote AFTER a rotation's seal on an inode it already replaced
 *  (`nlink` 0), so its drain never copied them. Before the seal, or no seal yet: the drain has them. */
function rowsBehindRotationSeal(fd: number, rows: Buffer[]): Buffer[] {
  const st = fstatSync(fd);
  if (st.nlink > 0) return [];
  const all = Buffer.alloc(st.size);
  readSync(fd, all, 0, st.size, 0);
  const sealAt = all.indexOf(ROTATION_SEAL_MARK);
  return sealAt < 0 ? [] : rows.filter((row) => all.lastIndexOf(row) > sealAt);
}

function reappendBehindSeal(path: string, rows: Buffer[]): void {
  for (let behind: Buffer[] = [Buffer.concat(rows)]; behind.length > 0; ) {
    const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const live = fstatSync(fd);
      if (!live.isFile() || live.nlink > 1) throw new Error("ledger rotation reappend requires a private regular file");
      writeSync(fd, behind[0]!, 0, behind[0]!.length);
      behind = rowsBehindRotationSeal(fd, behind);
    } finally {
      closeSync(fd);
    }
  }
}

/** The rotation's atomic write (W1-T2899). `beforeRename` returning `false` withdraws the swap (R-1). The
 *  `rotate-tmp` tag keeps ledger-grep.ts's `ledgerRotationEntries` from reading a stage as an archive. */
function writeFileAtomic(path: string, content: string | Buffer, beforeRename?: () => boolean): boolean {
  return writeAtomic(path, content, { beforeRename, tmpTag: "rotate-tmp" });
}

/** The live file read through ONE descriptor, so `size`, `content` and `{dev, ino}` describe the same file;
 *  {@link rotateLedger} checks `identity` before its final rename. */
function readSnapshotWithIdentity(path: string): { size: number; content: string; bytes: Buffer; identity: FileIdentity } {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    const buf = Buffer.alloc(st.size);
    readSync(fd, buf, 0, st.size, 0);
    return { size: st.size, content: buf.toString("utf8"), bytes: buf, identity: { dev: st.dev, ino: st.ino } };
  } finally {
    closeSync(fd);
  }
}

/** Sibling lock serialising {@link rotateLedger} across processes; its name never looks like an archive. */
export function ledgerRotationLockPath(ledgerPath: string): string {
  return `${ledgerPath}.rotate.lock`;
}

/** Sidecar naming the already-archived core the last rotation wrote back as the live prefix
 *  (`{bytes, sha256, rateBytesPerHour, effectiveCeilingBytes}`); only later bytes are archived next. */
export function ledgerCarriedPrefixPath(ledgerPath: string): string {
  return `${ledgerPath}${LEDGER_CARRIED_PREFIX_SUFFIX}`;
}

export function ledgerRetainedStepsPath(ledgerPath: string): string {
  return `${ledgerPath}${LEDGER_RETAINED_STEPS_SUFFIX}`;
}

interface RetainedStepsRecord {
  steps: string[];
  lastFullRotationMs?: number;
  lastDeferral?: { key: string; atMs: number };
}

type RetainedStepsRead = { status: "absent" } | { status: "unreadable" } | { status: "ok"; record: RetainedStepsRecord };

function readRetainedSteps(ledgerPath: string): RetainedStepsRead {
  const path = ledgerRetainedStepsPath(ledgerPath);
  if (!existsSync(path)) return { status: "absent" };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RetainedStepsRecord>;
    if (!isValidRetainedStepsMetadata(raw)) return { status: "unreadable" };
    const last = typeof raw.lastFullRotationMs === "number" && Number.isFinite(raw.lastFullRotationMs) ? raw.lastFullRotationMs : undefined;
    const deferral = raw.lastDeferral && typeof raw.lastDeferral.key === "string" && typeof raw.lastDeferral.atMs === "number" ? raw.lastDeferral : undefined;
    return { status: "ok", record: { steps: raw.steps as string[], lastFullRotationMs: last, lastDeferral: deferral } };
  } catch {
    return { status: "unreadable" };
  }
}

function lastByKey(rows: readonly ParsedLedgerLine[], keyOf: (p: ParsedLedgerLine) => string | undefined): Map<string, ParsedLedgerLine> {
  const last = new Map<string, ParsedLedgerLine>();
  for (const p of rows) {
    const key = keyOf(p);
    if (key !== undefined) last.set(key, p);
  }
  return last;
}

function dropSupersededReviews<T extends ParsedLedgerLine>(rows: T[]): T[] { // W1-T5517: superseded for every live reader
  const newest = lastByKey(rows, (p) => (p.step === "review.posted" && typeof p.json?.task_id === "string" ? p.json.task_id : undefined));
  const input = (j: Record<string, unknown>): string => JSON.stringify([j.pr_url, j.head_sha, j.review_input_digest]);
  return rows.filter((p) => {
    const n = p.step === "review.posted" && typeof p.json?.task_id === "string" ? newest.get(p.json.task_id) : undefined;
    if (n === undefined || n === p || !p.json || !n.json) return true;
    return input(p.json) === input(n.json) // reviewAttemptsForInput counts every row of the newest input
      || p.json.failure_class === "instrument_entangled" // previousInstrumentEntanglementFromLedger reads any head
      || (n.json.state !== "success" && !Array.isArray(n.json.unmet_criteria)); // unmetFromLedger carries claims past it
  });
}

function rowPrNumber(json: Record<string, unknown>): number | undefined {
  if (typeof json.pr_number === "number") return json.pr_number;
  const key = prUrlKey(json.pr_url);
  const n = key === undefined ? NaN : Number(key.slice(key.lastIndexOf("#") + 1));
  return Number.isInteger(n) ? n : undefined;
}

function boundParkedPrRemedyRows(rows: readonly ParsedLedgerLine[], order: readonly ParsedLedgerLine[]): ParsedLedgerLine[] {
  const merged = new Set<number>();
  const closedAt = new Map<number, number>();
  const position = new Map<ParsedLedgerLine, number>();
  for (const [index, p] of order.entries()) {
    position.set(p, index);
    if (!p.json) continue;
    const pr = rowPrNumber(p.json);
    if (pr === undefined) continue;
    if (isMergedLedgerRow(p.json)) merged.add(pr);
    else if (p.step === PR_TERMINAL_STEP) closedAt.set(pr, index);
  }
  const newest = new Map<string, ParsedLedgerLine>();
  for (const p of rows) {
    const j = p.json;
    if (p.step !== PARKED_PR_REMEDY_LEDGER_STEP || !j ||
        (j.outcome !== undefined && j.outcome !== "taken" && j.outcome !== "refused")) continue;
    const pr = rowPrNumber(j);
    if (pr !== undefined && (merged.has(pr) || (position.get(p) ?? Infinity) < (closedAt.get(pr) ?? -1))) continue;
    newest.set(JSON.stringify([j.pr_number, j.head_sha, j.cause, j.remedy,
      j.review_input_digest ?? null, j.outcome === "refused"]), p);
  }
  const keep = new Set(newest.values());
  return rows.filter((p) => p.step !== PARKED_PR_REMEDY_LEDGER_STEP || keep.has(p));
}

function boundSweepRows(rows: readonly ParsedLedgerLine[], nowMs: number): ParsedLedgerLine[] { // W1-T5517: while a reader reads it
  const newestWhere = (has: (j: Record<string, unknown>) => boolean): Map<string, ParsedLedgerLine> =>
    lastByKey(rows, (p) => (p.step === "sweep.disposed" && p.json && has(p.json) ? String(p.json.pr_number) : undefined));
  const newest = [newestWhere(() => true), newestWhere((j) => typeof j.main_tip_sha === "string"), newestWhere((j) => typeof j.blocker === "string")];
  return rows.filter((p) => {
    const j = p.json;
    // W1-T9938: the repeat guard reads this marker off the disposed row, so keep it at any age (PASS 3
    // leaves one per PR).
    if (p.step === "sweep.disposed" && j?.repeat_escalated === true) return true;
    const ageMs = p.tsMs === undefined ? undefined : nowMs - p.tsMs;
    if (p.step !== "sweep.disposed" || !j || ageMs === undefined || ageMs <= SWEEP_DISPOSED_RECENT_WINDOW_MS) return true;
    if (typeof j.keep_head_branch === "string") return true; // keepReversiblyClosedHeads, at any age
    if (ageMs > SWEEP_DISPOSED_STANDING_WINDOW_MS) return false;
    return (j.acted === true && SWEEP_REPAIR_DISPOSITIONS.has(j.disposition)) // dueRepairFilings and the stale close
      || newest.some((byPr) => byPr.get(String(j.pr_number)) === p); // streaks, merge state, base-caused tip, blocker clock
  });
}

/** W1-T15382 — the blocker clock a `sweep.disposed` row records: its class and start, and the SLO clock the sweep judged. */
const recordedClockKey = (row: Record<string, unknown> | undefined): string =>
  JSON.stringify({
    blocker: row?.blocker,
    since: row?.blocker_since,
    sloBlocker: row?.slo_blocker,
    sloSince: row?.slo_blocker_since,
    deadline: row?.slo_deadline_ms,
  });

/** Rotation summarizes whatever blocker the sweep recorded; the sweep's reader narrows to its own classes. */
const isRecordedBlocker = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** W1-T15382: one cleared dwell episode, written by the sweep and retained through rotation, because the
 *  `sweep.disposed` polls it derives from do not survive. */
export const BLOCKER_CLEARED_STEP = "sweep.blocker_cleared";
/** W1-T15382: an episode still open when rotation pruned its polls, carried as one row so it can still end. */
export const BLOCKER_OPEN_STEP = "sweep.blocker_open";

/** One dwell episode: a PR held by one blocker class from `startMs` until `endMs` (absent while it is still open). */
export interface BlockerEpisode<B extends string = string> {
  pr: number;
  blocker: B;
  startMs: number;
  endMs?: number;
  /** What ended it: another blocker's row, the PR's terminal row, or a {@link BLOCKER_CLEARED_STEP} summary. */
  endedBy?: "blocker" | "terminal" | "summary";
  /** The end is a merge's receipt time, not its merge time: a merge row with no `merged_at` (credit backfill's
   *  `verdict.merged`). A later `merged_at` for the PR corrects it; until then it is no dwell sample. */
  endInferred?: true;
}

/** The identity of an episode, shared by a summary row and the episode derived from polls, so neither counts twice. */
export const blockerEpisodeKey = (episode: Pick<BlockerEpisode, "pr" | "blocker" | "startMs">): string =>
  `${episode.pr}\u0000${episode.blocker}\u0000${episode.startMs}`;

const parsedMs = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN);

/** W1-T15382: every PR's dwell episodes. An episode runs from its blocker's first row (`blocker_since`) until
 *  another blocker begins (at THAT blocker's `blocker_since`), a merge (`verdict.merged`) or pr.terminal; a head
 *  change alone does not clear it. {@link BLOCKER_CLEARED_STEP} rows are cleared episodes as written, deduped by
 *  key. `open` holds each PR's running episode. */
export interface BlockerEpisodes<B extends string = string> {
  cleared: Map<string, BlockerEpisode<B>>; open: Map<number, BlockerEpisode<B>>; summarized: Set<string>;
}
const prNumberOfUrl = (prUrl: unknown): number | undefined => {
  const key = prUrlKey(prUrl);
  return key === undefined ? undefined : Number(key.slice(key.lastIndexOf("#") + 1));
};
export function blockerEpisodes<B extends string>(lines: readonly Record<string, unknown>[],
  isBlocker: (value: unknown) => value is B): BlockerEpisodes<B> {
  const cleared = new Map<string, BlockerEpisode<B>>();
  const summarized = new Set<string>();
  const open = new Map<number, BlockerEpisode<B>>();
  const mergeRecordedAt = new Map<number, { endMs: number; inferred: boolean }>();
  // Each PR's real end (a `merged_at` or `closed_at`), read wherever its row sits: the union is not in file order.
  const realEndAt = new Map<number, number>();
  const clear = (pr: number, endMs: number, endedBy: "blocker" | "terminal", inferred = false) => {
    const episode = open.get(pr);
    open.delete(pr);
    if (!episode || !(endMs >= episode.startMs)) return;
    const key = blockerEpisodeKey(episode);
    if (!summarized.has(key)) cleared.set(key, { ...episode, endMs, endedBy, ...(inferred ? { endInferred: true as const } : {}) });
  };
  // The union is not in file order, and an open-episode row stands at its episode's start: read rows in time order.
  const timed: { row: Record<string, unknown>; pr: number; atMs: number }[] = [];
  for (const row of lines) {
    // Carry keys a merge by pr_url, and a merge receipt may carry no pr_number: read the number from the url then.
    const pr = typeof row.pr_number === "number" ? row.pr_number : prNumberOfUrl(row.pr_url);
    if (pr === undefined) continue;
    const atMs = row.step === BLOCKER_OPEN_STEP ? parsedMs(row.blocker_since)
      : row.step === BLOCKER_CLEARED_STEP ? -Infinity : parsedMs(row.ts);
    if (row.step === BLOCKER_CLEARED_STEP || Number.isFinite(atMs)) timed.push({ row, pr, atMs });
  }
  timed.sort((a, b) => a.atMs - b.atMs);
  for (const { row, pr, atMs } of timed) {
    if (row.step === BLOCKER_CLEARED_STEP) {
      const startMs = parsedMs(row.blocker_since);
      const endMs = parsedMs(row.cleared_at);
      if (!isBlocker(row.blocker) || !(endMs >= startMs)) continue;
      const inferred = row.end_inferred === true;
      const episode: BlockerEpisode<B> = { pr, blocker: row.blocker, startMs, endMs, endedBy: "summary",
        ...(inferred ? { endInferred: true as const } : {}) };
      const key = blockerEpisodeKey(episode);
      // A summary with a real end outranks one written from a receipt time, whichever the union reads first.
      if (summarized.has(key) && inferred && cleared.get(key)?.endInferred === undefined) continue;
      summarized.add(key);
      cleared.set(key, episode);
      continue;
    }
    if (row.step === PR_TERMINAL_STEP) {
      const endedAt = parsedMs(row.state === "merged" ? row.merged_at : row.closed_at);
      const real = Number.isFinite(endedAt) && endedAt <= atMs;
      if (real) realEndAt.set(pr, endedAt);
      clear(pr, real ? endedAt : atMs, "terminal", !real);
      mergeRecordedAt.delete(pr);
      continue;
    }
    if (isMergedLedgerRow(row)) {
      // A merge recorded before its pr.terminal (credit backfill's verdict.merged) is already enough for carry to prune
      // the PR's polls, so it ends the episode too; with no merged_at its receipt time is only an inferred end.
      const endedAt = parsedMs(row.merged_at);
      const real = Number.isFinite(endedAt) && endedAt <= atMs;
      if (real) realEndAt.set(pr, endedAt);
      const endMs = real ? endedAt : atMs;
      const prior = mergeRecordedAt.get(pr);
      if (prior === undefined || (prior.inferred && real) || (prior.inferred === !real && endMs < prior.endMs)) {
        mergeRecordedAt.set(pr, { endMs, inferred: !real });
      }
      continue;
    }
    if ((row.step !== "sweep.disposed" && row.step !== BLOCKER_OPEN_STEP) || !isBlocker(row.blocker)) continue;
    const blocker = row.blocker;
    const current = open.get(pr);
    const since = parsedMs(row.blocker_since);
    const startMs = Number.isFinite(since) ? Math.min(atMs, since) : atMs;
    // A carried open episode is keyed by class AND start: a same-class later start is a re-entry, whose earlier
    // end is its own summary row.
    if (current?.blocker === blocker) {
      if (row.step === BLOCKER_OPEN_STEP && startMs > current.startMs) open.set(pr, { pr, blocker, startMs });
      continue;
    }
    // The next blocker began when its own clock says; a later surviving poll is not when the earlier one cleared.
    if (current) clear(pr, startMs >= current.startMs ? startMs : atMs, "blocker");
    open.set(pr, { pr, blocker, startMs });
  }
  for (const [pr, merge] of mergeRecordedAt) {
    if (merge.endMs >= (open.get(pr)?.startMs ?? Infinity)) clear(pr, merge.endMs, "terminal", merge.inferred);
  }
  // A PR's real end corrects a receipt-time one, so the sweep records it over the inferred summary.
  for (const [key, episode] of cleared) {
    const realEndMs = realEndAt.get(episode.pr);
    if (episode.endInferred === undefined || realEndMs === undefined || !(realEndMs >= episode.startMs)) continue;
    const { endInferred: _inferred, ...corrected } = episode;
    cleared.set(key, { ...corrected, endMs: realEndMs, endedBy: "terminal" });
  }
  for (const key of summarized) {
    const episode = cleared.get(key)!;
    if (open.get(episode.pr) !== undefined && blockerEpisodeKey(open.get(episode.pr)!) === key) open.delete(episode.pr);
  }
  return { cleared, open, summarized };
}
export function blockerOpenRow(episode: BlockerEpisode): { step: string } & Record<string, unknown> {
  return { step: BLOCKER_OPEN_STEP, pr_number: episode.pr, blocker: episode.blocker, blocker_since: fixedClock(episode.startMs).iso() };
}
export function blockerClearedRow(episode: BlockerEpisode & { endMs: number }): { step: string } & Record<string, unknown> {
  return {
    step: BLOCKER_CLEARED_STEP, pr_number: episode.pr, blocker: episode.blocker,
    blocker_since: fixedClock(episode.startMs).iso(), cleared_at: fixedClock(episode.endMs).iso(),
    dwell_ms: episode.endMs - episode.startMs,
    ...(episode.endInferred ? { end_inferred: true } : {}),
  };
}

function rotationRow(step: string, fields: Record<string, unknown>, nowIso: string): string {
  return JSON.stringify({ ts: nowIso, run_id: "ledger-rotation", task_id: "_ledger", step, host: hostname(), ...fields }) + "\n";
}

function rowsToRecarry(
  dir: string,
  lastFullRotationMs: number,
  retained: ReadonlySet<string>,
  live: ReadonlySet<string>,
  fs: ArchiveNamingFs,
): { rows: ParsedLedgerLine[]; archives: string[]; torn: Array<{ name: string; reason: string }> } {
  const rows: ParsedLedgerLine[] = [];
  const archives: string[] = [];
  const torn: Array<{ name: string; reason: string }> = [];
  for (const { name, mtimeMs } of archiveMtimes(dir, fs)) {
    if (mtimeMs <= lastFullRotationMs || Date.parse(rotationStampIso(name)!) <= lastFullRotationMs) continue;
    let text: string;
    try {
      const buf = readFileSync(join(dir, name));
      text = (name.endsWith(".gz") ? gunzipSync(buf) : buf).toString("utf8");
    } catch (error) {
      torn.push({ name, reason: String((error as Error)?.message ?? error).slice(0, 120) });
      continue;
    }
    let found = false;
    for (const raw of text.split("\n")) {
      if (raw.trim() === "" || live.has(raw)) continue;
      const parsed = parseLedgerLine(raw);
      if (!parsed.step || !retained.has(parsed.step)) continue;
      rows.push(parsed);
      found = true;
    }
    if (found) archives.push(name);
  }
  rows.sort((a, b) => (a.tsMs ?? 0) - (b.tsMs ?? 0));
  return { rows, archives, torn };
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

interface CarriedPrefix {
  bytes?: unknown;
  sha256?: unknown;
  rateBytesPerHour?: unknown;
  effectiveCeilingBytes?: unknown;
  protectedOverLimit?: unknown;
}

function readCarriedPrefix(ledgerPath: string): CarriedPrefix | null {
  try {
    return JSON.parse(readFileSync(ledgerCarriedPrefixPath(ledgerPath), "utf8")) as CarriedPrefix | null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`ledger: unreadable carried prefix ${ledgerCarriedPrefixPath(ledgerPath)}: ${String(error)}`);
    }
    return null;
  }
}

/** W1-T19707: the limit that leaves a tenth of the file free above rows a rotation may not drop; 0 unless such rows alone filled it. */
function protectedCeilingBytes(carried: CarriedPrefix | null): number {
  const bytes = carried?.bytes;
  return carried?.protectedOverLimit === true && typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0
    ? Math.ceil(bytes / LEDGER_SHED_TARGET_SHARE) : 0;
}

/** Leading bytes already archived; an unknown prefix duplicates the snapshot, never loses a row. */
function archivedPrefixBytes(carried: CarriedPrefix | null, snapshot: Buffer): number | undefined {
  const bytes = carried?.bytes;
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > snapshot.length) return undefined;
  return sha256Hex(snapshot.subarray(0, bytes)) === carried?.sha256 ? bytes : undefined;
}

/** acquireDrainLock's shape and parser, so isHolderStale applies the same checks. */
type LedgerRotationLockInfo = DrainLockInfo;

export function isRotationLockHolderStale(
  held: DrainLockInfo,
  opts: { hostname?: () => string; inContainer?: () => boolean; nowMs?: number; isPidAlive?: (pid: number) => boolean } = {},
): boolean {
  const myHost = (opts.hostname ?? hostname)();
  if (!sameHost(held.host, myHost)) {
    const startedMs = Date.parse(held.startedAt);
    return !Number.isFinite(startedMs) || (opts.nowMs ?? systemClock.now()) - startedMs > LEDGER_ROTATION_SMOOTHING_WINDOW_MS;
  }
  return isHolderStale(held, { isPidAlive: opts.isPidAlive ?? defaultIsPidAlive, hostname: opts.hostname, inContainer: opts.inContainer });
}

/** Take the O_EXCL rotation lock, reclaiming dead holders (reclaimStaleLock). Skip live holders: the append
 * landed and their catch-up folds it in. W1-T4820: judge other-container holders by age, or twin archives
 * result. W1-T13859: `rmd ledger-compact` and the skill-draft expiry reader hold it so no archive moves; per-draft
 * verdict locks share the expiry policy. Falsifiers: test/ledger-rotation-is-locked.test.ts,
 * test/the-status-board-reads-each-ledger-row-once.test.ts (docs/forensics/ledger.md#tryacquirerotationlock). */
export function tryAcquireRotationLock(lockPath: string, runId?: string): (() => void) | null {
  const info: LedgerRotationLockInfo & { run_id?: string; owner?: string } = {
    pid: process.pid, host: hostname(), startedAt: new Date().toISOString(),
    ...(runId === undefined ? {} : { run_id: runId, owner: randomUUID() }),
  };
  const raw = JSON.stringify(info);
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, raw);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const result = reclaimStaleLock(lockPath, {
        parseHolder: parseDrainLockInfo,
        isStale: (held) => isRotationLockHolderStale(held),
      });
      if (result.outcome === "live") return null;
      // "missing" | "reclaimed" | "lost" → retry the atomic create from the top.
    }
  }
  return () => {
    // A reclaimed holder may still unwind later. Release only the lock acquired above.
    reclaimStaleLock(lockPath, { parseHolder: (bytes) => bytes, isStale: (bytes) => bytes === raw, onReclaim: () => {} });
  };
}

function datedArchivePath(path: string, now: Date): string {
  const base = basename(path).replace(/\.ndjson$/, "");
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return join(dirname(path), `${base}.${stamp}.ndjson`);
}

/** Heal archive names against each file's own mtime (W1-T4100): a future-named archive (2026-09-23) beat every
 * later write for newest-by-name readers. Each archive heals to its own mtime, never promoted to newest, with
 * collisions nudged. Returns the newest safe stamp so the new archive sorts no earlier.
 * Falsifier: test/the-ledger-rotates-at-a-steady-pace.test.ts. */
function reconcileArchiveStamps(dir: string, fs: ArchiveNamingFs): number | undefined {
  let maxSafeMs: number | undefined;
  for (const { name, mtimeMs } of archiveMtimes(dir, fs)) {
    const nameMs = Date.parse(rotationStampIso(name)!);
    if (!Number.isFinite(nameMs)) continue;
    let safeMs = nameMs;
    if (nameMs > mtimeMs) {
      const renamed = renameArchiveTo(join(dir, name), name, mtimeMs, fs);
      // A failed rename leaves the old (unsafe) name on disk; a nudged one lands a little later.
      safeMs = renamed === undefined ? nameMs : Date.parse(rotationStampIso(basename(renamed))!);
    }
    if (maxSafeMs === undefined || safeMs > maxSafeMs) maxSafeMs = safeMs;
  }
  return maxSafeMs;
}

/** Archive-shaped entries in `dir` with their OS mtimes; best-effort, so it never fails a rotation. */
function archiveMtimes(dir: string, fs: ArchiveNamingFs): Array<{ name: string; mtimeMs: number }> {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return []; // state dir unreadable — nothing to reconcile or pace against, same as no archives
  }
  const out: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (rotationStampIso(name) === undefined) continue; // only real archive-shaped names count
    try {
      out.push({ name, mtimeMs: fs.mtimeMs(join(dir, name)) });
    } catch {
      continue; // gone since the readdir — nothing to heal, count or pace against
    }
  }
  return out;
}

/** Rename an archive to the name `stampMs` encodes, keeping its gzip/plain form. A taken name is nudged a
 *  millisecond, since `renameSync` would replace that file. A failure returns `undefined`, never throws. */
function renameArchiveTo(fullPath: string, currentName: string, stampMs: number, fs: ArchiveNamingFs): string | undefined {
  const ext = currentName.endsWith(".gz") ? ".ndjson.gz" : ".ndjson";
  const nameAt = (ms: number): string => `ledger.${fixedClock(ms).iso().replace(/[:.]/g, "-")}${ext}`;
  let ms = Math.floor(stampMs);
  if (nameAt(ms) === currentName) return fullPath; // already safe under its own name
  while (existsSync(join(dirname(fullPath), nameAt(ms)))) ms++;
  const target = join(dirname(fullPath), nameAt(ms));
  try {
    fs.renameSync(fullPath, target);
    return target;
  } catch {
    return undefined; // best-effort — a failed rename must never fail the rotation that triggered it
  }
}

/** Check the new archive against its own mtime (W1-T4100), since the naming clock caused the incident;
 * lastArchiveMs keeps the healed name monotonic. */
function healIfAheadOfOwnMtime(archivePath: string, lastArchiveMs: number | undefined, fs: ArchiveNamingFs): string {
  let mtimeMs: number;
  try {
    mtimeMs = fs.mtimeMs(archivePath);
  } catch {
    return archivePath; // can't stat the archive just written — leave its name exactly as it is
  }
  const name = basename(archivePath);
  const iso = rotationStampIso(name);
  const nameMs = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(nameMs) || nameMs <= mtimeMs) return archivePath; // not ahead — leave it
  // FLOOR, never round: mtimeMs is sub-millisecond and a stamp is not, so a rounded-UP ms could
  // still land a fraction of a millisecond ahead of the real mtime it was meant to cap at.
  let safeMs = Math.floor(mtimeMs);
  if (lastArchiveMs !== undefined && safeMs <= lastArchiveMs) safeMs = lastArchiveMs + 1;
  return renameArchiveTo(archivePath, name, safeMs, fs) ?? archivePath;
}

/** Minimal fs surface {@link writeArchive} needs for compression, injectable so a test can force
 *  compression to fail — proving the fallback below — without monkey-patching `node:zlib`. */
export interface LedgerArchiveFsDeps {
  gzipSync: (buf: Buffer) => Buffer;
  /** W1-T4100: the archive-naming and pacing reads, each defaulting to node:fs, so every
   *  best-effort arm of {@link archiveMtimes}/{@link renameArchiveTo} is provable. */
  readdirSync?: (dir: string) => string[];
  mtimeMs?: (path: string) => number;
  renameSync?: (from: string, to: string) => void;
}

type ArchiveNamingFs = Required<LedgerArchiveFsDeps>;

const realArchiveFs: ArchiveNamingFs = {
  gzipSync: (buf) => gzipSync(buf),
  readdirSync: (dir) => readdirSync(dir),
  mtimeMs: (path) => statSync(path).mtimeMs,
  renameSync: (from, to) => renameSync(from, to),
};

/** Compress rotation snapshots (W1-T2482). On failure archive plain: relocated, never deleted.
 * Falsifier: test/rotation-compresses-what-the-reader-already-decompresses.test.ts. */
function writeArchive(plainArchivePath: string, snapshot: string, fsDeps: LedgerArchiveFsDeps): string {
  try {
    const compressed = fsDeps.gzipSync(Buffer.from(snapshot, "utf8"));
    const gzipPath = `${plainArchivePath}.gz`;
    writeFileAtomic(gzipPath, compressed);
    return gzipPath;
  } catch (err) {
    console.error(
      `ledger: rotation compression failed for ${plainArchivePath}, archiving plain (${(err as Error)?.message ?? String(err)})`,
    );
    writeFileAtomic(plainArchivePath, snapshot);
    return plainArchivePath;
  }
}

/** What one {@link rotateLedger} call did. */
export interface LedgerRotationResult {
  /** False when the ledger was absent or already at/under the ceiling — nothing to do. */
  rotated: boolean;
  /** Dated archive of pre-rotation lines past the carried prefix ({@link ledgerCarriedPrefixPath}), set when
   *  rotated with a non-empty delta. `.ndjson.gz`, or `.ndjson` if compression failed ({@link writeArchive}). */
  archivePath?: string;
  /** Lines relocated to the archive because they were neither decision-relevant nor parseable. */
  archivedLineCount?: number;
  /** Lines retained live: decision, model-attribution, in-window health/render, and post-snapshot appends. */
  retainedLineCount?: number;
  deferredMissingSteps?: string[];
  recarriedLineCount?: number;
}

/**
 * Roll, but keep a decision tail (W1-T209). Archive the bytes past the carried prefix (relocated, never
 * deleted), then rewrite the live path with only decision-relevant lines; dropping one makes rotation
 * worthless. A no-op when the ledger is absent or under `ceilingBytes`.
 *
 * Two rotators (R-1), falsified by test/ledger-rotation-is-locked.test.ts:
 *   1. {@link tryAcquireRotationLock} serialises rotation, taken before the snapshot.
 *   2. A rotator meeting a live holder returns `{ rotated: false }`; the holder's catch-up covers its append.
 *   3. The ceiling is re-checked under the lock, or a queued rotator re-archives the shrunk file.
 *   4. The rename is withdrawn if `dev`+`ino` show the live path is no longer the snapshotted inode.
 *
 * Concurrent appenders (W1-T5514): an fd held across the rename seals the old inode and drains rows before
 * the seal; an appender landing after it re-appends. No row is lost or doubled.
 * See docs/forensics/ledger.md#rotateledger.
 */
// W1-T3237: compact archives without losing unique history; never delete them for retention. Uncompacted,
// the pile OOM-killed retro (W1-T3229). Archives are not cumulative, so deleting one destroys data.
// Compaction is an operator act, never a rotation side effect, as it would block the append path.
/** What one compaction did, in terms a caller can assert on rather than infer from bytes. */
export interface LedgerCompactionResult {
  /** Rotations read and replaced. */
  sourceCount: number;
  /** DISTINCT rows written — the set that must be identical to the union of the sources. */
  rowsWritten: number;
  /** Duplicate lines collapsed. The reclaim is exactly this many rows' worth. */
  duplicatesCollapsed: number;
  /** The NEWEST compacted archive's filename, whose stamp is the newest row it carries — see below. */
  archiveName: string;
  /** Every archive written, one per UTC day of the rows' ts, oldest first. */
  archiveNames: string[];
}

/**
 * The name a compacted archive must take. ITS STAMP IS THE NEWEST ROW IT CARRIES: `rotationBeforeWindow`
 * (lib/ledger-union.ts) skips files stamped before a window, so an oldest-row stamp would lose newer rows.
 * The format mirrors `rotationStampIso`'s parser, or every windowed union ignores the file.
 */
export function compactedArchiveName(newestTs: string): string {
  // toISOString() already ends in Z; appending another would break rotationStampIso.
  return `ledger.${fixedClock(Date.parse(newestTs)).iso().replace(/[:.]/g, "-")}.ndjson.gz`;
}

/**
 * Compact rotations into deduped archives, one per UTC day, preserving every distinct row. Pure over injected
 * I/O so its falsifier asserts row-set equality, since a size check passes on truncation. Memory holds the
 * distinct rows of `sources`, so the caller bounds it by choosing a window.
 */
export function compactRotations(
  sources: readonly string[],
  io: {
    readRows: (path: string) => string[];
    write: (name: string, body: string) => void;
    remove?: (path: string) => void;
    clock?: Clock;
  },
): LedgerCompactionResult {
  const seen = new Set<string>();
  const rows: string[] = [];
  let read = 0;
  for (const path of sources) {
    for (const raw of io.readRows(path)) {
      const line = raw.trim();
      if (!line) continue;
      read += 1;
      if (seen.has(line)) continue;
      seen.add(line);
      rows.push(line);
    }
  }
  if (rows.length === 0) {
    return { sourceCount: sources.length, rowsWritten: 0, duplicatesCollapsed: 0, archiveName: "", archiveNames: [] };
  }
  // Ordered by each row's own ts; an unparseable one sorts last rather than being dropped.
  const tsOf = (line: string): number => {
    const m = /"ts":"([^"]+)"/.exec(line);
    const parsed = m ? Date.parse(m[1]) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  };
  rows.sort((a, b) => tsOf(a) - tsOf(b));
  const clock = io.clock ?? systemClock;
  const nowMs = clock.now();
  // One archive per UTC day, so window reads open only what they need. A future-stamped row joins today
  // (a future name is immune to time windows); an undated row joins the newest day.
  const byDay = new Map<string, { rows: string[]; newestMs: number }>();
  const undated: string[] = [];
  for (const line of rows) {
    const ts = tsOf(line);
    if (!Number.isFinite(ts)) {
      undated.push(line);
      continue;
    }
    const capped = Math.min(ts, nowMs);
    const day = fixedClock(capped).iso().slice(0, 10);
    const bucket = byDay.get(day) ?? { rows: [], newestMs: capped };
    bucket.rows.push(line);
    bucket.newestMs = Math.max(bucket.newestMs, capped);
    byDay.set(day, bucket);
  }
  const days = [...byDay.values()];
  if (days.length === 0) days.push({ rows: [], newestMs: nowMs });
  days[days.length - 1]!.rows.push(...undated);
  const archiveNames = days.map((d) => compactedArchiveName(fixedClock(d.newestMs).iso()));
  days.forEach((d, i) => io.write(archiveNames[i]!, d.rows.join("\n") + "\n"));
  const archiveName = archiveNames[archiveNames.length - 1]!;
  // Remove sources only after every replacement is written: a crash then costs a duplicate, not history.
  // Never remove a file just written, since an output often takes a source's own name.
  const written = new Set(archiveNames);
  for (const path of sources) {
    if (written.has(basename(path))) continue;
    io.remove?.(path);
  }
  return { sourceCount: sources.length, rowsWritten: rows.length, duplicatesCollapsed: read - rows.length, archiveName, archiveNames };
}

/** W1-T4100 smoothing check: real time since the newest archive on disk, independent of the caller's `now`.
 *  The backstop is checked first, so an outgrown live file is never held back. */
function ledgerRotationDue(sizeBytes: number, ceilingBytes: number, dir: string, fs: ArchiveNamingFs, windowMs: number): boolean {
  if (sizeBytes > ceilingBytes * LEDGER_ROTATION_BACKSTOP_MULTIPLIER) return true;
  // Zero disables pacing, including when an archive's mtime is ahead of the real clock.
  if (windowMs === 0) return true;
  // The file mtime, not the name's stamp, which cannot always be trusted.
  const mtimes = archiveMtimes(dir, fs).map((a) => a.mtimeMs);
  if (mtimes.length === 0) return true; // no prior rotation to smooth against
  return systemClock.now() - mtimes.reduce((a, b) => Math.max(a, b)) >= windowMs;
}

export function rotateLedger(
  path: string,
  opts: {
    ceilingBytes?: number;
    fsDeps?: LedgerRotationFsDeps;
    now?: () => Date;
    archiveFsDeps?: LedgerArchiveFsDeps;
    /** Cadence window, default {@link LEDGER_ROTATION_SMOOTHING_WINDOW_MS}; 0 rotates on every crossing. */
    smoothingWindowMs?: number;
    retainedSteps?: ReadonlySet<string>;
    /** Test seam (W1-T5514): runs with the new live file staged, immediately before the rename. */
    beforeRename?: () => void;
  } = {},
): LedgerRotationResult {
  const ceilingBytes = opts.ceilingBytes ?? LEDGER_ROTATION_CEILING_BYTES;
  const windowMs = opts.smoothingWindowMs ?? LEDGER_ROTATION_SMOOTHING_WINDOW_MS;
  const fsDeps = opts.fsDeps ?? realRotationFs;
  const archiveFsDeps: ArchiveNamingFs = { ...realArchiveFs, ...opts.archiveFsDeps };
  if (!ledgerExceedsRotationCeiling(path, ceilingBytes, fsDeps)) return { rotated: false };
  // W1-T4100: pace bursts; see LEDGER_ROTATION_SMOOTHING_WINDOW_MS and LEDGER_ROTATION_BACKSTOP_MULTIPLIER.
  if (!ledgerRotationDue(fsDeps.statSize(path), ceilingBytes, dirname(path), archiveFsDeps, windowMs)) return { rotated: false };

  const release = tryAcquireRotationLock(ledgerRotationLockPath(path));
  if (release === null) return { rotated: false }; // a live rotator holds it — its catch-up covers us
  try {
    // Re-check under the lock: the holder we queued behind may have just rotated.
    if (!ledgerExceedsRotationCeiling(path, ceilingBytes, fsDeps)) return { rotated: false };
    if (!ledgerRotationDue(fsDeps.statSize(path), ceilingBytes, dirname(path), archiveFsDeps, windowMs)) return { rotated: false };
    const own = opts.retainedSteps ?? DECISION_RELEVANT_LEDGER_STEPS;
    const shared = readRetainedSteps(path);
    const record = shared.status === "ok" ? shared.record : undefined;
    const missing = (record?.steps ?? []).filter((step) => !own.has(step) && !RETIRED_LEDGER_STEPS.has(step)).sort();
    const retiredNamed = (record?.steps ?? []).filter((step) => !own.has(step) && RETIRED_LEDGER_STEPS.has(step)).sort();
    const skipRecarry = missing.length === 0 && retiredNamed.length > 0;
    if (missing.length > 0 && fsDeps.statSize(path) <= ceilingBytes * LEDGER_ROTATION_BACKSTOP_MULTIPLIER) {
      deferStaleRotation(path, record!, missing, opts.now);
      return { rotated: false, deferredMissingSteps: missing };
    }
    const result = rotateLedgerLocked(path, ceilingBytes, archiveFsDeps, opts.now, {
      retained: new Set([...own, ...(record?.steps ?? [])]),
      current: missing.length === 0 && !skipRecarry,
      record,
      unreadable: shared.status === "unreadable",
    }, opts.beforeRename);
    if (result.rotated) {
      const steps = [...new Set([...own, ...(record?.steps ?? [])])].filter((step) => !RETIRED_LEDGER_STEPS.has(step) || own.has(step)).sort();
      const lastFullRotationMs = missing.length === 0 ? systemClock.now() : record?.lastFullRotationMs;
      writeFileAtomic(ledgerRetainedStepsPath(path), JSON.stringify({ steps, lastFullRotationMs, lastDeferral: record?.lastDeferral }));
      if (skipRecarry) {
        appendFileSync(path, rotationRow("ledger.recarry_skipped", { retired_steps: retiredNamed, last_full_rotation_ms: record?.lastFullRotationMs ?? null },
          opts.now ? opts.now().toISOString() : systemClock.iso()));
      }
    }
    return result;
  } finally {
    release();
  }
}

function deferStaleRotation(path: string, record: RetainedStepsRecord, missing: string[], now: (() => Date) | undefined): void {
  const key = missing.join(",");
  const nowMs = systemClock.now();
  const last = record.lastDeferral;
  if (last && last.key === key && nowMs - last.atMs < LEDGER_ROTATION_SMOOTHING_WINDOW_MS) return;
  appendFileSync(path, rotationRow("ledger.rotation_deferred", { missing_steps: missing }, now ? now().toISOString() : systemClock.iso()));
  writeFileAtomic(ledgerRetainedStepsPath(path), JSON.stringify({ ...record, lastDeferral: { key, atMs: nowMs } }));
}

interface RotationRetention {
  retained: ReadonlySet<string>;
  current: boolean;
  record: RetainedStepsRecord | undefined;
  unreadable: boolean;
}

/** The rotation proper — runs ONLY with the rotation lock held (see {@link rotateLedger}). */
function rotateLedgerLocked(
  path: string,
  fixedCeilingBytes: number,
  archiveFsDeps: ArchiveNamingFs,
  now: (() => Date) | undefined,
  retention: RotationRetention,
  beforeRename?: () => void,
): LedgerRotationResult {
  const { size: size0, content: snapshot, bytes: snapshotBytes, identity: snapshotIdentity } = readSnapshotWithIdentity(path);
  const lastFull = retention.current ? retention.record?.lastFullRotationMs : undefined;
  const recarry =
    lastFull === undefined
      ? { rows: [] as ParsedLedgerLine[], archives: [] as string[], torn: [] as Array<{ name: string; reason: string }> }
      : rowsToRecarry(dirname(path), lastFull, retention.retained, new Set(snapshot.split("\n")), archiveFsDeps);

  // W1-T4100: heal on-disk names that ran ahead of their write time; the newest safe stamp is the
  // floor this rotation's own name must clear.
  const dir = dirname(path);
  const previous = readCarriedPrefix(path);
  const prefixBytes = archivedPrefixBytes(previous, snapshotBytes);
  const mtimes = archiveMtimes(dir, archiveFsDeps).map((a) => a.mtimeMs);
  const elapsedMs = mtimes.length > 0 ? systemClock.now() - mtimes.reduce((a, b) => Math.max(a, b)) : 0;
  // A sub-minute burst extrapolates to an hourly rate that pins the ceiling at the backstop: skip it.
  const sample = prefixBytes !== undefined && elapsedMs >= LEDGER_ROTATION_MIN_RATE_SAMPLE_MS
    ? (size0 - prefixBytes) * 3_600_000 / elapsedMs : 0;
  const priorRate = previous?.rateBytesPerHour;
  const keptRate = typeof priorRate === "number" && Number.isFinite(priorRate) && priorRate > 0 ? priorRate : undefined;
  // W1-T17992: with no sample the last measured rate stands; read as zero, the shed below cut decision rows by age.
  const rateBytesPerHour = sample > 0 && Number.isFinite(sample)
    ? keptRate === undefined ? sample : keptRate / 2 + sample / 2
    : keptRate ?? 0;
  const lastArchiveMs = reconcileArchiveStamps(dir, archiveFsDeps);
  let requestedMs = now ? now().getTime() : systemClock.now();
  if (lastArchiveMs !== undefined && requestedMs <= lastArchiveMs) requestedMs = lastArchiveMs + 1;
  // DELTA ARCHIVING: the carried prefix is already archived, so only what follows it is archived; an empty
  // delta writes no archive.
  const delta = snapshotBytes.subarray(prefixBytes ?? 0);
  const plainArchivePath = datedArchivePath(path, new Date(requestedMs));
  // The landed archive's own mtime is the clock `now` cannot corrupt (see healIfAheadOfOwnMtime).
  const archivePath =
    delta.length > 0
      ? healIfAheadOfOwnMtime(writeArchive(plainArchivePath, delta.toString("utf8"), archiveFsDeps), lastArchiveMs, archiveFsDeps)
      : undefined;

  // One clock read, shared by the window filter and the shed pointer.
  const nowDate = now?.() ?? new Date();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  let archivedLineCount = 0;

  // Parsed once, in file order; passes track lines by object identity.
  const originalOrder: ParsedLedgerLine[] = [
    ...recarry.rows,
    ...snapshot
      .split("\n")
      .filter((raw) => raw.trim() !== "")
      .map(parseLedgerLine),
  ];

  // ── PASS 1: keep decision, model-attribution, health and render candidates (W1-T275). ──────────
  let candidates: ParsedLedgerLine[] = [];
  for (const parsed of originalOrder) {
    if (
      parsed.step && parsed.step !== OPS_CATALOG_HOLD_STEP &&
      // A pick without a measured wait must not evict one from the bounded restart history.
      (parsed.step !== DISPATCH_PICK_SCORED_STEP ||
        (parsed.tsMs !== undefined && isDispatchPickWait(parsed.json?.ready_wait_ms))) &&
      (retention.retained.has(parsed.step) ||
        isChildAdmissionYield(parsed) ||
        RETRO_COMPLETION_LEDGER_STEPS.has(parsed.step) ||
        isModelAttributionStep(parsed.step) ||
        isHealthOrDeployStep(parsed.step) ||
        isRenderRelevantStep(parsed.step))
    ) {
      candidates.push(parsed);
    } else {
      archivedLineCount++;
    }
  }

  // ── PASS 2: health and render heartbeats keep only their own window; an unparseable `ts` is kept. ──
  // W1-T3755: also keep the newest daemon.boot, or readLatestBootSha reads a long-lived daemon as STALE
  // (2026-09-18), and unfinished restart cycles' boot boundaries. Do not widen
  // HEALTH_STEP_RETENTION_WINDOW_MS instead. Falsifier: test/the-newest-boot-row-outlives-the-health-window.test.ts.
  const newestBootLine = candidates.reduce<ParsedLedgerLine | undefined>(
    (best, p) =>
      p.step === "daemon.boot" && p.tsMs !== undefined && (best?.tsMs === undefined || p.tsMs > best.tsMs) ? p : best,
    undefined,
  );
  // Keep an unfinished cycle's starting and preceding boots until daemon.restart_cycle records the start.
  const recordedCycleStarts = new Set(originalOrder.filter((p) => p.step === "daemon.restart_cycle")
    .map((p) => Date.parse(String(p.json?.started_at ?? ""))).filter(Number.isFinite));
  const restartBoundaryBoots = new Set<ParsedLedgerLine>();
  const byTime = originalOrder.filter((p) => p.tsMs !== undefined).sort((a, b) => a.tsMs! - b.tsMs!);
  let precedingBoot: ParsedLedgerLine | undefined;
  let precedingExit: ParsedLedgerLine | undefined;
  for (const p of byTime) {
    if (["daemon.freshness_exit", "daemon.memory_exit", "daemon.signal_exit", "daemon.stop"].includes(p.step ?? "")) precedingExit = p;
    if (p.step !== "daemon.boot") continue;
    if (precedingExit?.step === "daemon.freshness_exit" && !recordedCycleStarts.has(p.tsMs!)) {
      restartBoundaryBoots.add(p);
      if (precedingBoot) restartBoundaryBoots.add(precedingBoot);
    }
    precedingBoot = p;
  }

  candidates = candidates.filter((p) => {
    if (!p.step) return true;
    if (RETRO_COMPLETION_LEDGER_STEPS.has(p.step) || isModelAttributionStep(p.step)) return true;
    if (p === newestBootLine || restartBoundaryBoots.has(p)) return true;
    const isHealth = isHealthOrDeployStep(p.step);
    const isRender = isRenderRelevantStep(p.step);
    if (!isHealth && !isRender) return true;
    if (p.tsMs === undefined) return true;
    const windowMs = isHealth ? HEALTH_STEP_RETENTION_WINDOW_MS : RENDER_STEP_RETENTION_WINDOW_MS;
    const withinWindow = nowMs - p.tsMs <= windowMs;
    if (!withinWindow) archivedLineCount++;
    return withinWindow;
  });

  // Keep each surviving boot's lifetime evidence; restart downtime is not uptime.
  const bootRuns = new Set(candidates.filter((p) => p.step === "daemon.boot").map((p) => p.json?.run_id)
    .filter((run): run is string => typeof run === "string" && run.startsWith("DAEMON-")));
  const lifetimeEvidence = new Map<string, Map<string, ParsedLedgerLine>>();
  for (const p of originalOrder) {
    const run = p.json?.run_id;
    if (typeof run !== "string" || !bootRuns.has(run) || p.tsMs === undefined) continue;
    const evidence = lifetimeEvidence.get(run) ?? new Map<string, ParsedLedgerLine>();
    for (const key of ["last", ...(BOOT_LIFETIME_EVIDENCE_STEPS.has(p.step ?? "") ? [p.step!] : [])]) {
      if ((evidence.get(key)?.tsMs ?? -Infinity) <= p.tsMs) evidence.set(key, p);
    }
    lifetimeEvidence.set(run, evidence);
  }
  const preserved = new Set([...lifetimeEvidence.values()].flatMap((e) => [...e.values()]));
  const included = new Set(candidates);
  for (const p of preserved) {
    if (included.has(p)) continue;
    candidates.push(p);
    archivedLineCount--;
  }

  // W1-T15382: episodes derivable before pruning; any the survivors lose gets a sweep.blocker_cleared row below.
  const blockerEpisodesBefore = blockerEpisodes(candidates.map((p) => p.json ?? {}), isRecordedBlocker);
  const carried = dropSupersededReviews(pruneCarriedRows(candidates, nowMs));
  const reviewMarkers = planOnlyReviewMarkers(candidates, carried);
  archivedLineCount += candidates.length - carried.length;
  candidates = carried;
  const remedyBounded = boundParkedPrRemedyRows(candidates, originalOrder); // W1-T13405
  archivedLineCount += candidates.length - remedyBounded.length;
  candidates = remedyBounded;

  // ── PASS 3: sweep.disposed dedup, newest per `pr@head`, plus the repeat marker while its head is the PR's
  // newest; then W1-T5517's age bound. ─
  const sweepGroups = new Map<string, ParsedLedgerLine[]>();
  const nonSweepCandidates: ParsedLedgerLine[] = [];
  const newestSweepHeadByPr = new Map<string, string>();
  for (const p of candidates) {
    if (p.step === "sweep.disposed" && p.json) {
      const prNumber = typeof p.json.pr_number === "number" ? p.json.pr_number : "?";
      const headSha = typeof p.json.head_sha === "string" ? p.json.head_sha : "";
      newestSweepHeadByPr.set(String(prNumber), headSha);
      const key = `${prNumber}@${headSha}`;
      const group = sweepGroups.get(key) ?? [];
      group.push(p);
      sweepGroups.set(key, group);
    } else {
      nonSweepCandidates.push(p);
    }
  }
  const dedupedSweep: ParsedLedgerLine[] = [];
  for (const [key, group] of sweepGroups) {
    const actedTrue = group.filter((p) => p.json?.acted === true);
    // Keep the latest acted:true row (else the latest poll), plus the marker on the newest head.
    const selected = actedTrue.length > 0 ? actedTrue[actedTrue.length - 1]! : group[group.length - 1]!;
    const keep = new Set<ParsedLedgerLine>([selected]);
    // W1-T15382: also keep the newest poll when its blocker clock differs from an acted row that records a
    // blocker, so the SLO rung and WIP governor never read a stale class or restart the age.
    const newestPoll = group[group.length - 1]!;
    if (newestPoll !== selected && typeof selected.json?.blocker === "string" &&
        recordedClockKey(newestPoll.json) !== recordedClockKey(selected.json)) keep.add(newestPoll);
    const marker = group.findLast((p) => p.json?.repeat_escalated === true);
    const prKey = key.slice(0, key.indexOf("@"));
    const head = typeof selected.json?.head_sha === "string" ? selected.json.head_sha : "";
    if (marker && newestSweepHeadByPr.get(prKey) === head) keep.add(marker);
    dedupedSweep.push(...group.filter((p) => keep.has(p)));
    archivedLineCount += group.length - keep.size;
  }
  candidates = [...nonSweepCandidates, ...dedupedSweep];
  const passed = new Set(candidates);
  const bounded = new Set(boundSweepRows(originalOrder.filter((p) => passed.has(p)), nowMs));
  archivedLineCount += candidates.length - bounded.size;
  candidates = candidates.filter((p) => bounded.has(p));

  // ── PASS 4: newest MAX_RETAINED_LINES_PER_STEP per step (review.posted: REVIEW_POSTED_RETAINED_ROWS);
  // sweep.disposed, health, deploy, render and refused remedy rows have their own bounds. ──────
  const gateNeeds = riskGateRowTest(candidates);
  const outcomeNeeds = riskOutcomeRowTest(candidates, nowMs);
  const isRecordedOpenPr = recordedOpenPrTest(originalOrder);
  const byStep = new Map<string, ParsedLedgerLine[]>();
  const openByStep = new Map<string, ParsedLedgerLine[]>();
  const refusedRemedies: ParsedLedgerLine[] = [];
  const capped: ParsedLedgerLine[] = [];
  const recordedRuns = new Set(candidates.flatMap((p) => p.step === "review.recorded" && typeof p.json?.run_id === "string" ? [p.json.run_id] : []));
  for (const p of candidates) {
    if (p.step === PARKED_PR_REMEDY_LEDGER_STEP && p.json?.outcome === "refused") {
      refusedRemedies.push(p);
      continue;
    }
    // W1-T17015: no newest-N cap; carry prunes it at merge or close. W1-T19072: nor on what the merge gate reads of an open PR.
    // W1-T19157: nor on a stop whose outcome is not written yet.
    if (p.json !== undefined && (isOpenPrReceiptRow(p.json) || gateNeeds(p.json) || outcomeNeeds(p.json))) {
      capped.push(p);
      continue;
    }
    // W1-T20045: a ruling for the record that outcomeNeeds no longer asks for: its live readers look back RISK_RECORD_WINDOW_MS, as that test does.
    if (p.step === RISK_RECORDED_STEP) {
      archivedLineCount++;
      continue;
    }
    // W1-T19708: a comparison shadow's call: reviewerDurationTail never counts it, and its other readers take the archives.
    if (p.step === "shadow.review.reviewer" && p.json !== undefined && p.json.record_only !== true && !recordedRuns.has(String(p.json.run_id))) {
      archivedLineCount++;
      continue;
    }
    const key = restartCycleQuotaKey(p, recordedRuns);
    const groups = p.step !== undefined && DECISION_RELEVANT_LEDGER_STEPS.has(p.step) &&
      p.json !== undefined && isRecordedOpenPr(p.json) ? openByStep : byStep;
    const group = groups.get(key) ?? [];
    group.push(p);
    groups.set(key, group);
  }
  for (const group of openByStep.values()) for (const p of group) capped.push(p);
  // W1-T12756: keep the first sweep.review_eligible row of each kept repush head (W1-T12534's key).
  const repushHeads = new Set<string>();
  const repushGroup = byStep.get("sweep.absent_repush") ?? [];
  const repushKept = repushGroup.length <= MAX_RETAINED_LINES_PER_STEP
    ? repushGroup : repushGroup.slice(repushGroup.length - MAX_RETAINED_LINES_PER_STEP);
  for (const p of [...repushKept, ...(openByStep.get("sweep.absent_repush") ?? [])]) {
    if (typeof p.json?.new_head === "string") repushHeads.add(`${String(p.json.pr_number)}@${p.json.new_head}`);
  }
  // W1-T14203: each PR with a kept sweep.disposed row keeps its first review_eligible row (re-entry key).
  const disposedPrs = new Set([...(byStep.get("sweep.disposed") ?? []), ...(openByStep.get("sweep.disposed") ?? [])].flatMap((p) =>
    (typeof p.json?.pr_number === "number" ? [String(p.json.pr_number)] : [])));
  const legacyJudgeRuns = new Set([...byStep].flatMap(([key, group]) => key.startsWith("shadow.review.reviewer") && key.endsWith("judged") // an unmarked
    ? group.slice(-MAX_RETAINED_LINES_PER_STEP) : []).flatMap((p) => p.json?.record_only !== true && typeof p.json?.run_id === "string"
    ? [p.json.run_id] : [])); // record-only call counts by its run's receipt (reviewer-duration-tail.ts): keep the receipt with it
  for (const [key, group] of openByStep) {
    if (!key.startsWith("shadow.review.reviewer") || !key.endsWith("judged")) continue;
    for (const p of group) if (p.json?.record_only !== true && typeof p.json?.run_id === "string") legacyJudgeRuns.add(p.json.run_id);
  }
  const reviewerCalls = neededReviewerCalls(candidates, MAX_RETAINED_LINES_PER_STEP);
  for (const [key, group] of byStep.entries()) {
    const step = key === STOPPED_CYCLE_QUOTA_KEY ? "daemon.restart_cycle" : key.split(MODEL_QUOTA_SEPARATOR)[0]!;
    if (step === "review.reviewer" && reviewerCalls) {
      const needed = group.filter((p) => reviewerCalls.has(p));
      archivedLineCount += group.length - needed.length;
      capped.push(...needed);
      continue;
    }
    if (
      step === "sweep.disposed" ||
      step === SWEEP_OPEN_PRS_STEP ||
      step === OPS_CATALOG_HOLD_STEP ||
      isHealthOrDeployStep(step) ||
      (!isModelAttributionStep(step) && isRenderRelevantStep(step)) ||
      group.length <= (step === "review.posted" ? REVIEW_POSTED_RETAINED_ROWS : MAX_RETAINED_LINES_PER_STEP)
    ) {
      capped.push(...group);
      continue;
    }
    // group is in file order (chronological); drop the oldest excess, keep the newest cap.
    const excess = group.length - (step === "review.posted" ? REVIEW_POSTED_RETAINED_ROWS : MAX_RETAINED_LINES_PER_STEP);
    const dropped = group.slice(0, excess);
    const rescued = new Set<ParsedLedgerLine>();
    if (step === "sweep.review_eligible" && (repushHeads.size > 0 || disposedPrs.size > 0)) {
      const seen = new Set<string>();
      for (const p of dropped) {
        const pr = String(p.json?.pr_number);
        const key = `${pr}@${String(p.json?.head_sha)}`;
        if (repushHeads.has(key) && !seen.has(key)) { seen.add(key); rescued.add(p); }
        if (disposedPrs.has(pr) && !seen.has(pr)) { seen.add(pr); rescued.add(p); } // W1-T14203
      }
    }
    if (step === "review.recorded") for (const p of dropped) if (legacyJudgeRuns.has(String(p.json?.run_id))) rescued.add(p);
    archivedLineCount += excess - rescued.size;
    capped.push(...dropped.filter((p) => rescued.has(p)), ...group.slice(excess));
  }

  // Restore file order by filtering `originalOrder` by identity.
  const survivors = new Set(capped);
  const retainedRuns = new Set(capped.filter((p) => p.step === RUN_START_LEDGER_STEP).map((p) => p.json?.run_id));
  for (const p of candidates) {
    if (RETRO_COMPLETION_LEDGER_STEPS.has(p.step ?? "") && retainedRuns.has(p.json?.run_id)) survivors.add(p);
  }
  let keptCandidates = originalOrder.filter((p) => survivors.has(p));

  // Catch-up to the last newline; the post-rename drain copies everything from `drainFrom` on.
  const sizeNow = statSync(path).size;
  const rawTail = sizeNow > size0 ? readSyncRange(path, size0, sizeNow) : Buffer.alloc(0);
  const tailBytes = rawTail.lastIndexOf(0x0a) + 1;
  const tail = rawTail.subarray(0, tailBytes).toString("utf8");
  const drainFrom = size0 + tailBytes;

  let keptLines = keptCandidates.map((p) => p.raw);
  let keptBytes = keptLines.length > 0 ? Buffer.byteLength(keptLines.join("\n") + "\n", "utf8") : 0;
  // W1-T4393: preserve passes 1-4's core and add an hour of smoothed appends, within the backstop.
  const ceilingBytes = rateBytesPerHour > 0
    ? Math.min(fixedCeilingBytes * LEDGER_ROTATION_BACKSTOP_MULTIPLIER, Math.max(fixedCeilingBytes, Math.ceil(keptBytes + rateBytesPerHour)))
    : fixedCeilingBytes;

  // ── THE CONVERGENCE INVARIANT (W1-T244): post-rotation the ledger must be strictly below the ceiling. Shed
  // the oldest rows of AGE_SHED_LEDGER_STEPS and leave a pointer naming the archive. Rows that decide stay: when they
  // alone fill the file, its limit follows them and ledger.rotation_over_limit says so (W1-T19707). Falsifier: test/ledger-rotation-convergence.test.ts
  // (docs/forensics/ledger.md#rotateledger). ───────────────
  let shedCount = 0;
  let shedPointerBytes = 0;
  let protectedOverLimit = false;
  const targetBytes = Math.floor(ceilingBytes * LEDGER_SHED_TARGET_SHARE);
  // W1-T19707: at the backstop no hour of room is left, so the droppable rows go once the target is passed.
  const atBackstop = ceilingBytes >= fixedCeilingBytes * LEDGER_ROTATION_BACKSTOP_MULTIPLIER;
  const needsConvergence = keptBytes + tailBytes >= (atBackstop ? targetBytes : ceilingBytes);
  const coreTargetBytes = Math.floor(fixedCeilingBytes * LEDGER_CORE_SHED_SHARE);
  const shedTargetBytes = Math.min(targetBytes, coreTargetBytes);
  // Safe-to-shed history must leave room at the core target even when measured writes raise the live ceiling.
  if (keptBytes >= coreTargetBytes || needsConvergence) {
    // Reserve the pointer line, sized for a 6-digit shed_count.
    shedPointerBytes = Buffer.byteLength(
      JSON.stringify({
        ts: nowIso,
        run_id: "ledger-rotation",
        task_id: "_ledger",
        step: "ledger.rotation_shed",
        shed_count: 999999,
        archive_path: archivePath,
      }) + "\n",
      "utf8",
    );
    // Shed to a target below the ceiling, so the next append does not push straight back over.
    const sheddable = keptCandidates.filter((p) => AGE_SHED_LEDGER_STEPS.has(p.step ?? "")); // W1-T19707
    const byAge = sheddable.sort((a, b) => (a.tsMs ?? 0) - (b.tsMs ?? 0));
    const stillKept = new Set(keptCandidates);
    for (const victim of byAge) {
      if (keptBytes + tailBytes + shedPointerBytes < shedTargetBytes) break;
      stillKept.delete(victim);
      keptBytes -= Buffer.byteLength(victim.raw + "\n", "utf8");
      shedCount++;
    }
    protectedOverLimit = needsConvergence && keptBytes + tailBytes + shedPointerBytes >= targetBytes;
    keptCandidates = keptCandidates.filter((p) => stillKept.has(p));
    keptLines = keptCandidates.map((p) => p.raw);
  }

  if (refusedRemedies.length > 0) {
    const survivorsWithRefusals = new Set(keptCandidates);
    const target = protectedOverLimit ? Math.ceil(keptBytes / LEDGER_SHED_TARGET_SHARE)
      : shedCount > 0 ? shedTargetBytes - shedPointerBytes : ceilingBytes;
    let spareBytes = target - keptBytes - tailBytes;
    for (const refusal of refusedRemedies.reverse()) {
      const bytes = Buffer.byteLength(refusal.raw, "utf8") + 1;
      if (bytes >= spareBytes) {
        archivedLineCount++;
        continue;
      }
      survivorsWithRefusals.add(refusal);
      spareBytes -= bytes;
    }
    keptCandidates = originalOrder.filter(p => survivorsWithRefusals.has(p));
    keptLines = keptCandidates.map(p => p.raw);
  }

  const blockerEpisodesAfter = blockerEpisodes(keptCandidates.map((p) => p.json ?? {}), isRecordedBlocker);
  const blockerClearedNotes = [...blockerEpisodesBefore.cleared].filter(([key, episode]) =>
    episode.endedBy !== "summary" && !blockerEpisodesAfter.cleared.has(key)).map(([, episode]) => {
    const { step: _step, ...fields } = blockerClearedRow({ ...episode, endMs: episode.endMs! });
    return fields;
  });
  // An episode still open whose polls the survivors no longer derive is carried as its class and start.
  const blockerOpenNotes = [...blockerEpisodesBefore.open.values()].filter((episode) => {
    const key = blockerEpisodeKey(episode);
    const after = blockerEpisodesAfter.open.get(episode.pr);
    return !(after !== undefined && blockerEpisodeKey(after) === key) && !blockerEpisodesAfter.cleared.has(key);
  }).map((episode) => {
    const { step: _step, ...fields } = blockerOpenRow(episode);
    return fields;
  });

  const lapNotes = droppedSettledLaps(originalOrder.map((p) => p.json ?? {}), keptCandidates.map((p) => p.json ?? {})); // W1-T17010
  // The pointer sits AFTER the carried prefix: it is a new row, archived by the next rotation.
  const coreContent = keptLines.length > 0 ? keptLines.join("\n") + "\n" : "";
  let pointerContent = "";
  if (shedCount > 0) {
    archivedLineCount += shedCount;
    pointerContent =
      JSON.stringify({
        ts: nowIso,
        run_id: "ledger-rotation",
        task_id: "_ledger",
        step: "ledger.rotation_shed",
        shed_count: shedCount,
        archive_path: archivePath,
      }) + "\n";
  }

  const coreBytes = Buffer.from(coreContent, "utf8");
  const stepBytes = new Map<string, number>();
  for (const p of keptCandidates) stepBytes.set(p.step ?? "", (stepBytes.get(p.step ?? "") ?? 0) + Buffer.byteLength(p.raw, "utf8") + 1);
  const endBytes: Partial<Record<CarriedStepEnd | "undeclared", number>> = {};
  for (const [step, bytes] of stepBytes) {
    const end = retainedStepEnd(step) ?? "undeclared";
    endBytes[end] = (endBytes[end] ?? 0) + bytes;
  }
  // W1-T5517's note measured against the 4 MiB the limit no longer is, so it came with every rotation and could not be met.
  const coreLimitBytes = protectedOverLimit ? ceilingBytes : fixedCeilingBytes * LEDGER_ROTATION_BACKSTOP_MULTIPLIER;
  const coreShare = Number((coreBytes.length / coreLimitBytes).toFixed(4));
  const coreRecord = { core_bytes: coreBytes.length, ceiling_bytes: coreLimitBytes, core_share: coreShare, target_share: LEDGER_CORE_TARGET_SHARE,
    heaviest_steps: [...stepBytes].sort((a, b) => b[1] - a[1]).slice(0, 5), bytes_by_end: endBytes };
  const recarriedCount = recarry.rows.filter((p) => keptCandidates.includes(p)).length;
  const noteContent =
    (recarriedCount > 0 || recarry.torn.length > 0
      ? rotationRow("ledger.recarried", { count: recarriedCount, archives: recarry.archives, unreadable_archives: recarry.torn }, nowIso)
      : "") +
    reviewMarkers.map((marker) => rotationRow(PLAN_ONLY_REVIEW_MARKER_STEP, marker, nowIso)).join("") +
    blockerClearedNotes.map((fields) => rotationRow(BLOCKER_CLEARED_STEP, fields, nowIso)).join("") +
    blockerOpenNotes.map((fields) => rotationRow(BLOCKER_OPEN_STEP, fields, nowIso)).join("") +
    lapNotes.map((lap) => rotationRow(OWN_FILES_LAP_STEP, settledLapRow(lap), nowIso)).join("") +
    (retention.unreadable ? rotationRow("ledger.retained_steps_unreadable", { path: ledgerRetainedStepsPath(path) }, nowIso) : "") +
    (rateBytesPerHour > 0
      ? rotationRow("ledger.rotation_headroom", { rate_bytes_per_hour: rateBytesPerHour, ceiling_bytes: ceilingBytes }, nowIso)
      : "") +
    (protectedOverLimit
      ? rotationRow("ledger.rotation_over_limit", { protected_bytes: coreBytes.length, limit_bytes: ceilingBytes,
        raised_limit_bytes: protectedCeilingBytes({ bytes: coreBytes.length, protectedOverLimit }), heaviest_steps: coreRecord.heaviest_steps }, nowIso)
      : "") +
    (coreShare > LEDGER_CORE_TARGET_SHARE ? rotationRow("ledger.rotation_core_over_target", coreRecord, nowIso) : "");
  const newLiveContent = coreContent + noteContent + pointerContent + tail;
  let replaced: number | undefined;
  try {
    const swapped = writeFileAtomic(path, newLiveContent, () => {
      beforeRename?.();
      replaced = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = fstatSync(replaced);
      return st.dev === snapshotIdentity.dev && st.ino === snapshotIdentity.ino;
    });
    if (!swapped) {
      console.error(
        `ledger: rotation of ${path} withdrawn — the live file changed identity since the snapshot ` +
          `(another rotator replaced it); its lines are untouched and the snapshot archive ${archivePath} is kept`,
      );
      return { rotated: false };
    }
    drainReplacedInode(replaced!, drainFrom, path, nowIso);
  } finally {
    if (replaced !== undefined) closeSync(replaced);
  }
  writeFileAtomic(ledgerCarriedPrefixPath(path), JSON.stringify({
    bytes: coreBytes.length, sha256: sha256Hex(coreBytes), rateBytesPerHour, effectiveCeilingBytes: ceilingBytes, core: coreRecord,
    ...(protectedOverLimit ? { protectedOverLimit } : {}),
  }));

  return {
    rotated: true,
    archivePath,
    archivedLineCount,
    retainedLineCount: keptLines.length + noteContent.split("\n").filter(Boolean).length + (pointerContent ? 1 : 0),
    recarriedLineCount: recarriedCount,
  };
}

// W1-T234 (MASTER-PLAN §10 WS-7): snapshot irreplaceable state, publishing atomically and never partially.
// Every failure throws StateBackupError, never a logged no-op.

/** Always thrown, never swallowed (W1-T234 note iv); cause preserves the underlying fs stack. */
export class StateBackupError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StateBackupError";
  }
}

/** Authoritative ledger path relative to state/, shared with ledgerPathFor without a CLI import. */
export const STATE_BACKUP_LEDGER_RELPATH = LEDGER_FILENAME;

/** Authoritative proposals path relative to state/; mirrors run-task.ts's inbox registry.
 * W1-T234: P37–P45 existed on only one disk. */
export const STATE_BACKUP_PROPOSALS_REGISTER_RELPATH = "inbox-proposals.json";

/** Only proven rederivable state/ paths are excluded: status.json (W1-T234); leased reviewer checkouts in
 *  engines/worktrees (W1-T13222); daemon-slots' deploy checkouts (W1-T14890, whose dangling .bin link failed a
 *  snapshot); proof-dependency-seeds npm installs (W1-T15921, review.ts REVIEWER_PROOF_SEED_STORE); and
 *  cache/rotation-digests and cache/rotation-slices (sweep.ts), both rebuilt from archives; and field-trials-code, one
 *  pass's clone of the installation, whose node_modules link points outside state/ and so nowhere inside the backup
 *  container (failed 2026-12-30). */
export const STATE_BACKUP_EXCLUDED_RELPATHS: ReadonlySet<string> = new Set(["status.json", "engines/worktrees", "daemon-slots", "proof-dependency-seeds", "cache/rotation-digests", "cache/rotation-slices", "field-trials-code"]);

/** One completed snapshot. */
export interface StateBackupSnapshot {
  /** Absolute path to the finished, verified snapshot directory. */
  archiveDir: string;
  /** Sorted paths of copied files, archive metadata and preserved links, relative to `state/`. */
  entries: string[];
  /** W1-T5545: rotations hard-linked to the last snapshot, files removed mid-copy, torn bytes cut. */
  linked: string[];
  vanished: string[];
  ledgerTrimmedBytes: number;
}

/** Test-only strike points (`beforeCopy`, `afterLedgerRead`); `maxRaceAttempts` bounds every race. */
export interface SnapshotStateOptions {
  now?: () => Date;
  copy?: (srcRoot: string, dstRoot: string, relPaths: readonly string[]) => void;
  beforeCopy?: (rel: string) => void;
  afterLedgerRead?: (attempt: number) => void;
  maxRaceAttempts?: number;
}

// KIND: BACKSTOP — a healthy ledger settles on the first or second read (a few MB, read in ms).
export const STATE_BACKUP_MAX_RACE_ATTEMPTS = 5;

/** A rotation archive (`ledger.<ISO stamp>.ndjson[.gz]`): renamed in once, never modified. */
export function isLedgerArchiveRelPath(rel: string): boolean {
  return /^ledger\.\d{4}-\d{2}-\d{2}T[^/]*\.ndjson(\.gz)?$/.test(rel);
}

/** Files and preserved engine links under `root`, sorted, minus `excluded`, for staging and restore. Types
 *  come from readdir, so a temp file renamed away mid-walk cannot fail it (W1-T5545). */
function listStateFiles(root: string, excluded: ReadonlySet<string> = new Set(), vanished?: string[], evidenceOnly = false): string[] {
  const out: string[] = [];
  const ancestors = new Set<string>();
  const walk = (relDir: string): void => {
    const absDir = relDir ? join(root, relDir) : root;
    let identity: string | undefined;
    try {
      identity = realpathSync(absDir);
      if (ancestors.has(identity)) throw new StateBackupError(`state backup: directory link cycle at ${absDir}`);
      ancestors.add(identity);
      for (const d of readdirSync(absDir, { withFileTypes: true })) {
        const rel = relDir ? join(relDir, d.name) : d.name;
        if (excluded.has(rel)) continue;
        if (evidenceOnly && engineTreePath(relDir) === relDir && !isEngineEvidenceName(d.name)) continue;
        if (d.isSymbolicLink() && isEngineDependencyLinkPath(rel)) {
          out.push(rel);
          continue;
        }
        let kind;
        try {
          kind = d.isSymbolicLink() ? statSync(join(absDir, d.name)) : d;
        } catch (error) {
          if (vanished && engineTreePath(rel) && stateEntryVanished(error, join(root, rel))) {
            vanished.push(engineTreePath(rel) ?? rel);
            continue;
          }
          if ((error as NodeJS.ErrnoException).code === "ELOOP") {
            throw new StateBackupError(`state backup: directory link cycle at ${rel}`, { cause: error });
          }
          throw error;
        }
        if (kind.isDirectory()) walk(rel);
        else if (kind.isFile()) out.push(rel);
      }
    } catch (error) {
      if (!vanished || !engineTreePath(relDir) || !stateEntryVanished(error, absDir)) throw error;
      vanished.push(engineTreePath(relDir) ?? relDir);
    } finally {
      if (identity !== undefined) ancestors.delete(identity);
    }
  };
  walk("");
  return out.sort();
}

/** Copy relPaths, creating parents and preserving modes best-effort; state/ tokens need 0600. */
function copyStateFiles(srcRoot: string, dstRoot: string, relPaths: readonly string[]): void {
  for (const rel of relPaths) {
    copyOneStateFile(join(srcRoot, rel), join(dstRoot, rel), statSync(join(srcRoot, rel)).mode);
  }
}

function copyOneStateFile(src: string, dst: string, mode: number): void {
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { force: true, preserveTimestamps: true });
  try {
    chmodSync(dst, mode);
  } catch {
    // best-effort: the bytes are copied; permission preservation is a hardening, not the contract.
  }
}

/** Rotations first, the live ledger LAST, so rows rotated out before the read are already copied. */
function liveCopyOrder(entries: readonly string[]): string[] {
  const rank = (rel: string): number => (isLedgerArchiveRelPath(rel) ? 0 : rel === STATE_BACKUP_LEDGER_RELPATH ? 2 : 1);
  return [...entries].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** The live ledger cut at its last `\n`, re-read while size/mtime/inode move; one fd checks AND reads. */
function readLedgerThroughFd(src: string, attempt: number, afterRead?: (attempt: number) => void) {
  const fd = openSync(src, "r");
  try {
    const before = fstatSync(fd);
    const bytes = readFileSync(fd);
    afterRead?.(attempt);
    return { before, bytes, after: fstatSync(fd) };
  } finally {
    closeSync(fd);
  }
}

function captureLiveLedger(src: string, dst: string, attempts: number, afterRead?: (attempt: number) => void): number {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { before, bytes, after } = readLedgerThroughFd(src, attempt, afterRead);
    const renamed = statSync(src).ino !== before.ino;
    const raced = renamed || bytes.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs;
    if (raced) continue;
    const whole = bytes.lastIndexOf(0x0a) + 1;
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, bytes.subarray(0, whole), { mode: before.mode & 0o777 });
    return bytes.length - whole;
  }
  throw new StateBackupError(
    `state backup: the live ledger ${src} changed during each of ${attempts} copy attempts — refusing to publish a torn copy`,
  );
}

/** Default copier: an unchanged rotation is hard-linked; a vanished file is RECORDED, never hidden. */
function liveStateCopier(previous: string | undefined, opts: SnapshotStateOptions, report: Omit<StateBackupSnapshot, "archiveDir" | "entries">) {
  const attempts = opts.maxRaceAttempts ?? STATE_BACKUP_MAX_RACE_ATTEMPTS;
  return (srcRoot: string, dstRoot: string, relPaths: readonly string[]): void => {
    for (const rel of relPaths) {
      opts.beforeCopy?.(rel);
      const src = join(srcRoot, rel);
      const dst = join(dstRoot, rel);
      if (rel === STATE_BACKUP_LEDGER_RELPATH) {
        report.ledgerTrimmedBytes = captureLiveLedger(src, dst, attempts, opts.afterLedgerRead);
        continue;
      }
      try {
        const st = statSync(src);
        const prior = previous !== undefined ? join(previous, rel) : undefined;
        const priorSt = prior !== undefined && existsSync(prior) ? statSync(prior) : undefined;
        if (prior !== undefined && priorSt?.size === st.size && Math.abs(priorSt.mtimeMs - st.mtimeMs) < 1) {
          mkdirSync(dirname(dst), { recursive: true });
          rmSync(dst, { force: true });
          linkSync(prior, dst);
          report.linked.push(rel);
          continue;
        }
        copyOneStateFile(src, dst, st.mode);
      } catch (err) {
        if (!stateEntryVanished(err, src)) throw err;
        report.vanished.push(rel);
      }
    }
  };
}

function newestStateBackup(backupsRoot: string): string | undefined {
  const name = readdirSync(backupsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("state-backup."))
    .map((d) => d.name)
    .sort()
    .pop();
  return name === undefined ? undefined : join(backupsRoot, name);
}

/** Read from DISK whichever copier ran: after the trim, an unparseable line is corruption. */
function assertStagedLedgerParses(stagedLedger: string, stateDir: string): void {
  const lines = readFileSync(stagedLedger, "utf8").split("\n");
  const tail = lines.pop();
  const bad = lines.findIndex((line) => parseLedgerLine(line).json === undefined);
  if (bad >= 0 || tail !== "") {
    const where = bad >= 0 ? `line ${bad + 1} does not parse as JSON` : "its last line has no newline";
    throw new StateBackupError(`state backup: the ledger copied from ${stateDir}: ${where} — refusing to publish it`);
  }
}

function datedStateBackupDir(backupsRoot: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return join(backupsRoot, `state-backup.${stamp}`);
}

function freeStateBackupDir(backupsRoot: string, now: Date): string {
  const dated = datedStateBackupDir(backupsRoot, now);
  let candidate = dated;
  for (let counter = 1; existsSync(candidate); counter++) {
    candidate = `${dated}-${process.pid}-${String(counter).padStart(10, "0")}`;
  }
  return candidate;
}

export const STATE_SNAPSHOT_LINKS_EVERY_UNCHANGED_FILE = true;

/** Stage, verify from disk, then rename under backupsRoot, never inside stateDir.
 * Throw StateBackupError for empty copies, lost ledger/proposals, or malformed ledger lines;
 * opts.copy exposes the lost-file arm. W1-T5545: re-list to chase live rotations, refusing only
 * races outlasting the bound. */
export function snapshotState(stateDir: string, backupsRoot: string, opts: SnapshotStateOptions = {}): StateBackupSnapshot {
  const now = opts.now ?? systemClock.date;
  const attempts = opts.maxRaceAttempts ?? STATE_BACKUP_MAX_RACE_ATTEMPTS;
  const report: Omit<StateBackupSnapshot, "archiveDir" | "entries"> = { linked: [], vanished: [], ledgerTrimmedBytes: 0 };
  let tmpDir: string | undefined;
  try {
    if (!existsSync(stateDir)) {
      throw new StateBackupError(`state backup: source state dir does not exist: ${stateDir}`);
    }
    mkdirSync(backupsRoot, { recursive: true });
    const copy = opts.copy ?? liveStateCopier(newestStateBackup(backupsRoot), opts, report);
    tmpDir = mkdtempSync(join(backupsRoot, ".state-backup-tmp-"));
    const sourceEntries = listStateFiles(stateDir, STATE_BACKUP_EXCLUDED_RELPATHS, report.vanished, true);
    let engineLinks = preserveEngineDependencyLinks(stateDir, tmpDir, sourceEntries, report.vanished);
    const linkPaths = new Set(engineLinks?.links.map((link) => link.path));
    const omittedEngines = new Set(report.vanished.map(engineTreePath).filter((rel) => rel !== undefined));
    copy(stateDir, tmpDir, liveCopyOrder(sourceEntries.filter((rel) => !linkPaths.has(rel) && !omittedEngines.has(engineTreePath(rel) ?? rel))));
    for (let pass = 1; ; pass++) {
      const have = new Set([...listStateFiles(tmpDir), ...report.vanished]);
      // Only root-level ledger archives are eligible for catch-up. The complete
      // initial inventory is already copied; walking live engines again races pruning.
      // Preserve the old file-link/error semantics for archive-shaped entries.
      const late = readdirSync(stateDir, { withFileTypes: true })
        .filter((entry) => isLedgerArchiveRelPath(entry.name) && (entry.isFile() ||
          (entry.isSymbolicLink() && statSync(join(stateDir, entry.name)).isFile())))
        .map((entry) => entry.name).filter((rel) => !have.has(rel));
      if (late.length === 0) break;
      if (pass >= attempts) {
        throw new StateBackupError(
          `state backup: rotations kept landing in ${stateDir} across ${attempts} copy passes (${late.join(", ")}) — refusing to publish a snapshot that may miss their rows`,
        );
      }
      copy(stateDir, tmpDir, liveCopyOrder([...late, STATE_BACKUP_LEDGER_RELPATH]));
    }

    engineLinks = omitVanishedEngines(tmpDir, report.vanished, engineLinks);
    const staged = listStateFiles(tmpDir);
    validateEngineDependencyLinks(tmpDir, staged, engineLinks);
    if (staged.length === 0) {
      throw new StateBackupError(`state backup: snapshot of ${stateDir} would be an empty archive — refusing to publish it`);
    }
    const missing = [STATE_BACKUP_LEDGER_RELPATH, STATE_BACKUP_PROPOSALS_REGISTER_RELPATH].filter(
      (rel) => (sourceEntries.includes(rel) || report.vanished.includes(rel)) && !staged.includes(rel),
    );
    if (missing.length > 0) {
      throw new StateBackupError(
        `state backup: snapshot of ${stateDir} is missing ${missing.join(", ")}, present in the source — refusing to publish it`,
      );
    }
    if (staged.includes(STATE_BACKUP_LEDGER_RELPATH)) assertStagedLedgerParses(join(tmpDir, STATE_BACKUP_LEDGER_RELPATH), stateDir);

    const stamp = now();
    let archiveDir: string;
    for (;;) {
      archiveDir = freeStateBackupDir(backupsRoot, stamp);
      try {
        renameSync(tmpDir, archiveDir);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw err;
      }
    }
    tmpDir = undefined;
    return { archiveDir, entries: staged, ...report };
  } catch (err) {
    if (err instanceof StateBackupError) throw err;
    throw new StateBackupError(`state backup: snapshot of ${stateDir} failed: ${(err as Error).message}`, { cause: err });
  } finally {
    if (tmpDir !== undefined && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

/** Restore snapshot bytes to targetStateDir, modes best-effort (W1-T234 note iii).
 * Throw StateBackupError for absent/empty archives. Return engine links needing dependency
 * reconstruction; never install here. */
export function restoreState(archiveDir: string, targetStateDir: string): { reconstructionRequired: string[] } {
  try {
    if (!existsSync(archiveDir)) {
      throw new StateBackupError(`state backup: restore source does not exist: ${archiveDir}`);
    }
    const entries = listStateFiles(archiveDir);
    const engineLinks = validateEngineDependencyLinks(archiveDir, entries);
    if (entries.length === 0) {
      throw new StateBackupError(`state backup: refusing to restore from an empty archive: ${archiveDir}`);
    }
    assertStateRestorePaths(targetStateDir, entries, engineLinks);
    const linkPaths = new Set(engineLinks?.links.map((link) => link.path));
    mkdirSync(targetStateDir, { recursive: true });
    copyStateFiles(archiveDir, targetStateDir, entries.filter((rel) => !linkPaths.has(rel) && rel !== ENGINE_LINK_MANIFEST));
    restoreEngineDependencyLinks(targetStateDir, engineLinks);
    return { reconstructionRequired: [...linkPaths] };
  } catch (err) {
    if (err instanceof StateBackupError) throw err;
    throw new StateBackupError(
      `state backup: restore into ${targetStateDir} from ${archiveDir} failed: ${(err as Error).message}`,
      { cause: err },
    );
  }
}

/** W1-T2383: implement or legacy untyped run.start = queue dispatch; explicit other lane = false.
 * Shared by three readers; rationale: docs/forensics/ledger.md#isqueuedispatchrunstart. */
export function isQueueDispatchRunStart(line: Record<string, unknown>): boolean {
  if (line.step !== "run.start") return false;
  const type = line.type;
  return type === undefined || type === "implement";
}

/** W1-T13249: run ids whose dispatch claim REFUSED them before spend — a `dispatch.claim` row with `proceed: false` and
 * none with `proceed: true` (a reclaimed silent claim logs a second, proceeding row for the same run). A run on a path
 * that takes no claim has no such row and is never in this set. */
export function claimRefusedRunIds(lines: Iterable<Record<string, unknown>>): Set<string> {
  const refused = new Set<string>();
  const passed = new Set<string>();
  for (const line of lines) {
    if (line.step !== "dispatch.claim" || typeof line.run_id !== "string") continue;
    if (line.proceed === true) passed.add(line.run_id);
    else if (line.proceed === false) refused.add(line.run_id);
  }
  for (const id of passed) refused.delete(id);
  return refused;
}

/** W1-T13249: the queue dispatches in `lines` — {@link isQueueDispatchRunStart} rows, minus runs the dispatch claim
 * refused before spend (`run.start` is logged BEFORE the claim, so a refused run left one). The one predicate every
 * dispatch-stall reader shares. A claim-passed run, and a run on a path that takes no claim, count as before. */
export function queueDispatchRunStarts<T extends Record<string, unknown>>(lines: readonly T[]): T[] {
  const refused = claimRefusedRunIds(lines);
  return lines.filter(
    (line) => isQueueDispatchRunStart(line) && !(typeof line.run_id === "string" && refused.has(line.run_id)),
  );
}

/** W1-T19777: {@link queueDispatchRunStarts} minus the runs whose worker program could not start. The daemon's
 * `daemon.spawn_infra_blocked` row names such a run in `child_run_id`. For the readers that ask whether tasks start. */
export function heldDispatchRunStarts<T extends Record<string, unknown>>(lines: readonly T[]): T[] {
  const failed = new Set(lines.filter((line) => line.step === "daemon.spawn_infra_blocked").map((line) => line.child_run_id));
  return queueDispatchRunStarts(lines).filter((line) => typeof line.run_id !== "string" || !failed.has(line.run_id));
}
