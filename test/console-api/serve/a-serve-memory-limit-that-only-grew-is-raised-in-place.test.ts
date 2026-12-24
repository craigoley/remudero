/**
 * A POLICY 273 MiB LARGER REPLACED THE CONSOLE FOUR MINUTES AFTER IT RAN OUT OF MEMORY.
 *
 * OBSERVED 2026-12-24: the kernel killed two of serve's processes at 14:24:05Z. The shared memory budget then gave serve
 * 273 MiB more, and at 14:27:53Z the watchdog tick replaced the container for that alone: a second cold start. Docker
 * raises a limit on a running container and keeps it, so a limit that only grew needs no replace. The pass runs here with
 * injected seams, and its shipped wiring runs the real shell against a fake docker, systemctl and cgroup folder.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MEMORY_HIGH_ANNOTATION, resourcePolicyDriftFrom, type DeployDeps, type ResourcePolicyDrift } from "#src/lib/deployer.js";
import { SERVE_POLICY_CONTAINER, realServePolicyDeps, runServePolicyCycle, servePolicyGrowth } from "#src/lib/serve-policy-convergence.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 * 1024;
const TICK = { imageDriftOnly: true };
/** The drift the tick read at 14:27:53Z. */
const GREW: ResourcePolicyDrift[] = [
  { field: "Memory", expected: 7953 * MIB, actual: 7680 * MIB },
  { field: "MemorySwap", expected: 10001 * MIB, actual: 9728 * MIB },
  { field: "MemoryHigh", expected: 7555 * MIB, actual: 7296 * MIB },
];

function pass(over: Partial<Record<string, unknown>> = {}, drifts: (ResourcePolicyDrift[] | undefined)[] = [GREW, []], opts = {}) {
  const rows: { step: string; data: Record<string, unknown> }[] = [];
  let read = 0, replaces = 0, grows = 0;
  const deps = {
    log: (step: string, data: Record<string, unknown>) => rows.push({ step, data }),
    now: () => Date.parse("2026-12-24T14:27:53.000Z"),
    stopPresent: () => false, pausePresent: () => false, serveHandoffInProgress: () => false, serveHealthy: () => true,
    servePolicyLastFailedAtMs: () => undefined,
    servePolicyDrift: () => drifts[Math.min(read++, drifts.length - 1)],
    growServe: () => { grows++; },
    replaceServe: () => { replaces++; },
    ...over,
  } as unknown as DeployDeps;
  const out = runServePolicyCycle(deps, { ...TICK, ...opts });
  return { out, rows, steps: rows.map((r) => r.step), replaces, grows };
}

test("W1-T18693 criterion 1: a serve memory limit that only grew is raised on the running container and nothing is replaced", () => {
  const grew = pass();
  assert.deepEqual([grew.grows, grew.replaces, grew.out.replaced], [1, 0, false], grew.out.reason);
  assert.deepEqual(grew.steps, ["deploy.serve_policy_grown"]);
  assert.deepEqual(grew.rows[0]!.data.drift, GREW);
  // A new image that still waits out the restart spacing is not pulled forward by the limit that grew beside it.
  const image = pass({ serveImageDrift: () => ({ expected: "b", actual: "a" }), serveLastRestartAtMs: () => Date.parse("2026-12-24T14:20:15.000Z") });
  assert.deepEqual([image.grows, image.replaces], [1, 0]);
  assert.deepEqual(image.steps, ["deploy.serve_policy_grown", "deploy.serve_policy_held"]);
});

