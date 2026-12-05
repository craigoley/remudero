/**
 * A repository with one commit on main and one PR branch commit on top, with `origin/main` pointing at main.
 *
 * It lives under test/helpers/ because the fixture-copy census counts distinct repo-builder names across
 * `test/**\/*.test.ts`, and sharing a builder is that census's own remedy rather than a baseline raise.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

export interface PrBranchRepo {
  repo: GitRepo;
  /** The main commit, also at `refs/remotes/origin/main`. */
  base: string;
  /** The PR branch's commit. */
  head: string;
  /** Write a file in the working tree, creating its directory. */
  write: (path: string, text: string) => void;
}

export function prBranchRepo(t: TestContext, opts: { kind: string; branch: string; main: Record<string, string>; pr: Record<string, string> }): PrBranchRepo {
  const repo = gitRepo({ kind: opts.kind });
  t.after(() => repo.cleanup());
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const [path, text] of Object.entries(opts.main)) write(path, text);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("checkout", "-qb", opts.branch);
  for (const [path, text] of Object.entries(opts.pr)) write(path, text);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "pr");
  return { repo, base, head: repo.git("rev-parse", "HEAD"), write };
}
