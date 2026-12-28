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
 *  - a `writeOnly` debt entry the ratchet calls stale at the head removed;
 *  - a `recordOnly` row removed;
 *  - a `recordOnly` row added or reworded for a step this PR introduces (emitted in src/ at the head,
 *    not emitted at the merge base, both read by the ratchet's own scanLedgerSteps, so a templated
 *    name resolves as the gate resolves it), with a non-empty reason;
 *  - any value the round's head now shares with main's ledger at the merge base: a merge of
 *    origin/main into the PR brings main's own rows, and those are main's, not this round's.
 * Anything else (new debt, a row for a step main already had, a debt entry relabelled record-only,
 * an edit outside those two lists) is refused back to the next strike with the reason, and stays
 * the operator's. Floors and ceilings that grade falsifiers are never listed here. CI's own ratchet
 * still runs on the pushed head; this judge only decides what a fix round may push.
 */
import { once } from "node:events";
import { SHARE_ENV, Worker } from "node:worker_threads";
import type { RemedyFileForGate } from "./ci-parity.js";
import { threadName } from "./thread-names.js";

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

/** A shard of the hosted test run, whose red can come from any suite. */
const TEST_SHARD_CHECK = /^coverage-shard\b/;

/** The self-serve ledgers a red check makes reachable this round. A failure whose log names other gates and not this
 *  one offers nothing; an empty log offers it, because the push-time judge decides what the edit may be. W1-T19169: a
 *  test shard runs the suite that refuses a stale row, so it offers the ledger only when its log names the file. */
export function selfServeBaselinesForFailures(failures: readonly { name: string; logTail?: string }[]): RemedyFileForGate[] {
  const out: RemedyFileForGate[] = [];
  for (const row of SELF_SERVE_BASELINES) {
    const named = failures.some(({ name, logTail = "" }) => (row.checks.includes(name) &&
      (logTail.trim() === "" || logTail.includes(row.gate))) || ((row.checks.includes(name) || TEST_SHARD_CHECK.test(name)) && logTail.includes(row.path)));
    if (named) out.push({ path: row.path, job: row.gate });
  }
  return out;
}

/** A ledger this invocation already self-served stays reachable for its later rounds, whatever their red: it is in
 *  the PR's diff now, and the scope guard must not read the round that admitted it as having left scope. */
