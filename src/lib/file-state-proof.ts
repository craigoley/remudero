import { createHash } from "node:crypto";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";

export type FileStateCheck =
  | { kind: "absent"; path: string }
  | { kind: "blob"; path: string; oid: string }
  | { kind: "line-count"; path: string; expected: number; line: string }
  | { kind: "line-hash-count"; path: string; expected: number; digest: string };

export const FILE_STATE_DIALECT = /^file state:\s*(.*)$/i;
const LINE_COUNT = /^line-count (0|[1-9]\d*) (b[A-Za-z0-9_-]{0,5462}|h[a-f0-9]{64})$/;
const BLOB = /^blob ([a-f0-9]{40}|[a-f0-9]{64})$/;
const PLAIN_PATH = /^[\w.@+/-]+$/;
const ENCODED_PATH = /^encoded:([A-Za-z0-9_-]+)$/;
const GIT_OPTIONS = { env: { GIT_LITERAL_PATHSPECS: "1" }, maxBuffer: 4 * 1024 * 1024, timeout: 5_000 };

export function decodeFileStatePath(token: string): string | undefined {
  if (PLAIN_PATH.test(token)) return token;
  const match = ENCODED_PATH.exec(token);
  if (!match) return;
  const path = Buffer.from(match[1], "base64url").toString("utf8");
  return Buffer.from(path, "utf8").toString("base64url") === match[1] ? path : undefined;
}

export function parseFileStateCheck(pattern: string, path: string): FileStateCheck | undefined {
  if (path.includes("\0")) return;
  if (process.platform === "win32" && (path.includes("\\") || /^[a-z]:/i.test(path))) return;
  const components = path.split("/");
  if (components.some((part) => part === "" || [".", "..", ".git"].includes(part.toLowerCase()))) return;
  if (pattern === "absent") return { kind: "absent", path };
  const blob = BLOB.exec(pattern);
  if (blob) return { kind: "blob", path, oid: blob[1] };
  const match = LINE_COUNT.exec(pattern);
  if (!match) return;
  const expected = Number(match[1]);
  if (!Number.isSafeInteger(expected)) return;
  const payload = match[2].slice(1);
  if (match[2].startsWith("h")) return { kind: "line-hash-count", path, expected, digest: payload };
  const bytes = Buffer.from(payload, "base64url");
  const line = bytes.toString("utf8");
  if (/[\r\n\0\uFFFD]/.test(line) || Buffer.from(line, "utf8").toString("base64url") !== payload) return;
  return { kind: "line-count", path, expected, line };
}

export function fileStateProofText(check: FileStateCheck): string | undefined {
  let pattern: string;
  switch (check.kind) {
    case "absent": pattern = "absent"; break;
    case "blob": pattern = `blob ${check.oid}`; break;
    case "line-hash-count": pattern = `line-count ${check.expected} h${check.digest}`; break;
    case "line-count": {
      if (/[\r\n\0\uFFFD]/.test(check.line)) return;
      const bytes = Buffer.from(check.line, "utf8");
      pattern = `line-count ${check.expected} ${bytes.length > 4096 ? `h${lineDigest(check.line)}` : `b${bytes.toString("base64url")}`}`;
      break;
    }
  }
  if (!parseFileStateCheck(pattern, check.path)) return;
  const pathToken = PLAIN_PATH.test(check.path) ? check.path : `encoded:${Buffer.from(check.path, "utf8").toString("base64url")}`;
  return `file state: ${pattern} in ${pathToken}`;
}

function fileStateTreeArgs(path: string): string[] {
  return ["ls-tree", "-z", "--full-tree", "HEAD", "--", path];
}

function regularBlob(entry: string, path: string): string | undefined {
  const match = /^100(?:644|755) blob ((?:[a-f0-9]{40}|[a-f0-9]{64}))\t([^\0]+)\0$/.exec(entry);
  return match && match[2] === path ? match[1] : undefined;
}

function lineDigest(line: string): string {
  return createHash("sha256").update(line, "utf8").digest("hex");
}

export function fileLineCount(text: string, line: string, digest?: string): number {
  if (/[\0\uFFFD]/.test(text)) throw new Error("Line-count proof requires UTF-8 text");
  if (text === "") return 0;
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines.filter((value) => {
    const physicalLine = value.replace(/\r$/, "");
    return digest === undefined ? physicalLine === line : lineDigest(physicalLine) === digest;
  }).length;
}

export async function readRevertProofText(cwd: string, path: string): Promise<string | undefined> {
  if (!parseFileStateCheck("absent", path)) return;
  try {
    const entry = await hostWorktreeGitAsync(cwd, fileStateTreeArgs(path), GIT_OPTIONS);
    const oid = regularBlob(entry, path);
    return oid === undefined ? undefined : await hostWorktreeGitAsync(cwd, ["cat-file", "blob", oid], GIT_OPTIONS);
  } catch {
    // Deliberate: an unreadable tracked file leaves this candidate unavailable. The selector can try other proofs.
    return undefined;
  }
}

/** Raw diff entries retain the post-revert blob even when the textual diff or the blob is too large to read. */
export async function readRevertTreeChecks(cwd: string): Promise<FileStateCheck[]> {
  let diff: string;
  try {
    diff = await hostWorktreeGitAsync(cwd, ["diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "-z", "origin/main...HEAD"], GIT_OPTIONS);
  } catch {
    // Deliberate: without raw diff metadata, an object-identity fallback cannot be generated. Other candidates can run.
    return [];
  }
  const entries = diff.split("\0");
  const checks: FileStateCheck[] = [];
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const path = entries[index + 1];
    const row = /^:\d{6} (\d{6}) [a-f0-9]+ ([a-f0-9]+) ([AMDT])$/.exec(entries[index]);
    if (!row) continue;
    if (row[3] === "D") checks.push({ kind: "absent", path });
    else if (row[1] === "100644" || row[1] === "100755") checks.push({ kind: "blob", path, oid: row[2] });
  }
  return checks;
}

function matchingLines(check: Extract<FileStateCheck, { expected: number }>, text: string): number {
  return check.kind === "line-count" ? fileLineCount(text, check.line) : fileLineCount(text, "", check.digest);
}

/** Synchronous entry used by the standalone check-proof command. */
export function executeFileStateCheckCli(check: FileStateCheck, cwd: string): "pass" | "fail" {
  const entry = hostWorktreeGit(cwd, fileStateTreeArgs(check.path), GIT_OPTIONS);
  if (check.kind === "absent") return entry === "" ? "pass" : "fail";
  const oid = regularBlob(entry, check.path);
  if (check.kind === "blob") return oid === check.oid ? "pass" : "fail";
  if (oid === undefined) throw new Error(`Expected a regular tracked file at ${check.path}`);
  const text = hostWorktreeGit(cwd, ["cat-file", "blob", oid], GIT_OPTIONS);
  return matchingLines(check, text) === check.expected ? "pass" : "fail";
}

export async function executeFileStateCheckAsync(check: FileStateCheck, cwd: string): Promise<"pass" | "fail"> {
  const entry = await hostWorktreeGitAsync(cwd, fileStateTreeArgs(check.path), GIT_OPTIONS);
  if (check.kind === "absent") return entry === "" ? "pass" : "fail";
  const oid = regularBlob(entry, check.path);
  if (check.kind === "blob") return oid === check.oid ? "pass" : "fail";
  if (oid === undefined) throw new Error(`Expected a regular tracked file at ${check.path}`);
  const text = await hostWorktreeGitAsync(cwd, ["cat-file", "blob", oid], GIT_OPTIONS);
  return matchingLines(check, text) === check.expected ? "pass" : "fail";
}
