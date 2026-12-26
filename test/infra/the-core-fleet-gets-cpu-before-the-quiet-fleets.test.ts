/**
 * W1-T17897 — operator ruling 2026-12-22: on a full host the core daemon's container gets about 27% of the CPU and each
 * quiet fleet's about 4%, where each had 7%. Serve's weight and the daemons' total are unchanged.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CORE = "remudero-daemon";
const QUIET = ["site", "console", "ops", "askthebot", "wreckterra", "oleyarcade"].map((name) => `remudero-${name}-daemon`);
const KNOBS = ["RMD_BUILD_CPU_SHARES", "RMD_CORE_CPU_SHARES", "RMD_QUIET_CPU_SHARES", "RMD_SERVE_CPU_SHARES", "RMD_DAEMON_CONTAINER",
  "RMD_CORE_CONTAINER_NAME"];

function policy(script: string, env: Record<string, string> = {}): string {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !KNOBS.includes(key)));
  const r = spawnSync("bash", ["-c", `set -u; source "$1"; ${script}`, "policy", join(REPO_ROOT, "deploy", "resource-policy.sh")],
    { encoding: "utf8", env: { ...clean, RMD_MEMINFO_PATH: "/nonexistent", ...env } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function shares(container: string, env: Record<string, string> = {}): number {
  const args = policy(`resource_policy_build_args ${container}; printf '%s\\n' "\${RESOURCE_POLICY_BUILD_ARGS[@]}"`, env).split("\n");
  const own = args.filter((arg) => arg.startsWith("--cpu-shares="));
  assert.equal(own.length, 1, args.join(" "));
  return Number(own[0]!.split("=")[1]);
}

/** runc 1.3's --cpu-shares to cpu.weight: 512 reads 59 and 4096 reads 303 on the fleet host. */
const weight = (n: number) => Math.ceil(10 ** ((Math.log2(n) ** 2 + 125 * Math.log2(n)) / 612 - 7 / 34));

test("W1-T17897 criterion 1: on a full host core gets about 27% of the CPU and each quiet fleet about 4%", () => {
  assert.deepEqual([weight(512), weight(4096)], [59, 303], "the conversion matches the host's own readings");
  const core = weight(shares(CORE));
  const quiet = QUIET.map((name) => weight(shares(name)));
  const total = weight(4096) + 100 + core + quiet.reduce((sum, w) => sum + w, 0); // 100: cloudflared, Docker's default
  assert.equal(Math.round((100 * core) / total), 27);
  for (const w of quiet) assert.equal(Math.round((100 * w) / total), 4);
});

test("W1-T17897 criterion 2: a quiet fleet launched with its own name in RMD_DAEMON_CONTAINER still gets the quiet share", () => {
  for (const name of QUIET) assert.equal(shares(name, { RMD_DAEMON_CONTAINER: name }), shares(name));
  assert.ok(shares(QUIET[0]!) < shares(CORE));
});

test("W1-T17897 criterion 3: invariant:console-share-kept — serve's weight and the daemons' total stay as they were", () => {
  assert.equal(policy('resource_policy_serve_args; printf "%s" "${RESOURCE_POLICY_SERVE_ARGS[0]}"'), "--cpu-shares=4096");
  const total = [CORE, ...QUIET].reduce((sum, name) => sum + weight(shares(name)), 0);
  assert.ok(Math.abs(total - 7 * 59) <= 7, `the daemons hold ${total}, within rounding of 413`);
  assert.equal(policy("resource_policy_session_scope_weight"), "12", "an operator session's weight does not move");
});

test("W1-T17897 criterion 4: invariant:operator-override-kept — an explicit share still sets every daemon's", () => {
  for (const name of [CORE, ...QUIET]) assert.equal(shares(name, { RMD_BUILD_CPU_SHARES: "1024" }), 1024);
  assert.equal(shares(CORE, { RMD_CORE_CPU_SHARES: "3000" }), 3000);
  assert.equal(shares(QUIET[0]!, { RMD_QUIET_CPU_SHARES: "300" }), 300);
});