export function selfServedRemedies(paths: Iterable<string>, alreadyReachable: readonly { path: string }[]): RemedyFileForGate[] {
  const reachable = new Set(alreadyReachable.map((file) => file.path));
  return SELF_SERVE_BASELINES.filter((row) => [...paths].includes(row.path) && !reachable.has(row.path))
    .map((row) => ({ path: row.path, job: row.gate }));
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
  /** The ratchet's scan finds the step emitted in src/ at the round's head. */
  atHead: boolean;
  /** The ratchet's scan finds the step emitted in src/ at the merge base with main. */
  atBase: boolean;
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export type SelfServeEditVerdict =
  | { kind: "unchanged" }
  | { kind: "admitted"; removedDebt: string[]; removedRecordOnly: string[]; recordedSteps: string[] }
  | { kind: "refused"; reasons: string[] };

/** The `recordOnly` steps a round adds or rewords, less the rows main's ledger already holds word for word: the only
 *  ones whose presence the judge must read. */
export function recordOnlyStepsToCheck(beforeText: string, afterText: string, mainText?: string): string[] | undefined {
  const before = parseLedger(beforeText, "before");
  const after = parseLedger(afterText, "after");
  if (typeof before === "string" || typeof after === "string") return undefined;
  const main = mainText === undefined ? undefined : parseLedger(mainText, "main");
  const inherited = (step: string) => main !== undefined && typeof main !== "string" && main.recordOnly[step] === after.recordOnly[step];
  return Object.keys(after.recordOnly).filter((step) => before.recordOnly[step] !== after.recordOnly[step] && !inherited(step)).sort();
}

/**
 * PURE: judge one round's edit of the write-only ledger, `before` (the PR head the round started from) to `after`
 * (the head it would push). `main` is the ledger at the merge base with main: a value `after` shares with it is
 * main's and is admitted unjudged, so a round that merges origin/main is not refused main's own rows. `presence`
 * answers for every step {@link recordOnlyStepsToCheck} names; a step it does not answer for is refused, so an
 * unread presence never admits a row. Round callers supply the ratchet's `staleDebt`; the author judge
 * omits it because it uses the result to identify and refuse every removal.
 */
export function judgeWriteOnlyBaselineEdit(input: {
  before: string;
  after: string;
  main?: string;
  presence: ReadonlyMap<string, StepPresence>;
  staleDebt?: ReadonlySet<string>;
}): SelfServeEditVerdict {
  const before = parseLedger(input.before, `${WRITE_ONLY_LEDGER_BASELINE} at the PR head`);
  const after = parseLedger(input.after, `${WRITE_ONLY_LEDGER_BASELINE} at this round's head`);
  const main = input.main === undefined ? undefined : parseLedger(input.main, `${WRITE_ONLY_LEDGER_BASELINE} at the merge base`);
  if (typeof before === "string") return { kind: "refused", reasons: [before] };
  if (typeof after === "string") return { kind: "refused", reasons: [after] };
  if (typeof main === "string") return { kind: "refused", reasons: [main] };
  const reasons: string[] = [];
  const restKeys = [...new Set([...Object.keys(before.rest), ...Object.keys(after.rest)])].sort();
  for (const key of restKeys) {
    if (!sameValue(before.rest[key], after.rest[key]) && !(main !== undefined && sameValue(main.rest[key], after.rest[key]))) {
      reasons.push(`changes "${key}", which only the operator edits`);
    }
  }
  const debtBefore = new Set(before.writeOnly);
  const debtAfter = new Set(after.writeOnly);
  const mainDebt = new Set(main?.writeOnly ?? []);
  const addedDebt = after.writeOnly.filter((step) => !debtBefore.has(step) && !mainDebt.has(step)).sort();
  if (addedDebt.length > 0) reasons.push(`adds ${addedDebt.join(", ")} to "writeOnly"; the debt list only shrinks`);
  // A removal main already made reaches the round by merge, so it is main's, not a tightening this round served.
  const removedDebt = before.writeOnly.filter((step) => !debtAfter.has(step) && (main === undefined || mainDebt.has(step))).sort();
  for (const step of removedDebt) {
    if (input.staleDebt?.has(step) === false) reasons.push(`removes ${step} from "writeOnly", but the ratchet does not call it stale at this head`);
  }
  const removedRecordOnly = Object.keys(before.recordOnly).filter((step) => !Object.hasOwn(after.recordOnly, step) &&
    (main === undefined || Object.hasOwn(main.recordOnly, step))).sort();
  const recordedSteps = Object.keys(after.recordOnly).filter((step) => before.recordOnly[step] !== after.recordOnly[step] &&
    main?.recordOnly[step] !== after.recordOnly[step]).sort();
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

/** A git runner over the fix worktree: stdout on exit 0, a throw otherwise. `input` is written to git's stdin. */
export type SelfServeGit = (args: string[], input?: string) => Promise<string>;


/** Finds the steps `sources` emit, as the gate's own scanner does. The caller brings it (`ratchetEmittedSteps`, which scans on
 *  a worker thread), since parsing every module takes seconds and most callers run on the daemon's loop. */
export type LedgerStepScanner = (sources: { path: string; text: string }[]) => Promise<ReadonlySet<string> | ReadonlyMap<string, unknown>>;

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

/** The ratchet's own source population: every tracked src/ module it scans. */
export const RATCHET_SOURCE_RE = /^src\/.+\.(?:ts|mts|mjs)$/;

/** Every src/ source at `rev`, read through one `git cat-file --batch`, as the ratchet reads the merge base. */
export async function readSrcAt(git: SelfServeGit, rev: string): Promise<{ path: string; text: string }[]> {
  const paths = (await git(["ls-tree", "-r", "-z", "--name-only", rev, "--", "src"])).split("\0").filter((p) => RATCHET_SOURCE_RE.test(p));
  if (paths.length === 0) throw new Error(`no src/ module at ${rev}`);
  const out = Buffer.from(await git(["cat-file", "--batch"], paths.map((path) => `${rev}:${path}\n`).join("")), "utf8");
  let at = 0;
  return paths.map((path) => {
    const eol = out.indexOf(10, at);
    const [, type, size] = out.toString("utf8", at, eol).split(" ");
    if (eol < 0 || type !== "blob") throw new Error(`cannot read ${rev}:${path}`);
    at = eol + 1 + Number(size) + 1;
    return { path, text: out.toString("utf8", eol + 1, at - 1) };
  });
}

/** Scan off the daemon loop. The merged ratchet worker already depends on this module. */
async function scanDebtAt(git: SelfServeGit, rev: string): Promise<{ emitted: number; writeOnly: string[] }> {
  const sources = await readSrcAt(git, rev);
  const thread = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.ratchet).then(({ scanLedgerSteps }) => {
      const { emitted, writeOnly } = scanLedgerSteps(workerData.sources);
      parentPort.postMessage({ emitted: emitted.size, writeOnly });
    });
  `, {
    eval: true, name: threadName("mergedRatchet"), execArgv: [], env: SHARE_ENV,
    workerData: { ratchet: new URL("../../scripts/write-only-ledger-step-ratchet.mjs", import.meta.url).href, sources },
  });
  try {
    const [scan] = await Promise.race([
      once(thread, "message", { signal: AbortSignal.timeout(120_000) }),
      once(thread, "exit").then(([code]) => { throw new Error(`the ledger step scan exited with code ${code} before it answered`); }),
    ]);
    return scan;
  } finally {
    await thread.terminate();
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
  scan: LedgerStepScanner;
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
    const base = (await git(["merge-base", input.baseRef ?? "refs/remotes/origin/main", input.nextHead])).trim();
    const main = await git(["show", `${base}:${path}`]);
    const steps = recordOnlyStepsToCheck(before, after, main) ?? [];
    const presence = new Map<string, StepPresence>();
    if (steps.length > 0) {
      const atHead = await input.scan(await readSrcAt(git, input.nextHead));
      const atBase = await input.scan(await readSrcAt(git, base));
      for (const step of steps) presence.set(step, { atHead: atHead.has(step), atBase: atBase.has(step) });
    }
    const edit = { before, after, main, presence };
    verdict = judgeWriteOnlyBaselineEdit(edit);
    if (verdict.kind === "admitted" && verdict.removedDebt.length > 0) {
      // Keep the ratchet's native parser loaded here while scan workers come and go.
      // @ts-expect-error the executable .mjs ratchet has no declaration file.
      const { parseBaseline, ratchetVerdict } = await import("../../scripts/write-only-ledger-step-ratchet.mjs");
      // Measure against the pre-edit list so removed entries are still visible to the ratchet.
      const baseline = parseBaseline(before, `${input.priorHead}:${path}`);
      const baseBaseline = parseBaseline(main, `${base}:${path}`);
      const scan = await scanDebtAt(git, input.nextHead);
      if (scan.emitted === 0) throw new Error("the ratchet found no emitted ledger steps");
      const debt = { writeOnly: scan.writeOnly, baseline, baseBaseline };
      let measured = ratchetVerdict(debt);
      if (base !== input.nextHead && measured.unrecorded.length + measured.stale.length > 0) {
        const baseWriteOnly = (await scanDebtAt(git, base)).writeOnly;
        measured = ratchetVerdict({ ...debt, baseWriteOnly });
      }
      verdict = judgeWriteOnlyBaselineEdit({ ...edit, staleDebt: new Set<string>(measured.stale) });
    }
  } catch (error) {
    verdict = { kind: "refused", reasons: [`could not read the edit to judge it: ${String((error as Error)?.message ?? error).slice(0, 300)}`] };
  }
  if (verdict.kind === "unchanged") return { kind: "untouched" };
  if (verdict.kind === "admitted") return { path, ...verdict };
  return { kind: "refused", path, reasons: verdict.reasons, refusal: refusalFor(path, verdict.reasons) };
}
