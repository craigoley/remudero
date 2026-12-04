/**
 * SELF-SERVE BASELINES: a fix round may repair a ledger the fleet owns when its edit only tightens.
 *
 * Every `scripts/*-baseline.json` is an instrument a scope amendment always refuses
 * ({@link isUngrantableInstrumentPath}), so a fix round whose red names a debt ledger stood down and
 * asked the operator for an edit the ratchet itself prescribes. MEASURED 2026-12-03: PR #21613's
 * write-only-ledger-step red asked only for two STALE debt entries to go and one record-only row
 * for a step the PR itself adds; it escalated (remudero-ops #2710) and sat for the operator.
 *
 * A table row here makes one ledger reachable to the fix round of the check that names it, and
 * {@link judgeWriteOnlyBaselineEdit} judges the round's edit before it is pushed. The edit is
 * admitted only when every change is one of these:
 *  - a `writeOnly` debt entry removed (the debt list only shrinks);
 *  - a `recordOnly` row removed;
 *  - a `recordOnly` row added or reworded for a step this PR introduces (named in src/ at the head,
 *    absent from src/ at the merge base), with a non-empty reason.
 * Anything else (new debt, a row for a step main already had, a debt entry relabelled record-only,
 * an edit outside those two lists) is refused back to the next strike with the reason, and stays
 * the operator's. Floors and ceilings that grade falsifiers are never listed here. CI's own ratchet
 * still runs on the pushed head; this judge only decides what a fix round may push.
 */
import type { RemedyFileForGate } from "./ci-parity.js";

/** One ledger a fix round may edit under {@link judgeWriteOnlyBaselineEdit}. `checks` are the CI check names whose
 *  red can be this ledger's gate: the write-only step reports under the bundled comment-load-ratchet check. */
export interface SelfServeBaseline {
  path: string;
  gate: string;
  checks: readonly string[];
}

/** Kept equal to scripts/write-only-ledger-step-ratchet.mjs's own BASELINE_PATH and GATE by its falsifier. */
export const WRITE_ONLY_LEDGER_BASELINE = "scripts/write-only-ledger-step-baseline.json";
export const WRITE_ONLY_LEDGER_GATE = "write-only-ledger-step";

export const SELF_SERVE_BASELINES: readonly SelfServeBaseline[] = Object.freeze([
  { path: WRITE_ONLY_LEDGER_BASELINE, gate: WRITE_ONLY_LEDGER_GATE, checks: ["comment-load-ratchet", WRITE_ONLY_LEDGER_GATE] },
]);

/** The census name a refused self-serve edit carries on its push refusal. */
export const SELF_SERVE_BASELINE_CENSUS = "self-serve-baseline";

export function isSelfServeBaseline(path: string): boolean {
  return SELF_SERVE_BASELINES.some((row) => row.path === path);
}

/** The self-serve ledgers a red check makes reachable this round. A failure whose log names other gates and not this
 *  one offers nothing; an empty log offers it, because the push-time judge decides what the edit may be. */
export function selfServeBaselinesForFailures(failures: readonly { name: string; logTail?: string }[]): RemedyFileForGate[] {
  const out: RemedyFileForGate[] = [];
  for (const row of SELF_SERVE_BASELINES) {
    const named = failures.some((failure) => row.checks.includes(failure.name) &&
      ((failure.logTail ?? "").trim() === "" || (failure.logTail ?? "").includes(row.gate) || (failure.logTail ?? "").includes(row.path)));
    if (named) out.push({ path: row.path, job: row.gate });
  }
  return out;
}

/** The rule the fix prompt states beside a reachable self-serve ledger; the same rule the push-time judge enforces. */
export function selfServeBaselinePromptLine(paths: readonly string[]): string | undefined {
  const listed = [...new Set(paths)].filter(isSelfServeBaseline).sort();
  if (listed.length === 0) return undefined;
  return `SELF-SERVE BASELINE: you MAY edit ${listed.join(", ")} this round, but only to tighten it. Remove each "writeOnly" ` +
    `entry the ratchet reports STALE, remove each "recordOnly" row it reports FELL, and for a step THIS PR introduces ` +
    `(absent from src/ on main) either give it a reader or add a "recordOnly" row at its sorted place with a one-line ` +
    `reason nothing needs to read it. Never add to "writeOnly", never add or reword a row for a step main already ` +
    `has, and never move a "writeOnly" entry into "recordOnly". The push is judged against these rules before it ` +
    `leaves the worktree; an edit that breaks one is refused back to you with the reason.`;
}

