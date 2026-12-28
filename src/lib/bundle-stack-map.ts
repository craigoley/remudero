/**
 * lib/bundle-stack-map.ts — W1-T17903: a bundled daemon's stacks name their .ts lines without keeping the whole source map.
 *
 * Node's own formatter parses a script's source map at the first formatted stack and keeps every mapping for the life of
 * the isolate. For the daemon's one bundle that is about 255 MiB of heap (MEASURED 2026-12-22, Node 24.24.0, a 14 MB map
 * of 438,754 lines). {@link installBundleStackMap} gives the bundle's frames a reader that keeps an index instead: the
 * decoder's state at one line start every {@link CHECKPOINT_BYTES}. A frame reads and decodes only the piece of the map
 * file that holds it, and the answer is kept, so a stack formed again reads nothing.
 *
 * WHAT IS UNCHANGED. The text equals what Node prints for the same stack: Node still writes the error's first line and
 * every frame outside the bundle. Source maps stay on, so a worker thread, and the source line Node prints above a fatal
 * exception, are Node's as before. An absent map installs nothing; a map that cannot be read, or that changed on disk,
 * leaves the bundle's own positions in the stack, as Node does. Formatting never throws.
 *
 * THE MAP FILE IS HELD OPEN from the install, so a rebuild that replaces it leaves this process its own copy.
 *
 * FALSIFIER: test/daemon/a-bundled-daemons-stack-is-mapped-without-keeping-the-source-map.test.ts.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rawCallSites } from "./raw-call-sites.js";

type PrepareStackTrace = (error: Error, trace: NodeJS.CallSite[]) => unknown;
type ErrorTarget = { prepareStackTrace?: PrepareStackTrace };

/** Where one bundle position came from. Lines and columns count from 0, as a source map does. */
export interface MappedPosition { source: string; line: number; column: number; name?: string }

// bound kind: calibrated. How much of the map one frame decodes: 8 KiB took 0.12 ms and leaves 1,700 checkpoints for a 14 MB map.
const CHECKPOINT_BYTES = 8_192;
/** Numbers kept per checkpoint: line, byte offset, source, source line, source column, name, fields. A line starts at column 0. */
const STRIDE = 7;
const COMMA = 44, SEMICOLON = 59;
const DIGIT = (() => {
  const digits = new Uint8Array(128);
  [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].forEach((char, value) => { digits[char.charCodeAt(0)] = value; });
  return digits;
})();

/** The Source Map V3 decoder's running state. `fields` is what the last segment carried: 0 none yet, 1, 4 or 5. */
class Decoder {
  line = 0; column = 0; source = 0; sourceLine = 0; sourceColumn = 0; name = 0; fields = 0;
  constructor(private readonly bytes: Buffer, public at: number) {}

  private value(): number {
    let result = 0, shift = 0, digit: number;
    do {
      digit = DIGIT[this.bytes[this.at++]!]!;
      result |= (digit & 31) << shift;
      shift += 5;
    } while (digit & 32);
    // `0 - 0` is 0 where `-0` would turn every running value into a heap number.
    return result & 1 ? 0 - (result >>> 1) : result >>> 1;
  }

  // A method, not a closure in `step`: the bundler names each closure as it is made, which cost 2 s over one map.
  private more(end: number): boolean {
    return this.at < end && this.bytes[this.at] !== COMMA && this.bytes[this.at] !== SEMICOLON;
  }

  /** Reads one separator or one segment, and says which: a new line, the same line, or a mapping. */
  step(end: number): "line" | "comma" | "mapping" {
    const byte = this.bytes[this.at];
    if (byte === SEMICOLON) { this.at += 1; this.line += 1; this.column = 0; return "line"; }
    if (byte === COMMA) { this.at += 1; return "comma"; }
    this.column += this.value();
    this.fields = 1;
    if (!this.more(end)) return "mapping";
    this.source += this.value();
    this.sourceLine += this.value();
    this.sourceColumn += this.value();
    this.fields = 4;
    if (!this.more(end)) return "mapping";
    this.name += this.value();
    this.fields = 5;
    return "mapping";
  }
}

