import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendLedgerWhole, type LedgerLine } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";

// PRIMARY CONTROL: bound retained identities; exhaustion reports unknown rather than evicting joins.
export const WORKER_TOOL_LINEAGE_MAX_CALLS = 2048;
const PROVIDERS = ["claude", "codex", "cash-chat", "cash-responses", "cash-claude"] as const;
type Provider = typeof PROVIDERS[number] | "unsupported";
const TOOLS = ["Bash", "Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Task", "Agent",
  "read_file", "write_file", "apply_patch", "list_files", "run_check", "web_search", "command_execution", "file_change", "mcp_tool_call"] as const;
type Tool = typeof TOOLS[number] | "other";
type Result = "success" | "error" | "unknown";
type Reason = "missing-call-id" | "missing-turn-id" | "missing-run-id" | "malformed-payload" | "malformed-outcome"
  | "unsupported-adapter" | "ambiguous-call-id" | "capacity-exceeded" | "duplicate-use" | "duplicate-result"
  | "unmatched-result" | "stream-ended" | "interrupted";

export interface WorkerToolReceipt {
  provider: Provider;
  streamId: string;
  runId: string | null;
  turnId: string | null;
  callId: string | null;
  tool: Tool;
  state: "attempt" | "joined" | "duplicate" | "orphan-result" | "unfinished" | "unsupported";
  result: Result;
  admission: "unknown";
  taskOutcome: "unknown";
  reason?: Reason;
  /** W1-T14037: set only on a reviewer's command receipt; the command text itself is never recorded. */
  commandKind?: ReviewerCommandKind;
  /** W1-T14946: sha256 of a reviewer command's shell text, on the same rows as `commandKind`; the text itself is never recorded. */
  commandDigest?: string;
  /** W1-T14946: the directory a reviewer command ran in (the call's own when it names one, else the reviewer's checkout). */
  cwd?: string;
}

/** W1-T14037: one proof execution the orchestrator recorded at the reviewed head, as argv (never a shell string). */
export interface RecordedProofCommand { command: string; args: readonly string[]; cwd?: string }
export type ReviewerCommandKind = "proof-rerun" | "test-run" | "read";
export type ReviewerCommandKindCounts = Record<ReviewerCommandKind, number>;
/** W1-T14946: one reviewer command call, as the review names it when the reviewer's checkout is gone. */
export interface ReviewerCommandCall { tool: string; commandKind: ReviewerCommandKind; commandDigest: string; cwd?: string }

export interface WorkerToolLineageOptions {
  provider: string;
  runId?: string;
  taskId?: string;
  root?: string;
  sink?: (receipt: WorkerToolReceipt) => unknown;
  /** W1-T14037: present only on a reviewer spawn; its command receipts then carry a kind and the lineage counts each. */
  reviewer?: {
    recordedProofCommands: readonly RecordedProofCommand[]; cwd?: string;
    /** W1-T14946: called with each command call as it starts, so the review knows the last one even when the spawn is
     *  aborted before a result. It must not throw. */
    onCommand?: (call: ReviewerCommandCall) => void;
  };
}

const SHELL_OPERATORS = new Set(["&&", "||", ";", "|", "&", "\n"]);
/** One shell word; `raw` when no quote or escape touched it, so only a raw word can be an operator or a redirection. */
type ShellWord = { text: string; raw: boolean };

