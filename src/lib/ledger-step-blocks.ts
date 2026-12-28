/**
 * lib/ledger-step-blocks.ts — W1-T19742: one packed copy of each ledger archive, grouped by step, for every reader by step.
 *
 * WHY: an archive holds rows of hundreds of steps and a read by step wants a few of them, but gzip has to be unpacked from
 * its start. So every reader unpacked every archive until it got a digest of its own ({@link ledgerLineDigests}), and each
 * new reader did the same again: OBSERVED 2026-12-28, one new reader unpacked 706 GiB in six hours. Here the lines of one
 * step lie together in blocks of their own, and an index at the end of the file says where. A read by step opens the
 * index and the blocks it wants, and no reader has to be known beforehand.
 *
 * THE ARCHIVE STAYS THE TRUTH. A file here answers only for the archive with the same name, size and time, and only when
 * its index and blocks are whole (zstd checks each one). Any doubt is `undefined`, and the reader streams the archive as
 * before, so a missing or damaged file costs time and never a row. An archive that cannot be read to its end gets no file.
 * A builder that groups wrongly would pass those checks, so each build pass also compares one kept file with its archive
 * ({@link auditStepBlocks}), removes it when they differ, and reports it.
 */
import { createHash, randomInt, randomUUID } from "node:crypto";
import { closeSync, createReadStream, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { constants as zlibConstants, createGunzip, zstdCompressSync, zstdDecompress, zstdDecompressSync } from "node:zlib";

import { systemClock, type Clock } from "./clock.js";
import { ledgerRotationEntries, ndjsonLines, rotationStatKey, type LedgerCorpusEntry, type LedgerRotationLineStore } from "./ledger-union.js";

/** Bump when the form of the files changes: every file is then built again. */
const FORM = "RMDSTEP1";
const FOOTER_BYTES = FORM.length + 4;
/** One read of this size from the end of a file nearly always holds its whole index. */
const TAIL_BYTES = 64 * 1024;
/** A step's lines are packed when they reach this size, and the largest step's when all waiting lines reach the second. */
const BLOCK_BYTES = 1 << 20, WAITING_BYTES = 16 << 20;
const PACKING = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1, [zlibConstants.ZSTD_c_compressionLevel]: 3 } };
const unpack = promisify(zstdDecompress);

/** A block is `[offset, length]`. A line in it is `<row number in the archive>\t<line>\n`. */
interface StepBlocksIndex {
  archive: string;
  key: string;
  /** Rows of each step, and where they are. */
  steps: Array<[step: string, rows: number, blocks: Array<[number, number]>]>;
  /** Lines no read by step can ask for: damaged, not an object, or without a step. They stay in the archive alone. */
  unnamed: number;
}

/** Beside the readers' own digests, so what keeps that cache out of backups and clears it from a full disk covers these too. */
export const stepBlocksDirectory = (stateDir: string): string => join(stateDir, "cache", "rotation-digests", "step-blocks");
const blocksPath = (stateDir: string, archive: string): string => join(stepBlocksDirectory(stateDir), `${archive}.steps`);

/** The step a trimmed line names, as a union read by step finds it; undefined when it names none. */
function stepOf(line: string): string | undefined {
  try {
    const row: unknown = JSON.parse(line);
    const step = row !== null && typeof row === "object" && !Array.isArray(row) ? (row as { step?: unknown }).step : undefined;
    return typeof step === "string" ? step : undefined;
  } catch {
    // deliberate: a damaged line has no step anyone can check, and a read by step leaves it out as well.
    return undefined;
  }
}

/** Streams an archive's lines with their steps; throws when it cannot be read to its end. Returns its unpacked size. */
async function eachLine(entry: LedgerCorpusEntry, take: (step: string | undefined, line: string, ordinal: number) => void): Promise<number> {
  const source = createReadStream(entry.path);
  const gunzip = entry.form === "gzip" ? createGunzip({ chunkSize: 1 << 16 }) : undefined;
  if (gunzip) {
    source.once("error", (error) => { gunzip.destroy(error); });
    source.pipe(gunzip);
  }
  const input = gunzip ?? source;
  let bytes = 0, ordinal = 0;
  const counted = async function* (): AsyncGenerator<Buffer> {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      yield chunk;
    }
  };
  try {
    for await (const raw of ndjsonLines(counted())) {
      const line = raw.trim();
      if (line) take(stepOf(line), line, ordinal);
      ordinal += 1;
    }
  } finally {
    input.destroy();
    source.destroy();
  }
  return bytes;
}

