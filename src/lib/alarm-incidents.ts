/**
 * lib/alarm-incidents.ts (W1-T20001) — when an alarm of core's own rules (incident-invariants.ts) that triage closed may be
 * filed again, and which citation may close it.
 *
 * OBSERVED 2026-12-30: all eight alarms ever filed from those rules were closed as already decided, mostly with the task that
 * built the alarm, and the SRE lane passes over a closed fingerprint for good. An alarm that is right about a fault then
 * stays silent while the fault goes on.
 *
 * INVARIANT a-persons-closure-is-final: only a closure that triage wrote ({@link closedByTriage}) may be undone here.
 */
import type { FeedbackEntry } from "./feedback.js";
import { INVARIANT_INCIDENT_KIND, INVARIANT_INCIDENT_SOURCE, INVARIANT_TEMPLATE_IDS } from "./incident-invariants.js";
import { incidentTemplateFingerprint, resolveIncidentTemplate } from "./incident-templates.js";
import type { Plan } from "./plan.js";
import { envelope } from "./untrusted-envelope.js";

/** Each alarm rule by the fingerprint its rows and its feedback entry carry. */
const ALARM_RULES: ReadonlyMap<string, string> = new Map(Object.entries(INVARIANT_TEMPLATE_IDS).flatMap(([rule, templateId]) => {
  const resolved = resolveIncidentTemplate({ templateId, kind: INVARIANT_INCIDENT_KIND, source: INVARIANT_INCIDENT_SOURCE });
  return resolved.ok ? [[incidentTemplateFingerprint(resolved.template, INVARIANT_INCIDENT_KIND), rule] as const] : [];
}));

