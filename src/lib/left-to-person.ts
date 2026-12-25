import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendLedger } from "./ledger.js";
import type { HeadRepositoryRefusal, LeftToPerson } from "./open-prs-rest.js";

/** W1-T18901: the ledger step for a pull request the fleet leaves open for a person. */
export const LEFT_TO_PERSON_STEP = "pr.left_to_person";

/** Writes one {@link LEFT_TO_PERSON_STEP} row for each pull request head, however many passes or commands meet it. A small
 *  file beside the ledger remembers the head, so the daemon loop reads no ledger here and a rotation repeats no row. */
export function leftToPersonRecorder(ledgerPath: string, at: "listing" | "review" | "fix" | "dep-review"): LeftToPerson {
  return (pr, reason: HeadRepositoryRefusal) => {
    const dir = join(dirname(ledgerPath), "left-to-person");
    const recorded = join(dir, createHash("sha256").update([pr.url, pr.headSha, reason].join("\0")).digest("hex"));
    if (existsSync(recorded)) return;
    // The row goes first: a write that stops between the two repeats a row and never loses one.
    appendLedger(ledgerPath, { run_id: `left-to-person-PR${pr.number}`, task_id: `PR-${pr.number}`, step: LEFT_TO_PERSON_STEP,
      pr_number: pr.number, pr_url: pr.url, head_sha: pr.headSha, reason, at });
    mkdirSync(dir, { recursive: true });
    writeFileSync(recorded, `${pr.url}\n`);
  };
}
