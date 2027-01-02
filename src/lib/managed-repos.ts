import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { readFileIfExists } from "./fs-race-safe.js";
import { parseOverlayHome } from "./overlay-home.js";

/**
 * `.remudero/managed-repos.json` — the MANAGED repo set (MASTER-PLAN §5D, W1-T57).
 *
 * `rmd ops` (W1-T55, lib/ops.ts) explicitly deferred a multi-repo "managed repo set" — v0 only
 * ever scoped to the current repo, resolved by the caller. Issues intake (W1-T57) is the task
 * that introduces it: a small, git-tracked, diffable list of `owner/repo` strings the harness
 * polls for open issues. Empty/missing is a SAFE DEFAULT — nothing is managed until an operator
 * explicitly opts a repo in (consistent with G-6: remudero's OWN public repo stays off the
 * issues-intake lane until WS-4; this file simply never lists it until that call is made).
 *
 * One dedicated file, not a key folded into `settings/worker.json` (which is a sandbox/worker
 * execution config, an unrelated concern) — matches this repo's convention of one file per
 * concern (`.remudero/skills/*.yaml`, `.remudero/mounts.yaml`, `.remudero/principles.yaml`).
 */

export class ManagedReposError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManagedReposError";
  }
}

export interface ManagedRepo {
  owner: string;
  repo: string;
}

export function managedReposPath(root: string): string {
  return join(root, ".remudero", "managed-repos.json");
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Load + validate `.remudero/managed-repos.json` — `{"repos": ["owner/repo", ...]}`. Missing
 * core file -> `[]` (nothing managed yet). A declared overlay uses the host's local checkout;
 * an unreadable pointer or present-but-unreadable overlay refuses with ManagedReposError, never an empty list. A present
 * but malformed file FAILS LOUD (Standing rule: validate before any read consumer trusts it)
 * rather than silently skipping bad entries.
 */
export function loadManagedRepos(root: string): ManagedRepo[] {
  return loadManagedReposWithSource(root).repos;
}

/** Return the source of the same validated list that the ordinary loader returns. */
export function loadManagedReposWithSource(root: string): { repos: ManagedRepo[]; source: "overlay" | "core" | "none" } {
  let path = managedReposPath(root);
  let overlay = false;
  let overlayText: string | undefined;
  try {
    const pointer = readFileIfExists(join(root, ".remudero", "overlay-home.json"));
    if (pointer !== undefined) {
      const home = parseOverlayHome(pointer);
      if (home.paths.includes(".remudero/managed-repos.json")) {
        overlay = true;
        if (home.repo.split("/").some(part => /^\.+$/.test(part))) {
          throw new Error("overlay repository cannot name a parent directory");
        }
        // The daemon provisions named plan repositories at <config.root>/repos/<name>.
        path = managedReposPath(join(loadConfig().root, "repos", home.repo.split("/")[1]!));
        // Most hosts, including CI, do not check out the overlay repository. An absent
        // checkout/file means the overlay copy is unavailable, so preserve the core list.
        // readFileIfExists only converts ENOENT; other read failures remain refusals.
        const overlayContents = readFileIfExists(path);
        if (overlayContents === undefined) {
          overlay = false;
          path = managedReposPath(root);
        } else {
          // Keep the read contents to avoid reopening the overlay after checking it.
          overlayText = overlayContents;
        }
      }
    }
  } catch (error) {
    if (!overlay && (error as NodeJS.ErrnoException).code === "ENOTDIR") return { repos: [], source: "none" };
    throw new ManagedReposError(`${overlay ? "overlay_managed_repos_unreadable" : "overlay_pointer_unreadable"}: ${String(error)}`);
  }
  if (!overlay && !existsSync(path)) return { repos: [], source: "none" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(overlayText ?? readFileSync(path, "utf8"));
  } catch (err) {
    if (overlay) throw new ManagedReposError(`overlay_managed_repos_unreadable: ${String(err)}`);
    throw new ManagedReposError(`.remudero/managed-repos.json is not valid JSON: ${String(err)}`);
  }
  if (!isObject(parsed) || !Array.isArray(parsed.repos)) {
    throw new ManagedReposError('.remudero/managed-repos.json must be shaped {"repos": ["owner/repo", ...]}');
  }

  const out: ManagedRepo[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.repos) {
    if (typeof entry !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(entry)) {
      throw new ManagedReposError(
        `.remudero/managed-repos.json: invalid repo entry ${JSON.stringify(entry)} — expected "owner/repo"`,
      );
    }
    if (seen.has(entry)) continue; // duplicate entries collapse silently — not a malformed-file error
    seen.add(entry);
    const [owner, repo] = entry.split("/");
    out.push({ owner, repo });
  }
  return { repos: out, source: overlay ? "overlay" : "core" };
}
