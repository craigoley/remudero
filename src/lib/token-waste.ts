/**
 * W1-T15817 — a run's token spend attributed to named waste patterns. REPORT ONLY: nothing here
 * dispatches, refuses or reroutes; the one consumer is the digest's weekly text.
 *
 * Input is the Claude Code session transcript, whose `assistant` rows carry `message.usage` per API
 * request (one request spans several rows that share `message.id`). A run with no such row is
 * UNMEASURED, never zero waste. Subagent transcripts are not read.
 *
 * The patterns overlap (a repeated read can also be large), so they are never summed together.
 * Cost is what the tagged tokens were billed at, from the price rows the ledger prices with.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { loadConfig } from "./config.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { CLAUDE_TRANSCRIPTS_REL, workerClaudeCredentialDir } from "./worker-home.js";
import { FOUNDRY_CLAUDE_PRICES, OPENWEIGHT_PRICES } from "./worker-provider.js";

/** The coarse English-text heuristic for sizing a tool result; not a tokenizer count. */
export const CHARS_PER_TOKEN = 4;
/** A tool result at or above this estimate is "large". */
export const LARGE_TOOL_RESULT_TOKENS = 5_000;
/** A cache write at or above this, after the TTL lapsed, is a spike. */
export const CACHE_SPIKE_TOKENS = 10_000;
/** PRIMARY CONTROL: transcript bytes one report reads. Runs past it are reported unmeasured. */
export const TOKEN_WASTE_MAX_BYTES = 256 * 1024 * 1024;

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export const WASTE_PATTERNS = ["large-tool-result", "cache-rewrite-after-gap", "preload", "repeat-file-read"] as const;
export type WastePattern = (typeof WASTE_PATTERNS)[number];

export interface WasteTag {
  pattern: WastePattern;
  tokens: number;
  /** `null` when the model has no price row: unknown, never $0. */
  costUsd: number | null;
  /** The row states no cache-read rate, so reads were priced at the full input rate. */
  upperBound?: true;
  detail: string;
}

export type RunWaste =
  | { runId: string; state: "unmeasured"; reason: string }
  | { runId: string; state: "measured"; turns: number; tags: WasteTag[] };

interface Turn {
  model: string;
  atMs: number;
  input: number;
  cacheRead: number;
  cacheCreation: number;
  /** TTL of this request's own cache write, when it made one. */
  wroteTtlMs?: number;
}

interface ToolResult {
  name: string;
  input: Record<string, unknown>;
  text: string;
  /** Index of the first turn whose prompt carries this result. */
  ingestedAt: number;
}

interface Session {
  turns: Turn[];
  results: ToolResult[];
  /** Turn indexes at which a compaction emptied the context. */
  compactions: number[];
  toolCalls: number;
}

type Row = Record<string, unknown>;

function asRow(value: unknown): Row | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The text a tool result put into context. Image blocks are left out: their base64 length says
 *  nothing about their token count. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => asRow(block)?.text).filter((t): t is string => typeof t === "string").join("\n");
}

function parseRow(line: string): Row | undefined {
  try {
    return asRow(JSON.parse(line));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined; // a torn line carries no evidence either way
    throw error;
  }
}

