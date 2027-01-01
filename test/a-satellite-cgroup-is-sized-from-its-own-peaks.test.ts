/**
 * W1-T8889: a satellite daemon's memory.high comes from its own recorded cgroup memory.peak, not from a fixed
 * floor, and the peak is recorded where the shared memory.max budget reads it. These drive the SHIPPED
 * deploy/resource-policy.sh and deploy/memory-high-tuner.sh through real bash; docker is faked.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const POLICY = join(REPO_ROOT, "deploy", "resource-policy.sh");
const TUNER = join(REPO_ROOT, "deploy", "memory-high-tuner.sh");
const MIB = 1024 * 1024;
const CONSOLE = "remudero-console-daemon", SITE = "remudero-site-daemon", CORE = "remudero-daemon";

function host(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "satellite-memory-high");
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  // No systemd here: the tuner falls back to writing the fixture cgroup file.
  writeFileSync(join(dir, "bin", "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(dir, "meminfo"), `MemTotal: ${32768 * 1024} kB\nMemAvailable: 9216000 kB\n`);
  writeFileSync(join(dir, "vmstat"), "pswpin 5000\nallocstall_normal 30\n");
  writeFileSync(join(dir, "psi"), "full avg10=0.00 avg60=0.00 avg300=0.00 total=1\n");
  return dir;
}

/** One running container: its cgroup tree, and a fake docker that knows only it. */
function running(dir: string, container: string, peakMib: number, highMib: number) {
  const id = "c0ffee".padEnd(64, "0");
  const cg = join(dir, "cgroup", "system.slice", `docker-${id}.scope`);
  mkdirSync(cg, { recursive: true });
  const files: Record<string, string> = {
    "memory.peak": `${peakMib * MIB}`, "memory.high": `${highMib * MIB}`, "memory.max": `${8820 * MIB}`,
    "memory.events": "high 1124", "memory.current": `${highMib * MIB}`, "memory.swap.current": "0",
    "memory.swap.max": `${4096 * MIB}`,
    "memory.stat": `anon ${MIB}\nfile ${4096 * MIB}\ninactive_file ${4096 * MIB}\nworkingset_refault_anon 9\nworkingset_refault_file 25000`,
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cg, name), `${text}\n`);
  writeFileSync(join(dir, "bin", "docker"),
    `#!/bin/sh\ncase "$1" in inspect) [ "$4" = ${container} ] && echo ${id} && exit 0; exit 1;; ps) echo "${container} ${id}";; esac\n`,
    { mode: 0o755 });
  return { id, cg };
}

function env(dir: string): NodeJS.ProcessEnv {
  return {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`, STATE_DIR: dir, RMD_INSTANCE_REGISTRY: "",
    RMD_MEMINFO_PATH: join(dir, "meminfo"), RMD_CGROUP_ROOT: join(dir, "cgroup"),
    RMD_VMSTAT_PATH: join(dir, "vmstat"), RMD_HOST_PSI_MEMORY_PATH: join(dir, "psi"),
    RMD_MEMORY_HIGH_SUDO: "env",
  };
}

/** What a launcher gets for `container`: the policy floor and the starting memory.high, in MiB. */
function launch(dir: string, container: string, overrides: NodeJS.ProcessEnv = {}) {
  const run = spawnSync("bash", ["-c", 'source "$1"; resource_policy_build_args "$2"; echo "$RP_HIGH_POLICY $RP_HIGH"', "p", POLICY, container],
    { encoding: "utf8", env: { ...env(dir), ...overrides } });
  assert.equal(run.status, 0, run.stderr);
  const [floor, start] = run.stdout.trim().split(" ").map(Number);
  return { floor, start };
}

test("W1-T8889: a satellite cgroup is sized from its own peaks", (t) => {
  // Nothing learned: the RMD_MEMORY_HIGH_FLOORS entry holds, as before.
  const fresh = host(t);
  assert.deepEqual(launch(fresh, CONSOLE), { floor: 2048, start: 2048 });
  assert.deepEqual(launch(fresh, SITE), { floor: 2304, start: 2304 });

  // A running satellite's memory.peak is recorded where the shared budget reads it, and sizes its high:
  // above the old floor (console) and below it (site). The floor left is the weight share alone.
  for (const [container, peak, share] of [[CONSOLE, 2672, 1960], [SITE, 1792, 1307]] as const) {
    const dir = host(t);
    running(dir, container, peak, 2048);
    assert.deepEqual(launch(dir, container), { floor: share, start: peak });
    const record = JSON.parse(readFileSync(join(dir, "state", `memory-peak-${container}.json`), "utf8"));
    assert.deepEqual(record, { container, peak_mib: peak });
  }

  // A recycle without a running container uses the saved peak and keeps a larger tuner value.
  const saved = host(t);
  writeFileSync(join(saved, "state", `memory-peak-${SITE}.json`), JSON.stringify({ container: SITE, peak_mib: 1792 }));
  assert.deepEqual(launch(saved, SITE), { floor: 1307, start: 1792 });
  writeFileSync(join(saved, "state", `memory-high-tuned-${SITE}.json`), JSON.stringify({ container: SITE, high_mib: 2560 }));
  assert.deepEqual(launch(saved, SITE), { floor: 1307, start: 2560 });
  // The existing hard-ceiling clamp applies even when the recorded peak is larger than an override.
  assert.deepEqual(launch(saved, SITE, { RMD_SITE_MEMORY_LIMIT_MIB: "2000" }), { floor: 1307, start: 1900 });
  // A peer's record must not replace this satellite's bootstrap floor.
  assert.deepEqual(launch(saved, CONSOLE), { floor: 2048, start: 2048 });

  // The core daemon keeps its share-or-floor whatever it has recorded.
  const core = host(t);
  running(core, CORE, 3000, 10457);
  assert.deepEqual(launch(core, CORE), { floor: 10457, start: 10457 });

  // A throttled, refaulting satellite grows from where it is, and the step is ledgered.
  const dir = host(t);
  const { id, cg } = running(dir, CONSOLE, 2048, 2048);
  writeFileSync(join(dir, "bin", "date"),
    '#!/bin/sh\ncase "$2" in +%s) echo 1800000000;; *) echo 2027-01-15T08:00:00Z;; esac\n', { mode: 0o755 });
  writeFileSync(join(dir, "state", `memory-high-sample-${CONSOLE}.txt`), `v1 ${1800000000 - 300} ${id} 1000 7000 5000 30 0\n`);
  const tick = spawnSync("bash", [TUNER, "--container", CONSOLE, "--state-dir", dir], { encoding: "utf8", env: env(dir) });
  assert.equal(tick.status, 0, tick.stderr);
  assert.equal(readFileSync(join(cg, "memory.high"), "utf8").trim(), String(2304 * MIB), tick.stdout);
  const row = JSON.parse(readFileSync(join(dir, "state", "ledger.ndjson"), "utf8").trim());
  assert.deepEqual([row.step, row.action, row.after_mib, row.policy_mib], ["host.memory_high.adjusted", "grow", 2304, 1960]);
});
