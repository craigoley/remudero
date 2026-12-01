import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./tmp.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";

interface FileStatePath {
  path: string;
  /** Original Git path bytes represented as Latin-1 when the name cannot round-trip through UTF-8. */
  rawPath?: string;
}

export type FileStateCheck = FileStatePath & (
  | { kind: "absent" }
  | { kind: "entry"; mode: string; oid: string }
  | { kind: "byte-grep"; literal: string }
  | { kind: "line-count"; expected: number; line: string }
  | { kind: "line-hash-count"; expected: number; digest: string }
);

export const FILE_STATE_DIALECT = /^file state:\s*(.*)$/i;
const LINE_COUNT = /^line-count (0|[1-9]\d*) (b[A-Za-z0-9_-]{0,5462}|h[a-f0-9]{64})$/;
export const BYTE_GREP_DIALECT = /^byte grep:\s*(.*)$/i;
const BYTE_GREP = /^[A-Za-z0-9_-]{2,5462}$/;
const ENTRY = /^entry (100644|100755|120000|160000) ([a-f0-9]{40}|[a-f0-9]{64})$/;
const PLAIN_PATH = /^[\w.@+/-]+$/;
const ENCODED_PATH = /^encoded:([A-Za-z0-9_-]+)$/;
const GIT_OPTIONS = { env: { GIT_LITERAL_PATHSPECS: "1" }, maxBuffer: 4 * 1024 * 1024, timeout: 5_000 };
// Keep the text read bounded. A larger blob can still be verified by its Git entry.
const BLOB_OPTIONS = { ...GIT_OPTIONS, maxBuffer: 8 * 1024 * 1024 };
const TREE_OPTIONS = { ...GIT_OPTIONS, encoding: "latin1" as const, maxBuffer: 64 * 1024 * 1024 };

function fileStatePathFromBytes(rawPath: string): FileStatePath {
  const path = Buffer.from(rawPath, "latin1").toString("utf8");
  return Buffer.from(path, "utf8").toString("latin1") === rawPath ? { path } : { path, rawPath };
}

export function decodeFileStatePath(token: string): FileStatePath | undefined {
  if (PLAIN_PATH.test(token)) return { path: token };
  const match = ENCODED_PATH.exec(token);
  if (!match) return;
  const pathBytes = Buffer.from(match[1], "base64url");
  return pathBytes.toString("base64url") === match[1] ? fileStatePathFromBytes(pathBytes.toString("latin1")) : undefined;
}

export function parseFileStateCheck(pattern: string, target: FileStatePath): FileStateCheck | undefined {
  const path = target.rawPath ?? target.path;
  if (path.includes("\0")) return;
  if (process.platform === "win32" && (path.includes("\\") || /^[a-z]:/i.test(path))) return;
  const components = path.split("/");
  if (components.some((part) => part === "" || [".", "..", ".git"].includes(part.toLowerCase()))) return;
  const filePath = target.rawPath === undefined ? { path: target.path } : { path: target.path, rawPath: target.rawPath };
  if (pattern === "absent") return { kind: "absent", ...filePath };
  const entry = ENTRY.exec(pattern);
  if (entry) return { kind: "entry", ...filePath, mode: entry[1], oid: entry[2] };
  const match = LINE_COUNT.exec(pattern);
  if (!match) return;
  const expected = Number(match[1]);
  if (!Number.isSafeInteger(expected)) return;
  const payload = match[2].slice(1);
  if (match[2].startsWith("h")) return { kind: "line-hash-count", ...filePath, expected, digest: payload };
  const bytes = Buffer.from(payload, "base64url");
  const line = bytes.toString("utf8");
  if (/[\r\n\0\uFFFD]/.test(line) || Buffer.from(line, "utf8").toString("base64url") !== payload) return;
  return { kind: "line-count", ...filePath, expected, line };
}

/** The encoded grep argument is one literal byte pattern, never a user-supplied regex or argv. */
export function parseByteGrep(pattern: string, target: FileStatePath): FileStateCheck | undefined {
  if (!BYTE_GREP.test(pattern) || target.rawPath !== undefined || !parseFileStateCheck("absent", target)) return;
  const bytes = Buffer.from(pattern, "base64url");
  const literal = bytes.toString("latin1");
  if (/[\0\n]/.test(literal) || bytes.toString("base64url") !== pattern) return;
  return { kind: "byte-grep", ...target, literal };
}

export function byteGrepPattern(literal: string): string {
  return Buffer.from(literal.slice(0, 4096), "latin1").toString("base64url");
}

