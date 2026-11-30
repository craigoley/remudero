import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";

export type FileStateCheck =
  | { kind: "absent"; path: string }
  | { kind: "line-count"; path: string; expected: number; line: string };

const LINE_COUNT = /^@line-count (0|[1-9]\d*) ([A-Za-z0-9_-]{1,5462})$/;
const FILE_STATE_PREFIX = /^@(?:file-absent|line-count)\b/;
const GIT_OPTIONS = { env: { GIT_LITERAL_PATHSPECS: "1" }, maxBuffer: 4 * 1024 * 1024, timeout: 5_000 };

export function isFileStatePattern(pattern: string): boolean {
  return FILE_STATE_PREFIX.test(pattern);
}

export function parseFileStateCheck(pattern: string, path: string): FileStateCheck | undefined {
  const components = path.split("/");
  if (components.some((part) => !/^[\w.@+-]+$/.test(part) || [".", "..", ".git"].includes(part.toLowerCase()))) return;
  if (pattern === "@file-absent") return { kind: "absent", path };
  const match = LINE_COUNT.exec(pattern);
  if (!match) return;
  const expected = Number(match[1]);
  const bytes = Buffer.from(match[2], "base64url");
  const line = bytes.toString("utf8");
  if (!Number.isSafeInteger(expected) || !line.trim() || /[\r\n\0\uFFFD]/.test(line)) return;
  if (Buffer.from(line, "utf8").toString("base64url") !== match[2]) return;
  return { kind: "line-count", path, expected, line };
}

export function fileStateProofText(check: FileStateCheck): string | undefined {
  const pattern = check.kind === "absent"
    ? "@file-absent"
    : `@line-count ${check.expected} ${Buffer.from(check.line, "utf8").toString("base64url")}`;
  return parseFileStateCheck(pattern, check.path) ? `grep: ${pattern} in ${check.path}` : undefined;
}

export function fileStateTreeArgs(path: string): string[] {
  return ["ls-tree", "-z", "--full-tree", "HEAD", "--", path];
}

function regularBlob(entry: string, path: string): string {
  const match = /^100(?:644|755) blob ((?:[a-f0-9]{40}|[a-f0-9]{64}))\t([^\0]+)\0$/.exec(entry);
  if (!match || match[2] !== path) throw new Error(`Expected a regular tracked file at ${path}`);
  return match[1];
}

export function fileLineCount(text: string, line: string): number {
  if (/[\0\uFFFD]/.test(text)) throw new Error("Line-count proof requires UTF-8 text");
  return text.split("\n").filter((value) => value.replace(/\r$/, "") === line).length;
}

export function readFileStateText(cwd: string, path: string): string {
  const entry = hostWorktreeGit(cwd, fileStateTreeArgs(path), GIT_OPTIONS);
  return hostWorktreeGit(cwd, ["cat-file", "blob", regularBlob(entry, path)], GIT_OPTIONS);
}

export function readRevertProofText(cwd: string, path: string): string | undefined {
  if (!parseFileStateCheck("@file-absent", path)) return;
  try {
    return readFileStateText(cwd, path);
  } catch {
    // Deliberate: an unreadable tracked file leaves this candidate unavailable. The selector can try other proofs.
    return undefined;
  }
}

export function executeFileStateCheck(check: FileStateCheck, cwd: string): "pass" | "fail" {
  if (check.kind === "absent") {
    return hostWorktreeGit(cwd, fileStateTreeArgs(check.path), GIT_OPTIONS) === "" ? "pass" : "fail";
  }
  const text = readFileStateText(cwd, check.path);
  return fileLineCount(text, check.line) === check.expected ? "pass" : "fail";
}

export async function executeFileStateCheckAsync(check: FileStateCheck, cwd: string): Promise<"pass" | "fail"> {
  const entry = await hostWorktreeGitAsync(cwd, fileStateTreeArgs(check.path), GIT_OPTIONS);
  if (check.kind === "absent") return entry === "" ? "pass" : "fail";
  const text = await hostWorktreeGitAsync(cwd, ["cat-file", "blob", regularBlob(entry, check.path)], GIT_OPTIONS);
  return fileLineCount(text, check.line) === check.expected ? "pass" : "fail";
}
