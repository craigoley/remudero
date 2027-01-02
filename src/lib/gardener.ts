import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";

import { systemClock, type Clock } from "./clock.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import type { Escalation } from "./escalate.js";
import { writeAtomic } from "./fs-race-safe.js";
import { runStepsAsync, runStepsSync, step, type StepEffect, type Steps } from "./git-push.js";
import { parseTasksFromYaml } from "./plan.js";
import { stagedTaskFiles } from "./feedback-landing.js";
import type { RememberedTaskId } from "./task-id-release.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import { sampleBeta, seededRandom } from "./knowledge-value.js";

const execFileAsync = promisify(execFile);

/**
 * lib/gardener.ts (W1-T4110) — the general half of every gardener.
 *
 * A gardener is a background loop that changes something the fleet owns and then checks whether the
 * change helped. The knowledge gardener (W1-T4095) was the first; this module is its general part so
 * each new gardener is a small {@link GardenSpec}, not a copy. EACH PASS: skip if nothing changed
 * (a cheap fingerprint, then a full one); judge the one action class whose PR awaits its outcome; let
 * ONE class act — the best draw from its Beta record, among classes with work and at least even odds;
 * land its changes as one PR; write a `<name>.scorecard` ledger row.
 *
 * A class is judged by ITS OWN metric ({@link GardenSpec.metric}), never one shared scalar: a closed PR
 * is a debit; after a merge, only a change in that metric beyond one standard error credits or debits
 * it. Each class has an off switch, `state/<NAME>_OFF-<class>`. A class that doctrine reserves to a
 * person declares `review`: such a class is judged by its PR's outcome alone — merged credits, closed
 * debits ({@link judgeGardenDecision}) — not by a metric. EVERY garden PR, reviewed class or not, opens
 * ready for review and flows through the fleet's review and auto-merge; none is ever a draft or held
 * (operator ruling, 2026-09-24: a draft sits like a stuck PR). A class whose PR only files work declares `measuredLater`
 * (W1-T19759): the merge says that the filing was well formed, not that it helped, so the class waits for the overseer's verdict.
 */

/** Successes out of trials: the evidence a class is judged on. */
export interface Outcome {
  trials: number;
  successes: number;
}

export interface ClassRecord {
  alpha: number;
  beta: number;
}

export interface GardenState<C extends string> {
  classes: Record<C, ClassRecord>;
  /** `landed` names the PR that pass opened, so a spec's {@link GardenSpec.unfinished} cannot re-file it. */
  lastPass?: { fingerprint: string; landed?: string };
  /** The cheap fingerprint of the last look, so an idle tick reads nothing more. */
  lastCheap?: string;
  /** The one class whose PR is awaiting its outcome. While it waits, no new PR is opened.
   *  `mergeSeenAt` is when a pass first saw the merge, so a frozen metric is released ({@link GARDEN_PENDING_RELEASE_MS}). */
  pending?: { prUrl: string; actionClass: C; baseline: Outcome; atMerge?: Outcome; mergeSeenAt?: string; targets?: GardenTarget<C>[] };
  /** Targets of garden PRs closed unmerged (newest last), never proposed again by a spec that reads them. */
  declinedTargets?: DeclinedGardenTarget<C>[];
  /** The decision pending's recording time; legacy records start when next observed open. */
  pendingRecordedAt?: string;
  /** The current streak of passes whose filing threw, which defers the next attempt ({@link gardenFilingRetryAt}). */
  filingFailures?: { count: number; lastAt: string; reason: string };
  /** The bytes of the last drafted change a guard or the plan-PR preflight refused: never landed again. */
  refusedLanding?: { digest: string; at: string };
  /** W1-T12834: the id a refused landing minted for each finding, by its origin key, and the branch it was reserved on.
   *  The retry files the finding under it and mints none; the id goes back once the finding leaves the inventory. */
  refusedFindingIds?: RefusedFindingIds;
  /** W1-T14640: the actions a refused landing was attributed to, by {@link gardenActionKey}; each is left out of
   *  every later draft while its record's `blob` still matches ({@link RefusedGardenAction}). */
  refusedActions?: Record<string, RefusedGardenAction>;
  /** W1-T14640: the actions of a refused landing of several, not yet told apart: the next drafts bisect them. */
  refusedSuspects?: { keys: string[]; at: string };
  /** W1-T20797: the last pass found only refused `actions`. While they stay refused and the inventory is the same, a pass
   *  could only drop them again, so it is not run. `lastPass` stays unset: that work is not done. */
  heldRefusals?: { fingerprint: string; actions: string[] };
  /** W1-T20367: since when each class has had something to do and landed nothing ({@link gardenTrialDue}). */
  idleSince?: Partial<Record<C, string>>;
  /** W1-T12221: the last land's files wait for the shared landing PR of task files. No class acts while they
   *  wait; the landing PR that later carries them becomes `pending`. */
  waiting?: { paths: string[]; stateRoot: string; actionClass: C; baseline: Outcome; targets?: GardenTarget<C>[]; since: string };
  /** Ids of overseer effect verdicts already folded into `classes` (newest last), so a replay credits once. */
  foldedEffects?: string[];
  /** Legacy verdicts have no ordered watermark, so their receipts must not age out. */
  foldedLegacyEffects?: string[];
  /** Complete delivered prefix for this gardener; sequence gaps belong to other gardeners. */
  foldedEffectThrough?: number;
}

/** A verdict the gardener overseer (W1-T4802) reached about a class: what a merged change did to its
 *  targeted cost (`effect`), or that the class kept re-proposing the same change (`churn`). */
export interface GardenEffect {
  id: string;
  actionClass: string;
  verdict: "credit" | "debit";
  kind: "effect" | "churn";
  at: string;
  sequence?: number;
}

const GARDEN_FOLDED_EFFECTS_KEPT = 200;

/**
 * How many outcomes a class's record weighs when a measured effect arrives (W1-T19759). An older record is scaled down to this
 * many with its mean unchanged, so no class loses its place on the day of the change, and new measurements can still move a
 * record that hundreds of merges built.
 */
export const GARDEN_RECORD_WEIGHT = 20;
function withRecentWeight(c: ClassRecord): ClassRecord {
  const total = c.alpha + c.beta;
  if (total <= GARDEN_RECORD_WEIGHT) return c;
  return { ...c, alpha: (c.alpha * GARDEN_RECORD_WEIGHT) / total, beta: (c.beta * GARDEN_RECORD_WEIGHT) / total };
}

/** One entry a garden PR acts on; `into` is a merge's survivor. */
export interface GardenTarget<C extends string> {
  class: C;
  target: string;
  into?: string;
}

/** A target whose PR an operator closed unmerged; `prNumber` is null only for a url naming no number. */
export interface DeclinedGardenTarget<C extends string> extends GardenTarget<C> {
  prNumber: number | null;
  declinedAt: string;
}

// Every pass rewrites the state file, so the list is bounded; 200 outlasts ~67 capped PRs' declines.
const GARDEN_DECLINED_TARGETS_KEPT = 200;

/** A closed PR's pending targets appended to the declined list; a pending without targets adds nothing. */
function rememberDeclined<C extends string>(state: GardenState<C>, closed: NonNullable<GardenState<C>["pending"]>, at: string): GardenState<C> {
  if (closed.targets === undefined || closed.targets.length === 0) return state;
  const n = /\/pull\/(\d+)/.exec(closed.prUrl)?.[1];
  const added = closed.targets.map((t) => ({ ...t, prNumber: n === undefined ? null : Number(n), declinedAt: at }));
  return { ...state, declinedTargets: [...(state.declinedTargets ?? []), ...added].slice(-GARDEN_DECLINED_TARGETS_KEPT) };
}

class GardenEffectProtocolError extends RmdError {
  constructor(detail: string) {
    super("gardener", GENERIC_EXIT_CODE, detail);
    this.name = "GardenEffectProtocolError";
  }
}

export function gardenEffectsPath(stateDir: string, name: string): string {
  return join(stateDir, `${name}-gardener-effects.json`);
}

export function gardenUnitJournalPath(stateDir: string, name: string): string {
  return join(stateDir, `${name}-gardener-unit-journal.json`);
}

/** A disposable checkpoint of completed, repeatable work for one garden and due period. */
export function gardenUnitJournal<T = unknown>(
  stateDir: string,
  name: string,
  period: number | string,
  options: { log?: GardenerDeps["log"]; isResult?: (value: unknown) => value is T } = {},
) {
  const path = gardenUnitJournalPath(stateDir, name);
  const units = new Map<string, { digest: string; result?: T }>();
  let failureLogged = false;
  const report = (operation: "read" | "write", error: unknown) => {
    if (failureLogged) return;
    failureLogged = true;
    options.log?.("garden.unit_journal_failed", { name, period, operation, reason: String((error as Error)?.message ?? error) });
  };
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(raw) || raw.version !== 1 || !["number", "string"].includes(typeof raw.period) || !isRecord(raw.units)) {
      throw new Error("invalid unit journal envelope");
    }
    if (raw.period === period) {
      for (const [key, unit] of Object.entries(raw.units)) {
        if (!isRecord(unit) || typeof unit.digest !== "string" || (options.isResult && !options.isResult(unit.result))) {
          throw new Error("invalid unit journal entry");
        }
        units.set(key, { digest: unit.digest, result: unit.result as T });
      }
    }
  } catch (error) {
    // An unreadable journal reads as empty, so every unit re-runs; report() writes one
    // garden.unit_journal_failed row (a missing file is the normal first pass).
    units.clear();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") report("read", error);
  }

  const matching = (key: string, digest: string) => {
    const unit = units.get(key);
    return unit?.digest === digest ? unit : undefined;
  };
  return {
    has: (key: string, digest: string) => matching(key, digest) !== undefined,
    get: (key: string, digest: string) => matching(key, digest)?.result,
    done(key: string, digest: string, result?: T): void {
      const unit = { digest, result };
      try {
        const snapshot = Object.fromEntries([...units, [key, unit]]);
        writeAtomic(path, JSON.stringify({ version: 1, period, units: snapshot }) + "\n");
        units.set(key, unit);
      } catch (error) {
        // An unwritten unit is not remembered, so the next pass re-runs it; report() writes one row.
        report("write", error);
      }
    },
  };
}

export class GardenEffectsUnreadableError extends RmdError {
  constructor(readonly path: string, readonly failureClass: GardenStateFailure, detail: string) {
    super("gardener", GENERIC_EXIT_CODE, `gardener effects ${path} are ${failureClass}: ${detail}; repair or remove the file and the next pass retries`, { path, failureClass });
    this.name = "GardenEffectsUnreadableError";
  }
}

/** Only a confirmed missing file is first boot; damaged verdict evidence stops the pass. */
export function readGardenEffects(path: string): GardenEffect[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT" && lstatSync(path, { throwIfNoEntry: false }) === undefined) return [];
    throw new GardenEffectsUnreadableError(path, "unparseable", String((e as Error)?.message ?? e));
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (e) { throw new GardenEffectsUnreadableError(path, "unparseable", String((e as Error)?.message ?? e)); }
  if (!isRecord(parsed) || !Array.isArray(parsed.effects) || parsed.effects.some((e: unknown) =>
    !isRecord(e) || typeof e.id !== "string" || typeof e.actionClass !== "string" ||
    (e.verdict !== "credit" && e.verdict !== "debit") || (e.kind !== "effect" && e.kind !== "churn") ||
    typeof e.at !== "string" || !Number.isFinite(Date.parse(e.at)) ||
    (e.sequence !== undefined && (!Number.isSafeInteger(e.sequence) || (e.sequence as number) < 1))
  )) throw new GardenEffectsUnreadableError(path, "malformed", "`effects` is not a list of complete verdicts");
  return parsed.effects as GardenEffect[];
}

/** Write the overseer's pending verdicts for one gardener. The overseer never touches the gardener's
 *  own state file — a concurrent pass would overwrite it — so this file is the one seam between them. */
export function writeGardenEffects(path: string, effects: readonly GardenEffect[]): void {
  writeAtomic(path, JSON.stringify({ effects }, null, 2) + "\n");
}

/** Fold an ordered producer prefix, stopping before a class this consumer cannot acknowledge. A `measuredLater` class learns with
 *  {@link GARDEN_RECORD_WEIGHT}. */
export function foldGardenEffects<C extends string>(state: GardenState<C>, effects: readonly GardenEffect[], measuredLater: readonly C[] = []): { state: GardenState<C>; applied: GardenEffect[]; remaining: GardenEffect[] } {
  const seen = new Set(state.foldedEffects ?? []);
  const legacy = new Set(state.foldedLegacyEffects ?? ((state.foldedEffectThrough ?? 0) === 0 ? state.foldedEffects ?? [] : []));
  let foldedEffectThrough = state.foldedEffectThrough ?? 0;
  let previous = 0;
  const ids = new Set<string>();
  const sequenced = effects.some((e) => e.sequence !== undefined);
  for (const e of effects) {
    if (sequenced && (e.sequence === undefined || !Number.isSafeInteger(e.sequence) || e.sequence <= previous || ids.has(e.id))) {
      throw new GardenEffectProtocolError("gardener effects are not an ordered, unique producer prefix");
    }
    previous = e.sequence ?? 0;
    ids.add(e.id);
  }
  if (state.foldedLegacyEffects === undefined && (state.foldedEffects?.length ?? 0) >= GARDEN_FOLDED_EFFECTS_KEPT &&
    effects.some((e) => !seen.has(e.id) && (e.sequence === undefined || state.foldedEffectThrough === undefined))) {
    throw new GardenEffectProtocolError("legacy gardener receipt is unavailable beyond the retained 200 IDs");
  }
  const applied: GardenEffect[] = [];
  let remaining: GardenEffect[] = [];
  const classes = { ...state.classes };
  for (const [i, e] of effects.entries()) {
    if (e.sequence !== undefined && e.sequence <= foldedEffectThrough) continue;
    if (legacy.has(e.id) || seen.has(e.id)) {
      if (e.sequence !== undefined) foldedEffectThrough = e.sequence;
      else legacy.add(e.id);
      continue;
    }
    if (!Object.hasOwn(classes, e.actionClass)) { remaining = effects.slice(i); break; }
    const held = classes[e.actionClass as C];
    const c = e.kind === "effect" && measuredLater.includes(e.actionClass as C) ? withRecentWeight(held) : held;
    classes[e.actionClass as C] = e.verdict === "credit" ? { ...c, alpha: c.alpha + 1 } : { ...c, beta: c.beta + 1 };
    applied.push(e);
    seen.add(e.id);
    if (e.sequence === undefined) legacy.add(e.id);
    else foldedEffectThrough = e.sequence;
  }
  const foldedEffects = [...seen].slice(-GARDEN_FOLDED_EFFECTS_KEPT);
  return { state: { ...state, classes, foldedEffects, ...(legacy.size ? { foldedLegacyEffects: [...legacy] } : {}), ...(foldedEffectThrough ? { foldedEffectThrough } : {}) }, applied, remaining };
}

export type PrState = "open" | "merged" | "closed" | "unknown";
export type PendingVerdict = "none" | "waiting" | "credit" | "debit" | "released";

export interface GardenAction<C extends string> {
  class: C;
  target: string;
  reason: string;
}

export interface GardenPlan<C extends string, A extends GardenAction<C>> {
  actions: A[];
  /** Which class this pass's draw let act (at most one). */
  acting: C[];
}

