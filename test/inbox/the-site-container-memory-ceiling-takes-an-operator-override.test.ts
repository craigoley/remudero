/**
 * W1-T15298: RMD_SITE_MEMORY_LIMIT_MIB sets the site daemon's memory.max, as RMD_SERVE_MEMORY_LIMIT_MIB
 * does serve's. These tests source the real deploy/resource-policy.sh against a fixture meminfo.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const POLICY = join(REPO_ROOT, "deploy", "resource-policy.sh");
const CORE = "remudero-daemon", SERVE = "remudero-serve", CONSOLE = "remudero-console-daemon", SITE = "remudero-site-daemon";

/** A host of `hostMib` where every fleet container has learned a 6000 MiB peak. */
function host(t: TestContext, hostMib: number) {
  const { dir } = ownedFixtureDir(t, "site-memory-override");
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(join(dir, "meminfo"), `MemTotal:       ${hostMib * 1024} kB\n`);
  for (const name of [CORE, SERVE, CONSOLE, SITE]) {
    writeFileSync(join(dir, "state", `memory-peak-${name}.json`), `{"container":"${name}","peak_mib":6000}\n`);
  }
  return dir;
}

/** The launch arguments and policy note `container`'s launcher gets, in a clean environment. */
function launch(dir: string, container: string, env: Record<string, string> = {}) {
  const build = container === SERVE
    ? 'resource_policy_serve_args; a=("${RESOURCE_POLICY_SERVE_ARGS[@]}")'
    : 'resource_policy_build_args "$2"; a=("${RESOURCE_POLICY_BUILD_ARGS[@]}")';
  const run = spawnSync("bash", ["-c", `set -eu; source "$1"; ${build}; printf "%s\\n" "\${a[@]}" "note=$RESOURCE_POLICY_NOTE"`, "policy", POLICY, container], {
    encoding: "utf8",
    // RMD_INSTANCE_REGISTRY is set but empty, and docker is never found running a fixture container.
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", STATE_DIR: dir, RMD_INSTANCE_REGISTRY: "",
      RMD_MEMINFO_PATH: join(dir, "meminfo"), RMD_CGROUP_ROOT: join(dir, "cgroup"), ...env },
  });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trimEnd().split("\n");
  return { args: lines.slice(0, -1), note: lines.at(-1)! };
}

const memoryArgs = (args: string[]) => args.filter((a) => a.startsWith("--memory"));
const highArg = (mib: number) => `--annotation=org.systemd.property.MemoryHigh=uint64 ${mib * 1048576}`;

test("W1-T15298 criterion 1: an operator override sets the site container's memory ceiling, even on an overcommitted host", (t) => {
  const dir = host(t, 16000); // four 6000 MiB peaks on a 16,000 MiB host
  assert.match(launch(dir, SITE).note, /OVERCOMMITTED/, "the control: without the override this host is overcommitted");
  const got = launch(dir, SITE, { RMD_SITE_MEMORY_LIMIT_MIB: "3072" });
  assert.deepEqual(memoryArgs(got.args), ["--memory=3072m", `--memory-swap=${3072 + 4096}m`]);
  assert.match(got.note, /memory ceiling 3072 MiB \(\+4096 MiB swap\) from operator override RMD_SITE_MEMORY_LIMIT_MIB=3072/);
  assert.doesNotMatch(got.note, /OVERCOMMITTED/);
  // The learned 6000 MiB peak starts memory.high, held under 95% of the override's 3072 MiB ceiling.
  assert.ok(got.args.includes(highArg(2918)), got.args.join("\n"));
  const low = launch(dir, SITE, { RMD_SITE_MEMORY_LIMIT_MIB: "2000", RMD_BUILD_SWAP_MIB: "1000" });
  assert.deepEqual(memoryArgs(low.args), ["--memory=2000m", "--memory-swap=3000m"]);
  assert.ok(low.args.includes(highArg(1900)), "held at 95% of the override ceiling");
  // RMD_SITE_CONTAINER_NAME names which container is the site daemon.
  const renamed = { RMD_SITE_MEMORY_LIMIT_MIB: "3072", RMD_SITE_CONTAINER_NAME: "other-site" };
  assert.deepEqual(memoryArgs(launch(dir, "other-site", renamed).args), ["--memory=3072m", "--memory-swap=7168m"]);
  assert.deepEqual(launch(dir, SITE, renamed), launch(dir, SITE));
  // As with serve's override, an unreadable MemTotal keeps the operator's ceiling; only memory.high is lost.
  writeFileSync(join(dir, "meminfo"), "");
  const unread = launch(dir, SITE, { RMD_SITE_MEMORY_LIMIT_MIB: "3072" });
  assert.deepEqual(memoryArgs(unread.args), ["--memory=3072m", "--memory-swap=7168m"]);
  assert.match(unread.note, /operator override RMD_SITE_MEMORY_LIMIT_MIB=3072; .* NO memory\.high/);
  assert.ok(!unread.args.some((a) => a.startsWith("--annotation")), unread.args.join("\n"));
});

test("W1-T15298 criterion 2: with no override, every container's memory arguments are unchanged", (t) => {
  for (const hostMib of [16000, 64000]) {
    const dir = host(t, hostMib);
    // The shared budget's own answer for the site daemon, read from the function itself.
    const shared = spawnSync("bash", ["-c", `source "$1"; resource_policy_shared_memory_max ${SITE}; printf "%s\\n%s" "$RP_MAX" "$RP_MAX_NOTE"`, "policy", POLICY], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", STATE_DIR: dir, RMD_INSTANCE_REGISTRY: "",
        RMD_MEMINFO_PATH: join(dir, "meminfo"), RMD_CGROUP_ROOT: join(dir, "cgroup") },
    });
    const [max, note] = shared.stdout.split("\n");
    const unset = launch(dir, SITE);
    assert.deepEqual(memoryArgs(unset.args), [`--memory=${max}m`, `--memory-swap=${Number(max) + 4096}m`]);
    assert.ok(unset.note.includes(note!), unset.note);
    for (const value of ["", "0", "-1", "08", "3g"]) {
      assert.deepEqual(launch(dir, SITE, { RMD_SITE_MEMORY_LIMIT_MIB: value }), unset, `${JSON.stringify(value)} is not an override`);
    }
    // The control: this value is live for the site daemon, so the others' equality below is not vacuous.
    assert.deepEqual(memoryArgs(launch(dir, SITE, { RMD_SITE_MEMORY_LIMIT_MIB: "3072" }).args), ["--memory=3072m", "--memory-swap=7168m"]);
    for (const other of [CORE, CONSOLE, SERVE]) {
      assert.deepEqual(launch(dir, other, { RMD_SITE_MEMORY_LIMIT_MIB: "3072" }), launch(dir, other), `${other} is not the site daemon`);
    }
  }
});