/** One open map file: its names, its sources, and the decoder's state every {@link CHECKPOINT_BYTES}. */
export class SourceMapIndex {
  private readonly resolved = new Map<string, MappedPosition | undefined>();
  private constructor(
    private readonly fd: number, private readonly stamp: string, private readonly sources: string[], private readonly names: string[],
    private readonly checkpoints: Int32Array, private readonly end: number,
  ) {}

  /** Scans the open map once. `mapUrl` is the map's own URL, which its relative sources resolve against. */
  static read(fd: number, mapUrl: string): SourceMapIndex {
    const stamp = fileStamp(fd);
    const bytes = readRange(fd, 0, fstatSync(fd).size);
    const key = bytes.indexOf('"mappings"');
    const start = bytes.indexOf('"', bytes.indexOf(":", key) + 1) + 1;
    const end = bytes.indexOf('"', start);
    if (key < 0 || start <= 0 || end < 0) throw new Error("the source map has no mappings");
    // The rest of the JSON is small; the mappings are read as bytes, so they never become a string.
    const rest = JSON.parse(bytes.toString("utf8", 0, start) + bytes.toString("utf8", end)) as { sources: string[]; sourceRoot?: string; names?: string[] };
    const sources = rest.sources.map((source) => {
      const url = new URL((rest.sourceRoot ?? "") + source, mapUrl).href;
      return url.startsWith("file://") ? fileURLToPath(url) : url;
    });
    const checkpoints: number[] = [];
    const decoder = new Decoder(bytes, start);
    const mark = (): void => {
      checkpoints.push(decoder.line, decoder.at, decoder.source, decoder.sourceLine, decoder.sourceColumn, decoder.name, decoder.fields);
    };
    mark();
    let marked = start;
    while (decoder.at < end) {
      if (decoder.step(end) === "line" && decoder.at - marked >= CHECKPOINT_BYTES) { mark(); marked = decoder.at; }
    }
    return new SourceMapIndex(fd, stamp, sources, rest.names ?? [], Int32Array.from(checkpoints), end);
  }

  /** The last mapping at or before a bundle position, as Node's `findEntry` answers it; undefined when it names no source. */
  find(line: number, column: number): MappedPosition | undefined {
    const key = `${line}:${column}`;
    if (this.resolved.has(key)) return this.resolved.get(key);
    const found = this.decode(line, column);
    this.resolved.set(key, found);
    return found;
  }

  private decode(line: number, column: number): MappedPosition | undefined {
    if (fileStamp(this.fd) !== this.stamp) throw new Error("the source map changed on disk");
    let low = 0;
    for (let high = this.checkpoints.length / STRIDE - 1; low < high;) {
      const middle = (low + high + 1) >> 1;
      if (this.checkpoints[middle * STRIDE]! <= line) low = middle; else high = middle - 1;
    }
    const at = (field: number): number => this.checkpoints[low * STRIDE + field]!;
    const from = at(1), to = this.checkpoints[(low + 1) * STRIDE + 1] ?? this.end;
    const decoder = new Decoder(readRange(this.fd, from, to - from), 0);
    decoder.line = at(0);
    [decoder.source, decoder.sourceLine, decoder.sourceColumn, decoder.name, decoder.fields] = [at(2), at(3), at(4), at(5), at(6)];
    let last = this.position(decoder);
    while (decoder.at < to - from) {
      if (decoder.step(to - from) !== "mapping") continue;
      if (decoder.line > line || (decoder.line === line && decoder.column > column)) break;
      last = this.position(decoder);
    }
    return last;
  }

  private position(decoder: Decoder): MappedPosition | undefined {
    const source = decoder.fields >= 4 ? this.sources[decoder.source] : undefined;
    if (source === undefined) return undefined;
    return { source, line: decoder.sourceLine, column: decoder.sourceColumn, ...(decoder.fields === 5 ? { name: this.names[decoder.name] } : {}) };
  }
}

function readRange(fd: number, from: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafeSlow(length);
  for (let read = 0; read < length;) {
    const got = readSync(fd, bytes, read, length - read, from + read);
    if (got === 0) throw new Error("the source map ended early");
    read += got;
  }
  return bytes;
}