/** What a land takes. W1-T12221: `sealedLanding: false` keeps an edit of a task file on its own PR. */
export interface GardenLandOpts {
  paths: string[];
  title: string;
  body: string;
  sealedLanding?: false;
}

/** W1-T12221: the files wait for the shared landing PR of task files; no PR carries them yet. */
export interface GardenLandWaiting {
  /** `filed` (W1-T12222): a checkout that files only task files holds the new file, so the filing is done. */
  waiting: { paths: string[]; stateRoot: string; filed?: true };
  /** W1-T14657: the paths of this land the plan-PR preflight refused; the rest wait. */
  refused?: GardenLandRefusal[];
}

/** W1-T14657: one path a landing did not carry because the plan-PR preflight (or its staging) refused it, with the
 *  task ids its findings and its own record name, so the gardener drops exactly the actions that filed it. */
export interface GardenLandRefusal {
  path: string;
  reason: string;
  task_ids?: string[];
  /** A timeout is a temporary lack of a verdict; it must remain eligible for a later landing. */
  timedOut?: true;
}

/** W1-T14657: a landing that refused some of its paths. `opened` is the PR carrying the paths it did not refuse;
 *  absent, nothing opened. */
export interface GardenLandRefused {
  refused: GardenLandRefusal[];
  opened?: string;
}

/** W1-T12222: what {@link landedPrUrl} returns for a filing that waits: no PR carries it yet, and this names its files. */
export const GARDEN_WAITING_FILING_PREFIX = "task-files-landing:waiting:";

/** A PR url for "opened", nothing for "not landed", or a wait. */
export type GardenLandResult = string | undefined | GardenLandWaiting | GardenLandRefused;

export function isGardenLandRefused(result: unknown): result is GardenLandRefused {
  return typeof result === "object" && result !== null && "refused" in result && !("waiting" in result);
}

export function isGardenLandWaiting(result: unknown): result is GardenLandWaiting {
  return typeof result === "object" && result !== null && "waiting" in result;
}

/** W1-T12221: the PR url of a land of new files. Only an edit waits, so a wait here is a fault, never a url.
 *  W1-T12222: except a new file from a checkout that files only task files: it waits for the sealed landing, and the
 *  filing counts as made, so the caller records it and does not file the finding again. Its reference is not a url. */
export function landedPrUrl(result: GardenLandResult, who: string): string | undefined {
  if (isGardenLandRefused(result)) return result.opened;
  if (isGardenLandWaiting(result)) {
    if (result.waiting.filed === true && result.waiting.paths.length > 0) return `${GARDEN_WAITING_FILING_PREFIX}${result.waiting.paths.join(",")}`;
    throw new Error(`${who}: a land of new files waited for the task-file landing`);
  }
  return result;
}

/** A place to make a pass's changes and land them as one PR. */
export interface GardenCheckout {
  root: string;
  /** Landing branch, when a garden reserves a task id before filing its PR. */
  branch?: string;
  /** Commit the paths and open the PR — always ready for review, never a draft. */
  land: (opts: GardenLandOpts) => string | undefined;
  dispose: () => void;
}

/** W1-T5740: the daemon's form of a checkout — the same tree, its landing and disposal awaited. */
export type GardenCheckoutAsync<W extends GardenCheckout = GardenCheckout> = Omit<W, "land" | "dispose"> & {
  land: (opts: GardenLandOpts) => Promise<GardenLandResult>;
  dispose: () => Promise<void>;
};

/** Opens a pass's checkout: the CLI's synchronous one, or the daemon's, made off the event loop. */
export type GardenWorkspacePort<W extends GardenCheckout = GardenCheckout> = () => W | Promise<GardenCheckoutAsync<W>>;

/** What a synchronous caller is handed when an async port reaches it: a promise read as a checkout. */
export const ASYNC_PORT_UNDER_SYNC_PASS = "an async garden workspace port reached a synchronous pass; drive it with its async form";

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

/** The checkout a synchronous caller can use. An async port's promise is refused, and the checkout it
 *  makes is disposed once made, so the refusal leaves no worktree behind. */
export function syncGardenWorkspace<W extends GardenCheckout>(ws: W | Promise<GardenCheckoutAsync<W>>): W {
  if (!isPromiseLike(ws)) return ws;
  throw refuseAsyncPort(ws);
}

function refuseAsyncPort(made: PromiseLike<unknown>): Error {
  Promise.resolve(made)
    .then((value) => (value as { dispose?: () => unknown } | null | undefined)?.dispose?.())
    .catch(() => {
      // The refusal already reached the caller; a port that never made a checkout leaves nothing to dispose.
    });
  return new Error(ASYNC_PORT_UNDER_SYNC_PASS);
}

/** {@link runStepsSync}, refusing an effect that returns a promise: the refusal is thrown into the steps
 *  at that yield, so a pass's own catch ledgers it rather than landing a promise as a PR url, and a
 *  checkout the refused effect makes is disposed once made. */
export function runStepsSyncOnly<R>(steps: Steps<R>): R {
  return runStepsSync(refusingPromises(steps));
}

