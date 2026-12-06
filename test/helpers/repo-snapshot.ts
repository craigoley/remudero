import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const paths = (output: string): string[] => output.split("\0").filter(Boolean);

function cleanTreePaths(root: string, cacheDir: string, tree: string): string[] {
  const cacheFile = join(cacheDir, `${tree}.json`);
  try {
    const files: unknown = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (Array.isArray(files) && files.every(file => typeof file === "string")) return files;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const files = paths(git(root, "ls-tree", "-r", "-z", "--name-only", tree));
  mkdirSync(cacheDir, { recursive: true });
  const staging = mkdtempSync(join(cacheDir, ".write-"));
  try {
    const next = join(staging, "files.json");
    writeFileSync(next, JSON.stringify(files));
    renameSync(next, cacheFile);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return files;
}

/** Suites in a clean CI checkout share one tracked-path index per Git tree. Contents are read on
 * demand from that checkout and memoized for the suite. A dirty checkout always reads its own
 * index and files, including staged additions and working-tree edits. */
export function repoSnapshot(root: string, cacheDir = process.env.RMD_RULE_REPO_SNAPSHOT) {
  const tree = cacheDir && !git(root, "status", "--porcelain").trim()
    ? git(root, "rev-parse", "HEAD^{tree}").trim()
    : undefined;
  const trackedFiles = tree && cacheDir
    ? cleanTreePaths(root, cacheDir, tree)
    : paths(git(root, "ls-files", "-z"));
  const contents = new Map<string, string>();
  return {
    trackedFiles,
    read(file: string): string {
      if (isAbsolute(file) || file.split("/").includes("..")) throw new Error(`path outside repository: ${file}`);
      if (tree === undefined) return readFileSync(join(root, file), "utf8");
      let content = contents.get(file);
      if (content === undefined) {
        content = readFileSync(join(root, file), "utf8");
        contents.set(file, content);
      }
      return content;
    },
  };
}
