import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { porcelainChangedPaths } from "./porcelain-status.js";

/** What a check ran without: the files the worker changed that its commit does not hold. */
export interface LeftOutFiles {
  readonly paths: readonly string[];
  /** Why the files stayed in place, so the check still read them. Absent when it read exactly the commit. */
  readonly keptReason?: string;
}

type WorktreeGit = (args: string[]) => Promise<string>;

/** Linked in by the harness when the worktree is cut, never the worker's: every check needs it. */
const isInstall = (path: string): boolean => path.split("/").includes("node_modules");

/** True for a file, and for a link whose target is gone. */
function present(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function copyExactly(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  // cpSync follows a link it is handed directly, and fails when the target is gone.
  if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
}

/** Drop the directories that held nothing but the file just moved. */
function pruneEmptyParents(root: string, path: string): void {
  for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
    try {
      rmdirSync(join(root, dir));
    } catch (error) {
      void error; // it still holds something, so its parents do too
      return;
    }
  }
}

/** A check runs the worker's code, which may have swapped a directory for a link: never write back through one. */
function assertPlainParents(root: string, path: string): void {
  for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
    const entry = lstatSync(join(root, dir), { throwIfNoEntry: false });
    if (entry !== undefined && !entry.isDirectory()) throw new Error(`${dir} is no longer a directory`);
  }
}

/**
 * W1-T18788: RUN A CHECK ON EXACTLY THE COMMIT THAT IS PUSHED. The harness commits only a task's declared files; what
 * else the worker changed stays in the worktree, uncommitted, and a check run there reads it. A proof could then pass
 * on a file the pull request does not hold. Every uncommitted change is copied into the worktree's own git directory,
 * the tree is put back to HEAD, `run` is called, and the files and the index are returned as they were.
 *
 * A tree with a merge still open is left alone, as is one whose files could not be moved: `run` is told why.
 * `place` puts some of the set-aside files into the tree the check reads.
 */
export async function withoutLeftOutFiles<T>(
  worktreePath: string, git: WorktreeGit, run: (leftOut: LeftOutFiles, place: (paths: readonly string[]) => void) => Promise<T>,
): Promise<T> {
  const status = await git(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"]);
  const paths = porcelainChangedPaths(status).filter((path) => !isInstall(path));
  const nothingToPlace = (): void => {};
  if (paths.length === 0) return run({ paths }, nothingToPlace);
  const gitPath = async (name: string) => (await git(["rev-parse", "--path-format=absolute", "--git-path", name])).trim();
  if (existsSync(await gitPath("MERGE_HEAD"))) return run({ paths, keptReason: "a merge is still open in the worktree" }, nothingToPlace);

  const index = await gitPath("index");
  const held = mkdtempSync(join(dirname(index), "rmd-left-out-"));
  const heldFile = (path: string) => join(held, "files", path);
  const putBack = (): void => {
    for (const path of paths) {
      assertPlainParents(worktreePath, path);
      const target = join(worktreePath, path);
      rmSync(target, { recursive: true, force: true });
      if (present(heldFile(path))) copyExactly(heldFile(path), target);
      else pruneEmptyParents(worktreePath, path);
    }
    cpSync(join(held, "index"), index, { preserveTimestamps: true });
    rmSync(held, { recursive: true, force: true });
  };

  // Everything is copied before anything is removed, so a copy that fails has changed nothing.
  try {
    cpSync(index, join(held, "index"), { preserveTimestamps: true });
    for (const path of paths) if (present(join(worktreePath, path))) copyExactly(join(worktreePath, path), heldFile(path));
  } catch (error) {
    // Nothing has moved yet: the check still runs, and the ledger row says why the files stayed.
    rmSync(held, { recursive: true, force: true });
    return run({ paths, keptReason: `they could not be copied: ${String(error)}` }, nothingToPlace);
  }
  let keptReason: string | undefined;
  try {
    for (const path of paths) {
      rmSync(join(worktreePath, path), { recursive: true, force: true });
      pruneEmptyParents(worktreePath, path);
    }
    // No reset: that would write the HEAD reflog, which says who made the current head.
    await git(["read-tree", "--reset", "-u", "HEAD"]);
  } catch (error) {
    // The files go back first; then the check runs, and the ledger row says why they stayed.
    keptReason = `the tree could not be put back to its commit: ${String(error)}`;
    putBack();
  }
  if (keptReason !== undefined) return run({ paths, keptReason }, nothingToPlace);
  try {
    return await run({ paths }, (chosen) => {
      for (const path of chosen) {
        assertPlainParents(worktreePath, path);
        rmSync(join(worktreePath, path), { recursive: true, force: true });
        copyExactly(heldFile(path), join(worktreePath, path));
      }
    });
  } finally {
    try {
      putBack();
    } catch (error) {
      throw new Error(`the worker's uncommitted files could not be put back; they are kept in ${held}: ${String(error)}`, { cause: error });
    }
  }
}

/**
 * The fewest left-out files a proof needs, once it is known to fail on the commit and pass beside `leftOut`. The caller asks to
 * add them to the task's files. Only files that `askable` allows and the worktree holds are tried. Undefined when the proof
 * needs another one too, or when the files could not be set aside. Halving the set keeps the number of proof runs low.
 */
export async function leftOutFilesAProofNeeds(
  worktreePath: string, git: WorktreeGit, leftOut: readonly string[], askable: (path: string) => boolean, proofPasses: () => Promise<boolean>,
): Promise<string[] | undefined> {
  const candidates = leftOut.filter((path) => askable(path) && lstatSync(join(worktreePath, path), { throwIfNoEntry: false })?.isFile() === true);
  const passesBeside = (paths: readonly string[]): Promise<boolean> => withoutLeftOutFiles(worktreePath, git, async ({ keptReason }, place) => {
    if (keptReason !== undefined) return false;
    place(paths);
    return proofPasses();
  });
  const needed = async (held: readonly string[], among: readonly string[]): Promise<string[]> => {
    if (among.length < 2) return [...among];
    const [first, second] = [among.slice(0, among.length >> 1), among.slice(among.length >> 1)];
    const fromSecond = await passesBeside([...held, ...first]) ? [] : await needed([...held, ...first], second);
    const fromFirst = await passesBeside([...held, ...fromSecond]) ? [] : await needed([...held, ...fromSecond], first);
    return [...fromFirst, ...fromSecond];
  };
  if (candidates.length === 0 || !await passesBeside(candidates)) return undefined;
  return needed([], candidates);
}

/** The ledger fields naming what a check ran without. Empty when the worker left nothing out. */
export function leftOutLedgerFields(leftOut: LeftOutFiles): { left_out?: string[]; left_out_kept?: string } {
  return {
    ...(leftOut.paths.length > 0 ? { left_out: [...leftOut.paths] } : {}),
    ...(leftOut.keptReason === undefined ? {} : { left_out_kept: leftOut.keptReason }),
  };
}