export function fileStateProofText(check: FileStateCheck): string | undefined {
  let pattern: string;
  switch (check.kind) {
    case "byte-grep": {
      const pattern = byteGrepPattern(check.literal);
      if (parseByteGrep(pattern, check)) return `byte grep: ${pattern} in ${check.path}`;
      return undefined;
    }
    case "absent": pattern = "absent"; break;
    case "entry": pattern = `entry ${check.mode} ${check.oid}`; break;
    case "line-hash-count": pattern = `line-count ${check.expected} h${check.digest}`; break;
    case "line-count": {
      if (/[\r\n\0\uFFFD]/.test(check.line)) return;
      const bytes = Buffer.from(check.line, "utf8");
      pattern = `line-count ${check.expected} ${bytes.length > 4096 ? `h${byteStringLineDigest(bytes.toString("latin1"))}` : `b${bytes.toString("base64url")}`}`;
      break;
    }
  }
  if (!parseFileStateCheck(pattern, check)) return;
  const pathToken = check.rawPath === undefined && PLAIN_PATH.test(check.path)
    ? check.path
    : `encoded:${Buffer.from(literalPathBytes(check), "latin1").toString("base64url")}`;
  return `file state: ${pattern} in ${pathToken}`;
}

function literalPathBytes(target: FileStatePath): string {
  return target.rawPath ?? Buffer.from(target.path, "utf8").toString("latin1");
}

function fileStateTreeArgs(target: FileStatePath): string[] {
  const args = ["ls-tree", "-z", "--full-tree"];
  if (target.rawPath === undefined) return [...args, "HEAD", "--", target.path];
  // Git accepts non-UTF-8 filenames. Node argv cannot carry their bytes; match a literal NUL-delimited Git row.
  return [...args, "-r", "-t", "HEAD"];
}

function matchingTreeEntry(tree: string, target: FileStatePath): { mode: string; oid: string } | undefined {
  const bytes = literalPathBytes(target);
  for (const row of tree.split("\0")) {
    const tab = row.indexOf("\t");
    if (tab < 0 || row.slice(tab + 1) !== bytes) continue;
    const entry = /^([0-7]{6}) (?:blob|tree|commit) ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(row.slice(0, tab));
    if (!entry) throw new Error("Git returned invalid tree metadata for the proof path");
    return { mode: entry[1], oid: entry[2] };
  }
  return undefined;
}

export function byteStringLineDigest(line: string): string {
  return createHash("sha256").update(line, "latin1").digest("hex");
}

function countPhysicalLines(text: string, matches: (line: string) => boolean): number {
  if (text === "") return 0;
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines.filter((line) => matches(line.replace(/\r$/, ""))).length;
}

export function fileLineCount(text: string, line: string): number {
  if (/[\0\uFFFD]/.test(text)) throw new Error("Line-count proof requires UTF-8 text");
  return countPhysicalLines(text, (value) => value === line);
}

export function byteStringLineCount(text: string, digest: string): number {
  return countPhysicalLines(text, (line) => byteStringLineDigest(line) === digest);
}

export async function readRevertProofText(cwd: string, path: string, encoding: "utf8" | "latin1" = "utf8"): Promise<string | undefined> {
  const target = { path };
  if (!parseFileStateCheck("absent", target)) return;
  try {
    const tree = await hostWorktreeGitAsync(cwd, fileStateTreeArgs(target), TREE_OPTIONS);
    const entry = matchingTreeEntry(tree, target);
    if (entry?.mode !== "100644" && entry?.mode !== "100755") return;
    return await hostWorktreeGitAsync(cwd, ["cat-file", "blob", entry.oid], { ...BLOB_OPTIONS, encoding });
  } catch {
    // Deliberate: an unreadable tracked file leaves this candidate unavailable. The selector can try other proofs.
    return undefined;
  }
}

