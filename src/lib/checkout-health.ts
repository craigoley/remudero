import { spawnSync } from "node:child_process";
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync,
  readSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { makeTempDir } from "./tmp.js";
import { hostWorktreeGitEnv, pinWorktreeGit, type PinnedWorktreeGit } from "./worktree-git.js";

export interface CheckoutFinding {
  name: "checkout-index" | "checkout-alternate" | "checkout-update-blocked";
  measured: string;
  threshold: string;
  detail: string;
}

const TRACKING_REF = "refs/remotes/origin/main";
const DAY_MS = 86_400_000;
const INDEX_LIMIT = 32 * 1024 * 1024;
const METADATA_LIMIT = 64 * 1024;
const SCAN_SKIP = new Set([".git", "node_modules", "coverage", ".cache", "state", "lanes"]);
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OVERWRITE_REFUSAL = /^error: (?:Entry '.+' (?:not uptodate|would be overwritten by merge)\. Cannot merge\.|Untracked working tree file '.+' would be (?:overwritten|removed) by merge\.|Updating '.+' would lose untracked files in it)$/;

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function physical(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch (error) {
    // A missing or inaccessible path supplies no canonical location.
    if (error instanceof Error) return undefined;
    throw error;
  }
}

function ownedWithin(path: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    if (!within(root, path)) continue;
    try {
      let entry = path;
      while (statSync(entry).uid === process.getuid?.()) {
        if (entry === root) return true;
        entry = dirname(entry);
      }
    } catch (error) {
      // An unreadable owner cannot establish trust under this root.
      if (!(error instanceof Error)) throw error;
    }
  }
  return false;
}

// null is a missing file. undefined is an incomplete read, including a non-regular file or an oversized file.
function readMetadata(path: string, limit = METADATA_LIMIT): Buffer | null | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > limit) return undefined;
      const data = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < data.length) {
        const read = readSync(fd, data, length, data.length - length, null);
        if (!read) break;
        length += read;
      }
      return length === stat.size ? data.subarray(0, length) : undefined;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // Only ENOENT establishes absence. Every other I/O failure leaves the measurement unknown.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

function checkoutMarker(path: string): boolean {
  try {
    const marker = lstatSync(join(path, ".git"));
    return marker.uid === process.getuid?.() && (marker.isDirectory() || marker.isFile() && marker.size <= METADATA_LIMIT);
  } catch (error) {
    // A disappeared or unreadable directory entry cannot identify a checkout.
    if (error instanceof Error) return false;
    throw error;
  }
}

function discover(repoDir: string, root: string, home: string): Set<string> {
  const checkouts = new Set<string>();
  const visited = new Set<string>();
  let remaining = 8192;
  function scan(path: string, depth: number) {
    if (remaining-- <= 0 || visited.has(path)) return;
    visited.add(path);
    if (checkoutMarker(path)) checkouts.add(path);
    if (depth === 0) return;
    try {
      const entries = opendirSync(path);
      try {
        for (let entry = entries.readSync(); entry && remaining > 0; entry = entries.readSync()) {
          if (entry.isDirectory() && !SCAN_SKIP.has(entry.name)) scan(join(path, entry.name), depth - 1);
        }
      } finally {
        entries.closeSync();
      }
    } catch (error) {
      // A missing or inaccessible scan directory supplies no further candidates.
      if (!(error instanceof Error)) throw error;
    }
  }
  const explicit = physical(repoDir);
  if (explicit && checkoutMarker(explicit)) checkouts.add(explicit);
  const managed = ["repos", "worktrees", "lanes", "state/worktrees", "state/daemon-slots/worktrees"];
  const roots = managed.map((dir) => ({ candidate: join(root, dir), anchor: root }));
  if (process.platform === "darwin") {
    for (const dir of ["Remudero/repos", ".codex/work-artifacts", "Developer"]) {
      roots.push({ candidate: join(home, dir), anchor: home });
    }
  }
  roots.push({ candidate: join(home, "Remudero"), anchor: home }, { candidate: join(home, "rmd-work"), anchor: home });
  for (const { candidate, anchor } of roots) {
    const real = physical(candidate);
    if (!real) continue;
    const realAnchor = physical(anchor);
    if (!realAnchor || !ownedWithin(real, [realAnchor])) continue;
    if (candidate === join(home, "Developer")) {
      try {
        const entries = opendirSync(real);
        try {
          for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
            if (entry.isDirectory() && /^remudero(?:-|$)/.test(entry.name)) scan(join(real, entry.name), 7);
          }
        } finally {
          entries.closeSync();
        }
      } catch (error) {
        // The Developer directory is optional.
        if (!(error instanceof Error)) throw error;
      }
    } else {
      scan(real, 8);
    }
  }
  return checkouts;
}

