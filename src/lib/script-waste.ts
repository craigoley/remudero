/**
 * lib/script-waste.ts — W1-T20811: THE FLEET FINDS THE COMMANDS ITS BUILDS REPEAT, FILES A TASK FOR THE SCRIPT THAT REPLACES THEM
 * AND CHECKS THE SAVING.
 *
 * The third source of the efficiency garden, beside memory-waste.ts and cpu-waste.ts. Every tool call of a worker sends its whole
 * conversation to the model again. So commands that many builds run one at a time cost far more than the work they do.
 *
 * Once a UTC day has ended, it reads that day's rows as a stream and keeps, for each build, how often it ran each fixed command
 * ({@link fixedCommand}): an npm script, a script of this repository, or an rmd verb. The commands that at least
 * {@link MIN_SHARE} of the last week's merged builds ran together are a finding ({@link commandsRunTogether}). It is priced at
 * their calls times the tokens of a call in those builds.
 *
 * ONE TASK AT A TIME. It asks for one of two remedies: a shared command runs them in one call, or the harness runs them and hands
 * back the result. This loop never writes or runs a script: the build, the review and the checks are the ordinary ones. The task
 * adds its row to {@link SHARED_COMMANDS}, and from then on no finding names those commands.
 *
 * MEASURED, NOT ASSUMED. The week after the script landed is compared with the week before, over merged builds that no model trial
 * and no hand-over drew, because those pick which builds they get. No saving: one more task that names the first. No saving again:
 * the operator's inbox.
 *
 * LIMIT. A `tool_signature` holds the program and its first argument only. So this loop can't see that two calls passed different
 * options, or what ran after the first command of a chained call. It can't see a repeated search or file read as one job either.
 * Those are most of a build's calls, and they need another answer.
 *
 * FALSIFIER: test/gardeners/the-script-loop-files-one-task-for-the-commands-builds-repeat.test.ts.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import { DraftRefusedError, type MeasuredShard } from "./efficiency-gardener.js";
import type { Escalation } from "./escalate.js";
import { slug } from "./feedback-docket.js";
import { writeAtomic } from "./fs-race-safe.js";
import { isMergedLedgerRow } from "./ledger-carry.js";
import { openLedgerUnion } from "./ledger-union.js";
import { RETRO_COMPLETION_LEDGER_STEPS } from "./ledger.js";
import { costPriority } from "./machine-filing.js";
import { HANDED_START_STEP } from "./model-trial.js";
import { commandsRunTogether, fixedCommand, type CommandCatalog } from "./workflow-mining.js";

const DAY_MS = 86_400_000;
/** The efficiency garden's own stop file: it stops all of its sources. */
const EFFICIENCY_OFF = "EFFICIENCY_OFF";
const WEEK = 7;
/** A build stays known this long: the week before a script landed is still there when the landing is seen some days late. */
const KEEP_DAYS = 3 * WEEK;
/** The share of a week's merged builds that must run the commands together. */
const MIN_SHARE = 0.25;
/** Fewer builds than this in a week say nothing about it. */
const MIN_BUILDS = 20;
/** One-sided 95%: how far apart two weeks' means must be before a fall is more than the builds' own spread. */
const ONE_SIDED_95 = 1.645;
/** How long commands wait once their draft was refused, so that they can't keep others from being offered. */
const REFUSED_DAYS = 3;
const SHOWN = 12;

/** What settled one task of this loop, so that the loop can measure it and no finding names these commands again. */
export interface SharedCommand {
  task: string;
  /** The one command that runs them now, spelled as {@link fixedCommand} does. Null: the harness runs them, and no worker calls anything. */
  runs: string | null;
  replaces: readonly string[];
}

export const SHARED_COMMANDS: readonly SharedCommand[] = [
  { task: "W1-T20810", runs: "node scripts/check-edits.mjs", replaces: [
    "node scripts/census-precheck.mjs", "npm run comment-load-signal", "node scripts/comment-load-ratchet.mjs", "node scripts/source-size-ratchet.mjs",
    "node scripts/coverage-session-blanking-check.mjs", "npm run test:tier:check", "node scripts/test-tier-manifest.mjs", "rmd census-membership",
    "node scripts/typecheck.mjs"] },
];

