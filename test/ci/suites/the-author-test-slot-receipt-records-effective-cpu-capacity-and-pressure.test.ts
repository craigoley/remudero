import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// @ts-expect-error The executable JavaScript module has no declaration file.
import { main } from "#scripts/preflight-author.mjs";
import { fixedClock } from "#src/lib/clock.js";
import * as slots from "#src/lib/test-slot.js";

const clock = fixedClock(1_800_000_000_000);
const MOUNT = "29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n";
const files: Record<string, string> = {
  "/proc/self/cgroup": "0::/group/leaf\n",
  "/proc/self/mountinfo": MOUNT,
  "/sys/fs/cgroup/group/leaf/cpu.max": "max 100000\n",
  "/sys/fs/cgroup/group/cpu.max": "150000 100000\n",
  "/sys/fs/cgroup/cpu.max": "400000 100000\n",
};
function readers(overrides: Record<string, string | undefined> = {}): slots.CpuObservationReaders {
  const entries = { ...files, ...overrides };
  return { platform: "linux", clock, allowedCpus: () => 8, cgroupNamespace: () => "cgroup:[4026531835]", load: () => [3, 2, 1],
    pressure: () => "some avg10=12.50 avg60=9.00 avg300=1.00 total=99\nfull avg10=99.99 avg60=0 total=0\n",
    readFile: path => {
      const value = entries[path];
      if (value === undefined) throw new Error(`unreadable ${path}`);
      return value;
    } };
}

test("W1-T12301 criterion 1: visible ancestor quotas cap effective CPU capacity", () => {
  const capacity = slots.effectiveCpuCapacity(readers());
  assert.equal(capacity.allowedCpus, 8);
  assert.equal(capacity.effectiveCores, 1.5, "the intermediate ancestor caps an unlimited leaf");
  assert.equal(capacity.capacityBasis, "allowed-online-and-visible-cgroup-v2");
  assert.deepEqual(capacity.unknownReasons, []);
  assert.deepEqual(capacity.visibleQuotas.map(quota => quota.cores), ["max", 1.5, 4]);
  assert.equal(slots.effectiveCpuCapacity(readers({ "/sys/fs/cgroup/cpu.max": "50000 100000" })).effectiveCores, 0.5);
  const unlimited = readers({ "/sys/fs/cgroup/group/cpu.max": "max 100000", "/sys/fs/cgroup/cpu.max": "max 100000" });
  assert.equal(slots.effectiveCpuCapacity(unlimited).effectiveCores, 8);
  assert.equal(slots.effectiveCpuCapacity({ ...readers(), allowedCpus: () => 1 }).effectiveCores, 1);
  assert.equal(slots.effectiveCpuCapacity(readers({ "/sys/fs/cgroup/group/leaf/cpu.max": "25000 100000" })).effectiveCores, 0.25);
  const hidden = slots.effectiveCpuCapacity(readers({
    "/proc/self/mountinfo": MOUNT.replace(" / /sys", " /group /sys"),
    "/sys/fs/cgroup/leaf/cpu.max": "max 100000", "/sys/fs/cgroup/cpu.max": "150000 100000",
  }));
  assert.deepEqual(hidden.visibleQuotas.map(quota => quota.cores), ["max", 1.5]);
  assert.equal(hidden.effectiveCores, "UNKNOWN", "valid visible quotas do not resolve hidden ancestors");
  assert.equal(hidden.capacityBasis, "unknown");
  assert.deepEqual(hidden.unknownReasons, ["parent cgroup quotas hidden above the visible root"]);

  for (const invalid of [undefined, "garbage", "max 0", "0 100000", "-1 100000", "1 2 extra", "1 9007199254740992"]) {
    const unknown = slots.effectiveCpuCapacity(readers({ "/sys/fs/cgroup/group/cpu.max": invalid }));
    assert.equal(unknown.effectiveCores, "UNKNOWN", String(invalid));
    assert.equal(unknown.capacityBasis, "unknown");
    assert.ok(unknown.unknownReasons.some(reason => reason.includes("/group/cpu.max")));
    assert.equal(unknown.visibleQuotas[2]?.cores, 4, "readable quotas remain diagnostic");
  }
  for (const overrides of [
    { "/proc/self/mountinfo": "29 23 0:26 /group /sys/fs/cgroup rw - cgroup2 cgroup rw\n" },
    { "/proc/self/cgroup": "0::/../hidden/leaf\n" },
    { "/proc/self/cgroup": "2:cpu:/legacy\n" },
    { "/proc/self/mountinfo": "" },
    { "/proc/self/mountinfo": undefined },
    { "/proc/self/cgroup": undefined },
    { "/sys/fs/cgroup/cpu.max": undefined },
  ]) {
    const unknown = slots.effectiveCpuCapacity(readers(overrides));
    assert.equal(unknown.effectiveCores, "UNKNOWN");
    assert.equal(unknown.capacityBasis, "unknown");
    assert.ok(unknown.unknownReasons.length > 0);
  }
  const escaped = readers({ "/proc/self/mountinfo": MOUNT.replace("/sys/fs/cgroup", "/sys/fs/cgroup\\040space"),
    "/sys/fs/cgroup space/group/leaf/cpu.max": "max 100000", "/sys/fs/cgroup space/group/cpu.max": "100000 100000",
    "/sys/fs/cgroup space/cpu.max": "max 100000" });
  assert.equal(slots.effectiveCpuCapacity(escaped).effectiveCores, 1);
  for (const cgroupNamespace of [() => "cgroup:[4999999999]", () => undefined, () => { throw new Error("namespace denied"); }]) {
    const namespaced = slots.effectiveCpuCapacity({ ...readers(), cgroupNamespace });
    assert.equal(namespaced.effectiveCores, "UNKNOWN", "namespace-hidden parents cannot be inferred unlimited");
    assert.equal(namespaced.capacityBasis, "unknown");
    assert.ok(namespaced.unknownReasons.some(reason => reason.includes("/proc/self/ns/cgroup")));
    assert.deepEqual(namespaced.visibleQuotas.map(quota => quota.cores), ["max", 1.5, 4]);
  }
});

