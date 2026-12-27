import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parse } from "yaml";
import { ghJsonAsync } from "./github-transport.js";
import { loadManagedRepos } from "./managed-repos.js";
import { claudeAliasLeadOf, loadMounts, mountsPath, validateMounts, type Mounts } from "./mounts.js";
import { writeAtomic } from "./fs-race-safe.js";

export interface RoutingTableCopyAlert {
  repository: string;
  key: string;
  differences: Array<{ capability: string; repositoryModel: string | null; coreModel: string }>;
}

export interface RoutingTableCopiesOptions {
  checkoutRoot: string;
  stateDir: string;
  readGithub?: (args: string[]) => Promise<unknown>;
  ledger?: (row: { step: string; [key: string]: unknown }) => void;
  alert?: (alert: RoutingTableCopyAlert) => string | null | Promise<string | null>;
}

function leads(mounts: Mounts): Record<string, string> {
  const result: Record<string, string> = {};
  const table = mounts.capabilities;
  for (const capability of Object.keys(table?.ladder ?? {}).sort()) {
    const claude = claudeAliasLeadOf(table, capability);
    if (claude) result[`claude.${capability}`] = claude;
    for (const effort of Object.keys(table?.codex[capability] ?? {}).sort()) {
      const model = table!.codex[capability][effort][0];
      if (model) result[`codex.${capability}.${effort}`] = model;
    }
  }
  return result;
}

export async function watchRoutingTableCopies(opts: RoutingTableCopiesOptions): Promise<void> {
  const core = leads(loadMounts(mountsPath(opts.checkoutRoot)));
  const statePath = join(opts.stateDir, "routing-table-copies.json");
  let delivered: Record<string, string> = {};
  try {
    const saved: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) delivered = saved as Record<string, string>;
  } catch (error) {
    // Without a readable delivery history, retry alerts rather than hiding a difference.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      opts.ledger?.({ step: "model.successor.refused", source: "routing-table-copies-history", reason: String(error) });
    }
  }
  for (const { owner, repo } of loadManagedRepos(opts.checkoutRoot)) {
    const repository = `${owner}/${repo}`;
    let file: { sha: string; content: string; encoding: string };
    try {
      // Omitting ref reads the repository's default branch, including repositories whose branch is not main.
      const read = opts.readGithub ?? ((args: string[]) => ghJsonAsync(args, undefined, undefined, { fresh: true }));
      const tablePath = relative(opts.checkoutRoot, mountsPath(opts.checkoutRoot)).split(sep).join("/");
      file = await read(["api", `repos/${repository}/contents/${tablePath}`]) as typeof file;
      if (!file || typeof file.sha !== "string" || typeof file.content !== "string" || file.encoding !== "base64") {
        throw new Error("GitHub returned no readable routing table blob");
      }
    } catch (error) {
      const diagnostic = (error as { stderr?: unknown })?.stderr;
      const reason = typeof diagnostic === "string" ? diagnostic : String(error);
      const absent = /\(HTTP 404\)|^HTTP 404(?:\s|$)/m.test(reason);
      opts.ledger?.({ step: "model.successor.read", source: "routing-table-copies", repository,
        status: absent ? "absent" : "unread", ...(absent ? {} : { reason }) });
      continue;
    }
    let own: Record<string, string>;
    try {
      own = leads(validateMounts(parse(Buffer.from(file.content, "base64").toString("utf8"))));
    } catch (error) {
      opts.ledger?.({ step: "model.successor.read", source: "routing-table-copies", repository, status: "rejected", reason: String(error) });
      continue;
    }
    const differences = Object.entries(core).flatMap(([capability, coreModel]) => !own[capability] || own[capability] === coreModel ? []
      : [{ capability, repositoryModel: own[capability] ?? null, coreModel }]);
    const key = createHash("sha256").update(JSON.stringify([repository, file.sha, core])).digest("hex");
    opts.ledger?.({ step: "model.successor.read", source: "routing-table-copies", repository,
      status: "measured", blob: file.sha, differences });
    if (differences.length === 0 || delivered[repository] === key || !opts.alert) continue;
    const url = await opts.alert({ repository, key, differences });
    if (url === null) continue;
    delivered[repository] = key;
    writeAtomic(statePath, JSON.stringify(delivered, null, 2) + "\n", { mode: 0o600 });
    opts.ledger?.({ step: "model.successor.alerted", source: "routing-table-copies", repository, key, issue_url: url });
  }
}
