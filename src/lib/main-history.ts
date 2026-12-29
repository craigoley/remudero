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
