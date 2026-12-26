/**
 * W1-T19073 — what a judge without tools may ask to see, how it is shown, and how a line it quotes is found again.
 *
 * A judge that objects to code it was not shown needs that code, and one that names a fault must name a line that exists.
 */

/** Lines shown before and after each place that holds the text asked for. */
const EXCERPT_LINES = 60;

/** One file of the judged tree, and the text whose surroundings are wanted when the file is too long to show whole. */
export interface EvidenceAsk { path: string; find?: string }

export const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
export const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object") : [];

/** The asks in a judge's `need` list; an entry without a path is none. */
export function evidenceAsks(need: unknown): EvidenceAsk[] {
  return records(need).map((n) => ({ path: text(n.path), ...(text(n.find) === "" ? {} : { find: text(n.find) }) })).filter((n) => n.path !== "");
}

/** Which line of `source` is `quote`, 1-based, or undefined. Only the whole line counts, its indentation aside: a fragment
 *  can hold where the condition around it was left out. A quote too short to name one place is none. */
export function lineOf(source: string | undefined, quote: string): number | undefined {
  if (source === undefined || quote.replace(/\s/g, "").length < 8) return undefined;
  const at = source.split("\n").findIndex((line) => line.trim() === quote.trim());
  return at < 0 ? undefined : at + 1;
}

/** What the tree holds for one ask: the file whole when it fits, else the lines around each place it holds the text asked for. */
export function evidenceBlock(ask: EvidenceAsk, source: string | undefined, room: number): string {
  const name = `${ask.path}${ask.find === undefined ? "" : ` around ${JSON.stringify(ask.find)}`}`;
  if (source === undefined) return `### ${name}\nThe tree holds no such file.`;
  if (source.length <= room) return `### ${ask.path}, whole\n${source}`;
  if (ask.find === undefined) return `### ${name}\nToo long to show whole (${source.length} characters). Ask again with "find".`;
  const lines = source.split("\n");
  const shown = lines.flatMap((l, i) => (l.includes(ask.find!) ? [i] : [])).slice(0, 3).map((i) => {
    const from = Math.max(0, i - EXCERPT_LINES);
    return `lines ${from + 1} to ${Math.min(lines.length, i + EXCERPT_LINES + 1)}:\n${lines.slice(from, i + EXCERPT_LINES + 1).join("\n")}`;
  });
  return `### ${name}\n${shown.length === 0 ? "The file does not hold that text." : shown.join("\n…\n").slice(0, room)}`;
}
