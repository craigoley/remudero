/**
 * W1-T18939 — operator ruling 2026-12-25: core's container may page 8 GiB of its own memory, where every daemon had 4.
 * Core sat at its full 4 GiB of swap while the host still had swap free (W1-T18927). Only core's swap limit moves:
 * every other daemon keeps 4 GiB and serve keeps 2. A core container still on the old limit differs from the policy
 * only by a raise, so the deploy tick applies it in place (W1-T13981) and no new container is created.
 *
 * The policy runs through real bash from the shipped file, against a fake meminfo and a `docker` that knows no container,
 * so the host the suite runs on cannot answer for the fixture.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { MEMORY_HIGH_ANNOTATION, realDeployDeps, resourcePolicyOnlyRises, runDeployCycle, type DeployDeps,
  type ResourcePolicyDrift } from "#src/lib/deployer.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentPolicyEnv } from "#test/helpers/host-independent-policy-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 * 1024;
const HEAD = "c".repeat(40);
const CORE = "remudero-daemon";
const OTHERS = ["remudero-console-daemon", "remudero-site-daemon", "remudero-ops-daemon"];

/** A throwaway install holding the shipped policy, a 32 GiB meminfo and a docker that finds no container. */
function fixture(t: TestContext): { root: string; env: Record<string, string> } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}core-swap-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["deploy", "state", "bin"]) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(join(REPO_ROOT, "deploy", "resource-policy.sh"), join(root, "deploy", "resource-policy.sh"));
  writeFileSync(join(root, "meminfo"), "MemTotal:       33554432 kB\nMemFree:         1000000 kB\n");
  writeFileSync(join(root, "bin", "docker"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
  return {
    root,
    env: {
      PATH: `${join(root, "bin")}:${process.env.PATH}`, RMD_MEMINFO_PATH: join(root, "meminfo"), RMD_INSTANCE_REGISTRY: "",
      ...hostIndependentPolicyEnv(root),
    },
  };
}

/** The launch arguments the policy gives `container`, as [memory MiB, memory-swap MiB, the launch note]. */
function limits(root: string, env: Record<string, string>, container: string, over: Record<string, string> = {}): [number, number, string] {
  const role = container === "remudero-serve" ? "serve" : "build";
  const out = execFileSync("bash", ["-c",
    `STATE_DIR="$2"; source "$1"; if [ "$3" = serve ]; then resource_policy_serve_args; a=("\${RESOURCE_POLICY_SERVE_ARGS[@]}"); ` +
    `else resource_policy_build_args "$4"; a=("\${RESOURCE_POLICY_BUILD_ARGS[@]}"); fi; printf '%s\\n' "\${a[@]}"; printf 'NOTE %s\\n' "$RESOURCE_POLICY_NOTE"`,
    "policy", join(root, "deploy", "resource-policy.sh"), root, role, container], { encoding: "utf8", env: { ...env, ...over } });
  const flag = (name: string) => Number(out.split("\n").find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3, -1));
  const memory = flag("memory"), swap = flag("memory-swap");
  assert.ok(memory > 0 && swap > memory, `positive control: ${container} has a memory ceiling to add swap to\n${out}`);
  return [memory, swap - memory, out];
}

test("W1-T18939: core alone gets 8 GiB of swap, and every other daemon keeps 4", (t) => {
  const { root, env } = fixture(t);
  const [, coreSwap, note] = limits(root, env, CORE);
  assert.equal(coreSwap, 8192, "core's container may page 8 GiB");
  assert.match(note, /memory ceiling \d+ MiB \(\+8192 MiB swap\)/, "the launch log names the swap core was given");
  for (const name of OTHERS) assert.equal(limits(root, env, name)[1], 4096, `${name} keeps 4 GiB`);
  assert.equal(limits(root, env, "remudero-serve")[1], 2048, "serve keeps 2 GiB");
  // The site daemon's operator memory override is a second path to the same swap: it keeps 4 GiB there too.
  assert.equal(limits(root, env, "remudero-site-daemon", { RMD_SITE_MEMORY_LIMIT_MIB: "3000" })[1], 4096);
  // A quiet fleet that sets its own name as the daemon container is still not core.
  assert.equal(limits(root, env, "remudero-ops-daemon", { RMD_DAEMON_CONTAINER: "remudero-ops-daemon" })[1], 4096);

  // THE OPERATOR'S OWN VALUE WINS: core's knob moves core alone, and the fleet-wide knob still sets every daemon.
  assert.equal(limits(root, env, CORE, { RMD_CORE_SWAP_MIB: "6144" })[1], 6144);
  for (const name of OTHERS) assert.equal(limits(root, env, name, { RMD_CORE_SWAP_MIB: "6144" })[1], 4096, name);
  for (const name of [CORE, ...OTHERS]) assert.equal(limits(root, env, name, { RMD_BUILD_SWAP_MIB: "3072" })[1], 3072, name);
  assert.equal(limits(root, env, CORE, { RMD_BUILD_SWAP_MIB: "3072", RMD_CORE_SWAP_MIB: "5120" })[1], 5120);
  // A renamed core is the one that gets it.
  assert.equal(limits(root, env, "remudero-core-daemon", { RMD_CORE_CONTAINER_NAME: "remudero-core-daemon" })[1], 8192);
  assert.equal(limits(root, env, CORE, { RMD_CORE_CONTAINER_NAME: "remudero-core-daemon" })[1], 4096);
});