/** Raw diff entries retain the original path bytes and the post-revert mode and object. */
export async function readRevertTreeChecks(cwd: string): Promise<FileStateCheck[]> {
  let diff: string;
  try {
    diff = await hostWorktreeGitAsync(cwd, ["diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "-z", "origin/main...HEAD"], TREE_OPTIONS);
  } catch {
    // Deliberate: without raw diff metadata, an object-identity fallback cannot be generated. Other candidates can run.
    return [];
  }
  const entries = diff.split("\0");
  const checks: FileStateCheck[] = [];
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const row = /^:\d{6} (\d{6}) [a-f0-9]+ ([a-f0-9]+) ([AMDT])$/.exec(entries[index]);
    if (!row) continue;
    const target = fileStatePathFromBytes(entries[index + 1]);
    const pattern = row[3] === "D" ? "absent" : `entry ${row[1]} ${row[2]}`;
    const check = parseFileStateCheck(pattern, target);
    if (check) checks.push(check);
  }
  return checks;
}

function matchingLines(check: Extract<FileStateCheck, { expected: number }>, text: string): number {
  return check.kind === "line-count" ? fileLineCount(text, check.line) : byteStringLineCount(text, check.digest);
}

export type TrackedGrep = { pattern: string; fixed: boolean };

function trackedGrepArgs(dir: string, grep: TrackedGrep, source: readonly string[]): string[] {
  const patternFile = join(dir, "pattern");
  writeFileSync(patternFile, Buffer.from(`${grep.pattern}\n`, grep.fixed ? "latin1" : "utf8"), { flag: "wx", mode: 0o600 });
  return ["grep", "--no-textconv", "-a", grep.fixed ? "-F" : "-G", "-q", "-f", patternFile, ...source];
}

function grepSource(check: FileStateCheck, entry: { mode: string; oid: string }): string[] {
  // The tracked entry is already verified. Grep the object itself so checkout encodings, filters,
  // symlink resolution, and uncommitted changes cannot change what it searches.
  return check.kind === "byte-grep" ? ["HEAD", "--", check.path] : [entry.oid];
}

function trackedGrepMiss(error: unknown): boolean {
  const exit = error as { status?: number; code?: number; stderr?: string | Buffer };
  // Git can use exit 1 for an unreadable blob too. Only a silent miss is evidence.
  const stderr = (exit.stderr ?? "").toString().trim();
  return (exit.status === 1 || exit.code === 1) && stderr === "";
}

const TRACKED_GREP_OPTIONS = { ...GIT_OPTIONS, env: { ...GIT_OPTIONS.env, LC_ALL: "C" } };

/** Synchronous entry used by the standalone check-proof command. */
export function executeFileStateCheckCli(check: FileStateCheck, cwd: string, requiredGrep?: TrackedGrep): "pass" | "fail" {
  const tree = hostWorktreeGit(cwd, fileStateTreeArgs(check), TREE_OPTIONS);
  const entry = matchingTreeEntry(tree, check);
  if (check.kind === "absent") return entry === undefined ? "pass" : "fail";
  if (check.kind === "entry") {
    if (entry?.mode !== check.mode || entry.oid !== check.oid) return "fail";
    if (!requiredGrep) return "pass";
  }
  const grep = check.kind === "byte-grep" ? { pattern: check.literal, fixed: true } : requiredGrep;
  if (grep) {
    if (entry?.mode !== "100644" && entry?.mode !== "100755" && !(check.kind === "entry" && entry?.mode === "120000")) return "fail";
    const dir = makeTempDir("proof-grep-bytes");
    try {
      hostWorktreeGit(cwd, trackedGrepArgs(dir, grep, grepSource(check, entry)), TRACKED_GREP_OPTIONS);
    } catch (error) {
      if (trackedGrepMiss(error)) return "fail";
      throw error;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (check.kind === "entry" || check.kind === "byte-grep") return "pass";
  if (entry?.mode !== "100644" && entry?.mode !== "100755") throw new Error(`Expected a regular tracked file at ${check.path}`);
  const encoding = check.kind === "line-hash-count" ? "latin1" : "utf8";
  const text = hostWorktreeGit(cwd, ["cat-file", "blob", entry.oid], { ...BLOB_OPTIONS, encoding });
  return matchingLines(check, text) === check.expected ? "pass" : "fail";
}

export async function executeFileStateCheckAsync(check: FileStateCheck, cwd: string, requiredGrep?: TrackedGrep): Promise<"pass" | "fail"> {
  const tree = await hostWorktreeGitAsync(cwd, fileStateTreeArgs(check), TREE_OPTIONS);
  const entry = matchingTreeEntry(tree, check);
  if (check.kind === "absent") return entry === undefined ? "pass" : "fail";
  if (check.kind === "entry") {
    if (entry?.mode !== check.mode || entry.oid !== check.oid) return "fail";
    if (!requiredGrep) return "pass";
  }
  const grep = check.kind === "byte-grep" ? { pattern: check.literal, fixed: true } : requiredGrep;
  if (grep) {
    if (entry?.mode !== "100644" && entry?.mode !== "100755" && !(check.kind === "entry" && entry?.mode === "120000")) return "fail";
    const dir = makeTempDir("proof-grep-bytes");
    try {
      await hostWorktreeGitAsync(cwd, trackedGrepArgs(dir, grep, grepSource(check, entry)), TRACKED_GREP_OPTIONS);
    } catch (error) {
      if (trackedGrepMiss(error)) return "fail";
      throw error;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (check.kind === "entry" || check.kind === "byte-grep") return "pass";
  if (entry?.mode !== "100644" && entry?.mode !== "100755") throw new Error(`Expected a regular tracked file at ${check.path}`);
  const encoding = check.kind === "line-hash-count" ? "latin1" : "utf8";
  const text = await hostWorktreeGitAsync(cwd, ["cat-file", "blob", entry.oid], { ...BLOB_OPTIONS, encoding });
  return matchingLines(check, text) === check.expected ? "pass" : "fail";
}
