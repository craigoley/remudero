import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 * 1024;
const NOW = 1_800_000_000;
const DAEMON_ID = "aaa1";
const WRECK_ID = "bbb2";

interface Opts {
  /** The previous beat's `vm <epoch> <in> <out>` line; absent, no state file. */
  prev?: string;
  vmstat?: string;
  psi?: string;
  /** memory.swap.current per container id; absent, the file is missing. */
  swap?: Record<string, number>;
}

/** One dry-run beat over fixture vmstat, PSI and cgroup files, with the clock pinned at NOW. */
function beatOnce(opts: Opts) {
  const dir = makeTempDir("heartbeat-swap-psi");
  try {
    for (const path of ["bin", "scripts", "deploy", "home", "state-root/state", "tmp", "scratch"]) mkdirSync(join(dir, path), { recursive: true });
    const script = join(dir, "scripts", "fleet-heartbeat.sh");
    copyFileSync(join(REPO_ROOT, "scripts", "fleet-heartbeat.sh"), script);
    copyFileSync(join(REPO_ROOT, "deploy", "resource-policy.sh"), join(dir, "deploy", "resource-policy.sh"));
    const cg = join(dir, "cgroup");
    for (const id of [DAEMON_ID, WRECK_ID]) {
      const scope = join(cg, `system.slice/docker-${id}.scope`);
      mkdirSync(scope, { recursive: true });
      writeFileSync(join(scope, "memory.high"), `${4096 * MIB}\n`);
      writeFileSync(join(scope, "memory.max"), "max\n");
      writeFileSync(join(scope, "memory.current"), `${800 * MIB}\n`);
      writeFileSync(join(scope, "memory.events"), "high 0\n");
      writeFileSync(join(scope, "memory.stat"), `anon ${600 * MIB}\nfile ${100 * MIB}\nworkingset_refault_file 0\n`);
      if (opts.swap?.[id] !== undefined) writeFileSync(join(scope, "memory.swap.current"), `${opts.swap[id]}\n`);
    }
    const meminfo = join(dir, "meminfo");
    writeFileSync(meminfo, `MemTotal: ${32086 * 1024} kB\nMemAvailable: ${11025 * 1024} kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n`);
    const vmstat = join(dir, "vmstat");
    if (opts.vmstat !== undefined) writeFileSync(vmstat, opts.vmstat);
    const psi = join(dir, "psi-memory");
    if (opts.psi !== undefined) writeFileSync(psi, opts.psi);
    const stateFile = join(dir, "state-root/state/heartbeat-vm.txt");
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
  ps) printf '%s remudero-daemon\\n%s remudero-wreckterra-daemon\\n' ${DAEMON_ID} ${WRECK_ID} ;;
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
        RMD_VMSTAT_PATH: vmstat,
        RMD_HOST_PSI_MEMORY_PATH: psi,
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

const PSI = "some avg10=12.50 avg60=8.00 avg300=3.10 total=123456\nfull avg10=4.25 avg60=2.00 avg300=0.90 total=65432\n";

test("the beat publishes host swap-in and swap-out as pages per second over the beat interval", () => {
  const { beat } = beatOnce({
    prev: `vm ${NOW - 300} 1000 5000`,
    vmstat: "pgfault 1\npswpin 31000\npswpout 8000\nzswpin 600\n",
    psi: PSI,
  });
  assert.equal(beat.host_swap_rate_interval_s, "300");
  assert.equal(beat.host_swapin_pages_per_s, String((31000 + 600 - 1000) / 300 | 0), "pswpin and zswpin together, as the tuner counts them");
  assert.equal(beat.host_swapout_pages_per_s, "10");
  const big = beatOnce({ prev: `vm ${NOW - 300} 3000000000 3000000000`, vmstat: "pswpin 3000030000\npswpout 3000003000\n", psi: PSI }).beat;
  assert.equal(big.host_swapin_pages_per_s, "100", "counters past 2^31 stay exact");
  assert.equal(big.host_swapout_pages_per_s, "10");
});

test("the beat publishes host memory PSI some and full avg10", () => {
  const { beat } = beatOnce({ vmstat: "pswpin 1\npswpout 1\n", psi: PSI });
  assert.equal(beat.host_psi_memory_some_avg10, "12.50");
  assert.equal(beat.host_psi_memory_full_avg10, "4.25");
  const blind = beatOnce({ vmstat: "pswpin 1\npswpout 1\n" }).beat;
  assert.equal(blind.host_psi_memory_some_avg10, "unknown");
  assert.equal(blind.host_psi_memory_full_avg10, "unknown");
});

test("a swap rate with no previous sample, a reset counter or no vmstat is unknown, never zero", () => {
  for (const [label, opts] of [
    ["first beat", { vmstat: "pswpin 10\npswpout 10\n" }],
    ["counter went backwards (reboot)", { prev: `vm ${NOW - 300} 99999 99999`, vmstat: "pswpin 10\npswpout 10\n" }],
    ["previous sample from the future", { prev: `vm ${NOW + 60} 1 1`, vmstat: "pswpin 10\npswpout 10\n" }],
    ["vmstat unreadable", { prev: `vm ${NOW - 300} 1 1` }],
  ] as const) {
    const { beat } = beatOnce(opts);
    assert.equal(beat.host_swapin_pages_per_s, "unknown", label);
    assert.equal(beat.host_swapout_pages_per_s, "unknown", label);
    assert.equal(beat.host_swap_rate_interval_s, "unknown", label);
  }
});

test("a dry-run beat leaves the swap-rate state file as it found it", () => {
  const prev = `vm ${NOW - 300} 1000 5000`;
  const { before, after } = beatOnce({ prev, vmstat: "pswpin 2000\npswpout 6000\n" });
  assert.equal(before, `${prev}\n`);
  assert.equal(after, before);
  assert.equal(beatOnce({ vmstat: "pswpin 2000\npswpout 6000\n" }).after, undefined);
});

test("the beat publishes each daemon's swapped-out memory from memory.swap.current", () => {
  const { beat } = beatOnce({ vmstat: "pswpin 1\npswpout 1\n", swap: { [DAEMON_ID]: 3210 * MIB } });
  assert.equal(beat["mem_remudero-daemon_swap_mib"], "3210");
  assert.equal(beat["mem_remudero-wreckterra-daemon_swap_mib"], "unknown", "a missing swap file is unknown, never zero");
});

