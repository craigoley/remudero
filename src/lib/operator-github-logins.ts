/**
 * W1-T15280: the daemon's config.operatorGithubLogins, published for serve.
 * Production serve's loadConfig() reads its own auto-created default config (deploy/serve-container.sh mounts no
 * ~/.config/remudero), so it never sees the operator list the daemon is configured with. Both processes share the
 * daemon's state directory (the wake marker already relies on it), so the daemon writes the list there at boot and
 * serve reads it when its own config names none: `{"operatorGithubLogins": [...]}`, or `null` when the daemon has no
 * list. A missing, unreadable, null or malformed projection reads as "no list", which keeps the OWNER-only wake.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./fs-race-safe.js";

/** `<root>/state/OPERATOR_GITHUB_LOGINS`, beside the sweep wake marker. */
export function operatorGithubLoginsPath(root: string): string {
  return join(root, "state", "OPERATOR_GITHUB_LOGINS");
}

/** Atomically writes the daemon's list (null when unset); a failed write is logged and returns false, never throws,
 *  since a lost projection only delays the operator's wake to the next poll. */
export function publishOperatorGithubLogins(
  root: string,
  logins: readonly string[] | undefined,
  log: (step: string, extra?: Record<string, unknown>) => void = () => {},
): boolean {
  const content = `${JSON.stringify({ operatorGithubLogins: logins === undefined ? null : [...logins] })}\n`;
  try {
    return writeAtomic(operatorGithubLoginsPath(root), content, { tmpTag: "publish" });
  } catch (error) {
    log("daemon.operator_github_logins_publish_failed", { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** The published list, or undefined when the file is missing, unreadable, null, or not a non-empty list of non-empty
 *  strings (config.ts refuses an empty list, so one here is not the daemon's). Never throws. */
export function readOperatorGithubLogins(root: string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(operatorGithubLoginsPath(root), "utf8"));
  } catch {
    return undefined; // missing or unreadable or not JSON: no list, so only OWNER wakes
  }
  const logins = typeof parsed === "object" && parsed !== null ? (parsed as { operatorGithubLogins?: unknown }).operatorGithubLogins : undefined;
  if (!Array.isArray(logins) || logins.length === 0) return undefined;
  return logins.every((login) => typeof login === "string" && login !== "") ? (logins as string[]) : undefined;
}
