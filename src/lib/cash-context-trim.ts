/**
 * A read-only cash worker's conversation kept under the long-context price line.
 *
 * Foundry bills a Claude request at five times its base rates once the request's input passes
 * 100K tokens (FOUNDRY_HAIKU_PRICE.longContext), and every turn of a tool loop resends all earlier
 * tool output. An inbox draft reads many files to ground one fragment, so by its third or fourth
 * turn each request crossed that line and every turn after it paid the higher rate. Before a turn
 * that would cross it, the oldest tool output is replaced by a short note, oldest first, until the
 * request is estimated well under the line. The model's own calls and the newest results stay, and
 * the note tells it to call the tool again for anything it still needs: a paged read or a scoped
 * grep is cheap to repeat.
 *
 * Only a worker that cannot write is trimmed: a writer may act on text it read many turns ago.
 */

/** The note that takes an elided tool result's place. */
export const CASH_TRIM_NOTE = JSON.stringify({
  elided: "This earlier tool output was removed to keep the request small. Call the tool again if you still need it.",
});

/** Characters per token for a tool result's JSON. Low on purpose: it overcounts tokens, so the trim starts early. */
export const CASH_TRIM_CHARS_PER_TOKEN = 3;

/** PRIMARY CONTROL: the share of the long-context line an estimated request may reach before old output is elided. */
export const CASH_TRIM_TRIGGER_SHARE = 0.85;

/** The share of the line eliding stops at, so the next several turns fit without another trim; each trim
 *  changes the conversation's prefix, and the provider's prompt cache is rewritten from that point. */
export const CASH_TRIM_TARGET_SHARE = 0.55;

export interface CashTrimMessage { role: string; content: unknown }

export interface CashTrimInput {
  /** The conversation the next request sends; its last message holds the newest tool results. Changed in place. */
  messages: CashTrimMessage[];
  /** The last request's input as the provider measured it: uncached input plus cache reads and cache writes. */
  lastInputTokens: number;
  /** The last reply's output tokens, now resent as the assistant turn. */
  lastOutputTokens: number;
  /** The input size past which the provider bills the whole request at its long-context rates. */
  lineTokens: number;
}

export interface CashTrimOutcome {
  /** The next request's input, estimated before any eliding. */
  estimatedTokens: number;
  /** Tool results replaced by {@link CASH_TRIM_NOTE}. */
  elided: number;
}

function toolResultText(block: unknown): string | undefined {
  if (!block || typeof block !== "object") return undefined;
  const entry = block as { type?: unknown; content?: unknown };
  return entry.type === "tool_result" && typeof entry.content === "string" ? entry.content : undefined;
}

function charsToTokens(chars: number): number {
  return Math.ceil(chars / CASH_TRIM_CHARS_PER_TOKEN);
}

/** Elides the oldest tool results when the next request would pass {@link CASH_TRIM_TRIGGER_SHARE} of the line. */
export function elideOldToolResults(input: CashTrimInput): CashTrimOutcome {
  const newest = input.messages.at(-1);
  const newestChars = Array.isArray(newest?.content)
    ? newest.content.reduce((sum: number, block) => sum + (toolResultText(block)?.length ?? 0), 0)
    : 0;
  const estimatedTokens = input.lastInputTokens + input.lastOutputTokens + charsToTokens(newestChars);
  let remaining = estimatedTokens;
  let elided = 0;
  if (remaining <= input.lineTokens * CASH_TRIM_TRIGGER_SHARE) return { estimatedTokens, elided };
  const target = input.lineTokens * CASH_TRIM_TARGET_SHARE;
  for (const message of input.messages.slice(0, -1)) {
    if (remaining <= target) break;
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const block of message.content as Array<Record<string, unknown>>) {
      if (remaining <= target) break;
      const text = toolResultText(block);
      if (text === undefined || text.length <= CASH_TRIM_NOTE.length) continue;
      block.content = CASH_TRIM_NOTE;
      remaining -= charsToTokens(text.length - CASH_TRIM_NOTE.length);
      elided++;
    }
  }
  return { estimatedTokens, elided };
}