function localGit(pin: PinnedWorktreeGit, common?: string) {
  const env = hostWorktreeGitEnv(pin, {
    LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
    ...(common === undefined ? {} : { GIT_COMMON_DIR: common }),
  });
  delete env.GIT_CONFIG;
  return (args: string[]) => spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    env, encoding: "utf8", timeout: 2000, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

type GitRead = ReturnType<typeof localGit>;

function answer(git: GitRead, ...args: string[]): string | undefined {
  const result = git(args);
  return result.status === 0 ? result.stdout : undefined;
}

function unquoteAlternate(entry: string): string {
  const quoted = /^"((?:[^"\\]|\\(?:[abfnrtv"\\]|[0-3][0-7]{2}))*)"$/.exec(entry)?.[1];
  if (quoted === undefined) return entry;
  const escapes = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", '"': '"', "\\": "\\" };
  const chunks = quoted.match(/\\[0-3][0-7]{2}|\\.|[^\\]+/g) ?? [];
  return Buffer.concat(chunks.map((part) => {
    if (part.length === 4 && part.startsWith("\\")) return Buffer.from([parseInt(part.slice(1), 8)]);
    return Buffer.from(part.startsWith("\\") ? escapes[part[1] as keyof typeof escapes] : part);
  })).toString();
}

function alternateFindings(repo: string, objects: string, roots: readonly string[]): CheckoutFinding[] {
  const file = join(objects, "info", "alternates");
  const lines = readMetadata(file)?.toString().split("\n") ?? [];
  const findings: CheckoutFinding[] = [];
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const entry = unquoteAlternate(line);
    if (!entry || entry.includes("\0")) continue;
    const target = isAbsolute(entry) ? entry : objects + sep + entry;
    const real = physical(target);
    let readable = false;
    if (real) {
      try {
        accessSync(real, constants.R_OK | constants.X_OK);
        readable = statSync(real).isDirectory();
      } catch (error) {
        // This target cannot provide a readable object directory.
        if (!(error instanceof Error)) throw error;
      }
    }
    if (real && readable && ownedWithin(real, roots)) continue;
    findings.push({
      name: "checkout-alternate",
      measured: `${repo}: ${file} points to ${real ?? resolve(target)}${readable ? " outside the approved owner boundary" : " (unreadable object directory)"}`.replace(/\r/g, "\\r").replace(/\n/g, "\\n"),
      threshold: "readable object store within an approved owner boundary",
      detail: "If the lender is available, run a full repack (git repack -a, without --local) to copy borrowed objects. Drop the alternate only after verifying local connectivity independently of the lender.",
    });
  }
  return findings;
}

function missingUpstream(git: GitRead, head: string, upstream: string, nowMs: number): string | undefined {
  if (head === upstream || git(["merge-base", "--is-ancestor", head, upstream]).status !== 0) return undefined;
  const commits = answer(git, "rev-list", "--timestamp", "--first-parent", "--max-count=65537", `${head}..${upstream}`);
  const history = commits?.trimEnd().split("\n");
  if (!history || history.length === 65537) return undefined;
  const match = /^(\d+) ([0-9a-f]+)$/.exec(history.at(-1) ?? "");
  if (!match || !OID.test(match[2]!)) return undefined;
  const ageMs = nowMs - Number(match[1]) * 1000;
  if (!Number.isFinite(ageMs) || ageMs <= DAY_MS) return undefined;
  return `oldest missing first-parent commit ${match[2]} is ${Math.floor(ageMs / 1000)}s old`;
}

function indexFinding(pin: PinnedWorktreeGit, git: GitRead, evidence: string): CheckoutFinding[] {
  const size = answer(git, "cat-file", "-s", "HEAD^{tree}")?.trim() ?? "";
  if (!/^\d+$/.test(size) || Number(size) === 0) return [];
  return [{
    name: "checkout-index",
    measured: `${pin.worktree}: ${join(pin.gitDir, "index")} ${evidence} with a populated HEAD`,
    threshold: "usable index for a populated HEAD",
    detail: "Verify there are no tracked edits to preserve before an index-only reset to HEAD (git reset --mixed HEAD).",
  }];
}

function inspectIndex(pin: PinnedWorktreeGit, common: string, git: GitRead, nowMs: number): CheckoutFinding[] {
  const indexPath = join(pin.gitDir, "index");
  const index = readMetadata(indexPath, INDEX_LIMIT);
  if (index === null) return indexFinding(pin, git, "is missing");
  if (!index || index.length < 12 || index.toString("ascii", 0, 4) !== "DIRC") return [];
  const [head, upstream] = answer(git, "rev-parse", "HEAD^{commit}", TRACKING_REF + "^{commit}")?.trimEnd().split("\n") ?? [];
  const lag = head && upstream && OID.test(head) && OID.test(upstream) ? missingUpstream(git, head, upstream, nowMs) : undefined;
  if (index.readUInt32BE(8) !== 0 && !lag) return [];
  const dir = makeTempDir("checkout-health");
  try {
    // Git's dry run locks its index, and reading a split index freshens its shared file.
    // Keep both effects inside the disposable metadata directory.
    const headFile = readMetadata(join(pin.gitDir, "HEAD"));
    if (!headFile) return [];
    writeFileSync(join(dir, "HEAD"), headFile);
    writeFileSync(join(dir, "index"), index);
    for (const file of ["config.worktree", "info/sparse-checkout"]) {
      const contents = readMetadata(join(pin.gitDir, file));
      if (contents === undefined) return [];
      if (contents === null) continue;
      const dest = join(dir, file);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, contents);
    }
    const probe = localGit({ ...pin, gitDir: dir }, common);
    if (!canReadObjects(probe)) return [];
    const list = () => probe(["ls-files", "--cached", "-z"]);
    let entries = list();
    const shared = /\b(sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})):\x20index file open failed:/.exec(entries.stderr ?? "")?.[1];
    if (shared) {
      const contents = readMetadata(join(pin.gitDir, shared), INDEX_LIMIT);
      if (!contents) return [];
      writeFileSync(join(dir, shared), contents);
      entries = list();
    }
    if (entries.status !== 0 || entries.stderr) return [];
    if (!entries.stdout) return indexFinding(pin, git, "has zero entries");
    if (!lag) return [];
    const filters = probe(["config", "--name-only", "--null", "--get-regexp", "^filter\\..*\\.(clean|process)$"]);
    if (filters.status !== 0 && filters.status !== 1) return [];
    const overrides = new Set((filters.stdout ?? "").split("\0").filter(Boolean).map((key) => key.slice(0, key.lastIndexOf("."))));
    const safe = [...overrides].flatMap((key) => ["-c", `${key}.clean=`, "-c", `${key}.process=`, "-c", `${key}.required=true`]);
    const result = probe([...safe, "read-tree", "--dry-run", "-m", "-u", "--no-recurse-submodules", "--exclude-per-directory=.gitignore", head!, upstream!]);
    const evidence = result.stderr?.trim();
    if ((result.status !== 128 && result.status !== 1) || !evidence ||
        !evidence.split("\n").every((line) => OVERWRITE_REFUSAL.test(line))) return [];
    const currentIndex = readMetadata(indexPath, INDEX_LIMIT);
    if (currentIndex === null || currentIndex === undefined) return [];
    if (!currentIndex.equals(index) ||
        answer(git, "rev-parse", "HEAD", TRACKING_REF)?.trim() !== `${head}\n${upstream}`) return [];
    return [{
      name: "checkout-update-blocked",
      measured: `${pin.worktree}: ${lag}; predicted overwrite conflict: ${evidence.replace(/\n/g, "; ")}`,
      threshold: "over 24h behind local origin/main with an update blocker",
      detail: "Preserve the local work named above before retrying the update.",
    }];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function canReadObjects(git: GitRead): boolean {
  // Older Git can ignore GIT_NO_LAZY_FETCH and try to hydrate promisor objects.
  const promisor = git(["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"]);
  return (promisor.status === 1 && !promisor.stderr) ||
    (promisor.status === 0 && git(["--no-lazy-fetch", "--version"]).status === 0);
}

