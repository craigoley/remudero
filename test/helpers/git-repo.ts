/**
 * test/helpers/git-repo.ts — W1-T2903: the shared git-repository fixture.
 *
 * WHY THIS EXISTS. Audit recon-2026-09-05 R-41 counted 62 distinct repo-builder function names
 * across `test/*.test.ts` (`git grep -hoE 'function [a-zA-Z]*(Repo|Checkout|Clone|Worktree|
 * Bare)[A-Za-z]*\(' -- 'test/*.test.ts' | sort -u | wc -l`) and 218 raw `git init` sites in 130
 * files — every one of them a hand-rolled copy of the same three steps (mkdtemp, `git init`, set
 * an identity). CLAUDE.md's own ledger records the cost: a fixture that shells git PLUMBING
 * without an explicit identity "fails on every CI runner and passes on every dev machine" (#1971,
 * after #1964 failed the SAME way) — `actions/checkout` configures neither repo nor global
 * `user.name`/`user.email`, and `commit-tree`/`commit` refuse with "Author identity unknown"
 * without one. That fix had to be found TWICE because there was no one fixture to fix it in.
 *
 * This module is that one fixture. Every repo it builds carries its own identity
 * ({@link GIT_REPO_FIXTURE_IDENTITY}) on every git invocation it makes, so it depends on nothing
 * the checkout happens to have configured — reproduced against the stripped-CI condition CLAUDE.md
 * names (`GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null`, repo `user.email`/`user.name`
 * unset) in test/helpers/git-repo.test.ts.
 *
 * Every invocation also sets `maintenance.auto=false` so a commit cannot start a detached
 * maintenance process that removes a test's `objects/maintenance.lock`. This works across Git
 * versions, including 2.39, which checks the same setting before running maintenance synchronously.
 *
 * TMP HYGIENE, TWO LAYERS. test/setup/tmp-hygiene.ts (loaded on every `npm test`/`npm run
 * test:ci` invocation) monkeypatches `node:fs`'s `mkdtempSync` process-wide: every dir it creates
 * is recorded and removed in a `process.on("exit")` handler, and any BARE prefix is normalized so
 * `src/lib/tmp.ts`'s production boot sweep can also reclaim it if the process is killed before
 * that handler runs. That layer is a backstop for existing bare-prefix call sites, not a licence
 * for a new one: `scripts/mkdtemp-callsite-check.mjs` (a pre-commit gate, W1-T2773) statically
 * refuses a NEW `mkdtempSync` callsite whose prefix does not itself start `rmd-` — it cannot see
 * the runtime monkeypatch, only the source. This fixture therefore prefixes with
 * the `rmd-` marker via `makeTempDir`. The exit sweep removes the process's cached templates.
 * Scoped copies are also cleaned up at the end of their scope, and `cleanup()` lets callers
 * remove a copy mid-test.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeTempDir } from "../../src/lib/tmp.js";
import { ownedFixtureDir, type FixtureScope } from "./owned-fixture-dir.js";

/**
 * The fixture's OWN committer — never one borrowed from the host or CI runner. Exported so a
 * caller that asserts authorship (the way test/lint-plan-broken-base.test.ts's own regression
 * pin does, W1-T2903 origin #1971) does not have to duplicate the literal.
 */
export const GIT_REPO_FIXTURE_IDENTITY = {
  name: "remudero test fixture",
  email: "fixture@remudero.invalid",
};

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
  GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
  GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
  GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
};

const configCount = Number.parseInt(GIT_ENV.GIT_CONFIG_COUNT ?? "0", 10);
const configIndex = Number.isInteger(configCount) && configCount > 0 ? configCount : 0;
GIT_ENV[`GIT_CONFIG_KEY_${configIndex}`] = "maintenance.auto";
GIT_ENV[`GIT_CONFIG_VALUE_${configIndex}`] = "false";
GIT_ENV.GIT_CONFIG_COUNT = String(configIndex + 1);

const templates = new Map<string, string>();
const copyOptions = { recursive: true, verbatimSymlinks: true };

export interface GitRepoOpts {
  /** Reclaim this fresh fixture at test/suite completion; exit cleanup remains a backstop. */
  scope?: FixtureScope;
  /** Create a `--bare` repository instead of a normal working tree. Default false. */
  bare?: boolean;
  /** Initial branch name. Default "main". */
  branch?: string;
  /** Seed one empty commit once the repo exists. Ignored for `bare: true`
   *  (nothing to commit into). Default true for a non-bare repo, so the common case — "give me
   *  a repo with a HEAD" — needs no opts at all. */
  seedCommit?: boolean;
  /** `git clone` this path/url instead of `git init` — the shape a working checkout of a bare
   *  origin needs. Mutually exclusive with `bare`/`seedCommit`, which are ignored when set. */
  cloneFrom?: string;
  /** Run Git init and seed again instead of reusing the template's initial commit. */
  fresh?: boolean;
  /** `mkdtempSync` prefix. Cosmetic only (distinguishes fixtures in a directory listing);
   *  default "git-repo". */
  kind?: string;
}

export interface GitRepo {
  /** Absolute path to the repository's working (or bare) directory. */
  readonly dir: string;
  /** Run `git` inside this repo with the fixture's OWN identity env, never the host's. Returns
   *  trimmed stdout. */
  git(...args: string[]): string;
  /** `git remote add name url` — the "remote" shape (typically another {@link GitRepo}'s
   *  `.dir`, or a `bare: true` repo's). */
  addRemote(name: string, url: string): void;
  /** `git worktree add` a new worktree at `path` on `branch` (created from `base`, default
   *  `HEAD`) — the "worktree" shape. Returns a {@link GitRepo} handle over the new worktree,
   *  sharing this fixture's identity. */
  addWorktree(path: string, branch: string, base?: string): GitRepo;
  /** Remove the repository directory now, rather than waiting for the suite's own tmp-hygiene
   *  sweep (see the module doc) — never required, only useful for a test that wants the dir gone
   *  before it ends. Best-effort; safe to call twice. */
  cleanup(): void;
}