const READ_STEPS = ["run.start", "worker.activity", "worker.assignment", HANDED_START_STEP, ...RETRO_COMPLETION_LEDGER_STEPS, "pr.opened", "verdict", "verdict.merged", "pr.terminal"];

type Row = Record<string, unknown>;
interface Build {
  run: string;
  task: string;
  /** The day it started. */
  day: string;
  calls: number;
  /** Everything its workers read and wrote: the conversation is sent again with every call. */
  tokens: number;
  commands: Record<string, number>;
  pr?: string;
  /** The day its pull request merged. */
  merged?: string;
  /** A model trial or a hand-over drew it, so it is compared with nothing. */
  apart?: true;
}
/** What the commands cost one build, on average over a week's comparable builds. */
interface WeekCost { builds: number; calls: number; tokens: number }
export interface ScriptFinding {
  origin: string;
  commands: Array<{ command: string; calls: number }>;
  /** The builds that ran them all, of the week's merged builds, with the newest of them as examples. */
  builds: number;
  merged: number;
  examples: string[];
  /** The week's calls and tokens of these commands in those builds. */
  calls: number;
  tokens: number;
  day: string;
  /** The filing that saved nothing, on the second one, with the two weeks it was judged by. */
  previous?: { filing: string; before: WeekCost; after: WeekCost };
}
interface Pending { finding: ScriptFinding; filing: string; seen?: true; task?: string; closed?: string }
interface ScriptState {
  through?: string;
  builds: Build[];
  pending?: Pending;
  /** A finding whose first task saved nothing, until its second one is filed. */
  again?: ScriptFinding;
  /** Commands that a person ruled on or was asked about: no finding names them again. */
  settled: string[];
  /** Commands of a refused draft, with the day it was refused. */
  refused: Record<string, string>;
}

export interface ScriptWastePorts {
  stateDir: string;
  /** The repository whose builds are read, as `run.start` names it. */
  repo: string;
  catalog: () => CommandCatalog;
  log: (step: string, fields: Record<string, unknown>) => void;
  /** Each origin's task in either catalog, or a filing not landed yet. */
  tasks: () => Promise<ReadonlyMap<string, { id: string; state: "open" | "closed" | "withdrawn" }>>;
  file: (finding: ScriptFinding) => Promise<string | undefined>;
  escalate: (e: Escalation) => string;
  shared?: readonly SharedCommand[];
  clock?: Pick<Clock, "now">;
  rows?: (stateDir: string, since: string, onUnread: (path: string) => void) => AsyncIterable<Row>;
}

const dayAt = (ms: number): string => clockFromMillisFn(() => ms).iso().slice(0, 10);
const dayStart = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);
const daysAfter = (day: string, days: number): string => dayAt(dayStart(day) + days * DAY_MS);
const fieldsOf = (value: unknown): Row => value !== null && typeof value === "object" ? value as Row : {};
const textOf = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;
const meanOf = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
const spreadSquared = (values: readonly number[]): number => values.reduce((sum, v) => sum + (v - meanOf(values)) ** 2, 0) / (values.length - 1);
const shown = (n: number): string => Math.round(n).toLocaleString("en-US");
const ORIGIN = "script:";

