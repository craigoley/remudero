/**
 * What an agent spends finding its way: input tokens, files opened and searches that found nothing, before its first
 * edit and in total. And the comparison that turns a withheld-arm trial into a verdict: every task draws a side, its
 * first build is measured, and when the trial's builds are in one verdict is written that the next build follows.
 *
 * INVARIANT unread-is-unmeasured: a run that can't be read is counted with its reason and adds nothing to either side.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { TASK_ARM_UNIT, taskArmWithheld } from "./task-arm.js";
import { prUrlKey } from "./ledger-carry.js";

// ── One run's transcripts

export interface OrientationTotals {
  inputTokens: number;
  /** Distinct files opened. */
  filesOpened: number;
  /** Times a file was opened after the first. */
  filesReopened: number;
  emptySearches: number;
}

export type RunOrientation =
  | { state: "measured"; edited: boolean; beforeEdit: OrientationTotals; total: OrientationTotals }
  | { state: "unmeasured"; reason: string };

type Row = Record<string, unknown>;

const asRow = (value: unknown): Row | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : undefined;
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const tokenCount = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/** A quoted or bare word of a shell command. */
const SHELL_WORD = /"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"']+)/g;
const SHELL_SPLIT = /&&|\|\||[;|\n]/;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/g;
const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
const SHELL_EDIT = /\bapply_patch\b|\bgit\s+apply\b|\bsed\s+(?:-\S+\s+)*-i|\bperl\s+-\w*i|(?:^|[^0-9>&=-])>{1,2}\s*(?!&|\/dev\/|\/tmp\/|\$|>)[\w.\/-]/;
const READS_ALL_ARGUMENTS = new Set(["cat", "nl", "less", "more", "bat", "head", "tail"]);
const READS_AFTER_SCRIPT = new Set(["sed", "awk"]);
const SEARCHES = new Set(["rg", "grep", "egrep", "ag", "find", "fd"]);

interface ShellReading { files: string[]; edits: boolean; searches: boolean }

/** Where output goes is not a file that was opened. */
const REDIRECT = /\d?>{1,2}\s*(?:&\d|\S+)/g;

/** What one shell command opened, whether it wrote a file, and whether all of it was searching. */
function readShell(command: string, cwd: string): ShellReading {
  const heredocs = command.replace(HEREDOC, " ");
  const edits = SHELL_EDIT.test(heredocs.replace(QUOTED, "''"));
  const files: string[] = [];
  let at = cwd;
  let searches = false;
  let other = false;
  // Quoted separators must not split a word, so they are cut out first and put back by index.
  const quoted: string[] = [];
  const bare = heredocs.replace(QUOTED, (found) => `\u0001${quoted.push(found) - 1}\u0001`);
  for (const [index, segment] of bare.replace(REDIRECT, " ").split(SHELL_SPLIT).entries()) {
    const words = [...segment.replace(/\u0001(\d+)\u0001/g, (_, n: string) => quoted[Number(n)]!).matchAll(SHELL_WORD)]
      .map((m) => m[1] ?? m[2] ?? m[3]!);
    const name = words[0] === "git" ? `git ${words[1] ?? ""}` : (words[0] ?? "");
    const args = words.slice(words[0] === "git" ? 2 : 1).filter((word) => !word.startsWith("-") && !/^\d+$/.test(word) && !/[$<>*]/.test(word));
    if (name === "cd") { if (args[0] !== undefined) at = posix.resolve(at, args[0]); continue; }
    if (SEARCHES.has(name) || name === "git grep") searches = true;
    else if (index === 0 || !READS_ALL_ARGUMENTS.has(name) || args.length > 0) other ||= name !== "";
    const opened = READS_ALL_ARGUMENTS.has(name) ? args : READS_AFTER_SCRIPT.has(name) && !words.some((word) => /^-\w*i/.test(word)) ? args.slice(1) : [];
    files.push(...opened.map((file) => posix.resolve(at, file)));
  }
  return { files, edits, searches: searches && !other };
}

/** What a search that matched nothing prints, in each worker's own words. */
const NOTHING_FOUND = /^(?:\(Bash completed with no output\)|Exit code 1|No (?:files|matches) found.*|Found 0 .*)?$/s;

class OrientationTally {
  #opened = new Map<string, number>();
  #emptySearches = 0;
  inputTokens = 0;
  before: OrientationTotals | undefined;

