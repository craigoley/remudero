/**
 * NO INSTANCE HAD A memory.high, AND EACH HARD CEILING WAS SIZED IN ISOLATION.
 *
 * OBSERVED 2026-10-09 on the 15.6 GiB fleet host: three build daemons at memory.max 8.6 GiB + 4 GiB
 * swap each and serve at 7.5 GiB, none with memory.high, so nothing pushed back until the host was
 * already swapping (600-2,300 pages/s, 23 OOM kills since boot). Operator ruling: SOFT LIMITS ONLY —
 * memory.max and swap stay exactly as they were (core's swap limit rose on 2026-12-25, W1-T18939); memory.high is added, sized from one host budget by
 * weight and never below an instance's observed working set. These drive the SHIPPED drift reader
 * (src/lib/deployer.ts), which evaluates deploy/resource-policy.sh through real bash; only docker is faked.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { INSTANCE_REGISTRY_FIXTURE } from "#test/helpers/registry-fixtures.js";
import {
  MEMORY_HIGH_ANNOTATION,
  decideDeployTrigger,
  readResourcePolicyDrift,
  resourcePolicyDriftFrom,
  type ResourcePolicyDrift,
} from "../src/lib/deployer.js";
import { readDaemonMemoryPolicy } from "../src/lib/daemon-memory-policy.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import { hostIndependentPolicyEnv } from "./helpers/host-independent-policy-env.js";

const MIB = 1024 * 1024;
const GB = 1e9;
const HOST_KB = 16371996; // the fleet host's MemTotal, read 2026-10-09 (15988 MiB)
const HOST_RESERVE_MIB = 2048;
/** Observed steady working sets, 2026-10-09: core main 4.5 GB + one tsc run 3.5 GB; serve ~5 GB. */
const INSTANCES = [
  { container: "remudero-daemon", role: "build", weight: 16, workingSet: 8.0 * GB },
  { container: "remudero-serve", role: "serve", weight: 10, workingSet: 5.0 * GB },
  { container: "remudero-console-daemon", role: "build", weight: 3, workingSet: 1.5 * GB },
  { container: "remudero-site-daemon", role: "build", weight: 2, workingSet: 1.0 * GB },
] as const;
const FOUR_CONTAINER_WEIGHTS = INSTANCES.map(({ container, weight }) => `${container}=${weight}`).join(" ");
/**
 * The most an IDLE site daemon was charged when its memory governor restarted it: the largest rss+swap
 * across all 189 site daemon.heap_pressure_exit rows from 2026-10-14T08:38Z to 2026-10-15T10:28Z
 * (share x budget_bytes; used heap 274 MiB at most, so no work in flight). Earlier rows on 10-14 ran
 * a 0.7 GB heap and are not an idle boot.
 */
const SITE_IDLE_BOOT_MAX_MIB = 942;
/** A 56 GiB host leaves enough budget for site's 2/47 share to clear its 2304 MiB floor. */
const BIG_HOST_MIB = 56 * 1024;
const BIG_BUDGET_MIB = BIG_HOST_MIB - HOST_RESERVE_MIB;
/** A container created before any policy: no limits, no annotations (Docker reports null). */
const BARE = { Memory: 0, MemorySwap: 0, CpuShares: 0, MemoryReservation: 0, Annotations: null };