const fileStamp = (fd: number): string => { const stat = fstatSync(fd); return `${stat.size}:${stat.mtimeMs}`; };

/** One frame of the bundle as Node 24's `serializeJSStackFrame` writes it. */
function bundleFrame(index: SourceMapIndex, site: NodeJS.CallSite, caller: NodeJS.CallSite | undefined): string {
  const at = (line: number | null, column: number | null): MappedPosition | undefined => index.find((line ?? 0) - 1, (column ?? 0) - 1);
  const position = at(site.getLineNumber(), site.getColumnNumber());
  if (position === undefined) return String(site);
  const enclosing = site as NodeJS.CallSite & { getEnclosingLineNumber(): number; getEnclosingColumnNumber(): number };
  const name = at(enclosing.getEnclosingLineNumber(), enclosing.getEnclosingColumnNumber())?.name
    || (caller?.getFileName() === site.getFileName() ? at(caller!.getLineNumber(), caller!.getColumnNumber())?.name : undefined);
  const prefix = site.isAsync() ? "async " : site.isConstructor() ? "new " : "";
  const type = site.getTypeName();
  const own = (site.getFunctionName() ?? site.getMethodName()) || "<anonymous>";
  return `${prefix}${type !== null && type !== "global" ? `${type}.` : ""}${name || own} (${position.source}:${position.line + 1}:${position.column + 1})`;
}

const FRAME = "\n    at ";
const installed = new Set<string>();

/** True for a script whose frames {@link installBundleStackMap} reads, so nothing asks Node to parse that script's map. */
export const readsOwnSourceMap = (file: string): boolean => installed.has(file);

/** Reads `file`'s frames through an index of its linked map. False, and nothing changes, when it has no map or no formatter to wrap. */
export function installBundleStackMap(file: string, target: ErrorTarget = Error as ErrorTarget): boolean {
  const node = target.prepareStackTrace;
  if (installed.has(file) || typeof node !== "function" || !file.startsWith("file://")) return false;
  let fd: number;
  try {
    fd = openSync(fileURLToPath(`${file}.map`), "r");
  } catch (error) {
    // A bundle with no map keeps Node's own answer, which is the bundle's positions.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  // undefined until the first stack; null once the map could not be read, which is never tried again.
  let index: SourceMapIndex | null | undefined;
  target.prepareStackTrace = function mappedPrepareStackTrace(this: unknown, error: Error, trace: NodeJS.CallSite[]): unknown {
    const mine = trace.map((site) => site.getFileName() === file);
    if (!mine.includes(true)) return node.call(this, error, trace);
    const head = String(node.call(this, error, []));
    let text = head;
    for (let at = 0; at < trace.length;) {
      const site = trace[at]!;
      if (!mine[at]) {
        let next = at + 1;
        while (next < trace.length && !mine[next]) next += 1;
        text += String(node.call(this, error, trace.slice(at, next))).slice(head.length);
        at = next;
        continue;
      }
      let frame: string | undefined;
      try {
        if (index === undefined) { index = null; index = SourceMapIndex.read(fd, `${file}.map`); }
        if (index) frame = bundleFrame(index, site, trace[at + 1]);
      } catch {
        // Carried, not erased: the frame below names the bundle's own position, as Node prints it when a map cannot be read.
        index = null;
        closeSync(fd);
      }
      text += FRAME + (frame ?? String(site));
      at += 1;
    }
    return text;
  };
  installed.add(file);
  return true;
}

/** Installs the reader for the bundle this module runs in. Under tsx, or with source maps off, nothing changes. */
export function installOwnBundleStackMap(bundled: boolean): boolean {
  const file = rawCallSites(2)[0]?.getFileName();
  return bundled && process.sourceMapsEnabled && typeof file === "string" && installBundleStackMap(file);
}

// W1-T19594: scripts/build-child-entries.mjs puts this module first in every bundle, a program's or a thread's, and marks the
// isolate, so the reader is in place before any other module can format a stack.
installOwnBundleStackMap((globalThis as { __rmd_bundled?: boolean }).__rmd_bundled === true);