function* refusingPromises<R>(steps: Steps<R>): Steps<R> {
  let next = steps.next();
  while (!next.done) {
    const effect = next.value;
    let value: unknown;
    try {
      value = yield () => {
        const made = effect();
        if (!isPromiseLike(made)) return made;
        throw refuseAsyncPort(made);
      };
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

/** Drives `steps` synchronously until an effect returns a promise, then awaits the rest: steps over
 *  synchronous ports finish before this returns, and steps over the daemon's async ports yield the loop. */
export function runStepsEager<R>(steps: Steps<R>): R | Promise<R> {
  let next = steps.next();
  while (!next.done) {
    let value: unknown;
    try {
      value = next.value();
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    if (isPromiseLike(value)) return resumeSteps(steps, value);
    next = steps.next(value);
  }
  return next.value;
}

async function resumeSteps<R>(steps: Steps<R>, pending: PromiseLike<unknown>): Promise<R> {
  let settled: { ok: true; value: unknown } | { ok: false; error: unknown };
  try {
    settled = { ok: true, value: await pending };
  } catch (error) {
    settled = { ok: false, error };
  }
  let next: IteratorResult<StepEffect, R> = settled.ok ? steps.next(settled.value) : steps.throw(settled.error);
  while (!next.done) {
    let value: unknown;
    try {
      value = await next.value();
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

export interface GardenerDeps<W extends GardenCheckout = GardenCheckout, P extends PrState | Promise<PrState> = PrState> {
  stateDir: string;
  /** The checkout the gardener reads its corpus from for planning (the daemon's own). */
  repoRoot: string;
  /** Directories outside the repo a spec may also read (the knowledge gardener: operator memory). */
  memoryDirs?: string[];
  openWorkspace: GardenWorkspacePort<W>;
  log: (step: string, extra?: Record<string, unknown>) => void;
  prState?: (prUrl: string) => P;
  seed?: number;
  clock?: Clock;
  /** Raises a failure streak to a person (escalate.ts); absent, the streak is ledgered only. */
  escalate?: (escalation: Escalation) => string;
  /** Closes an escalation issue the gardener itself opened and its rule no longer holds; absent, it stays open. */
  closeIssue?: (url: string, comment: string) => void | Promise<void>;
  /** What a pending PR waits on, read from local files with no GitHub call ({@link gardenPendingSignal});
   *  absent or undefined, a pending PR is paced on the clock alone. */
  pendingSignal?: (prUrl: string) => string | undefined;
  /** Stands in for a shard filer's landing guard (machine-filing.ts's `machineShardLandingGuard`): a
   *  fixture sets it to land a shape lint-plan refuses, to test what follows a landing. Production never does. */
  landingRefusal?: (root: string, paths: readonly string[]) => string | undefined;
  /** W1-T5457: lints the plan change on top of FRESH origin/main just before it lands; a fixture injects it.
   *  Absent, {@link freshMergedPlanLint} fetches and merges for real. */
  mergedPlanLint?: (root: string, paths: readonly string[]) => MergedPlanLintFailure | undefined | Promise<MergedPlanLintFailure | undefined>;
  /** Closes a held decision PR the pass releases unjudged, with `reason` as its comment, so a released
   *  PR never sits open beside the fresh refresh that supersedes it. Production wires
   *  {@link gardenClosePr}; absent, the release is ledgered and the PR is left open. */
  closePr?: (prUrl: string, reason: string) => GardenCloseOutcome | Promise<GardenCloseOutcome>;
}

/** What closing a released garden PR did; a refusal names why the PR was left open. */
export type GardenCloseOutcome = { closed: true } | { closed: false; reason: string };

/** The first plan file whose merged result would not load, and why. */
export interface MergedPlanLintFailure {
  file: string;
  message: string;
}

const isPlanShard = (p: string): boolean => p.startsWith("plan/") && (p.endsWith(".yaml") || p.endsWith(".yml"));

/** W1-T17239: the plan files that hold tasks. Every other plan/ yaml (`plan/policy.yaml`, a goal, a feedback entry) is a
 *  mapping or a list of something else, and reading one as a task list refused every change of it. */
const isTaskFile = (p: string): boolean => isPlanShard(p) && /^[^/]+\/tasks(?:\.d\/.+)?\.ya?ml$/.test(p);

/** W1-T5457: lint the plan as it would stand once `changes` (path -> merged text) land on `base` (path -> text
 *  of fresh origin/main's plan blobs). Pure. Only plan/ yaml paths are checked: a parse or duplicate-key
 *  error in a changed file, or a task id a changed task file now shares with another, is the first failure. */
export function lintMergedPlanChange(input: { base: Record<string, string>; changes: Record<string, string> }): MergedPlanLintFailure | undefined {
  const merged: Record<string, string> = { ...input.base };
  const checked = Object.keys(input.changes).filter((p) => isPlanShard(p));
  for (const p of checked) merged[p] = input.changes[p]!;
  for (const file of checked.filter((p) => !isTaskFile(p)).sort()) {
    try {
      parseYaml(merged[file]!);
    } catch (e) {
      // Reported, not swallowed: the caller refuses the landing with this file and the parser's own words.
      return { file, message: `not valid YAML: ${String((e as Error)?.message ?? e)}` };
    }
  }
  const owner = new Map<string, string>();
  for (const file of Object.keys(merged).filter((p) => isTaskFile(p)).sort()) {
    let ids: string[];
    try {
      ids = parseTasksFromYaml(merged[file]!, file).map((t) => t.id);
    } catch (e) {
      // A file this change did not touch that is already broken on main is not this change's doing.
      if (!checked.includes(file)) continue;
      return { file, message: String((e as Error)?.message ?? e) };
    }
    for (const id of ids) {
      const earlier = owner.get(id);
      if (earlier !== undefined && earlier !== file && (checked.includes(file) || checked.includes(earlier))) {
        return { file, message: `duplicate task id '${id}' (${file} collides with ${earlier})` };
      }
      owner.set(id, file);
    }
  }
  return undefined;
}

/** W1-T5457: the real landing lint — fetch origin/main now, three-way merge each plan path this change
 *  touches (ancestor = the checkout's HEAD, ours = fresh main, theirs = the working file), and lint the
 *  result. A path outside plan/ costs nothing. */
export function freshMergedPlanLint(root: string, paths: readonly string[]): MergedPlanLintFailure | undefined {
  const planPaths = paths.filter((p) => isPlanShard(p));
  if (planPaths.length === 0) return undefined;
  const git = (...args: string[]) => hostWorktreeGit(root, args, { maxBuffer: 1 << 26 });
  const show = (ref: string, p: string): string | undefined => {
    try {
      return hostWorktreeGit(root, ["show", `${ref}:${p}`], { maxBuffer: 1 << 26 });
    } catch {
      // deliberate: a path absent at that ref is a legitimate "does not exist there", not a failure.
      return undefined;
    }
  };
  git("fetch", "-q", "origin", "main");
  const base: Record<string, string> = {};
  for (const p of git("ls-tree", "-r", "--name-only", "origin/main", "--", "plan/").split("\n").filter((f) => isPlanShard(f))) base[p] = show("origin/main", p) ?? "";
  const changes: Record<string, string> = {};
  const dir = mkdtempSync(join(tmpdir(), "rmd-merged-plan-lint-"));
  try {
    for (const p of planPaths) {
      const theirs = readFileSync(join(root, p), "utf8");
      const ours = base[p];
      const ancestor = show("HEAD", p);
      if (ours === undefined || ancestor === undefined || ours === ancestor) {
        changes[p] = theirs;
        continue;
      }
      const f = (n: string, text: string) => (writeFileSync(join(dir, n), text), join(dir, n));
      const r = spawnSync("git", ["merge-file", "-p", f("ours", ours), f("ancestor", ancestor), f("theirs", theirs)], { encoding: "utf8", maxBuffer: 1 << 26 });
      if (r.status !== 0) return { file: p, message: r.status === null ? "git merge-file failed" : "merge conflict against fresh origin/main" };
      changes[p] = r.stdout;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return lintMergedPlanChange({ base, changes });
}

function tarField(header: Buffer, start: number, length: number): string {
  const field = header.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString("utf8");
}

function tarOctal(header: Buffer): number {
  const raw = header.subarray(124, 136).toString("ascii").split("\0", 1)[0]!.trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error("plan archive has an invalid tar size");
  return Number.parseInt(raw, 8);
}

function paxPath(data: Buffer): string | undefined {
  let offset = 0;
  let path: string | undefined;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) throw new Error("plan archive has an invalid pax record");
    const length = Number(data.subarray(offset, space).toString("ascii"));
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > data.length) {
      throw new Error("plan archive has an invalid pax record length");
    }
    const record = data.subarray(space + 1, offset + length - 1);
    const equals = record.indexOf(0x3d);
    if (equals >= 0 && record.subarray(0, equals).toString("ascii") === "path") path = record.subarray(equals + 1).toString("utf8");
    offset += length;
  }
  return path;
}

function planFilesFromTar(archive: string): Record<string, string> {
  const bytes = Buffer.from(archive, "latin1");
  const files: Record<string, string> = {};
  let offset = 0;
  let localPath: string | undefined;
  let globalPath: string | undefined;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = tarOctal(header);
    const start = offset + 512;
    const end = start + size;
    if (end > bytes.length) throw new Error("plan archive ended inside a tar entry");
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]!);
    const name = tarField(header, 0, 100);
    const prefix = tarField(header, 345, 155);
    const headerPath = prefix ? `${prefix}/${name}` : name;
    const data = bytes.subarray(start, end);
    if (type === "x") localPath = paxPath(data);
    else if (type === "g") globalPath = paxPath(data) ?? globalPath;
    else if (type === "L") localPath = data.toString("utf8").replace(/\0.*$/s, "");
    else {
      const path = localPath ?? globalPath ?? headerPath;
      localPath = undefined;
      if ((type === "0" || type === "7") && isPlanShard(path)) files[path] = data.toString("utf8");
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** Async default for daemon passes: one fresh archive read, then only changed-path ancestors. */
export async function freshMergedPlanLintAsync(root: string, paths: readonly string[]): Promise<MergedPlanLintFailure | undefined> {
  const planPaths = paths.filter((p) => isPlanShard(p));
  if (planPaths.length === 0) return undefined;
  const git = (...args: string[]) => hostWorktreeGitAsync(root, args, { maxBuffer: 1 << 26 });
  await git("fetch", "-q", "origin", "main");
  const archive = await hostWorktreeGitAsync(root, ["archive", "--format=tar", "origin/main", "plan/"], { encoding: "latin1", maxBuffer: 1 << 28 });
  const base = planFilesFromTar(archive);
  const changes: Record<string, string> = {};
  const dir = await mkdtemp(join(tmpdir(), "rmd-merged-plan-lint-"));
  try {
    for (const p of planPaths) {
      const theirs = await readFile(join(root, p), "utf8");
      const ours = base[p];
      let ancestor: string | undefined;
      try {
        ancestor = await git("show", `HEAD:${p}`);
      } catch {
        // deliberate: a file new in this change has no ancestor at HEAD; that is absence, not failure.
        ancestor = undefined;
      }
      if (ours === undefined || ancestor === undefined || ours === ancestor) {
        changes[p] = theirs;
        continue;
      }
      const file = async (name: string, text: string): Promise<string> => {
        const path = join(dir, name);
        await writeFile(path, text);
        return path;
      };
      const [oursPath, ancestorPath, theirsPath] = await Promise.all([
        file("ours", ours), file("ancestor", ancestor), file("theirs", theirs),
      ]);
      try {
        changes[p] = await git("merge-file", "-p", oursPath, ancestorPath, theirsPath);
      } catch {
        // deliberate: a non-zero merge-file exit means conflict, reported as a lint failure below.
        return { file: p, message: "merge conflict against fresh origin/main" };
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return lintMergedPlanChange({ base, changes });
}

/** Gives back a reserved id whose filing never reached a PR; a minter without it only leaves the hole. */
export interface GardenTaskIdRelease {
  release?: (taskId: string, reason: string) => void;
  releaseAsync?: (taskId: string, reason: string) => Promise<void>;
  /** The sha this minter left the id's reservation at, while it holds it. */
  heldSha?: (taskId: string) => string | undefined;
  /** W1-T17987: may a retry file under this remembered id? False when another writer holds it, a task file names it,
   *  or neither can be read; the filing then mints another. A minter without it reuses the id as it is. */
  retake?: (kept: RememberedTaskId, branch: string) => boolean;
  retakeAsync?: (kept: RememberedTaskId, branch: string) => Promise<boolean>;
}

export type GardenTaskIdMinter = ((branch: string) => string) & { async?: (branch: string) => Promise<string> } & GardenTaskIdRelease;

type GardenLandState = "unstarted" | "in_flight" | "not_opened" | "opened" | "waiting" | "threw";

interface HeldGardenIds {
  mint: GardenTaskIdMinter;
  ids: string[];
  land: GardenLandState;
  /** W1-T12834: the finding (origin key) each id was prepared for, when the pass named one. */
  findings: Map<string, string>;
}

/** W1-T12834: the ids refused findings hold, by origin key. */
export type RefusedFindingIds = Record<string, { id: string; branch: string; at: string; sha?: string }>;

/** W1-T12834: the finding an action files — the `origin:` key its task carries. An action with none names no finding
 *  that outlives the pass, so its id is minted and released as before. */
export function gardenFindingKey(action: GardenAction<string>): string | undefined {
  const origin = (action as { origin?: unknown }).origin;
  return typeof origin === "string" && origin !== "" ? origin : undefined;
}

/** W1-T14640: an action a refused landing was attributed to. `path` is its own task shard in the landing, when it had
 *  one, and `blob` that shard's bytes in the planning checkout then; with no shard, `blob` is the action itself.
 *  `digest` is the bytes of its lone draft, when it was drafted alone. */
interface RefusedGardenAction {
  path?: string;
  blob: string;
  digest?: string;
  at: string;
}

/** W1-T14640: an action's identity across passes: the finding it files, else its class and target. */
function gardenActionKey(action: GardenAction<string>): string {
  return gardenFindingKey(action) ?? `${action.class}:${action.target}`;
}

/** W1-T14640: the landed shard named for the target task or the draft's reserved id. */
function gardenActionShard(target: string, paths: readonly string[]): string | undefined {
  return paths.find((p) => /\.ya?ml$/.test(p) && (basename(p).startsWith(`${target}-`) || basename(p).replace(/\.ya?ml$/, "") === target));
}

/** W1-T14640: what a refused action's record is matched on: its shard's bytes in the planning checkout, or itself. */
function refusedActionBlob(repoRoot: string, action: GardenAction<string> | undefined, path: string | undefined): string {
  const h = createHash("sha256");
  if (path === undefined) h.update(`action\0${JSON.stringify(action)}`);
  else h.update(`shard\0${path}\0${existsSync(join(repoRoot, path)) ? readFileSync(join(repoRoot, path), "utf8") : "\u0001absent"}`);
  return h.digest("hex");
}

/** How long a refused new record is left out before it is tried again (W1-T20379). A refused edit is tried again once its shard
 *  changes, but a record that was never filed has no shard to change, while the drafter, the check or the plan may have. */
export const GARDEN_REFUSAL_RETRY_MS = 3 * 24 * 3_600_000;

/** Whether a refusal still holds back `action`, or with none any filing under its key that has a shard of its own. */
const refusalHolds = (r: RefusedGardenAction | undefined, action: GardenAction<string> | undefined, repoRoot: string, now: number): r is RefusedGardenAction =>
  r !== undefined && r.blob === refusedActionBlob(repoRoot, action, r.path) &&
  !(r.path !== undefined && !existsSync(join(repoRoot, r.path)) && now - Date.parse(r.at) >= GARDEN_REFUSAL_RETRY_MS);

/** W1-T20379: when the filing for `origin` was refused, while that refusal still holds it back. A garden that offers one finding a
 *  pass asks this, so it goes on to its next finding. An unreadable state fails the pass, as it does everywhere else. */
export function gardenRefusedAt(deps: Pick<GardenerDeps, "stateDir" | "repoRoot" | "clock">, name: string): (origin: string) => string | undefined {
  const records = readGardenState(gardenStatePath(deps.stateDir, name), []).refusedActions ?? {};
  const now = (deps.clock ?? systemClock).now();
  return (origin) => {
    const r = records[origin];
    // A record with no shard is matched on the whole action, and its redraft is judged by its bytes.
    return r?.path !== undefined && refusalHolds(r, undefined, deps.repoRoot, now) ? r.at : undefined;
  };
}

/** W1-T14640: of one class's actions, those on offer to a draft. An action a refused landing was attributed to is
 *  left out while its record matches — except a lone action with no shard of its own, whose redraft the byte guard
 *  judges as before. */
function gardenOffered<C extends string, A extends GardenAction<C>>(actions: A[], state: GardenState<C>, repoRoot: string, now: number): { offered: A[]; dropped: string[] } {
  const records = state.refusedActions ?? {};
  const refused = (a: A): boolean => refusalHolds(records[gardenActionKey(a)], a, repoRoot, now);
  const open = actions.filter((a) => !refused(a));
  const lone = open.length === 0 && actions.length === 1 && records[gardenActionKey(actions[0]!)]!.path === undefined;
  return lone ? { offered: actions, dropped: [] } : { offered: open, dropped: actions.filter(refused).map(gardenActionKey) };
}

/** W1-T14640: the actions a pass drafts: those on offer, or while a refused landing's actions are suspects, the first
 *  half of the suspects still on offer (log2(n) drafts). */
function gardenDraft<C extends string, A extends GardenAction<C>>(plan: GardenPlan<C, A>, state: GardenState<C>, repoRoot: string, now: number): { plan: GardenPlan<C, A>; dropped: string[]; bisecting: boolean } {
  const { offered, dropped } = gardenOffered(plan.actions, state, repoRoot, now);
  const suspects = new Set(state.refusedSuspects?.keys ?? []);
  const suspected = offered.filter((a) => suspects.has(gardenActionKey(a)));
  const actions = suspected.length > 0 ? suspected.slice(0, Math.ceil(suspected.length / 2)) : offered;
  return { plan: { ...plan, actions }, dropped, bisecting: suspected.length > 0 };
}

/**
 * W1-T14640: what a refused landing of `drafted` leaves the state. A lone action is refused alone and recorded. Of
 * several, an action whose shard the refusal's text names is recorded; else, inside a bisection, the refused half
 * becomes the suspects, and a byte-identical redraft of a refused landing starts one. A new draft refused whole is
 * tried whole again, as before, unless the refusal is `exact`. `lint` is a merged-plan lint refusal, which records a lone action only while bisecting.
 */
function attributeGardenRefusal<C extends string>(
  state: GardenState<C>, drafted: readonly GardenAction<C>[], paths: readonly string[], repoRoot: string, at: string,
  refusal: { outcome: GardenLandingRefusedError["outcome"] | "lint"; text?: string; digest?: string; exact?: ExactGardenRefusal },
): { state: GardenState<C>; recorded: string[]; suspects?: string[] } {
  const keys = drafted.map(gardenActionKey);
  const suspects = state.refusedSuspects?.keys ?? [];
  const bisecting = keys.length > 0 && keys.every((k) => suspects.includes(k));
  const shard = (a: GardenAction<C>) => refusal.exact?.shardsByFinding.get(gardenActionKey(a)) ?? gardenActionShard(a.target, paths);
  const record = (list: readonly GardenAction<C>[], digest?: string): GardenState<C> => {
    const next = { ...(state.refusedActions ?? {}) };
    for (const a of list) {
      const path = shard(a);
      next[gardenActionKey(a)] = { ...(path === undefined ? {} : { path }), blob: refusedActionBlob(repoRoot, a, path), ...(digest === undefined ? {} : { digest }), at };
    }
    return { ...state, refusedActions: next, ...(bisecting ? { refusedSuspects: undefined } : {}) };
  };
  if (drafted.length === 1) {
    if (refusal.outcome === "lint" && !bisecting) return { state, recorded: [] };
    return { state: record(drafted, refusal.digest), recorded: keys };
  }
  const named = drafted.filter((a) => {
    const path = shard(a);
    return path !== undefined && (refusal.exact?.paths.includes(path) ?? refusal.text?.includes(path));
  });
  // W1-T14657: the plan-PR preflight named these paths itself, so naming every drafted shard is a verdict, not a guess.
  if (named.length > 0 && (refusal.exact !== undefined || named.length < drafted.length)) return { state: record(named), recorded: named.map(gardenActionKey) };
  if (bisecting || refusal.outcome === "repeat") return { state: { ...state, refusedSuspects: { keys, at } }, recorded: [], suspects: keys };
  return { state, recorded: [] };
}

interface ExactGardenRefusal {
  paths: readonly string[];
  shardsByFinding: ReadonlyMap<string, string>;
}

/** W1-T14640: a landing of `drafted` opened or waits: none of its actions is refused or suspect any longer. */
function clearLandedActions<C extends string>(state: GardenState<C>, drafted: readonly GardenAction<C>[]): GardenState<C> {
  const keys = new Set(drafted.map(gardenActionKey));
  const records = Object.fromEntries(Object.entries(state.refusedActions ?? {}).filter(([k]) => !keys.has(k)));
  const suspects = (state.refusedSuspects?.keys ?? []).filter((k) => !keys.has(k));
  return {
    ...state,
    refusedActions: Object.keys(records).length > 0 ? records : undefined,
    refusedSuspects: suspects.length > 0 ? { keys: suspects, at: state.refusedSuspects!.at } : undefined,
  };
}

/** W1-T12834: what a pass tells its filing's preparation: the plan's actions and the ids refused findings hold. */
const gardenFindingIds = new WeakMap<object, { name: string; actions: readonly GardenAction<string>[]; held: RefusedFindingIds }>();
/** The minter each garden last reserved through, so an id whose finding left the inventory can be given back. */
const gardenMinters = new Map<string, GardenTaskIdMinter>();

/** Which finding each of `count` ids is for: every action, every action carrying no draft of its own, or the first
 *  alone. Any other count cannot be told apart, so its ids are minted fresh as before. */
function mintedFindings(actions: readonly GardenAction<string>[], count: number): (string | undefined)[] {
  const fresh = actions.filter((a) => !(a as { draft?: unknown }).draft);
  const keys = (count === actions.length ? actions : count === fresh.length ? fresh : count === 1 ? actions.slice(0, 1) : []).map(gardenFindingKey);
  const named = keys.filter((k) => k !== undefined);
  return keys.length === count && new Set(named).size === named.length ? keys : [];
}

type GardenFilingWorkspace = Pick<GardenCheckout, "branch"> & { land?: (opts: GardenLandOpts) => unknown };

/** Ids a workspace's filing reserved, and how far its landing got: only a landing that never pushed may release them. */
const gardenHeldIds = new WeakMap<object, HeldGardenIds>();

function trackGardenIds(ws: GardenFilingWorkspace, mint: GardenTaskIdMinter): HeldGardenIds {
  const known = gardenHeldIds.get(ws);
  if (known) return known;
  const held: HeldGardenIds = { mint, ids: [], land: "unstarted", findings: new Map() };
  gardenHeldIds.set(ws, held);
  const land = ws.land;
  if (typeof land === "function") {
    ws.land = (opts) => {
      held.land = "in_flight";
      let out: unknown;
      try {
        out = land.call(ws, opts);
      } catch (e) {
        held.land = "threw";
        throw e;
      }
      const settle = (url: unknown) => ((held.land = isGardenLandWaiting(url) ? "waiting" : (isGardenLandRefused(url) ? url.opened : url) ? "opened" : "not_opened"), url);
      if (!isPromiseLike(out)) return settle(out);
      return Promise.resolve(out).then(settle, (e: unknown) => {
        held.land = "threw";
        throw e;
      });
    };
  }
  return held;
}

/** CLI preparation stays synchronous; the daemon awaits every reservation before any tree write. */
export function prepareGardenTaskIds(ws: GardenFilingWorkspace, count: number, mint: GardenTaskIdMinter, async = false): string[] | Promise<string[]> {
  if (count === 0) return [];
  if (!ws.branch) throw new Error("gardener: filing workspace has no branch for task-id reservation (no reservation branch)");
  const branch = ws.branch;
  const held = trackGardenIds(ws, mint);
  // W1-T12834: a finding a refused landing already minted for files under that id again, on the branch that holds it.
  const pass = gardenFindingIds.get(ws);
  if (pass) gardenMinters.set(pass.name, mint);
  const keys = pass ? mintedFindings(pass.actions, count) : [];
  // W1-T17987: the refusal may have released that id's ref, so the minter confirms it still holds the id, or takes it again.
  const prior = (i: number): RememberedTaskId | undefined => {
    const kept = keys[i] === undefined ? undefined : pass!.held[keys[i]!];
    return kept?.branch === branch ? { taskId: kept.id, sha: kept.sha } : undefined;
  };
  const keep = (i: number, id: string) => {
    held.ids.push(id);
    if (keys[i] !== undefined) held.findings.set(id, keys[i]!);
    return id;
  };
  if (!async) {
    return Array.from({ length: count }, (_, i) => {
      const kept = prior(i);
      return keep(i, kept && (mint.retake?.(kept, branch) ?? true) ? kept.taskId : mint(branch));
    });
  }
  return (async () => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const kept = prior(i);
      const usable = kept !== undefined && (await (mint.retakeAsync ?? mint.retake)?.(kept, branch) ?? true);
      ids.push(keep(i, usable ? kept.taskId : await (mint.async ?? mint)(branch)));
    }
    return ids;
  })();
}

/**
 * W1-T12834: what a filing leaves of the refused findings' ids. A refused landing keeps each finding's id for its
 * retry and takes it out of the release; a landing that opened or waits carries its ids, and any other end releases
 * them, so either way the finding holds nothing more. Returns the ids now held and those a finding stopped holding.
 */
function settleFindingIds(ws: object, prior: RefusedFindingIds, refused: boolean, branch: string | undefined, at: string): { held: RefusedFindingIds; dropped: string[] } {
  const ids = gardenHeldIds.get(ws);
  const held = { ...prior };
  const used = new Set(ids?.findings.keys() ?? []);
  for (const [id, key] of ids?.findings ?? []) {
    const sha = ids!.mint.heldSha?.(id);
    if (refused && branch !== undefined) held[key] = { id, branch, at: prior[key]?.id === id ? prior[key]!.at : at, ...(sha === undefined ? {} : { sha }) };
    else delete held[key];
  }
  if (refused && ids) ids.ids = ids.ids.filter((id) => !ids.findings.has(id));
  const kept = new Set(Object.values(held).map((f) => f.id));
  return { held, dropped: Object.values(prior).map((f) => f.id).filter((id) => !kept.has(id) && !used.has(id)) };
}

/** W1-T12834: gives back ids no finding holds any longer, through the minter that reserved them. Never throws. */
function giveBackFindingIds(name: string, ids: readonly string[], reason: string, async: boolean): void | Promise<void> {
  const mint = gardenMinters.get(name);
  if (!mint || ids.length === 0) return;
  if (async && mint.releaseAsync) return Promise.all(ids.map((id) => mint.releaseAsync!(id, reason))).then(() => undefined, () => undefined);
  for (const id of ids) {
    try {
      mint.release?.(id, reason);
    } catch (error) {
      // deliberate: the minter's release ledgers its own failure, and one refusal must not keep the other ids.
      void error;
    }
  }
}

/**
 * Releases every id {@link prepareGardenTaskIds} reserved through `ws` when its filing ended before a
 * push: a gate refused it, its preflight refused the landing, or it threw first. A landing that opened,
 * is in flight or threw keeps its ids, since a branch or PR may carry them. Idempotent; never throws.
 */
export function releaseGardenTaskIds(ws: object, reason: string, async: boolean): void | Promise<void> {
  const held = gardenHeldIds.get(ws);
  if (!held || held.ids.length === 0 || (held.land !== "unstarted" && held.land !== "not_opened")) return;
  const ids = held.ids.splice(0);
  if (async && held.mint.releaseAsync) {
    return Promise.all(ids.map((id) => held.mint.releaseAsync!(id, reason))).then(() => undefined, () => undefined);
  }
  for (const id of ids) {
    try {
      held.mint.release?.(id, reason);
    } catch {
      /* the minter's release records its own failure; one refusal must not keep the others */
    }
  }
}

/** One reservation as {@link GardenMintBudget} saw it: how long it took, or how long it had run when its limit ended it. */
type GardenMintDuration = { ms: number; timed_out?: true };

/** W1-T20239: the file in an instance's state directory where its processes share those durations. */
export function gardenMintDurationsPath(stateDir: string): string {
  return join(stateDir, "garden-mint-durations.json");
}

/** The recorded durations, oldest first. A record that is missing, unreadable or damaged holds none: the first limit is
 *  then the poll cadence, and the next reservation writes the record anew. */
function readGardenMintDurations(path: string): GardenMintDuration[] {
  let recorded: unknown;
  try {
    recorded = (JSON.parse(readFileSync(path, "utf8")) as { durations?: unknown } | null)?.durations;
  } catch (error) {
    void error; // missing, unreadable and not JSON have the one remedy above
    return [];
  }
  const usable = (entry: unknown): entry is GardenMintDuration => {
    const ms = (entry as GardenMintDuration | null)?.ms;
    return typeof ms === "number" && Number.isFinite(ms) && ms > 0;
  };
  return Array.isArray(recorded) && recorded.every(usable) ? recorded : [];
}

/** Rolling p95 with three times the observed duration; first use inherits the poll cadence.
 *  W1-T20239: each gardener runs in a process of its own, so with a `path` the durations are kept there and every process
 *  starts from what the others saw. Such a limit never falls below the poll cadence, which each process used until then. */
export class GardenMintBudget {
  private durations: GardenMintDuration[] = [];
  constructor(private readonly pollIntervalMs: () => number, private readonly path?: string) {
    if (path !== undefined) this.durations = readGardenMintDurations(path);
  }
  boundMs(): number {
    if (this.durations.length === 0) return this.pollIntervalMs();
    const sorted = this.durations.map(({ ms }) => ms).sort((a, b) => a - b);
    // The p95 of a full window passes over one long call, so the timeouts since the last success count by themselves:
    // the next limit is always longer than the one that just ended a reservation.
    const lastSuccess = this.durations.findLastIndex((seen) => !seen.timed_out);
    const longest = Math.max(sorted[Math.ceil(sorted.length * 0.95) - 1]!, ...this.durations.slice(lastSuccess + 1).map(({ ms }) => ms));
    return this.path === undefined ? 3 * longest : Math.max(3 * longest, this.pollIntervalMs());
  }
  observe(elapsedMs: number, timedOut = false): void {
    // Without a record a stopped reservation trains nothing (W1-T9703): this process is the only one to learn from it.
    if (!(elapsedMs > 0) || (timedOut && this.path === undefined)) return;
    const recorded = this.path === undefined ? [] : readGardenMintDurations(this.path); // another gardener may have added to it
    this.durations = [...(recorded.length ? recorded : this.durations).slice(-31), { ms: elapsedMs, ...(timedOut ? { timed_out: true as const } : {}) }];
    if (this.path === undefined) return;
    try {
      writeAtomic(this.path, JSON.stringify({ durations: this.durations }) + "\n");
    } catch (error) {
      void error; // the id is reserved whether or not its duration is kept; this process still uses it
    }
  }
}

export class GardenMintTimedOutError extends RmdError {
  constructor(readonly elapsedMs: number, readonly boundMs: number) {
    super("gardener", GENERIC_EXIT_CODE, `task-id reservation exceeded its ${boundMs} ms bound`, { elapsedMs, boundMs });
    this.name = "GardenMintTimedOutError";
  }
}

export function recordGardenMintTimeout(error: unknown, name: string, log: GardenerDeps["log"]): void {
  if (error instanceof GardenMintTimedOutError) log("garden.mint_timed_out", { spec: name, elapsed_ms: error.elapsedMs, bound_ms: error.boundMs });
}

export interface GardenSpec<C extends string, I, A extends GardenAction<C>, W extends GardenCheckout> {
  /** Ledger prefix, state-file stem and off-switch prefix (upper-cased). */
  name: string;
  classes: readonly C[];
  /** Classes judged by their PR's outcome rather than a metric, with the reason the PR says. */
  review?: Partial<Record<C, string>>;
  /** Classes the metric does not measure, judged by their PR's decision like `review` but not a
   *  person's call, so their PR carries no review note (W1-T5825: the gate tally never sees a defuse). */
  decision?: readonly C[];
  /** W1-T19759: classes whose PR only files work. Closing it is a debit. Merging it settles the PR and credits nothing: the
   *  overseer credits or debits the class once it has measured the filed fix ({@link GardenEffect}). */
  measuredLater?: readonly C[];
  cheapFingerprint: () => string;
  inventory: () => I;
  /** Daemon-only inventory work that needs network or another awaited read; sync callers remain fail-closed. */
  inventoryAsync?: () => Promise<I>;
  fingerprint: (inventory: I) => string;
  /** True when the inventory itself shows the work is still undone (a ci-friction cause no plan task
   *  tracks), so a matching fingerprint from a pass that landed nothing is not trusted as done. */
  unfinished?: (inventory: I) => boolean;
  /** The evidence a class without `review` is judged on, read from the current inventory. */
  metric?: (inventory: I, actionClass: C) => Outcome;
  /** Every action any class could take now. Called after the class draws, with the same rng and class records. */
  candidates: (inventory: I, rng: () => number, declined?: readonly DeclinedGardenTarget<string>[], classes?: Readonly<GardenState<C>["classes"]>) => A[];
  /** W1-T20379: the origins a garden of one finding a pass left out because their filing was refused ({@link gardenRefusedAt}). They
   *  are still in the inventory, so their records and their ids are kept. */
  setAside?: (inventory: I) => readonly string[];
  /** W1-T15073: an action that cannot wait on a draw (a deadline, not a preference). When a candidate
   *  satisfies it, that candidate's class acts this pass whatever the classes drew. */
  preempt?: (action: A) => boolean;
  /** The targets a landed PR records on its pending, which its close declines; absent, a close remembers none. */
  pendingTargets?(plan: GardenPlan<C, A>): GardenTarget<C>[];
  scorecard: (inventory: I, plan: GardenPlan<C, A>) => Record<string, unknown>;
  /** Reserve the plan's IDs before apply; actions that file nothing reserve nothing. */
  prepare?(workspace: W, plan: GardenPlan<C, A>, async: boolean): readonly string[] | Promise<readonly string[]>;
  apply: (workspace: W, plan: GardenPlan<C, A>, scorecard: Record<string, unknown>, heldIds?: readonly string[]) => GardenLandOpts | undefined;
  /** A garden that files plan shards names lint-plan's verdict on its landing here, normally
   *  machine-filing.ts's `machineShardLandingRefusal`. A refusal is a recorded filing failure, so a
   *  draft lint-plan would refuse never opens as a red PR (#10446, #10457). */
  landingRefusal?: (root: string, paths: readonly string[]) => string | undefined;
}

/** A new class starts optimistic (Beta(3, 1)): it acts most passes until its outcomes say otherwise. */
export function initialGardenState<C extends string>(classes: readonly C[]): GardenState<C> {
  return { classes: Object.fromEntries(classes.map((c) => [c, { alpha: 3, beta: 1 }])) as Record<C, ClassRecord> };
}

export function gardenStatePath(stateDir: string, name: string): string {
  return join(stateDir, `${name}-gardener.json`);
}

/** Why an EXISTING state file could not be trusted: `unparseable` is bytes that are not JSON (or cannot
 *  be read), `malformed` is JSON that is not a gardener state. A missing file is neither: it is first boot. */
export type GardenStateFailure = "unparseable" | "malformed";

/** An existing state file the gardener cannot trust. Resetting it to the optimistic prior would forget a
 *  pending PR and open a duplicate, so the pass fails with this instead and leaves the file for repair. */
export class GardenStateUnreadableError extends RmdError {
  readonly path: string;
  readonly failureClass: GardenStateFailure;
  constructor(path: string, failureClass: GardenStateFailure, detail: string) {
    super("gardener", GENERIC_EXIT_CODE, `gardener state ${path} is ${failureClass}: ${detail}; repair or remove the file and the next pass retries`, { path, failureClass });
    this.name = "GardenStateUnreadableError";
    this.path = path;
    this.failureClass = failureClass;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isOutcome = (v: unknown): boolean => isRecord(v) && isCount(v.trials) && isCount(v.successes);
const isTarget = (v: unknown): v is Record<string, unknown> => isRecord(v) && typeof v.class === "string" && typeof v.target === "string" && (v.into === undefined || typeof v.into === "string");
const isDeclined = (v: unknown): boolean => isTarget(v) && typeof v.declinedAt === "string" && (v.prNumber === null || Number.isSafeInteger(v.prNumber));

/** The first structural fault in a parsed state, or `undefined`. Optional fields may be absent (an older
 *  record), a class the spec has added since may be absent (it is initialized), but nothing present may
 *  be the wrong shape: a pass acts on every one of these. */
function gardenStateFault(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return "the file is not a JSON object";
  if (!isRecord(parsed.classes)) return "`classes` is missing or not an object";
  for (const [name, c] of Object.entries(parsed.classes)) {
    if (!isRecord(c) || !isCount(c.alpha) || !isCount(c.beta)) return `class \`${name}\` has no numeric alpha and beta`;
  }
  const { pending, lastPass, lastCheap, filingFailures, refusedLanding, foldedEffects, foldedLegacyEffects, foldedEffectThrough, declinedTargets } = parsed;
  if (pending !== undefined) {
    if (!isRecord(pending) || typeof pending.prUrl !== "string") return "`pending` has no PR url";
    if (typeof pending.actionClass !== "string" || !(pending.actionClass in parsed.classes)) return "`pending` names a class the record does not hold";
    if (!isOutcome(pending.baseline) || (pending.atMerge !== undefined && !isOutcome(pending.atMerge))) return "`pending` has a malformed baseline";
    if (pending.mergeSeenAt !== undefined && typeof pending.mergeSeenAt !== "string") return "`pending.mergeSeenAt` is not a timestamp";
    if (pending.targets !== undefined && (!Array.isArray(pending.targets) || !pending.targets.every(isTarget))) return "`pending.targets` is not a list of targets";
  }
  const waiting = parsed.waiting;
  if (waiting !== undefined) {
    if (!isRecord(waiting) || !Array.isArray(waiting.paths) || waiting.paths.some((p) => typeof p !== "string") || typeof waiting.stateRoot !== "string") return "`waiting` has no paths and state root";
    if (typeof waiting.actionClass !== "string" || !(waiting.actionClass in parsed.classes) || !isOutcome(waiting.baseline)) return "`waiting` names no class and baseline";
    if (typeof waiting.since !== "string" || (waiting.targets !== undefined && (!Array.isArray(waiting.targets) || !waiting.targets.every(isTarget)))) return "`waiting` is malformed";
  }
  if (declinedTargets !== undefined && (!Array.isArray(declinedTargets) || !declinedTargets.every(isDeclined))) return "`declinedTargets` is not a list of declined targets";
  if (parsed.pendingRecordedAt !== undefined && (typeof parsed.pendingRecordedAt !== "string" || !Number.isFinite(Date.parse(parsed.pendingRecordedAt)))) return "`pendingRecordedAt` is not a timestamp";
  if (parsed.idleSince !== undefined && (!isRecord(parsed.idleSince) || !Object.values(parsed.idleSince).every((v) => typeof v === "string" && Number.isFinite(Date.parse(v))))) return "`idleSince` is not a timestamp per class";
  if (lastPass !== undefined && (!isRecord(lastPass) || typeof lastPass.fingerprint !== "string" || (lastPass.landed !== undefined && typeof lastPass.landed !== "string"))) return "`lastPass` is not a fingerprint";
  if (lastCheap !== undefined && typeof lastCheap !== "string") return "`lastCheap` is not a string";
  if (filingFailures !== undefined && (!isRecord(filingFailures) || !isCount(filingFailures.count) || typeof filingFailures.lastAt !== "string" || typeof filingFailures.reason !== "string")) return "`filingFailures` is malformed";
  if (refusedLanding !== undefined && (!isRecord(refusedLanding) || typeof refusedLanding.digest !== "string" || typeof refusedLanding.at !== "string")) return "`refusedLanding` is malformed";
  const findingIds = parsed.refusedFindingIds;
  if (findingIds !== undefined && (!isRecord(findingIds) || Object.values(findingIds).some((f) => !isRecord(f) ||
    typeof f.id !== "string" || typeof f.branch !== "string" || typeof f.at !== "string"))) return "`refusedFindingIds` is malformed";
  const actions = parsed.refusedActions;
  if (actions !== undefined && (!isRecord(actions) || Object.values(actions).some((r) => !isRecord(r) || typeof r.blob !== "string" || typeof r.at !== "string" ||
    (r.path !== undefined && typeof r.path !== "string") || (r.digest !== undefined && typeof r.digest !== "string")))) return "`refusedActions` is malformed";
  const suspects = parsed.refusedSuspects;
  if (suspects !== undefined && (!isRecord(suspects) || !Array.isArray(suspects.keys) || suspects.keys.some((k) => typeof k !== "string") || typeof suspects.at !== "string")) return "`refusedSuspects` is malformed";
  const held = parsed.heldRefusals;
  if (held !== undefined && (!isRecord(held) || typeof held.fingerprint !== "string" || !Array.isArray(held.actions) || held.actions.some((k) => typeof k !== "string"))) return "`heldRefusals` is malformed";
  if (foldedEffects !== undefined && (!Array.isArray(foldedEffects) || foldedEffects.some((id) => typeof id !== "string"))) return "`foldedEffects` is not a list of ids";
  if (foldedLegacyEffects !== undefined && (!Array.isArray(foldedLegacyEffects) || foldedLegacyEffects.some((id) => typeof id !== "string"))) return "`foldedLegacyEffects` is not a list of ids";
  if (foldedEffectThrough !== undefined && (!Number.isSafeInteger(foldedEffectThrough) || (foldedEffectThrough as number) < 0)) return "`foldedEffectThrough` is not a sequence";
  return undefined;
}

/** The recorded state; a MISSING file is first boot and gets the optimistic prior. An existing file that
 *  cannot be read, parsed or validated throws {@link GardenStateUnreadableError} — never the prior. */
export function readGardenState<C extends string>(path: string, classes: readonly C[]): GardenState<C> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    // existsSync also returns false when a parent directory is inaccessible. Only a confirmed
    // missing file is first boot; every other read failure must stop the pass.
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return initialGardenState(classes);
    throw new GardenStateUnreadableError(path, "unparseable", String((e as Error)?.message ?? e));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new GardenStateUnreadableError(path, "unparseable", String((e as Error)?.message ?? e));
  }
  const fault = gardenStateFault(parsed);
  if (fault) throw new GardenStateUnreadableError(path, "malformed", fault);
  return { ...initialGardenState(classes), ...(parsed as GardenState<C>), classes: { ...initialGardenState(classes).classes, ...(parsed as GardenState<C>).classes } };
}

/** BACKSTOP: how long a merged metric-judged PR may wait for a conclusive metric before it is
 *  released unjudged. The gate tally only grows on a `measured` report, and #9019 waited a day of
 *  `partial` ones while every other class, defuse included, sat idle (W1-T5825). */
export const GARDEN_PENDING_RELEASE_MS = 24 * 3_600_000;

/** BACKSTOP: an open decision PR releases its lane unjudged after a day from recording (W1-T5842). */
export const GARDEN_DECISION_PENDING_RELEASE_MS = 24 * 3_600_000;

/**
 * Judge the pending class, if any, on its own metric `now`. A closed (unmerged) PR is a debit. After
 * the merge, the success rate SINCE the merge is compared with the rate before the pass; the class is
 * credited or debited only once the difference exceeds one standard error, and otherwise waits. With a
 * `clock`, an inconclusive metric after {@link GARDEN_PENDING_RELEASE_MS} is `released`:
 * neither credit nor debit, so a frozen metric cannot hold every other class.
 */
export function judgeGardenPending<C extends string>(state: GardenState<C>, now: Outcome, prState: PrState, clock?: Clock): { state: GardenState<C>; verdict: PendingVerdict; trials?: number; difference?: number } {
  const pending = state.pending;
  if (!pending) return { state, verdict: "none" };
  const settle = (credit: boolean): { state: GardenState<C>; verdict: PendingVerdict } => {
    const c = state.classes[pending.actionClass];
    const classes = { ...state.classes, [pending.actionClass]: credit ? { ...c, alpha: c.alpha + 1 } : { ...c, beta: c.beta + 1 } };
    return { state: { ...state, classes, pending: undefined }, verdict: credit ? "credit" : "debit" };
  };
  if (prState === "closed") return settle(false);
  if (prState !== "merged") return { state, verdict: "waiting" };
  if (!pending.atMerge) return { state: { ...state, pending: { ...pending, atMerge: now, ...(clock ? { mergeSeenAt: clock.iso() } : {}) } }, verdict: "waiting" };
  const trials = now.trials - pending.atMerge.trials;
  const before = pending.baseline.trials > 0 ? pending.baseline.successes / pending.baseline.trials : 0.5;
  const difference = trials > 0 ? (now.successes - pending.atMerge.successes) / trials - before : undefined;
  if (difference !== undefined) {
    const se = Math.sqrt(Math.max(before * (1 - before), 1 / (4 * trials)) / trials);
    if (difference > se) return settle(true);
    if (-difference > se) return settle(false);
  }
  if (!clock) return { state, verdict: "waiting" };
  // A merge pinned before the stamp existed is stamped now, so its bound starts at this pass.
  if (!pending.mergeSeenAt) return { state: { ...state, pending: { ...pending, mergeSeenAt: clock.iso() } }, verdict: "waiting" };
  if (clock.now() - Date.parse(pending.mergeSeenAt) < GARDEN_PENDING_RELEASE_MS) return { state, verdict: "waiting" };
  return { state: { ...state, pending: undefined }, verdict: "released",
    ...(difference !== undefined ? { trials, difference } : {}) };
}

/** Merges credit and closes debit; with a clock, an overdue open decision PR releases unjudged. */
/** `measuredLater`: a merge settles the PR and credits nothing. */
export function judgeGardenDecision<C extends string>(state: GardenState<C>, prState: PrState, clock?: Clock, measuredLater = false): { state: GardenState<C>; verdict: PendingVerdict } {
  const pending = state.pending;
  if (!pending) return { state, verdict: "none" };
  if (prState === "open" && clock && state.pendingRecordedAt && clock.now() - Date.parse(state.pendingRecordedAt) >= GARDEN_DECISION_PENDING_RELEASE_MS) {
    return { state: { ...state, pending: undefined, pendingRecordedAt: undefined }, verdict: "released" };
  }
  if (prState !== "merged" && prState !== "closed") return { state, verdict: "waiting" };
  const c = state.classes[pending.actionClass];
  const credit = prState === "merged";
  if (credit && measuredLater) return { state: { ...state, pending: undefined, pendingRecordedAt: undefined }, verdict: "released" };
  const classes = { ...state.classes, [pending.actionClass]: credit ? { ...c, alpha: c.alpha + 1 } : { ...c, beta: c.beta + 1 } };
  return { state: { ...state, classes, pending: undefined, pendingRecordedAt: undefined }, verdict: credit ? "credit" : "debit" };
}

/** Whether `c` is judged by its PR's decision (merged credits, closed debits) rather than a metric. */
function judgedByDecision<C extends string>(spec: Pick<GardenSpec<C, never, GardenAction<C>, GardenCheckout>, "review" | "decision" | "measuredLater">, c: C): boolean {
  return Boolean(spec.review?.[c]) || spec.decision?.includes(c) === true || spec.measuredLater?.includes(c) === true;
}

/** The evidence a metric-judged class is read on; a spec that leaves a class unreviewed must say how. */
function metricOf<C extends string, I>(spec: { name: string; metric?: (inventory: I, actionClass: C) => Outcome }, inventory: I, actionClass: C): Outcome {
  if (!spec.metric) throw new Error(`gardener ${spec.name}: class ${actionClass} has no review and the spec has no metric`);
  return spec.metric(inventory, actionClass);
}

/**
 * How long a class may have something to do and land nothing before it gets one turn whatever its record says (W1-T20367).
 * A class learns only from what it lands, so without this a run of debits would end its evidence, and with it the class.
 */
export const GARDEN_TRIAL_AFTER_MS = 3 * 24 * 3_600_000;

/** The class that has waited longest past {@link GARDEN_TRIAL_AFTER_MS}, if any. A class judged by a decision is never due:
 *  its debit is a person closing its PR, which is a no and not a poor measurement. */
export function gardenTrialDue<C extends string>(
  spec: Pick<GardenSpec<C, never, GardenAction<C>, GardenCheckout>, "classes" | "review" | "decision" | "measuredLater">, state: GardenState<C>, now: number): C | undefined {
  const waited = (c: C) => now - Date.parse(state.idleSince?.[c] ?? "");
  return spec.classes.filter((c) => (spec.measuredLater?.includes(c) || !judgedByDecision(spec, c)) && waited(c) >= GARDEN_TRIAL_AFTER_MS)
    .sort((a, b) => waited(b) - waited(a))[0];
}

/** The waits after a pass that chose with no PR in flight. A class waits while it has something to do; landing ends its wait,
 *  and a due class that could land nothing waits anew, so it does not call for a full read on every tick. */
function idleAfter<C extends string>(state: GardenState<C>, candidates: readonly GardenAction<C>[], landed: C | undefined, trial: C | undefined, at: string): GardenState<C>["idleSince"] {
  const idle: Partial<Record<C, string>> = {};
  for (const { class: c } of candidates) idle[c] = (c === trial && landed === undefined ? undefined : state.idleSince?.[c]) ?? at;
  if (landed !== undefined) delete idle[landed];
  return idle;
}

/**
 * Every class draws from its record; of those that drew at least even odds, the ONE with the highest
 * draw and something to do acts this pass, so each outcome is credited to exactly one class. The
 * draws come before `candidates` is called, so both share one seeded sequence. W1-T15073: a candidate
 * `preempt` accepts (in a class not switched off) makes its class act instead; with none, the draw decides.
 */
export function planGarden<C extends string, A extends GardenAction<C>>(opts: {
  classes: readonly C[];
  state: GardenState<C>;
  rng: () => number;
  candidates: () => A[];
  switchedOff?: (c: C) => boolean;
  preempt?: (action: A) => boolean;
  /** Of one class's candidates, those that can preempt the draw; absent, all of them. */
  offered?: (classActions: A[]) => A[];
  /** Whether a class with candidates can act on its draw. */
  canAct?: (classActions: A[]) => boolean;
  /** W1-T20367: a class due one turn whatever it draws. An urgent action still goes first. */
  trial?: C;
}): GardenPlan<C, A> {
  const draws = opts.classes.map((c) => ({ c, draw: opts.switchedOff?.(c) ? -1 : sampleBeta({ ...opts.state.classes[c], mean: 0 }, opts.rng) }));
  const due = (d: { c: C; draw: number }) => Number(d.c === opts.trial && d.draw >= 0);
  const eligible = draws.filter((d) => d.draw >= 0.5 || due(d)).sort((a, b) => due(b) - due(a) || b.draw - a.draw).map((d) => d.c);
  const all = opts.candidates();
  // An urgent action preempts only while its draft would offer it, else its class takes the pass without it.
  const onOffer = (a: A): boolean => opts.offered?.(all.filter((b) => b.class === a.class)).includes(a) ?? true;
  const urgent = opts.preempt
    ? all.find((a) => opts.preempt!(a) && !opts.switchedOff?.(a.class) && onOffer(a))
    : undefined;
  const chosen = urgent ? urgent.class : eligible.find((c) => {
    const actions = all.filter((a) => a.class === c);
    return actions.length > 0 && (opts.canAct?.(actions) ?? true);
  });
  return { actions: chosen ? all.filter((a) => a.class === chosen) : [], acting: chosen ? [chosen] : [] };
}

/** The note a reviewed class's PR opens with: why its outcome is the verdict. It is never held — it
 *  is reviewed and auto-merges like every fleet PR, and closing it is how a person declines it. */
export function judgedByOutcomeNote(name: string, actionClass: string, why: string, measuredLater = false): string {
  if (measuredLater) {
    return `**Judged by its effect.** The ${name} gardener's \`${actionClass}\` changes are judged by whether the filed work helps, once that is measured: ${why} This PR is reviewed and auto-merges like every fleet PR; close it to decline, which debits the class. A merge alone credits nothing.\n\n`;
  }
  return `**Judged by its outcome.** The ${name} gardener's \`${actionClass}\` changes are judged by whether this PR merges: ${why} It is reviewed and auto-merges like every fleet PR; close it to decline — a merge credits the class, a close debits it.\n\n`;
}

/** Where a landed PR stands, read over REST with the given fetcher. */
export function gardenPrState(owner: string, repo: string, prUrl: string, fetch: (args: string[]) => Promise<unknown>): PrState | Promise<PrState>;
export function gardenPrState(owner: string, repo: string, prUrl: string, fetch: (args: string[]) => unknown): PrState;
export function gardenPrState(owner: string, repo: string, prUrl: string, fetch: (args: string[]) => unknown): PrState | Promise<PrState> {
  return runStepsEager(gardenPrStateSteps(owner, repo, prUrl, fetch));
}

const GARDEN_PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/;

/** The repository a PR url names, with the given owner and repo for a url that names none. */
export function gardenPrRepository(prUrl: string, fallback: { owner: string; repo: string }): { owner: string; repo: string } {
  const at = GARDEN_PR_URL.exec(prUrl);
  return at ? { owner: at[1], repo: at[2] } : fallback;
}

function gardenPrAt(owner: string, repo: string, prUrl: string): { owner: string; repo: string; n: string | undefined } {
  return { ...gardenPrRepository(prUrl, { owner, repo }), n: GARDEN_PR_URL.exec(prUrl)?.[3] ?? /\/pull\/(\d+)/.exec(prUrl)?.[1] };
}

function* gardenPrStateSteps(owner: string, repo: string, prUrl: string, fetch: (args: string[]) => unknown): Steps<PrState> {
  const at = gardenPrAt(owner, repo, prUrl);
  const n = at.n;
  if (!n) return "unknown";
  try {
    const pr = (yield* step(() => fetch(["api", `repos/${at.owner}/${at.repo}/pulls/${n}`]))) as { merged?: boolean; state?: string };
    return pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open";
  } catch {
    // deliberate: an unreadable PR is "unknown", which keeps the pending class waiting, never judged on a guess.
    return "unknown";
  }
}

/** The real `gh` write a garden close makes, off the event loop. */
export async function defaultGardenGhRun(args: readonly string[]): Promise<void> {
  await execFileAsync("gh", [...args], { encoding: "utf8" });
}

const isBotLogin = (user: unknown): boolean => {
  const u = user !== null && typeof user === "object" ? user as { login?: unknown; type?: unknown } : undefined;
  return u !== undefined && (u.type === "Bot" || (typeof u.login === "string" && u.login.endsWith("[bot]")));
};

/** Closes a released garden PR only when it is still open, bot-authored, and no review, review comment
 *  or Conversation-tab comment by a non-bot author exists: a person's open conversation is never ended
 *  by a garden. The Conversation tab is the issue-comments endpoint; the pulls endpoints never list it. */
export async function gardenClosePr(
  owner: string, repo: string, prUrl: string, reason: string,
  fetch: (args: string[]) => unknown | Promise<unknown>, run: (args: readonly string[]) => Promise<void> = defaultGardenGhRun,
): Promise<GardenCloseOutcome> {
  const at = gardenPrAt(owner, repo, prUrl);
  const n = at.n;
  if (!n) return { closed: false, reason: "no PR number in the url" };
  const pr = await fetch(["api", `repos/${at.owner}/${at.repo}/pulls/${n}`]) as { state?: unknown; merged?: unknown; user?: unknown } | null;
  if (pr?.state !== "open" || pr.merged === true) return { closed: false, reason: "the PR is no longer open" };
  if (!isBotLogin(pr.user)) return { closed: false, reason: "the PR has a non-bot author" };
  const sources = [
    { path: `pulls/${n}/reviews`, label: "reviews" },
    { path: `pulls/${n}/comments`, label: "review comments" },
    { path: `issues/${n}/comments`, label: "conversation comments" },
  ] as const;
  for (const { path, label } of sources) {
    const rows = await fetch(["api", `repos/${at.owner}/${at.repo}/${path}?per_page=100`]);
    if (!Array.isArray(rows) || rows.length >= 100) return { closed: false, reason: `${label} unreadable or unbounded` };
    if (rows.some((row) => isBotLogin((row as { user?: unknown } | null)?.user) === false))
      return { closed: false, reason: `a non-bot author's ${label} keep a conversation open` };
  }
  await run(["pr", "close", prUrl, "--comment", reason]);
  return { closed: true };
}

/** How long a ledger-reading gardener's cheap fingerprint holds. The live ledger grows every second, so
 *  a fingerprint over its size or mtime never matched, and each poll re-read the whole union on the
 *  event loop — 2026-09-29 profile: 57 s of every 300 s in the ci-friction and test gardeners. */
export const GARDEN_LEDGER_BUCKET_MS = 3_600_000;

/** The ledger half of a cheap fingerprint: an hour bucket, never the live file's size or mtime. */
export function gardenLedgerBucket(clock: Clock): number {
  return Math.floor(clock.now() / GARDEN_LEDGER_BUCKET_MS);
}

/** A failed filing's first retry waits this long; each further consecutive failure doubles it. */
export const GARDEN_FILING_RETRY_BASE_MS = 15 * 60_000;
const GARDEN_FILING_RETRY_MAX_MS = 24 * 3_600_000;
/** The consecutive failure that is raised to a person — earlier ones are retried quietly. */
export const GARDEN_FILING_ESCALATE_AT = 3;

/** When a gardener whose filings keep failing may try again; `undefined` when nothing failed. */
export function gardenFilingRetryAt(failures: GardenState<string>["filingFailures"]): number | undefined {
  if (!failures) return undefined;
  const wait = Math.min(GARDEN_FILING_RETRY_BASE_MS * 2 ** (failures.count - 1), GARDEN_FILING_RETRY_MAX_MS);
  return Date.parse(failures.lastAt) + wait;
}

/**
 * A pass whose inventory threw, and the cheap inputs it threw over. Without it a failing inventory left
 * no `lastCheap`, so the garden was due on EVERY poll and re-read its whole corpus to fail the same way.
 * OBSERVED 2026-10-09 10:52-11:54Z on the fleet host: ci-friction ran 47 passes for 1,505 s of child time,
 * every one ending `ci-friction.gardener_failed` (workflow ownership ambiguous for ci-gate) after reading
 * the full ledger union. Kept beside the state file, so a failed pass still leaves the prior receipt intact.
 */
export interface GardenInventoryFailure {
  cheap: string;
  /** When this streak of failures began; the retry wait grows with it. */
  firstAt: string;
  lastAt: string;
  count: number;
  reason: string;
}

export function gardenInventoryFailurePath(stateDir: string, name: string): string {
  return join(stateDir, `${name}-gardener-inventory-failure.json`);
}

/** The first retry over unchanged inputs waits one daemon poll. */
export const GARDEN_INVENTORY_RETRY_BASE_MS = 60_000;
/** Each further retry also waits this fraction of the time the streak has been failing: proportional, not capped. */
export const GARDEN_INVENTORY_RETRY_DIVISOR = 4;

/** The recorded failure; an absent or damaged record is no failure, so the pass runs and reports itself. */
export function readGardenInventoryFailure(stateDir: string, name: string): GardenInventoryFailure | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(gardenInventoryFailurePath(stateDir, name), "utf8"));
    if (!isRecord(parsed) || typeof parsed.cheap !== "string" || typeof parsed.reason !== "string" || !isCount(parsed.count) ||
        !Number.isFinite(Date.parse(String(parsed.firstAt))) || !Number.isFinite(Date.parse(String(parsed.lastAt)))) return undefined;
    return parsed as unknown as GardenInventoryFailure;
  } catch {
    // deliberate: no readable failure record means nothing defers the pass.
    return undefined;
  }
}

/** When a garden whose inventory failed may read it again over the SAME cheap inputs. */
export function gardenInventoryRetryAt(failure: GardenInventoryFailure): number {
  const first = Date.parse(failure.firstAt);
  const last = Date.parse(failure.lastAt);
  return last + GARDEN_INVENTORY_RETRY_BASE_MS + Math.max(0, last - first) / GARDEN_INVENTORY_RETRY_DIVISOR;
}

/** A recorded failure defers the pass only while the cheap inputs are the ones it failed over. */
function inventoryFailureHolds(failure: GardenInventoryFailure | undefined, cheap: string, nowMs: number): boolean {
  return failure !== undefined && failure.cheap === cheap && nowMs < gardenInventoryRetryAt(failure);
}

/**
 * PACING A PENDING PR. A pass over a pending PR asks GitHub for its state and, on unchanged cheap inputs, does
 * nothing else, so it can only learn something when the PR could have moved: its head, its open row (a merge or
 * a close drops it from the open list) or main. OBSERVED 2026-10-09 on the fleet host: gate and export were due
 * on every poll while a PR was pending, about 55-60 passes an hour each and about 550 s of child CPU an hour.
 * Each pending pass records what it saw here. The next one is due when that `signal` moves, when a release
 * clock elapses, or after a growing share of the quiet time: no fixed ceiling, and any change snaps it back.
 */
export const GARDEN_PENDING_QUIET_DIVISOR = 4;

export interface GardenPendingWatch {
  prUrl: string;
  /** What the pending PR waits on, read without a GitHub call ({@link gardenPendingSignal}); absent when unreadable. */
  signal?: string;
  lastPassAt: string;
  /** When the signal last moved (or the watch began); the quiet span runs from here to `lastPassAt`. */
  quietSince: string;
}

export function gardenPendingWatchPath(stateDir: string, name: string): string {
  return join(stateDir, `${name}-gardener-pending-watch.json`);
}

/** The recorded watch; an absent or damaged record is none, so the next poll runs a pass. */
export function readGardenPendingWatch(stateDir: string, name: string): GardenPendingWatch | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(gardenPendingWatchPath(stateDir, name), "utf8"));
    if (!isRecord(parsed) || typeof parsed.prUrl !== "string" || (parsed.signal !== undefined && typeof parsed.signal !== "string") ||
        !Number.isFinite(Date.parse(String(parsed.lastPassAt))) || !Number.isFinite(Date.parse(String(parsed.quietSince)))) return undefined;
    return parsed as unknown as GardenPendingWatch;
  } catch {
    // deliberate: no readable watch means nothing has slowed the pending pass down yet.
    return undefined;
  }
}

const PR_NOT_OPEN = "pr:not-open";

/** What a pending PR waits on, from the board's persisted open-PR snapshot and origin/main's ref: the PR's
 *  head and update stamp while it is open, `not-open` once it leaves the open list, and main's sha. */
export function gardenPendingSignal(
  prUrl: string,
  openRows: ReadonlyArray<{ url: string; headRefOid: string; updatedAt: string }> | undefined,
  mainSha: string | undefined,
): string {
  const row = openRows?.find((r) => r.url === prUrl);
  const pr = openRows === undefined ? "pr:unknown" : row ? `pr:${row.headRefOid}@${row.updatedAt}` : PR_NOT_OPEN;
  return `${pr} main:${mainSha ?? "unknown"}`;
}

/** When a pending PR's clock-driven release (a merged metric's, or the decision backstop) comes due; undefined for none. */
function pendingReleaseAt<C extends string>(state: GardenState<C>): number | undefined {
  const pending = state.pending;
  if (pending?.mergeSeenAt !== undefined) return Date.parse(pending.mergeSeenAt) + GARDEN_PENDING_RELEASE_MS;
  return state.pendingRecordedAt === undefined ? undefined : Date.parse(state.pendingRecordedAt) + GARDEN_DECISION_PENDING_RELEASE_MS;
}

/** Whether a pass over a pending PR could learn anything, reading only local files. A release clock is due once,
 *  by the first pass after it elapses: a merged metric that keeps "waiting" past it re-reads the same inputs. */
function pendingPassDue<C extends string>(state: GardenState<C>, name: string, deps: Pick<GardenerDeps, "stateDir" | "pendingSignal">, nowMs: number): boolean {
  const prUrl = state.pending!.prUrl;
  const watch = readGardenPendingWatch(deps.stateDir, name);
  if (watch === undefined || watch.prUrl !== prUrl) return true;
  const last = Date.parse(watch.lastPassAt);
  const releaseAt = pendingReleaseAt(state);
  if (releaseAt !== undefined && nowMs >= releaseAt && last < releaseAt) return true;
  const signal = deps.pendingSignal?.(prUrl);
  if (signal !== undefined && signal !== watch.signal) return true;
  return nowMs - last >= Math.max(0, last - Date.parse(watch.quietSince)) / GARDEN_PENDING_QUIET_DIVISOR;
}

/** W1-T19794: the part of {@link pendingPassDue} that a garden's own pace never holds: no pass has watched this PR yet, its
 *  release clock ran out, or it left the open list, so the lane it holds can be given back. */
function pendingSettleDue<C extends string>(state: GardenState<C>, name: string, deps: Pick<GardenerDeps, "stateDir" | "pendingSignal">, nowMs: number): boolean {
  const prUrl = state.pending!.prUrl;
  const watch = readGardenPendingWatch(deps.stateDir, name);
  if (watch === undefined || watch.prUrl !== prUrl) return true;
  const releaseAt = pendingReleaseAt(state);
  if (releaseAt !== undefined && nowMs >= releaseAt && Date.parse(watch.lastPassAt) < releaseAt) return true;
  const left = (signal: string | undefined): boolean => signal?.startsWith(PR_NOT_OPEN) === true;
  return left(deps.pendingSignal?.(prUrl)) && !left(watch.signal);
}

/** After a pass: record what a still-pending PR was seen waiting on, or drop the watch once nothing is pending. */
function notePendingWatch(name: string, classes: readonly string[], deps: Pick<GardenerDeps, "stateDir" | "pendingSignal" | "clock">): void {
  const path = gardenPendingWatchPath(deps.stateDir, name);
  try {
    const pending = readGardenState(gardenStatePath(deps.stateDir, name), classes).pending;
    if (!pending) {
      rmSync(path, { force: true });
      return;
    }
    const at = (deps.clock ?? systemClock).iso();
    const prior = readGardenPendingWatch(deps.stateDir, name);
    const signal = deps.pendingSignal?.(pending.prUrl);
    const moved = prior === undefined || prior.prUrl !== pending.prUrl || (signal !== undefined && signal !== prior.signal);
    const watch: GardenPendingWatch = { prUrl: pending.prUrl, ...(signal === undefined ? {} : { signal }), lastPassAt: at, quietSince: moved ? at : prior.quietSince };
    writeAtomic(path, JSON.stringify(watch) + "\n");
  } catch {
    // deliberate: an unwritable watch leaves the next poll due, which is the behaviour before pacing existed.
  }
}

function gardenFilingEscalation(name: string,failures: NonNullable<GardenState<string>["filingFailures"]>): Escalation {
  return {
    class: "BLOCKED",
    taskId: `${name}-gardener`,
    summary: `the ${name} gardener's filing has failed ${failures.count} times in a row`,
    detail: `Each pass had work, but nothing landed: opening its PR failed, or a guard or the plan-PR preflight refused the draft. Latest reason:\n\n${failures.reason}\n\nIt keeps retrying with a doubling wait and never lands a refused draft's bytes again; the ledger's \`${name}.garden_filing_failed\` and \`${name}.landing_repeat_skipped\` rows carry each attempt.`,
    options: [
      { label: "fix-filing", detail: "repair what the latest reason names; the next retry then lands on its own" },
      { label: "switch-off", detail: `touch state/${name.toUpperCase()}_OFF-<class> to stop the class` },
    ],
    recommendation: "fix-filing",
    headDedup: "independent",
  };
}

/**
 * Whether a pass of `spec` would do anything, read the way {@link runGarden} reads it before its first
 * expensive step, and writing nothing. Waiting overseer effects are always due (the pass folds them); a
 * pending PR is due when what it waits on moved or its paced wait elapsed ({@link GARDEN_PENDING_QUIET_DIVISOR});
 * a filing retry wait is not; otherwise only a changed cheap fingerprint is. A
 * daemon spawning each pass as its own process asks this first, so an idle garden costs a file read
 * rather than a process boot. An unreadable state file throws, and the caller runs the pass, which logs it.
 */
export function gardenPassDue<C extends string>(
  spec: Pick<GardenSpec<C, unknown, GardenAction<C>, GardenCheckout>, "name" | "classes" | "cheapFingerprint">,
  deps: Pick<GardenerDeps, "stateDir" | "clock" | "pendingSignal"> & {
    /** W1-T19794: whether the garden's own pace still holds it. It delays a look at changed inputs or at a PR that is still
     *  open: never a verdict, a PR that closed or merged, a filing in flight, or the fresh look the overseer's heal asks for. */
    ownPaceHolds?: () => boolean;
  },
): boolean {
  const state = readGardenState(gardenStatePath(deps.stateDir, spec.name), spec.classes);
  if (existsSync(gardenEffectsPath(deps.stateDir, spec.name))) return true;
  if ((gardenFilingRetryAt(state.filingFailures) ?? 0) > (deps.clock ?? systemClock).now()) return false;
  const ownPaceHolds = state.lastCheap !== undefined && (deps.ownPaceHolds?.() ?? false);
  if (state.pending && (ownPaceHolds ? pendingSettleDue : pendingPassDue)(state, spec.name, deps, (deps.clock ?? systemClock).now())) return true;
  if (state.waiting) return true;
  const cheap = spec.cheapFingerprint();
  if (inventoryFailureHolds(readGardenInventoryFailure(deps.stateDir, spec.name), cheap, (deps.clock ?? systemClock).now())) return false;
  return state.lastCheap !== cheap && !ownPaceHolds;
}

/**
 * Whether a pass of `spec` would read its inventory (W1-T5668), mirroring every return {@link gardenPassSteps}
 * takes before `spec.inventory()` and writing nothing. `gardenPassDue` is true for the whole life of a pending
 * PR, yet the pass then returns on an unchanged cheap fingerprint without reading the inventory, so a caller
 * that builds the inventory first (the config gardener's off-loop 60-day read) pays for nothing. Waiting
 * overseer effects answer true, because the pass folds them and may change what it does. `prState` is the
 * pending PR's state, already resolved by the caller, since this read is synchronous; a settled PR is
 * judged without an inventory, and a merged metric-judged one is read on its terminal or release clock.
 */
export function gardenNeedsInventory<C extends string>(
  spec: Pick<GardenSpec<C, unknown, GardenAction<C>, GardenCheckout>, "name" | "classes" | "cheapFingerprint" | "review" | "decision">,
  deps: Pick<GardenerDeps, "stateDir" | "clock">,
  prState?: PrState,
): boolean {
  const state = readGardenState(gardenStatePath(deps.stateDir, spec.name), spec.classes);
  if (existsSync(gardenEffectsPath(deps.stateDir, spec.name))) return true;
  const clock = deps.clock ?? systemClock;
  if ((gardenFilingRetryAt(state.filingFailures) ?? 0) > clock.now()) return false;
  const cheap = spec.cheapFingerprint();
  if (inventoryFailureHolds(readGardenInventoryFailure(deps.stateDir, spec.name), cheap, clock.now())) return false;
  // A decision-judged merge or a closed PR is judged and, on an unchanged fingerprint, returns unread; neither
  // can be a merged metric-judged pending, so the terminal and release terms below are false for them.
  const metricPending = state.pending && !judgedByDecision(spec, state.pending.actionClass) && prState === "merged" ? state.pending : undefined;
  const terminalMetric = metricPending !== undefined && !metricPending.atMerge;
  const releaseDue = metricPending?.atMerge !== undefined &&
    (!metricPending.mergeSeenAt || clock.now() - Date.parse(metricPending.mergeSeenAt) >= GARDEN_PENDING_RELEASE_MS);
  const decisionReleaseDue = state.pending && judgedByDecision(spec, state.pending.actionClass) && prState === "open" &&
    state.pendingRecordedAt !== undefined && clock.now() - Date.parse(state.pendingRecordedAt) >= GARDEN_DECISION_PENDING_RELEASE_MS;
  return state.lastCheap !== cheap || terminalMetric || releaseDue || Boolean(decisionReleaseDue);
}

/** What one pass did. */
export interface GardenPassResult<C extends string, A extends GardenAction<C>> {
  ran: boolean;
  plan?: GardenPlan<C, A>;
  prUrl?: string;
  scorecard?: Record<string, unknown>;
}

export function gardenQuietReason(seenCount: number, dropped: readonly string[]): "nothing_to_do" | "refused" | "lost_draw" {
  if (seenCount === 0) return "nothing_to_do";
  return dropped.length > 0 ? "refused" : "lost_draw";
}

/** A settled pending frees the lane. A `lastPass` that landed nothing was recorded while the pending
 *  held every class, so its candidates were seen but never offered; forgetting it lets them act. */
function heldPassForgotten<C extends string>(state: GardenState<C>): GardenState<C> {
  return state.lastPass?.landed === undefined ? { ...state, lastPass: undefined } : state;
}

/** One pass of the gardener `spec` describes, over a synchronous workspace port. Returns what it did. */
export function runGarden<C extends string, I, A extends GardenAction<C>, W extends GardenCheckout>(
  spec: GardenSpec<C, I, A, W>,
  deps: GardenerDeps<W>,
): GardenPassResult<C, A> {
  return runStepsSyncOnly(gardenPassSteps(spec, { ...deps, mergedPlanLint: deps.mergedPlanLint ?? freshMergedPlanLint }));
}

/** {@link runGarden} with its checkout made, landed and disposed off the event loop (W1-T5740): the
 *  same steps, so the same rows, state and refusals. */
export function runGardenAsync<C extends string, I, A extends GardenAction<C>, W extends GardenCheckout>(
  spec: GardenSpec<C, I, A, W>,
  deps: GardenerDeps<W, PrState | Promise<PrState>>,
): Promise<GardenPassResult<C, A>> {
  return runStepsAsync(gardenPassSteps(spec, { ...deps, mergedPlanLint: deps.mergedPlanLint ?? freshMergedPlanLintAsync }, true));
}

function* gardenPassSteps<C extends string, I, A extends GardenAction<C>, W extends GardenCheckout>(
  spec: GardenSpec<C, I, A, W>,
  deps: GardenerDeps<W, PrState | Promise<PrState>>,
  async = false,
): Steps<GardenPassResult<C, A>> {
  try {
    return yield* gardenPassBody(spec, deps, async);
  } finally {
    notePendingWatch(spec.name, spec.classes, deps);
  }
}

function* gardenPassBody<C extends string, I, A extends GardenAction<C>, W extends GardenCheckout>(
  spec: GardenSpec<C, I, A, W>,
  deps: GardenerDeps<W, PrState | Promise<PrState>>,
  async: boolean,
): Steps<GardenPassResult<C, A>> {
  const statePath = gardenStatePath(deps.stateDir, spec.name);
  let state = readGardenState(statePath, spec.classes);
  // The overseer's verdicts reach the Beta record here, at the start of a pass, from a file it owns.
  const effectsPath = gardenEffectsPath(deps.stateDir, spec.name);
  const pendingEffects = readGardenEffects(effectsPath);
  if (pendingEffects.length > 0) {
    const folded = foldGardenEffects(state, pendingEffects, spec.measuredLater);
    state = folded.state;
    writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
    if (folded.remaining.length > 0) writeGardenEffects(effectsPath, folded.remaining);
    else rmSync(effectsPath, { force: true });
    if (folded.applied.length > 0) deps.log(`${spec.name}.gardener_effects_folded`, { verdicts: folded.applied.map((e) => `${e.kind}:${e.verdict}:${e.actionClass}`), classes: state.classes });
  }
  if ((gardenFilingRetryAt(state.filingFailures) ?? 0) > (deps.clock ?? systemClock).now()) return { ran: false };
  const cheap = spec.cheapFingerprint();
  const clock = deps.clock ?? systemClock;
  if (state.waiting) {
    const settled = settleGardenWaiting(spec, state, clock, deps.log);
    if (settled !== state) writeAtomic(statePath, JSON.stringify(settled, null, 2) + "\n");
    state = settled;
  }
  const pendingBefore = state.pending;
  const prState = pendingBefore ? (yield* step(() => deps.prState?.(pendingBefore.prUrl) ?? "unknown")) : undefined;
  if (pendingBefore && judgedByDecision(spec, pendingBefore.actionClass) && prState === "open" && state.pendingRecordedAt === undefined) {
    state = { ...state, pendingRecordedAt: clock.iso() };
    writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
  }
  // Closing any PR is a debit and declines its targets; a reviewed class credits its merge; neither reads the corpus.
  if (pendingBefore && (prState === "closed" || (judgedByDecision(spec, pendingBefore.actionClass) && prState === "merged"))) {
    const judged = judgeGardenDecision(state, prState, undefined, spec.measuredLater?.includes(pendingBefore.actionClass));
    state = heldPassForgotten(prState === "closed" ? rememberDeclined(judged.state, pendingBefore, clock.iso()) : judged.state);
    writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
    if (judged.verdict === "released") deps.log(`${spec.name}.pending_released`, { pr_url: pendingBefore.prUrl, action_class: pendingBefore.actionClass, reason: "merged; the filed work is measured later" });
    else deps.log(`${spec.name}.gardener_judged`, { verdict: judged.verdict, classes: state.classes });
    if (state.lastCheap === cheap) return { ran: false };
  }
  // A metric class needs one inventory at merge to pin its baseline. Later observations follow
  // the cheap input cadence even when the action fingerprint stays the same. An open or unreadable
  // PR within its backstop need not force an expensive read.
  const metricPending = state.pending && !judgedByDecision(spec, state.pending.actionClass) && prState === "merged" ? state.pending : undefined;
  const terminalMetric = metricPending !== undefined && !metricPending.atMerge;
  // A frozen metric's release (or its first stamp) is due on the clock, not on a changed input.
  const releaseDue = metricPending?.atMerge !== undefined &&
    (!metricPending.mergeSeenAt || clock.now() - Date.parse(metricPending.mergeSeenAt) >= GARDEN_PENDING_RELEASE_MS);
  const decisionReleaseDue = state.pending && judgedByDecision(spec, state.pending.actionClass) && prState === "open" &&
    state.pendingRecordedAt !== undefined && clock.now() - Date.parse(state.pendingRecordedAt) >= GARDEN_DECISION_PENDING_RELEASE_MS;
  // A wait ends on the clock too: a lost draw recorded these same inputs as seen.
  const trial = state.pending || state.waiting ? undefined : gardenTrialDue(spec, state, clock.now());
  if (state.lastCheap === cheap && !terminalMetric && !releaseDue && !decisionReleaseDue && trial === undefined) return { ran: false };
  // An inventory that threw over these same inputs throws again; it is retried on a growing wait, and at
  // once when an input changes.
  const failure = readGardenInventoryFailure(deps.stateDir, spec.name);
  if (inventoryFailureHolds(failure, cheap, clock.now())) return { ran: false };
  const failurePath = gardenInventoryFailurePath(deps.stateDir, spec.name);
  let inventory: I;
  try {
    inventory = yield* step(() => spec.inventoryAsync?.() ?? spec.inventory());
  } catch (e) {
    const at = clock.iso();
    const streak: GardenInventoryFailure = { cheap, firstAt: failure?.firstAt ?? at, lastAt: at, count: (failure?.count ?? 0) + 1,
      reason: String((e as Error)?.message ?? e) };
    writeAtomic(failurePath, JSON.stringify(streak, null, 2) + "\n");
    throw e;
  }
  if (failure !== undefined) rmSync(failurePath, { force: true });
  const fingerprint = spec.fingerprint(inventory);
  // W1-T20797: a spec's fingerprint may leave out record fields, so a held set is matched on the whole inventory: a record
  // refiled under its old id then ends the quiet.
  const heldRefusalFingerprint = () => `${fingerprint}:held:${createHash("sha256").update(JSON.stringify(inventory)).digest("hex")}`;
  if (state.pending) {
    const held = state.pending;
    const recordedAt = state.pendingRecordedAt;
    const judged = judgedByDecision(spec, held.actionClass)
      ? judgeGardenDecision(state, prState ?? "unknown", clock)
      : judgeGardenPending(state, metricOf(spec, inventory, held.actionClass), prState ?? "unknown", clock);
    const feedbackChanged = judged.state !== state;
    state = judged.state.pending ? judged.state : heldPassForgotten(judged.state);
    if (feedbackChanged) writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
    if (judged.verdict === "credit" || judged.verdict === "debit") deps.log(`${spec.name}.gardener_judged`, { verdict: judged.verdict, classes: state.classes });
    if (judged.verdict === "released") {
      const decision = judgedByDecision(spec, held.actionClass);
      deps.log(`${spec.name}.pending_released`, {
        pr_url: held.prUrl, action_class: held.actionClass,
        waited_ms: clock.now() - Date.parse((decision ? recordedAt : held.mergeSeenAt)!),
        bound_ms: decision ? GARDEN_DECISION_PENDING_RELEASE_MS : GARDEN_PENDING_RELEASE_MS,
        ...(decision ? { reason: `open PR ${held.prUrl} exceeded the decision backstop` } : {}),
        ...("trials" in judged && "difference" in judged ? { trials: judged.trials, difference: judged.difference } : {}),
      });
      if (decision && deps.closePr) {
        const comment = `Closed by the ${spec.name} gardener: this decision PR stayed open past its ` +
          `${GARDEN_DECISION_PENDING_RELEASE_MS / 3_600_000}h backstop unjudged, so the garden released it and files any ` +
          "refresh afresh from current main, which supersedes this one.";
        let outcome: GardenCloseOutcome;
        try {
          outcome = yield* step(() => deps.closePr!(held.prUrl, comment));
        } catch (e) {
          outcome = { closed: false, reason: `close failed: ${String((e as Error)?.message ?? e)}` };
        }
        deps.log(`${spec.name}.pending_closed`, { pr_url: held.prUrl, ...outcome });
      }
    }
  }
  const trusted = state.pending !== undefined || state.waiting !== undefined || state.lastPass?.landed !== undefined || !spec.unfinished?.(inventory);
  // W1-T20797: a refusal ends when its shard's bytes change or its retry falls due, which the inventory need not show. One
  // with no shard is matched on its action, which the inventory does show.
  const stillRefused = (key: string): boolean => {
    const r = state.refusedActions?.[key];
    return r !== undefined && (r.path === undefined || refusalHolds(r, undefined, deps.repoRoot, clock.now()));
  };
  const heldBack = state.heldRefusals !== undefined && state.heldRefusals.actions.every(stillRefused) && state.heldRefusals.fingerprint === heldRefusalFingerprint();
  if (((state.lastPass?.fingerprint === fingerprint && trusted) || heldBack) && trial === undefined) {
    writeAtomic(statePath, JSON.stringify({ ...state, lastCheap: cheap }, null, 2) + "\n");
    return { ran: false };
  }
  const rng = seededRandom(deps.seed ?? clock.now());
  let seen = undefined as A[] | undefined;
  const skippedRefusals: string[] = [];
  const plan: GardenPlan<C, A> = state.pending || state.waiting
    ? { actions: [], acting: [] }
    : planGarden({
        classes: spec.classes,
        state,
        rng,
        candidates: () => (seen = spec.candidates(inventory, rng, state.declinedTargets ?? [], state.classes)),
        switchedOff: (c) => existsSync(join(deps.stateDir, `${spec.name.toUpperCase()}_OFF-${c}`)),
        trial,
        preempt: spec.preempt,
        offered: (actions) => gardenOffered(actions, state, deps.repoRoot, clock.now()).offered,
        canAct: (actions) => {
          if (state.refusedActions === undefined) return true;
          const { offered, dropped } = gardenOffered(actions, state, deps.repoRoot, clock.now());
          if (offered.length > 0) return true;
          skippedRefusals.push(...dropped);
          return false;
        },
      });
  // W1-T12834: a refused finding no candidate names any longer has left the inventory, and its id goes back.
  const findingIds = state.refusedFindingIds ?? {};
  const aside = spec.setAside?.(inventory) ?? [];
  const gone = seen === undefined ? [] : Object.keys(findingIds).filter((key) => !aside.includes(key) && !seen!.some((a) => gardenFindingKey(a) === key));
  if (gone.length > 0) {
    yield* step(() => giveBackFindingIds(spec.name, gone.map((key) => findingIds[key]!.id), `${spec.name} gardener: the finding left the inventory`, async));
    deps.log(`${spec.name}.finding_ids_released`, { findings: gone, ids: gone.map((key) => findingIds[key]!.id) });
    const rest = Object.fromEntries(Object.entries(findingIds).filter(([key]) => !gone.includes(key)));
    state = { ...state, refusedFindingIds: Object.keys(rest).length > 0 ? rest : undefined };
    writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
  }
  // W1-T14640: a refused action or suspect no candidate names any longer has left the inventory.
  if (seen !== undefined && (state.refusedActions !== undefined || state.refusedSuspects !== undefined)) {
    const live = new Set([...seen.map(gardenActionKey), ...aside]);
    const records = Object.fromEntries(Object.entries(state.refusedActions ?? {}).filter(([key]) => live.has(key)));
    const suspects = (state.refusedSuspects?.keys ?? []).filter((key) => live.has(key));
    const pruned: GardenState<C> = { ...state, refusedActions: Object.keys(records).length > 0 ? records : undefined,
      refusedSuspects: suspects.length > 0 ? { keys: suspects, at: state.refusedSuspects!.at } : undefined };
    if (JSON.stringify(pruned) !== JSON.stringify(state)) {
      state = pruned;
      writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
    }
  }
  // W1-T14640: one refused action no longer wedges the class: it is left out, and a refused batch is bisected.
  const draft = gardenDraft(plan, state, deps.repoRoot, clock.now());
  const drafted = draft.plan;
  const dropped = [...skippedRefusals, ...draft.dropped];
  if (dropped.length > 0) deps.log(`${spec.name}.garden_refused_actions_dropped`, { actions: dropped });
  if (draft.bisecting) deps.log(`${spec.name}.garden_refusal_bisected`, { suspects: state.refusedSuspects!.keys, drafted: drafted.actions.map(gardenActionKey) });
  const scorecard = spec.scorecard(inventory, drafted);
  const acting = drafted.acting[0];
  let prUrl: string | undefined;
  let waiting: GardenLandWaiting["waiting"] | undefined;
  // What a refusal is attributed over: the drafted landing's paths, and the refusal's own text when it has one.
  let landingPaths: readonly string[] = [];
  let refusalText: string | undefined;
  // W1-T14657: the actions a preflight-refused landing named, which the landing's other paths must not clear.
  let preflightRefused: string[] = [];
  const attribute = (outcome: GardenLandingRefusedError["outcome"] | "lint", digest?: string, exact?: ExactGardenRefusal): string[] => {
    const attributed = attributeGardenRefusal(state, drafted.actions, landingPaths, deps.repoRoot, clock.iso(), { outcome, text: refusalText, digest, exact });
    if (attributed.recorded.length > 0 || attributed.suspects) deps.log(`${spec.name}.garden_refusal_attributed`, { refused: attributed.recorded, suspects: attributed.suspects ?? null });
    state = attributed.state;
    return attributed.recorded;
  };
  if (acting !== undefined && drafted.actions.length > 0) {
    try {
      const ws = yield* step<W | GardenCheckoutAsync<W>>(() => deps.openWorkspace());
      let unfiled = "the filing ended before its PR opened";
      // W1-T12550: an opened PR or a landing failure/refusal keeps its outcome over a dispose error.
      let settled = false;
      let refused = false;
      gardenFindingIds.set(ws, { name: spec.name, actions: drafted.actions, held: state.refusedFindingIds ?? {} });
      try {
        // A spec's apply only writes the tree; landing and disposal stay with the pass, awaited or not.
        const heldIds = yield* step(() => spec.prepare?.(ws as unknown as W, drafted, async));
        const landing = spec.apply(ws as unknown as W, drafted, scorecard, heldIds);
        const digest = landing && landingDigest(ws.root, landing.paths);
        landingPaths = landing?.paths ?? [];
        // 2026-10-10: the backlog lane re-drafted one refused change every ~20 min (17:17-18:09Z), each a new
        // worktree and a full plan-PR preflight. Bytes once refused are never landed again; a new draft is.
        if (digest && digest === state.refusedLanding?.digest) throw new GardenLandingRefusedError(digest, "repeat", `the drafted change is byte-identical to the one refused at ${state.refusedLanding.at}`);
        const lone = drafted.actions.length === 1 ? state.refusedActions?.[gardenActionKey(drafted.actions[0]!)] : undefined;
        if (digest && digest === lone?.digest) throw new GardenLandingRefusedError(digest, "repeat", `the drafted change is byte-identical to the one refused at ${lone.at}`);
        const refused = landing && spec.landingRefusal?.(ws.root, landing.paths);
        if (refused) refusalText = refused;
        if (refused) throw new GardenLandingRefusedError(digest!, "guard", `${spec.name} gardener: drafted shard failed lint-plan's machine-filing admission (${refused})`);
        if (landing) {
          let lint: MergedPlanLintFailure | undefined;
          try {
            if (!deps.mergedPlanLint) throw new Error("garden landing lint was not wired by its driver");
            lint = yield* step(() => deps.mergedPlanLint!(ws.root, landing.paths));
          } catch (e) {
            deps.log(`${spec.name}.landing_lint_skipped`, { reason: String((e as Error)?.message ?? e) });
          }
          if (lint) {
            unfiled = `the merged-plan lint refused ${lint.file}: ${lint.message}`;
            // The check working, not a filing failure: no streak, no fingerprint — the next pass rebuilds on fresh main.
            settled = true;
            deps.log(`${spec.name}.landing_refused`, { file: lint.file, message: lint.message });
            // W1-T14640: the lint names its file, so a landing of several drops the action whose shard it is.
            const before = state;
            refusalText = lint.file;
            attribute("lint");
            if (state !== before) writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
            deps.log(`${spec.name}.scorecard`, { ...scorecard, acting: drafted.acting, actions: drafted.actions.length, pr_url: null, awaiting: state.pending?.prUrl ?? null, landing_refused: true });
            return { ran: true, plan: drafted, scorecard };
          }
          const why = spec.review?.[acting];
          const landed: GardenLandResult = yield* step(() => ws.land(why ? { ...landing, body: judgedByOutcomeNote(spec.name, acting, why, spec.measuredLater?.includes(acting)) + landing.body } : landing));
          // W1-T12221: a wait is a filing in flight, not a failure: no streak, no refused draft, no id released.
          if (isGardenLandWaiting(landed)) waiting = landed.waiting;
          else prUrl = isGardenLandRefused(landed) ? landed.opened : landed;
          settled = prUrl !== undefined;
          // W1-T14657: the preflight named the paths it refused, so the actions that filed them are dropped now,
          // whatever the landing's other paths did: no bisection, and no filing-failure streak for a check working.
          const refusals = isGardenLandRefused(landed) ? landed.refused : isGardenLandWaiting(landed) ? landed.refused ?? [] : [];
          if (refusals.length > 0) {
            const paths = refusals.map((r) => r.path);
            deps.log(`${spec.name}.garden_landing_preflight_refused`, { paths, task_ids: [...new Set(refusals.flatMap((r) => r.task_ids ?? []))], landed: prUrl ?? waiting?.paths ?? [], refusals });
            // A new shard is named for its reserved id, while the action targets the finding's origin.
            const permanentRefusals = refusals.filter((r) => r.timedOut !== true);
            const refusedPaths = permanentRefusals.map((r) => r.path);
            const refusedShards = refusedPaths.filter((p) => landingPaths.includes(p) && isTaskFile(p));
            const shardsByFinding = new Map<string, string>();
            for (const [id, finding] of gardenHeldIds.get(ws)?.findings ?? []) {
              const path = gardenActionShard(id, refusedShards);
              if (path !== undefined) shardsByFinding.set(finding, path);
            }
            const before = state;
            if (permanentRefusals.length > 0) {
              preflightRefused = attribute("not_opened", undefined, { paths: refusedPaths, shardsByFinding });
            }
            if (state !== before) writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
            if (prUrl === undefined && waiting === undefined && (preflightRefused.length > 0 || permanentRefusals.length === 0)) {
              unfiled = `the plan-PR preflight refused ${paths.join(", ")}`;
              settled = true;
              deps.log(`${spec.name}.scorecard`, { ...scorecard, acting: drafted.acting, actions: drafted.actions.length, pr_url: null, awaiting: state.pending?.prUrl ?? null, landing_refused: true });
              return { ran: true, plan: drafted, scorecard };
            }
          }
          if (prUrl === undefined && waiting === undefined) throw new GardenLandingRefusedError(digest!, "not_opened", `${spec.name} gardener: the landing's PR did not open (plan_pr.preflight_refused or _timed_out names why)`);
        }
      } catch (e) {
        settled = true;
        refused = e instanceof GardenLandingRefusedError;
        unfiled = String((e as Error)?.message ?? e);
        throw e;
      } finally {
        // W1-T12834: a refused finding keeps the id it minted for its retry; every other id goes as before.
        const prior = state.refusedFindingIds ?? {};
        const findings = settleFindingIds(ws, prior, refused, ws.branch, clock.iso());
        yield* step(() => giveBackFindingIds(spec.name, findings.dropped, `${spec.name} gardener: the finding was filed under another id`, async));
        if (JSON.stringify(findings.held) !== JSON.stringify(prior)) {
          state = { ...state, refusedFindingIds: Object.keys(findings.held).length > 0 ? findings.held : undefined };
          writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
        }
        yield* step(() => releaseGardenTaskIds(ws, `${spec.name} gardener: ${unfiled}`, async));
        try {
          yield* step(() => ws.dispose());
        } catch (e) {
          deps.log(`${spec.name}.garden_dispose_failed`, { reason: String((e as Error)?.message ?? e), ...(prUrl ? { pr_url: prUrl } : {}) });
          if (!settled) throw e;
        }
      }
    } catch (e) {
      recordGardenMintTimeout(e, spec.name, deps.log);
      if (e instanceof GardenMintTimedOutError) {
        deps.log(`${spec.name}.scorecard`, { ...scorecard, acting: drafted.acting, actions: drafted.actions.length, pr_url: null, mint_timed_out: true });
        return { ran: true, plan: drafted, scorecard };
      }
      // A failed filing is not a pass: no fingerprint is recorded, so the same work is retried once
      // the doubling wait elapses, and a streak is raised to a person instead of going silent.
      const reason = String((e as Error)?.message ?? e);
      const failures = { count: (state.filingFailures?.count ?? 0) + 1, lastAt: clock.iso(), reason };
      const refusal = e instanceof GardenLandingRefusedError ? e : undefined;
      // A repeat keeps the first refusal's time; only a newly refused draft replaces it.
      const refusedLanding = refusal?.outcome === "repeat" ? state.refusedLanding : refusal ? { digest: refusal.digest, at: clock.iso() } : state.refusedLanding;
      if (refusal) attribute(refusal.outcome, refusal.digest);
      writeAtomic(statePath, JSON.stringify({ ...state, filingFailures: failures, refusedLanding }, null, 2) + "\n");
      deps.log(`${spec.name}.${refusal?.outcome === "repeat" ? "landing_repeat_skipped" : "garden_filing_failed"}`, { attempt: failures.count, reason, retry_after_ms: gardenFilingRetryAt(failures)! - clock.now(), ...(refusal ? { refusal: refusal.outcome, digest: refusal.digest } : {}) });
      if (failures.count === GARDEN_FILING_ESCALATE_AT && deps.escalate) {
        deps.log(`${spec.name}.garden_filing_escalated`, { attempt: failures.count, issue_url: deps.escalate(gardenFilingEscalation(spec.name, failures)) });
      }
      // The measurement stands whether or not its PR opened: a filing that keeps failing must not
      // also silence the scorecard (the ci-friction rows stopped for a day behind one bad title).
      deps.log(`${spec.name}.scorecard`, { ...scorecard, acting: drafted.acting, actions: drafted.actions.length, pr_url: null, awaiting: state.pending?.prUrl ?? null, filing_failed: failures.count });
      return { ran: true, plan: drafted, scorecard };
    }
  }
  deps.log(`${spec.name}.scorecard`, { ...scorecard, acting: drafted.acting, actions: drafted.actions.length, pr_url: prUrl ?? null, awaiting: state.pending?.prUrl ?? null, ...(waiting ? { waiting: waiting.paths } : {}),
    ...(trial !== undefined && acting === trial ? { trial } : {}), ...(seen !== undefined && acting === undefined ? { quiet: gardenQuietReason(seen.length, dropped) } : {}) });
  if (prUrl || waiting) state = clearLandedActions(state, drafted.actions.filter((a) => !preflightRefused.includes(gardenActionKey(a))));
  // Only a class whose changes landed as a PR is judged, and only on its own metric from this moment.
  const baseline = (c: C): Outcome => (judgedByDecision(spec, c) ? { trials: 0, successes: 0 } : metricOf(spec, inventory, c));
  const targets = prUrl || waiting ? spec.pendingTargets?.(drafted) ?? [] : [];
  const waitingNow = waiting && acting !== undefined
    ? { ...waiting, actionClass: acting, baseline: baseline(acting), ...(targets.length ? { targets } : {}), since: clock.iso() }
    : state.waiting;
  const pending = prUrl && acting !== undefined ? { prUrl, actionClass: acting, baseline: baseline(acting), ...(targets.length ? { targets } : {}) } : state.pending;
  const pendingRecordedAt = prUrl && acting !== undefined ? (judgedByDecision(spec, acting) ? clock.iso() : undefined) : state.pendingRecordedAt;
  // W1-T14640: a pass that left a refused action out has not done its work: a change to that shard is read again.
  const lastPass = prUrl ? { fingerprint, landed: prUrl } : dropped.length > 0 || preflightRefused.length > 0 ? undefined : { fingerprint };
  // W1-T20797: only when every candidate was dropped; one that merely lost its draw, or is switched off, may act next time.
  const allDropped = dropped.length > 0 && seen !== undefined && seen.every((a) => dropped.includes(gardenActionKey(a)));
  const heldRefusals = allDropped ? { fingerprint: heldRefusalFingerprint(), actions: dropped } : undefined;
  const idleSince = seen === undefined ? state.idleSince : idleAfter(state, seen, prUrl || waiting ? acting : undefined, trial, clock.iso());
  writeAtomic(statePath, JSON.stringify({ ...state, idleSince, pending, pendingRecordedAt, waiting: waitingNow, lastCheap: cheap, lastPass, heldRefusals, filingFailures: undefined }, null, 2) + "\n");
  return { ran: true, plan: drafted, prUrl, scorecard };
}

/** W1-T12221: the landing PR that carries every waiting file becomes the pending PR, as if this garden had
 *  opened it. Files that left the queue with no PR recorded (merged unseen, or set aside) free the lane. */
function settleGardenWaiting<C extends string>(
  spec: Pick<GardenSpec<C, unknown, GardenAction<C>, GardenCheckout>, "name" | "review" | "decision">,
  state: GardenState<C>,
  clock: Clock,
  log: GardenerDeps["log"],
): GardenState<C> {
  const w = state.waiting!;
  const staged = stagedTaskFiles(w.stateRoot).filter((f) => w.paths.includes(f.relPath));
  if (staged.some((f) => f.prUrl === undefined)) return state;
  const rest: GardenState<C> = { ...state };
  delete rest.waiting;
  const prUrl = staged[0]?.prUrl;
  if (prUrl === undefined) {
    log(`${spec.name}.garden_waiting_cleared`, { paths: w.paths, since: w.since, reason: "the files left the landing queue before a landing PR was seen" });
    return rest;
  }
  log(`${spec.name}.garden_waiting_landed`, { pr_url: prUrl, paths: w.paths, since: w.since });
  const pending = { prUrl, actionClass: w.actionClass, baseline: w.baseline, ...(w.targets ? { targets: w.targets } : {}) };
  return { ...rest, pending, pendingRecordedAt: judgedByDecision(spec, w.actionClass) ? clock.iso() : undefined,
    ...(rest.lastPass ? { lastPass: { ...rest.lastPass, landed: prUrl } } : {}) };
}

/** A drafted landing that was not landed: a guard refused it, its PR did not open, or it repeats refused bytes. */
export class GardenLandingRefusedError extends RmdError {
  constructor(readonly digest: string, readonly outcome: "guard" | "not_opened" | "repeat", message: string) {
    super("gardener", GENERIC_EXIT_CODE, message, { digest, outcome });
    this.name = "GardenLandingRefusedError";
  }
}

/** The drafted change's identity: each landed path and its bytes in the checkout (absent reads as absent). */
export function landingDigest(root: string, paths: readonly string[]): string {
  const h = createHash("sha256");
  for (const p of [...paths].sort()) h.update(`${p}\0${existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : "\u0001absent"}\0`);
  return h.digest("hex");
}

/** Run passes on their own timer beside the main loop, never two at once. */
export function startGarden<C extends string, I, A extends GardenAction<C>, W extends GardenCheckout>(
  spec: GardenSpec<C, I, A, W>,
  deps: GardenerDeps<W, PrState | Promise<PrState>>,
  intervalMs: number,
): { stop: () => void } {
  let running = false;
  const failed = (e: unknown) => {
    // An unreadable state file also names its path and failure class, so the row says what to repair.
    const unreadable = e instanceof GardenStateUnreadableError || e instanceof GardenEffectsUnreadableError ? { path: e.path, failure_class: e.failureClass } : {};
    deps.log(`${spec.name}.gardener_failed`, { error: String((e as Error)?.message ?? e), ...unreadable });
  };
  const done = () => {
    running = false;
  };
  // W1-T5740: a pass over the daemon's async port holds `running` until its awaited checkout settles.
  const tick = () => {
    if (running) return;
    running = true;
    try {
      const pass = runStepsEager(gardenPassSteps(spec, deps));
      if (isPromiseLike(pass)) return void Promise.resolve(pass).catch(failed).finally(done);
    } catch (e) {
      // A pass that throws before its first await is ledgered here, as an awaited one's rejection is above.
      failed(e);
    }
    done();
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
