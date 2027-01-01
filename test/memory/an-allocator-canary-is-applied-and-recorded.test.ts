/**
 * W1-T9404: one instance's registry row sets `MALLOC_ARENA_MAX`, and the ledger records the arm and the swap.
 * The recycle cases run the real `deploy/recycle-container.sh` against stubbed `docker` and `az`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reclaimLedgerFields, type SlackReclaimRecord } from "#src/lib/daemon-memory-policy.js";
import { sampleDaemonMemory } from "#src/lib/daemon-memory-telemetry.js";
import { SELECTED_INSTANCE_REGISTRY_FIELDS } from "#src/lib/instance-registry.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TUNABLES = "glibc.malloc.arena_max=2:glibc.malloc.trim_threshold=131072";

function registryRow(dir: string, extra: string[]): string {
  return [
    "instances:",
    "  fixture:",
    "    repo: remudero",
    "    github_repo: owner/remudero",
    `    state_dir: ${join(dir, "state")}`,
    "    container_name: remudero-fixture",
    "    service_user: test-user",
    "    image: test-registry.azurecr.io/remudero:latest",
    "    max_old_space_mb: 4096",
    "    service_name: demo.service",
    "    watchdog_service_name: demo-watchdog.service",
    "    watchdog_timer_name: demo-watchdog.timer",
    `    launcher_path: ${join(dir, "demo-launcher.sh")}`,
    `    revival_log: ${join(dir, "demo-revivals.log")}`,
    "    gh_app_id: 1",
    "    gh_app_installation_id: 2",
    "    gh_app_private_key_path: /home/node/.claude/key.pem",
    `    claude_dir: ${join(dir, "claude")}`,
    `    codex_dir: ${join(dir, "codex")}`,
    `    container_config_dir: ${join(dir, "config")}`,
    ...extra.map((line) => `    ${line}`),
    "",
  ].join("\n");
}

/** A recycle of an existing container whose runtime env is `containerEnv` on top of the image's. */
function recycle(t: TestContext, extra: string[], containerEnv: string[] = []) {
  const dir = ownedFixtureDir(t, "arena-canary").dir;
  for (const d of ["state", "claude", "codex", "config", "bin", ".remudero"]) mkdirSync(join(dir, d), { recursive: true });
  cpSync(join(REPO_ROOT, "deploy"), join(dir, "deploy"), { recursive: true });
  writeFileSync(join(dir, ".remudero", "daemon-instances.yaml"), registryRow(dir, extra));
  writeFileSync(join(dir, "config", "config.json"), JSON.stringify({ dailyCapUsd: 25 }));
  writeFileSync(join(dir, "meminfo"), "MemTotal:       67108864 kB\n");
  const image = ["PATH=/usr/bin:/bin", "HOME=/home/node"];
  const carried = [...image, "GH_TOKEN=fixture-token", ...containerEnv];
  const echo = (lines: string[]) => lines.map((line) => `echo '${line}'`).join("; ");
  writeFileSync(join(dir, "bin", "docker"), `#!/usr/bin/env bash
{ for a in "$@"; do printf '%s\\t' "\${a//$'\\n'/ }"; done; printf '\\n'; } >> '${join(dir, "calls")}'
case "$1" in
  image) case "$*" in *Config.Env*) ${echo(image)} ;; *) echo sha256:PULLEDID ;; esac ;;
  inspect) case "$*" in
    *Mounts*) printf '%s\\t%s\\ttrue\\n' '${join(dir, "state")}' /home/node/Remudero '${join(dir, "claude")}' /home/node/.claude \\
      '${join(dir, "codex")}' /home/node/.codex '${join(dir, "config")}' /home/node/.config/remudero ;;
    *Config.Env*) ${echo(carried)} ;;
    *Config.Image*) echo test-registry/remudero:old ;;
    *.Image}}*) echo sha256:PULLEDID ;;
    *NetworkSettings.Networks*) echo yes ;;
  esac ;;
  logs) echo "listening on http://0.0.0.0:4317" ;;
esac
exit 0
`, { mode: 0o755 });
  writeFileSync(join(dir, "bin", "az"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  const run = spawnSync("bash", [join(dir, "deploy", "recycle-container.sh"), "--instance", "fixture"], {
    encoding: "utf8",
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
      RMD_INSTANCE_REGISTRY: undefined, RMD_SELECTED_INSTANCE_REGISTRY: undefined,
      RMD_INSTANCE_REGISTRY_DIGEST: undefined, RMD_INSTANCE_REGISTRY_LAUNCH_BINDING: undefined,
      GH_TOKEN: "", GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "", MALLOC_ARENA_MAX: undefined,
      RMD_RECYCLE_FIRST_BOOT: "1", RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_POLL_S: "1",
      RMD_RECYCLE_DOCKERENV_PATH: join(dir, "no-dockerenv"), RMD_MEMINFO_PATH: join(dir, "meminfo"),
      RMD_RECYCLE_HOST_LOCK: join(dir, "host-recycle.lock"), RMD_RECYCLE_LOCK_WAIT_S: "2", RMD_SCRATCH: "off",
    },
  });
  let calls: string[][] = [];
  try {
    calls = readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean).map((line) => line.split("\t").filter(Boolean));
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ENOENT", "only a run that never reached docker has no record");
  }
  const launch = calls.filter((argv) => argv[0] === "run" && argv.includes("-d")).at(-1) ?? [];
  const env = launch.flatMap((a, i) => (launch[i - 1] === "-e" ? [a] : []));
  return { status: run.status, stderr: run.stderr, stdout: run.stdout, calls, env };
}

