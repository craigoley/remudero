import { ghJsonAsync } from "./github-transport.js";

/**
 * W1-T307: fetch a PR's CURRENT changeset (file paths only) via gh, the same "what did this PR actually touch" fact
 * `bodyContradictsDiff` otherwise learns from a parsed `git diff`, read live because the fix rung calls this mid-strike.
 * The reader is injectable so a unit test drives the logic without a subprocess. It lives in its own module so a suite
 * can test it without importing src/run-task.ts, which re-exports it for its existing callers.
 */
export async function fetchPrDiffFilesViaGh(prUrl: string, gh: (args: string[]) => unknown = ghJsonAsync): Promise<string[]> {
  // Awaited, so the daemon loop keeps turning while GitHub answers: the synchronous reader held it for its spawn and cadence sleep.
  const view = await gh(["pr", "view", prUrl, "--json", "files"]) as { files?: { path: string }[] };
  return (view.files ?? []).map((f) => f.path);
}
