import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir, RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REAL_SCRIPT } from "#test/helpers/fleet-heartbeat-harness.js";

// Declare the fixture's topology before host paths: its temporary root may itself
// live below /mnt/rmd, but that must not move its synthetic root onto /dev/data.
const FIXTURE_DF = `
[ "\${DF_FAIL:-}" = 1 ] && exit 1
p="\${@: -1}"
case "$p" in
  "$FIXTURE"/live-*|"$FIXTURE"/tmp/*|"$FIXTURE"/container-tmp/*) device=/dev/scratch ;;
  "$FIXTURE/docker data") device=/dev/data ;;
  "$FIXTURE"|"$FIXTURE"/*) device=/dev/root ;;
  /var/lib/containerd|/mnt/rmd*) device=/dev/data ;;
  *) device=/dev/root ;;
esac
used=1000; mounted=/
[ "$p" = /mnt/rmd ] && { used=61000000; mounted=/mnt/rmd; }
printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n%s 100000000 %s 90000000 1%% %s\\n' "$device" "$used" "$mounted"`;

function measure(
  overrides: Record<string, string> = {},
  opts: { status?: number; inspect?: (dir: string) => void; state?: string; sizes?: string } = {},
): Record<string, string> {
  const dir = makeTempDir("heartbeat-consumers");
  try {
    const bin = join(dir, "bin");
    for (const path of ["bin", "scripts", "home/rmd-work", "state-root/state", "tmp/rmd-c-one", "tmp/rmd-c-two", "container-tmp/rmd-c-three", "tmp/tsx-1000", "tmp/rmd-leftover"])
      mkdirSync(join(dir, path), { recursive: true });
    // INSTALL_DIR and dependency probes belong to this fixture, not the host checkout.
    // Copy the actual subject verbatim; do not stub its implementation or change its timeout.
    const script = join(dir, "scripts", "fleet-heartbeat.sh");
    const source = readFileSync(REAL_SCRIPT);
    writeFileSync(script, source, { mode: 0o755 });
    assert.deepEqual(readFileSync(script), source, "the isolated subject must remain byte-identical");
    mkdirSync(join(dir, "docker data"));
    writeFileSync(join(dir, "docker data", "image"), Buffer.alloc(8192, 1));
    const config = join(dir, "daemon.json");
    if (overrides.DAEMON_CONFIG === "1")
      writeFileSync(config, JSON.stringify({ "data-root": join(dir, "configured-docker") }));
    if (overrides.DAEMON_CONFIG === "junk") writeFileSync(config, '{"data-root": "relative"}');
    const stub = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    stub("git", `
case "$*" in
  *"remote get-url"*) exit 1 ;;
  *hash-object*) cat > "$FIXTURE/payload" ;;
  *mktree*) cat >/dev/null ;;
  *push*)
    n=$(cat "$FIXTURE/push-count" 2>/dev/null || printf 0); n=$((n + 1))
    printf '%s' "$n" > "$FIXTURE/push-count"
    printf 'push:%s\\n' "$n" >> "$FIXTURE/events"
    [ "\${GIT_PUSH_FAIL:-}" = 1 ] && exit 1
    [ "\${GIT_SECOND_PUSH_FAIL:-}" = 1 ] && [ "$n" = 2 ] && exit 1
    cp "$FIXTURE/payload" "$FIXTURE/published.$n"
    cp "$FIXTURE/payload" "$FIXTURE/published" ;;
esac
printf 'fixture-sha\\n'`);
    // A whole filesystem's root reports FSROOT "/"; a bind of a subdirectory reports that subdirectory.
    stub("findmnt", `
[ "\${FINDMNT_ABSENT:-}" = 1 ] && exit 127
case "\${@: -1}" in
  /mnt/rmd|"\${WHOLE_DISK:-/mnt/rmd}") printf '/\\n' ;;
  /var/lib/containerd) printf '/containerd\\n' ;;
  *) exit 1 ;;
esac`);
    stub("ionice", 'printf "%s\\n" "$*" >> "$FIXTURE/ionice.log"; shift 2; exec "$@"');
    stub("uname", 'printf "Linux\\n"');
    stub("docker", `
case "$*" in
  "info --format {{.DockerRootDir}}")
    [ "\${DOCKER_INFO_FAIL:-}" = 1 ] && exit 1
    [ "\${DOCKER_INFO_FAIL:-}" = junk ] && { printf 'relative\\n'; exit 0; }
    [ "\${DOCKER_INFO_FAIL:-}" = partial ] && { printf '%s\\n' "$FIXTURE/docker data"; exit 1; }
    printf '%s\\n' "$FIXTURE/docker data" ;;
  *"range .Mounts"*)
    printf '%s\\t%s\\n' "$FIXTURE/live-worktrees" /home/node/Remudero/worktrees
    printf '%s\\t%s\\n' "$FIXTURE/live-coverage" /home/node/Remudero/.remudero-coverage
    printf '%s\\t%s\\n' "$FIXTURE/container-tmp" /tmp
    printf '%s\\t%s\\n' "$FIXTURE/live-tmp" /home/node/Remudero/tmp ;;
  *) exit 1 ;;
esac`);
    stub("du", `
p="\${@: -1}"
[ "\${PUBLISH:-}" = 1 ] && printf 'du:%s\\n' "$p" >> "$FIXTURE/events"
if [ -n "\${WHOLE_DISK:-}" ] && [[ "$p" = "$WHOLE_DISK"/* ]]; then
  [ "\${SLOW_DU:-}" != unlisted ] || [ "$#" -le 2 ] || exit 124
  for p in "\${@:2}"; do
    case "$p" in
      *unlisted-big) printf '5000000\\t%s\\n' "$p" ;;
      *unlisted-denied) printf "4\\t%s\\n" "$p"; printf "du: cannot read directory '%s/in/side': Permission denied\\n" "$p" >&2 ;;
      *) printf '10\\t%s\\n' "$p" ;;
    esac
  done
  exit 1
fi
case "$p" in
  /var/lib/docker) exit 1 ;;
  "$FIXTURE/docker data")
    if [ "\${REAL_DU:-}" = 1 ]; then command -p du "$@"; exit "$?"; fi
    n=\${DOCKER_KB:-27000000} ;;
  "$FIXTURE/configured-docker") n=13000 ;;
  /var/lib/containerd)
    case "\${BAD_CONTAINERD:-}" in
      partial) printf '123\\t%s\\n' "$p"; exit 1 ;;
      junk) printf 'junk\\t%s\\n' "$p"; exit 0 ;;
      missing) exit 1 ;;
      absent) printf "du: cannot access '%s': No such file or directory\\n" "$p" >&2; exit 1 ;;
    esac
    n=27200000 ;;
  "$FIXTURE/state-root/state")
    n=52000000
    [ -z "\${STATE_DU_ERROR:-}" ] || { printf '%s\\t%s\\n' "$n" "$p"; printf '%b' "$STATE_DU_ERROR" >&2; exit 1; } ;;
  "$FIXTURE/live-worktrees") n=42000 ;;
  "$FIXTURE/state-root/worktrees") n=1400000 ;;
  "$FIXTURE/live-coverage") n=27000000 ;;
  "$FIXTURE"/tmp/rmd-c-one) n=100 ;;
  "$FIXTURE"/tmp/rmd-c-two) n=200 ;;
  "$FIXTURE"/container-tmp/rmd-c-three) n=300 ;;
  /mnt/rmd/tmp) n=800 ;;
  /mnt/rmd) [ "\${FINDMNT_ABSENT:-}" = 1 ] || exit 1; n=60000000 ;;
  *) n=10 ;;
esac
# A simulated slow walk under the fake clock spends that clock instead of the host's: nothing waits
# in real time, and the stubbed timeout reads the spent seconds. Otherwise keep the real delay in
# the timed process itself; a child sleep can outlive timeout.
if [ "$p" = "\${SLOW_DU:-}" ] && [ "\${FAKE_CLOCK:-}" = 1 ]; then
  printf '%s' $(( $(cat "$FIXTURE/clock-offset") + \${SLOW_DU_S:-10} )) > "$FIXTURE/clock-offset"
elif [ "$p" = "\${SLOW_DU:-}" ]; then
  exec node -e 'setTimeout(() => process.stdout.write(process.argv[2] + "\\t" + process.argv[3] + "\\n"), Number(process.argv[1]) * 1000)' "\${SLOW_DU_S:-10}" "$n" "$p"
fi
printf '%s\\t%s\\n' "$n" "$p"`);
    stub("df", FIXTURE_DF);
    if (overrides.FAKE_CLOCK === "1") {
      // The beat reads time only through `date +%s` and bounds each du through `timeout`; both are
      // stubbed on PATH against a manual clock that starts frozen and moves only when a walk spends it.
      writeFileSync(join(dir, "clock-base"), String(Math.floor(Date.now() / 1000)));
      writeFileSync(join(dir, "clock-offset"), "0");
      stub("date", `
if [ "$*" = "+%s" ]; then printf '%s\\n' $(( $(cat "$FIXTURE/clock-base") + $(cat "$FIXTURE/clock-offset") ))
else PATH=/usr/bin:/bin exec date "$@"; fi`);
      stub("timeout", `
limit="$1"; shift
out="$FIXTURE/timeout-out.$$"
before=$(cat "$FIXTURE/clock-offset")
"$@" > "$out"; status=$?
after=$(cat "$FIXTURE/clock-offset")
if [ $(( after - before )) -ge "$limit" ]; then rm -f "$out"; exit 124; fi
cat "$out"; rm -f "$out"; exit "$status"`);
    }
    writeFileSync(join(dir, "state-root/state/heartbeat-count.txt"), overrides.BEAT_N ?? "0");
    if (opts.state !== undefined) writeFileSync(join(dir, "state-root/state/consumer-probe.state"), opts.state);
    if (opts.sizes !== undefined) writeFileSync(join(dir, "state-root/state/consumer-sizes.last"), opts.sizes);
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HOME: join(dir, "home"),
        TMPDIR: join(dir, "tmp"),
        RMD_HEARTBEAT_SYSTEM_TMP: join(dir, "tmp"),
        FIXTURE: dir,
        RMD_ROOT: join(dir, "state-root"),
        RMD_HEARTBEAT_LOCK_HELD: "1",
        RMD_HEARTBEAT_DRY_RUN: overrides.PUBLISH === "1" ? "" : "1",
        RMD_HEARTBEAT_BRANCH: "heartbeat-consumer-fixture",
        RMD_HEARTBEAT_DOCKER: join(bin, "docker"),
        RMD_DOCKER_DAEMON_JSON: config,
        RMD_HEARTBEAT_DATA_DISK: join(dir, "no-data-disk"),
        RMD_CONSUMER_EVERY: "6",
        ...overrides,
      },
    });
    assert.equal(result.status, opts.status ?? 0, `${result.error ?? ""}\n${result.stderr}`);
    opts.inspect?.(dir);
    if ((opts.status ?? 0) !== 0) return {};
    const payload = overrides.PUBLISH === "1" ? readFileSync(join(dir, "published"), "utf8") : result.stdout;
    const beat = Object.fromEntries(payload.split("\n").filter((line) => line.includes("="))
      .map((line) => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; }));
    assert.equal(beat.install_dir, dir, "dependency probes must stay in the isolated install");
    assert.equal(beat.tsx_present, "no", "a host-installed tsx cannot contaminate this fixture");
    return beat;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("heartbeat fixture device roles do not depend on its host temp prefix", () => {
  // Execute the SAME Bash model used by measure(), not a reimplementation of it.
  // These are model inputs; neither prefix needs to exist on the running host.
  for (const fixture of ["/mnt/rmd/tmp/heartbeat fixture", "/private/tmp/heartbeat fixture"]) {
    const devices: Array<[string, string]> = [
      [fixture, "/dev/root"],
      [join(fixture, "tmp"), "/dev/root"],
      [join(fixture, "tmp/rmd-c-one"), "/dev/scratch"],
      [join(fixture, "container-tmp"), "/dev/root"],
      [join(fixture, "container-tmp/rmd-c-three"), "/dev/scratch"],
      [join(fixture, "live-worktrees"), "/dev/scratch"],
      [join(fixture, "live-coverage"), "/dev/scratch"],
      [join(fixture, "live-tmp"), "/dev/scratch"],
      [join(fixture, "docker data"), "/dev/data"],
      [join(fixture, "configured-docker"), "/dev/root"],
      [join(fixture, "state-root/state"), "/dev/root"],
      ["/mnt/rmd", "/dev/data"],
      ["/mnt/rmd/tmp", "/dev/data"],
      ["/var/lib/containerd", "/dev/data"],
      ["/var/lib/docker", "/dev/root"],
    ];
    for (const [path, device] of devices) {
      const result = spawnSync("bash", ["-c", FIXTURE_DF, "df", "-Pk", "--", path], {
        encoding: "utf8", timeout: 5_000,
        env: { ...process.env, FIXTURE: fixture, DF_FAIL: "" },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim().split("\n")[1]?.split(/\s+/)[0], device, path);
      if (path === "/mnt/rmd") assert.match(result.stdout, /61000000 90000000 1% \/mnt\/rmd/);
    }
    const failed = spawnSync("bash", ["-c", FIXTURE_DF, "df", "-Pk", fixture], {
      encoding: "utf8", timeout: 5_000,
      env: { ...process.env, FIXTURE: fixture, DF_FAIL: "1" },
    });
    assert.equal(failed.error, undefined);
    assert.equal(failed.signal, null);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "", "a failed measurement must not invent a device");
  }
});

