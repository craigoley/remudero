/**
 * W1-T20392: the `open_prs` log request. For each open pull request it says what the pull request waits for, who moves it next,
 * and whether a repair or a request for more files is under way.
 *
 * MEASURED 2026-12-25 to 12-31: sessions widened the task record of 102 fleet pull requests by hand. For 28 of the 100 that were
 * traced no repair had ended yet, and for about 12 more the fleet's own request was already made. A session had no way to see that.
 */

type Row = Record<string, unknown>;

/** The steps this answer is made from. The first is the sweep's look at one pull request; only it names a pull request here. */
export const OPEN_PR_STEPS = Object.freeze({
  looked: "sweep.disposed", queued: "sweep.fix.child_queued", refused: "sweep.fix.child_refused", started: "fix.dispatch", ended: "fix.done",
  asked: "fix.scope_amendment", ruled: "fix.pin_request", closed: "pr.terminal",
} as const);

/** PRIMARY CONTROL: how long the fleet may have a pull request in repair before the answer tells a session to look at it.
 *  MEASURED 2026-12-25 to 12-31: the first repair of a fleet pull request ended after 45, 63 and 83 minutes (quartiles). */
export const OPEN_PR_FLEET_TIME_MS = 2 * 60 * 60_000;
/** A pull request the sweep has not looked at for this long, while it looked at others, is no longer moving by itself. */
export const OPEN_PR_UNSEEN_MS = 60 * 60_000;

export const OPEN_PR_COLUMNS = ["pull request", "a session should", "waits for", "since", "who moves it next", "in repair since", "newest repair", "newest file request", "last looked at"] as const;

/** Owners of a blocker that no part of the fleet clears (pr-blocker.ts, PR_BLOCKER_OWNERS). */
const NOT_THE_FLEET: ReadonlySet<string> = new Set(["NONE", "operator"]);
/** Owners whose blockers are cleared by a repair, so its time counts. The others wait for a check, a review or the merge. */
const REPAIRS: ReadonlySet<string> = new Set(["fix-lane", "conflict-rebase", "plan-repair", "strike-ladder"]);

interface Seen { atMs: number; text: string }
interface OpenPr {
  lookedMs: number;
  blocker?: { atMs: number; name: string; owner: string; since?: string };
  repairSinceMs?: number;
  repair?: Seen & { running: boolean };
  request?: Seen;
  closed?: { atMs: number; merged: boolean };
}

export interface OpenPrPorts {
  /** The pull request a row names, or undefined. */
  prOf: (row: Row) => string | undefined;
  /** One of the row's fields as an answer may print it, "(none)" when the row has none. */
  word: (row: Row, field: string) => string;
  iso: (ms: number) => string;
}

export interface OpenPrAnswer { add(row: Row, ms: number): void; rows(): string[][]; closed(): number }