/** Builds one archive's file. Throws, and leaves no file, when the archive or the new file cannot be read whole. */
export async function buildStepBlocks(stateDir: string, entry: LedgerCorpusEntry): Promise<{ bytes: number; keptBytes: number }> {
  const key = rotationStatKey(statSync(entry.path));
  const path = blocksPath(stateDir, basename(entry.path)), temp = `${path}.${randomUUID()}.tmp`;
  mkdirSync(stepBlocksDirectory(stateDir), { recursive: true, mode: 0o700 });
  const steps = new Map<string, { rows: number; blocks: Array<[number, number]>; waiting: string[]; size: number }>();
  const fd = openSync(temp, "wx+", 0o600);
  let at = 0, waiting = 0, unnamed = 0;
  const write = (bytes: Buffer): void => {
    for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done);
    at += bytes.length;
  };
  const pack = (step: { blocks: Array<[number, number]>; waiting: string[]; size: number }): void => {
    const block = zstdCompressSync(step.waiting.join(""), PACKING);
    step.blocks.push([at, block.length]);
    write(block);
    waiting -= step.size;
    step.waiting = [];
    step.size = 0;
  };
  try {
    const bytes = await eachLine(entry, (name, line, ordinal) => {
      if (name === undefined) {
        unnamed += 1;
        return;
      }
      let step = steps.get(name);
      if (step === undefined) steps.set(name, step = { rows: 0, blocks: [], waiting: [], size: 0 });
      const text = `${ordinal}\t${line}\n`;
      step.rows += 1;
      step.waiting.push(text);
      step.size += text.length;
      waiting += text.length;
      if (step.size >= BLOCK_BYTES) pack(step);
      else if (waiting >= WAITING_BYTES) pack([...steps.values()].reduce((a, b) => (b.size > a.size ? b : a)));
    });
    for (const step of steps.values()) if (step.waiting.length > 0) pack(step);
    // An archive replaced while it was read has another identity now, and these lines may be a mix of both.
    if (rotationStatKey(statSync(entry.path)) !== key) throw new Error("the archive changed while it was read");
    const index: StepBlocksIndex = { archive: basename(entry.path), key, unnamed, steps: [...steps].map(([name, { rows, blocks }]) => [name, rows, blocks]) };
    const packed = zstdCompressSync(JSON.stringify(index), PACKING);
    write(packed);
    const footer = Buffer.alloc(FOOTER_BYTES);
    footer.writeUInt32LE(packed.length);
    footer.write(FORM, 4, "latin1");
    write(footer);
    closeSync(fd);
    renameSync(temp, path);
    return { bytes, keptBytes: at };
  } catch (error) {
    try { closeSync(fd); } catch { /* deliberate: it was closed before the rename that failed */ }
    try { unlinkSync(temp); } catch { /* deliberate: the rename took it */ }
    throw error;
  }
}

/** The index in the last bytes of a file, or how many of its last bytes that needs. Throws when they are not an index. */
function indexIn(tail: Buffer, fileBytes: number): StepBlocksIndex | number {
  if (tail.length < FOOTER_BYTES || tail.toString("latin1", tail.length - FORM.length) !== FORM) throw new Error("not a step block file");
  const need = tail.readUInt32LE(tail.length - FOOTER_BYTES) + FOOTER_BYTES;
  if (need > fileBytes) throw new Error("a step block file is cut short");
  if (need > tail.length) return need;
  return JSON.parse(zstdDecompressSync(tail.subarray(tail.length - need, tail.length - FOOTER_BYTES)).toString("utf8")) as StepBlocksIndex;
}