test("test/the-heartbeat-measures-the-real-disk-consumers.test.ts: real roots, devices and unknown in an isolated byte-identical install", () => {
  const beat = measure();
  assert.equal(beat.consumer_docker_kb, "27000000");
  assert.equal(beat.consumer_docker_device, "/dev/data");
  assert.equal(beat.consumer_containerd_kb, "27200000");
  assert.equal(beat.consumer_containerd_device, "/dev/data");
  for (const key of Object.keys(beat).filter((key) => /^consumer_.*_kb$/.test(key)))
    assert.ok(beat[key.replace(/_kb$/, "_device")], `${key} needs device attribution`);
  for (const failure of ["partial", "junk", "missing"])
    assert.equal(measure({ BAD_CONTAINERD: failure }).consumer_containerd_kb, "unknown", failure);
  const blind = measure({ DF_FAIL: "1" });
  assert.equal(blind.consumer_docker_kb, "27000000");
  assert.equal(blind.consumer_docker_device, "unknown");
});

test("live bind sources, coverage scratch and the persistent disk are measured", () => {
  const beat = measure();
  assert.equal(beat.consumer_worktrees_kb, "42000");
  assert.equal(beat.consumer_worktrees_device, "/dev/scratch");
  assert.equal(beat.consumer_coverage_kb, "27000610");
  assert.equal(beat.consumer_coverage_device, "/dev/root,/dev/scratch");
  assert.equal(beat.consumer_rmd_tmp_kb, "800");
  assert.equal(beat.consumer_rmd_tmp_device, "/dev/data");
  assert.equal(beat.consumer_rmd_kb, "61000000");
  assert.equal(beat.consumer_rmd_device, "/dev/data");
});