function install(hostKb = HOST_KB): { root: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}memory-budget-`));
  mkdirSync(join(root, "deploy"), { recursive: true });
  copyFileSync(join(REPO_ROOT, "deploy", "resource-policy.sh"), join(root, "deploy", "resource-policy.sh"));
  writeFileSync(join(root, "meminfo"), `MemTotal:       ${hostKb} kB\nMemFree:          100000 kB\n`);
  // W1-T12027: pinned, so a host that runs the fleet does not answer for the fixture.
  return { root, env: { PATH: process.env.PATH, RMD_MEMINFO_PATH: join(root, "meminfo"), ...hostIndependentPolicyEnv(root) } };
}

function installBigHost(t: TestContext) {
  const fixture = install(BIG_HOST_MIB * 1024);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  return fixture;
}

/** Each instance's expected limits, read as drift against a bare container through the shipped reader. */
function policyOf(root: string, env: NodeJS.ProcessEnv, role: "serve" | "build", container: string) {
  const drift = readResourcePolicyDrift(
    (cmd, args) => (cmd === "bash" || (cmd === "env" && args.includes("bash")) ? execFileSync(cmd, args, { encoding: "utf8", env }) : JSON.stringify(BARE)),
    root,
    role,
    container,
  );
  assert.ok(drift, `${container}: the policy was unreadable`);
  const field = (f: ResourcePolicyDrift["field"]) => drift.find((d) => d.field === f)?.expected ?? 0;
  return { max: field("Memory"), swap: field("MemorySwap"), high: field("MemoryHigh") };
}

function registryHighs(root: string, env: NodeJS.ProcessEnv): number[] {
  const { instances } = parse(INSTANCE_REGISTRY_FIXTURE) as {
    instances: Record<string, { container_name: string; retired?: boolean }>;
  };
  return Object.values(instances)
    .filter((row) => row.retired !== true)
    .map(({ container_name }) => policyOf(root, env, "build", container_name).high);
}

/** W1-T11130: the observed working-set floors, which count as a container's peak until it has learned one. */
const FLOORS_MIB: Record<string, number> = { "remudero-daemon": 8192, "remudero-serve": 5632, "remudero-console-daemon": 2048, "remudero-site-daemon": 2304 };
/**
 * A container's memory.max under the shared host budget with nothing learned: the formula (host - reserve -
 * the OTHER containers' floors) when it covers the container's own peak, which with nothing learned is its
 * floor (criterion 2). Otherwise the host is overcommitted and, with no running container to keep a limit
 * from, the container keeps that floor (operator ruling 2026-11-04). No listed container is left without one.
 */
function sharedMax(hostMib: number, container: string, _role: "serve" | "build"): number {
  const others = INSTANCES.filter((i) => i.container !== container).reduce((sum, i) => sum + FLOORS_MIB[i.container]!, 0);
  return Math.max(hostMib - HOST_RESERVE_MIB - others, FLOORS_MIB[container]!);
}

test("each instance's memory.high sits above its working set and below its shared-budget memory.max, summing to the host budget where the working sets fit", () => {
  const { root, env } = install();
  const big = install(BIG_HOST_MIB * 1024);
  try {
    const hostMib = Math.floor(HOST_KB / 1024);
    const baseSwap = { build: 4096, serve: 2048 };
    // Each memory.max follows the shared budget (R1, W1-T11130), on the 15.6 GiB host too. Its floors exceed
    // that host's budget, so it is overcommitted there and each container keeps its own floor.
    for (const { container, role } of INSTANCES) {
      const p = policyOf(root, env, role, container);
      const max = sharedMax(hostMib, container, role);
      assert.equal(p.max, max * MIB, `${container}: memory.max is the shared budget's share, not total - 5120 - 2048`);
      const swap = container === "remudero-daemon" ? 8192 : baseSwap[role]; // W1-T18939: core alone has the larger limit
      assert.equal(p.swap, max > 0 ? (max + swap) * MIB : 0, `${container}: swap follows the ceiling`);
      assert.ok(p.high > 0, `${container}: memory.high is sized`);
      if (max > 0) assert.ok(p.high < p.max, `${container}: memory.high ${p.high / MIB} MiB below memory.max ${p.max / MIB} MiB`);
    }
    assert.ok(hostMib - 2048 - 5632 - 2048 - 2304 < FLOORS_MIB["remudero-daemon"]!, "positive control: core's formula is below its floor here");
    assert.equal(policyOf(root, env, "build", "remudero-daemon").max, FLOORS_MIB["remudero-daemon"]! * MIB);
    // On a 56 GiB host, memory.max is the same formula and memory.high clears each working set.
    for (const { container, role, workingSet } of INSTANCES) {
      const p = policyOf(big.root, big.env, role, container);
      assert.equal(p.max, sharedMax(BIG_HOST_MIB, container, role) * MIB, `${container}: memory.max on the big host`);
      assert.ok(p.high > 0 && p.high < p.max, `${container}: memory.high ${p.high / MIB} MiB below memory.max ${p.max / MIB} MiB`);
      assert.ok(p.high > workingSet, `${container}: memory.high ${p.high / MIB} MiB above its ${workingSet / GB} GB working set`);
    }

    // On a 56 GiB host, the registry instances and serve fit in the same budget.
    const highs = INSTANCES.map(({ container, role }) => policyOf(big.root, big.env, role, container).high);
    const sum = registryHighs(big.root, big.env).reduce((n, h) => n + h, highs[1]!);
    assert.ok(sum <= BIG_BUDGET_MIB * MIB, `memory.high sums to ${sum / MIB} MiB against a ${BIG_BUDGET_MIB} MiB budget`);
    assert.equal(highs[0], Math.floor(BIG_BUDGET_MIB * 16 / 47) * MIB, "core's high is its 16/47 weighted share");
    assert.ok(highs[0]! > highs[2]! && highs[0]! > highs[3]!, "core outweighs console and site");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(big.root, { recursive: true, force: true });
  }
});