/** Shell words of `text`, honouring quotes and backslashes; an operator is its own word. Never throws. */
function shellWords(text: string): ShellWord[] {
  const words: ShellWord[] = [];
  let word = "";
  let raw = true;
  let quoted = false;
  const flush = () => { if (word.length > 0 || quoted) words.push({ text: word, raw }); word = ""; raw = true; quoted = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      word += text.slice(i + 1, end < 0 ? text.length : end); quoted = true; raw = false; i = end < 0 ? text.length : end;
    } else if (c === "\"") {
      quoted = true; raw = false;
      for (i++; i < text.length && text[i] !== "\""; i++) {
        if (text[i] === "\\" && i + 1 < text.length && "\"\\$`".includes(text[i + 1]!)) i++;
        word += text[i]!;
      }
    } else if (c === "\\" && i + 1 < text.length) {
      if (text[i + 1] !== "\n") { word += text[i + 1]; raw = false; }
      i++;
    } else if (c === "&" && raw && (/[<>]$/.test(word) || text[i + 1] === ">")) word += c;
    else if (c === "\n" || c === ";" || c === "|" || c === "&") {
      flush();
      const two = text.slice(i, i + 2);
      if (two === "&&" || two === "||") { words.push({ text: two, raw: true }); i++; } else words.push({ text: c, raw: true });
    } else if (c === " " || c === "\t" || c === "\r") flush();
    else word += c;
  }
  flush();
  return words;
}

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** A bare redirection operator, whose target is the next word; and one that carries its own target (`2>&1`, `>/dev/null`). */
export const REDIRECT_RE = /^(\d*|&)(>>?|<)$/;
export const REDIRECT_WITH_TARGET_RE = /^(\d*|&)(>>?|<)\S+$/;
const WRAPPERS = new Set(["env", "exec", "command", "time", "nice", "nohup"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);

function base(path: string): string { return path.split("/").pop() ?? path; }

/** The simple commands of a shell text as argv: wrappers, assignments and redirections dropped, `bash -c '…'` unwrapped. */
function simpleCommands(text: string, depth = 0): string[][] {
  const commands: string[][] = [];
  let argv: string[] = [];
  const end = () => {
    while (argv.length > 0 && (ASSIGNMENT_RE.test(argv[0]!) || WRAPPERS.has(argv[0]!))) argv.shift();
    const flagged = argv.length >= 3 && SHELLS.has(base(argv[0]!)) ? argv.slice(1).findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a)) : -1;
    if (flagged >= 0 && depth < 2 && argv[flagged + 2] !== undefined) commands.push(...simpleCommands(argv[flagged + 2]!, depth + 1));
    else if (argv.length > 0) commands.push(argv);
    argv = [];
  };
  const words = shellWords(text);
  for (let i = 0; i < words.length; i++) {
    const { text: word, raw } = words[i]!;
    if (raw && SHELL_OPERATORS.has(word)) end();
    else if (raw && REDIRECT_RE.test(word)) i++;
    else if (!raw || !REDIRECT_WITH_TARGET_RE.test(word)) argv.push(word);
  }
  end();
  return commands;
}

/** One argv word with the reviewer's own cwd (or the recorded execution's) stripped, so a path names the same file. */
function normalWord(word: string, roots: readonly string[]): string {
  for (const root of roots) {
    if (root.length > 1 && word.startsWith(`${root.replace(/\/+$/, "")}/`)) return word.slice(root.replace(/\/+$/, "").length + 1);
  }
  return word.startsWith("./") && word.length > 2 ? word.slice(2) : word;
}

function sameArgv(argv: readonly string[], proof: RecordedProofCommand, cwd: string | undefined): boolean {
  const roots = [cwd, proof.cwd].filter((r): r is string => typeof r === "string");
  if (argv.length !== proof.args.length + 1 || base(argv[0]!) !== base(proof.command)) return false;
  return proof.args.every((arg, i) => normalWord(argv[i + 1]!, roots) === normalWord(arg, roots));
}

function isTestRun(argv: readonly string[]): boolean {
  if (argv.some((a) => base(a) === "node" || base(a) === "tsx") && argv.some((a) => a === "--test" || a.startsWith("--test="))) {
    return true;
  }
  return argv.some((a) => /^vitest(\.m?js)?$/.test(base(a)));
}

/** W1-T14037: what one reviewer shell command IS. `proof-rerun` when one of its simple commands has the same argv as a
 *  proof execution the orchestrator recorded (modulo the reviewer's own cwd); `test-run` for another `node --test` or
 *  vitest invocation; `read` for everything else. PURE, and never throws. */
export function classifyReviewerCommand(
  commandText: string,
  recordedProofCommands: readonly RecordedProofCommand[],
  cwd?: string,
): ReviewerCommandKind {
  const commands = simpleCommands(commandText);
  if (commands.some((argv) => recordedProofCommands.some((proof) => sameArgv(argv, proof, cwd)))) return "proof-rerun";
  return commands.some(isTestRun) ? "test-run" : "read";
}

