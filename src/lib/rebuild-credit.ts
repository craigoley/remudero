import { parseArgs } from "node:util";
import { systemClock, type Clock } from "./clock.js";
import { appendLedger, type LedgerActor } from "./ledger.js";
import { latestManualCompletion, readLedgerLines, type DeriveDeps, type GitHub } from "./status.js";
import { extractTaskTrailerId } from "./untasked-review.js";

interface RebuildCreditOutcome {
  code: 0 | 1 | 2;
  out: string;
  error: string;
}

function refuse(reason: string): RebuildCreditOutcome {
  return { code: 1, out: "", error: `rmd rebuild-credit: ${reason}` };
}

function usageError(reason: string): RebuildCreditOutcome {
  return {
    code: 2,
    out: "",
    error: `rmd rebuild-credit: ${reason}\nUsage: rmd rebuild-credit <original-id> --pr <url> --by <actor>`,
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
      allowPositionals: true,
      options: { pr: { type: "string" }, by: { type: "string" } },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return usageError(reason);
  }

  const [original] = args.positionals;
  const { pr: prUrl, by } = args.values;
  if (args.positionals.length !== 1 || !original || !/^\S+$/.test(original) || prUrl === undefined || by === undefined) {
    return usageError("an original task id, --pr and --by are required");
  }
  const actor = by.trim();
  if (!actor) return refuse("--by must name a non-empty actor");

  const target = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(prUrl);
  const prNumber = Number(target?.[2]);
  if (!target || !Number.isSafeInteger(prNumber)) return refuse("--pr must be a canonical GitHub pull request URL");

  let action = `verify pull request ${prUrl}`;
  try {
    const { owner, repo } = deps.repository();
    const slug = `${owner}/${repo}`;
    if (target[1]!.toLowerCase() !== slug.toLowerCase()) return refuse(`--pr must belong to ${slug}`);

    const github = deps.github(owner, repo);
    const pr = github.prByRef(prUrl);
    if (!pr) return refuse(`could not read pull request ${prUrl}`);
    if (pr.number !== prNumber || pr.url.toLowerCase() !== prUrl.toLowerCase()) {
      return refuse(`GitHub returned a different pull request for ${prUrl}`);
    }
    if (pr.state !== "MERGED") return refuse(`pull request ${prUrl} is ${pr.state}. It must be MERGED`);

    const body = github.prBody(prUrl);
    if (body === undefined) return refuse(`could not read the body of pull request ${prUrl}`);
    const rebuildLine = `rebuilds ${original}`;
    if (!body.split(/\r?\n/).includes(rebuildLine)) {
      return refuse(`the pull request body must contain the line '${rebuildLine}'`);
    }

    action = `append or verify the ledger row for ${original}`;
    const rebuiltBy = extractTaskTrailerId(body);
    const ts = (deps.clock ?? systemClock).iso();
    const row = {
      run_id: "rebuild-credit",
      task_id: original,
      step: "manual.completed",
      actor,
      ts,
      pr_url: prUrl,
      ...(rebuiltBy === undefined ? {} : { rebuilt_by: rebuiltBy }),
      reason: `Merged pull request body names '${rebuildLine}'`,
    };
    const fields = Object.entries(row);
    const countMatching = (lines: readonly Record<string, unknown>[]) => lines.filter(
      (line) => fields.every(([key, value]) => line[key] === value) && line.rebuilt_by === rebuiltBy,
    ).length;

    const path = deps.ledgerPath;
    const before = countMatching(readLedgerLines(path)); // ledger-read-intent: live
    // The manual completion reader uses actor for the name of the person making the assertion.
    (deps.appendLedger ?? appendLedger)(path, row, { actor: () => actor as LedgerActor });
    const lines = readLedgerLines(path); // ledger-read-intent: live
    const latest = latestManualCompletion(lines, original);
    if (latest?.actor !== actor || latest.ts !== ts || latest.prUrl !== prUrl || countMatching(lines) <= before) {
      return refuse(`could not read back the appended manual completion for ${original}`);
    }
    return { code: 0, out: `Recorded rebuild credit for ${original} from ${prUrl}`, error: "" };
  } catch (error) {
    const reason = `could not ${action}: ${String(error)}`;
    return refuse(reason);
  }
}
