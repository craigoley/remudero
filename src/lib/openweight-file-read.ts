/**
 * The cash worker's `read_file` (OPENWEIGHT_FUNCTIONS, src/lib/worker-provider.ts) for a worker that
 * cannot write: a large file comes back one page at a time.
 *
 * `read_file` returned a whole file, however large. The inbox draft is told to read the master plan,
 * the decisions log and the plan itself to ground a draft, and those run from 45 KB to over 1 MB. One
 * such read is tens of thousands of tokens that every later request of the conversation resends, and
 * it lifts each request past the 100K-token line above which Foundry prices Haiku at five times its
 * base rates (FOUNDRY_HAIKU_PRICE.longContext). A page bounds that, and `next_offset` lets the worker
 * read on when it needs to.
 *
 * A worker that holds `write_file` keeps whole reads: it may replace a whole file with what it read,
 * and a page would silently drop the rest of that file.
 */
import { readFile } from "node:fs/promises";

/** Bytes one page holds at most (about 16K tokens), cut back to a whole line. */
export const OPENWEIGHT_READ_PAGE_BYTES = 64 * 1024;

export interface OpenWeightReadPage {
  content: string;
  /** Present only when the file goes on past this page: the 1-based line to pass as `offset`. */
  next_offset?: number;
  total_lines?: number;
  lines?: string;
  /** Present only when one line was longer than a page: that line's number. The page holds its start,
   *  cut back to a whole character, and the rest of the line is not read. */
  truncated_line?: number;
}

/** The first `max` bytes of `text`, backed off so no UTF-8 character is split. */
function utf8Prefix(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  let cut = Math.min(max, bytes.length);
  while (cut > 0 && cut < bytes.length && (bytes[cut]! & 0xc0) === 0x80) cut--;
  return bytes.subarray(0, cut).toString("utf8");
}

function lineNumber(raw: unknown, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`read_file ${name} must be a positive whole number`);
  return value;
}

/**
 * One page of `path`, from line `offset` (1-based, default 1) for up to `limit` lines, and never more
 * than {@link OPENWEIGHT_READ_PAGE_BYTES}. A file that fits whole from line 1 comes back as before,
 * `{ content }` alone.
 */
export async function openWeightReadPage(path: string, offset: unknown, limit: unknown): Promise<OpenWeightReadPage> {
  const text = await readFile(path, "utf8");
  const start = lineNumber(offset, "offset", 1);
  const wanted = lineNumber(limit, "limit", Number.MAX_SAFE_INTEGER);
  if (start === 1 && limit === undefined && Buffer.byteLength(text, "utf8") <= OPENWEIGHT_READ_PAGE_BYTES) return { content: text };
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  const total = lines.length;
  const page: string[] = [];
  let bytes = 0;
  let truncated: number | undefined;
  for (let index = start - 1; index < total && page.length < wanted; index++) {
    const line = `${lines[index]!}\n`;
    const size = Buffer.byteLength(line, "utf8");
    // A single line longer than a page is cut rather than skipped, so a read always moves forward.
    if (page.length === 0 && size > OPENWEIGHT_READ_PAGE_BYTES) {
      page.push(utf8Prefix(line, OPENWEIGHT_READ_PAGE_BYTES));
      truncated = index + 1;
      break;
    }
    if (bytes + size > OPENWEIGHT_READ_PAGE_BYTES) break;
    page.push(line);
    bytes += size;
  }
  const end = start - 1 + page.length;
  return {
    content: page.join(""),
    total_lines: total,
    lines: page.length === 0 ? "none" : `${start}-${end}`,
    ...(end < total ? { next_offset: end + 1 } : {}),
    ...(truncated === undefined ? {} : { truncated_line: truncated }),
  };
}