/** Reads the rows in any order: archives and the live file are not read by time. */
export function openPrAnswer({ prOf, word, iso }: OpenPrPorts): OpenPrAnswer {
  const kept = new Map<string, Array<{ row: Row; ms: number }>>();
  const steps: ReadonlySet<string> = new Set(Object.values(OPEN_PR_STEPS));
  /** Only the fields that the answer needs, so a kept row never holds its whole line. */
  const slim = (row: Row): Row => {
    const some: Row = { step: row.step, acted: row.acted === true };
    for (const field of ["disposition", "blocker", "blocker_owner", "outcome", "fix_outcome", "state"]) some[field] = word(row, field);
    const since = typeof row.blocker_since === "string" ? Date.parse(row.blocker_since) : Number.NaN;
    if (Number.isFinite(since)) some.since = iso(since);
    return some;
  };
  const read = (rows: ReadonlyArray<{ row: Row; ms: number }>): OpenPr | undefined => {
    let pr: OpenPr | undefined;
    for (const { row, ms } of [...rows].sort((a, b) => a.ms - b.ms)) {
      const now: OpenPr = pr ?? { lookedMs: -Infinity };
      pr = now;
      const ended = (text: string): void => { now.repair = { atMs: ms, text: `${text} at ${iso(ms)}`, running: false }; };
      const running = (text: string): void => { now.repair = { atMs: ms, text: `${text} at ${iso(ms)}`, running: true }; };
      if (row.step === OPEN_PR_STEPS.looked) {
        now.lookedMs = ms;
        const [name, owner] = [String(row.blocker), String(row.blocker_owner)];
        // A look that found an action of the fleet still at work names no blocker, so the one before it stands.
        if (name !== "(none)") now.blocker = { atMs: ms, name, owner, ...(row.since === undefined ? {} : { since: String(row.since) }) };
        if (row.disposition === "mergeable") now.repairSinceMs = undefined;
        else if (REPAIRS.has(owner)) now.repairSinceMs ??= ms;
      } else if (row.step === OPEN_PR_STEPS.queued) running("queued");
      else if (row.step === OPEN_PR_STEPS.started) running("started");
      else if (row.step === OPEN_PR_STEPS.refused) ended("not started");
      else if (row.step === OPEN_PR_STEPS.ended) ended(row.fix_outcome === "(none)" ? "ended" : `ended ${row.fix_outcome}`);
      else if (row.step === OPEN_PR_STEPS.closed) now.closed = { atMs: ms, merged: row.state === "merged" };
      else if (row.outcome !== "(none)") {
        const asked = row.step === OPEN_PR_STEPS.asked;
        now.request = { atMs: ms, text: `${asked ? "" : "older test, "}${row.outcome} at ${iso(ms)}` };
      }
    }
    return pr;
  };
  let closed = 0;
  return {
    add(row, ms) {
      const pr = typeof row.step === "string" && steps.has(row.step) ? prOf(row) : undefined;
      if (pr === undefined) return;
      const rows = kept.get(pr) ?? [];
      rows.push({ row: slim(row), ms });
      kept.set(pr, rows);
    },
    rows() {
      const prs = [...kept].flatMap(([number, rows]) => {
        const pr = read(rows);
        return pr === undefined || pr.lookedMs === -Infinity ? [] : [{ number, pr }];
      });
      // A merge is final. A closed pull request that the sweep looked at later was opened again.
      const open = prs.filter(({ pr }) => pr.closed === undefined || (!pr.closed.merged && pr.lookedMs > pr.closed.atMs));
      closed = prs.length - open.length;
      const newest = Math.max(-Infinity, ...prs.map(({ pr }) => pr.lookedMs));
      return open.sort((a, b) => Number(b.number) - Number(a.number)).map(({ number, pr }) => [
        number, advice(pr, newest), pr.blocker?.name ?? "(not named yet)", pr.blocker?.since ?? "(none)",
        pr.blocker === undefined ? "the fleet" : NOT_THE_FLEET.has(pr.blocker.owner) ? "a person" : `the fleet (${pr.blocker.owner})`,
        pr.repairSinceMs === undefined ? "(not in repair)" : iso(pr.repairSinceMs), pr.repair?.text ?? "none", pr.request?.text ?? "none", iso(pr.lookedMs),
      ]);
    },
    closed: () => closed,
  };
}

/** What a session does with one open pull request. "Leave it" holds only while a part of the fleet moves it and has time left. */
function advice(pr: OpenPr, newestLookMs: number): string {
  if (newestLookMs - pr.lookedMs > OPEN_PR_UNSEEN_MS) return "look: the fleet stopped looking at it";
  const inTime = pr.repairSinceMs === undefined || newestLookMs - pr.repairSinceMs <= OPEN_PR_FLEET_TIME_MS;
  if (pr.repair?.running === true && inTime) return "leave it: a repair is under way";
  if (pr.blocker !== undefined && NOT_THE_FLEET.has(pr.blocker.owner)) return "look: no part of the fleet moves it";
  return inTime ? "leave it" : "look: in repair for over 2 hours";
}
