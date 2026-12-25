/**
 * W1-T18939 — operator ruling 2026-12-25: core's swap limit goes from 4 to 8 GiB. At every low point of free memory core sat
 * at its limit while the host had swap to spare. The other daemons keep 4 GiB, and a container that runs on the old limit is
 * raised in place.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resourcePolicyDriftFrom, resourcePolicyOnlyRises } from "#src/lib/deployer.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 * 1024;
const CORE = "remudero-daemon";
const QUIET = ["site", "console", "ops", "askthebot", "wreckterra", "oleyarcade"].map((name) => `remudero-${name}-daemon`);

/** The policy's own arguments for one build container on a 32 GiB host with nothing learned. */
function buildArgs(t: TestContext, container: string, env: Record<string, string> = {}): { args: string; memory: number; swap: number } {
  const root = mkdtempSync(join(tmpdir(), "rmd-core-swap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "meminfo"), `MemTotal: ${32 * 1024 * 1024} kB\n`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("RMD_")));
  const r = spawnSync("bash", ["-c", 'set -u; source "$1"; resource_policy_build_args "$2"; printf "%s\\n" "${RESOURCE_POLICY_BUILD_ARGS[@]}"', "policy",
    join(REPO_ROOT, "deploy", "resource-policy.sh"), container],
  { encoding: "utf8", env: { ...clean, STATE_DIR: root, RMD_STATE_DIR: root, RMD_CGROUP_ROOT: root, RMD_MEMINFO_PATH: join(root, "meminfo"), ...env } });
  assert.equal(r.status, 0, r.stderr);
  const mib = (flag: string): number => Number(new RegExp(`^--${flag}=(\\d+)m$`, "m").exec(r.stdout)?.[1]);
  return { args: r.stdout, memory: mib("memory"), swap: mib("memory-swap") - mib("memory") };
}

test("W1-T18939: core alone gets 8 GiB of swap, and every other daemon keeps 4", (t) => {
  assert.equal(buildArgs(t, CORE).swap, 8192);
  for (const name of QUIET) assert.equal(buildArgs(t, name).swap, 4096, name);
  assert.equal(buildArgs(t, CORE, { RMD_CORE_SWAP_MIB: "4096" }).swap, 4096, "the operator's own value wins");
});

test("W1-T18939: a core container on the old limit differs only by a raise, so it is not replaced", (t) => {
  const { args, memory } = buildArgs(t, CORE);
  const share = Number(/^--cpu-shares=(\d+)$/m.exec(args)![1]);
  const high = /^--annotation=(\S+?)=(.+)$/m.exec(args);
  const running = { Memory: memory * MIB, MemorySwap: (memory + 4096) * MIB, CpuShares: share, MemoryReservation: 0,
    Annotations: high ? { [high[1]!]: high[2]! } : null };
  const drift = resourcePolicyDriftFrom(args, JSON.stringify(running));
  assert.deepEqual(drift, [{ field: "MemorySwap", expected: (memory + 8192) * MIB, actual: (memory + 4096) * MIB }]);
  assert.equal(resourcePolicyOnlyRises(drift!), true);
});