/** The lines of `steps` in the archive's order. Throws when a step does not hold the rows its index counts. */
function orderedLines(parts: ReadonlyArray<{ rows: number; texts: readonly string[] }>): string[] {
  const found: Array<[number, string]> = [];
  for (const { rows, texts } of parts) {
    const before = found.length;
    for (const text of texts) {
      for (let start = 0; start < text.length;) {
        const tab = text.indexOf("\t", start), end = text.indexOf("\n", tab);
        found.push([Number(text.slice(start, tab)), text.slice(tab + 1, end)]);
        start = end + 1;
      }
    }
    if (found.length - before !== rows) throw new Error("a step's blocks do not hold the rows its index counts");
  }
  if (parts.length > 1) found.sort((a, b) => a[0] - b[0]);
  return found.map(([, line]) => line);
}

/** The archive's lines of `steps` in its order, from its file here; undefined when there is no whole, current file. */
export async function readStepBlocks(stateDir: string, entry: LedgerCorpusEntry, steps: readonly string[]): Promise<string[] | undefined> {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const archive = basename(entry.path), key = rotationStatKey(statSync(entry.path));
    file = await open(blocksPath(stateDir, archive), "r");
    const { size } = await file.stat();
    const at = async (offset: number, length: number): Promise<Buffer> => {
      const { bytesRead, buffer } = await file!.read(Buffer.allocUnsafe(length), 0, length, offset);
      if (bytesRead !== length) throw new Error("a step block file is cut short");
      return buffer;
    };
    const tail = Math.min(size, TAIL_BYTES);
    let index = indexIn(await at(size - tail, tail), size);
    if (typeof index === "number") index = indexIn(await at(size - index, index), size) as StepBlocksIndex;
    if (index.archive !== archive || index.key !== key) return undefined;
    const wanted = new Set(steps);
    const parts: Array<{ rows: number; texts: string[] }> = [];
    for (const [step, rows, blocks] of index.steps) {
      if (!wanted.has(step)) continue;
      const texts: string[] = [];
      for (const [offset, length] of blocks) texts.push((await unpack(await at(offset, length))).toString("utf8"));
      parts.push({ rows, texts });
    }
    return orderedLines(parts);
  } catch {
    // deliberate: a file that is absent, damaged or of another form answers nothing, and the reader streams the archive.
    return undefined;
  } finally {
    await file?.close();
  }
}

/** Whether a kept file gives, step by step, exactly the lines its archive holds. `unread`: one of them cannot tell. */
export async function auditStepBlocks(stateDir: string, entry: LedgerCorpusEntry): Promise<{ result: "same" | "different" | "unread"; bytes: number }> {
  const truth = new Map<string, ReturnType<typeof createHash>>();
  let bytes: number;
  try {
    bytes = await eachLine(entry, (step, line) => {
      if (step === undefined) return;
      let hash = truth.get(step);
      if (hash === undefined) truth.set(step, hash = createHash("sha256"));
      hash.update(line).update("\n");
    });
  } catch {
    // deliberate: an archive that cannot be read whole cannot judge its copy; the readers report the archive themselves.
    return { result: "unread", bytes: 0 };
  }
  for (const [step, hash] of truth) {
    const lines = await readStepBlocks(stateDir, entry, [step]);
    if (lines === undefined) return { result: "unread", bytes };
    const kept = createHash("sha256");
    for (const line of lines) kept.update(line).update("\n");
    if (kept.digest("hex") !== hash.digest("hex")) return { result: "different", bytes };
  }
  return { result: "same", bytes };
}

/** What one build pass did. `failed` and `different` name archives. */
export interface StepBlocksPass {
  built: number;
  /** Archives that could not be read to their end. Readers report such an archive themselves. */
  failed: string[];
  /** {@link stepBlocksAttempt} of each failed one, for the next pass's `except`. */
  failedAttempts: string[];
  /** Archives still without a file when the pass ran out of time; the next miss starts another pass. */
  left: number;
  /** Kept files that did not hold what their archive holds. They are removed, and readers use the archives. */
  different: string[];
  audited: number;
  bytes: number;
  keptBytes: number;
}

/** Whether an archive has a file of its present identity. It reads the index alone. */
const hasStepBlocks = async (stateDir: string, entry: LedgerCorpusEntry): Promise<boolean> => (await readStepBlocks(stateDir, entry, [])) !== undefined;

/**
 * Brings the files up to date: removes those whose archive is gone, builds the missing ones newest first until `budgetMs`
 * is spent, and compares one older file with its archive. `except` names archives (path and identity) not to try again.
 */