  open(file: string): void { this.#opened.set(file, (this.#opened.get(file) ?? 0) + 1); }
  searchedInVain(): void { this.#emptySearches++; }
  now(): OrientationTotals {
    const opens = [...this.#opened.values()].reduce((sum, n) => sum + n, 0);
    return { inputTokens: this.inputTokens, filesOpened: this.#opened.size, filesReopened: opens - this.#opened.size, emptySearches: this.#emptySearches };
  }
  /** The request that asked for the edit was spent before it, so its tokens belong to the time before the edit. */
  edited(): void { this.before ??= this.now(); }
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((block) => text(asRow(block)?.text)).join("\n") : "";
}

/** One Claude Code session: each request's usage is on the first of its rows. Returns false without a single request. */
function tallyClaude(rows: readonly Row[], tally: OrientationTally): boolean {
  const requests = new Set<string>();
  const searches = new Set<string>();
  for (const row of rows) {
    const message = row.isSidechain === true ? undefined : asRow(row.message);
    if (message === undefined) continue;
    const cwd = text(row.cwd) || "/";
    const usage = row.type === "assistant" ? asRow(message.usage) : undefined;
    if (usage !== undefined && typeof message.id === "string" && !requests.has(message.id)) {
      requests.add(message.id);
      tally.inputTokens += tokenCount(usage.input_tokens) + tokenCount(usage.cache_read_input_tokens) + tokenCount(usage.cache_creation_input_tokens);
    }
    for (const block of (Array.isArray(message.content) ? message.content : []).map(asRow)) {
      if (block?.type === "tool_use") {
        const input = asRow(block.input) ?? {};
        const name = text(block.name);
        if (EDIT_TOOLS.has(name)) tally.edited();
        else if (name === "Read" && text(input.file_path) !== "") tally.open(posix.resolve(cwd, text(input.file_path)));
        else if (name === "Grep" || name === "Glob") searches.add(text(block.id));
        else if (name === "Bash") {
          const shell = readShell(text(input.command), cwd);
          if (shell.edits) tally.edited();
          for (const file of shell.files) tally.open(file);
          if (shell.searches) searches.add(text(block.id));
        }
      } else if (block?.type === "tool_result" && searches.has(text(block.tool_use_id)) && NOTHING_FOUND.test(blockText(block.content).trim())) {
        tally.searchedInVain();
      }
    }
  }
  return requests.size > 0;
}

/** The shell command of a Codex tool call: `exec_command` takes `cmd`, the older `shell` takes `command`. */
function codexCommand(payload: Row): { command: string; cwd: string } | undefined {
  let args: Row | undefined = asRow(payload.action);
  if (payload.type === "function_call") {
    try { args = asRow(JSON.parse(text(payload.arguments))); } catch (error) {
      void error; // deliberate: a call whose arguments don't parse never ran, so it opened nothing.
    }
  }
  const given = args?.cmd ?? args?.command;
  const command = Array.isArray(given) ? text(given.at(-1)) : text(given);
  return command === "" ? undefined : { command, cwd: text(args?.workdir ?? args?.working_directory) };
}

/** What a Codex shell call printed, without the lines the CLI puts before it. */
function codexOutput(output: unknown): string {
  const said = blockText(output);
  const at = said.indexOf("Output:");
  if (at >= 0) return said.slice(at + "Output:".length).trim();
  try { return text(asRow(JSON.parse(said))?.output).trim(); } catch (error) {
    void error; // deliberate: plain text is the output itself.
    return said.trim();
  }
}

/** One Codex rollout: `token_count` events carry the thread's running total, cached input included. Returns false without one. */
function tallyCodex(rows: readonly Row[], tally: OrientationTally): boolean {
  let cwd = "/";
  const searches = new Set<string>();
  const start = tally.inputTokens;
  let counted = false;
  let editAsked = false;
  // What is opened between an edit and the count of its request was opened after the edit.
  const afterEdit: string[] = [];
  const edited = (): void => {
    tally.edited();
    for (const file of afterEdit.splice(0)) tally.open(file);
  };
  for (const row of rows) {
    const payload = asRow(row.payload) ?? {};
    if (row.type === "session_meta" || row.type === "turn_context") cwd = text(payload.cwd) || cwd;
    const spent = row.type === "event_msg" && payload.type === "token_count" ? asRow(asRow(payload.info)?.total_token_usage) : undefined;
    if (spent !== undefined) {
      counted = true;
      tally.inputTokens = Math.max(tally.inputTokens, start + tokenCount(spent.input_tokens));
      if (editAsked) edited(); // the count of the request that asked for the edit comes after the edit
    }
    if (row.type !== "response_item") continue;
    if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
      if (searches.has(text(payload.call_id)) && NOTHING_FOUND.test(codexOutput(payload.output))) tally.searchedInVain();
    } else if (payload.name === "apply_patch") editAsked = true;
    else if (payload.type === "function_call" || payload.type === "local_shell_call") {
      const shell = codexCommand(payload);
      if (shell === undefined) continue;
      const said = readShell(shell.command, posix.resolve(cwd, shell.cwd));
      if (said.edits) editAsked = true;
      for (const file of said.files) {
        if (editAsked) afterEdit.push(file);
        else tally.open(file);
      }
      if (said.searches) searches.add(text(payload.call_id));
    }
  }
  if (editAsked) edited();
  return counted;
}

function transcriptRows(transcript: string): Row[] {
  return transcript.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      const row = asRow(JSON.parse(line));
      return row === undefined ? [] : [row];
    } catch (error) {
      void error; // deliberate: a torn line carries no evidence either way, and the lines around it still do.
      return [];
    }
  });
}

/** Measure one run from its session transcripts, in the order they began. Claude and Codex sessions may be mixed. */
export function measureOrientation(transcripts: readonly string[]): RunOrientation {
  if (transcripts.length === 0) return { state: "unmeasured", reason: "no transcript" };
  const sessions = transcripts.map(transcriptRows)
    .sort((a, b) => text(a.find((r) => r.timestamp !== undefined)?.timestamp).localeCompare(text(b.find((r) => r.timestamp !== undefined)?.timestamp)));
  const tally = new OrientationTally();
  for (const rows of sessions) {
    const codex = rows.some((row) => row.type === "session_meta" || row.type === "response_item");
    if (!(codex ? tallyCodex(rows, tally) : tallyClaude(rows, tally))) return { state: "unmeasured", reason: "transcript carries no token usage" };
  }
  const total = tally.now();
  return { state: "measured", edited: tally.before !== undefined, beforeEdit: tally.before ?? total, total };
}