/** A Codex `item.command` as shell text: a string as-is, an argv array quoted word by word. */
function shellTextOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return undefined;
  return (value as string[]).map((v) => /^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`).join(" ");
}

type Delivery = { state: "unavailable" | "written" | "pending" }
  | { state: "failed"; reason: "sink-threw" | "normalization-threw"; errorClass: "TypeError" | "Error" | "non-error" };
/** W1-T14946: what a reviewer command call is: its kind, the digest of its text and where it ran. */
type CommandInfo = { kind: ReviewerCommandKind; digest: string; cwd?: string };
type ShadowCall = { turnId: string; tool: Tool; ambiguous: boolean;
  shadowReplay?: boolean; shadowAmbiguous?: boolean; shadowResult?: Result; claudeTurnEpoch?: number };
type Call = { identity: ShadowCall; completed: boolean; command?: CommandInfo };
type Metadata = { kind: "use" | "result"; id: unknown; turnId?: unknown; name?: unknown; result?: Result; reason?: Reason;
  command?: CommandInfo; replay?: boolean; detached?: boolean };

function encoded(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 4096
    ? createHash("sha256").update(value).digest("hex") : null;
}

function tool(value: unknown): Tool {
  return TOOLS.includes(value as Tool & typeof TOOLS[number]) ? value as Tool : "other";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function errorClass(error: unknown): "TypeError" | "Error" | "non-error" {
  return error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "non-error";
}

/** The receipt fields of a reviewer command call; none for any other call. */
function commandFields(command: CommandInfo | undefined): Pick<WorkerToolReceipt, "commandKind" | "commandDigest" | "cwd"> {
  return command === undefined ? {}
    : { commandKind: command.kind, commandDigest: command.digest, ...(command.cwd === undefined ? {} : { cwd: command.cwd }) };
}

function kindOf(call: Call): ReturnType<typeof commandFields> {
  return commandFields(call.command);
}

function resultOf(value: unknown): Result {
  return value === true ? "error" : value === false || value === undefined ? "success" : "unknown";
}

function shadowExclusions() {
  return { unknown: 0, duplicateUses: 0, duplicateResults: 0, replays: 0, orphanResults: 0, ambiguous: 0,
    unsupported: 0, unfinished: 0, interrupted: 0, capacity: 0 };
}

type ShadowExclusion = keyof ReturnType<typeof shadowExclusions>;
type ShadowToolCounts = { tool: Tool; successes: number; errors: number; episodes: number;
  episodeErrors: number; longestEpisode: number };
type ShadowCallObservation = { call: ShadowCall; result: Result | "attempt" };

class ToolErrorShadow {
  private readonly excluded = shadowExclusions();
  private readonly evidence: (ShadowCallObservation & { gapBefore: boolean })[] = [];
  private gapBefore = false;
  private exhausted = false;

  gap(exclusion?: ShadowExclusion): void {
    if (exclusion) this.exclude(exclusion);
    this.gapBefore = true;
  }

  private exclude(exclusion: ShadowExclusion): void {
    this.excluded[exclusion] = Math.min(Number.MAX_SAFE_INTEGER, this.excluded[exclusion] + 1);
  }

  record(receipt: WorkerToolReceipt, observation?: ShadowCallObservation | ShadowExclusion): void {
    if (typeof observation === "string") {
      this.gap(observation);
      return;
    }
    if (observation) {
      // Dropped identities can make a later join unsafe even when the legacy observer still finds a call.
      if (this.exhausted) {
        if (observation.result !== "attempt") this.gap("unknown");
        return;
      }
      // Each retained call can contribute one attempt and one join. Gaps take no additional slots.
      this.evidence.push({ ...observation, gapBefore: this.gapBefore });
      this.gapBefore = false;
      return;
    }
    switch (receipt.reason) {
      case "duplicate-use": this.gap("duplicateUses"); break;
      case "duplicate-result": this.gap("duplicateResults"); break;
      case "unmatched-result": this.gap("orphanResults"); break;
      case "ambiguous-call-id": this.gap("ambiguous"); break;
      case "capacity-exceeded": this.exhausted = true; this.gap("capacity"); break;
      case "interrupted":
      case "stream-ended": this.gap("unfinished"); break;
      default: this.gap("unsupported");
    }
  }

  fold() {
    const totals = new Map<Tool, ShadowToolCounts>();
    const streaks = new Map<Tool, number>();
    let turnId: string | undefined;
    let eligibleResults = 0;
    for (const { call, result, gapBefore } of this.evidence) {
      // Use completion order within one observed turn and tool class. A gap cuts every streak.
      if (gapBefore || turnId !== call.turnId) streaks.clear();
      turnId = call.turnId;
      const invalidIdentity = call.ambiguous || call.shadowAmbiguous;
      if (result === "attempt") {
        if (call.shadowResult === undefined || invalidIdentity) streaks.clear();
        continue;
      }
      // A later contradictory observation can disqualify a previously joined result.
      const exclusion = call.shadowReplay ? "replays" : invalidIdentity ? "ambiguous"
        : call.tool === "other" ? "unsupported" : result === "unknown" ? "unknown" : undefined;
      if (exclusion) {
        this.exclude(exclusion);
        streaks.clear();
        continue;
      }
      const tool = call.tool;
      const counts = totals.get(tool) ?? { tool, successes: 0, errors: 0, episodes: 0, episodeErrors: 0, longestEpisode: 0 };
      totals.set(tool, counts);
      eligibleResults++;
      if (result === "success") {
        counts.successes++;
        streaks.delete(tool);
      } else {
        counts.errors++;
        const length = (streaks.get(tool) ?? 0) + 1;
        streaks.set(tool, length);
        if (length === 2) counts.episodes++;
        if (length >= 2) {
          counts.episodeErrors += length === 2 ? 2 : 1;
          counts.longestEpisode = Math.max(counts.longestEpisode, length);
        }
      }
    }
    this.evidence.length = 0;
    return { eligibleResults, byTool: [...totals.values()], excluded: this.excluded };
  }
}

export class WorkerToolLineage {
  readonly provider: Provider;
  readonly streamId = randomUUID();
  delivery: Delivery = { state: "unavailable" };
  private readonly runId: string | null;
  private readonly calls = new Map<string, Map<string, Call>>();
  private callCount = 0;
  private readonly sink?: WorkerToolLineageOptions["sink"];
  private readonly ledger?: (row: Pick<LedgerLine, "step"> & Record<string, unknown>) => void;
  private readonly shadow = new ToolErrorShadow();
  private pendingWrites = 0;
  private claudeTurnId: string | null = null;
  private claudeTurnEpoch = 0;
  private codexTurn = 0;
  private codexTurnActive = false;
  private codexThreadStartupTurn = 0;
  private closed = false;
  private readonly reviewer?: NonNullable<WorkerToolLineageOptions["reviewer"]>;
  private readonly kindCounts?: ReviewerCommandKindCounts;

  constructor(options: WorkerToolLineageOptions) {
    this.provider = PROVIDERS.includes(options.provider as typeof PROVIDERS[number]) ? options.provider as Provider : "unsupported";
    if (options.reviewer) {
      const recordedProofCommands = options.reviewer.recordedProofCommands.map((proof) => ({ ...proof, args: [...proof.args] }));
      this.reviewer = { recordedProofCommands, ...(options.reviewer.cwd === undefined ? {} : { cwd: options.reviewer.cwd }),
        ...(options.reviewer.onCommand === undefined ? {} : { onCommand: options.reviewer.onCommand }) };
      this.kindCounts = { "proof-rerun": 0, "test-run": 0, read: 0 };
    }
    this.runId = encoded(options.runId);
    const taskId = encoded(options.taskId);
    this.sink = options.sink;
    if (!this.sink && options.root) {
      const path = join(options.root, "state", LEDGER_FILENAME);
      const append: NonNullable<WorkerToolLineage["ledger"]> = row => {
        if (!appendLedgerWhole(path, { run_id: this.runId ?? "unattributed", task_id: taskId ?? "unattributed", ...row })) {
          throw new Error("incomplete tool lineage ledger append");
        }
      };
      this.ledger = append;
      this.sink = receipt => append({ step: "worker.tool_lineage", tool_lineage: receipt });
    }
  }

  private emit(fields: Pick<WorkerToolReceipt, "state"> & Partial<WorkerToolReceipt>,
    observation?: ShadowCallObservation | ShadowExclusion): void {
    const receipt: WorkerToolReceipt = {
      provider: this.provider, streamId: this.streamId, runId: this.runId, turnId: null, callId: null,
      tool: "other", result: "unknown", admission: "unknown", taskOutcome: "unknown", ...fields,
    };
    this.shadow.record(receipt, observation);
    if (!this.sink) return;
    try {
      const pending = this.sink(receipt);
      if (pending instanceof Promise) {
        this.pendingWrites++;
        if (this.delivery.state !== "failed") this.delivery = { state: "pending" };
        void pending.then(() => {
          this.pendingWrites--;
          if (this.delivery.state !== "failed") this.delivery = { state: "written" };
        }, error => {
          this.pendingWrites--;
          this.delivery = { state: "failed", reason: "sink-threw", errorClass: errorClass(error) };
        });
      } else if (this.delivery.state !== "failed") this.delivery = { state: "written" };
    } catch (error) {
      this.delivery = { state: "failed", reason: "sink-threw", errorClass: errorClass(error) };
    }
  }

  /** W1-T14037: the per-kind count of this reviewer's command calls; `undefined` when the spawn is not a reviewer's. */
  commandKinds(): ReviewerCommandKindCounts | undefined {
    return this.kindCounts ? { ...this.kindCounts } : undefined;
  }

  /** `itemCwd` is the directory the provider's own call names (a Codex `item.cwd`); Claude's Bash input names none. */
  private classify(command: unknown, itemCwd?: unknown): CommandInfo | undefined {
    if (!this.reviewer) return undefined;
    const text = shellTextOf(command) ?? "";
    const cwd = typeof itemCwd === "string" && itemCwd.length > 0 ? itemCwd : this.reviewer.cwd;
    return { kind: classifyReviewerCommand(text, this.reviewer.recordedProofCommands, this.reviewer.cwd),
      digest: createHash("sha256").update(text).digest("hex"), ...(cwd === undefined ? {} : { cwd }) };
  }

  /** Counts one command call (never a duplicate of a use already seen), tells the reviewer's observer, and returns its receipt fields. */
  private counted(command: CommandInfo | undefined, toolName: Tool): ReturnType<typeof commandFields> {
    if (command === undefined || !this.kindCounts) return {};
    this.kindCounts[command.kind]++;
    this.reviewer?.onCommand?.({ tool: toolName, commandKind: command.kind, commandDigest: command.digest,
      ...(command.cwd === undefined ? {} : { cwd: command.cwd }) });
    return commandFields(command);
  }

  private setClaudeTurn(turnId: string | null): void {
    if (turnId !== this.claudeTurnId) {
      this.claudeTurnId = turnId;
      this.claudeTurnEpoch++;
      this.shadow.gap();
    }
  }

  private accept(meta: Metadata): void {
    const callId = encoded(meta.id);
    const turnId = encoded(meta.turnId);
    const replay = meta.replay ? "replays" : undefined;
    if (!this.runId || !callId || (meta.kind === "use" && !turnId)) {
      this.emit({ state: "unsupported", callId, turnId, tool: tool(meta.name),
        reason: !this.runId ? "missing-run-id" : !callId ? "missing-call-id" : "missing-turn-id",
        ...(meta.kind === "use" ? this.counted(meta.command, tool(meta.name)) : {}) }, replay);
      return;
    }
    const variants = this.calls.get(callId);
    const existing = turnId ? variants?.get(turnId) : variants?.size === 1 ? variants.values().next().value : undefined;
    if (meta.kind === "use") {
      if (existing) {
        const { identity } = existing;
        if (identity.tool !== tool(meta.name)) identity.ambiguous = true;
        this.emit({ state: identity.ambiguous ? "unsupported" : "duplicate", callId, turnId,
          tool: tool(meta.name), reason: identity.ambiguous ? "ambiguous-call-id" : "duplicate-use",
          ...commandFields(existing.command ?? meta.command) });
      } else if (this.callCount >= WORKER_TOOL_LINEAGE_MAX_CALLS) {
        this.emit({ state: "unsupported", callId, turnId, reason: "capacity-exceeded",
          ...this.counted(meta.command, tool(meta.name)) });
      } else {
        const turns = variants ?? new Map<string, Call>();
        const identity: ShadowCall = { turnId: turnId!, tool: tool(meta.name), ambiguous: false };
        if (this.provider === "claude") identity.claudeTurnEpoch = this.claudeTurnEpoch;
        // Codex item IDs are stream-scoped. A new local turn counter does not make a replay a new call.
        if (this.provider === "codex" && variants) identity.shadowReplay = true;
        turns.set(turnId!, { identity, completed: false, ...(meta.command === undefined ? {} : { command: meta.command }) });
        this.calls.set(callId, turns);
        this.callCount++;
        this.emit({ state: "attempt", callId, turnId, tool: tool(meta.name), ...this.counted(meta.command, tool(meta.name)) },
          identity.shadowReplay ? "replays" : identity.tool === "other" ? "unsupported" : { call: identity, result: "attempt" });
      }
      return;
    }
    if (meta.turnId === undefined && variants && variants.size > 1) {
      this.emit({ state: "unsupported", callId, reason: "ambiguous-call-id" }, replay);
    } else if (!existing || (meta.turnId !== undefined && existing.identity.turnId !== turnId)) {
      this.emit({ state: "orphan-result", runId: null, callId, reason: "unmatched-result" }, replay);
    } else if (existing.identity.ambiguous) {
      this.emit({ state: "unsupported", callId, reason: "ambiguous-call-id" }, replay);
    } else {
      const { identity } = existing;
      const inTurn = this.provider === "claude" ? identity.claudeTurnEpoch === this.claudeTurnEpoch
        : turnId !== null && (this.provider !== "codex" || this.codexTurn > this.codexThreadStartupTurn);
      const result = (inTurn && !meta.detached ? meta.result : undefined) ?? "unknown";
      if (!replay && this.provider === "codex" && identity.tool !== tool(meta.name)) identity.shadowAmbiguous = true;
      if (existing.completed) {
        if (!replay && identity.shadowResult && identity.shadowResult !== "unknown" &&
          result !== "unknown" && identity.shadowResult !== result) identity.shadowAmbiguous = true;
        this.emit({ state: "duplicate", callId, turnId: identity.turnId, tool: identity.tool, reason: "duplicate-result",
          ...kindOf(existing) }, replay);
      } else {
        existing.completed = true;
        if (!replay) identity.shadowResult = result;
        this.emit({ state: "joined", callId, turnId: identity.turnId, tool: identity.tool,
          result: meta.result, ...(meta.result === "unknown" ? { reason: meta.reason ?? "malformed-outcome" } : {}),
          ...kindOf(existing) }, replay ?? { call: identity, result });
      }
    }
  }

  observe(raw: unknown): void {
    if (this.closed) return;
    try {
      const event = record(raw);
      if (this.provider === "unsupported") {
        this.emit({ state: "unsupported", reason: "unsupported-adapter" });
      } else if (!event) {
        this.emit({ state: "unsupported", reason: "malformed-payload" });
      } else if (typeof event.type !== "string") {
        this.shadow.gap("unsupported");
      } else if (this.provider === "claude") {
        if (event.type === "result" || event.type === "conversation_reset" ||
          (event.type === "system" && (event.subtype === "init" || event.subtype === "compact_boundary" || event.subtype === "worker_shutting_down"))) {
          this.setClaudeTurn(null);
        }
        if (event.type !== "assistant" && event.type !== "user") return;
        const message = record(event.message);
        if (event.type === "assistant") {
          this.setClaudeTurn(encoded(message?.id));
          if (typeof event.error === "string") this.shadow.gap("unknown");
        }
        const content = message?.content;
        if (typeof content === "string" && event.type === "user") {
          this.setClaudeTurn(null);
          return;
        }
        if (!Array.isArray(content)) {
          this.emit({ state: "unsupported", reason: "malformed-payload" });
          return;
        }
        let hasToolResult = false;
        for (const value of content) {
          const block = record(value);
          if (event.type === "assistant" && block?.type === "tool_use") {
            this.accept({ kind: "use", id: block.id, turnId: message?.id, name: block.name,
              command: block.name === "Bash" ? this.classify(record(block.input)?.command) : undefined });
          } else if (event.type === "user" && block?.type === "tool_result") {
            hasToolResult = true;
            this.accept({ kind: "result", id: block.tool_use_id, result: resultOf(block.is_error), replay: event.isReplay === true,
              detached: record(event.tool_use_result)?.detachedToolCall === true });
          } else if (!block) this.emit({ state: "unsupported", reason: "malformed-payload" });
          else if (typeof block.type !== "string" || /(?:tool_use|tool_result)$/.test(block.type)) this.shadow.gap("unsupported");
        }
        if (event.type === "user" && !hasToolResult) this.setClaudeTurn(null);
      } else if (this.provider === "codex") {
        if (event.type === "thread.started") {
          this.codexThreadStartupTurn = this.codexTurn;
          this.shadow.gap();
        }
        if (event.type === "turn.started") { this.codexTurn++; this.codexTurnActive = true; this.shadow.gap(); }
        if (event.type === "turn.completed" || event.type === "turn.failed") { this.codexTurnActive = false; this.shadow.gap(); }
        if (event.type === "error" || event.type === "turn.failed") this.shadow.gap("unknown");
        const item = record(event.item);
        if (event.type !== "item.started" && event.type !== "item.updated" && event.type !== "item.completed") {
          if (!["thread.started", "turn.started", "turn.completed", "turn.failed", "error"].includes(event.type)) this.shadow.gap("unsupported");
          return;
        }
        if (!item) {
          if (event.type === "item.updated") this.shadow.gap("unsupported");
          else this.emit({ state: "unsupported", reason: "malformed-payload" });
          return;
        }
        if (!["command_execution", "file_change", "web_search", "mcp_tool_call"].includes(item.type as string)) {
          if (item.type === "error") this.shadow.gap("unknown");
          else if (!["agent_message", "reasoning", "todo_list"].includes(item.type as string)) this.shadow.gap("unsupported");
          return;
        }
        if (event.type === "item.updated") return;
        const turnId = this.codexTurnActive ? String(this.codexTurn) : undefined;
        const outcome = item.status === "failed" || record(item.error) ||
          (typeof item.exit_code === "number" && item.exit_code !== 0) ? "error"
          : item.status === "completed" && (item.type !== "command_execution" || item.exit_code === 0) ? "success" : "unknown";
        this.accept({ kind: event.type === "item.started" ? "use" : "result", id: item.id, turnId, name: item.type, result: outcome,
          command: event.type === "item.started" && item.type === "command_execution" ? this.classify(item.command, item.cwd) : undefined });
      } else if (event.type === "tool_use" || event.type === "tool_result") {
        this.accept({ kind: event.type === "tool_use" ? "use" : "result", id: event.type === "tool_use" ? event.id : event.tool_use_id,
          turnId: event.turnId, name: event.name, result: resultOf(event.is_error) });
      } else {
        this.shadow.gap("unsupported");
      }
    } catch (error) {
      this.emit({ state: "unsupported", reason: "malformed-payload" });
      this.delivery = { state: "failed", reason: "normalization-threw", errorClass: errorClass(error) };
    }
  }

  finish(reason: "stream-ended" | "interrupted") {
    if (this.closed) return;
    this.closed = true;
    for (const [callId, turns] of this.calls) {
      for (const call of turns.values()) {
        const { turnId, tool } = call.identity;
        if (!call.completed) this.emit({ state: "unfinished", callId, turnId, tool, reason, ...kindOf(call) });
      }
    }
    if (reason === "interrupted") this.shadow.gap("interrupted");
    const counts = this.shadow.fold();
    this.calls.clear();
    const delivered = this.sink !== undefined && this.pendingWrites === 0 && this.delivery.state !== "failed";
    const summary = {
      version: 1, provider: this.provider, streamId: this.streamId, runId: this.runId,
      window: { scope: "stream", end: reason },
      authority: "observation-only", admission: "unknown", taskOutcome: "unknown",
      completeness: delivered && this.runId && this.provider !== "unsupported" && Object.values(counts.excluded).every(count => count === 0)
        ? "complete" : "incomplete",
      lineageDelivery: delivered ? "complete" : "unknown",
      ...counts,
    } as const;
    try {
      this.ledger?.({ step: "worker.tool_lineage_shadow", tool_lineage_shadow: summary });
    } catch (error) {
      this.delivery = { state: "failed", reason: "sink-threw", errorClass: errorClass(error) };
      return { ...summary, completeness: "incomplete", lineageDelivery: "unknown" } as const;
    }
    return summary;
  }
}

export function createWorkerToolLineage(options: WorkerToolLineageOptions): WorkerToolLineage {
  return new WorkerToolLineage(options);
}

export function observeWorkerToolLineage(observer: WorkerToolLineage, raw: unknown): void {
  observer.observe(raw);
}