function parseSession(text: string): Session {
  const session: Session = { turns: [], results: [], compactions: [], toolCalls: 0 };
  const seenRequests = new Set<string>();
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  for (const line of text.split("\n")) {
    const row = line.trim() ? parseRow(line) : undefined;
    if (!row || row.isSidechain === true) continue;
    if (row.type === "system" && row.subtype === "compact_boundary") session.compactions.push(session.turns.length);
    const message = asRow(row.message);
    if (!message) continue;
    const blocks = Array.isArray(message.content) ? message.content.map(asRow).filter((b): b is Row => b !== undefined) : [];
    if (row.type === "assistant") {
      const usage = asRow(message.usage);
      if (typeof message.id === "string" && usage && typeof usage.input_tokens === "number" && !seenRequests.has(message.id)) {
        const input = count(usage.input_tokens);
        const cacheRead = count(usage.cache_read_input_tokens);
        const cacheCreation = count(usage.cache_creation_input_tokens);
        if (input + cacheRead + cacheCreation > 0) {
          seenRequests.add(message.id);
          const split = asRow(usage.cache_creation);
          const wroteTtlMs = count(split?.ephemeral_1h_input_tokens) > 0 ? ONE_HOUR_MS : cacheCreation > 0 ? FIVE_MINUTES_MS : undefined;
          session.turns.push({
            model: typeof message.model === "string" ? message.model : "unknown",
            atMs: typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN,
            input,
            cacheRead,
            cacheCreation,
            ...(wroteTtlMs === undefined ? {} : { wroteTtlMs }),
          });
        }
      }
      for (const block of blocks) {
        if (block.type !== "tool_use" || typeof block.id !== "string") continue;
        session.toolCalls++;
        calls.set(block.id, { name: String(block.name ?? "unknown"), input: asRow(block.input) ?? {} });
      }
    } else if (row.type === "user") {
      for (const block of blocks) {
        const call = block.type === "tool_result" ? calls.get(String(block.tool_use_id)) : undefined;
        if (!call || block.is_error === true) continue;
        session.results.push({ ...call, text: resultText(block.content), ingestedAt: session.turns.length });
      }
    }
  }
  return session;
}

interface Billed {
  usd: number | null;
  upperBound: boolean;
}

/** Price one request's tagged tokens. The long-context tier follows the WHOLE request's size. */
function billed(turn: Turn, tokens: { input?: number; cacheRead?: number; cacheWrite?: number }): Billed {
  const table = Object.hasOwn(FOUNDRY_CLAUDE_PRICES, turn.model) ? FOUNDRY_CLAUDE_PRICES : OPENWEIGHT_PRICES;
  if (!Object.hasOwn(table, turn.model)) return { usd: null, upperBound: false };
  const price = table[turn.model];
  const promptTokens = turn.input + turn.cacheRead + turn.cacheCreation;
  const rate = price.longContext && promptTokens > price.longContext.thresholdInputTokens ? price.longContext : price;
  const usd =
    ((tokens.input ?? 0) * rate.inputUsdPerMillion +
      (tokens.cacheRead ?? 0) * (rate.cachedInputUsdPerMillion ?? rate.inputUsdPerMillion) +
      // Writes at the dearer one-hour rate, as the ledger's Claude pricing does.
      (tokens.cacheWrite ?? 0) * (rate.cacheWriteUsdPerMillion ?? rate.reservationInputUsdPerMillion ?? rate.inputUsdPerMillion)) /
    1_000_000;
  return { usd, upperBound: (tokens.cacheRead ?? 0) > 0 && rate.cachedInputUsdPerMillion === undefined };
}

function tag(pattern: WastePattern, tokens: number, parts: Billed[], detail: string): WasteTag {
  const unpriced = parts.some((p) => p.usd === null);
  return {
    pattern,
    tokens,
    costUsd: unpriced ? null : parts.reduce((sum, p) => sum + (p.usd ?? 0), 0),
    ...(parts.some((p) => p.upperBound) ? { upperBound: true as const } : {}),
    detail,
  };
}