export async function runStepBlocksPass(stateDir: string, opts: {
  budgetMs: number; except?: ReadonlySet<string>; clock?: Clock; pick?: (count: number) => number;
}): Promise<StepBlocksPass> {
  const clock = opts.clock ?? systemClock, pick = opts.pick ?? ((count: number) => randomInt(count));
  const startedAt = clock.now();
  const pass: StepBlocksPass = { built: 0, failed: [], failedAttempts: [], left: 0, different: [], audited: 0, bytes: 0, keptBytes: 0 };
  const directory = stepBlocksDirectory(stateDir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const archives = ledgerRotationEntries(readdirSync(stateDir), stateDir).filter((entry) => entry.form === "gzip");
  const names = new Set(archives.map((entry) => basename(blocksPath(stateDir, basename(entry.path)))));
  for (const name of readdirSync(directory)) {
    // A temporary file is a pass that was ended, or one still running in another process: only an old one is removed.
    if (names.has(name) || (name.endsWith(".tmp") && clock.now() - statSync(join(directory, name)).mtimeMs < LEFTOVER_MS)) continue;
    unlinkSync(join(directory, name));
  }
  const kept: LedgerCorpusEntry[] = [], missing: LedgerCorpusEntry[] = [];
  for (const entry of archives) (await hasStepBlocks(stateDir, entry) ? kept : missing).push(entry);
  for (const entry of missing.reverse()) {
    const attempt = stepBlocksAttempt(entry);
    if (attempt === undefined || opts.except?.has(attempt)) continue;
    if (clock.now() - startedAt >= opts.budgetMs) {
      pass.left += 1;
      continue;
    }
    try {
      const { bytes, keptBytes } = await buildStepBlocks(stateDir, entry);
      pass.built += 1;
      pass.bytes += bytes;
      pass.keptBytes += keptBytes;
    } catch {
      // deliberate: the pass names the archive in its report, and readers go on reading the archive itself. One merged away
      // or written again meanwhile is no failure: a later pass takes it as it is then.
      if (stepBlocksAttempt(entry) !== attempt) pass.left += 1;
      else {
        pass.failed.push(basename(entry.path));
        pass.failedAttempts.push(attempt);
      }
    }
  }
  if (kept.length > 0) {
    const entry = kept[pick(kept.length)]!;
    const { result, bytes } = await auditStepBlocks(stateDir, entry);
    pass.bytes += bytes;
    if (result !== "unread") pass.audited = 1;
    if (result === "different") {
      pass.different.push(basename(entry.path));
      unlinkSync(blocksPath(stateDir, basename(entry.path)));
    }
  }
  return pass;
}

/** How old another pass's temporary file is when it counts as left over. */
const LEFTOVER_MS = 60 * 60_000;

/** One try to build one archive as it is now; one written again is another. Undefined once it was merged away. */
function stepBlocksAttempt(entry: LedgerCorpusEntry): string | undefined {
  try {
    return `${entry.path}\0${rotationStatKey(statSync(entry.path))}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

let startPass: ((stateDir: string) => void) | undefined;

/** Has this process build files for archives its readers miss. A process that never calls it only reads them. */
export function buildMissedStepBlocks(start: ((stateDir: string) => void) | undefined): void {
  startPass = start;
}

/**
 * {@link openLedgerUnion}'s and {@link readLedgerUnionRawLinesAsync}'s `rotationLines` from the shared files, for any steps.
 * A miss has the reader stream the archive as it would without a store.
 */
export function ledgerStepBlocks(stateDir: string, steps: readonly string[]): LedgerRotationLineStore {
  if (steps.length === 0) throw new Error("a read of step blocks names at least one step");
  const counts = { hits: 0, parsed: 0, writeFailed: 0, pruned: 0 };
  return {
    steps: [...new Set(steps)],
    async get(entry) {
      const lines = await readStepBlocks(stateDir, entry, steps);
      if (lines !== undefined) counts.hits += 1;
      return lines;
    },
    async put() {
      counts.parsed += 1;
      startPass?.(stateDir);
    },
    counts: () => ({ ...counts }),
  };
}