// ── The trial

/** One withheld-arm trial. The comparison reads nothing but this, so a second trial needs only its own entry. */
export interface ArmTrial {
  /** The unit its arm is drawn for, and the epoch its rows carry. */
  readonly unit: string;
  readonly epoch: string;
  /** The share of tasks that work without it until the verdict. */
  readonly share: number;
  /** What the side that is given something gets, for the report. */
  readonly label: string;
  /** The rows that record a side. One that carries `laneField`, when the trial has it, belongs to another lane, not to a build. */
  readonly steps: readonly string[];
  readonly laneField?: string;
  readonly verdictStep: string;
  /** When the first row could be written: the first report reads back to it. */
  readonly from: string;
  /** First builds the verdict waits for, and the days after which it is written with what there is. */
  readonly builds: number;
  readonly days: number;
  /** The fall in input tokens that is worth keeping, and the one the number of builds was sized for. Without this the
   *  trial is judged on scope stops alone, and tokens must only not rise. */
  readonly tokens?: { readonly keepFall: number; readonly expectedFall: number };
  /** Set for something every build gets today: it goes only when builds are shown to do without it. See {@link decideRemoval}. */
  readonly removal?: RemovalRule;
}

export interface RemovalRule {
  /** The most that first-time passes may fall without it, as a share of builds, for it to go. */
  readonly loss: number;
  /** From this many builds on, a loss or more harm beyond {@link HARM_Z} standard errors ends the trial at once. */
  readonly harmAfter: number;
  /** The share without it until a look at `harmAfter` builds found nothing wrong. */
  readonly firstShare: number;
}

/** W1-T19588: the basis of the numbers is in that task's record. */
export const CODE_MAP_TRIAL: ArmTrial = {
  unit: "code-map", epoch: "code-map-v1", share: 0.5, label: "the code map",
  steps: ["code_map.staged", "code_map.unavailable"], laneField: "map_lane", verdictStep: "code_map.verdict",
  from: "2026-12-28T07:43:00.000Z", builds: 2_500, days: 28, tokens: { keepFall: 0.1, expectedFall: 0.2 },
};

/** W1-T19589: a recon asked about the code its task touches. Sized for scope stops that fall from 7% of the builds to 4%. */
export const RECON_BRIEF_TRIAL: ArmTrial = {
  unit: "recon-brief", epoch: "recon-brief-v1", share: 0.5, label: "the recon brief about the task's code",
  steps: ["recon.done"], verdictStep: "recon_brief.verdict",
  from: "2026-12-28T08:45:00.000Z", builds: 1_800, days: 28,
};

/** W1-T19748: the list of CLAUDE.md's rules that a builder is given, against one line that says where they are. At 2,500 builds
 *  the limits of the first-time difference lie at most 4 points either side, so a loss of 5 can be ruled out. */
export const RULE_LIST_TRIAL: ArmTrial = {
  unit: "rule-list", epoch: "rule-list-v1", share: 0.5, label: "the rule list in the prompt",
  steps: ["prompt.manifest"], verdictStep: "rule_list.verdict",
  from: "2026-12-29T00:00:00.000Z", builds: 2_500, days: 28, removal: { loss: 0.05, harmAfter: 200, firstShare: 0.25 },
};

/** Every trial that the weekly report takes further. */
export const ARM_TRIALS: readonly ArmTrial[] = [CODE_MAP_TRIAL, RECON_BRIEF_TRIAL, RULE_LIST_TRIAL];

export interface TrialBuild {
  task: string;
  run: string;
  at: string;
  offered: boolean;
  provider?: string;
  /** Input tokens of every build attempt of the run, cached ones included. */
  tokens?: number;
  /** Why `tokens` can't be told, when a row said so. */
  gap?: string;
  scopeStop?: true;
  firstReview?: "pass" | "fail";
  /** Kept for a removal trial: the model of the first attempt, and whether this very run opened its pull request. */
  model?: string;
  opened?: true;
  /** That pull request, because the risk judge's row names it and not the task. */
  pr?: string;
  /** Kept for a removal trial too: the share that its side was drawn at, and what went wrong with the build. */
  drawnAt?: number;
  harms?: BuildHarm[];
  /** The sessions of the build's attempts: without the transcript of each one the run isn't measured. */
  sessions?: string[];
  /** Codex threads of the run, its recon included, to find their rollouts by. */
  threads?: string[];
  found?: OrientationTotals;
  unread?: string;
}

/** What the review doesn't see: a commit or pull request that was refused, a stop by the risk judge, a secret found in a push. */
export type BuildHarm = "refused" | "risk_stop" | "secret";

export interface TrialVerdict {
  verdict: "keep" | "remove";
  at: string;
  builds: number;
  reason: string;
}

export interface TrialState {
  version: 1;
  epoch: string;
  /** Rows before this were read. */
  readThrough: string;
  builds: TrialBuild[];
  verdict?: TrialVerdict;
  /** For a removal trial: when a look found nothing wrong, so that the full share began. */
  cleared?: string;
}

