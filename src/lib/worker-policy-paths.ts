import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { WorkerSettingsError } from "./settings.js";

/** The two real directories the committed worker policy's `~`-relative rules stand for. */
export interface WorkerPolicyAnchors {
  /** `config.root`, written `~/..` in settings/worker.json. */
  root: string;
  /** The home directory of the account the harness runs as, written `~/../..` there. */
  operatorHome: string;
}

/** A path holding one of these is read as a pattern or ends a `Tool(...)` rule early, so its rule would match nothing. */
const UNQUOTABLE = /[\r\n\0*?[\]{}()]/;

function anchored(entry: string, at: WorkerPolicyAnchors): string | undefined {
  if (entry.startsWith("~/../../")) return join(at.operatorHome, entry.slice("~/../../".length));
  if (entry.startsWith("~/../")) return join(at.root, entry.slice("~/../".length));
  return undefined;
}

/** The same target through its real location, for an anchor or a target that is reached through a symlink. */
function canonical(path: string): string {
  const glob = path.search(/\/[^/]*\*/);
  let prefix = glob === -1 ? path : path.slice(0, glob);
  let rest = path.slice(prefix.length);
  while (!existsSync(prefix) && dirname(prefix) !== prefix) {
    rest = prefix.slice(dirname(prefix).length) + rest;
    prefix = dirname(prefix);
  }
  return join(realpathSync(prefix), rest);
}

function spellings(entry: string, at: WorkerPolicyAnchors): string[] {
  const path = anchored(entry, at);
  return path === undefined ? [entry] : [...new Set([path, canonical(path)])];
}

/**
 * The worker policy with every rule that climbs out of `~` rewritten to the absolute path it stands for.
 *
 * The template keeps the portable spelling, because a public file carries no machine path; the spawn supplies the two
 * real directories.
 */
export function resolveWorkerPolicyPaths(policy: unknown, at: WorkerPolicyAnchors): Record<string, unknown> {
  if (UNQUOTABLE.test(at.root) || UNQUOTABLE.test(at.operatorHome)) {
    throw new WorkerSettingsError("worker policy: config.root or the operator home holds a character a path rule cannot carry");
  }
  const resolved = structuredClone(policy) as {
    permissions?: Record<string, unknown>;
    sandbox?: { filesystem?: Record<string, unknown> };
  };
  const rewrite = (section: Record<string, unknown> | undefined, each: (entry: string) => string[]): void => {
    for (const [key, list] of Object.entries(section ?? {})) {
      if (Array.isArray(list)) section![key] = [...new Set(list.flatMap((entry) => (typeof entry === "string" ? each(entry) : [entry])))];
    }
  };
  rewrite(resolved.sandbox?.filesystem, (entry) => spellings(entry, at));
  rewrite(resolved.permissions, (rule) => {
    const parts = /^(\w+)\((~\/\.\.\/.*)\)$/.exec(rule);
    // `//` is how a permission rule spells an absolute path; one slash is relative to the settings file.
    return parts === null ? [rule] : spellings(parts[2]!, at).map((path) => `${parts[1]}(/${path})`);
  });
  return resolved;
}