test("W1-T17933: the data disk's own large folders are measured one by one", (t) => {
  const disk = makeTempDir("heartbeat-data-disk");
  t.after(() => rmSync(disk, { recursive: true, force: true }));
  for (const path of ["state2/child-entries", "site-state/child-entries", "agent-codex", "state2/state-backups", "state2/state/engines/worktrees", "state2/state/cache"])
    mkdirSync(join(disk, path), { recursive: true });
  const beat = measure({ RMD_HEARTBEAT_DATA_DISK: disk });
  // The fixture's du answers 10 for every path it does not name, so a sum shows how many folders were read.
  assert.equal(beat.consumer_compiled_builds_kb, "20", "one store per instance, summed");
  for (const name of ["codex_home", "state_backups", "review_trees", "state_cache"]) {
    assert.equal(beat[`consumer_${name}_kb`], "10", name);
    assert.equal(beat[`consumer_${name}_device`], "/dev/root", name);
  }
  const empty = measure({ RMD_HEARTBEAT_DATA_DISK: join(disk, "absent") });
  assert.equal(empty.consumer_compiled_builds_kb, "unknown", "a disk without the folder is unknown, never 0");
  assert.equal(empty.consumer_codex_home_kb, "unknown");
});

test("W1-T20768: a large folder that no list names is measured under its own path", (t) => {
  const disk = makeTempDir("heartbeat-unlisted");
  t.after(() => rmSync(disk, { recursive: true, force: true }));
  for (const path of ["State2/unlisted-big", "State2/.more-unlisted-big", "State2/small", "host/unlisted-denied", "agent-codex/unlisted-big", "tmp/unlisted-big", "State2/state-backups/unlisted-big"])
    mkdirSync(join(disk, path), { recursive: true });
  writeFileSync(join(disk, "swap-unlisted-big"), "");
  symlinkSync(join(disk, "State2/unlisted-big"), join(disk, "State2/link-unlisted-big"));
  const env = { RMD_HEARTBEAT_DATA_DISK: disk, WHOLE_DISK: disk };
  const unlisted = (beat: Record<string, string>) => Object.fromEntries(Object.entries(beat).filter(([key]) => key.startsWith("consumer_disk_")));
  const big = (name: string) => ({ [`consumer_disk_${name}_kb`]: "5000000", [`consumer_disk_${name}_device`]: "/dev/root" });
  assert.deepEqual(unlisted(measure(env)), {
    ...big("state2_unlisted_big"), ...big("state2__more_unlisted_big"), ...big("swap_unlisted_big"),
    consumer_disk_host_unlisted_denied_kb: "unknown", consumer_disk_host_unlisted_denied_device: "/dev/root",
    consumer_disk_host_unlisted_denied_unread: "denied",
  });
  assert.deepEqual(unlisted(measure({ RMD_HEARTBEAT_DATA_DISK: disk })), {}, "a folder that is no disk of its own is not walked");
  const cut = measure({ ...env, SLOW_DU: "unlisted" });
  assert.equal(cut.consumer_walk_budget_exhausted, "disk_unlisted", "a walk out of time says so");
  assert.equal(cut.consumer_worktrees_kb, "42000", "and every listed size is kept");
  let saved = "";
  measure({ ...env, PUBLISH: "1" }, { inspect: (dir) => { saved = readFileSync(join(dir, "state-root/state/consumer-sizes.last"), "utf8"); } });
  assert.equal(measure({ PUBLISH: "1", BEAT_N: "1" }, { sizes: saved }).consumer_disk_state2_unlisted_big_kb, "5000000", "the next beats repeat it");
});