export type TrialStateRead = { kind: "absent" } | { kind: "read"; state: TrialState } | { kind: "unreadable"; reason: string };

export const armTrialPath = (stateDir: string, unit: string): string => join(stateDir, `${unit}-trial.json`);

export function readArmTrial(stateDir: string, trial: Pick<ArmTrial, "unit" | "epoch">): TrialStateRead {
  let raw: string;
  try {
    raw = readFileSync(armTrialPath(stateDir, trial.unit), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", reason: `the trial's file can't be read (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
  try {
    const state = JSON.parse(raw) as TrialState;
    if (state.version !== 1 || typeof state.readThrough !== "string" || !Array.isArray(state.builds)) throw new Error("not a trial record");
    // A new epoch redraws every task, so what an earlier one measured says nothing about it.
    return state.epoch === trial.epoch ? { kind: "read", state } : { kind: "absent" };
  } catch (error) {
    return { kind: "unreadable", reason: `the trial's file is corrupt (${(error as Error).message.slice(0, 80)})` };
  }
}

export function writeArmTrial(stateDir: string, unit: string, state: TrialState): void {
  const path = armTrialPath(stateDir, unit);
  writeFileSync(`${path}.tmp`, JSON.stringify(state));
  renameSync(`${path}.tmp`, path);
}

/** The share without it once a verdict is in: a tenth, so that a later loss still shows, or every task. */
const SHARE_AFTER = { keep: 0.1, remove: 1 } as const;
/** A removal trial that ends in keep gives it back to every build. */
const shareAfter = (trial: ArmTrial, verdict: TrialVerdict["verdict"]): number =>
  verdict === "keep" && trial.removal !== undefined ? 0 : SHARE_AFTER[verdict];

/** The side a task is on, and the fields that record it. A verdict is followed from the next draw on. While the trial's
 *  file can't be read, tasks are drawn as if there were no verdict, and the row says so. */
export function drawTrialArm(stateDir: string, trial: ArmTrial, taskId: string): { withheld: boolean; fields: Row } {
  const read = readArmTrial(stateDir, trial);
  const state = read.kind === "read" ? read.state : undefined;
  const verdict = state?.verdict?.verdict;
  const during = trial.removal !== undefined && state?.cleared === undefined ? trial.removal.firstShare : trial.share;
  const share = verdict === undefined ? during : shareAfter(trial, verdict);
  const withheld = taskArmWithheld({ taskId, unit: trial.unit, share, epoch: trial.epoch });
  return { withheld, fields: { arm: withheld ? "withheld" : "offered", arm_unit: TASK_ARM_UNIT, arm_epoch: trial.epoch, arm_share: share,
    ...(verdict === undefined ? {} : { trial_verdict: verdict }), ...(read.kind === "unreadable" ? { trial_unread: read.reason } : {}) } };
}

const BUILD_STEPS = new Set(["implement.done", "implement.resumed"]);
/** What else says something about a build. The weekly read opens the archives too, so none of these needs to outlive a rotation. */
const OUTCOME_STEPS = new Set([...BUILD_STEPS, "recon.done", "implement.scope_needed", "review.posted"]);

/** What a row says went wrong. The judge also rules on task files, which no build wrote, and a push that held a secret
 *  fails its run with the scan's own words. */
function harmOf(row: Row): BuildHarm | undefined {
  if (row.step === "risk_judge.decision") {
    if (row.action !== "escalate" || row.evidence_tier === "filing") return undefined;
    return row.evidence_tier === "credential-scan" ? "secret" : "risk_stop";
  }
  if (/secret-scan REFUSED this push/.test(text(row.reason))) return "secret";
  if (row.step === "implement.harness_commit_refused" || row.step === "pr.open_refused") return "refused";
  return row.step === "verdict" && row.stage === "pr_open.refused" ? "refused" : undefined;
}

/** Whether a ledger row says something about a trial's builds. */
export const isTrialRow = (row: Row, trial: ArmTrial): boolean => typeof row.step === "string" &&
  (trial.steps.includes(row.step) || OUTCOME_STEPS.has(row.step) || (trial.removal !== undefined && (row.step === "pr.opened" || harmOf(row) !== undefined)));

/** The fields of such a row that the trial reads. A posted review carries its whole verdict, which is not kept. */
export function trialRow(row: Row, trial: ArmTrial): Row {
  const kept: Row = {};
  for (const field of ["ts", "step", "run_id", "task_id", "arm", "arm_unit", "arm_epoch", trial.laneField ?? "", "provider", ...(trial.removal === undefined ? [] : ["model", "served_model", "arm_share"]), "session_id", "tokens", "token_usage_state", "usage_refused", "state"]) {
    if (row[field] !== undefined) kept[field] = row[field];
  }
  const harm = trial.removal === undefined ? undefined : harmOf(row);
  if (harm !== undefined) kept.harm = harm;
  const pr = trial.removal === undefined ? undefined : prUrlKey(row.pr_url);
  if (pr !== undefined) kept.pr = pr;
  return kept;
}

/** Input tokens of one attempt. Codex counts cached input inside `input`, and so do the endpoints billed per call. */
function attemptInput(row: Row): number | undefined {
  const tokens = asRow(row.tokens);
  if (tokens === undefined || (row.token_usage_state !== undefined && row.token_usage_state !== "observed")) return undefined;
  const input = tokenCount(tokens.input);
  const total = row.provider === "codex" || row.provider === "cash"
    ? input : input + tokenCount(tokens.cacheRead) + tokenCount(tokens.cacheCreation);
  return total > 0 ? total : undefined;
}

/** Add rows, oldest first, to the builds. Only a task's first build since the trial began is measured. */
export function foldTrialRows(builds: readonly TrialBuild[], rows: readonly Row[], trial: ArmTrial): TrialBuild[] {
  const byTask = new Map(builds.map((build) => [build.task, { ...build }]));
  for (const row of rows) {
    const step = text(row.step);
    const task = text(row.task_id);
    if (trial.steps.includes(step)) {
      const own = row.arm_unit === TASK_ARM_UNIT && row.arm_epoch === trial.epoch && (trial.laneField === undefined || row[trial.laneField] === undefined);
      if (own && task !== "" && !byTask.has(task)) {
        byTask.set(task, { task, run: text(row.run_id), at: text(row.ts), offered: row.arm === "offered",
          ...(trial.removal !== undefined && typeof row.arm_share === "number" ? { drawnAt: row.arm_share } : {}) });
      }
    }
    // The judge rules in the build's run or in the sweep, whose row names the pull request.
    const build = step === "risk_judge.decision" ? [...byTask.values()].find((b) => b.run === row.run_id || (b.pr !== undefined && b.pr === row.pr)) : byTask.get(task);
    if (build === undefined) continue;
    if (step === "review.posted") {
      if (build.firstReview === undefined && (row.state === "success" || row.state === "failure")) build.firstReview = row.state === "success" ? "pass" : "fail";
      continue;
    }
    if (row.harm !== undefined && (step === "risk_judge.decision" || row.run_id === build.run)) {
      build.harms = [...new Set([...(build.harms ?? []), row.harm as BuildHarm])];
      continue;
    }
    // A refused attempt did no work: the account was out of quota before it began.
    if (row.run_id !== build.run || row.usage_refused === true) continue;
    if (step === "implement.scope_needed") build.scopeStop = true;
    else if (step === "pr.opened") {
      build.opened = true;
      if (typeof row.pr === "string") build.pr = row.pr;
    }
    else {
      if (row.provider === "codex" && text(row.session_id) !== "") build.threads = [...new Set([...(build.threads ?? []), text(row.session_id)])];
      if (!BUILD_STEPS.has(step)) continue;
      build.provider ??= text(row.provider) || "claude";
      if (trial.removal !== undefined) build.model ??= text(row.served_model) || text(row.model) || "unknown";
      build.sessions = [...(build.sessions ?? []), text(row.session_id)];
      const input = attemptInput(row);
      if (input === undefined) build.gap = "token usage not reported";
      else build.tokens = (build.tokens ?? 0) + input;
    }
  }
  return [...byTask.values()].sort((a, b) => a.at.localeCompare(b.at) || a.task.localeCompare(b.task));
}

/** A difference, offered minus withheld, with the interval that holds it 95 times in 100. */
export interface Difference { value: number; low: number; high: number }
interface Spread { n: number; mean: number; variance: number }

const Z95 = 1.96;
/** (1.96 + 0.84) squared: a two-sided 5% test that finds a real difference 4 times in 5. */
const POWER80 = 7.85;

const spreadOf = (values: readonly number[]): Spread => {
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  return { n: values.length, mean, variance: values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (values.length - 1) };
};
const differenceOf = (value: number, variance: number): Difference => {
  const half = Z95 * Math.sqrt(variance);
  return { value, low: value - half, high: value + half };
};

const standardError = (d: Difference): number => (d.high - d.value) / Z95;

export interface ProviderComparison { provider: string; offered: number; withheld: number; tokens?: Difference }
export interface ShareComparison { offered: number; withheld: number; offeredBuilds: number; withheldBuilds: number; difference?: Difference }

/** The difference is taken inside each model, and inside the builds drawn at one share, and weighted by its builds. So a
 *  model or a day that lands more often on one side doesn't pass for an effect. `models` says how the builds fell. */
export interface FirstTimeComparison extends ShareComparison { models: Array<{ model: string; offered: number; withheld: number }> }

export interface TrialComparison {
  builds: number;
  /** On the natural log scale. Absent until a provider has two measured builds on each side. */
  tokens?: Difference;
  providers: ProviderComparison[];
  scopeStops: ShareComparison;
  firstReviews: ShareComparison;
  /** For a removal trial: builds that opened a pull request and passed its first review. */
  firstTime?: FirstTimeComparison;
  /** For a removal trial: builds that something went wrong with, and how many of them had a secret in a push. */
  harms?: ShareComparison & { offeredSecrets: number; withheldSecrets: number };
  /** Builds a verdict needs for the expected fall, from the spread found. */
  buildsNeeded?: number;
  unmeasured: Map<string, number>;
}

/** Why a build has no token count; undefined when it has one. */
const tokenGap = (build: TrialBuild): string | undefined =>
  build.gap ?? (build.tokens === undefined ? "no build result" : undefined);

function compareShares(builds: readonly TrialBuild[], happened: (build: TrialBuild) => boolean): ShareComparison {
  const side = (offered: boolean): { share: number; n: number } => {
    const own = builds.filter((build) => build.offered === offered);
    return { share: own.length === 0 ? 0 : own.filter(happened).length / own.length, n: own.length };
  };
  const [offered, withheld] = [side(true), side(false)];
  const variance = offered.share * (1 - offered.share) / offered.n + withheld.share * (1 - withheld.share) / withheld.n;
  return { offered: offered.share, withheld: withheld.share, offeredBuilds: offered.n, withheldBuilds: withheld.n,
    ...(offered.n > 1 && withheld.n > 1 ? { difference: differenceOf(offered.share - withheld.share, variance) } : {}) };
}

const passedFirstTime = (build: TrialBuild): boolean => build.opened === true && build.firstReview === "pass";

const modelOf = (build: TrialBuild): string => build.model ?? "unknown";

function groupsBy(builds: readonly TrialBuild[], keyOf: (build: TrialBuild) => string): Array<{ key: string; own: TrialBuild[] }> {
  return [...new Set(builds.map(keyOf))].sort().map((key) => ({ key, own: builds.filter((build) => keyOf(build) === key) }));
}

function compareFirstTime(builds: readonly TrialBuild[]): FirstTimeComparison {
  const compared = groupsBy(builds, (build) => `${modelOf(build)} ${build.drawnAt ?? ""}`).map(({ own }) => compareShares(own, passedFirstTime))
    .flatMap((share) => share.difference === undefined ? [] : [{ ...share, difference: share.difference }]);
  const all = compared.reduce((sum, share) => sum + share.offeredBuilds + share.withheldBuilds, 0);
  let value = 0;
  let variance = 0;
  for (const share of compared) {
    const weight = (share.offeredBuilds + share.withheldBuilds) / all;
    value += weight * share.difference.value;
    variance += (weight * standardError(share.difference)) ** 2;
  }
  const { difference: _pooled, ...pooled } = compareShares(builds, passedFirstTime);
  return { ...pooled, ...(all > 0 ? { difference: differenceOf(value, variance) } : {}),
    models: groupsBy(builds, modelOf).map(({ key, own }) => ({ model: key, offered: own.filter((b) => b.offered).length, withheld: own.filter((b) => !b.offered).length })) };
}

function compareHarms(builds: readonly TrialBuild[]): NonNullable<TrialComparison["harms"]> {
  const secrets = (offered: boolean): number => builds.filter((b) => b.offered === offered && b.harms?.includes("secret")).length;
  return { ...compareShares(builds, (build) => build.harms !== undefined), offeredSecrets: secrets(true), withheldSecrets: secrets(false) };
}

/** Compare the sides. Tokens are compared inside each provider first, because providers differ far more than sides do. */
export function compareTrial(builds: readonly TrialBuild[], trial: ArmTrial): TrialComparison {
  const unmeasured = new Map<string, number>();
  const logs = new Map<string, { offered: number[]; withheld: number[] }>();
  for (const build of builds) {
    const gap = tokenGap(build);
    if (gap !== undefined) { unmeasured.set(gap, (unmeasured.get(gap) ?? 0) + 1); continue; }
    const sides = logs.get(build.provider!) ?? { offered: [], withheld: [] };
    logs.set(build.provider!, sides);
    sides[build.offered ? "offered" : "withheld"].push(Math.log(build.tokens!));
  }
  let weights = 0;
  let weighted = 0;
  let squares = 0;
  let freedom = 0;
  const providers = [...logs].sort(([a], [b]) => a.localeCompare(b)).map(([provider, sides]): ProviderComparison => {
    const counts = { provider, offered: sides.offered.length, withheld: sides.withheld.length };
    if (counts.offered < 2 || counts.withheld < 2) return counts;
    const [offered, withheld] = [spreadOf(sides.offered), spreadOf(sides.withheld)];
    const variance = offered.variance / offered.n + withheld.variance / withheld.n;
    const value = offered.mean - withheld.mean;
    if (variance > 0) {
      weights += 1 / variance;
      weighted += value / variance;
      squares += offered.variance * (offered.n - 1) + withheld.variance * (withheld.n - 1);
      freedom += offered.n + withheld.n - 2;
    }
    return { ...counts, tokens: differenceOf(value, variance) };
  });
  return {
    builds: builds.length, providers, unmeasured,
    ...(weights > 0 ? { tokens: differenceOf(weighted / weights, 1 / weights),
      ...(trial.tokens === undefined ? {} : { buildsNeeded: Math.ceil(4 * POWER80 * (squares / freedom) / Math.log(1 - trial.tokens.expectedFall) ** 2) }) } : {}),
    // A build that never reported a result can't have stopped for scope, and says nothing about the map.
    scopeStops: compareShares(builds.filter((b) => b.provider !== undefined || b.scopeStop), (b) => b.scopeStop === true),
    firstReviews: compareShares(builds.filter((b) => b.firstReview !== undefined), (b) => b.firstReview === "pass"),
    ...(trial.removal === undefined ? {} : { firstTime: compareFirstTime(builds), harms: compareHarms(builds) }),
  };
}

const percent = (logDifference: number): string => {
  const change = Math.round((Math.exp(logDifference) - 1) * 100);
  return `${change > 0 ? "+" : ""}${change}%`;
};
const points = (share: number): string => `${share > 0 ? "+" : ""}${(share * 100).toFixed(1)}`;
const tokenChange = (d: Difference): string => `${percent(d.value)} (95% ${percent(d.low)} to ${percent(d.high)})`;
const pointChange = (d: Difference): string => `${points(d.value)} points (95% ${points(d.low)} to ${points(d.high)})`;

/** How far beyond chance a loss must be to end a trial early. Strict, because the trial is looked at every day. */
const HARM_Z = 3;

/** Whether builds without it already do worse beyond doubt: fewer pass the first time, or more go wrong. A difference is with
 *  minus without. */
const harmShown = ({ firstTime, harms }: TrialComparison): boolean =>
  (firstTime?.difference !== undefined && firstTime.difference.value - HARM_Z * standardError(firstTime.difference) > 0) ||
  (harms?.difference !== undefined && harms.difference.value + HARM_Z * standardError(harms.difference) < 0);

/** More secrets without it than with it end the trial, whatever chance could explain. */
const moreSecrets = (harms: TrialComparison["harms"]): boolean => harms !== undefined && harms.withheldSecrets > harms.offeredSecrets;

/** Something that every build gets goes only when the interval rules out a loss of `loss` first-time passes, and builds
 *  without it neither read more tokens, nor stop more often for scope, nor go wrong more often. Too few builds to tell keeps it. */
function decideRemoval({ tokens, scopeStops, firstTime, harms }: TrialComparison, removal: RemovalRule): TrialVerdict["verdict"] {
  const noLoss = firstTime?.difference !== undefined && firstTime.difference.high < removal.loss;
  const savesTokens = tokens !== undefined && tokens.high < 0;
  const savesStops = scopeStops.difference !== undefined && scopeStops.difference.high < 0;
  const preventsHarm = (harms?.difference !== undefined && harms.difference.high < 0) || moreSecrets(harms);
  return noLoss && !savesTokens && !savesStops && !preventsHarm ? "remove" : "keep";
}

/** Keep only what is shown to help: fewer scope stops, or fewer tokens by the trial's own bar where it has one. Never with
 *  more failed first reviews, nor with more tokens where tokens are not what it is for. */
export function decideTrial(comparison: TrialComparison, trial: ArmTrial): Pick<TrialVerdict, "verdict" | "reason"> {
  const { tokens, scopeStops, firstReviews } = comparison;
  const fewerTokens = trial.tokens !== undefined && tokens !== undefined && tokens.high < 0 && tokens.value <= Math.log(1 - trial.tokens.keepFall);
  const moreTokens = trial.tokens === undefined && tokens !== undefined && tokens.low > 0;
  const fewerStops = scopeStops.difference !== undefined && scopeStops.difference.high < 0;
  const worseReviews = firstReviews.difference !== undefined && firstReviews.difference.high < 0;
  const found = [
    `input tokens ${tokens === undefined ? "not comparable" : tokenChange(tokens)}`,
    `scope stops ${scopeStops.difference === undefined ? "not comparable" : pointChange(scopeStops.difference)}`,
    `first reviews passed ${firstReviews.difference === undefined ? "not comparable" : pointChange(firstReviews.difference)}`,
    ...(trial.removal === undefined ? [] : [`passed the first time ${comparison.firstTime?.difference === undefined ? "not comparable" : pointChange(comparison.firstTime.difference)}`,
      `went wrong ${comparison.harms?.difference === undefined ? "not comparable" : pointChange(comparison.harms.difference)}`]),
  ].join("; ");
  if (trial.removal !== undefined) return { verdict: decideRemoval(comparison, trial.removal), reason: found };
  return { verdict: (fewerTokens || fewerStops) && !worseReviews && !moreTokens ? "keep" : "remove", reason: found };
}

export interface TrialReport { state: TrialState; lines: string[]; written?: TrialVerdict; row?: Row & { step: string } }

const DAY_MS = 24 * 60 * 60 * 1000;

const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)]!;

