/**
 * A LIMIT THAT ONLY ROSE REBUILT THE WHOLE CONTAINER.
 *
 * OBSERVED 2026-11-20: the memory policy gave core's container a few hundred MiB more. The watchdog read that as drift and
 * rebuilt the container for it alone, twice in one day, with 51 and 12.5 minutes in which no work was started. Docker raises
 * a limit on a running container and keeps it. The tick runs here with injected seams, and its shipped raise runs the real
 * shell against a fake docker and cgroup folder.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { applyResourcePolicyLive, realDeployDeps, resourcePolicyDriftFrom, resourcePolicyOnlyRises, runDeployCycle, type DeployDeps,
  type ResourcePolicyDrift } from "#src/lib/deployer.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 * 1024;
const HEAD = "c".repeat(40);
const NOW = Date.parse("2026-11-20T11:53:00.000Z");
const ROSE: ResourcePolicyDrift[] = [
  { field: "Memory", expected: 25932 * MIB, actual: 25250 * MIB },
  { field: "MemorySwap", expected: 30028 * MIB, actual: 29346 * MIB },
];

/** One watchdog tick on a current checkout. `drifts` answers each reading of the live limits in turn. */
function tick(over: Record<string, unknown> = {}, drifts: (ResourcePolicyDrift[] | undefined)[] = [ROSE, []], opts: { dryRun?: boolean } = {}) {
  const rows: { step: string; data: Record<string, unknown> }[] = [];
  const raised: (readonly ResourcePolicyDrift[])[] = [];
  let read = 0, restarts = 0;
  const deps = {
    log: (step: string, data: Record<string, unknown>) => rows.push({ step, data }),
    now: () => NOW, fetch: () => {}, installHead: () => HEAD, runningHead: () => HEAD, originMain: () => HEAD,
    markerPresent: () => false, autoMode: () => false, lastFailedHead: () => undefined, lastFailedAtMs: () => undefined,
    daemonAlive: () => true, stopPresent: () => false, imageBakedCommitsBehind: () => 0,
    resourcePolicyDrift: () => drifts[Math.min(read++, drifts.length - 1)],
    raiseResourcePolicy: (drift: readonly ResourcePolicyDrift[]) => { raised.push(drift); },
    dirtyFiles: () => [], incomingFiles: () => [], pullFf: () => {}, resetHard: () => {}, alert: () => {}, clearMarker: () => {},
    probeIdle: () => ({ workers: 0, inflightLocks: 0, worktreeLocks: 0 }),
    kickstart: () => { restarts++; }, waitBootHealth: () => ({ bootObserved: true, crashCount: 0 }),
    kickstartConsole: () => {}, consolePid: () => 1, waitConsoleUp: () => true, alertConsoleOnly: () => {},
    ...over,
  } as unknown as DeployDeps;
  const out = runDeployCycle(deps, { imageDriftOnly: true, ...opts });
  return { out, raised, restarts, steps: rows.map((r) => r.step), row: (step: string) => rows.find((r) => r.step === step)?.data };
}

test("W1-T13981 criterion 1: limits that only rose are raised on the running container and nothing restarts", () => {
  const t = tick();
  assert.deepEqual([t.raised, t.restarts, t.out.deployed], [[ROSE], 0, false], t.out.reason);
  assert.deepEqual(t.steps, ["deploy.resource_policy_applied_live", "deploy.skip"]);
  assert.deepEqual(t.row("deploy.resource_policy_applied_live"), { drift: ROSE });
  assert.match(t.out.reason, /up-to-date/, "the raised limits leave no recycle behind");
  assert.equal(resourcePolicyOnlyRises([{ field: "MemorySwap", expected: 9 * MIB, actual: 5 * MIB }]), true, "swap alone may rise");
  assert.equal(resourcePolicyOnlyRises([{ field: "CpuShares", expected: 2800, actual: 512 }]), true);
});

test("W1-T13981 criterion 2: a raise that fails or reads back off the policy recycles as before, and its row names the field", () => {
  const cases: [string, ReturnType<typeof tick>, RegExp][] = [
    ["docker refused", tick({ raiseResourcePolicy: () => { throw new Error("docker update refused"); } }), /docker update refused/],
    ["still drifts", tick({}, [ROSE, [ROSE[1]!]]), /off the policy \(MemorySwap\)/],
    ["unreadable after", tick({}, [ROSE, undefined]), /off the policy \(unreadable\)/],
  ];
  for (const [name, t, why] of cases) {
    assert.deepEqual([t.restarts, t.out.deployed], [1, true], name);
    assert.match(String(t.row("deploy.resource_policy_live_failed")!.error), why, name);
    assert.ok(!t.steps.includes("deploy.resource_policy_applied_live"), name);
  }
});

test("W1-T13981 criterion 3: a limit that falls, appears or shrinks the swap allowance, and any mixed drift, is never raised live", () => {
  const cases: [string, ResourcePolicyDrift[]][] = [
    ["memory falls", [{ field: "Memory", expected: 10 * MIB, actual: 20 * MIB }]],
    ["one of two falls", [ROSE[0]!, { ...ROSE[1]!, expected: MIB }]],
    ["no limit was set", [{ field: "Memory", expected: 10 * MIB, actual: 0 }]],
    ["swap was unlimited", [{ field: "MemorySwap", expected: 10 * MIB, actual: -1 }]],
    ["memory rises and memory-swap stays", [ROSE[0]!]],
    ["memory.high drifts beside it", [...ROSE, { field: "MemoryHigh", expected: 9 * MIB, actual: 8 * MIB }]],
  ];
  for (const [name, drift] of cases) {
    const t = tick({}, [drift]);
    assert.deepEqual([t.raised.length, t.restarts], [0, 1], name);
  }
  const mount = tick({ mountPlanDrift: () => [{ target: "/mnt/x", expected: "/a", actual: undefined }] });
  assert.deepEqual([mount.raised.length, mount.restarts], [0, 1], "a mount needs a new container anyway");
});

