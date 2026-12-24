import { existsSync } from "node:fs";
import { join } from "node:path";

/** One entry of `git status --porcelain -z`: its two status letters, its path, and a rename's or copy's source path. */
export interface PorcelainStatusEntry { code: string; path: string; source?: string }

/** Reads `git status --porcelain -z`. A rename or copy is written `XY new\0old\0`: the old path is a record of its own with
 *  no status letters, so slicing three characters off it names a path that does not exist (2026-12-23: `t/review/...`). */
export function porcelainStatusEntries(raw: string): PorcelainStatusEntry[] {
  const records = raw.split("\0");
  const entries: PorcelainStatusEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.length < 4) continue; // "XY " and at least one character of path
    const code = record.slice(0, 2);
    const source = /[RC]/.test(code) ? records[++i] : undefined;
    entries.push({ code, path: record.slice(3), ...(source ? { source } : {}) });
  }
  return entries;
}

/** Every path the status says changed. A rename changes its old path too (it is deleted); a copy leaves its source as it was. */
export function porcelainChangedPaths(raw: string): string[] {
  return [...new Set(porcelainStatusEntries(raw).flatMap(({ code, path, source }) =>
    source !== undefined && code.includes("R") ? [path, source] : [path]))];
}

/** The deletions already in the index with no file on disk: a staged `D`, and the old path of a staged rename. `git add`
 *  matches nothing there and fails, and the index already commits them. */
export function stagedDeletionPaths(raw: string, dir: string): Set<string> {
  return new Set(porcelainStatusEntries(raw)
    .flatMap(({ code, path, source }) => code === "D " ? [path] : code[0] === "R" && source !== undefined ? [source] : [])
    .filter((path) => !existsSync(join(dir, path))));
}
