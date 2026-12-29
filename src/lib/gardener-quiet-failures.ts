import type { Escalation } from "./escalate.js";
import { fixedClock } from "./clock.js";

/**
 * W1-T19801: a gardener step that fails in every pass while the pass around it succeeds.
 *
 * MEASURED 2026-12-25 to 12-28: the config gardener's mount check ran out of memory in 46 of 46 passes. Each pass logged that,
 * went on without the answer and exited 0, so the overseer, which judges whole passes, saw a healthy gardener.
 *
 * A SERIES is one gardener and one step that says the same thing in successive passes, numbers aside. The text matters: a step
 * that names another pull request each time is a gardener at work. A pass that finished its look without the row read what the
 * step reads, and ends the series; a pass that stopped early says nothing either way. PURE: rows in, findings out.
 */
type Row = Record<string, unknown>;

const HOUR_MS = 3_600_000;
/** A series is a finding once it is this many passes long and this old, so an outage of an hour or a night is none. */
export const QUIET_FAILURE_MIN_PASSES = 5;
export const QUIET_FAILURE_MIN_SPAN_MS = 24 * HOUR_MS;
const TEXT_MAX = 1000;
const SHOWN_MAX = 300;

const QUIET_WORDS = "unread|unreadable|unavailable|unconfirmed|unchecked|failed|degraded";
/** The same said in a sentence, which can begin with a capital letter. */
const SAYS_QUIET = `(?<![A-Za-z])(${[...QUIET_WORDS.split("|"), "incomplete", "could not be read", "cannot read"]
  .map((words) => `[${words[0]!.toUpperCase()}${words[0]}]${words.slice(1)}`).join("|")})(?![a-z])`;
const QUIET_STEP = new RegExp(`[._](${QUIET_WORDS})$`);
const QUIET_REASON = new RegExp(SAYS_QUIET);
/** The raw ledger lines the rule reads: a step or a reason that says so, a row with an error, or a `.pass` row, written inside a
 *  gardener's pass. The origin is the last thing a row gets. `quietFailureText` decides on the parsed row. */
export const QUIET_FAILURE_LINE = `"(step":"[^"]*([._](${QUIET_WORDS})|\\.pass)"|error":"[^"]|reason":"([^"\\\\]|\\\\.)*${SAYS_QUIET}).*"gardener_origin":\\{"state":"linked"`;
const ENVELOPE: ReadonlySet<string> = new Set(["ts", "step", "run_id", "task_id", "host", "actor", "actor_pid", "lane", "gardener_origin"]);

/** What a row that failed quietly says, for the comparison (`same`) and for a reader (`shown`). */
export interface QuietText { same: string; shown: string }

export function quietFailureText(row: Row): QuietText | undefined {
  if (typeof row.step !== "string") return undefined;
  const failed = QUIET_STEP.test(row.step) || (typeof row.error === "string" && row.error !== "") ||
    (typeof row.reason === "string" && QUIET_REASON.test(row.reason));
  if (!failed) return undefined;
  const said = JSON.stringify(Object.fromEntries(Object.entries(row).filter(([key]) => !ENVELOPE.has(key))));
  const told = [row.error, row.reason].find((text) => typeof text === "string" && text !== "");
  return { same: said.replace(/\d+/g, "#").slice(0, TEXT_MAX), shown: String(told ?? said).slice(0, SHOWN_MAX) };
}

export interface QuietFailure {
  gardener: string;
  step: string;
  passes: number;
  since: number;
  /** What the step said, one line per different text. */
  texts: string[];
}

interface Pass { at: number; complete: boolean; said: Map<string, Map<string, string>> }
interface Series { passes: number; since: number; last: number; shown: string }

function originOf(row: Row): { name: string; passId: string } | undefined {
  const origin = row.gardener_origin as { name?: unknown; passId?: unknown } | null | undefined;
  return typeof origin?.name === "string" && typeof origin.passId === "string" ? { name: origin.name, passId: origin.passId } : undefined;
}