/** The alarm rule a fingerprint, or an entry's `incident#<fingerprint>` origin, belongs to; undefined for any other incident. */
export function alarmRuleOf(fingerprintOrOrigin: string): string | undefined {
  return ALARM_RULES.get(fingerprintOrOrigin.replace(/^incident#/, ""));
}

export function citedTaskIds(text: string): string[] {
  return [...new Set([...text.matchAll(/\bW\d+-T\d+\b/g)].map((m) => m[0]))];
}

/** Where a decision to live with a fault is written. The master plan and the task records say what to build, not that. */
const DECISION_DOCUMENT = /\bDECISIONS\.md\b|\bdoctrine\//;

/** A closure that triage wrote on its own: it names a reason, and nothing in the entry says that a person answered or ruled. */
export function closedByTriage(entry: Pick<FeedbackEntry, "status" | "settled_reason" | "answered_by" | "thread_id">): boolean {
  return entry.status === "rejected" && !!entry.settled_reason && !/^operator\b/i.test(entry.settled_reason) && !entry.answered_by && !entry.thread_id;
}

/** `open`: still to be built. `merged`: on main since `atMs`. `past`: retired, or recorded as done with no commit on main. */
export type AlarmTask = { id: string } & ({ state: "open" } | { state: "merged"; atMs: number } | { state: "past" });

const PAST_STATUSES: ReadonlySet<string> = new Set(["blocked", "merged", "done"]);

/** Each of `tasks` with its state: a commit on main decides first, because a merged task's record can still say `queued`. */
export async function alarmTaskStates(
  tasks: readonly { id: string; status: string }[], git: (args: string[]) => Promise<string>,
): Promise<AlarmTask[]> {
  if (tasks.length === 0) return [];
  const out = await git(["log", "origin/main", "-E", `--grep=^Remudero-Task: *(${tasks.map((t) => t.id).join("|")}) *$`, "--format=%x01%ct%n%B"]);
  const merged = new Map<string, number>();
  for (const chunk of out.split("\u0001").slice(1)) {
    const [at, ...body] = chunk.split("\n");
    for (const m of body.join("\n").matchAll(/^Remudero-Task:\s*(\S+)\s*$/gm)) {
      merged.set(m[1]!, Math.max(merged.get(m[1]!) ?? 0, Number(at) * 1000));
    }
  }
  return tasks.map(({ id, status }) => merged.has(id) ? { id, state: "merged", atMs: merged.get(id)! }
    : { id, state: PAST_STATUSES.has(status) ? "past" : "open" });
}

/** The tasks an entry stands on: those its closure cites and those that say they end this fingerprint, over every readable plan. */
export function alarmTasks(entry: Pick<FeedbackEntry, "origin" | "settled_reason">, plans: readonly Plan[]): { id: string; status: string }[] {
  const fingerprint = entry.origin.replace(/^incident#/, "");
  const cited = new Set(citedTaskIds(entry.settled_reason ?? ""));
  const found = plans.flatMap((plan) => plan.tasks.filter((t) => cited.has(t.id) || t.ends_incidents?.some((f) => fingerprint.startsWith(f))));
  // A cited id that no plan holds can still be a merged one; without a commit on main it ends nothing.
  return [...new Map([...[...cited].map((id) => ({ id, status: "blocked" })), ...found].map((t) => [t.id, { id: t.id, status: t.status }])).values()];
}

/** {@link alarmTasks} over both plans, with their state. An unread plan is an error: a guess could file an alarm twice or keep
 *  it silent for a day. */
export async function readAlarmTasks(
  entry: FeedbackEntry, publicPlan: Plan | undefined, ops: { outcome: string; plan?: Plan } | undefined, git: (args: string[]) => Promise<string>,
): Promise<AlarmTask[]> {
  if (publicPlan === undefined || ops?.plan === undefined || ops.outcome !== "ok") {
    throw new Error(`a plan is unread (ops catalog: ${ops?.outcome ?? "not read yet"})`);
  }
  return alarmTaskStates(alarmTasks(entry, [publicPlan, ops.plan]), git);
}

const DAY_MS = 24 * 3_600_000;

/**
 * What a filed alarm that fires now means. `open`: triage or a person has it in hand. `closed`: it stays closed.
 * `covered`: an open task is to end it, so this firing belongs to that task. `returns`: it is filed again, because it still
 * fires a full day after it was filed and after the last of its tasks merged. The day lets a fix reach the host and lets the
 * rules' own windows, a day at most, move past it.
 */
export type AlarmStanding = { kind: "open" } | { kind: "closed" } | { kind: "covered"; taskId: string } | { kind: "returns"; merged: string[] };

export async function alarmStanding(
  entry: FeedbackEntry, lastFiredMs: number, readTasks: () => Promise<readonly AlarmTask[]>,
): Promise<AlarmStanding> {
  const rejected = entry.status === "rejected";
  const handled: AlarmStanding = { kind: rejected ? "closed" : "open" };
  if (rejected ? !closedByTriage(entry) || DECISION_DOCUMENT.test(entry.settled_reason!) : entry.status !== "accepted" && entry.status !== "proposed") return handled;
  const tasks = await readTasks();
  const open = tasks.find((t) => t.state === "open");
  if (open !== undefined) return { kind: "covered", taskId: open.id };
  const merged = tasks.flatMap((t) => t.state === "merged" ? [t] : []);
  // A proposal whose task is not in a plan yet is still in hand.
  if (!rejected && merged.length === 0) return handled;
  const settledMs = Math.max(Date.parse(entry.ts), ...merged.map((t) => t.atMs));
  return lastFiredMs > settledMs + DAY_MS ? { kind: "returns", merged: merged.map((t) => t.id) } : handled;
}

/** Why an ALREADY_DECIDED citation can't close this alarm, or undefined when it can: a cited task is still open or merged
 *  after the alarm was filed, or a written decision is cited. Always undefined for an entry that is no alarm. */
export function alarmClosureRefusal(entry: Pick<FeedbackEntry, "origin" | "ts">, citation: string, tasks: readonly AlarmTask[]): string | undefined {
  const rule = alarmRuleOf(entry.origin);
  if (rule === undefined || DECISION_DOCUMENT.test(citation)) return undefined;
  if (tasks.some((t) => t.state === "open" || (t.state === "merged" && t.atMs > Date.parse(entry.ts)))) return undefined;
  const past = tasks.map((t) => t.id).join(", ");
  return `the alarm "${rule}" was filed on ${entry.ts}, and ${past === "" ? "you cited no task" : `no open task is among ${past}, and none of them merged after that`}, ` +
    "so what you cited did not end what the alarm found";
}

/** What triage is told about an alarm: what its closure needs, and what the alarm found. Empty for any other entry. */
export function alarmTriageNote(origin: string, finding?: string): string {
  const rule = alarmRuleOf(origin);
  if (rule === undefined) return "";
  return [
    "",
    "",
    `=== THIS ENTRY IS AN ALARM OF CORE'S OWN RULE "${rule}" (src/lib/incident-invariants.ts) ===`,
    "It fired because a limit was crossed on the live host. The task that built the alarm, or an earlier fix that is already",
    "merged, does not end what it found. Use ALREADY_DECIDED only when you cite a task that is still open and will end it, one",
    "that merged after this entry was filed, or a decision in DECISIONS.md or doctrine/ to accept it. Otherwise find the cause",
    "in the code and use PROPOSED. Never propose a higher limit or a rule that looks less often: that is a person's decision, so use AMBIGUOUS.",
    ...(finding === undefined ? [] : ["What the alarm found when it was filed:", envelope(finding, "feedback-entry")]),
  ].join("\n");
}

/** {@link alarmClosureRefusal} for a triage run: the cited tasks with their record status, and main's history for the merges.
 *  A cited id that no catalog could be read for is no refusal; decideTriage asks a person about that one. */
export async function citedAlarmRefusal(
  entry: Pick<FeedbackEntry, "origin" | "ts">, citation: string,
  evidence: { taskStatus?: ReadonlyMap<string, string>; uncheckableIds?: ReadonlySet<string> }, git: (args: string[]) => Promise<string>,
): Promise<string | undefined> {
  const ids = citedTaskIds(citation);
  if (alarmRuleOf(entry.origin) === undefined || ids.some((id) => evidence.uncheckableIds?.has(id))) return undefined;
  const known = ids.map((id) => ({ id, status: evidence.taskStatus?.get(id) ?? "blocked" }));
  return alarmClosureRefusal(entry, citation, await alarmTaskStates(known, git));
}

/** Added to the prompt when an alarm's closure was refused. */
export function alarmRetryNote(refusal: string): string {
  return `\n\n=== YOUR LAST ANSWER WAS REFUSED ===\nYou answered ALREADY_DECIDED, but ${refusal}. Triage the entry again from the start.`;
}