function runGit(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV, maxBuffer: 1 << 28 }).trim();
}

function fixtureDirectory(scope: FixtureScope | undefined, kind: string): string {
  return scope ? ownedFixtureDir(scope, kind).dir : makeTempDir(kind);
}

function templateFor(key: string, build: (dir: string) => void): string {
  const cached = templates.get(key);
  // A suite can remove the private TMPDIR that held an earlier template.
  if (cached !== undefined && existsSync(cached)) return cached;
  const dir = makeTempDir("git-template");
  try {
    build(dir);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  templates.set(key, dir);
  return dir;
}

function initialize(dir: string, bare: boolean, branch: string, seedCommit: boolean): void {
  runGit(dir, ["init", "--quiet", ...(bare ? ["--bare"] : []), "-b", branch]);
  if (seedCommit) runGit(dir, ["commit", "--quiet", "--allow-empty", "-m", "initial commit"]);
}

function cloneInto(from: string, dir: string): void {
  execFileSync("git", ["clone", "--quiet", from, dir], { encoding: "utf8", env: GIT_ENV });
}

function wrap(dir: string): GitRepo {
  return {
    dir,
    git: (...args: string[]) => runGit(dir, args),
    addRemote(name: string, url: string): void {
      runGit(dir, ["remote", "add", name, url]);
    },
    addWorktree(path: string, branch: string, base = "HEAD"): GitRepo {
      runGit(dir, ["worktree", "add", "-b", branch, path, base]);
      return wrap(path);
    },
    cleanup(): void {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Build a throwaway git repository. Bare, worktree and remote shapes are all reachable off the
 * one returned handle — see {@link GitRepoOpts.bare}, {@link GitRepo.addWorktree} and
 * {@link GitRepo.addRemote} — so a caller needing any combination of them still starts from this
 * single function.
 */
export function gitRepo(opts: GitRepoOpts = {}): GitRepo {
  const { bare = false, branch = "main", seedCommit = !bare, kind = "git-repo", cloneFrom } = opts;
  const dir = fixtureDirectory(opts.scope, kind);
  const seeded = seedCommit && !bare;
  if (cloneFrom !== undefined) {
    // The caller's origin can advance between calls. Clone its current contents.
    cloneInto(cloneFrom, dir);
  } else if (opts.fresh) {
    initialize(dir, bare, branch, seeded);
  } else {
    const template = templateFor(JSON.stringify([bare, branch, seeded]),
      (path) => initialize(path, bare, branch, seeded));
    cpSync(template, dir, copyOptions);
  }
  return wrap(dir);
}

export interface OriginWithCloneOpts {
  /** Reclaim the origin at test/suite completion. */
  scope?: FixtureScope;
  /** Files (path relative to the repository root, then content) in the one commit on `main`. */
  seed?: Record<string, string>;
  /** Rebuild the seed commit and clone for this call. */
  fresh?: boolean;
}

function populate(origin: string, files: [string, string][], fresh: boolean): void {
  const seed = gitRepo({ seedCommit: false, kind: "origin-seed", fresh });
  try {
    for (const [rel, content] of files) {
      const path = join(seed.dir, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    seed.git("add", "-A");
    seed.git("commit", "--quiet", "--allow-empty", "-m", "chore: seed");
    seed.addRemote("origin", origin);
    seed.git("push", "--quiet", "origin", "main");
  } finally {
    seed.cleanup();
  }
}

/**
 * A bare origin with one commit on `main`, and a working clone of it at `cloneDir` — the shape
 * of a checkout that pushes to its own remote. `cloneDir` must not exist yet; the caller owns it.
 */
export function originWithClone(cloneDir: string, opts: OriginWithCloneOpts = {}): { origin: GitRepo; clone: GitRepo } {
  const files = Object.entries(opts.seed ?? {});
  const origin = fixtureDirectory(opts.scope, "origin");
  if (opts.fresh) {
    initialize(origin, true, "main", false);
    populate(origin, files, true);
    cloneInto(origin, cloneDir);
  } else {
    let createdCloneRoot: string | undefined;
    try {
      const template = templateFor(JSON.stringify(["origin", files]), (dir) => {
        const bare = join(dir, "origin");
        mkdirSync(bare);
        initialize(bare, true, "main", false);
        populate(bare, files, false);
        cloneInto(bare, join(dir, "clone"));
      });
      cpSync(join(template, "origin"), origin, copyOptions);
      if (!existsSync(cloneDir)) createdCloneRoot = mkdirSync(cloneDir, { recursive: true });
      if (createdCloneRoot !== undefined) {
        cpSync(join(template, "clone"), cloneDir, copyOptions);
        runGit(cloneDir, ["remote", "set-url", "origin", origin]);
      }
    } catch (error) {
      if (createdCloneRoot !== undefined) rmSync(createdCloneRoot, { recursive: true, force: true });
      rmSync(origin, { recursive: true, force: true });
      throw error;
    }
    if (createdCloneRoot === undefined) {
      // Keep Git's handling of an existing destination, including an empty directory.
      cloneInto(origin, cloneDir);
    }
  }
  return { origin: wrap(origin), clone: wrap(cloneDir) };
}