test("W1-T9404: a registry malloc_arena_max is applied at create", (t) => {
  const run = recycle(t, ["malloc_arena_max: 4"], ["MALLOC_ARENA_MAX=8"]);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.env.includes("MALLOC_ARENA_MAX=4"), run.env.join(" "));
  assert.ok(!run.env.includes("MALLOC_ARENA_MAX=8"), "the outgoing container's value is replaced");
  assert.ok(run.env.includes(`GLIBC_TUNABLES=${TUNABLES.replace("arena_max=2", "arena_max=4")}`), "the tunables agree with it");
  assert.match(run.stdout, /MALLOC_ARENA_MAX=4 \(source: registry\)/);

  for (const bad of ["lots", "0"]) {
    const refused = recycle(t, [`malloc_arena_max: ${bad}`]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, new RegExp(`malformed malloc_arena_max '${bad}'`));
    assert.ok(!refused.calls.some((argv) => argv[0] === "rm" || argv[0] === "run"), "a refusal leaves the container alone");
  }
});

test("W1-T9404: an entry without malloc_arena_max creates the same environment as before", (t) => {
  const bare = recycle(t, []);
  // The outgoing canary still carries the variable after its registry key was removed.
  const removed = recycle(t, [], ["MALLOC_ARENA_MAX=4"]);
  for (const run of [bare, removed]) {
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.env.includes(`GLIBC_TUNABLES=${TUNABLES}`), run.env.join(" "));
    assert.ok(!run.env.some((entry) => entry.startsWith("MALLOC_ARENA_MAX")), run.env.join(" "));
  }
  assert.deepEqual(removed.env, bare.env);
});

test("W1-T9404: every registry reader accepts malloc_arena_max", (t) => {
  assert.ok(SELECTED_INSTANCE_REGISTRY_FIELDS.includes("malloc_arena_max"));
  const dir = ownedFixtureDir(t, "arena-readers").dir;
  mkdirSync(join(dir, "state", "state"), { recursive: true });
  mkdirSync(join(dir, "claude"), { recursive: true });
  const install = (name: string, extra: string) => {
    const registry = join(dir, `${name}.yaml`);
    writeFileSync(registry, registryRow(dir, [extra]).replace(join(dir, "codex"), join(dir, "claude")).replace(join(dir, "config"), join(dir, "claude")));
    return spawnSync("bash", [join(REPO_ROOT, "deploy", "install-host-units.sh"), "--install", "--instance", "fixture"], {
      encoding: "utf8",
      cwd: REPO_ROOT,
      env: { ...process.env, RMD_INSTANCE_REGISTRY: registry, RMD_UNIT_DIR: join(dir, "systemd", name), RMD_BIN_DIR: join(dir, "bin", name) },
    });
  };
  const accepted = install("accepted", "malloc_arena_max: 2");
  assert.equal(accepted.status, 0, accepted.stderr);
  const refused = install("refused", "bogus_field: x");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /unknown field 'bogus_field'/);

  const reader = (name: string) => spawnSync("bash", ["-c",
    'source "$1"; selected_registry_init "$2" fixture fixture || exit; printf selected-reader-ready',
    "selected-reader", join(REPO_ROOT, "deploy", "recycle-container.sh"), REPO_ROOT],
  { encoding: "utf8", cwd: REPO_ROOT, env: { ...process.env, RMD_INSTANCE_REGISTRY: join(dir, `${name}.yaml`) } });
  assert.equal(reader("accepted").stdout, "selected-reader-ready", reader("accepted").stderr);
  assert.notEqual(reader("refused").status, 0);
});

test("W1-T9404: the reclaim row carries swap and the daemon heartbeat names the arena setting", (t) => {
  const record = { outcome: "reclaimed", pool: "host", rss_before_bytes: 30, rss_after_bytes: 10 } as SlackReclaimRecord;
  const row = reclaimLedgerFields({ ...record, swap_before_bytes: 7, swap_after_bytes: 0 });
  assert.equal(row.reclaim_swap_before_bytes, 7);
  assert.equal(row.reclaim_swap_after_bytes, 0);
  const unread = reclaimLedgerFields(record);
  assert.ok(!("reclaim_swap_before_bytes" in unread) && !("reclaim_swap_after_bytes" in unread), "unread swap is absent, never zero");

  const prior = process.env.MALLOC_ARENA_MAX;
  t.after(() => {
    if (prior === undefined) delete process.env.MALLOC_ARENA_MAX;
    else process.env.MALLOC_ARENA_MAX = prior;
  });
  const sample = () => sampleDaemonMemory({
    heapStatistics: () => ({ heap_size_limit: 1 }),
    workload: () => ({ active_workers: 0, in_flight_reviews: 0 }),
    bootHeadSha: undefined,
  }).mem_malloc_arena_max;
  process.env.MALLOC_ARENA_MAX = "4";
  assert.equal(sample(), "4");
  delete process.env.MALLOC_ARENA_MAX;
  assert.equal(sample(), "default");
});