test("W1-T18693 criterion 2: a raise that fails or reads back off the policy falls back to the replace, and the row says why", () => {
  const threw = pass({ growServe: () => { throw new Error("docker update refused"); } });
  assert.equal(threw.replaces, 1);
  assert.deepEqual(threw.steps, ["deploy.serve_policy_replace", "deploy.serve_policy_replaced"]);
  assert.match(String(threw.rows[0]!.data.reason), /raising the limits on the running container failed: docker update refused/);
  const off = pass({}, [GREW, [GREW[2]!], []]);
  assert.equal(off.replaces, 1);
  assert.match(String(off.rows[0]!.data.reason), /read back off the policy \(MemoryHigh expected=/);
  const unread = pass({}, [GREW, undefined, []]);
  assert.equal(unread.replaces, 1);
  assert.match(String(unread.rows[0]!.data.reason), /\(unreadable\)/);
});

test("W1-T18693 criterion 3: a limit that shrinks, appears, goes away or drifts beside another field still replaces the container", () => {
  assert.equal(servePolicyGrowth(GREW), true);
  const cases: [string, ResourcePolicyDrift[] | undefined][] = [
    ["shrinks", GREW.map((d) => ({ ...d, expected: d.actual, actual: d.expected }))],
    ["appears", GREW.map((d) => ({ ...d, actual: 0 }))],
    ["goes away", GREW.map((d) => ({ ...d, expected: 0 }))],
    ["another field", [...GREW, { field: "CpuShares", expected: 512, actual: 256 }]],
    ["memory without its swap", [GREW[0]!]],
  ];
  for (const [name, drift] of cases) {
    const r = pass({}, [drift, []]);
    assert.deepEqual([r.grows, r.replaces], [0, 1], name);
  }
  assert.equal(servePolicyGrowth([]) || servePolicyGrowth(undefined), false);
  // STOP, PAUSE, an unhealthy serve and a dry run hold the raise as they hold the replace.
  for (const over of [{ stopPresent: () => true }, { pausePresent: () => undefined }, { serveHealthy: () => false }]) {
    const r = pass(over);
    assert.deepEqual([r.grows, r.replaces], [0, 0], JSON.stringify(Object.keys(over)));
  }
  assert.equal(pass({}, [GREW], { dryRun: true }).grows, 0);
});

/** serve's running container: a cgroup folder, and a docker whose stored limits `docker update` changes. */
function host() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-grows-`));
  const id = "5e7e".padEnd(64, "0");
  const cg = join(root, "cg", "system.slice", `docker-${id}.scope`);
  for (const dir of [cg, join(root, "bin"), join(root, "state"), join(root, ".remudero")]) mkdirSync(dir, { recursive: true });
  cpSync(join(REPO_ROOT, "deploy"), join(root, "deploy"), { recursive: true });
  writeFileSync(join(root, ".remudero", "daemon-instances.yaml"),
    `instances:\n  core:\n    repo: remudero\n    primary: true\n    container_name: remudero-daemon\n    state_dir: ${root}\n`);
  writeFileSync(join(root, "meminfo"), "MemTotal: 67108864 kB\n");
  const stored = join(root, "limits"), calls = join(root, "calls");
  writeFileSync(calls, "");
  writeFileSync(stored, `${7680 * MIB} ${9728 * MIB}`);
  writeFileSync(join(cg, "memory.max"), `${7680 * MIB}\n`);
  writeFileSync(join(cg, "memory.high"), `${3000 * MIB}\n`);
  const fake = (name: string, body: string) => {
    writeFileSync(join(root, "bin", name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(root, "bin", name), 0o755);
  };
  fake("docker", `echo "docker $*" >> '${calls}'
case "$1 $*" in
  "update "*) m="\${2#--memory=}"; echo "$m \${3#--memory-swap=}" > '${stored}'; [ -e '${root}/stuck' ] || echo "$m" > '${cg}/memory.max' ;;
  *HostConfig*) read -r m s < '${stored}'
    printf '{"Memory":%s,"MemorySwap":%s,"CpuShares":4096,"MemoryReservation":0,"Annotations":{"${MEMORY_HIGH_ANNOTATION}":"uint64 ${3000 * MIB}"}}' "$m" "$s" ;;
  *.Id*) echo ${id} ;;
  *) exit 1 ;;