/** Adds the rows of some days to the builds already known, which a later day's rows can still finish, merge or set apart. */
export async function foldBuildCommands(rows: AsyncIterable<Row>, builds: Build[], repo: string, fromDay: string, throughDay: string, catalog: CommandCatalog): Promise<void> {
  const byRun = new Map(builds.map((build) => [build.run, build]));
  const named = new Map<string, string | undefined>();
  for await (const row of rows) {
    const at = Date.parse(String(row.ts));
    if (!Number.isFinite(at)) continue;
    const day = dayAt(at);
    if (day < fromDay || day > throughDay) continue;
    const run = String(row.run_id);
    if (row.step === "run.start") {
      if (row.type !== "implement" || row.repo !== repo || byRun.has(run)) continue;
      const build: Build = { run, task: String(row.task_id), day, calls: 0, tokens: 0, commands: {} };
      builds.push(build);
      byRun.set(run, build);
      continue;
    }
    if (isMergedLedgerRow(row)) {
      // The sweep writes most merges under its own run, so a merge names its build by the pull request, or else by the task.
      const pr = textOf(row.pr_url);
      const build = builds.findLast((b) => pr !== undefined ? b.pr === pr : b.task === row.task_id) ?? byRun.get(run);
      if (build) build.merged ??= day;
      continue;
    }
    const build = byRun.get(run);
    if (!build) continue;
    if (row.step === "worker.activity") {
      if (row.event_kind !== "tool-executing") continue;
      build.calls += 1;
      const signature = textOf(row.tool_signature);
      if (signature === undefined) continue;
      if (!named.has(signature)) named.set(signature, fixedCommand(signature, catalog));
      const command = named.get(signature);
      if (command !== undefined) build.commands[command] = (build.commands[command] ?? 0) + 1;
    } else if (row.step === "worker.assignment") {
      const routing = fieldsOf(fieldsOf(row.worker_assignment).routing);
      if (fieldsOf(routing.model_trial).drawn === true || fieldsOf(routing.model_trial_elsewhere).drawn === true) build.apart = true;
    } else if (row.step === HANDED_START_STEP) {
      if (row.outcome === "used") build.apart = true;
    } else {
      build.pr = textOf(row.pr_url) ?? build.pr;
      if (!RETRO_COMPLETION_LEDGER_STEPS.has(String(row.step))) continue;
      const tokens = fieldsOf(row.tokens);
      for (const kind of ["input", "output", "cacheRead", "cacheCreation"]) if (typeof tokens[kind] === "number") build.tokens += tokens[kind];
    }
  }
}

const originOf = (commands: readonly string[], tries: number): string => `${ORIGIN}${slug(commands.join(" "), 100)}${tries > 1 ? `:${tries}` : ""}`;

/** The commands that enough of the week's merged builds ran together, or undefined. */
export function repeatedCommands(builds: readonly Build[], through: string, withheld: ReadonlySet<string>): ScriptFinding | undefined {
  const week = builds.filter((b) => b.merged !== undefined && b.day > daysAfter(through, -WEEK) && b.day <= through)
    .map((b) => ({ ...b, costPerCall: b.calls === 0 ? 0 : b.tokens / b.calls, commands: Object.fromEntries(Object.entries(b.commands).filter(([command]) => !withheld.has(command))) }));
  if (week.length < MIN_BUILDS) return undefined;
  const group = commandsRunTogether(week, Math.ceil(week.length * MIN_SHARE));
  if (group === undefined) return undefined;
  return { origin: originOf(group.commands, 1), day: through, builds: group.builds.length, merged: week.length, calls: group.calls, tokens: Math.round(group.cost),
    commands: group.commands.map((command) => ({ command, calls: group.builds.reduce((sum, b) => sum + b.commands[command]!, 0) })),
    examples: group.builds.slice(-5).map((b) => b.task) };
}

/** What these commands, and the one that replaced them, cost each comparable build that started in the week up to a day. */
function weekOf(builds: readonly Build[], last: string, commands: readonly string[]): Array<{ calls: number; tokens: number }> {
  return builds.filter((b) => b.merged !== undefined && b.apart === undefined && b.calls > 0 && b.tokens > 0 && b.day > daysAfter(last, -WEEK) && b.day <= last).map((b) => {
    const calls = commands.reduce((sum, command) => sum + (b.commands[command] ?? 0), 0);
    return { calls, tokens: calls * b.tokens / b.calls };
  });
}
const costOfWeek = (week: ReadonlyArray<{ calls: number; tokens: number }>): WeekCost =>
  ({ builds: week.length, calls: Math.round(meanOf(week.map((b) => b.calls)) * 100) / 100, tokens: Math.round(meanOf(week.map((b) => b.tokens))) });
/** Whether the second week's mean is lower by more than chance explains. */
function fell(before: readonly number[], after: readonly number[]): boolean {
  return meanOf(before) - meanOf(after) > ONE_SIDED_95 * Math.sqrt(spreadSquared(before) / before.length + spreadSquared(after) / after.length);
}

type Settled = { verdict: "withdrawn" | "not-landed" | "unmeasured" } | { verdict: "saved" | "no-saving"; before: WeekCost; after: WeekCost };