test("W1-T18939: a core container on the old limit differs only by a raise, so it is not replaced", (t) => {
  const { root, env } = fixture(t);
  const [memory, , out] = limits(root, env, CORE);
  const high = Number(out.split("\n").find((arg) => arg.startsWith(`--annotation=${MEMORY_HIGH_ANNOTATION}=uint64 `))?.split(" ")[1]);
  assert.ok(high > 0, `positive control: core's memory.high is on the policy\n${out}`);
  // Core's container as the old policy launched it: every limit current but 4 GiB of swap.
  let host = {
    Memory: memory * MIB, MemorySwap: (memory + 4096) * MIB, CpuShares: 2800, MemoryReservation: 0,
    Annotations: { [MEMORY_HIGH_ANNOTATION]: `uint64 ${high}` },
  };
  const exec = (cmd: string, args: string[]): string => {
    if (cmd === "bash") return execFileSync(cmd, args, { encoding: "utf8", env });
    assert.deepEqual(args.slice(0, 2), ["inspect", CORE], "the tick only reads the container; its raise goes through the seam below");
    return `${JSON.stringify(host)}\n`;
  };
  const saved = [process.env.RMD_RESOURCE_POLICY_CONTAINER, process.env.RMD_RESOURCE_POLICY_ROLE];
  delete process.env.RMD_RESOURCE_POLICY_CONTAINER;
  delete process.env.RMD_RESOURCE_POLICY_ROLE;
  t.after(() => {
    for (const [key, value] of [["RMD_RESOURCE_POLICY_CONTAINER", saved[0]], ["RMD_RESOURCE_POLICY_ROLE", saved[1]]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const shipped = realDeployDeps({ installPath: root, stateRoot: root, daemonLabel: "d", serveLabel: "s", servePort: 1, uid: 1,
    ledgerPath: join(root, "ledger.ndjson"), log: () => {}, sleep: () => {}, execFile: exec });

  // The shipped reader sees one drift, the swap, and it only rises.
  const drift = shipped.resourcePolicyDrift!();
  assert.deepEqual(drift, [{ field: "MemorySwap", expected: (memory + 8192) * MIB, actual: (memory + 4096) * MIB }]);
  assert.equal(resourcePolicyOnlyRises(drift!), true);

  // The watchdog tick raises it on the running container and creates none.
  const steps: string[] = [];
  const raised: (readonly ResourcePolicyDrift[])[] = [];
  let restarts = 0;
  const deps = {
    log: (step: string) => steps.push(step),
    now: () => Date.parse("2026-12-25T12:00:00.000Z"), fetch: () => {}, installHead: () => HEAD, runningHead: () => HEAD,
    originMain: () => HEAD, markerPresent: () => false, autoMode: () => false, lastFailedHead: () => undefined,
    lastFailedAtMs: () => undefined, daemonAlive: () => true, stopPresent: () => false, imageBakedCommitsBehind: () => 0,
    resourcePolicyDrift: shipped.resourcePolicyDrift,
    raiseResourcePolicy: (d: readonly ResourcePolicyDrift[]) => {
      raised.push(d);
      host = { ...host, MemorySwap: d.find((x) => x.field === "MemorySwap")!.expected }; // docker update, as stored
    },
    dirtyFiles: () => [], incomingFiles: () => [], pullFf: () => {}, resetHard: () => {}, alert: () => {}, clearMarker: () => {},
    probeIdle: () => ({ workers: 0, inflightLocks: 0, worktreeLocks: 0 }),
    kickstart: () => { restarts++; }, waitBootHealth: () => ({ bootObserved: true, crashCount: 0 }),
    kickstartConsole: () => {}, consolePid: () => 1, waitConsoleUp: () => true, alertConsoleOnly: () => {},
  } as unknown as DeployDeps;
  const result = runDeployCycle(deps, { imageDriftOnly: true });
  assert.deepEqual([raised, restarts, result.deployed], [[drift], 0, false], result.reason);
  assert.ok(steps.includes("deploy.resource_policy_applied_live"), steps.join(","));
  assert.match(result.reason, /up-to-date/, "the raised swap leaves no recycle behind");
});
