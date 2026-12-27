/**
 * lib/risk-judge-week.ts — W1-T19187: how often the risk judge stops a change for nothing, as one number a week.
 *
 * A stop ends with a label (`risk_judge.stop_checked`). The number is the share of false alarms among the stops that got a
 * clear label. As the judge gets better, stops become rare and the share jumps about, so the counts always stand beside it.
 *
 * Two parties give labels: a check of main after the merge (`main_check`) and a second company's model while the pull
 * request is held (`second_opinion`). Each count says which. A stop that both looked at says whether the second model was
 * right, so a labeller that is often wrong shows up here.
 */
import { fixedClock } from "./clock.js";

type Row = Readonly<Record<string, unknown>>;

export const RISK_STOP_LABEL_STEP = "risk_judge.stop_checked";
const RULING_STEPS: ReadonlySet<unknown> = new Set(["risk_judge.decision", "risk_judge.recorded"]);

export type StopLabel = "false_alarm" | "confirmed" | "unproven";
const LABELS: readonly StopLabel[] = ["false_alarm", "confirmed", "unproven"];
export type LabelCounts = Record<StopLabel, number>;
const noLabels = (): LabelCounts => ({ false_alarm: 0, confirmed: 0, unproven: 0 });

export interface StopLabelEntry { label: StopLabel; source: string; ts: string }

export interface RiskStopFold {
  /** By the Monday a week starts on (UTC): the judge's rulings, and how many stopped the change. */
  rulings: Map<string, { rulings: number; stops: number }>;
  /** By pull request: the newest label of each source. */
  labels: Map<string, StopLabelEntry[]>;
}

export interface RiskStopWeek {
  week: string;
  rulings: number;
  stops: number;
  /** Pull requests by the label that stands. */
  labelled: LabelCounts;
  /** False alarms among the false alarms and confirmed faults; null when there is neither. */
  falseAlarmShare: number | null;
  bySource: Record<string, LabelCounts>;
}

export interface RiskStopReport {
  weeks: RiskStopWeek[];
  /** Stops that both the second opinion and main were asked about, and how often main found otherwise. */
  secondOpinionChecked: { checked: number; overturned: number };
}

export const emptyRiskStopFold = (): RiskStopFold => ({ rulings: new Map(), labels: new Map() });

