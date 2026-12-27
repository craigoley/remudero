import { rawCallSites } from "./raw-call-sites.js";

/** The functions that only carry a program to its start. Named by them, every row would read the same. */
const CARRIERS = new Set(["spawnCaller", "caller", "askedBy", "run", "row", "noteDirect", "execFileRouted", "routedAnswer", "runRouted", "hostWorktreeGitAsync",
  "vetPinnedConfigAsync", "directGit", "git"]);
/** Frames read: a carrier chain is at most about ten deep, and an async stack ends where nothing awaits. */
const FRAMES = 24;
const NAMES = 3;
/** A log request prints no longer value. */
const LONGEST = 120;
/** One start in eleven is named. A share needs no more, and core starts about 420,000 programs a day, each a row in the
 *  log. A prime, so a pass that starts the same few programs in turn does not always show the same one. */
const NAMED_EVERY = 11;

/**
 * W1-T19278: the functions that asked for a program, nearest first, as `claimBranch < landOne < sweep`. Names from this
 * repository's own code only: no file, no line, no argument. Undefined when no frame has a name.
 */
export function spawnCaller(): string | undefined {
  const names: string[] = [];
  for (const site of rawCallSites(FRAMES)) {
    if (names.length === NAMES) break;
    if (site.isPromiseAll() || String(site.getFileName() ?? "").startsWith("node:")) continue;
    const name = site.getFunctionName()?.split(".").pop() ?? "";
    if (/^\w+$/.test(name) && !CARRIERS.has(name) && names.at(-1) !== name) names.push(name);
  }
  while (names.join(" < ").length > LONGEST) names.pop();
  return names.length === 0 ? undefined : names.join(" < ");
}

/** {@link spawnCaller} for one start in {@link NAMED_EVERY}, the first included; undefined for the others. */
export function sampledSpawnCaller(every = NAMED_EVERY): () => string | undefined {
  let starts = 0;
  return () => (starts++ % every === 0 ? spawnCaller() : undefined);
}