test("W1-T13981 criterion 4: STOP, a recent failure, a dry run and an unreadable limit decide as before", () => {
  for (const [name, over] of Object.entries({
    "STOP set": { stopPresent: () => true }, "STOP unknown": { stopPresent: () => undefined }, "failed a minute ago": { lastFailedAtMs: () => NOW - 60_000 },
  })) {
    const t = tick(over);
    assert.deepEqual([t.raised.length, t.restarts, t.steps], [0, 0, ["deploy.skip"]], name);
  }
  assert.deepEqual([tick({}, [undefined]).raised.length, tick({}, [undefined]).restarts], [0, 0]);
  const dry = tick({}, [ROSE], { dryRun: true });
  assert.deepEqual([dry.raised.length, dry.restarts], [0, 0]);
  // A due image keeps its own recycle once the limits are right.
  const image = tick({ imageBakedCommitsBehind: () => 1, newestBakedSha: () => HEAD, imagePublished: () => true });
  assert.deepEqual([image.raised.length, image.restarts], [1, 1]);
  assert.match(image.out.reason + JSON.stringify(image.steps), /applied_live/);
});

test("W1-T13981: the shipped raise writes the policy to docker and reads the live cgroup back", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}raise-live-`));
  const id = "c0de".padEnd(64, "0"), cg = join(root, "cg", "system.slice", `docker-${id}.scope`);
  try {
    for (const dir of [cg, join(root, "bin")]) mkdirSync(dir, { recursive: true });
    cpSync(join(REPO_ROOT, "deploy"), join(root, "deploy"), { recursive: true });
    let host = { Memory: 25250 * MIB, MemorySwap: 29346 * MIB, CpuShares: 2800, MemoryReservation: 0 };
    const live = (memory: number, swap: number) => {
      writeFileSync(join(cg, "memory.high"), "1\n");
      writeFileSync(join(cg, "memory.max"), `${memory}\n`);
      writeFileSync(join(cg, "memory.swap.max"), `${swap}\n`);
    };
    live(host.Memory, host.MemorySwap - host.Memory);
    writeFileSync(join(root, "bin", "docker"), `#!/usr/bin/env bash\necho ${id}\n`, { mode: 0o755 });
    const env = { PATH: `${join(root, "bin")}:${process.env.PATH}`, RMD_CGROUP_ROOT: join(root, "cg") };
    const updates: string[][] = [];
    let stores = true, applies = true;
    const exec = (cmd: string, args: string[]): string => {
      if (cmd === "bash") return execFileSync(cmd, args, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
      if (args[0] === "inspect") return JSON.stringify(host);
      updates.push(args);
      const flag = (name: string) => Number(args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1]);
      if (stores) host = { ...host, Memory: flag("memory") || host.Memory, MemorySwap: flag("memory-swap") || host.MemorySwap, CpuShares: flag("cpu-shares") || host.CpuShares };
      if (applies) live(host.Memory, host.MemorySwap - host.Memory);
      return "";
    };
    // The tick's own wiring, for a policy that gives the container 4 GiB more swap and leaves its memory alone.
    const swap = 33442 * MIB;
    const deps = realDeployDeps({ installPath: root, stateRoot: root, daemonLabel: "d", serveLabel: "s", servePort: 1, uid: 1,
      ledgerPath: join(root, "ledger.ndjson"), log: () => {}, sleep: () => {}, execFile: exec });
    const container = process.env.RMD_RESOURCE_POLICY_CONTAINER || "remudero-daemon";
    deps.raiseResourcePolicy!([{ field: "MemorySwap", expected: swap, actual: host.MemorySwap }]);
    assert.deepEqual(updates, [["update", `--memory=${25250 * MIB}`, `--memory-swap=${swap}`, container]]);
    assert.equal(readFileSync(join(cg, "memory.swap.max"), "utf8").trim(), String(swap - 25250 * MIB));
    assert.deepEqual(resourcePolicyDriftFrom(`--memory=25250m\n--memory-swap=33442m\n--cpu-shares=2800`, JSON.stringify(host)), []);

    // A weight alone touches no memory limit and needs no cgroup reading.
    applyResourcePolicyLive(exec, root, container, [{ field: "CpuShares", expected: 3000, actual: 2800 }]);
    assert.deepEqual(updates[1], ["update", "--cpu-shares=3000", container]);

    const more: ResourcePolicyDrift[] = [{ field: "MemorySwap", expected: swap + MIB, actual: swap }];
    applies = false;
    assert.throws(() => applyResourcePolicyLive(exec, root, container, more), /memory\.swap\.max reads 8589934592 after the update, not 8590983168/);
    stores = false;
    assert.throws(() => applyResourcePolicyLive(exec, root, container, [{ ...more[0]!, expected: swap + 2 * MIB }]), /MemorySwap reads \d+ after the update/);
    stores = true;
    writeFileSync(join(cg, "memory.swap.max"), "");
    assert.throws(() => applyResourcePolicyLive(exec, root, container, more), /memory\.swap\.max reads nothing/);
    assert.ok(existsSync(join(root, "deploy", "memory-high-tuner.sh")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
