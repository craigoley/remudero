// src/lib/ops-blob-pack.ts — the ops catalog's cached blobs in one file, for a process that has none of them in memory.
//
// WHY: the state dir keeps one file per blob, and every run child opens all of them. MEASURED 2026-12-31: on the host a
// repair's child spent 12 s on that and a review's 7 s, about 2 ms a file, though the same files took 0.1 s on a quick disk.
//
// The pack is a copy that nothing depends on. Its reader checks each blob's bytes against the sha as it checks a single
// file's, and a blob the pack lacks, or holds wrong, comes from its own file or from GitHub as if there were no pack.
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { writeAtomicAsync } from "./fs-race-safe.js";

export interface OpsBlobPack {
  has(blobSha: string): boolean;
  /** The bytes listed for the sha, unverified. */
  bytesOf(blobSha: string): Buffer | undefined;
  /** How long this load took: about what writing the same bytes again costs. */
  loadMs: number;
}

/** The header's own length, in a fixed width, opens the file. The blobs follow the header in its order. */
const LENGTH_DIGITS = 12;

/** Beside the blob files' directory, never in it: that one holds exactly the blobs the newest accepted read bound. */
export function opsBlobPackFile(stateDir: string, repositoryId: number): string {
  return join(stateDir, "cache", "ops-blob-packs", `${repositoryId}.pack`);
}

/** The pack at `path`, or undefined: no file, one of more than `maxBytes` (never loaded), or one that cannot be read. */
export async function loadOpsBlobPack(path: string, maxBytes: number): Promise<OpsBlobPack | undefined> {
  const started = performance.now();
  try {
    const file = await open(path, "r");
    let whole: Buffer;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) return undefined;
      whole = await file.readFile();
    } finally { await file.close(); }
    const headerEnd = LENGTH_DIGITS + Number(whole.toString("latin1", 0, LENGTH_DIGITS));
    const listed = JSON.parse(whole.toString("utf8", LENGTH_DIGITS, headerEnd)) as Array<[blobSha: string, length: number]>;
    const parts = new Map<string, Buffer>();
    let at = headerEnd;
    for (const [blobSha, length] of listed) parts.set(blobSha, whole.subarray(at, at += length));
    return { has: (blobSha) => parts.has(blobSha), bytesOf: (blobSha) => parts.get(blobSha), loadMs: performance.now() - started };
  } catch (error) {
    void error; // No pack, or a damaged one: every blob comes from its own file, and the read may write the pack anew.
    return undefined;
  }
}

/** The temporary files of processes that were killed while writing. One older than this process has no writer left. */
async function removeAbandoned(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    if (!name.includes(".pack.tmp-")) continue;
    if ((await stat(join(dir, name))).mtimeMs < performance.timeOrigin) await rm(join(dir, name), { force: true });
  }
}

/** Write `blobs` as the pack, whole or not at all. */
export async function writeOpsBlobPack(path: string, blobs: ReadonlyMap<string, { text: string }>): Promise<void> {
  try {
    const parts = [...blobs].map(([blobSha, { text }]) => ({ blobSha, bytes: Buffer.from(text, "utf8") }));
    const header = Buffer.from(JSON.stringify(parts.map(({ blobSha, bytes }) => [blobSha, bytes.length])), "utf8");
    const length = Buffer.from(String(header.length).padStart(LENGTH_DIGITS, "0"), "latin1");
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeAtomicAsync(path, Buffer.concat([length, header, ...parts.map(({ bytes }) => bytes)]), { mode: 0o600 });
    await removeAbandoned(dirname(path));
  } catch (error) {
    void error; // A pack that cannot be written costs the next process the single files, as before.
  }
}
