// W1-T18526: the public source an Architect worker reads, copied into its own worktree. The deny floor confines file
// tools to that worktree, so a source tree beside it could never be read.
import { constants } from "node:fs";
import { appendFile, copyFile, mkdir, readFile, readdir, readlink, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export const ARCHITECT_SOURCE_DIR = "public-source";

/** Copy every file of the read-only `view` into `<lane>/public-source`. */
export const copySourceIntoLane = (view: string, lane: string, git: (cwd: string, args: string[]) => Promise<string>): Promise<string> =>
  copyIntoLane(view, lane, ARCHITECT_SOURCE_DIR, git);

/** Copy every file of `from` into `<lane>/<folder>`, and hide that folder from the lane's git. A real
 * copy, never a link: nothing done to it can reach the original. A file keeps its read-only mode. The folders stay writable,
 * so removing the lane removes the copy too. */
export async function copyIntoLane(from: string, lane: string, folder: string, git: (cwd: string, args: string[]) => Promise<string>): Promise<string> {
  const exclude = (await git(lane, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])).trim();
  const rule = `/${folder}/`;
  const existing = await readFile(exclude, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (!existing.split("\n").includes(rule)) {
    await mkdir(dirname(exclude), { recursive: true });
    await appendFile(exclude, `${existing === "" || existing.endsWith("\n") ? "" : "\n"}${rule}\n`);
  }
  const copy = join(lane, folder);
  await copyTree(from, copy);
  return copy;
}

async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const source = join(from, entry.name), target = join(to, entry.name);
    if (entry.isDirectory()) await copyTree(source, target);
    else if (entry.isSymbolicLink()) await symlink(await readlink(source), target);
    else if (entry.isFile()) await copyFile(source, target, constants.COPYFILE_FICLONE);
  }
}
