import { ghTextAsync } from "./github-transport.js";
import { prUrlKey } from "./ledger-carry.js";
import { contentRestArgs } from "./open-prs-rest.js";

/** BACKSTOP: the largest source file one read may return; the largest on main was 2.7 MB on 2026-12-20. */
const HEAD_FILE_MAX_BYTES = 16 * 1024 * 1024;

/** W1-T19178 — files of one pull request head as text, over GitHub: a checkout need not hold the head. A path the head does not
 *  hold (HTTP 404) is left out of the result; any other failure throws, so a missing answer never reads as a missing file. */
export function pullRequestHeadFiles(prUrl: string, headSha: string, read: typeof ghTextAsync = ghTextAsync): (paths: readonly string[]) => Promise<ReadonlyMap<string, string>> {
  const [owner, repo] = prUrlKey(prUrl)?.split(/[/#]/) ?? [];
  const seen = new Map<string, string | undefined>();
  return async (paths) => {
    if (owner === undefined || repo === undefined) throw new Error(`head files: cannot resolve owner/repo/number from ${JSON.stringify(prUrl)}`);
    for (const path of paths.filter((p) => !seen.has(p))) {
      const args = contentRestArgs(owner, repo, path, headSha);
      try {
        seen.set(path, await read([...args, "-H", "Accept: application/vnd.github.raw+json"], { maxBuffer: HEAD_FILE_MAX_BYTES }));
      } catch (error) {
        if (!/HTTP 404/.test(`${String((error as { stderr?: unknown })?.stderr ?? "")} ${String((error as Error)?.message ?? error)}`)) throw error;
        seen.set(path, undefined);
      }
    }
    return new Map(paths.flatMap((path) => (seen.get(path) === undefined ? [] : [[path, seen.get(path)!] as const])));
  };
}
