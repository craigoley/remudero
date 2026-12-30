import { spawnSync } from "node:child_process";

/** One commit on main, with the paths it changed. */
export interface MainCommit {
  sha: string;
  at: string;
  subject: string;
  files: string[];
}

/** Main's history since `sinceIso`, read once. `origin/main` when the checkout has it, else HEAD. A
 *  failed read throws: an unreadable history must fail the pass, never read as a quiet main. */
export function readMainHistory(repoRoot: string, sinceIso: string): MainCommit[] {
  const git = (args: string[]) => spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const ref = git(["rev-parse", "--verify", "--quiet", "origin/main"]).status === 0 ? "origin/main" : "HEAD";
  const out = git(["log", ref, `--since=${sinceIso}`, "--format=%x01%H%x09%cI%x09%s", "--name-only"]);
  if (out.status !== 0) throw new Error(`main history: git log ${ref} failed: ${String(out.stderr).trim()}`);
  const commits: MainCommit[] = [];
  for (const chunk of String(out.stdout).split("\u0001")) {
    const lines = chunk.split("\n");
    const [sha, at, ...subject] = (lines[0] ?? "").split("\t");
    if (!sha || !at) continue;
    commits.push({ sha, at, subject: subject.join("\t"), files: lines.slice(1).map((l) => l.trim()).filter((l) => l !== "") });
  }
  return commits;
}

/**
 * The squash commit that merged pull request `pr` into `ref`, or undefined when there is none or a later commit's message
 * says it reverts it. A failed read throws, as {@link readMainHistory} does.
 */
export function standingPullRequestCommit(repoRoot: string, ref: string, pr: number): { sha: string; files: string[] } | undefined {
  const log = (...args: string[]): string => {
    const out = spawnSync("git", ["-C", repoRoot, "log", "-E", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (out.status !== 0) throw new Error(`main history: git log ${ref} for #${pr} failed: ${String(out.stderr).trim()}`);
    return out.stdout;
  };
  const merged = log(ref, `--grep=\\(#${pr}\\)$`, "--format=%x01%H%x09%s", "--name-only").split("\u0001").map((chunk) => chunk.split("\n"))
    .find(([head]) => head!.endsWith(`(#${pr})`));
  if (merged === undefined) return undefined;
  const sha = merged[0]!.split("\t")[0]!;
  if (log(`${sha}..${ref}`, "-i", `--grep=revert.*(${sha.slice(0, 12)}|#${pr}([^0-9]|$))`, "--format=%H").trim() !== "") return undefined;
  return { sha, files: merged.slice(1).filter((line) => line !== "") };
}