/** Settles the filed task, or returns undefined while its week has not come. */
function settle(state: ScriptState, pending: Pending, task: { id: string; state: string } | undefined, shared: readonly SharedCommand[]): Settled | undefined {
  const through = state.through!;
  if (task !== undefined) [pending.seen, pending.task] = [true, task.id];
  if (task?.state === "open") return undefined;
  if (task?.state === "withdrawn") return { verdict: "withdrawn" };
  // A filing no catalog ever showed has not landed: it is waited for, then dropped, and the commands may be found again.
  if (!pending.seen) return through >= daysAfter(pending.finding.day, WEEK) ? { verdict: "not-landed" } : undefined;
  pending.closed ??= state.builds.findLast((b) => b.task === pending.task && b.merged !== undefined)?.merged ?? through;
  const landed = pending.closed;
  if (through < daysAfter(landed, WEEK)) return undefined;
  const runs = shared.find((row) => row.task === pending.task)?.runs;
  const commands = [...new Set([...pending.finding.commands.map((c) => c.command), ...(runs ? [runs] : [])])];
  const before = weekOf(state.builds, daysAfter(landed, -1), commands), after = weekOf(state.builds, through, commands);
  if (before.length < MIN_BUILDS || after.length < MIN_BUILDS) return through >= daysAfter(landed, 2 * WEEK) ? { verdict: "unmeasured" } : undefined;
  const saved = fell(before.map((b) => b.calls), after.map((b) => b.calls)) && meanOf(after.map((b) => b.tokens)) < meanOf(before.map((b) => b.tokens));
  return { verdict: saved ? "saved" : "no-saving", before: costOfWeek(before), after: costOfWeek(after) };
}

const perBuild = (cost: WeekCost): string => `${cost.calls} calls and ${shown(cost.tokens)} tokens a build, over ${cost.builds} builds`;

function askPerson(ports: ScriptWastePorts, finding: ScriptFinding, filings: readonly string[], why: string): string {
  const names = finding.commands.map((c) => c.command);
  return ports.escalate({
    class: "MANUAL", taskId: `script-${slug(names.join(" "), 80)}`,
    summary: `no task reduced what ${names.length} repeated commands cost the builds`,
    detail: `The commands: ${names.join(", ")}. ${why} The tasks: ${filings.join(" and ")}. No other task is filed for these commands.`,
    options: [{ label: "accept", detail: "builds go on running these commands one at a time", kind: { type: "operator-only" } },
      { label: "redesign", detail: "choose another way to replace them", kind: { type: "operator-only" } }],
    recommendation: "accept", headDedup: "independent",
  });
}

function buildRows(stateDir: string, since: string, onUnread: (path: string) => void): AsyncIterable<Row> {
  // Most activity rows are heartbeats. They are dropped before the union remembers them, so a week's read stays small.
  return openLedgerUnion(stateDir, { since, step: READ_STEPS, where: (row) => row.step !== "worker.activity" || row.event_kind === "tool-executing",
    onUnreadArchive: onUnread, onUnreadLive: onUnread, onUnreadDirectory: onUnread });
}

