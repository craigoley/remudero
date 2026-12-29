import { parseArgs } from "node:util";
import { systemClock, type Clock } from "./clock.js";
import { appendLedger, type LedgerActor } from "./ledger.js";
import { latestManualCompletion, readLedgerLines, type DeriveDeps, type GitHub } from "./status.js";

export const REBUILD_CREDIT_SYNTAX = "rmd rebuild-credit <original-id> --pr <url> --by <actor>";

interface RebuildCreditOutcome {
  code: 0 | 1 | 2;
  out: string;
  error: string;
}

function refusal(code: 1 | 2, reason: string): RebuildCreditOutcome {
  return {
    code,
    out: "",
    error: `rmd rebuild-credit: ${reason}${code === 2 ? `\nUsage: ${REBUILD_CREDIT_SYNTAX}` : ""}`,
  };
}

export function rebuildCreditOutcome(argv: readonly string[], deps: Pick<DeriveDeps, "ledgerPath"> & {
  repository: () => { owner: string; repo: string };
  github: (owner: string, repo: string) => Pick<GitHub, "prByRef" | "prBody">;
  clock?: Pick<Clock, "iso">;
  appendLedger?: typeof appendLedger;
}): RebuildCreditOutcome {
  let args;
  try {
    args = parseArgs({
      args: [...argv],
      options: { pr: { type: "string" }, by: { type: "string" } },
      allowPositionals: true,
    });
  } catch (error) {
    const reason = (error as Error).message;
    return refusal(2, reason);
  }
  const [original] = args.positionals;
  const { pr: prUrl, by } = args.values;
  if (args.positionals.length !== 1 || !original || !/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/.test(original) || prUrl === undefined || by === undefined) {
    return refusal(2, "an original task id, --pr and --by are required");
  }
  const actor = by.trim();
  if (actor === "") return refusal(1, "--by must name a non-empty actor");

  const url = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/.exec(prUrl);
  const prNumber = Number(url?.[2]);
  if (!url || !Number.isSafeInteger(prNumber)) return refusal(1, "--pr must be a canonical GitHub pull request URL");

  const { owner, repo } = deps.repository();
  const slug = `${owner}/${repo}`;
  if (url[1]!.toLowerCase() !== slug.toLowerCase()) return refusal(1, `--pr must belong to ${slug}`);
  const github = deps.github(owner, repo);
  const pr = github.prByRef(prUrl);
  if (pr === null) return refusal(1, `could not read the pull request at ${prUrl}`);
  // REST resolves refs by number in the gateway's repo. Confirm the identity it returned, too.
  if (pr.number !== prNumber || pr.url?.toLowerCase() !== prUrl.toLowerCase()) {
    return refusal(1, `GitHub returned a different pull request for ${prUrl}`);
  }
  if (pr.state !== "MERGED") return refusal(1, `pull request ${prUrl} is ${pr.state}; it must be MERGED`);
  const body = github.prBody(prUrl);
  if (body === undefined) return refusal(1, `could not read the pull request body at ${prUrl}`);
  if (!body.split(/\r?\n/).includes(`rebuilds ${original}`)) {
    return refusal(1, `the pull request body must contain the line 'rebuilds ${original}'`);
  }

  const rebuiltBy = /^Remudero-Task:[ \t]*([A-Za-z0-9-]+)[ \t]*$/m.exec(body)?.[1];
  const ts = (deps.clock ?? systemClock).iso();
  const row = {
    run_id: "rebuild-credit",
    task_id: original,
    step: "manual.completed",
    actor,
    ts,
    pr_url: prUrl,
    ...(rebuiltBy === undefined ? {} : { rebuilt_by: rebuiltBy }),
    reason: `Merged pull request body names 'rebuilds ${original}'`,
  };
  const fields = Object.entries(row);
  const countIdentical = (lines: readonly Record<string, unknown>[]) =>
    lines.filter((line) => fields.every(([key, value]) => line?.[key] === value) && line.rebuilt_by === rebuiltBy).length;

  try {
    const path = deps.ledgerPath;
    // ledger-read-intent: live — verify a new append, even if an identical assertion already exists.
    const before = countIdentical(readLedgerLines(path));
    // The appender's actor option controls the stored field. This step's existing schema uses
    // that field for the asserting person's name, through the same channel as the process actor.
    (deps.appendLedger ?? appendLedger)(path, row, { actor: () => actor as LedgerActor });
    const lines = readLedgerLines(path); // ledger-read-intent: live
    const latest = latestManualCompletion(lines, original);
    if (latest?.actor !== actor || latest.ts !== ts || latest.prUrl !== prUrl || countIdentical(lines) <= before) {
      return refusal(1, `the appended manual completion for ${original} could not be read back`);
    }
  } catch (error) {
    const reason = `could not append or verify the ledger row for ${original}: ${String(error)}`;
    return refusal(1, reason);
  }
  return { code: 0, out: `Recorded rebuild credit for ${original} from ${prUrl}`, error: "" };
}