test("W1-T12301 criterion 2: author receipt preserves structured CPU observations", t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  for (const state of ["known", "hidden", "unreadable"]) {
    const unknown = state !== "known";
    const root = mkdtempSync(join(tmpdir(), "rmd-cpu-receipt-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    // Minimal author inputs; Git and phase execution are injected, while queue, lease and receipt writing are real.
    for (const path of ["scripts", "test", "node_modules/.bin", "node_modules/fixture", "slots"]) mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, ".nvmrc"), process.versions.node);
    writeFileSync(join(root, "test/leaf.test.ts"), "export {};\n");
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/fixture": { version: "1.0.0" } } }));
    writeFileSync(join(root, "node_modules/fixture/package.json"), '{"version":"1.0.0"}');
    for (const tool of ["tsx", "tsc", "commitlint"]) writeFileSync(join(root, "node_modules/.bin", tool), "fixture tool");
    const input = readers(state === "hidden" ? { "/proc/self/mountinfo": MOUNT.replace(" / /sys", " /group /sys"),
      "/sys/fs/cgroup/leaf/cpu.max": "max 100000", "/sys/fs/cgroup/cpu.max": "150000 100000" } :
      state === "unreadable" ? { "/sys/fs/cgroup/group/cpu.max": undefined } : {});
    let lease: slots.TestSlotLease | undefined;
    const spawn = (file: string, args: string[]) => {
      let stdout = "";
      if (file === "git") {
        if (args[0] === "config") return { status: 1, stdout: "", stderr: "" };
        if (args.includes("--is-inside-work-tree")) stdout = "true";
        else if (args.includes("--is-shallow-repository")) stdout = "false";
        else if (args.includes("--abbrev-ref")) stdout = "run-unfiled-fixture";
        else if (args[0] === "rev-parse") stdout = (args[1] === "HEAD" ? "a" : "b").repeat(40);
        else if (args[0] === "diff") stdout = "src/leaf.ts\0";
      }
      return { status: 0, stdout, stderr: "" };
    };
    const status = main([], { root, spawn,
      select: () => ({ fullRun: false, suites: ["test/leaf.test.ts"], reasons: [] }),
      host: () => {
        if (lease) throw new Error("fixture stops after admission");
        return { cores: 8, load1: 0, headroomBytes: 32 * 1024 ** 3 };
      },
      testSlot: { dir: join(root, "slots"), slots: 1, waitBoundMs: 0, memoryHeadroom: () => 32 * 1024 ** 3,
        load: () => ({ cores: 8, load1: 0 }), cpuObservationReaders: input, log: () => {},
        memoryTotal: () => 32 * 1024 ** 3 },
      enqueueTestSlot: (label: string, options: slots.TestSlotOptions) => {
        const queue = slots.enqueueTestSlot(label, options);
        return { ...queue, admit: () => (lease = queue.admit()) };
      },
    });
    const receipt = JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8"));
    assert.equal(status, 1);
    assert.equal(receipt.error, "fixture stops after admission", JSON.stringify(receipt));
    assert.ok(lease);
    assert.equal(lease.outcome, "acquired");
    assert.equal(lease.concurrency, 6, "telemetry leaves the legacy admission width unchanged");
    const observation = lease.cpuObservation;
    assert.ok(observation, "an acquired lease carries the observation");
    assert.deepEqual(receipt.testSlot.cpuObservation, observation, "the production receipt keeps every structured field");
    assert.equal(observation.load.load1, 3);
    assert.equal(observation.load.perEffectiveCore, unknown ? "UNKNOWN" : 2);
    assert.equal(observation.effectiveCores, unknown ? "UNKNOWN" : 1.5);
    assert.equal(observation.capacityBasis, unknown ? "unknown" : "allowed-online-and-visible-cgroup-v2");
    assert.equal(observation.psiSome.avg10, 12.5);
    assert.equal(observation.psiSome.source, "/proc/pressure/cpu some avg10");
    assert.equal(observation.psiSome.scope, "system");
    assert.equal(observation.load.source, "os.loadavg()[0]");
    assert.equal(observation.load.scope, "system");
    assert.equal(observation.observedAt, clock.iso());
    assert.equal(observation.psiSome.observedAt, clock.iso());
    assert.equal(observation.load.observedAt, clock.iso());
    assert.equal(observation.unknownReasons.length > 0, unknown);
    assert.equal(observation.load.unknownReasons.length > 0, unknown);
  }
});

