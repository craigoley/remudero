import { appendLedger } from "./ledger.js";
import type { HeadRepositoryRefusal, LeftToPerson } from "./open-prs-rest.js";
import { readLedgerLines } from "./status.js";

/** W1-T18901: the ledger step for a pull request the fleet leaves open for a person. */
export const LEFT_TO_PERSON_STEP = "pr.left_to_person";

/** Heads this process has already found on the ledger or written, so a later pass reads no ledger for them. */
const recorded = new Set<string>();

/** Writes one {@link LEFT_TO_PERSON_STEP} row for each pull request head, however many passes or commands meet it. */
export function leftToPersonRecorder(ledgerPath: string, at: "listing" | "review" | "fix" | "dep-review"): LeftToPerson {
  return (pr, reason: HeadRepositoryRefusal) => {
    const key = [ledgerPath, pr.url, pr.headSha, reason].join("\0");
    if (recorded.has(key)) return;
    recorded.add(key);
    if (readLedgerLines(ledgerPath).some((row) => row.step === LEFT_TO_PERSON_STEP && row.pr_url === pr.url &&
      row.head_sha === pr.headSha && row.reason === reason)) return;
    appendLedger(ledgerPath, { run_id: `left-to-person-PR${pr.number}`, task_id: `PR-${pr.number}`, step: LEFT_TO_PERSON_STEP,
      pr_number: pr.number, pr_url: pr.url, head_sha: pr.headSha, reason, at });
  };
}
