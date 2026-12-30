import type { PreopenGateResult } from "./preopen-gate.js";
import { scanAddedLinesForCredentials, type RiskJudgeChangeView } from "./risk-judge.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

type Gate = (worktreePath: string, signal?: AbortSignal) => Promise<PreopenGateResult>;
type CredentialGateResult = PreopenGateResult & {
  credentialCheck?: {
    base_result: PreopenGateResult["kind"];
    base_reason?: string;
    places: string[];
    unread_files?: number;
    cut?: boolean;
    unread?: string;
  };
};

/** Read the committed tree the gate and the next push judge, without diff headers becoming added lines. */
export async function readAddedCredentialChange(worktreePath: string): Promise<RiskJudgeChangeView> {
  const git = (args: string[]) => hostWorktreeGitAsync(worktreePath, args, { maxBuffer: 64 * 1024 * 1024 });
  const base = (await git(["merge-base", "origin/main", "HEAD"])).trim();
  const entries = (await git(["diff", "--no-renames", "--numstat", "-z", base, "HEAD"])).split("\0").filter(Boolean);
  const files: RiskJudgeChangeView["files"] = [];
  for (const entry of entries) {
    const [added, removed, ...name] = entry.split("\t");
    const path = name.join("\t");
    if (added === "-") {
      files.push({ path, additions: 1, deletions: 0 });
      continue;
    }
    const diff = await git(["diff", "--no-renames", "--unified=0", base, "HEAD", "--", `:(literal)${path}`]);
    const start = diff.search(/^@@ /m);
    files.push({ path, additions: Number(added), deletions: Number(removed), patch: start < 0 ? "" : diff.slice(start) });
  }
  return { files, truncated: false };
}

export function withAddedCredentialCheck(
  baseGate: Gate,
  readChange: (worktreePath: string) => RiskJudgeChangeView | Promise<RiskJudgeChangeView> = readAddedCredentialChange,
): (worktreePath: string, signal?: AbortSignal) => Promise<CredentialGateResult> {
  return async (worktreePath, signal) => {
    const base = await baseGate(worktreePath, signal);
    const baseFields = { base_result: base.kind, ...("reason" in base ? { base_reason: base.reason } : {}) };
    let scan: ReturnType<typeof scanAddedLinesForCredentials>;
    try {
      scan = scanAddedLinesForCredentials(await readChange(worktreePath));
    } catch (error) {
      // Keep the read failure visible without copying a command's output or a credential into the row.
      return { ...base, credentialCheck: { ...baseFields, places: [], unread: error instanceof Error ? error.name : typeof error } };
    }
    if (scan.places.length === 0 && scan.unread === 0 && !scan.cut) return base;
    const credentialCheck = { ...baseFields, places: scan.places, unread_files: scan.unread, cut: scan.cut };
    if (scan.places.length === 0) return { ...base, credentialCheck };
    const step = `added-credential: ${scan.places.join(", ")}. ` +
      "Only when this change itself shows the value is made up (a literal you wrote for a test), write it so it no longer has a credential's shape. " +
      "If it came from a file, the environment or a command's output, or you cannot tell its origin, leave it as it is and say so.";
    return { ...base, kind: "fail", failedSteps: [...(base.kind === "fail" ? base.failedSteps : []), step], credentialCheck };
  };
}