async function readAndRule(ports: ScriptWastePorts): Promise<void> {
  const path = join(ports.stateDir, "script-waste-state.json");
  const state: ScriptState = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as ScriptState : { builds: [], settled: [], refused: {} };
  const through = dayAt((ports.clock ?? systemClock).now() - DAY_MS);
  if (state.through !== undefined && state.through >= through) return;
  const backfill = daysAfter(through, 1 - WEEK), next = state.through === undefined ? backfill : daysAfter(state.through, 1);
  const firstDay = next > backfill ? next : backfill;
  const unread: string[] = [];
  await foldBuildCommands((ports.rows ?? buildRows)(ports.stateDir, `${firstDay}T00:00:00.000Z`, (file) => void unread.push(file)), state.builds, ports.repo, firstDay, through, ports.catalog());
  if (unread.length > 0) {
    ports.log("script_waste.declined", { reason: "ledger read incomplete", unread: unread.length, failed: true });
    return;
  }
  state.builds = state.builds.filter((b) => b.day > daysAfter(through, -KEEP_DAYS));
  state.through = through;
  const save = (): void => void writeAtomic(path, JSON.stringify(state) + "\n");
  save();
  const today = state.builds.filter((b) => b.day === through);
  const ran = new Map<string, { builds: number; calls: number }>();
  for (const build of today) for (const [command, calls] of Object.entries(build.commands)) {
    const so = ran.get(command) ?? { builds: 0, calls: 0 };
    ran.set(command, { builds: so.builds + 1, calls: so.calls + calls });
  }
  ports.log("script_waste.day", { day: through, builds: today.length, merged: state.builds.filter((b) => b.merged === through).length, tool_calls: today.reduce((sum, b) => sum + b.calls, 0),
    commands: [...ran].sort((a, b) => b[1].calls - a[1].calls).slice(0, SHOWN).map(([command, n]) => `${command}: ${n.calls} calls in ${n.builds} builds`) });

  const tasks = await ports.tasks(), shared = ports.shared ?? SHARED_COMMANDS;
  const { pending } = state;
  const settled = pending && settle(state, pending, tasks.get(pending.finding.origin), shared);
  if (pending && settled) {
    const { finding, filing } = pending, names = finding.commands.map((c) => c.command);
    ports.log("script_waste.checked", { commands: names, filing, task: pending.task, landed: pending.closed, tries: finding.previous ? 2 : 1, ...settled });
    delete state.pending;
    if (settled.verdict === "withdrawn") state.settled.push(...names); // Somebody ruled on it.
    if (settled.verdict === "no-saving" && !finding.previous) {
      state.again = { ...finding, origin: originOf(names, 2), day: through, previous: { filing, before: settled.before, after: settled.after } };
    } else if (settled.verdict === "no-saving") {
      state.settled.push(...names);
      ports.log("script_waste.raised", { commands: names, issue_url: askPerson(ports, finding, [finding.previous!.filing, filing], `Before the last one: ${perBuild(settled.before)}. After it: ${perBuild(settled.after)}.`) });
    }
  }
  save();

  state.refused = Object.fromEntries(Object.entries(state.refused).filter(([, day]) => through < daysAfter(day, REFUSED_DAYS)));
  const withheld = new Set([...shared.flatMap((row) => row.replaces), ...state.settled, ...Object.keys(state.refused)]);
  let finding = state.again ?? repeatedCommands(state.builds, through, withheld);
  // A task of this name that is over was ruled on, though this state no longer knows it: the next commands are looked at instead.
  while (finding && !finding.previous && ["closed", "withdrawn"].includes(tasks.get(finding.origin)?.state ?? "")) {
    for (const { command } of finding.commands) withheld.add(command);
    finding = repeatedCommands(state.builds, through, withheld);
  }
  const own = finding && tasks.get(finding.origin);
  if (finding && !state.pending && own?.state === "open") state.pending = { finding, filing: own.id }; // Filed by a pass that ended before it could save.
  const waits = state.pending?.filing ?? [...tasks].find(([origin, task]) => origin.startsWith(ORIGIN) && task.state === "open")?.[1].id;
  ports.log("script_waste.found", { day: through, ...(finding ? { commands: finding.commands.map((c) => `${c.command}: ${c.calls}`), builds: finding.builds, merged: finding.merged, calls: finding.calls, tokens: finding.tokens } : {}),
    offered: finding !== undefined && waits === undefined, ...(waits ? { waits_for: waits } : {}), refused: Object.keys(state.refused) });
  save();
  if (finding === undefined || waits !== undefined) return;
  if (existsSync(join(ports.stateDir, EFFICIENCY_OFF))) return ports.log("script_waste.declined", { reason: EFFICIENCY_OFF });
  const names = finding.commands.map((c) => c.command);
  let filing: string | undefined;
  try {
    filing = await ports.file(finding);
  } catch (error) {
    ports.log("script_waste.declined", { commands: names, origin: finding.origin, reason: String(error), failed: true });
    if (error instanceof DraftRefusedError && finding.previous) {
      // Its commands are already covered, so nothing would find them again: a person is asked instead.
      delete state.again;
      state.settled.push(...names);
      ports.log("script_waste.raised", { commands: names, issue_url: askPerson(ports, finding, [finding.previous.filing], `Before it: ${perBuild(finding.previous.before)}. After it: ${perBuild(finding.previous.after)}. A second task was drafted and refused.`) });
    } else if (error instanceof DraftRefusedError) for (const name of names) state.refused[name] = through;
  }
  if (filing !== undefined) {
    delete state.again;
    state.pending = { finding, filing };
    ports.log("script_waste.filed", { commands: names, origin: finding.origin, filing, tries: finding.previous ? 2 : 1, builds: finding.builds, merged: finding.merged, calls: finding.calls, tokens: finding.tokens });
  }
  save();
}

