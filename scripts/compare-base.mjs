import { execFileSync, spawnSync } from "node:child_process";
import { tsImport } from "tsx/esm/api";

const { readWorktreeBase } = await tsImport("#src/lib/worker.js", import.meta.url);

try {
  const worktree = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
  const base = readWorktreeBase(worktree);
  if (!base || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) {
    throw new Error(`no valid recorded base at ${worktree}.base`);
  }

  const diff = spawnSync("git", [
    "--no-pager", "diff", "--patch", "--no-ext-diff", "--no-textconv",
    "refs/remotes/origin/main^{commit}", `${base}^{commit}`, "--",
  ], { cwd: worktree, stdio: ["ignore", "inherit", "inherit"] });
  if (diff.error) throw diff.error;
  process.exitCode = diff.status ?? 1;
} catch (error) {
  console.error(`compare-base: ${error.message}`);
  process.exitCode = 1;
}
