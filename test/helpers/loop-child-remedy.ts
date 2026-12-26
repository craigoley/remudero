/**
 * W1-T17489 — the one direct-call detector and the one remedy text the two loop-child censuses share.
 *
 * INVARIANT census-remedies-agree: the remedy the wall-clock child census
 * (test/no-daemon-loop-path-arms-a-wall-clock-child-timeout.test.ts) names for a call the spawn helper can carry is
 * one the W1-T11369 census (test/daemon/every-loop-bounded-child-forks-through-the-spawn-helper.test.ts) accepts.
 * Both read a direct execFileLoopBounded site through directLoopBoundedSites below, so they judge a call with one
 * detector. This module imports nothing from src/.
 */

export type LoopChildSite = { file: string; line: number };

/** The defining modules: loop-bounded-child.ts is the primitive, spawn-helper.ts is its routed seam. */
export const DEFINING_LOOP_CHILD_MODULES: ReadonlySet<string> = new Set(["src/lib/loop-bounded-child.ts", "src/lib/spawn-helper.ts"]);

/** A call, or the function passed as a default value (`= execFileLoopBounded`, `?? execFileLoopBounded`). */
const SITE = /\bexecFileLoopBounded\s*\(|(?:=|\?\?)\s*execFileLoopBounded\b/g;

/** Every direct execFileLoopBounded site in `text` (comments stripped; the two defining modules hold none). */
export function directLoopBoundedSites(file: string, text: string): LoopChildSite[] {
  if (DEFINING_LOOP_CHILD_MODULES.has(file)) return [];
  const code = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, "");
  return code.split("\n").flatMap((line, index) => [...line.matchAll(SITE)].map(() => ({ file, line: index + 1 })));
}

/** The remedy both censuses accept: the spawn helper first, the direct loop-bounded primitives only where classified. */
export const LOOP_CHILD_REMEDY =
  "route it through execFileRouted (src/lib/spawn-helper.ts); a call that reads .child or that the pipe cannot carry keeps " +
  "execFileLoopBounded or boundChildByLoopTime (src/lib/loop-bounded-child.ts) and is classified in " +
  "test/daemon/every-loop-bounded-child-forks-through-the-spawn-helper.test.ts";