/** One look per ended UTC day; every other call returns at once. Shares the efficiency garden's off switch. */
export async function runScriptWaste(ports: ScriptWastePorts): Promise<void> {
  if (existsSync(join(ports.stateDir, EFFICIENCY_OFF))) return;
  try {
    const lock = acquireDrainLock(join(ports.stateDir, "script-waste-state.lock"));
    try { await readAndRule(ports); }
    finally { lock.release(); }
  } catch (error) {
    const busy = error instanceof DrainLockError;
    ports.log("script_waste.declined", { reason: busy ? "another script pass is running" : String(error), failed: !busy });
  }
}

/** What the two remedies change: the shared command, the instructions that name commands to a worker, and the tests of both. */
const REMEDY_FILES = ["scripts/check-edits.mjs", "src/lib/compaction.ts", "src/lib/prompt-render.ts", "test/worker/one-command-checks-a-workers-saved-edits.test.ts",
  "test/compaction.test.ts", "test/prompt-render.test.ts"];

/** The task one finding becomes: replace the commands by one call or by none, and say which in {@link SHARED_COMMANDS}. */
export function scriptShard(finding: ScriptFinding, root: string): MeasuredShard {
  const { commands, builds, merged, calls, tokens, day, examples, previous } = finding;
  const files = ["src/lib/script-waste.ts", ...REMEDY_FILES.filter((file) => existsSync(join(root, file)))];
  const rationale = [
    `OBSERVED in the week to ${day}: ${builds} of ${merged} merged builds ran all of these ${commands.length} commands: ${commands.map((c) => `\`${c.command}\` (${shown(c.calls)} calls)`).join(", ")}.`,
    `They took ${shown(calls)} calls and about ${shown(tokens)} tokens in that week, because every call sends the build's whole conversation to the model again. Some of those builds: ${examples.join(", ")}.`,
    "NOT MEASURED: a call's options, and what ran after the first command of a chained call. The ledger keeps the first program and its first argument only, so check first that builds pass the same options.",
    ...(previous ? [`An earlier task on these commands saved nothing: ${previous.filing}. The week before it took ${perBuild(previous.before)}. The week after it took ${perBuild(previous.after)}. Read it first and take another way.`] : []),
    `WHO CHECKS THE SAVING: the loop that filed this task (src/lib/script-waste.ts). It compares the calls and tokens a build in the week after this task lands with the week before. ` +
      `Commands that cost as much as before bring ${previous ? "a question to a person" : "one more task, and after that a question to a person"}.`,
  ].join("\n");
  const title = `Replace ${commands.length} commands that builds run one at a time`;
  return {
    slug: slug(`script-${commands.map((c) => c.command.replace(/^(?:node scripts\/|npm run |rmd )/, "")).join("-")}`, 72).replace(/-+$/, ""),
    title: `chore(plan): file ${commands.length} commands that builds repeat`, body: rationale, proof: finding.origin,
    record: (taskId) => ({
      title, priority: costPriority(tokens), origin: finding.origin, files, risk: "high", band_meaning: "span",
      acceptance: [{ claim: "The commands are replaced, and the loop that measures the saving is told by what", proof: `grep: task: "${taskId}" in src/lib/script-waste.ts` },
        { claim: "One call, or no call, gives a worker every answer that the replaced commands gave, and a failure still says what to repair", proof: `unit test: ${taskId}: one call gives the answers of the commands it replaces` }],
      design: [
        "1. Read what each command answers, and why builds run it. Most are checks of the worker's own edits.",
        "2. Choose one of two remedies. A: add the commands to the shared command scripts/check-edits.mjs, which prints one line when all pass. " +
          "B: let the harness run them at the moment that builds do, and hand back the result.",
        "3. Change the instructions that name the old commands, so that a worker is told of the replacement alone.",
        `4. Add one row to SHARED_COMMANDS in src/lib/script-waste.ts: task "${taskId}", the command that runs them now (null for remedy B), and every command it replaces, spelled as above.`,
        "NO-INVARIANTS: The change may alter only who starts these commands and in how many calls, never what one of them checks or refuses.",
      ].join("\n"),
      rationale,
    }),
  };
}