function tagSession(session: Session): WasteTag[] {
  const { turns, results, compactions } = session;
  const tags: WasteTag[] = [];

  const first = turns[0];
  if (first && session.toolCalls > 0) {
    const tokens = first.input + first.cacheRead + first.cacheCreation;
    const cost = billed(first, { input: first.input, cacheRead: first.cacheRead, cacheWrite: first.cacheCreation });
    tags.push(tag("preload", tokens, [cost], "context loaded before the first tool call"));
  }

  let ttlMs = FIVE_MINUTES_MS;
  for (let i = 1; i < turns.length; i++) {
    const previous = turns[i - 1];
    const turn = turns[i];
    ttlMs = previous.wroteTtlMs ?? ttlMs;
    const gapMs = turn.atMs - previous.atMs;
    if (!(gapMs > ttlMs) || turn.cacheCreation < CACHE_SPIKE_TOKENS) continue;
    // Only the part that was already in context is a re-write; the rest is new content.
    const tokens = Math.min(turn.cacheCreation, previous.input + previous.cacheRead + previous.cacheCreation);
    tags.push(tag("cache-rewrite-after-gap", tokens, [billed(turn, { cacheWrite: tokens })],
      `${Math.round(gapMs / 60_000)}m gap outlived the ${ttlMs / 60_000}m cache TTL`));
  }

  const lastRead = new Map<string, { text: string; segment: number }>();
  for (const result of results) {
    const arrival = turns[result.ingestedAt];
    if (!arrival) continue; // no later request ever carried it, so it was never billed
    const tokens = Math.ceil(result.text.length / CHARS_PER_TOKEN);
    const segment = compactions.filter((at) => at <= result.ingestedAt).length;
    if (tokens >= LARGE_TOOL_RESULT_TOKENS) {
      const end = compactions.find((at) => at > result.ingestedAt) ?? turns.length;
      const carried = turns.slice(result.ingestedAt + 1, end);
      if (carried.length > 0) {
        tags.push(tag("large-tool-result", tokens * carried.length, carried.map((t) => billed(t, { cacheRead: tokens })),
          `${result.name} result of ~${tokens} tokens carried through ${carried.length} later request(s)`));
      }
    }
    const path = result.input.file_path;
    if (result.name !== "Read" || typeof path !== "string" || tokens === 0) continue;
    const key = JSON.stringify([path, result.input.offset, result.input.limit, result.input.pages]);
    const before = lastRead.get(key);
    if (before && before.segment === segment && before.text === result.text) {
      tags.push(tag("repeat-file-read", tokens, [billed(arrival, { cacheWrite: tokens })], `identical re-read of ${path}`));
    }
    lastRead.set(key, { text: result.text, segment });
  }
  return tags;
}

/** Tag one run from the text of each of its session transcripts. */
export function measureRunWaste(runId: string, transcripts: readonly string[]): RunWaste {
  const sessions = transcripts.map(parseSession).filter((s) => s.turns.length > 0);
  if (sessions.length === 0) {
    const reason = transcripts.length === 0 ? "no transcript" : "transcript carries no per-turn usage";
    return { runId, state: "unmeasured", reason };
  }
  return {
    runId,
    state: "measured",
    turns: sessions.reduce((sum, s) => sum + s.turns.length, 0),
    tags: sessions.flatMap(tagSession),
  };
}

/** Where the fleet's Claude workers write session transcripts (see `workerHomePlan`). */
export function workerTranscriptsDir(): string {
  return join(workerClaudeCredentialDir(homedir()), CLAUDE_TRANSCRIPTS_REL);
}

export interface WastePatternTotals {
  tags: number;
  tokens: number;
  costUsd: number;
  unpricedTags: number;
  upperBound: boolean;
}

export interface WasteClassTotals {
  taskClass: string;
  measuredRuns: number;
  unmeasuredRuns: number;
  /** The distinct reasons behind `unmeasuredRuns`. */
  unmeasuredReasons: string[];
  /** Absent for a pattern no measured run showed. */
  patterns: Partial<Record<WastePattern, WastePatternTotals>>;
}

/** The transcript byte budget: what one report read against its cap, and what the cap left out. */
export interface TranscriptBudget {
  maxBytes: number;
  /** Transcript bytes of the runs that fit the budget (read, whether or not they carried usage). */
  bytesRead: number;
  /** Transcript bytes of the runs left unmeasured for the byte cap. */
  bytesPastCap: number;
  runsPastCap: number;
}

export interface TokenWasteReport {
  classes: WasteClassTotals[];
  runs: RunWaste[];
  budget: TranscriptBudget;
  /** Present when the caller supplied the ledger's session ids. `unattributed` counts those whose
   *  transcript sits in no directory matched to a listed run: spend unknown, never zero. */
  sessions?: { ledgered: number; unattributed: number };
}