interface WriteOnlyLedger {
  writeOnly: string[];
  recordOnly: Record<string, string>;
  rest: Record<string, unknown>;
}

function parseLedger(text: string, label: string): WriteOnlyLedger | string {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    const reason = `${label} is not valid JSON: ${(error as Error).message}`;
    return reason;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return `${label} is not a JSON object`;
  const { writeOnly, recordOnly, ...rest } = doc as Record<string, unknown>;
  if (!Array.isArray(writeOnly) || !writeOnly.every((step) => typeof step === "string")) return `${label}: "writeOnly" is not a list of step names`;
  if (recordOnly === null || typeof recordOnly !== "object" || Array.isArray(recordOnly) ||
    !Object.values(recordOnly).every((reason) => typeof reason === "string")) return `${label}: "recordOnly" is not an object of step -> reason`;
  return { writeOnly: writeOnly as string[], recordOnly: recordOnly as Record<string, string>, rest };
}

/** What the judge needs to know about one step a round adds or rewords a `recordOnly` row for. */
export interface StepPresence {
  /** The step's name appears in src/ at the round's head. */
  atHead: boolean;
  /** The step's name appears anywhere in src/ at the merge base with main. */
  atBase: boolean;
}

export type SelfServeEditVerdict =
  | { kind: "unchanged" }
  | { kind: "admitted"; removedDebt: string[]; removedRecordOnly: string[]; recordedSteps: string[] }
  | { kind: "refused"; reasons: string[] };

/** The `recordOnly` steps a round adds or rewords: the only ones whose presence the judge must read. */
export function recordOnlyStepsToCheck(beforeText: string, afterText: string): string[] | undefined {
  const before = parseLedger(beforeText, "before");
  const after = parseLedger(afterText, "after");
  if (typeof before === "string" || typeof after === "string") return undefined;
  return Object.keys(after.recordOnly).filter((step) => before.recordOnly[step] !== after.recordOnly[step]).sort();
}

/**
 * PURE: judge one round's edit of the write-only ledger, `before` (the PR head the round started from) to `after`
 * (the head it would push). `presence` answers for every step {@link recordOnlyStepsToCheck} names; a step it does
 * not answer for is refused, so an unread presence never admits a row.
 */
export function judgeWriteOnlyBaselineEdit(input: {
  before: string;
  after: string;
  presence: ReadonlyMap<string, StepPresence>;
}): SelfServeEditVerdict {
  const before = parseLedger(input.before, `${WRITE_ONLY_LEDGER_BASELINE} at the PR head`);
  const after = parseLedger(input.after, `${WRITE_ONLY_LEDGER_BASELINE} at this round's head`);
  if (typeof before === "string") return { kind: "refused", reasons: [before] };
  if (typeof after === "string") return { kind: "refused", reasons: [after] };
  const reasons: string[] = [];
  const restKeys = [...new Set([...Object.keys(before.rest), ...Object.keys(after.rest)])].sort();
  for (const key of restKeys) {
    if (JSON.stringify(before.rest[key]) !== JSON.stringify(after.rest[key])) reasons.push(`changes "${key}", which only the operator edits`);
  }
  const debtBefore = new Set(before.writeOnly);
  const debtAfter = new Set(after.writeOnly);
  const addedDebt = after.writeOnly.filter((step) => !debtBefore.has(step)).sort();
  if (addedDebt.length > 0) reasons.push(`adds ${addedDebt.join(", ")} to "writeOnly"; the debt list only shrinks`);
  const removedDebt = before.writeOnly.filter((step) => !debtAfter.has(step)).sort();
  const removedRecordOnly = Object.keys(before.recordOnly).filter((step) => !Object.hasOwn(after.recordOnly, step)).sort();
  const recordedSteps = Object.keys(after.recordOnly).filter((step) => before.recordOnly[step] !== after.recordOnly[step]).sort();
  for (const step of recordedSteps) {
    const presence = input.presence.get(step);
    if (after.recordOnly[step]!.trim() === "") reasons.push(`"recordOnly" row ${step} has an empty reason`);
    else if (debtBefore.has(step)) reasons.push(`moves debt entry ${step} into "recordOnly"; debt is retired by giving the step a reader`);
    else if (presence === undefined) reasons.push(`could not read whether ${step} is new in this PR`);
    else if (presence.atBase) reasons.push(`${step} is already in src/ on main, so its "recordOnly" row is the operator's`);
    else if (!presence.atHead) reasons.push(`${step} does not appear in src/ at this head`);
  }
  if (reasons.length > 0) return { kind: "refused", reasons };
  if (removedDebt.length + removedRecordOnly.length + recordedSteps.length === 0) return { kind: "unchanged" };
  return { kind: "admitted", removedDebt, removedRecordOnly, recordedSteps };
}