test("a docker discovery failure falls back and non-measurement beats omit consumers", () => {
  const fallback = measure({ DOCKER_INFO_FAIL: "1" });
  assert.equal(fallback.consumer_docker_kb, "unknown");
  for (const failure of ["1", "junk", "partial"])
    assert.equal(measure({ DOCKER_INFO_FAIL: failure, DAEMON_CONFIG: "1" }).consumer_docker_kb, "13000");
  assert.equal(measure({ DOCKER_INFO_FAIL: "1", DAEMON_CONFIG: "junk" }).consumer_docker_kb, "unknown");
  assert.equal(measure({ DAEMON_CONFIG: "1" }).consumer_docker_kb, "27000000", "info takes precedence");
  assert.equal(measure({ DOCKER_KB: "0" }).consumer_docker_kb, "0", "a measured zero is retained");
  assert.deepEqual(Object.keys(measure({ BEAT_N: "1" })).filter((key) => key.startsWith("consumer_")), []);
});

test("the discovered docker root can be measured by the native du", () => {
  const kb = measure({ REAL_DU: "1" }).consumer_docker_kb;
  assert.match(kb, /^[0-9]+$/);
  assert.ok(Number(kb) >= 8 && Number(kb) < 27000000);
});

test("the whole-disk consumer reads its used space from statfs and never walks it with du", () => {
  const beat = measure();
  assert.equal(beat.consumer_rmd_kb, "61000000", "/mnt/rmd is a filesystem root: df's Used column, no du walk");
  assert.equal(beat.consumer_rmd_device, "/dev/data");
  assert.equal(beat.consumer_containerd_kb, "27200000", "a bind of a subdirectory still walks, or it would report the whole disk");
  assert.equal(measure({ FINDMNT_ABSENT: "1" }).consumer_rmd_kb, "60000000", "without findmnt the walk is the fallback");
});