/** Add the worker sessions a ledger row names. A `FLEET` row's `session_id` is a pause's owner, not a worker. */
export function noteLedgeredSessions(row: Record<string, unknown>, into: Set<string>): void {
  if (row.task_id === "FLEET") return;
  for (const id of [row.session_id, ...(Array.isArray(row.session_ids) ? row.session_ids : [])]) {
    if (typeof id === "string" && id !== "") into.add(id);
  }
}

export interface TokenWasteRun {
  runId: string;
  taskClass: string;
  reviewSessionIds?: readonly string[];
  /** Set only for fix rounds: the directory `fix.done` recorded, `null` when it recorded none. Such a
   *  round is matched by this alone: going by its run id would be a guess. */
  worktreeDir?: string | null;
  /** W1-T19588: the Codex threads of the run. Their rollouts are read beside its Claude sessions, under the same cap. */
  codexThreads?: readonly string[];
}

const projectSuffix = (dirName: string): string => `-${dirName.replace(/[^A-Za-z0-9_-]/g, "-")}`;

/** What a `run-<runId>` directory name may carry past the id: the filing lane's `-source` view, or the
 *  number (2..9999) `uniqueRunBranch` appends. Bounded so a 13-digit run epoch is never read as one. */
const DERIVED_RUN_DIR = /-(?:source|[2-9]|[1-9]\d{1,3})$/;

/** Project names encode the cwd with dashes. A review project keyed by run id carries the full id.
 *  `runDirs` holds every listed run's own `run-<runId>`: a directory named exactly for one is no other's. */
function runTranscriptPaths(transcriptsDir: string, projects: readonly string[], { runId, taskClass, worktreeDir }: TokenWasteRun, runDirs: ReadonlySet<string>): string[] {
  const runSuffix = projectSuffix(`run-${runId}`);
  const review = taskClass === "review" && /^review-PR\d+-\d+$/.test(runId);
  const matches = (name: string): boolean => {
    // Matched on the directory's own name, as runs are, so a symlinked worktree root cannot hide it.
    if (worktreeDir !== undefined) return worktreeDir !== null && name.endsWith(projectSuffix(basename(worktreeDir)));
    if (review) return name === runId || (name.endsWith(`-${runId}`) && !name.endsWith(runSuffix));
    if (name.endsWith(runSuffix)) return true;
    return name.replace(DERIVED_RUN_DIR, "").endsWith(runSuffix) && ![...runDirs].some((dir) => name.endsWith(projectSuffix(dir)));
  };
  return projects
    .filter(matches)
    .flatMap((name) => readdirSync(join(transcriptsDir, name)).filter((f) => f.endsWith(".jsonl")).map((f) => join(transcriptsDir, name, f)));
}

// The semantic reviewer runs from withTempDir("review")/checkout. Its verdict row names
// those transcripts by session id. A duplicate filename leaves the session ambiguous.
function reviewSnapshotTranscripts(transcriptsDir: string, projects: readonly string[]): Map<string, string | null> {
  const snapshot = new RegExp(`(?:^|-)${RMD_TMP_PREFIX}review-[a-zA-Z0-9]{6}-checkout$`);
  const paths = new Map<string, string | null>();
  for (const project of projects.filter((name) => snapshot.test(name))) {
    const dir = join(transcriptsDir, project);
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      const sessionId = file.name.slice(0, -".jsonl".length);
      paths.set(sessionId, paths.has(sessionId) ? null : join(dir, file.name));
    }
  }
  return paths;
}

