import { appendLedger } from "./ledger.js";
// @ts-expect-error — shared plain ESM policy is outside tsconfig source roots.
import { CODEQL_SUMMARY_WORDING_UNRECOGNIZED } from "./code-scanning-merge-policy.mjs";

interface WordingPr {
  prNumber: number; prUrl: string; headSha: string; taskId?: string;
  securityMergePolicy?: { state: string; reason: string };
}
interface WordingObservation {
  headSha?: string;
  decision: { state: string; reason: string };
  observation?: { unrecognizedSummary?: { checkId: number } };
}
// runSweep copies the ledger for each pass, including when it requeues a PR whose head moved.
const readsByPass = new WeakMap<ReadonlyArray<Record<string, unknown>>, Set<number>>();

/** Diagnostic capture only: the existing disposition and permission guards still decide. */
export async function captureCodeqlSummaryWording<Pr extends WordingPr>(pr: Pr, lines: ReadonlyArray<Record<string, unknown>>,
  read: ((pr: Pr) => Promise<WordingObservation>) | undefined, ledgerPath: string, runId: string,
  appendLine: typeof appendLedger = appendLedger): Promise<void> {
  if (pr.securityMergePolicy?.state !== "unknown" ||
      pr.securityMergePolicy.reason !== CODEQL_SUMMARY_WORDING_UNRECOGNIZED || !read ||
      lines.some((line) => line.step === "security.codeql_summary_wording_captured" &&
        line.pr_number === pr.prNumber && line.head_sha === pr.headSha)) return;
  const reads = readsByPass.get(lines) ?? new Set<number>();
  if (reads.has(pr.prNumber)) return;
  reads.add(pr.prNumber);
  readsByPass.set(lines, reads);
  let observed: WordingObservation;
  try {
    observed = await read(pr);
  } catch (error) {
    // An unavailable diagnostic read leaves no receipt; retry next pass. No decision consumes this best-effort capture.
    return;
  }
  const receipt = observed.observation?.unrecognizedSummary;
  if (observed.headSha !== pr.headSha || receipt === undefined) return;
  appendLine(ledgerPath, {
    run_id: runId, task_id: pr.taskId ?? "SWEEP", pr_number: pr.prNumber, pr_url: pr.prUrl, head_sha: pr.headSha,
    step: "security.codeql_summary_wording_captured", check_id: receipt.checkId,
    decision: `${observed.decision.state}: ${observed.decision.reason}`, receipt,
  });
}