/** The Monday that starts the week of a row, or undefined for a row with no readable time. */
function weekOf(ts: unknown): string | undefined {
  const at = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
  if (Number.isNaN(at)) return undefined;
  const day = fixedClock(at).date();
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/** Whether a row is the judge's own ruling. A second opinion lifts a stop with a row of the same step that names itself. */
export const isOwnRiskRuling = (row: Row): boolean => RULING_STEPS.has(row.step) && row.decided_by === undefined;

/** Read one row, or leave it: every other row is ignored. */
export function foldRiskStopRow(fold: RiskStopFold, row: Row): void {
  const week = weekOf(row.ts);
  if (week === undefined) return;
  // A ruling on a change names the head it was made on. One on a plan record that a machine filed has no head, and stops no change.
  if (isOwnRiskRuling(row) && typeof row.head_sha === "string" && row.availability !== "unavailable") {
    const counts = fold.rulings.get(week) ?? { rulings: 0, stops: 0 };
    counts.rulings++;
    if (row.action === "escalate") counts.stops++;
    fold.rulings.set(week, counts);
  }
  const label = LABELS.find((known) => known === row.label);
  if (row.step !== RISK_STOP_LABEL_STEP || label === undefined || typeof row.pull_request !== "string") return;
  const entry = { label, source: typeof row.decided_by === "string" ? row.decided_by : "unnamed", ts: row.ts as string };
  const others = fold.labels.get(row.pull_request) ?? [];
  const same = others.find((known) => known.source === entry.source);
  if (same !== undefined && same.ts > entry.ts) return;
  fold.labels.set(row.pull_request, [...others.filter((known) => known !== same), entry]);
}

/** The label that stands: a clear one before an unclear one, main before the second opinion, then the newest. */
function standing(entries: readonly StopLabelEntry[]): StopLabelEntry {
  const rank = (entry: StopLabelEntry): string => `${entry.label === "unproven" ? 0 : 1}${entry.source === "main_check" ? 1 : 0}${entry.ts}`;
  return entries.reduce((best, entry) => (rank(entry) > rank(best) ? entry : best));
}

/** The report, oldest week first. It names no pull request. */
export function riskStopReport(fold: RiskStopFold): RiskStopReport {
  const weeks = new Map<string, Omit<RiskStopWeek, "week" | "falseAlarmShare">>();
  const at = (week: string) => {
    const found = weeks.get(week) ?? { rulings: 0, stops: 0, labelled: noLabels(), bySource: {} };
    weeks.set(week, found);
    return found;
  };
  for (const [week, counts] of fold.rulings) Object.assign(at(week), counts);
  const secondOpinionChecked = { checked: 0, overturned: 0 };
  for (const entries of fold.labels.values()) {
    const { label, source, ts } = standing(entries);
    const week = at(weekOf(ts)!);
    week.labelled[label]++;
    (week.bySource[source] ??= noLabels())[label]++;
    const [second, main] = ["second_opinion", "main_check"].map((name) => entries.find((e) => e.source === name && e.label !== "unproven"));
    if (second === undefined || main === undefined) continue;
    secondOpinionChecked.checked++;
    if (second.label !== main.label) secondOpinionChecked.overturned++;
  }
  return {
    weeks: [...weeks].sort(([a], [b]) => (a < b ? -1 : 1)).map(([week, counts]) => {
      const clear = counts.labelled.false_alarm + counts.labelled.confirmed;
      return { week, ...counts, falseAlarmShare: clear === 0 ? null : counts.labelled.false_alarm / clear };
    }),
    secondOpinionChecked,
  };
}

export const riskStopFoldToJson = (fold: RiskStopFold): Record<string, unknown> => ({ rulings: [...fold.rulings], labels: [...fold.labels] });

/** A checkpoint written before this fold existed has none, so the count starts at the rows read after it. */
export function riskStopFoldFromJson(json: unknown): RiskStopFold {
  const stored = (json ?? {}) as { rulings?: unknown; labels?: unknown };
  const entries = <V>(value: unknown): Array<[string, V]> => (Array.isArray(value) ? value as Array<[string, V]> : []);
  return { rulings: new Map(entries(stored.rulings)), labels: new Map(entries(stored.labels)) };
}

/** The weekly line of the daily summary, over the rows of its window. Undefined when the judge made no ruling and no label came in. */
export function riskStopWeekLine(rows: Iterable<Row>, sinceIso: string): string | undefined {
  const fold = emptyRiskStopFold();
  for (const row of rows) foldRiskStopRow(fold, row);
  const { weeks, secondOpinionChecked: second } = riskStopReport(fold);
  if (weeks.length === 0) return undefined;
  const total = (count: (week: RiskStopWeek) => number): number => weeks.reduce((sum, week) => sum + count(week), 0);
  const falseAlarms = total((w) => w.labelled.false_alarm);
  const clear = falseAlarms + total((w) => w.labelled.confirmed);
  const unclear = total((w) => w.labelled.unproven);
  return `safety judge, week since ${sinceIso}: ${total((w) => w.stops)} of ${total((w) => w.rulings)} rulings stopped a change; ` +
    (clear === 0 ? "no stop has a clear label yet" : `${falseAlarms} of ${clear} labelled stops were false alarms (${Math.round(100 * falseAlarms / clear)}%)`) +
    (unclear === 0 ? "" : `, ${unclear} more could not be settled`) +
    (second.checked === 0 ? "" : `; main disagreed with the second model on ${second.overturned} of ${second.checked}`);
}

/** W1-T19189: the rows that say what became of the judge's exam. */
const isRiskExamRow = (row: Row): boolean => row.step === "risk_judge.exam_result" || row.step === "risk_judge.exam_waits";

/** One line on the newest of them: what the last round chose, also when nothing won, or what the next one waits for. */
export function riskExamWeekLine(rows: Iterable<Row>): string | undefined {
  let newest: Row | undefined;
  for (const row of rows) if (isRiskExamRow(row) && (newest === undefined || String(row.ts) > String(newest.ts))) newest = row;
  if (newest === undefined) return undefined;
  if (newest.step === "risk_judge.exam_waits") return `safety judge exam: no round, since ${String(newest.reason)}`;
  const outcome = newest.outcome === "won" ? `${String(newest.candidate)} won` : newest.outcome === "nothing-won" ? "nothing won" : "it decided nothing";
  return `safety judge exam, round ${String(newest.round)}: ${outcome}, since ${String(newest.reason)}`;
}

const isLearnedChange = (row: Row): boolean => row.step === "risk_judge.learned_changed";

/** W1-T19191: one line on the week's last change of a learned judge: it goes live, goes back or no longer fits. */
export function riskLearnedWeekLine(rows: Iterable<Row>): string | undefined {
  let newest: Row | undefined;
  for (const row of rows) if (isLearnedChange(row) && (newest === undefined || String(row.ts) > String(newest.ts))) newest = row;
  if (newest === undefined) return undefined;
  const became = newest.to === "live" ? "passed its trial" : newest.to === "back" ? "went back" : "was switched off";
  const rules = newest.now_rules === "policy" ? "the judge of plan/policy.yaml" : String(newest.now_rules);
  return `safety judge, learned "${String(newest.learned)}" ${became}, since ${String(newest.reason)}; now ruling: ${rules}`;
}

/** The rows that the judge's weekly lines are made from. */
export const isRiskWeekRow = (row: Row): boolean =>
  row.step === RISK_STOP_LABEL_STEP || isRiskExamRow(row) || isLearnedChange(row) || isOwnRiskRuling(row);
