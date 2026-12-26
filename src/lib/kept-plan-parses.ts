// src/lib/kept-plan-parses.ts — the plan files' parses, kept on disk for the next process.
//
// WHY: a run child reads the same few thousand plan files its predecessors read, and parsing their YAML is most of what it
// costs. MEASURED 2026-12-26 on this host: core's 5,351 files took 4.9 s of CPU to parse and their stored parses 0.05 s to
// read back; the ops catalog's 4,462 took 3.0 s and 0.03 s. In production four of six profiled children spent 85.6 s on it.
//
// INVARIANT parse-of-the-same-bytes: a kept parse answers only a file whose content hash it was made from, only for the
// engine that made it, and only when its own bytes still have the digest written beside them. Everything else is a miss, and
// a miss is parsed as if there were no store. The caller still reads and hashes every plan file.
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";

import { usePlanParseStore, type KeptPlanParse, type PlanParseStore } from "./plan.js";

/** Where each part starts, how long it is, its bytes' digest, and what its parse cost. The parts follow the header line. */
type KeptPart = { at: number; length: number; digest: string; parseMs: number };
interface KeptHeader { engine: string; writeMs: number; parts: Array<[hash: string, length: number, digest: string, parseMs: number]> }

interface OpenedParses { fd: number; parts: Map<string, KeptPart>; writeMs: number }
interface OtherEngine { writtenAtMs: number }

const digestOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The header's own length, in a fixed width, opens the file. */
const LENGTH_DIGITS = 12;

function readAt(fd: number, length: number, at: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  if (fs.readSync(fd, bytes, 0, length, at) !== length) throw new Error("the kept plan parses end early");
  return bytes;
}

function openParses(path: string, engine: string): OpenedParses | OtherEngine | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path, "r");
    const headerLength = Number(readAt(fd, LENGTH_DIGITS, 0).toString("latin1"));
    const { engine: madeBy, parts: listed, writeMs } = JSON.parse(readAt(fd, headerLength, LENGTH_DIGITS).toString("utf8")) as KeptHeader;
    if (madeBy !== engine) {
      const writtenAtMs = fs.fstatSync(fd).mtimeMs;
      fs.closeSync(fd);
      return { writtenAtMs };
    }
    const parts = new Map<string, KeptPart>();
    let at = LENGTH_DIGITS + headerLength;
    for (const [hash, length, digest, parseMs] of listed) {
      parts.set(hash, { at, length, digest, parseMs });
      at += length;
    }
    return { fd, parts, writeMs };
  } catch (error) {
    void error; // No file, or one that cannot be read: every plan file is parsed, and the load writes the store anew.
    if (fd !== undefined) fs.closeSync(fd);
    return undefined;
  }
}

/**
 * A store under `dir` for the parses `engine` makes. `startedAtMs` is when this process started: a file another engine
 * wrote after that belongs to a newer process, so this one leaves it alone and only parses.
 */
export function createPlanParseStore(dir: string, engine: string, startedAtMs: number = performance.timeOrigin): PlanParseStore {
  const opened = new Map<string, OpenedParses | OtherEngine | undefined>();
  const missed = new Map<string, Set<string>>();
  const pathOf = (name: string): string => join(dir, `${encodeURIComponent(name)}.v8`);
  const open = (name: string): OpenedParses | OtherEngine | undefined => {
    if (!opened.has(name)) opened.set(name, openParses(pathOf(name), engine));
    return opened.get(name);
  };
  function write(path: string, parses: ReadonlyMap<string, KeptPlanParse>): void {
    const started = performance.now();
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`; // Never the store's own name, so no reader opens it.
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const parts = [...parses].map(([hash, parse]) => ({ hash, bytes: serialize(parse), parseMs: parse.parseMs ?? 0 }));
      const listed: KeptHeader["parts"] = parts.map(({ hash, bytes, parseMs }) => [hash, bytes.byteLength, digestOf(bytes), parseMs]);
      const header = Buffer.from(JSON.stringify({ engine, writeMs: performance.now() - started, parts: listed } satisfies KeptHeader), "utf8");
      const bytes = Buffer.concat([Buffer.from(String(header.byteLength).padStart(LENGTH_DIGITS, "0"), "latin1"), header, ...parts.map((part) => part.bytes)]);
      fs.writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, path); // Whole or not at all: a reader never sees half a store.
      removeAbandoned();
    } catch (error) {
      void error; // A store that cannot be written changes only the next process, which parses the files again. What
      // is left of the temporary file goes with the abandoned ones.
    }
  }

  /** The temporary files of processes that ended while writing. One older than this process has no writer left. */
  function removeAbandoned(): void {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".tmp")) continue;
      const path = join(dir, name);
      const stat = fs.statSync(path, { throwIfNoEntry: false });
      if (stat !== undefined && stat.mtimeMs < startedAtMs) fs.rmSync(path, { force: true });
    }
  }

  return {
    take(name, hash) {
      const kept = open(name);
      const part = kept && "fd" in kept ? kept.parts.get(hash) : undefined;
      if (part !== undefined && kept && "fd" in kept) {
        try {
          const bytes = readAt(kept.fd, part.length, part.at);
          if (digestOf(bytes) === part.digest) return { ...(deserialize(bytes) as KeptPlanParse), parseMs: part.parseMs };
        } catch (error) {
          void error; // A part that cannot be read back is a miss: its file is parsed again.
        }
        kept.parts.delete(hash);
      }
      const misses = missed.get(name) ?? new Set<string>();
      missed.set(name, misses.add(hash));
      return undefined;
    },
    settle(name, used) {
      const misses = missed.get(name);
      if (misses === undefined && !opened.has(name)) return;
      const kept = opened.get(name);
      opened.delete(name);
      missed.delete(name);
      if (kept && "fd" in kept) fs.closeSync(kept.fd);
      if (misses === undefined) return;
      const parses = new Map<string, KeptPlanParse>();
      for (const parse of used()) parses.set(parse.hash, parse);
      const total = (some: Iterable<{ parseMs?: number }>): number => [...some].reduce((sum, { parseMs = 0 }) => sum + parseMs, 0);
      if (kept && "writtenAtMs" in kept && kept.writtenAtMs >= startedAtMs) return;
      if (kept && "fd" in kept) {
        // Written again only when that is worth it: this load spent more on files the store lacked than a write costs, and
        // the store would not lose more (another repository's plan under the same name) than it gains.
        const lacked = total([...parses.values()].filter((parse) => misses.has(parse.hash)));
        const lost = total([...kept.parts].filter(([hash]) => !parses.has(hash)).map(([, part]) => part));
        if (lacked <= kept.writeMs || total(parses.values()) <= lost) return;
      }
      if (parses.size > 0) write(pathOf(name), parses);
    },
  };
}

/** Every plan load of this process reads and fills the store under `stateDir`, until the returned function is called. */
export function keepPlanParses(stateDir: string, engine: string): () => void {
  return usePlanParseStore(createPlanParseStore(join(stateDir, "cache", "plan-parses"), `${engine} node ${process.version}`));
}
