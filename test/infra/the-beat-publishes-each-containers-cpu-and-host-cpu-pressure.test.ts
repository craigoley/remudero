import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 * 1024;
const NOW = 1_800_000_000;
const SERVE_ID = "ccc0";
const DAEMON_ID = "aaa1";
const WRECK_ID = "bbb2";
const OTHER_ID = "ddd3";

interface Opts {
  /** The previous beat's heartbeat-cpu.txt; absent, no state file. */
  prev?: string;
  /** cpu.stat usage_usec per container id; absent, the file is missing. */
  usage?: Record<string, number>;
  procStat?: string;
  loadavg?: string;
  psi?: string;
}

/** One dry-run beat over fixture cgroup, /proc/stat, loadavg and CPU PSI files, with the clock pinned at NOW. */
function beatOnce(opts: Opts) {
  const dir = makeTempDir("heartbeat-cpu");
  try {
    for (const path of ["bin", "scripts", "deploy", "home", "state-root/state", "tmp", "scratch"]) mkdirSync(join(dir, path), { recursive: true });
    const script = join(dir, "scripts", "fleet-heartbeat.sh");
    copyFileSync(join(REPO_ROOT, "scripts", "fleet-heartbeat.sh"), script);
    copyFileSync(join(REPO_ROOT, "deploy", "resource-policy.sh"), join(dir, "deploy", "resource-policy.sh"));
    const cg = join(dir, "cgroup");
    for (const id of [SERVE_ID, DAEMON_ID, WRECK_ID, OTHER_ID]) {
      const scope = join(cg, `system.slice/docker-${id}.scope`);
      mkdirSync(scope, { recursive: true });
      writeFileSync(join(scope, "memory.high"), `${4096 * MIB}\n`);
      writeFileSync(join(scope, "memory.max"), "max\n");
      writeFileSync(join(scope, "memory.current"), `${800 * MIB}\n`);
      writeFileSync(join(scope, "memory.events"), "high 0\n");
      writeFileSync(join(scope, "memory.stat"), `anon ${600 * MIB}\nfile ${100 * MIB}\nworkingset_refault_file 0\n`);
      const usage = opts.usage?.[id];
      if (usage !== undefined) writeFileSync(join(scope, "cpu.stat"), `usage_usec ${usage}\nuser_usec 1\nsystem_usec 1\n`);
    }
    const meminfo = join(dir, "meminfo");
    writeFileSync(meminfo, `MemTotal: ${32086 * 1024} kB\nMemAvailable: ${11025 * 1024} kB\n`);
    const procStat = join(dir, "proc-stat");
    if (opts.procStat !== undefined) writeFileSync(procStat, opts.procStat);
    const loadavg = join(dir, "loadavg");
    if (opts.loadavg !== undefined) writeFileSync(loadavg, opts.loadavg);
    const psi = join(dir, "psi-cpu");
    if (opts.psi !== undefined) writeFileSync(psi, opts.psi);
    const stateFile = join(dir, "state-root/state/heartbeat-cpu.txt");
    if (opts.prev !== undefined) writeFileSync(stateFile, `${opts.prev}\n`);
    const stub = (name: string, body: string) => writeFileSync(join(dir, "bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    stub("git", 'printf "fixture-sha\\n"');
    stub("uname", 'printf "Linux\\n"');
    stub("systemctl", "exit 1");
    stub("date", `case "$*" in
  "+%s"|"-u +%s") printf '%s\\n' "${NOW}" ;;
  *) exec /bin/date "$@" ;;
esac`);
    stub("docker", `case "$1" in
  ps) printf '%s remudero-serve\\n%s remudero-daemon\\n%s remudero-wreckterra-daemon\\n%s postgres\\n' ${SERVE_ID} ${DAEMON_ID} ${WRECK_ID} ${OTHER_ID} ;;
  *) exit 1 ;;
esac`);
    const before = existsSync(stateFile) ? readFileSync(stateFile, "utf8") : undefined;
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
        HOME: join(dir, "home"),
        TMPDIR: join(dir, "tmp"),
        RMD_ROOT: join(dir, "state-root"),
        RMD_SCRATCH_ROOT: join(dir, "scratch"),
        RMD_HEARTBEAT_LOCK_HELD: "1",
        RMD_HEARTBEAT_DRY_RUN: "1",
        RMD_HEARTBEAT_DOCKER: join(dir, "bin", "docker"),
        RMD_HEARTBEAT_CONTAINER: "none",
        RMD_DISKSTATS: join(dir, "no-diskstats"),
        RMD_CGROUP_ROOT: cg,
        RMD_MEMINFO: meminfo,
        RMD_PROC_STAT_PATH: procStat,
        RMD_LOADAVG_PATH: loadavg,
        RMD_HOST_PSI_CPU_PATH: psi,
        RMD_JANITOR_LOGS: join(dir, "none.log"),
      },
    });
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}`);
    const beat = Object.fromEntries(result.stdout.split("\n").filter((line) => line.includes("="))
      .map((line) => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; }));
    return { beat, before, after: existsSync(stateFile) ? readFileSync(stateFile, "utf8") : undefined };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** /proc/stat with the aggregate line's busy (user, nice, system, irq, softirq, steal) and idle ticks, over 8 CPUs. */
const procStat = (busy: number, idle: number) =>
  `cpu  ${busy - 600} 100 300 ${idle - 50} 50 100 100 0 0 0\n` +
  Array.from({ length: 8 }, (_, i) => `cpu${i} 1 0 1 1 0 0 0 0 0 0\n`).join("") + "intr 1\nctxt 1\n";

const PREV = [
  `epoch ${NOW - 300}`,
  "host 100000 200000",
  `cg remudero-serve ${SERVE_ID} 4000000000`,
  `cg remudero-daemon ${DAEMON_ID} 1000000000`,
  `cg remudero-wreckterra-daemon ${WRECK_ID} 7000000`,
].join("\n");
const NOW_USAGE = {
  [SERVE_ID]: 4_000_000_000 + 600_000_000, // 2 CPUs for 300 s
  [DAEMON_ID]: 1_000_000_000 + 750_000_000, // 2.5 CPUs
  [WRECK_ID]: 7_000_000 + 3_000_000, // 0.01 CPU
  [OTHER_ID]: 9_999_999_999,
};

test("the beat publishes each fleet container's CPU, serve included, as percent of one CPU over the interval", () => {
  const { beat } = beatOnce({ prev: PREV, usage: NOW_USAGE, procStat: procStat(101_600, 100_800) });
  assert.equal(beat.cpu_interval_s, "300");
  assert.equal(beat.cpu_containers, "remudero-serve,remudero-daemon,remudero-wreckterra-daemon");
  assert.equal(beat["cpu_remudero-serve_pct"], "200");
  assert.equal(beat["cpu_remudero-daemon_pct"], "250");
  assert.equal(beat["cpu_remudero-wreckterra-daemon_pct"], "1");
  assert.equal(beat.cpu_postgres_pct, undefined, "a container outside the fleet is not counted");
  assert.equal(beat.cpu_sample, "complete");
  assert.equal(beat.fleet_cpu_pct, "451");
});

test("the beat publishes host CPU busy, capacity and the share spent outside the fleet's containers", () => {
  // busy +1600 of +2400 ticks on 8 CPUs: 533% of one CPU, of 800.
  const { beat } = beatOnce({ prev: PREV, usage: NOW_USAGE, procStat: procStat(101_600, 100_800) });
  assert.equal(beat.host_cpu_count, "8");
  assert.equal(beat.host_cpu_capacity_pct, "800");
  assert.equal(beat.host_cpu_pct, "533");
  assert.equal(beat.outside_fleet_cpu_pct, "82");
  // A month of uptime on 8 CPUs passes 2^31 ticks: the counters must stay exact, not turn into 3e+09.
  const month = beatOnce({ prev: PREV.replace("host 100000 200000", "host 3000000000 6000000000"), usage: NOW_USAGE,
    procStat: procStat(3_000_001_600, 3_000_000_800) }).beat;
  assert.equal(month.host_cpu_pct, "533");
  assert.equal(month.outside_fleet_cpu_pct, "82");
});

test("the beat publishes load averages and CPU PSI some as published", () => {
  const { beat } = beatOnce({
    usage: NOW_USAGE,
    loadavg: "14.21 20.05 23.40 9/1234 5678\n",
    psi: "some avg10=27.01 avg60=43.10 avg300=60.25 total=999\nfull avg10=1.00 avg60=2.00 avg300=3.00 total=111\n",
  });
  assert.equal(beat.host_load_1m, "14.21");
  assert.equal(beat.host_load_5m, "20.05");
  assert.equal(beat.host_load_15m, "23.40");
  assert.equal(beat.host_psi_cpu_some_avg10, "27.01");
  assert.equal(beat.host_psi_cpu_some_avg60, "43.10");
  assert.equal(beat.host_psi_cpu_some_avg300, "60.25");
  const blind = beatOnce({ usage: NOW_USAGE }).beat;
  for (const key of ["host_load_1m", "host_psi_cpu_some_avg10", "host_cpu_count", "host_cpu_pct"]) assert.equal(blind[key], "unknown", key);
});

test("a CPU delta with no previous sample, a recycled container or a reset counter is unknown, never zero", () => {
  const first = beatOnce({ usage: NOW_USAGE, procStat: procStat(101_600, 100_800) }).beat;
  assert.equal(first.cpu_interval_s, "unknown");
  assert.equal(first["cpu_remudero-daemon_pct"], "unknown");
  assert.equal(first.host_cpu_pct, "unknown");
  assert.equal(first.fleet_cpu_pct, "unknown");

  const recycled = beatOnce({ prev: PREV.replace(`${DAEMON_ID} 1000000000`, "zzz9 1000000000"), usage: NOW_USAGE, procStat: procStat(101_600, 100_800) }).beat;
  assert.equal(recycled["cpu_remudero-daemon_pct"], "unknown", "a new container id restarts its counter");
  assert.equal(recycled["cpu_remudero-serve_pct"], "200");
  assert.equal(recycled.cpu_sample, "incomplete");
  assert.equal(recycled.fleet_cpu_pct, "unknown", "a sum with a missing container is not the fleet's total");
  assert.equal(recycled.outside_fleet_cpu_pct, "unknown");

  const reset = beatOnce({ prev: PREV.replace("host 100000 200000", "host 900000 990000"), usage: NOW_USAGE, procStat: procStat(101_600, 100_800) }).beat;
  assert.equal(reset.host_cpu_pct, "unknown", "host counters went backwards (reboot)");

  const missing = beatOnce({ prev: PREV, usage: { [SERVE_ID]: NOW_USAGE[SERVE_ID] }, procStat: procStat(101_600, 100_800) }).beat;
  assert.equal(missing["cpu_remudero-daemon_pct"], "unknown", "a missing cpu.stat is unknown");
});

test("a dry-run beat leaves the CPU state file as it found it", () => {
  const { before, after } = beatOnce({ prev: PREV, usage: NOW_USAGE, procStat: procStat(101_600, 100_800) });
  assert.equal(before, `${PREV}\n`);
  assert.equal(after, before);
  assert.equal(beatOnce({ usage: NOW_USAGE }).after, undefined);
});
