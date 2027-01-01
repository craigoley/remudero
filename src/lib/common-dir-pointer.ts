import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./fs-race-safe.js";

/** What a main checkout's `.git/commondir` may say: its shared git directory is itself. */
const ITSELF = ".\n";

/**
 * Keeps a readable `commondir` file in a shared git directory (a main checkout's `.git`).
 *
 * Git needs no such file there, so the worker policy's rule against writing it named a missing path. The worker sandbox
 * guards a missing path by binding over it, which makes bubblewrap create an EMPTY file on the host. Git reads a
 * `commondir` that exists and refuses an empty one ("failed to read .git/commondir"), so every git call in that
 * checkout failed while the worker ran, and after it when the worker was killed. With a real file in place the sandbox
 * binds that one: the rule still holds and git still works.
 *
 * An empty file is such a leftover and is replaced. Any other content is left alone, and so is a path that is no git
 * directory. Throws when it cannot be written.
 */
export function keepCommonDirPointer(sharedGitDir: string): void {
  if (!existsSync(join(sharedGitDir, "HEAD"))) return;
  const file = join(sharedGitDir, "commondir");
  try {
    if (readFileSync(file, "utf8").trim() !== "") return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writeAtomic(file, ITSELF);
}