test("every remaining du walk runs at idle io priority under ionice", () => {
  let log = "";
  measure({}, { inspect: (dir) => { log = readFileSync(join(dir, "ionice.log"), "utf8"); } });
  const walks = log.split("\n").filter(Boolean);
  assert.ok(walks.length > 0, "no du ran under ionice");
  for (const walk of walks) assert.match(walk, /^-c3 -t nice -n 19 du -sk /);
  assert.ok(walks.some((walk) => walk.endsWith("/var/lib/containerd")));
  assert.ok(!walks.some((walk) => walk.endsWith(" /mnt/rmd")), "the statfs read needs no walk");
});

test("a measuring beat whose push fails still advances the consumer pacing counter", () => {
  let count = "";
  measure({ PUBLISH: "1", GIT_PUSH_FAIL: "1", BEAT_N: "6" }, {
    status: 1,
    inspect: (dir) => { count = readFileSync(join(dir, "state-root/state/heartbeat-count.txt"), "utf8").trim(); },
  });
  assert.equal(count, "7", "a failed push must not leave the next beat on a measuring beat");
});

function walked(beatOverrides: Record<string, string>, state?: string): { beat: Record<string, string>; walks: number } {
  let walks = 0;
  const beat = measure(beatOverrides, {
    state,
    inspect: (dir) => {
      try { walks = readFileSync(join(dir, "ionice.log"), "utf8").split("\n").filter(Boolean).length; } catch { walks = 0; }
    },
  });
  return { beat, walks };
}

// The beat ages `walk_epoch` against its own `CONSUMER_NOW_S="$(date +%s)"`, a child's real clock
// scripts/clock-shift.mjs cannot move, so the fixture epoch is read from that same `date`.
const beatNowS = (): number => Number(spawnSync("date", ["+%s"], { encoding: "utf8" }).stdout.trim());

test("a measuring beat skips the du walk while the consumers' disks have not moved since the last walk", () => {
  const first = walked({});
  assert.equal(first.beat.consumer_walk_state, "walked", "no prior state always walks");
  const used = Number(first.beat.consumer_walk_signature);
  assert.ok(used > 0, "the signature is a statfs sum, read without a walk");
  const now = beatNowS();
  const quiet = walked({}, `walk_used_kb=${used}\nwalk_epoch=${now}\nprev_used_kb=${used}\nnoise_kb=0\n`);
  assert.equal(quiet.beat.consumer_walk_state, "unchanged");
  assert.equal(quiet.walks, 0, "an unmoved disk must not be walked");
  assert.deepEqual(Object.keys(quiet.beat).filter((key) => /^consumer_.*_kb$/.test(key)), [],
    "a skipped walk with no earlier sizes publishes none, never zero ones");
});

test("a measuring beat walks when the consumers' disks moved by more than their noise, or the backstop expired", () => {
  const used = Number(walked({}).beat.consumer_walk_signature);
  const now = beatNowS();
  const moved = walked({}, `walk_used_kb=${used - 500000}\nwalk_epoch=${now}\nprev_used_kb=${used}\nnoise_kb=1000\n`);
  assert.equal(moved.beat.consumer_walk_state, "walked");
  assert.ok(moved.walks > 0);
  const withinNoise = walked({}, `walk_used_kb=${used - 1500}\nwalk_epoch=${now}\nprev_used_kb=${used}\nnoise_kb=1000\n`);
  assert.equal(withinNoise.beat.consumer_walk_state, "unchanged", "drift inside twice the noise is not movement");
  const stale = walked({ RMD_CONSUMER_BACKSTOP_S: "3600" },
    `walk_used_kb=${used}\nwalk_epoch=${now - 7200}\nprev_used_kb=${used}\nnoise_kb=0\n`);
  assert.equal(stale.beat.consumer_walk_state, "walked", "the backstop walks a quiet disk eventually");
});

