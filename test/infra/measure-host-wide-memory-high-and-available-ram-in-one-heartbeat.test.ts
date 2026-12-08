import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 * 1024;

interface Container {
  id: string;
  name: string;
  /** memory.high content; absent means the container has no readable cgroup. */
  high?: string;
  layout?: "systemd" | "cgroupfs";
}

const FLEET: Container[] = [
  { id: "aaa1", name: "remudero-daemon", high: String(8192 * MIB) },
  { id: "bbb2", name: "remudero-serve", high: String(5632 * MIB), layout: "cgroupfs" },
  { id: "ccc3", name: "remudero-site-daemon", high: String(2304 * MIB) },
  { id: "ddd4", name: "cloudflared", high: String(999 * MIB) },
];

/** One dry-run beat over a fixture host: a stubbed docker, fixture cgroup files and meminfo. */
function beatOnce(containers: Container[], opts: { psFails?: boolean; noMeminfo?: boolean; noPolicy?: boolean } = {}) {
  const dir = makeTempDir("heartbeat-fleet-mem");
  try {
    for (const path of ["bin", "scripts", "deploy", "home", "state-root/state", "tmp", "scratch"]) mkdirSync(join(dir, path), { recursive: true });
    const script = join(dir, "scripts", "fleet-heartbeat.sh");
    copyFileSync(join(REPO_ROOT, "scripts", "fleet-heartbeat.sh"), script);
    if (!opts.noPolicy) copyFileSync(join(REPO_ROOT, "deploy", "resource-policy.sh"), join(dir, "deploy", "resource-policy.sh"));
    const cg = join(dir, "cgroup");
    const highFiles: string[] = [];
    for (const c of containers) {
      if (c.high === undefined) continue;
      const file = join(cg, c.layout === "cgroupfs" ? `docker/${c.id}` : `system.slice/docker-${c.id}.scope`, "memory.high");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${c.high}\n`);
      highFiles.push(file);
    }
    const meminfo = join(dir, "meminfo");
    if (!opts.noMeminfo) writeFileSync(meminfo, `MemTotal: ${16000 * 1024} kB\nMemAvailable: ${3000 * 1024} kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n`);
    const calls = join(dir, "calls");
    const stub = (name: string, body: string) => writeFileSync(join(dir, "bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    stub("git", 'printf "fixture-sha\\n"');
    stub("uname", 'printf "Linux\\n"');
    stub("systemctl", `printf 'systemctl %s\\n' "$*" >> "${calls}"; exit 1`);
    const rows = containers.map((c) => `${c.id} ${c.name}`).join("\\n");
    stub("docker", `printf 'docker %s\\n' "$1" >> "${calls}"
case "$1" in
  ps) ${opts.psFails ? "exit 1" : `printf '${rows}\\n'`} ;;
  *) exit 1 ;;
esac`);
    const before = highFiles.map((f) => [readFileSync(f, "utf8"), statSync(f).mtimeMs]);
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
        RMD_JANITOR_LOGS: join(dir, "none.log"),
      },
    });
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}`);
    const beat = Object.fromEntries(result.stdout.split("\n").filter((line) => line.includes("="))
      .map((line) => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; }));
    return {
      beat,
      calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
      before,
      after: highFiles.map((f) => [readFileSync(f, "utf8"), statSync(f).mtimeMs]),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T15414 criterion 1: a heartbeat measures fleet memory highs and host RAM together", () => {
  const { beat } = beatOnce(FLEET);
  assert.equal(beat.fleet_memory_high_containers, "remudero-daemon,remudero-serve,remudero-site-daemon");
  assert.equal(beat.fleet_memory_high_finite_sum_mib, String(8192 + 5632 + 2304), "serve counts, cloudflared does not");
  assert.equal(beat.fleet_memory_high_sample, "complete");
  assert.equal(beat.host_memory_total_mib, "16000");
  assert.equal(beat.host_memory_reserve_mib, "2048", "the reserve deploy/resource-policy.sh gives the launchers");
  assert.equal(beat.host_memory_available_mib, "3000");
  const blind = beatOnce(FLEET, { noMeminfo: true, noPolicy: true }).beat;
  for (const key of ["total", "reserve", "available"]) assert.equal(blind[`host_memory_${key}_mib`], "unknown", key);
});

test("W1-T15414 criterion 2: coverage distinguishes finite unlimited and unreadable highs", () => {
  const { beat } = beatOnce([
    ...FLEET,
    { id: "aaa1", name: "remudero-daemon" },
    { id: "eee5", name: "remudero-console-daemon", high: "max" },
    { id: "fff6", name: "remudero-other-serve", high: "garbage" },
    { id: "abc7", name: "remudero-gone-daemon" },
  ]);
  assert.equal(beat.fleet_memory_high_finite_count, "3", "a repeated cgroup counts once");
  assert.equal(beat.fleet_memory_high_unlimited_count, "1");
  assert.equal(beat.fleet_memory_high_unreadable_count, "2");
  assert.equal(beat.fleet_memory_high_finite_sum_mib, String(8192 + 5632 + 2304), "the known subtotal");
  assert.equal(beat.fleet_memory_high_sample, "incomplete");
  assert.equal(beat["mem_remudero-daemon_high_mib"], "8192", "the per-container reading is preserved");
  assert.equal(beat["mem_remudero-console-daemon_high_mib"], "max");
  assert.equal(beat["mem_remudero-serve_high_mib"], undefined, "per-container readings stay daemon-only");

  const unlisted = beatOnce(FLEET, { psFails: true }).beat;
  assert.equal(unlisted.fleet_memory_high_sample, "unreadable");
  for (const key of ["finite_sum_mib", "finite_count", "unlimited_count", "unreadable_count"])
    assert.equal(unlisted[`fleet_memory_high_${key}`], "unknown", key);

  const empty = beatOnce([]).beat;
  assert.equal(empty.fleet_memory_high_containers, "none");
  assert.equal(empty.fleet_memory_high_finite_sum_mib, "0", "a listed empty fleet is a measured zero");
});

test("W1-T15414 invariant: the memory high observer only reads counters", () => {
  const { beat, calls, before, after } = beatOnce(FLEET);
  assert.equal(beat.fleet_memory_high_finite_count, "3", "the observer ran");
  assert.deepEqual(after, before, "no memory.high file is written");
  assert.ok(calls.includes("docker ps"));
  assert.deepEqual(calls.filter((c) => !/^(docker (ps|inspect|info)|systemctl show .*)$/.test(c)), [], "no update, restart or systemctl");
});