function inspectCheckout(repo: string, roots: readonly string[], nowMs: number): CheckoutFinding[] {
  let pin: PinnedWorktreeGit;
  try {
    pin = pinWorktreeGit(repo, () => {});
  } catch (error) {
    // Unpinned metadata cannot establish which checkout Git would inspect.
    if (error instanceof Error) return [];
    throw error;
  }
  const gitDir = physical(pin.gitDir);
  if (!gitDir || !ownedWithin(gitDir, roots)) return [];
  pin = { ...pin, gitDir };
  const git = localGit(pin);
  if (answer(git, "rev-parse", "--is-bare-repository")?.trim() !== "false") return [];
  const commonPath = answer(git, "rev-parse", "--path-format=absolute", "--git-common-dir")?.trimEnd();
  if (!commonPath || !isAbsolute(commonPath)) return [];
  const common = physical(commonPath);
  if (!common || !ownedWithin(common, roots)) return [];
  const findings = alternateFindings(repo, join(common, "objects"), roots);
  if (canReadObjects(git)) findings.push(...inspectIndex(pin, common, git, nowMs));
  return findings;
}

export function readCheckoutHealth(repoDir: string, root: string, nowMs: number): CheckoutFinding[] {
  const home = homedir();
  const roots = [home, root, repoDir].flatMap((path) => {
    const real = physical(path);
    return real ? [real] : [];
  });
  const checkouts = discover(repoDir, root, home);
  for (const repo of checkouts) {
    if (!ownedWithin(repo, roots)) continue;
    const marker = join(repo, ".git");
    // Find registrations parked under .git, which the directory scan prunes.
    const worktrees = join(marker, "worktrees");
    try {
      const entries = opendirSync(worktrees);
      try {
        for (let entry = entries.readSync(), count = 0; entry && count < 8192; entry = entries.readSync(), count++) {
          if (!entry.isDirectory()) continue;
          const pointer = readMetadata(join(worktrees, entry.name, "gitdir"))?.toString().trimEnd();
          if (!pointer) continue;
          const path = physical(resolve(worktrees, entry.name, pointer));
          if (!path || basename(path) !== ".git" || !ownedWithin(dirname(path), roots)) continue;
          if (checkoutMarker(dirname(path))) checkouts.add(dirname(path));
        }
      } finally {
        entries.closeSync();
      }
    } catch (error) {
      // A standalone clone or linked worktree may have no readable registry.
      if (!(error instanceof Error)) throw error;
    }
  }
  return [...checkouts].flatMap((repo) => ownedWithin(repo, roots) ? inspectCheckout(repo, roots, nowMs) : []);
}