// #9643: on 2026-10-06 one `du -sk /mnt/rmd` ran 11-16 min in disk-wait, and the beat — with the
// liveness it publishes — waited on it. A slow du here stands in for that walk: it sleeps, then
// answers its normal size, so only a budget that really cut it can turn it into unknown.
function budgeted(overrides: Record<string, string>): { beat: Record<string, string>; walks: string[]; elapsedMs: number } {
  let walks: string[] = [];
  const started = Date.now();
  const beat = measure(overrides, {
    inspect: (dir) => { walks = readFileSync(join(dir, "ionice.log"), "utf8").split("\n").filter(Boolean); },
  });
  return { beat, walks, elapsedMs: Date.now() - started };
}

// Deterministic on any host (W1-T10926): the beat's `date +%s` and `timeout` run against a manual clock
// that only the slow du advances, so the 2 s budget is spent by simulated time and no real second counts.
test("a consumer walk stops at its time budget and publishes the cut consumer and every later walk unknown, never 0", () => {
  const { beat, walks } = budgeted({ FAKE_CLOCK: "1", SLOW_DU: "/var/lib/containerd", SLOW_DU_S: "10", RMD_CONSUMER_WALK_BUDGET_S: "2" });
  assert.ok(walks.at(-1)?.endsWith(" du -sk /var/lib/containerd"), "positive control: the slow walk started, and no walk started after it");
  assert.equal(beat.consumer_containerd_kb, "unknown", "a walk cut off by the budget is unknown, never 0");
  assert.equal(beat.consumer_worktrees_kb, "42000", "walks finished inside the budget keep their sizes");
  assert.equal(beat.consumer_docker_kb, "27000000");
  assert.equal(beat.consumer_rmd_kb, "61000000", "a statfs read is not a walk, so a spent budget does not cost it");
  for (const name of ["rmd_tmp", "scratch", "coverage", "transcripts", "npm_cache", "tsx_cache", "tmp_leftovers", "hand_worktrees"])
    assert.equal(beat[`consumer_${name}_kb`], "unknown", `${name} was reached after the budget was spent`);
  assert.equal(beat.consumer_walk_state, "budget_exhausted", "a bounded walk must not read as a complete one");
  assert.equal(beat.consumer_walk_budget_exhausted, "containerd,rmd_tmp,scratch,coverage,transcripts,npm_cache,tsx_cache,tmp_leftovers,hand_worktrees");
});

test("a walk that ran out of time goes on with the names it had cut, and keeps the sizes it has", () => {
  const beatOf = (overrides: Record<string, string>, earlier?: { state: string; sizes: string }) => {
    const files = { state: "", sizes: "" };
    let walks: string[] = [];
    const beat = measure({ PUBLISH: "1", FAKE_CLOCK: "1", SLOW_DU_S: "10", RMD_CONSUMER_WALK_BUDGET_S: "2", ...overrides }, { ...earlier, inspect: (dir) => {
      files.state = readFileSync(join(dir, "state-root/state/consumer-probe.state"), "utf8");
      files.sizes = readFileSync(join(dir, "state-root/state/consumer-sizes.last"), "utf8");
      walks = readFileSync(join(dir, "ionice.log"), "utf8").split("\n").filter(Boolean);
    } });
    return { beat, walks, files };
  };
  const first = beatOf({ SLOW_DU: "/var/lib/containerd" });
  const cut = "containerd,rmd_tmp,scratch,coverage,transcripts,npm_cache,tsx_cache,tmp_leftovers,hand_worktrees";
  assert.match(first.files.state, new RegExp(`^resume=${cut}$`, "m"), "positive control: the first walk was cut");

  const done = beatOf({}, first.files);
  assert.equal(done.beat.consumer_containerd_kb, "27200000", "the cut name is measured");
  assert.equal(done.beat.consumer_containerd_unread, undefined);
  assert.equal(done.beat.consumer_npm_cache_kb, "10");
  for (const key of ["consumer_worktrees_kb", "consumer_state_kb", "consumer_docker_kb", "consumer_rmd_kb", "consumer_measured_ts"])
    assert.equal(done.beat[key], first.beat[key], `${key} is kept from the first part`);
  assert.ok(done.walks[0]?.endsWith(" /var/lib/containerd"), "no measured folder is walked again");
  assert.match(done.files.state, /^resume=$/m, "a finished walk leaves nothing to go on with");

  // A folder that the whole budget cannot read is given up until the next walk, so it never keeps the rest waiting.
  const stuck = beatOf({ SLOW_DU: "/var/lib/containerd" }, first.files);
  assert.equal(stuck.beat.consumer_containerd_unread, "cut");
  assert.match(stuck.files.state, new RegExp(`^resume=${cut.slice("containerd,".length)}$`, "m"));
  const rest = beatOf({ SLOW_DU: "/var/lib/containerd" }, stuck.files);
  assert.equal(rest.beat.consumer_npm_cache_kb, "10");
  assert.equal(rest.beat.consumer_containerd_unread, "cut");

  const lost = beatOf({}, { state: first.files.state, sizes: "" });
  assert.equal(lost.beat.consumer_worktrees_kb, "42000", "without the sizes of the first part the walk starts over");
});