test("W1-T19089 criterion 3: the registry instances' memory.high shares sum to at most the 56 GiB host budget", (t) => {
  const { root, env } = installBigHost(t);
  const highs = registryHighs(root, env);
  assert.equal(highs.length, 11);
  assert.ok(highs.every((high) => high > 0), "all registry instances have a memory.high");
  const serve = policyOf(root, env, "serve", "remudero-serve").high;
  assert.ok(serve > 0, "serve also draws from the budget");
  const sum = highs.reduce((total, high) => total + high, serve);
  assert.ok(sum <= BIG_BUDGET_MIB * MIB, `fleet memory.high sums to ${sum / MIB} MiB against a ${BIG_BUDGET_MIB} MiB budget`);
});

test("W1-T19089 criterion 4: on a 56 GiB host core's high is its 16/47 share and site's clears its 2304 MiB floor", (t) => {
  const { root, env } = installBigHost(t);
  assert.equal(policyOf(root, env, "build", "remudero-daemon").high, Math.floor(BIG_BUDGET_MIB * 16 / 47) * MIB);
  const site = policyOf(root, env, "build", "remudero-site-daemon").high;
  assert.equal(site, Math.floor(BIG_BUDGET_MIB * 2 / 47) * MIB);
  assert.ok(site > 2304 * MIB);
});

test("serve's weighted memory.high reaches 95 percent of its pinned memory.max on a large enough host", (t) => {
  const maxMib = 7680;
  const midHostMib = 32 * 1024;
  const shareMib = Math.floor((midHostMib - HOST_RESERVE_MIB) * 10 / 47);
  const capMib = Math.floor(maxMib * 95 / 100);
  for (const [hostMib, highMib] of [[midHostMib, shareMib], [BIG_HOST_MIB, capMib]] as const) {
    const { root, env } = install(hostMib * 1024);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { max, high } = policyOf(root, { ...env, RMD_SERVE_MEMORY_LIMIT_MIB: String(maxMib) }, "serve", "remudero-serve");
    assert.equal(max, maxMib * MIB, `serve's pinned memory.max on a ${hostMib} MiB host`);
    assert.equal(high, highMib * MIB, `serve's memory.high on a ${hostMib} MiB host`);
  }
});

test("W1-T19089 criterion 5: an operator's RMD_MEMORY_WEIGHTS override still replaces the default fleet list", (t) => {
  const { root, env } = installBigHost(t);
  const defaultHigh = policyOf(root, env, "build", "remudero-daemon").high;
  const override = { ...env, RMD_MEMORY_WEIGHTS: FOUR_CONTAINER_WEIGHTS };
  const overrideHigh = policyOf(root, override, "build", "remudero-daemon").high;
  assert.equal(overrideHigh, Math.floor(BIG_BUDGET_MIB * 16 / 31) * MIB);
  assert.ok(overrideHigh > defaultHigh, "using only the four configured weights increases core's share");
});

test("W1-T19089 criterion 6: a container named in neither the default nor the override takes the unlisted weight", (t) => {
  const { root, env } = installBigHost(t);
  for (const [weights, total] of [[undefined, 52], [FOUR_CONTAINER_WEIGHTS, 36]] as const) {
    const note = execFileSync("bash", [
      "-c", 'source "$1"; resource_policy_build_args remudero-unknown-daemon; printf "%s\\n" "$RESOURCE_POLICY_NOTE"',
      "policy", join(root, "deploy", "resource-policy.sh"),
    ], { encoding: "utf8", env: { ...env, RMD_MEMORY_WEIGHTS: weights, RMD_MEMORY_WEIGHT_UNLISTED: "5" } });
    assert.ok(note.includes(`memory.high ${Math.floor(BIG_BUDGET_MIB * 5 / total)} MiB = weight 5/${total}`), note);
  }
});