/** A git runner over the fix worktree: stdout on exit 0, a throw otherwise (`code` 1 is git grep's "no match"). */
export type SelfServeGit = (args: string[]) => Promise<string>;

/** The push refusal a refused edit becomes, in the census-refusal shape: the ledger stays offered to the next strike. */
export interface SelfServeRefusal {
  text: string;
  censuses: string[];
  offeredBaselines: string[];
}

export type SelfServeRoundOutcome =
  | { kind: "untouched" }
  | { kind: "admitted"; path: string; removedDebt: string[]; removedRecordOnly: string[]; recordedSteps: string[] }
  | { kind: "refused"; path: string; reasons: string[]; refusal: SelfServeRefusal };

async function stepInSrc(git: SelfServeGit, rev: string, step: string): Promise<boolean> {
  try {
    return (await git(["grep", "-F", "-l", "-e", step, rev, "--", "src"])).trim() !== "";
  } catch (error) {
    const failure = error as { code?: unknown; status?: unknown; stderr?: unknown };
    if ((failure.code === 1 || failure.status === 1) && String(failure.stderr ?? "").trim() === "") return false;
    throw error;
  }
}

function refusalFor(path: string, reasons: readonly string[]): SelfServeRefusal {
  const text = [`${SELF_SERVE_BASELINE_CENSUS}: this round's edit of ${path} does not only tighten it, so it was not pushed:`,
    ...reasons.map((reason) => `  ${reason}`),
    `Revert those changes and repair the gate another way (a reader for the step, or the stale entry removed); ` +
      `a loosening of ${path} is the operator's.`].join("\n");
  return { text, censuses: [SELF_SERVE_BASELINE_CENSUS], offeredBaselines: [path] };
}

/**
 * Judge every self-serve ledger the round changed between `priorHead` and `nextHead`. A ledger the task declares is
 * the task's own scope and is not judged. Whether a ledger changed is read first and an unreadable diff fails open
 * (CI's ratchet and the reviewer still judge the head); once a ledger is known changed, every read it needs must
 * succeed or the edit is refused.
 */
export async function judgeSelfServeRound(git: SelfServeGit, input: {
  priorHead: string;
  nextHead: string;
  declaredFiles: readonly string[];
  baseRef?: string;
}): Promise<SelfServeRoundOutcome> {
  const watched = SELF_SERVE_BASELINES.map((row) => row.path).filter((path) => !input.declaredFiles.includes(path));
  if (watched.length === 0 || input.priorHead === input.nextHead) return { kind: "untouched" };
  let changed: string[];
  try {
    changed = (await git(["diff", "--name-only", "-z", input.priorHead, input.nextHead, "--", ...watched])).split("\0").filter(Boolean);
  } catch {
    // Fails open on purpose: an unreadable diff cannot show the ledger changed, and refusing here would strand every
    // round on a git hiccup. The hosted ratchet still refuses a writeOnly addition; a recordOnly row is left to review.
    return { kind: "untouched" };
  }
  const path = changed.find((p) => p === WRITE_ONLY_LEDGER_BASELINE);
  if (path === undefined) return { kind: "untouched" };
  let verdict: SelfServeEditVerdict;
  try {
    const before = await git(["show", `${input.priorHead}:${path}`]);
    const after = await git(["show", `${input.nextHead}:${path}`]);
    const steps = recordOnlyStepsToCheck(before, after) ?? [];
    const presence = new Map<string, StepPresence>();
    if (steps.length > 0) {
      const base = (await git(["merge-base", input.baseRef ?? "refs/remotes/origin/main", input.nextHead])).trim();
      for (const step of steps) presence.set(step, { atHead: await stepInSrc(git, input.nextHead, step), atBase: await stepInSrc(git, base, step) });
    }
    verdict = judgeWriteOnlyBaselineEdit({ before, after, presence });
  } catch (error) {
    verdict = { kind: "refused", reasons: [`could not read the edit to judge it: ${String((error as Error)?.message ?? error).slice(0, 300)}`] };
  }
  if (verdict.kind === "unchanged") return { kind: "untouched" };
  if (verdict.kind === "admitted") return { path, ...verdict };
  return { kind: "refused", path, reasons: verdict.reasons, refusal: refusalFor(path, verdict.reasons) };
}