test("CPU telemetry preserves unreadable and unsupported inputs and ignores PSI full", () => {
  for (const allowedCpus of [() => NaN, () => 0, () => { throw new Error("affinity denied"); }]) {
    const capacity = slots.effectiveCpuCapacity({ ...readers(), allowedCpus });
    assert.equal(capacity.allowedCpus, "UNKNOWN");
    assert.equal(capacity.effectiveCores, "UNKNOWN");
    assert.ok(capacity.unknownReasons.some(reason => reason.includes("allowed online CPUs")));
  }
  for (const pressure of [() => "full avg10=10.00 total=1\n", () => "some avg10=101.00 total=1\n", () => { throw new Error("pressure denied"); }]) {
    const observed = slots.readCpuObservation({ ...readers(), pressure });
    assert.equal(observed.psiSome.avg10, "UNKNOWN");
    assert.ok(observed.psiSome.unknownReasons.length > 0);
  }
  for (const load of [() => [], () => [-1], () => [NaN], () => { throw new Error("load denied"); }]) {
    const observed = slots.readCpuObservation({ ...readers(), load });
    assert.equal(observed.load.load1, "UNKNOWN");
    assert.equal(observed.load.perEffectiveCore, "UNKNOWN");
    assert.ok(observed.load.unknownReasons.length > 0);
  }
  const unsupported = slots.readCpuObservation({ ...readers(), platform: "darwin" });
  assert.equal(unsupported.effectiveCores, "UNKNOWN");
  assert.match(unsupported.unknownReasons.join(" "), /unsupported/);
  assert.equal(unsupported.psiSome.avg10, "UNKNOWN");
  assert.match(unsupported.psiSome.unknownReasons.join(" "), /unsupported/);
  const windows = slots.readCpuObservation({ ...readers(), platform: "win32", load: () => [0, 0, 0] });
  assert.equal(windows.load.load1, "UNKNOWN", "Windows loadavg zeros represent an unsupported input");
  assert.match(windows.load.unknownReasons.join(" "), /unsupported/);
  const viaFile = slots.readCpuObservation({ ...readers({ "/proc/pressure/cpu": "some avg10=0.00 total=0\n" }), pressure: undefined });
  assert.equal(viaFile.psiSome.avg10, 0);
  assert.equal(slots.readCpuObservation({ ...readers(), pressure: undefined }).psiSome.avg10, "UNKNOWN");
  const native = slots.readCpuObservation();
  assert.equal(native.load.source, "os.loadavg()[0]");
  assert.equal(native.psiSome.scope, "system");
  assert.ok(Number.isFinite(Date.parse(native.observedAt)));
});
