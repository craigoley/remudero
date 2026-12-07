/**
 * W1-T15026: the worktree reaper asks the host's process table before it removes a tree, and an unrelated process
 * it cannot read (a hosted runner's own) keeps every tree as `cwd-unknown`. A suite whose subject is another keep
 * gate runs as on a host with no process table, where the reaper removes as before. The cwd gate itself is proven
 * in test/worker/a-worktree-a-live-process-is-working-in-is-never-reaped.test.ts.
 */
import fs from "node:fs";

const realOpendirSync = fs.opendirSync;

/** For a suite that reaches the reaper through a rung with no census port: `mock.method(fs, "opendirSync", …)`. */
export function opendirWithoutProcessTable(...args: Parameters<typeof fs.opendirSync>): fs.Dir {
  if (args[0] === "/proc") throw Object.assign(new Error("test host has no process table"), { code: "ENOENT" });
  return realOpendirSync(...args);
}

/** For a suite that calls the reaper itself: its `processCwdCensus` option. */
export const noProcessTableCensus = () => ({ state: "unknown" as const, scanned: 0, reason: "proc_absent" as const });