/** Where Codex keeps the rollout of each thread: the configured home, as its workers get it. */
export function workerCodexHome(): string {
  let configured: string | undefined;
  try {
    configured = loadConfig().workerProviders?.codexHome;
  } catch (error) {
    void error; // deliberate: a host without a readable config runs Codex from the default home below.
  }
  return configured ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

/** Every rollout by its thread. The file name ends in the thread's id: `rollout-<time>-<thread>.jsonl`. */
function codexRollouts(home: string): Map<string, string> {
  const dir = join(home, "sessions");
  return new Map((readdirSync(dir, { recursive: true }) as string[]).flatMap((name) => {
    const thread = /rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([^/]+)\.jsonl$/.exec(name)?.[1];
    return thread === undefined ? [] : [[thread, join(dir, name)] as const];
  }));
}

/** What a caller is handed for each run: the text of its transcripts and the sessions they are of, or why they weren't read. */
export type RunTranscripts = { texts: readonly string[]; sessions: ReadonlySet<string> } | { reason: string };

/** Measure `runs` (give them newest first) and fold them by class. `bytesLeft` falls only for a run that
 *  fits, so a run past the remaining budget is skipped and a later, smaller run that fits is still measured. */
export function reportTokenWaste(
  runs: readonly TokenWasteRun[],
  opts: { transcriptsDir?: string; codexHome?: string; maxBytes?: number; ledgeredSessionIds?: ReadonlySet<string>;
    onTranscripts?: (runId: string, read: RunTranscripts) => void } = {},
): TokenWasteReport {
  const transcriptsDir = opts.transcriptsDir ?? workerTranscriptsDir();
  const maxBytes = opts.maxBytes ?? TOKEN_WASTE_MAX_BYTES;
  let bytesLeft = maxBytes;
  const budget: TranscriptBudget = { maxBytes, bytesRead: 0, bytesPastCap: 0, runsPastCap: 0 };
  let projects: string[] = [];
  let storeError: string | undefined;
  try {
    projects = readdirSync(transcriptsDir);
  } catch (error) {
    storeError = `transcript store unreadable: ${(error as Error).message}`;
  }
  const classes = new Map<string, WasteClassTotals>();
  const attributed = new Set<string>(); // transcript file names are session ids
  let snapshots: Map<string, string | null> | undefined;
  let rollouts: Map<string, string> | undefined;
  // A fix round run inside one of its build run's own directories is already measured by that run.
  const runDirs = new Set(runs.filter((r) => r.worktreeDir === undefined).map((r) => `run-${r.runId}`));
  const ofListedRun = (dir: string): boolean => runDirs.has(dir) || runDirs.has(dir.replace(DERIVED_RUN_DIR, ""));
  const measured = runs.filter((r) => !r.worktreeDir || !ofListedRun(basename(r.worktreeDir))).map((input): RunWaste => {
    const { runId, taskClass, reviewSessionIds } = input;
    let run: RunWaste;
    let texts: string[] | undefined;
    const sessions = new Set<string>();
    try {
      const paths = storeError ? [] : runTranscriptPaths(transcriptsDir, projects, input, runDirs);
      if (!storeError && paths.length === 0 && reviewSessionIds?.length) {
        const bySession = (snapshots ??= reviewSnapshotTranscripts(transcriptsDir, projects));
        for (const sessionId of new Set(reviewSessionIds)) {
          const path = bySession.get(sessionId);
          if (path) paths.push(path);
        }
      }
      for (const thread of input.codexThreads ?? []) {
        const path = (rollouts ??= codexRollouts(opts.codexHome ?? workerCodexHome())).get(thread);
        if (path === undefined) continue; // the caller sees that the session is missing
        paths.push(path);
        sessions.add(thread);
      }
      // Noted before reading: a matched run past the cap or unreadable is unmeasured, not unattributed.
      for (const path of paths) sessions.add(basename(path, ".jsonl"));
      for (const session of sessions) attributed.add(session);
      const bytes = paths.reduce((sum, path) => sum + statSync(path).size, 0);
      if (input.worktreeDir === null) run = { runId, state: "unmeasured", reason: "no recorded worktree directory" };
      else if (storeError) run = { runId, state: "unmeasured", reason: storeError };
      else if (bytes > bytesLeft) {
        budget.bytesPastCap += bytes;
        budget.runsPastCap++;
        run = { runId, state: "unmeasured", reason: "past the transcript byte cap" };
      } else {
        bytesLeft -= bytes;
        budget.bytesRead += bytes;
        texts = paths.map((path) => readFileSync(path, "utf8"));
        run = measureRunWaste(runId, texts);
      }
    } catch (error) {
      run = { runId, state: "unmeasured", reason: `transcript unreadable: ${(error as Error).message}` };
    }
    if (texts !== undefined) opts.onTranscripts?.(runId, { texts, sessions });
    else if (run.state === "unmeasured") opts.onTranscripts?.(runId, { reason: run.reason.split(":")[0]! });
    const totals = classes.get(taskClass) ?? { taskClass, measuredRuns: 0, unmeasuredRuns: 0, unmeasuredReasons: [], patterns: {} };
    classes.set(taskClass, totals);
    if (run.state === "unmeasured") {
      totals.unmeasuredRuns++;
      const reason = run.reason.split(":")[0];
      if (!totals.unmeasuredReasons.includes(reason)) totals.unmeasuredReasons.push(reason);
      return run;
    }
    totals.measuredRuns++;
    for (const t of run.tags) {
      const p = (totals.patterns[t.pattern] ??= { tags: 0, tokens: 0, costUsd: 0, unpricedTags: 0, upperBound: false });
      p.tags++;
      p.tokens += t.tokens;
      if (t.costUsd === null) p.unpricedTags++;
      else p.costUsd += t.costUsd;
      if (t.upperBound) p.upperBound = true;
    }
    return run;
  });
  const ledgered = opts.ledgeredSessionIds && [...opts.ledgeredSessionIds];
  return {
    classes: [...classes.values()].sort((a, b) => a.taskClass.localeCompare(b.taskClass)),
    runs: measured,
    budget,
    ...(ledgered ? { sessions: { ledgered: ledgered.length, unattributed: ledgered.filter((id) => !attributed.has(id)).length } } : {}),
  };
}

function renderPattern(name: WastePattern, p: WastePatternTotals | undefined): string {
  if (!p) return `${name} none found`;
  const priced = p.tags > p.unpricedTags ? `${p.upperBound ? "<=" : ""}$${p.costUsd.toFixed(4)}` : "";
  const unpriced = p.unpricedTags > 0 ? `${p.unpricedTags} unpriced` : "";
  return `${name} ${p.tags}x ~${p.tokens} tok ${[priced, unpriced].filter(Boolean).join(" + ")}`;
}

const mib = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
const capMib = (bytes: number): string => (Number.isInteger(bytes / (1024 * 1024)) ? `${bytes / (1024 * 1024)} MiB` : mib(bytes));

/** One line: the transcript bytes read against the cap, and what lay past it. Separate from the class lines. */
export function renderTranscriptBudgetLine({ budget }: TokenWasteReport): string {
  const past = budget.runsPastCap > 0 ? `${budget.runsPastCap} run(s) (${mib(budget.bytesPastCap)}) past it, unmeasured.` : "no run past it.";
  return `transcript bytes read ${mib(budget.bytesRead)} of the ${capMib(budget.maxBytes)} cap; ${past}`;
}

/** One line per task class, then the unattributed-session count. A class with no measured run says
 *  `unmeasured`, never a zero. */
export function renderTokenWasteReport(report: TokenWasteReport): string[] {
  const lines = report.classes.map((c) => {
    const unmeasured = c.unmeasuredRuns > 0 ? ` (${c.unmeasuredReasons.join(", ")})` : "";
    if (c.measuredRuns === 0) return `  ${c.taskClass}: unmeasured, ${c.unmeasuredRuns} run(s)${unmeasured}`;
    const patterns = WASTE_PATTERNS.map((name) => renderPattern(name, c.patterns[name])).join("; ");
    return `  ${c.taskClass}: ${c.measuredRuns} run(s) measured, ${c.unmeasuredRuns} unmeasured${unmeasured} — ${patterns}`;
  });
  const s = report.sessions;
  if (s) lines.push(`  unattributed: ${s.unattributed} of ${s.ledgered} ledgered session(s) matched no transcript directory (spend unknown, not zero)`);
  return lines;
}
