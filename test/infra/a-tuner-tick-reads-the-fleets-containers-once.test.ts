/**
 * W1-T19065 — one tuner tick reads the running containers once.
 *
 * MEASURED 2026-12-26 on a fleet of ten: each tick of deploy/memory-high-tuner.sh started docker 57 times, 44 of them
 * for a peer order that only pressure tier 2 reads, and nine watchdogs run a tick each. These drive the SHIPPED shell
 * through real bash. The docker here is a fake over a table of containers that logs its arguments.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TUNER = join(REPO_ROOT, "deploy", "memory-high-tuner.sh");
const CORE = "remudero-daemon", SERVE = "remudero-serve", SITE = "remudero-site-daemon";
const NAMES = [CORE, SERVE, SITE, "remudero-console-daemon", "remudero-ops-daemon", "remudero-a-daemon", "remudero-b-daemon", "remudero-c-daemon", "remudero-d-daemon", "remudero-e-daemon"];
const MIB = 1_048_576;

type Fault = "none" | "no-shared-answer" | "one-gone" | "no-list";

/** A fleet of ten healthy containers: a cgroup tree, a registry, a mountinfo per pid, and the fake docker over it. */
function fleet(availableMib = 16_000) {
  const root = mkdtempSync(join(tmpdir(), "rmd-tuner-once-"));
  const at = (...parts: string[]) => join(root, ...parts);
  for (const dir of ["bin", "cg/system.slice"]) mkdirSync(at(dir), { recursive: true });
  const state = (name: string) => at(`state-${name === SERVE ? CORE : name}`);
  const table = new Map<string, { id: string; pid: number }>();
  const writeTable = () => writeFileSync(at("table"), [...table].map(([name, c]) => `${name} ${c.id} ${c.pid} ${state(name)}\n`).join(""));
  const start = (name: string, seed: number) => {
    const old = table.get(name);
    if (old) rmSync(at("cg/system.slice", `docker-${old.id}.scope`), { recursive: true });
    const id = seed.toString(16).padStart(64, "0"), cg = at("cg/system.slice", `docker-${id}.scope`);
    mkdirSync(cg, { recursive: true });
    mkdirSync(at("proc", String(seed)), { recursive: true });
    mkdirSync(join(state(name), "state"), { recursive: true });
    const files = {
      "memory.high": `${9000 * MIB}`, "memory.max": `${20_000 * MIB}`, "memory.current": `${8000 * MIB}`, "memory.peak": `${9000 * MIB}`,
      "memory.swap.current": "0", "memory.swap.max": "max", "memory.events": "high 10", "cpu.weight": "100",
      "memory.stat": `anon ${1000 * MIB}\nfile ${5000 * MIB}\nshmem 0\ninactive_file ${2000 * MIB}\nworkingset_refault_file 100\nworkingset_refault_anon 0`,
    };
    for (const [file, text] of Object.entries(files)) writeFileSync(join(cg, file), `${text}\n`);
    writeFileSync(at("proc", String(seed), "mountinfo"), `20 1 0:31 /mounted-${seed} /home/node/Remudero rw - ext4 /dev/sdb rw\n`);
    table.set(name, { id, pid: seed });
    writeTable();
  };
  NAMES.forEach((name, i) => start(name, 4096 + i));
  writeFileSync(at("registry.yaml"), "instances:\n" + NAMES.filter((name) => name !== SERVE)
    .map((name) => `  ${name}:\n${name === CORE ? "    primary: true\n" : ""}    container_name: ${name}\n    state_dir: ${state(name)}\n`).join(""));
  const fake = (name: string, body: string) => writeFileSync(at("bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  fake("docker", [
    `printf '%s\\n' "$*" >> "$T/calls"`,
    `if [ "$1" = ps ]; then [ "$FAULT" != no-list ] || exit 1; while read -r n id p s; do echo "$n $id"; done < "$T/table"; exit; fi`,
    `f="$3"; shift 3; rc=0`,
    `case "$f" in *'"pid '*) [ "$FAULT" != no-shared-answer ] || exit 1; shared=1 ;; *) shared= ;; esac`,
    `for want in "$@"; do hit=`,
    `  while read -r n id p s; do`,
    `    [ "$want" = "$n" ] || [ "$want" = "$id" ] || continue`,
    `    [ -z "$shared" ] || [ "$FAULT" != one-gone ] || [ "$n" != ${SITE} ] || continue`,
    `    hit=1; daemon=; [ "$n" = ${SERVE} ] || daemon=1`,
    `    case "$f" in`,
    `      '{{.Id}}') echo "$id" ;;`,
    `      '{{.State.Pid}}') echo "$p" ;;`,
    `      *'"pid '*) echo "pid $id $p /$n"; [ -z "$daemon" ] || echo "cmd $id /$n o/$n"; echo "bind $id \${#s} $s" ;;`,
    `      *.Config.Cmd*) [ -z "$daemon" ] || echo "/$n o/$n" ;;`,
    `      *) echo "$s" ;;`,
    `    esac`,
    `  done < "$T/table"`,
    `  [ -n "$hit" ] || rc=1`,
    `done; exit $rc`,
  ].join("\n"));
  // The observer answers each daemon's weight, and keeps what it was asked.
  fake("observer", `printf '%s\\n' "$@" > "$T/observer"; shift 2; out=; while [ $# -gt 0 ]; do out="$out 100"; shift 2; done; echo $out`);
  // systemd refuses, so a write goes to the cgroup file itself.
  fake("systemctl", "exit 1");
  writeFileSync(at("vmstat"), "pswpin 0\nzswpin 0\nallocstall_normal 0\n");
  writeFileSync(at("psi"), "full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
  writeFileSync(at("meminfo"), `MemTotal: ${32_000 * 1024} kB\nMemAvailable: ${availableMib * 1024} kB\n`);
  const tick = (container: string, fault: Fault = "none") => {
    writeFileSync(at("calls"), "");
    // A sample of an earlier tick, so the decision is reached.
    writeFileSync(join(state(container), "state", `memory-high-sample-${container}.txt`), `v1 ${Math.floor(Date.now() / 1000) - 300} ${table.get(container)!.id} 10 100 0 0 0 0\n`);
    const run = spawnSync("bash", ["-x", TUNER, "--container", container, "--state-dir", state(container)], {
      encoding: "utf8",
      env: {
        PATH: `${at("bin")}:${process.env.PATH}`, T: root, FAULT: fault, RMD_CGROUP_ROOT: at("cg"), RMD_VMSTAT_PATH: at("vmstat"), RMD_HOST_PSI_MEMORY_PATH: at("psi"),
        RMD_MEMINFO_PATH: at("meminfo"), RMD_RESOURCE_POLICY_REGISTRY: at("registry.yaml"), RMD_CPU_PROC_ROOT: at("proc"),
        RMD_MEMORY_WEIGHTS: NAMES.map((name) => `${name}=2`).join(" "),
        RMD_CPU_WEIGHT_OBSERVER_CLIENT: at("bin", "observer"), RMD_MEMORY_HIGH_SUDO: "env",
      },
    });
    assert.equal(run.status, 0, run.stderr);
    const weights = join(state(container), "state", "cpu-weights.json");
    const written = existsSync(weights) ? JSON.parse(readFileSync(weights, "utf8")) as { self: string; weights: object; applied_weights: object } : undefined;
    return {
      calls: readFileSync(at("calls"), "utf8").split("\n").filter(Boolean),
      said: run.stdout,
      ordered: /^\++ mht_peer_order /m.test(run.stderr), // the shell's own trace of what it ran
      weights: written && { self: written.self, weights: written.weights, applied: written.applied_weights },
      asked: written === undefined ? "" : readFileSync(at("observer"), "utf8").replaceAll(root, ""),
    };
  };
  return { start, tick, table, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("W1-T19065 criterion 1: a tick over ten containers starts docker three times and still names every container", () => {
  const f = fleet();
  try {
    const core = f.tick(CORE);
    assert.deepEqual(core.calls.map((call) => call.split(" ")[0]), ["inspect", "ps", "inspect"], core.calls.join("\n"));
    assert.deepEqual(Object.keys(core.weights!.weights), NAMES);
    assert.deepEqual(Object.keys(core.weights!.applied), NAMES.filter((name) => name !== SERVE));
    for (const [name, { pid }] of f.table) assert.equal(core.asked.includes(`mounted-${pid}\n`), name !== SERVE, name);
    assert.match(core.asked, /\/state-remudero-daemon\/state\/ledger\.ndjson/, "the primary's state mount names the ledger");
    // Serve has no weight file to write, so its tick needs no third read.
    assert.deepEqual(f.tick(SERVE).calls.map((call) => call.split(" ")[0]), ["inspect", "ps"]);
  } finally {
    f.cleanup();
  }
});

test("W1-T19065 criterion 2: a container the shared read did not describe is asked for on its own, and nothing is lost", () => {
  const once = (fault: Fault) => {
    const f = fleet();
    try {
      return f.tick(CORE, fault);
    } finally {
      f.cleanup();
    }
  };
  const whole = once("none"), gone = once("one-gone"), none = once("no-shared-answer"), unlisted = once("no-list");
  const siteId = (4096 + NAMES.indexOf(SITE)).toString(16).padStart(64, "0"), alone = gone.calls.slice(3);
  assert.ok(alone.length > 0 && alone.every((call) => call.endsWith(` ${siteId}`)), `only the missing one is asked again:\n${alone.join("\n")}`);
  assert.ok(none.calls.length > NAMES.length, "every container is asked for on its own");
  for (const other of [gone, none]) {
    assert.deepEqual([other.weights, other.asked, other.said], [whole.weights, whole.asked, whole.said]);
  }
  // Without a list the tick says so, writes no weights, and still makes the same memory decision from the policy.
  assert.match(unlisted.said, /could not confirm the fleet's cpu\.weight/);
  assert.equal(unlisted.weights, undefined);
  assert.equal(unlisted.said.split("\n")[0], whole.said.split("\n")[0]);
});

test("W1-T19065 criterion 3: the next tick sees a container that was replaced, because nothing is kept between ticks", () => {
  const f = fleet();
  try {
    assert.match(f.tick(CORE).asked, /mounted-4098\n/);
    f.start(SITE, 8192);
    const after = f.tick(CORE);
    assert.match(after.asked, /mounted-8192\n/);
    assert.doesNotMatch(after.asked, /mounted-4098\n/);
    assert.equal(after.calls.length, 3);
  } finally {
    f.cleanup();
  }
});

test("W1-T19065 criterion 4: the peer order is read at pressure tier 2 and at no other tier", () => {
  // Under the reserve without other signs is tier 2; under two reserves is tier 1; far above them is tier 0.
  for (const [available, tier, ordered] of [[16_000, "no squeeze", false], [3_000, "tier 1", false], [1_500, "tier 2", true]] as const) {
    const f = fleet(available);
    try {
      const { said, calls, ordered: read } = f.tick("remudero-e-daemon");
      assert.match(said, new RegExp(tier), said);
      assert.equal(read, ordered, said);
      assert.equal(/another container is further above|peer ordering unavailable|shrink/.test(said), ordered, said);
      assert.equal(calls.length, 3, "the peer policies name their containers from the same list");
    } finally {
      f.cleanup();
    }
  }
});

test("W1-T19065: the docker client itself renders the shared read's template", { skip: spawnSync("docker", ["--version"]).status !== 0 && "no docker client here" }, async () => {
  const bind = (Source: string) => ({ Type: "bind", Source, Destination: "/home/node/Remudero" });
  const id = (c: string) => c.repeat(64);
  const containers = [
    { Id: id("a"), Name: "/remudero-daemon", State: { Pid: 11 }, Config: { Cmd: ["./bin/rmd", "daemon", "--repo", "o/r"] }, Mounts: [{ Type: "volume", Source: "/v", Destination: "/d" }, bind("/home/c/a b")] },
    { Id: id("b"), Name: "/no-command", State: { Pid: 22 }, Config: { Cmd: null }, Mounts: [] },
    { Id: id("c"), Name: "/other-command", State: { Pid: 33 }, Config: { Cmd: ["node", "x"] }, Mounts: [bind("/home/c/r")] },
  ];
  const dir = mkdtempSync(join(tmpdir(), "rmd-tuner-api-")), socket = join(dir, "d.sock");
  const api = createServer((request, response) => {
    const found = containers.find((c) => request.url?.includes(`/containers/${c.Id}/json`));
    response.setHeader("Api-Version", "1.47");
    response.setHeader("Content-Type", "application/json");
    if (request.url?.includes("_ping")) response.end("OK");
    else if (found) response.end(JSON.stringify(found));
    else { response.statusCode = 404; response.end('{"message":"no such container"}'); }
  });
  try {
    await new Promise<void>((done) => api.listen(socket, done));
    const list = [...containers.map((c) => `${c.Name.slice(1)} ${c.Id}`), `gone ${id("d")}`].join("\n");
    const child = spawn("bash", ["-c", '. "$1"; MHT_FLEET_PS="$2"; mht_fleet_facts; printf "%s\\n" "$MHT_FACTS"', "bash", TUNER, list],
      { env: { PATH: process.env.PATH, HOME: dir, DOCKER_HOST: `unix://${socket}` } });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    await new Promise((done) => child.on("close", done));
    assert.deepEqual(out.split("\n").filter(Boolean), [
      `pid ${id("a")} 11 /remudero-daemon`, `cmd ${id("a")} /remudero-daemon o/r`, `bind ${id("a")} 11 /home/c/a b`,
      `pid ${id("b")} 22 /no-command`, `pid ${id("c")} 33 /other-command`, `bind ${id("c")} 9 /home/c/r`,
    ]);
  } finally {
    api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