/** What the builds whose transcripts were read spent before their first edit, one line for each provider and side. */
function orientationLines(builds: readonly TrialBuild[], label: string): string[] {
  const lines: string[] = [];
  for (const provider of [...new Set(builds.flatMap((b) => b.provider ?? []))].sort()) {
    for (const offered of [true, false]) {
      const own = builds.filter((b) => b.provider === provider && b.offered === offered);
      const found = own.flatMap((b) => b.found ?? []);
      if (own.length === 0) continue;
      const unread = own.length - found.length;
      const head = `  before the first edit, ${provider} ${offered ? "with" : "without"} ${label}:`;
      const tail = unread > 0 ? `; ${unread} unmeasured (${[...new Set(own.flatMap((b) => b.found ? [] : b.unread ?? "transcript not read yet"))].join(", ")})` : "";
      lines.push(found.length === 0 ? `${head} unmeasured${tail}` : `${head} median ${median(found.map((f) => f.inputTokens))} input tokens, ` +
        `${median(found.map((f) => f.filesOpened))} files opened, ${median(found.map((f) => f.filesReopened))} opened again, ${median(found.map((f) => f.emptySearches))} searches that found nothing, over ${found.length} build(s)${tail}`);
    }
  }
  return lines;
}

function comparisonLines(comparison: TrialComparison, trial: ArmTrial): string[] {
  const { label } = trial;
  const share = (happened: number, of: number): string => (of === 0 ? "none" : `${(happened * 100).toFixed(1)}% of ${of}`);
  const shares = (name: string, s: ShareComparison): string =>
    `  ${name}: ${share(s.offered, s.offeredBuilds)} with ${label}, ${share(s.withheld, s.withheldBuilds)} without` +
    (s.difference === undefined ? "" : `, ${pointChange(s.difference)}`);
  return [
    ...comparison.providers.map((p) => `  input tokens, ${p.provider}: ${p.tokens === undefined ? "too few to compare" : `${tokenChange(p.tokens)} with ${label}`}, ${p.offered} build(s) with and ${p.withheld} without`),
    ...(comparison.tokens === undefined ? [] : [`  input tokens, all providers: ${tokenChange(comparison.tokens)} with ${label}` +
      (comparison.buildsNeeded === undefined ? "" : `; the spread found asks for ${comparison.buildsNeeded} builds`)]),
    shares("stopped for missing scope", comparison.scopeStops),
    shares("first review passed", comparison.firstReviews),
    ...(comparison.firstTime === undefined ? [] : [
      shares("opened a pull request and passed its first review", comparison.firstTime),
      `  builds by model, with and without: ${comparison.firstTime.models.map((m) => `${m.model} ${m.offered} and ${m.withheld}`).join(", ") || "none"}`,
    ]),
    ...(comparison.harms === undefined ? [] : [shares("commit or pull request refused, stopped by the risk judge, or a secret found", comparison.harms),
      `  secrets found in a push: ${comparison.harms.offeredSecrets} with and ${comparison.harms.withheldSecrets} without`]),
    ...(comparison.unmeasured.size === 0 ? [] : [`  unmeasured, on neither side: ${[...comparison.unmeasured].map(([why, n]) => `${n} ${why}`).join(", ")}`]),
  ];
}