// The one real-time check: the real `timeout` and the real clock cut a really sleeping du. It is
// NON-GATING on time — the elapsed figure is only reported — because a loaded host can stretch it with
// no defect. What it asserts holds at any speed: the cut walk is unknown whether it was killed or never started.
test("a really sleeping du under the real timeout is cut and published unknown (elapsed time is reported, not asserted)", (t) => {
  const { beat, elapsedMs } = budgeted({ SLOW_DU: "/var/lib/containerd", SLOW_DU_S: "5", RMD_CONSUMER_WALK_BUDGET_S: "2" });
  t.diagnostic(`real-time cut: the beat took ${elapsedMs} ms on a 2 s walk budget with a 5 s du`);
  assert.equal(beat.consumer_containerd_kb, "unknown", "a walk cut off by the budget is unknown, never 0");
  assert.equal(beat.consumer_walk_state, "budget_exhausted");
  assert.match(beat.consumer_walk_budget_exhausted ?? "", /(^|,)containerd(,|$)/);
});

test("a walk that finishes inside its budget is unchanged, and a malformed budget falls back to the default", () => {
  const slow = budgeted({ FAKE_CLOCK: "1", SLOW_DU: "/var/lib/containerd", SLOW_DU_S: "1", RMD_CONSUMER_WALK_BUDGET_S: "30" }).beat;
  assert.equal(slow.consumer_containerd_kb, "27200000", "a slow walk that ends in time is measured, not cut");
  assert.equal(slow.consumer_npm_cache_kb, "10");
  assert.equal(slow.consumer_walk_state, "walked");
  assert.equal(slow.consumer_walk_budget_exhausted, undefined, "a complete walk names nothing as cut");
  for (const budget of ["junk", "0", ""]) {
    const beat = measure({ RMD_CONSUMER_WALK_BUDGET_S: budget });
    assert.equal(beat.consumer_walk_state, "walked", `budget ${JSON.stringify(budget)}`);
    assert.equal(beat.consumer_npm_cache_kb, "10", `budget ${JSON.stringify(budget)} must not spend the walk at once`);
  }
});


test("liveness is published before a consumer walk and the completed sizes supplement the same beat", () => {
  measure({ PUBLISH: "1" }, { inspect: (dir) => {
    const events = readFileSync(join(dir, "events"), "utf8").trim().split("\n");
    assert.equal(events[0], "push:1", "the first consumer cannot delay the first confirmed publication");
    assert.ok(events.some(line => line.startsWith("du:")), "positive control: the real script ran its consumer walks");
    assert.equal(events.at(-1), "push:2", "the completed walk is published after its sizes are known");
    const early = readFileSync(join(dir, "published.1"), "utf8");
    const final = readFileSync(join(dir, "published.2"), "utf8");
    assert.match(early, /^daemon_verdict=/m);
    assert.match(early, /^consumer_walk_state=pending$/m);
    assert.doesNotMatch(early, /^consumer_.*_kb=/m, "unmeasured sizes are absent");
    assert.match(final, /^consumer_worktrees_kb=42000$/m);
    assert.match(final, /^consumer_walk_state=walked$/m);
    assert.equal(/^beat_ts=(.*)$/m.exec(early)?.[1], /^beat_ts=(.*)$/m.exec(final)?.[1]);
    assert.equal(readFileSync(join(dir, "state-root/state/heartbeat-last.txt"), "utf8").trim(),
      /^beat_ts=(.*)$/m.exec(early)?.[1], "the confirmed liveness push advances the previous-beat receipt");
  } });
});

test("a failed consumer supplement preserves the published liveness and a failed first push never walks", () => {
  const beat = measure({ PUBLISH: "1", GIT_SECOND_PUSH_FAIL: "1" }, { inspect: (dir) => {
    assert.equal(readFileSync(join(dir, "push-count"), "utf8"), "2");
    assert.match(readFileSync(join(dir, "published.1"), "utf8"), /^daemon_verdict=/m);
  } });
  assert.equal(beat.consumer_walk_state, "pending");
  assert.equal(beat.consumer_worktrees_kb, undefined, "a failed supplement cannot claim published sizes");
  measure({ PUBLISH: "1", GIT_PUSH_FAIL: "1" }, { status: 1, inspect: (dir) => {
    assert.deepEqual(readFileSync(join(dir, "events"), "utf8").trim().split("\n"), ["push:1"]);
  } });
});