esac`);
  fake("systemctl", `echo "systemctl $*" >> '${calls}'; [ -e '${root}/deaf' ] || echo "\${4#MemoryHigh=}" > '${cg}/memory.high'`);
  const env = { PATH: `${join(root, "bin")}:${process.env.PATH}`, RMD_CGROUP_ROOT: join(root, "cg"), RMD_MEMINFO_PATH: join(root, "meminfo"),
    RMD_MEMORY_HIGH_SUDO: "env", RMD_INSTANCE_REGISTRY: "", RMD_SERVE_MEMORY_LIMIT_MIB: "7953" };
  const seams = realServePolicyDeps({ installPath: root, stateRoot: root },
    (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }));
  const read = (file: string) => readFileSync(join(cg, file), "utf8").trim();
  return { root, cg, calls, seams, read, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("W1-T18693 criterion 4: the shipped raise sets the stored and the live limits, and a restart that loses memory.high reads as drift again", () => {
  const h = host();
  try {
    const drift = h.seams.servePolicyDrift!()!;
    assert.deepEqual(drift.map((d) => d.field), ["Memory", "MemorySwap", "MemoryHigh"]);
    assert.equal(servePolicyGrowth(drift), true);
    const high = drift[2]!.expected;
    h.seams.growServe!(drift);
    assert.equal(h.read("memory.max"), String(7953 * MIB));
    assert.equal(h.read("memory.high"), String(high));
    assert.match(readFileSync(h.calls, "utf8"), new RegExp(`docker update --memory=${7953 * MIB} --memory-swap=${drift[1]!.expected} ${SERVE_POLICY_CONTAINER}`));
    assert.deepEqual(h.seams.servePolicyDrift!(), [], "the old annotation is current while the live value is on the policy");

    // A restart keeps docker's stored limits and starts memory.high from the annotation.
    writeFileSync(join(h.cg, "memory.high"), `${3000 * MIB}\n`);
    const again = h.seams.servePolicyDrift!()!;
    assert.deepEqual(again, [{ field: "MemoryHigh", expected: high, actual: 3000 * MIB }]);
    writeFileSync(h.calls, "");
    h.seams.growServe!(again);
    assert.doesNotMatch(readFileSync(h.calls, "utf8"), /docker update/, "a limit that is on the policy is not written");
    assert.deepEqual(h.seams.servePolicyDrift!(), []);

    // A value the tuner raised further is never lowered.
    writeFileSync(join(h.cg, "memory.high"), `${high + MIB}\n`);
    h.seams.growServe!(again);
    assert.equal(h.read("memory.high"), String(high + MIB));
  } finally {
    h.done();
  }
});

test("W1-T18693 criterion 5: the shipped raise fails when a limit does not read back or cannot be read", () => {
  const h = host();
  try {
    const drift = h.seams.servePolicyDrift!()!;
    writeFileSync(join(h.root, "stuck"), "");
    assert.throws(() => h.seams.growServe!(drift), /memory\.max reads '8053063680' after the update/);
    assert.equal(h.read("memory.high"), String(3000 * MIB), "nothing further is written after a failure");
    rmSync(join(h.root, "stuck"));
    writeFileSync(join(h.root, "deaf"), "");
    assert.throws(() => h.seams.growServe!(drift), /memory\.high reads '3145728000' after the write/);
    writeFileSync(join(h.cg, "memory.high"), "max\n");
    assert.throws(() => h.seams.growServe!(drift), /memory\.high reads 'max', not a number/);
    assert.throws(() => h.seams.growServe!([{ ...drift[2]!, expected: 1.5 }]), /'1\.5' is not a byte count/);
    rmSync(h.cg, { recursive: true });
    assert.throws(() => h.seams.growServe!(drift), /no running container with a readable cgroup/);
    // With no live value to read, the annotation alone decides, as before.
    assert.ok(h.seams.servePolicyDrift!()!.some((d) => d.field === "MemoryHigh"));
  } finally {
    h.done();
  }
  const config = JSON.stringify({ Memory: 0, MemorySwap: 0, CpuShares: 0, MemoryReservation: 0, Annotations: null });
  assert.equal(resourcePolicyDriftFrom(`--annotation=${MEMORY_HIGH_ANNOTATION}=uint64 100\nlive-memory-high=100`, config)!.length, 1,
    "a container with no memory.high annotation is still drift");
});