/** Every gardener's passes, oldest first. `owned` steps belong to another check of the overseer. */
function passesByGardener(rows: readonly Row[], isPassRow: (step: string) => boolean, owned: (step: string) => boolean): Map<string, Pass[]> {
  const byId = new Map<string, Pass & { gardener: string }>();
  for (const row of rows) {
    const origin = originOf(row);
    const at = Date.parse(String(row.ts));
    if (origin === undefined || typeof row.step !== "string" || !Number.isFinite(at)) continue;
    const pass = byId.get(origin.passId) ?? { gardener: origin.name, at, complete: false, said: new Map<string, Map<string, string>>() };
    byId.set(origin.passId, pass);
    pass.at = Math.max(pass.at, at);
    if (isPassRow(row.step)) pass.complete = true;
    const text = owned(row.step) ? undefined : (row.quiet as QuietText | undefined) ?? quietFailureText(row);
    if (text === undefined) continue;
    const said = pass.said.get(row.step) ?? new Map<string, string>();
    pass.said.set(row.step, said.set(text.same, text.shown));
  }
  const out = new Map<string, Pass[]>();
  for (const pass of byId.values()) out.set(pass.gardener, [...(out.get(pass.gardener) ?? []), pass]);
  for (const list of out.values()) list.sort((a, b) => a.at - b.at);
  return out;
}

export interface QuietFailureReading {
  /** The series that are long and old enough to report, one entry per gardener and step. */
  findings: QuietFailure[];
  /** Whether a gardener went through a complete pass without that step's row since the row was last written. */
  recovered: (gardener: string, step: string) => boolean;
}

/** The series still running after each gardener's newest pass. */
export function readQuietFailures(rows: readonly Row[], isPassRow: (step: string) => boolean, owned: (step: string) => boolean): QuietFailureReading {
  const passes = passesByGardener(rows, isPassRow, owned);
  const findings: QuietFailure[] = [];
  for (const [gardener, list] of passes) {
    // A gardener that never says it finished gives no sign of a recovery, so its rows make no series.
    if (!list.some((pass) => pass.complete)) continue;
    const running = new Map<string, Map<string, Series>>();
    for (const pass of list) {
      if (pass.complete) for (const [step, series] of running) {
        const said = pass.said.get(step) ?? new Map<string, string>();
        for (const same of series.keys()) if (!said.has(same)) series.delete(same);
      }
      for (const [step, said] of pass.said) {
        const series = running.get(step) ?? new Map<string, Series>();
        running.set(step, series);
        for (const [same, shown] of said) series.set(same, { passes: (series.get(same)?.passes ?? 0) + 1, since: series.get(same)?.since ?? pass.at, last: pass.at, shown });
      }
    }
    for (const [step, series] of running) {
      const long = [...series.values()].filter((s) => s.passes >= QUIET_FAILURE_MIN_PASSES && s.last - s.since >= QUIET_FAILURE_MIN_SPAN_MS);
      if (long.length === 0) continue;
      findings.push({ gardener, step, passes: Math.max(...long.map((s) => s.passes)), since: Math.min(...long.map((s) => s.since)),
        texts: [...new Set(long.map((s) => s.shown))] });
    }
  }
  findings.sort((a, b) => `${a.gardener} ${a.step}`.localeCompare(`${b.gardener} ${b.step}`));
  return { findings, recovered: (gardener, step) => passes.get(gardener)?.findLast((pass) => pass.complete || pass.said.has(step))?.said.has(step) === false };
}

export function quietFailureEscalation(failure: QuietFailure): Escalation {
  return {
    class: "BLOCKED",
    taskId: `gardener-quiet-failure:${failure.gardener}:${failure.step}`,
    summary: `the ${failure.gardener} gardener writes \`${failure.step}\` in every pass, and its passes still count as good`,
    detail: `${failure.passes} passes in a row since ${fixedClock(failure.since).iso()} said the same, numbers aside:\n\n` +
      failure.texts.slice(0, 5).map((text) => `- ${text}`).join("\n") +
      "\n\nWhat this step reads has been missing from every one of those passes. This closes once a pass goes through without the row.",
    options: [
      { label: "repair-step", detail: "find why the step fails and repair that" },
      { label: "remove-step", detail: "remove the step when nothing uses its answer" },
    ],
    recommendation: "repair-step",
    headDedup: "independent",
  };
}
