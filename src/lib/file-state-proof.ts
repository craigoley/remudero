import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";

export type FileStateCheck =
  | { kind: "absent"; path: string }
  | { kind: "line-count"; path: string; expected: number; line: string };

export const FILE_STATE_DIALECT = /^file state:\s*(.*)$/i;
const LINE_COUNT = /^line-count (0|[1-9]\d*) b([A-Za-z0-9_-]{0,5462})$/;
const GIT_OPTIONS = { env: { GIT_LITERAL_PATHSPECS: "1" }, maxBuffer: 4 * 1024 * 1024, timeout: 5_000 };

export function parseFileStateCheck(pattern: string, path: string): FileStateCheck | undefined {
  const components = path.split("/");
  if (components.some((part) => !/^[\w.@+-]+$/.test(part) || [".", "..", ".git"].includes(part.toLowerCase()))) return;
  if (pattern === "absent") return { kind: "absent", path };
  const match = LINE_COUNT.exec(pattern);
  if (!match) return;
  const expected = Number(match[1]);
  const bytes = Buffer.from(match[2], "base64url");
  const line = bytes.toString("utf8");
  if (!Number.isSafeInteger(expected) || /[\r\n\0\uFFFD]/.test(line)) return;
  if (Buffer.from(line, "utf8").toString("base64url") !== match[2]) return;
  return { kind: "line-count", path, expected, line };
}

export function fileStateProofText(check: FileStateCheck): string | undefined {
  const pattern = check.kind === "absent"
    ? "absent"
    : `line-count ${check.expected} b${Buffer.from(check.line, "utf8").toString("base64url")}`;
  return parseFileStateCheck(pattern, check.path) ? `file state: ${pattern} in ${check.path}` : undefined;
}

function fileStateTreeArgs(path: string): string[] {
  return ["ls-tree", "-z", "--full-tree", "HEAD", "--", path];
}

function regularBlob(entry: string, path: string): string {
  const match = /^100(?:644|755) blob ((?:[a-f0-9]{40}|[a-f0-9]{64}))\t([^\0]+)\0$/.exec(entry);
  if (!match || match[2] !== path) throw new Error(`Expected a regular tracked file at ${path}`);
  return match[1];
}

export function fileLineCount(text: string, line: string): number {
  if (/[\0\uFFFD]/.test(text)) throw new Error("Line-count proof requires UTF-8 text");
  if (text === "") return 0;
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines.filter((value) => value.replace(/\r$/, "") === line).length;
}

export async function readRevertProofText(cwd: string, path: string): Promise<string | undefined> {
  if (!parseFileStateCheck("absent", path)) return;
  try {
    const entry = await hostWorktreeGitAsync(cwd, fileStateTreeArgs(path), GIT_OPTIONS);
    return await hostWorktreeGitAsync(cwd, ["cat-file", "blob", regularBlob(entry, path)], GIT_OPTIONS);
  } catch {
    // Deliberate: an unreadable tracked file leaves this candidate unavailable. The selector can try other proofs.
    return undefined;
  }
}

/** Synchronous entry used by the standalone check-proof command. */
export function executeFileStateCheckCli(check: FileStateCheck, cwd: string): "pass" | "fail" {
  const entry = hostWorktreeGit(cwd, fileStateTreeArgs(check.path), GIT_OPTIONS);
  if (check.kind === "absent") return entry === "" ? "pass" : "fail";
  const text = hostWorktreeGit(cwd, ["cat-file", "blob", regularBlob(entry, check.path)], GIT_OPTIONS);
  return fileLineCount(text, check.line) === check.expected ? "pass" : "fail";
}

export async function executeFileStateCheckAsync(check: FileStateCheck, cwd: string): Promise<"pass" | "fail"> {
  const entry = await hostWorktreeGitAsync(cwd, fileStateTreeArgs(check.path), GIT_OPTIONS);
  if (check.kind === "absent") return entry === "" ? "pass" : "fail";
  const text = await hostWorktreeGitAsync(cwd, ["cat-file", "blob", regularBlob(entry, check.path)], GIT_OPTIONS);
  return fileLineCount(text, check.line) === check.expected ? "pass" : "fail";
}