// CI's full slow tier left this file's budget test red (#19511, three runs; run 44407112451): the beat
// listed the runner's real /tmp, where concurrent suites keep thousands of rmd-* dirs, and timed that
// listing instead of its own fixture. The fixture's beat must never reach the host's /tmp.
test("the fixture's beat never walks a leftover in the host's real /tmp", (t) => {
  const sentinel = mkdtempSync(join("/tmp", `${RMD_TMP_PREFIX}heartbeat-host-sentinel-`));
  t.after(() => rmSync(sentinel, { recursive: true, force: true }));
  let log = "";
  const beat = measure({}, { inspect: (dir) => { log = readFileSync(join(dir, "ionice.log"), "utf8"); } });
  assert.ok(log.includes("rmd-leftover"), "positive control: the fixture's own temp leftover is walked");
  assert.ok(!log.includes(sentinel), `the beat walked ${sentinel}, a dir in the host's /tmp`);
  assert.equal(beat.consumer_walk_state, "walked");
});

// The branch holds one beat. Sizes that only the walking beat carried were gone five minutes later, so the
// gardener, which looks every 30 minutes, last saw any on 2026-12-23 and named them on a page of 2026-12-31.
const EARLIER_SIZES = "consumer_worktrees_kb=77\nconsumer_worktrees_device=/dev/data\nconsumer_measured_ts=2026-12-23T16:10:01Z\n";

test("a beat that walks nothing repeats the last sizes with the time they were measured", () => {
  const used = Number(walked({}).beat.consumer_walk_signature);
  const unmoved = `walk_used_kb=${used}\nwalk_epoch=${beatNowS()}\nprev_used_kb=${used}\nnoise_kb=0\n`;
  for (const [label, beatN, walkState] of [["between two measuring beats", "1", undefined], ["on a disk that did not move", "6", "unchanged"]] as const) {
    const beat = measure({ PUBLISH: "1", BEAT_N: beatN }, { state: unmoved, sizes: EARLIER_SIZES });
    assert.deepEqual([beat.consumer_worktrees_kb, beat.consumer_worktrees_device, beat.consumer_measured_ts],
      ["77", "/dev/data", "2026-12-23T16:10:01Z"], label);
    assert.equal(beat.consumer_walk_state, walkState, label);
  }
  const undated = measure({ PUBLISH: "1", BEAT_N: "1" }, { sizes: "consumer_worktrees_kb=77\n" });
  assert.equal(undated.consumer_worktrees_kb, undefined, "sizes with no time are not repeated");
});

test("a walk's sizes replace the saved ones, and the next beat has them", () => {
  measure({ PUBLISH: "1" }, { sizes: EARLIER_SIZES, inspect: (dir) => {
    const early = readFileSync(join(dir, "published.1"), "utf8");
    const final = readFileSync(join(dir, "published.2"), "utf8");
    const beatTs = /^beat_ts=(.*)$/m.exec(final)![1];
    assert.match(early, /^consumer_worktrees_kb=77$/m, "until the walk ends the beat has the earlier sizes");
    assert.match(early, /^consumer_measured_ts=2026-12-23T16:10:01Z$/m);
    const saved = readFileSync(join(dir, "state-root/state/consumer-sizes.last"), "utf8");
    for (const text of [final, saved]) {
      assert.deepEqual(text.match(/^consumer_worktrees_kb=.*$/gm), ["consumer_worktrees_kb=42000"]);
      assert.deepEqual(text.match(/^consumer_measured_ts=.*$/gm), [`consumer_measured_ts=${beatTs}`]);
    }
  } });
});

// du exits 1 when a file goes while it walks, and a folder in use always has one. On 2026-12-31 the host's live
// state folder read unknown for that, on the disk the page was about.
test("a folder whose files vanish while it is walked keeps its size", () => {
  const gone = "du: cannot access '/s/a.tmp': No such file or directory\\ndu: cannot read directory '/s/b': No such file or directory\\n";
  const beat = measure({ STATE_DU_ERROR: gone });
  assert.equal(beat.consumer_state_kb, "52000000");
  assert.equal(beat.consumer_state_unread, undefined);
});

test("a size that cannot be read is unknown and says why", () => {
  const gone = "du: cannot access '/s/a.tmp': No such file or directory\\n";
  for (const [error, why] of [
    [`${gone}du: cannot read directory '/s/private': Permission denied\\n`, "denied"],
    [`${gone}du: reading '/s/b': Input/output error\\n`, "error"],
  ] as const) {
    const beat = measure({ STATE_DU_ERROR: error });
    assert.deepEqual([beat.consumer_state_kb, beat.consumer_state_unread], ["unknown", why]);
  }
  for (const [failure, why] of [["absent", "absent"], ["partial", "error"], ["junk", "error"], ["missing", "error"]]) {
    const beat = measure({ BAD_CONTAINERD: failure! });
    assert.deepEqual([beat.consumer_containerd_kb, beat.consumer_containerd_unread], ["unknown", why], failure);
  }
  const cut = measure({ FAKE_CLOCK: "1", SLOW_DU: "/var/lib/containerd", SLOW_DU_S: "10", RMD_CONSUMER_WALK_BUDGET_S: "2" });
  assert.deepEqual([cut.consumer_containerd_unread, cut.consumer_tmp_leftovers_unread], ["cut", "cut"]);
});
