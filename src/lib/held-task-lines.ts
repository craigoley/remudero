import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { rotationStatKey, type LedgerCorpusEntry } from "./ledger-union.js";

const pack = promisify(gzip);
const unpack = promisify(gunzip);

/** BACKSTOP on the packed lines one reader holds. Past it the oldest archives are let go, and each later read opens them again. */
export const HELD_TASK_LINES_MAX_BYTES = 64 * 1024 * 1024;

const TASK_ID_SHAPE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/;
const headOf = (id: string): string => id.slice(0, id.indexOf("-"));

/** What a read took from one archive. A task is in `others` when a line that was NOT kept names it, so for any other
 *  task `lines` holds every line of the archive that names it, a task filed after the read included. */
interface HeldTaskArchive {
  key: string;
  lines: Buffer;
  scanned: number;
  kept: number;
  others: Uint32Array;
}

export interface TaskLinesPass {
  keep: (line: string) => boolean;
  heldLines: (entry: LedgerCorpusEntry) => Promise<string[] | undefined>;
  /** Holds what the read took from each archive it read whole, and lets go of those outside its window. */
  finish: (unread: readonly string[]) => Promise<void>;
}

/**
 * W1-T20441: the lines naming a set of tasks, kept per archive between reads. An archive never changes once written (its
 * size and mtime are checked all the same), so it is opened again only for a task that one of its unkept lines names.
 * `always` must stay the same rule for the holder's life.
 */
export class HeldTaskLines {
  private archives = new Map<string, HeldTaskArchive>();
  private wanted: ReadonlySet<string> = new Set();
  private heads = new Set<string>();
  private readonly numbers = new Map<string, number>();

  constructor(private readonly always: (line: string) => boolean, private readonly maxBytes = HELD_TASK_LINES_MAX_BYTES) {}

  get held(): { archives: number; bytes: number } {
    let bytes = 0;
    for (const archive of this.archives.values()) bytes += archive.lines.length + archive.others.byteLength;
    return { archives: this.archives.size, bytes };
  }

  /** One read of the window for the lines `always` accepts and those naming a task of `wanted` as a whole JSON string. */
  pass(wanted: ReadonlySet<string>, scan: { scanned: number }): TaskLinesPass {
    const added = [...wanted].filter(id => !this.wanted.has(id));
    // An id the pattern below does not find was never noted as another task's, so nothing held can answer for it.
    if (added.some(id => !TASK_ID_SHAPE.test(id) || !this.heads.has(headOf(id)))) this.archives.clear();
    const oddIds = [...wanted].filter(id => !TASK_ID_SHAPE.test(id)).map(id => JSON.stringify(id));
    const heads = new Set([...this.heads, ...[...wanted].filter(id => TASK_ID_SHAPE.test(id)).map(headOf)]);
    const named = heads.size === 0 ? undefined : new RegExp(`"((?:${[...heads].join("|")})(?:-[A-Za-z0-9]+)+)"`, "g");
    const reopenFor = added.flatMap(id => this.numbers.get(id) ?? []);
    const inWindow = new Map<string, HeldTaskArchive>();
    let reading: { path: string; key: string; lines: string[]; others: Set<number>; scanned: number } | undefined;
    const settle = async (): Promise<void> => {
      if (reading === undefined) return;
      const { path, key, lines, others, scanned } = reading;
      reading = undefined;
      inWindow.set(path, { key, scanned, kept: lines.length, others: Uint32Array.from(others),
        lines: lines.length === 0 ? Buffer.alloc(0) : await pack(lines.join("\n"), { level: 1 }) });
    };
    const wants = (line: string): boolean => {
      if (this.always(line)) return true;
      const others: string[] = [];
      if (named) {
        for (const match of line.matchAll(named)) {
          if (wanted.has(match[1]!)) return true;
          others.push(match[1]!);
        }
      }
      if (oddIds.some(id => line.includes(id))) return true;
      if (reading !== undefined) for (const id of others) reading.others.add(this.numberOf(id));
      return false;
    };
    return {
      keep: line => {
        scan.scanned++;
        if (reading !== undefined) reading.scanned++;
        const kept = wants(line);
        if (kept) reading?.lines.push(line);
        return kept;
      },
      heldLines: async entry => {
        await settle();
        let key: string;
        try {
          key = rotationStatKey(await stat(entry.path));
        } catch {
          // deliberate: an archive that cannot be statted is left to the read, which reports it unread.
          return undefined;
        }
        const held = this.archives.get(entry.path);
        if (held?.key === key && !reopenFor.some(task => held.others.includes(task))) {
          inWindow.set(entry.path, held);
          scan.scanned += held.scanned - held.kept;
          return held.kept === 0 ? [] : (await unpack(held.lines)).toString("utf8").split("\n");
        }
        reading = { path: entry.path, key, lines: [], others: new Set(), scanned: 0 };
        return undefined;
      },
      finish: async unread => {
        await settle();
        for (const path of unread) inWindow.delete(path);
        let bytes = 0;
        for (const [path, archive] of inWindow) {
          bytes += archive.lines.length + archive.others.byteLength;
          if (bytes > this.maxBytes) inWindow.delete(path);
        }
        this.archives = inWindow;
        this.wanted = wanted;
        this.heads = heads;
      },
    };
  }

  private numberOf(id: string): number {
    let number = this.numbers.get(id);
    // Copied: a match shares the memory of the line it was cut from.
    if (number === undefined) this.numbers.set(Buffer.from(id).toString(), number = this.numbers.size);
    return number;
  }
}
