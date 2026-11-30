import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TUNER = join(REPO_ROOT, "deploy/memory-high-tuner.sh");
const CORE = "remudero-daemon";
const CONSOLE = "remudero-console-daemon";
const SERVE = "remudero-serve";
const EQUAL = { [CORE]: 59, [CONSOLE]: 59, [SERVE]: 303 };
const PROPORTIONAL = { [CORE]: 101, [CONSOLE]: 17, [SERVE]: 303 };

function host(t: TestContext, driver: "systemd" | "cgroupfs" = "systemd") {
  const { dir } = ownedFixtureDir(t, "flow-cpu-weights");
  const bin = join(dir, "bin");
  const cg = join(dir, "cg");
  const refuseIncrease = join(dir, "refuse-cpu-increase");
  const roots = { [CORE]: join(dir, "core"), [CONSOLE]: join(dir, "console") };
  const ledger = join(roots[CORE], "state", "ledger.ndjson");
  mkdirSync(bin);
  for (const root of Object.values(roots)) mkdirSync(join(root, "state"), { recursive: true });
  const fleet = [
    { name: CORE, id: "a".repeat(64), weight: EQUAL[CORE] },
    { name: CONSOLE, id: "b".repeat(64), weight: EQUAL[CONSOLE] },
    { name: SERVE, id: "c".repeat(64), weight: EQUAL[SERVE] },
  ];
  const scopes = Object.fromEntries(fleet.map(({ name, id }) => [name,
    driver === "systemd" ? join(cg, "system.slice", `docker-${id}.scope`) : join(cg, "docker", id),
  ]));
  for (const { name, weight } of fleet) {
    const scope = scopes[name]!;
    mkdirSync(scope, { recursive: true });
    writeFileSync(join(scope, "memory.high"), "2147483648\n");
    writeFileSync(join(scope, "cpu.weight"), `${weight}\n`);
  }
  const fake = (name: string, body: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const inspect = fleet.map(({ name, id }) => `${name}) echo '${id}' ;;`).join(" ");
  const ps = fleet.map(({ name, id }) => `'${name} ${id}'`).join(" ");
  fake("docker", `case "$1" in inspect) case "$4" in ${inspect} *) exit 1 ;; esac ;; ps) printf '%s\\n' ${ps} ;; *) exit 1 ;; esac`);
  fake("systemctl", [
    '[ "$1" = set-property ] && [ "$2" = --runtime ] || exit 1',
    `if [ -f '${refuseIncrease}' ] && [ "$4" = CPUWeight=101 ]; then exit 0; fi`,
    'case "$4" in CPUWeight=*) printf \'%s\\n\' "${4#CPUWeight=}" > "$RMD_CGROUP_ROOT/system.slice/$3/cpu.weight" ;; *) exit 1 ;; esac',
  ].join("\n"));
  const registry = join(dir, "instances.yaml");
  writeFileSync(registry, [
    "instances:", "  core:", "    primary: true", `    container_name: ${CORE}`, `    state_dir: ${roots[CORE]}`,
    "  console:", `    container_name: ${CONSOLE}`, `    state_dir: ${roots[CONSOLE]}`, "",
  ].join("\n"));
  const at = Date.now() - 5_000;
  function allocation(mode: "enforce" | "shadow", consoleLanes = 1, ageMs = 0) {
    const run = { run_id: "DAEMON-fixture", task_id: "DAEMON", lane: "daemon" };
    const row = {
      ...run, ts: new Date(at - ageMs).toISOString(), step: "flow.allocation", mode, host_worker_budget: 8,
      instances: [
        { instance: "core", shares: { build: 3, review: 2, fix: 1 } },
        { instance: "console", shares: { build: 0, review: consoleLanes, fix: 0 } },
      ],
    };
    const tick = { ...run, ts: new Date(at - ageMs - 10).toISOString(), step: "daemon.tick", poll_interval_ms: 60_000 };
    appendFileSync(ledger, [tick, row].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  }
  function weights() {
    return Object.fromEntries(fleet.map(({ name }) => [name, Number(readFileSync(join(scopes[name]!, "cpu.weight"), "utf8"))]));
  }
  function seedUnequalWeights() {
    for (const name of [CORE, CONSOLE] as const) {
      writeFileSync(join(scopes[name]!, "cpu.weight"), `${PROPORTIONAL[name]}\n`);
    }
  }
  function tick(container: keyof typeof roots = CORE) {
    const root = roots[container];
    execFileSync("bash", [TUNER, "--container", container, "--state-dir", root], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RMD_CGROUP_ROOT: cg,
        RMD_RESOURCE_POLICY_REGISTRY: registry,
        RMD_MEMORY_HIGH_SUDO: "env",
        RMD_MEMINFO_PATH: join(dir, "absent-meminfo"),
        RMD_VMSTAT_PATH: join(dir, "absent-vmstat"),
        RMD_HOST_PSI_MEMORY_PATH: join(dir, "absent-psi"),
      },
    });
    return JSON.parse(readFileSync(join(root, "state", "cpu-weights.json"), "utf8")) as {
      weights: Record<string, number>;
      applied_weights: Record<string, number>;
    };
  }
  return { allocation, ledger, refuseIncrease, seedUnequalWeights, tick, weights };
}

test("W1-T15013 criterion 1: six lanes get six times the weight of one, rounded within the daemon budget", (t) => {
  for (const driver of ["systemd", "cgroupfs"] as const) {
    const h = host(t, driver);
    h.allocation("enforce");
    appendFileSync(h.ledger, JSON.stringify({ step: "unrelated", detail: "x".repeat(70_000) }) + "\n");
    const record = h.tick(CONSOLE);
    const actual = h.weights();
    assert.deepEqual(actual, PROPORTIONAL);
    assert.equal(actual[CORE]! + actual[CONSOLE]!, EQUAL[CORE] + EQUAL[CONSOLE]);
    assert.deepEqual(record.weights, actual);
    assert.deepEqual(record.applied_weights, { [CORE]: 101, [CONSOLE]: 17 });

    h.allocation("enforce", 0);
    assert.deepEqual(h.tick().weights, PROPORTIONAL, "an idle daemon keeps a lane's share");
  }
});

test("W1-T15013 criterion 2: absent, stale or shadow allocations heal both daemons to the launch weights", (t) => {
  const h = host(t);
  const assertEqual = () => {
    const record = h.tick();
    assert.deepEqual(h.weights(), EQUAL);
    assert.deepEqual(record.weights, EQUAL);
    assert.deepEqual(record.applied_weights, { [CORE]: 59, [CONSOLE]: 59 });
  };
  const enforce = () => {
    h.allocation("enforce");
    h.tick();
    assert.deepEqual(h.weights(), PROPORTIONAL);
  };
  h.seedUnequalWeights();
  assertEqual();
  enforce();
  h.allocation("shadow");
  assertEqual();
  enforce();
  h.allocation("enforce", 1, 121_000);
  assertEqual();
  enforce();
  rmSync(h.ledger);
  assertEqual();
});

test("a failed CPU weight readback restores the weight already given back and leaves the record alone", (t) => {
  const h = host(t);
  const previous = h.tick();
  h.allocation("enforce");
  writeFileSync(h.refuseIncrease, "");
  assert.deepEqual(h.tick(), previous);
  assert.deepEqual(h.weights(), EQUAL);
  rmSync(h.refuseIncrease);
  assert.deepEqual(h.tick().weights, PROPORTIONAL);
});