/** One look at the trial: the figures so far, or the verdict when its builds or its days are in. The verdict is written once;
 *  after `keep` the comparison goes on over the days that the trial lasts, so a later loss still shows. */
export function reportTrial(state: TrialState, trial: ArmTrial, now: Date): TrialReport {
  const { verdict } = state;
  if (verdict?.verdict === "remove") {
    return { state: { ...state, builds: [] }, lines: [`${trial.label}: REMOVED on ${verdict.at.slice(0, 10)}, no task gets it: ${verdict.reason}`] };
  }
  const { removal } = trial;
  if (verdict !== undefined && removal !== undefined) {
    return { state: { ...state, builds: [] }, lines: [`${trial.label}: KEPT on ${verdict.at.slice(0, 10)}, every build gets it: ${verdict.reason}`] };
  }
  const began = Date.parse(trial.from);
  // A removal trial counts the builds that got a result.
  const own = removal === undefined ? state.builds : state.builds.filter((b) => b.provider !== undefined);
  const looked = verdict === undefined && removal !== undefined ? compareTrial(own, trial) : undefined;
  const enough = removal !== undefined && own.length >= removal.harmAfter;
  // A secret is not left to wait for enough builds.
  const harmed = looked !== undefined && (moreSecrets(looked.harms) || (enough && harmShown(looked)));
  if (verdict === undefined && (harmed || own.length >= trial.builds || now.getTime() - began >= trial.days * DAY_MS)) {
    const counted = own.slice(0, trial.builds);
    const comparison = compareTrial(counted, trial);
    const written: TrialVerdict = { ...decideTrial(comparison, trial), ...(harmed ? { verdict: "keep" as const } : {}), at: now.toISOString(), builds: counted.length };
    const { tokens, scopeStops, firstReviews } = comparison;
    return {
      state: { ...state, builds: [], verdict: written }, written,
      row: { step: trial.verdictStep, verdict: written.verdict, reason: written.reason, builds: written.builds, arm_unit: TASK_ARM_UNIT, arm_epoch: trial.epoch,
        unmeasured: Object.fromEntries(comparison.unmeasured), tokens_log_difference: tokens ?? null,
        scope_stop_difference: scopeStops.difference ?? null, first_review_difference: firstReviews.difference ?? null },
      lines: [`${trial.label}: VERDICT ${written.verdict} after ${written.builds} first builds; the next build follows it${harmed ? " (ended early: builds without it did worse)" : ""}`,
        ...comparisonLines(comparison, trial), ...orientationLines(counted, trial.label)],
    };
  }
  const since = now.getTime() - trial.days * DAY_MS;
  const builds = verdict === undefined ? own : own.filter((b) => Date.parse(b.at) >= since);
  const head = verdict === undefined
    ? `${trial.label} trial: ${builds.length} of ${trial.builds} first builds since ${trial.from.slice(0, 10)}. These figures are not yet a result:`
    : `${trial.label}: kept on ${verdict.at.slice(0, 10)}; first builds of the last ${trial.days} days, a tenth of them without it:`;
  const cleared = removal !== undefined && enough ? { cleared: state.cleared ?? now.toISOString() } : {};
  return { state: verdict === undefined ? { ...state, ...cleared } : { ...state, builds }, lines: [head, ...comparisonLines(compareTrial(builds, trial), trial), ...orientationLines(builds, trial.label)] };
}