test("W1-T19089 criterion 7: on a 56 GiB host each of the four daemons' memory.high sits above its working set and below its memory.max", (t) => {
  const { root, env } = installBigHost(t);
  for (const { container, role, weight, workingSet } of INSTANCES) {
    const { max, high } = policyOf(root, env, role, container);
    assert.equal(high, Math.floor(BIG_BUDGET_MIB * weight / 47) * MIB, `${container} receives its weighted share`);
    assert.ok(high > workingSet && high < max, `${container}: ${workingSet} < ${high} < ${max}`);
  }
});

test("the site daemon's restart line clears an idle boot, so an idle site daemon does not restart in a loop", () => {
  // OBSERVED 2026-10-13 to 10-15: memory.high 1536 MiB put the governor's restart line at 768 MiB,
  // under an idle boot, so the site daemon restarted every few minutes doing no work. The memory-high
  // tuner never goes below the policy value, so the policy is the lowest line the daemon can see.
  const { root, env } = install();
  try {
    const { restartShare } = readDaemonMemoryPolicy(join(REPO_ROOT, "plan", "policy.yaml")).policy;
    const { high } = policyOf(root, env, "build", "remudero-site-daemon");
    const lineMib = (high / MIB) * restartShare;
    assert.ok(
      lineMib > SITE_IDLE_BOOT_MAX_MIB,
      `site memory.high ${high / MIB} MiB x restartShare ${restartShare} = ${lineMib} MiB, at or under an idle boot's ${SITE_IDLE_BOOT_MAX_MIB} MiB`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a container whose memory.high differs from the policy is due a recycle naming MemoryHigh", () => {
  const { root, env } = install();
  try {
    const expectedArgs = execFileSync(
      "bash",
      ["-c", 'source "$1"; resource_policy_build_args remudero-daemon; printf "%s\\n" "${RESOURCE_POLICY_BUILD_ARGS[@]}"', "p", join(root, "deploy", "resource-policy.sh")],
      { encoding: "utf8", env },
    );
    const { max, high, swap } = policyOf(root, env, "build", "remudero-daemon");
    const limits = { Memory: max, MemorySwap: swap, CpuShares: 2800, MemoryReservation: 0 };

    // Every limit on the policy but memory.high absent (Docker's null annotations): drift, and the
    // watchdog tick recycles through the existing create-drift path.
    const missing = resourcePolicyDriftFrom(expectedArgs, JSON.stringify({ ...limits, Annotations: null }));
    assert.deepEqual(missing, [{ field: "MemoryHigh", expected: high, actual: 0 }]);
    const d = decideDeployTrigger({
      markerPresent: false, autoMode: false, installHead: "c", originMain: "c", runningHead: "c",
      daemonAlive: true, stopPresent: false, imageDriftOnly: true, imageBakedCommitsBehind: 0,
      resourcePolicyDrift: missing,
    });
    assert.equal(d.deploy, true, d.reason);
    assert.match(d.reason, new RegExp(`automatic resource-policy recycle: MemoryHigh expected=${high} actual=0`));

    // A stale value is drift too; the policy's own value is not.
    const stale = resourcePolicyDriftFrom(expectedArgs, JSON.stringify({ ...limits, Annotations: { [MEMORY_HIGH_ANNOTATION]: `uint64 ${high - MIB}` } }));
    assert.deepEqual(stale, [{ field: "MemoryHigh", expected: high, actual: high - MIB }]);
    assert.deepEqual(resourcePolicyDriftFrom(expectedArgs, JSON.stringify({ ...limits, Annotations: { [MEMORY_HIGH_ANNOTATION]: `uint64 ${high}` } })), []);
    // An annotation in a shape the launcher never writes is UNKNOWN — never a recycle storm.
    assert.equal(resourcePolicyDriftFrom(expectedArgs, JSON.stringify({ ...limits, Annotations: { [MEMORY_HIGH_ANNOTATION]: "5G" } })), undefined);
    assert.equal(resourcePolicyDriftFrom(expectedArgs, JSON.stringify({ ...limits, Annotations: "MemoryHigh" })), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
