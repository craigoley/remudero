import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { computeFlowAllocation } from "#src/lib/flow-allocation.js";
import { publishFlowSnapshot } from "#src/lib/flow-snapshot.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { defaultInstance } from "#src/lib/host-memory-ledger.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TUNER = join(REPO_ROOT, "deploy/memory-high-tuner.sh");
const OBSERVER = join(REPO_ROOT, "deploy/cpu-weight-observer.py");
const CORE = "remudero-daemon";
const CONSOLE = "remudero-console-daemon";
const SERVE = "remudero-serve";
const EQUAL = { [CORE]: 59, [CONSOLE]: 59, [SERVE]: 303 };
const PROPORTIONAL = { [CORE]: 101, [CONSOLE]: 17, [SERVE]: 303 };
const RECYCLED_EQUAL = { [CORE]: 303, [CONSOLE]: 303, [SERVE]: 303 };
const RECYCLED_PROPORTIONAL = { [CORE]: 519, [CONSOLE]: 87, [SERVE]: 303 };

function host(t: TestContext, driver: "systemd" | "cgroupfs" = "systemd", daemonWeight = 59) {
  const { dir } = ownedFixtureDir(t, "flow-cpu-weights");
  const bin = join(dir, "bin");
  const cg = join(dir, "cg");
  const procRoot = join(dir, "proc");
  const pids = { [CORE]: 401, [CONSOLE]: 402 };
  let coreAtFilesystemRoot = false;
  const systemdRun = join(dir, "systemd");
  const refuseIncrease = join(dir, "refuse-cpu-increase");
  const roots = { [CORE]: join(dir, "rmd-state2"), [CONSOLE]: join(dir, "remudero-console-state") };
  let ledger = join(roots[CORE], "state", "ledger.ndjson");
  let coreContainer = CORE;
  let coreLaunchRepo = "remudero";
  let consoleContainer = CONSOLE;
  let consoleCommandVisible = true;
  const dockerName = (name: string) => {
    if (name === CORE) return coreContainer;
    return name === CONSOLE ? consoleContainer : name;
  };
  mkdirSync(bin);
  for (const root of Object.values(roots)) mkdirSync(join(root, "state"), { recursive: true });
  const fleet = [
    { name: CORE, id: "a".repeat(64), weight: daemonWeight },
    { name: CONSOLE, id: "b".repeat(64), weight: daemonWeight },
    { name: SERVE, id: "c".repeat(64), weight: EQUAL[SERVE] },
  ];
  const scopes: Record<string, string> = {};
  function startContainer({ name, id, weight }: (typeof fleet)[number]) {
    const scope = driver === "systemd" ? join(cg, "system.slice", `docker-${id}.scope`) : join(cg, "docker", id);
    scopes[name] = scope;
    mkdirSync(scope, { recursive: true });
    writeFileSync(join(scope, "memory.high"), "2147483648\n");
    writeFileSync(join(scope, "cpu.weight"), `${weight}\n`);
  }
  for (const container of fleet) startContainer(container);
  const fake = (name: string, body: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  function writeMountinfo() {
    for (const name of [CORE, CONSOLE] as const) {
      const proc = join(procRoot, String(pids[name]));
      mkdirSync(proc, { recursive: true });
      const root = name === CORE && coreAtFilesystemRoot
        ? "/" : roots[name].replaceAll(" ", String.fromCharCode(92) + "040");
      writeFileSync(join(proc, "mountinfo"), `20 1 0:31 ${root} /home/node/Remudero rw - ext4 /dev/sdb rw\n`);
    }
  }
  function updateDocker() {
    writeMountinfo();
    const processIds = fleet.flatMap(({ name, id }) => {
      const pid = pids[name as keyof typeof pids];
      return pid ? [`${id}) echo ${pid} ;;`] : [];
    }).join(" ");
    const inspect = fleet.map(({ name, id }) => `${dockerName(name)}) echo '${id}' ;;`).join(" ");
    const mounts = fleet.flatMap(({ name, id }) => {
      const root = roots[name as keyof typeof roots];
      return root ? [`${dockerName(name)}|${id}) echo '${root}' ;;`] : [];
    }).join(" ");
    const commands = fleet.flatMap(({ name, id }) => {
      const repo = name === CORE ? coreLaunchRepo : name === CONSOLE && consoleCommandVisible ? "craigoley/remudero-console" : "";
      return repo ? [`${id}) echo '/${dockerName(name)} ${repo}' ;;`] : [];
    }).join(" ");
    const ps = fleet.map(({ name, id }) => `'${dockerName(name)} ${id}'`).join(" ");
    fake("docker", [
      'case "$1" in',
      `  inspect) if [ "$3" = '{{.Id}}' ]; then case "$4" in ${inspect} *) exit 1 ;; esac`,
      `           elif [ "$3" = '{{.State.Pid}}' ]; then case "$4" in ${processIds} *) exit 1 ;; esac`,
      `           elif [[ "$3" = *'.Config.Cmd'* ]]; then shift 3; for id in "$@"; do case "$id" in ${commands} *) : ;; esac; done`,
      `           else case "$4" in ${mounts} *) exit 1 ;; esac; fi ;;`,
      `  ps) printf '%s\\n' ${ps} ;;`,
      '  *) exit 1 ;;',
      'esac',
    ].join("\n"));
  }
  updateDocker();
  function recycleConsole(weight: number) {
    const console = fleet.find(({ name }) => name === CONSOLE)!;
    console.id = "d".repeat(64);
    console.weight = weight;
    startContainer(console);
    updateDocker();
  }
  fake("systemctl", [
    '[ "$1" = set-property ] && [ "$2" = --runtime ] || exit 1',
    'case "$4" in CPUWeight=*) ;; *) exit 1 ;; esac',
    'dir="$RMD_CPU_SYSTEMD_RUN_DIR/transient/$3.d"',
    'mkdir -p "$dir"',
    'printf "%s\\n" "$4" > "$dir/temp"',
    'mv "$dir/temp" "$dir/50-CPUWeight.conf"',
    'printf "%s\\n" "${4#CPUWeight=}" > "$RMD_CGROUP_ROOT/system.slice/$3/cpu.weight"',
  ].join("\n"));
  // Model the observer's protocol on ordinary files on both Mac and Linux. On the real
  // cgroup filesystem the resident observer gets write attribution from fanotify.
  fake("cpu-observer", [
    `python3 -I - "$@" <<'PY'`,
    'import importlib.util, json, os, sys, uuid',
    'from contextlib import contextmanager, ExitStack',
    'from pathlib import Path',
    'spec = importlib.util.spec_from_file_location("cpu_weight_observer", os.environ["RMD_TEST_OBSERVER_SOURCE"])',
    'module = importlib.util.module_from_spec(spec)',
    'sys.dont_write_bytecode = True',
    'spec.loader.exec_module(module)',
    'op, ledger, *items = sys.argv[1:]',
    'assert op == "reconcile"',
    'def stamp(path):',
    '    stat = path.stat()',
    '    return [stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns]',
    'def observe(path):',
    '    record = path.with_name("observer.json")',
    '    revision, previous = json.loads(record.read_text()) if record.exists() else ("", [])',
    '    if stamp(path) != previous:',
    '        revision = uuid.uuid4().hex',
    '        record.write_text(json.dumps([revision, stamp(path)]))',
    '    return revision',
    'def write(path, weight, key, revision, expected, target):',
    '    if revision != observe(path) or expected != int(path.read_text()):',
    '        raise ValueError("weight or revision changed")',
    '    if Path(os.environ["RMD_TEST_REFUSE_CPU_INCREASE"]).exists() and target == 101:',
    '        raise OSError("injected write failure")',
    '    path.write_text(str(target) + chr(10))',
    '    path.with_name("observer.json").write_text(json.dumps([revision, stamp(path)]))',
    'observer = module.Observer.__new__(module.Observer)',
    '@contextmanager',
    'def guarded_weights(paths):',
    '    with ExitStack() as stack:',
    '        opened = {path: stack.enter_context(path.open("r+b")) for path in paths}',
    '        yield opened, {path: module.inode(path.stat()) for path in paths}',
    'def require_weight(path, weight, key, revision, expected):',
    '    if revision != observe(path) or expected != int(path.read_text()):',
    '        raise ValueError("weight or revision changed")',
    'observer.observe, observer.write_guarded = observe, write',
    'observer.guarded_weights, observer.require_weight = guarded_weights, require_weight',
    'observer.drain = lambda key: None',
    'ownership = Path(os.environ["RMD_TEST_OBSERVER_OWNERSHIP"])',
    'fleet = [(Path(path), name) for path, name in zip(items[::2], items[1::2])]',
    'print(*observer.reconcile(ownership, fleet, ledger))',
    'PY',
  ].join("\n"));
  const registry = join(dir, "instances.yaml");
  function writeRegistry(core: string, console: string) {
    writeFileSync(registry, [
      "instances:", "  core:", "    primary: true", `    container_name: ${coreContainer}`, `    state_dir: ${core}`,
      "  console:", `    container_name: ${consoleContainer}`, `    state_dir: ${console}`, "",
    ].join("\n"));
  }
  writeRegistry(roots[CORE], roots[CONSOLE]);
  function commentOnConsoleHeading() {
    writeFileSync(registry, readFileSync(registry, "utf8").replace("  console:", "  console: # operator note"));
  }
  function commentOnPrimaryRow() {
    writeFileSync(registry, readFileSync(registry, "utf8").replace("    primary: true", "    primary: true\n# operator note"));
  }
  function quotePrimary() {
    writeFileSync(registry, readFileSync(registry, "utf8").replace("primary: true", 'primary: "true"'));
  }
  function staleRegistry() {
    const oldRoots = [join(dir, "old-core"), join(dir, "old-console")] as const;
    for (const root of oldRoots) mkdirSync(join(root, "state"), { recursive: true });
    writeRegistry(...oldRoots);
  }
  function renamePrimary(name: string, launchRepo = "remudero") {
    coreContainer = name;
    coreLaunchRepo = launchRepo;
    writeRegistry(roots[CORE], roots[CONSOLE]);
    updateDocker();
  }
  function renameConsole(name: string) {
    consoleContainer = name;
    writeRegistry(roots[CORE], roots[CONSOLE]);
    updateDocker();
  }
  function hideConsoleCommand() {
    consoleCommandVisible = false;
    updateDocker();
  }
  function recyclePrimaryIntoNewMount(name = "new-core-state") {
    roots[CORE] = join(dir, name);
    mkdirSync(join(roots[CORE], "state"), { recursive: true });
    ledger = join(roots[CORE], "state", "ledger.ndjson");
    const core = fleet.find(({ name }) => name === CORE)!;
    core.id = "e".repeat(64);
    startContainer(core);
    updateDocker();
  }
  function mountCoreAtFilesystemRoot() {
    coreAtFilesystemRoot = true;
    writeMountinfo();
  }
  async function allocation(mode: "enforce" | "shadow", consoleLanes = 1, ageMs = 0, cycleMs = 0, writer: typeof CORE | typeof CONSOLE = CORE) {
    const now = Date.now();
    const snapshots = ([[CORE, 6], [CONSOLE, consoleLanes]] as const).map(([container, count]) => {
      const stateRoot = roots[container];
      const instance = defaultInstance("/home/node/Remudero",
        () => readFileSync(join(procRoot, String(pids[container]), "mountinfo"), "utf8"));
      const board = Array.from({ length: count as number }, (_, index) => ({
        prUrl: `https://github.com/example/${container}/pull/${index + 1}`,
        checksState: "green" as const, reviewState: "pending" as const, owner: "fleet" as const,
      }));
      const snapshot = publishFlowSnapshot(board, [], join(stateRoot, "state", "ledger.ndjson"), {
        instance: () => instance, clock: fixedClock(now),
        location: () => ({ dir: join(dir, "published-snapshots"), scope: "local" }),
      });
      assert.ok(snapshot, `production publisher wrote ${instance.name}'s flow snapshot`);
      return { snapshot, passIntervalMs: 60_000, inFlight: null };
    });
    const computed = computeFlowAllocation({ snapshots, now, hostWorkerBudget: 7, wipLimit: 10, mode });
    const allocated = Object.fromEntries(computed.instances.map(row => [row.instance,
      Object.values(row.shares).reduce((sum, lanes) => sum + lanes, 0)]));
    assert.deepEqual(allocated, {
      [snapshots[0]!.snapshot.instance]: consoleLanes === 0 ? 7 : 6,
      [snapshots[1]!.snapshot.instance]: consoleLanes,
    },
      "the production allocator names instances by the state mount basename");
    const run = { run_id: "DAEMON-fixture", task_id: "DAEMON", lane: "daemon" };
    const ts = new Date(now - ageMs).toISOString();
    const row = { ...run, ...computed, ts, step: "flow.allocation" };
    const tick = { ...run, ts, step: "daemon.tick", poll_interval_ms: 60_000 };
    const cycle = cycleMs > 0 ? { ...run, ts: new Date(now).toISOString(), step: "daemon.cycle_phases", total_ms: cycleMs } : undefined;
    appendFileSync(join(roots[writer], "state", "ledger.ndjson"), [tick, row, ...(cycle ? [cycle] : [])].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  }
  function weights() {
    return Object.fromEntries(fleet.map(({ name }) => [name, Number(readFileSync(join(scopes[name]!, "cpu.weight"), "utf8"))]));
  }
  function setOperatorWeight(container: string, weight: number) {
    execFileSync(join(bin, "systemctl"), ["set-property", "--runtime", basename(scopes[container]!), `CPUWeight=${weight}`], {
      env: { ...process.env, RMD_CGROUP_ROOT: cg, RMD_CPU_SYSTEMD_RUN_DIR: systemdRun },
    });
  }
  function writeRawWeight(container: string, weight: number) {
    writeFileSync(join(scopes[container]!, "cpu.weight"), `${weight}\n`);
  }
  function tick(container: keyof typeof roots = CORE, useRegistry = true, watchdogIdentity = "host-state") {
    const root = roots[container];
    execFileSync("bash", [TUNER, "--container", dockerName(container), "--state-dir", root], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RMD_CGROUP_ROOT: cg,
        RMD_CPU_PROC_ROOT: procRoot,
        RMD_INSTANCE_REGISTRY: useRegistry ? registry : "",
        XDG_STATE_HOME: join(dir, watchdogIdentity),
        RMD_TEST_OBSERVER_SOURCE: OBSERVER,
        RMD_TEST_OBSERVER_OWNERSHIP: join(dir, "observer-ownership.json"),
        RMD_CPU_WEIGHT_OBSERVER_CLIENT: join(bin, "cpu-observer"),
        RMD_TEST_REFUSE_CPU_INCREASE: refuseIncrease,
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
  return {
    allocation, commentOnConsoleHeading, commentOnPrimaryRow, hideConsoleCommand, get ledger() { return ledger; }, refuseIncrease, recycleConsole, recyclePrimaryIntoNewMount,
    mountCoreAtFilesystemRoot, quotePrimary, renameConsole, renamePrimary, setOperatorWeight, staleRegistry, tick, weights, writeRawWeight,
  };
}

test("W1-T15013 criterion 1: six lanes get six times the weight of one, rounded within the daemon budget", async (t) => {
  for (const driver of ["systemd", "cgroupfs"] as const) {
    const h = host(t, driver);
    await h.allocation("enforce");
    appendFileSync(h.ledger, JSON.stringify({ step: "unrelated", detail: "x".repeat(70_000) }) + "\n");
    const record = h.tick(CONSOLE);
    const actual = h.weights();
    assert.deepEqual(actual, PROPORTIONAL);
    assert.equal(actual[CORE]! + actual[CONSOLE]!, EQUAL[CORE] + EQUAL[CONSOLE]);
    assert.deepEqual(record.weights, actual);
    assert.deepEqual(record.applied_weights, { [CORE]: 101, [CONSOLE]: 17 });

    await h.allocation("enforce", 0);
    const idle = h.tick().weights;
    assert.equal(idle[CORE]! + idle[CONSOLE]!, EQUAL[CORE] + EQUAL[CONSOLE]);
    assert.ok(idle[CORE]! > idle[CONSOLE]! && idle[CONSOLE]! > 0, "the lane floor keeps an idle daemon from starvation");
  }
});

test("W1-T15013 criterion 2: absent, stale or shadow allocations heal both daemons to the launch weights", async (t) => {
  const h = host(t);
  const assertEqual = () => {
    const record = h.tick();
    assert.deepEqual(h.weights(), EQUAL);
    assert.deepEqual(record.weights, EQUAL);
    assert.deepEqual(record.applied_weights, { [CORE]: 59, [CONSOLE]: 59 });
  };
  const enforce = async () => {
    await h.allocation("enforce");
    h.tick();
    assert.deepEqual(h.weights(), PROPORTIONAL);
  };
  assertEqual();
  await enforce();
  await h.allocation("shadow");
  assertEqual();
  await enforce();
  await h.allocation("enforce", 1, 121_000);
  assertEqual();
  await enforce();
  rmSync(h.ledger);
  assertEqual();
});

test("the allocation writer's measured daemon cycle extends freshness beyond its poll interval", async (t) => {
  const h = host(t);
  await h.allocation("enforce", 1, 5 * 60_000, 3 * 60_000);
  assert.deepEqual(h.tick().weights, PROPORTIONAL,
    "a five-minute-old allocation remains fresh when the writer's measured cycle is three minutes");
});

test("fresh allocations keep the launch budget and shadow restores the actual kernel weights", async (t) => {
  const h = host(t, "systemd", 303);
  assert.deepEqual(h.tick().weights, RECYCLED_EQUAL);
  await h.allocation("enforce");
  const proportional = h.tick();
  assert.deepEqual(h.weights(), RECYCLED_PROPORTIONAL);
  assert.equal(proportional.weights[CORE]! + proportional.weights[CONSOLE]!, 606);
  assert.deepEqual(proportional.weights, RECYCLED_PROPORTIONAL);

  await h.allocation("shadow");
  assert.deepEqual(h.tick().weights, RECYCLED_EQUAL);
  assert.deepEqual(h.weights(), RECYCLED_EQUAL);
});

test("a replacement cgroup contributes its own launch weight while its peer stays apportioned", async (t) => {
  const h = host(t);
  await h.allocation("enforce");
  assert.deepEqual(h.tick().weights, PROPORTIONAL);

  h.recycleConsole(303);
  const { weights } = h.tick(CONSOLE);
  assert.equal(weights[CORE]! + weights[CONSOLE]!, 59 + 303);
  assert.ok(weights[CORE]! > weights[CONSOLE]!);
  assert.equal(weights[SERVE], EQUAL[SERVE]);

  rmSync(h.ledger);
  assert.deepEqual(h.tick().weights, { ...EQUAL, [CONSOLE]: 303 });
  assert.deepEqual(h.weights(), { ...EQUAL, [CONSOLE]: 303 });
});

test("a fresh flow allocation and its tick survive production ledger rotation", async (t) => {
  const h = host(t);
  await h.allocation("enforce");
  appendFileSync(h.ledger, JSON.stringify({ step: "unrelated", detail: "x".repeat(70_000) }) + "\n");
  const rotation = rotateLedger(h.ledger, { ceilingBytes: 4096, smoothingWindowMs: 0 });
  assert.ok(rotation.archivePath?.endsWith(".ndjson.gz"), "the real rotator published a gzip archive");
  assert.doesNotMatch(readFileSync(h.ledger, "utf8"), /"step":"flow\.allocation"/);
  assert.deepEqual(h.tick().weights, PROPORTIONAL);
  assert.deepEqual(h.weights(), PROPORTIONAL);

  await h.allocation("shadow");
  assert.deepEqual(h.tick().weights, EQUAL, "the live shadow decision supersedes archived enforcement");
});

test("shadow restores tuner weights while preserving a later operator change on the same scope", async (t) => {
  const h = host(t);
  await h.allocation("enforce");
  assert.deepEqual(h.tick().weights, PROPORTIONAL);
  h.setOperatorWeight(CORE, 200);

  await h.allocation("shadow");
  const expected = { ...EQUAL, [CORE]: 200 };
  assert.deepEqual(h.tick().weights, expected);
  assert.deepEqual(h.weights(), expected);

  h.setOperatorWeight(CORE, 250);
  assert.deepEqual(h.tick().weights, { ...expected, [CORE]: 250 });
});

test("legacy watchdogs read live bind-mount instance names and the primary ledger without a registry", async (t) => {
  const h = host(t);
  await h.allocation("enforce");
  assert.deepEqual(h.tick(CORE, false).weights, PROPORTIONAL);
  assert.deepEqual(h.weights(), PROPORTIONAL);

  await h.allocation("shadow");
  assert.deepEqual(h.tick(CONSOLE, false).weights, EQUAL);
  await h.allocation("enforce");
  assert.deepEqual(h.tick(CONSOLE, false).weights, PROPORTIONAL);
});

test("live Docker mounts take precedence over registry state roots that still exist", async (t) => {
  const h = host(t);
  h.staleRegistry();
  await h.allocation("enforce");
  assert.deepEqual(h.tick(CONSOLE).weights, PROPORTIONAL);
  assert.deepEqual(h.weights(), PROPORTIONAL);
});

test("a custom primary container name works for registered and legacy watchdogs", async (t) => {
  const alias = "remudero-core-daemon";
  for (const useRegistry of [true, false]) {
    const h = host(t);
    h.renamePrimary(alias);
    await h.allocation("enforce");
    await h.allocation("shadow", 1, 0, 0, CONSOLE);
    assert.deepEqual(h.tick(CONSOLE, useRegistry).weights, { [alias]: 101, [CONSOLE]: 17, [SERVE]: 303 });
    assert.deepEqual(h.weights(), PROPORTIONAL);
  }
});

test("a registered console participates even when its container name lacks the daemon suffix", async (t) => {
  const h = host(t);
  const alias = "remudero-console-worker";
  h.renameConsole(alias);
  await h.allocation("enforce");
  assert.deepEqual(h.tick(CONSOLE).weights, { [CORE]: 101, [alias]: 17, [SERVE]: 303 });
  assert.deepEqual(h.weights(), PROPORTIONAL);
});

test("inline registry comments cannot turn a console shadow allocation into the primary decision", async (t) => {
  const h = host(t);
  h.commentOnConsoleHeading();
  await h.allocation("enforce");
  await h.allocation("shadow", 1, 0, 0, CONSOLE);
  assert.deepEqual(h.tick(CONSOLE).weights, PROPORTIONAL);
});

test("a primary state-root move still restores a surviving peer's tuner-owned weight", async (t) => {
  const h = host(t);
  await h.allocation("enforce");
  assert.deepEqual(h.tick().weights, PROPORTIONAL);

  h.recyclePrimaryIntoNewMount();
  assert.deepEqual(h.weights(), { ...EQUAL, [CONSOLE]: 17 });
  assert.deepEqual(h.tick(CONSOLE).weights, EQUAL);
  assert.deepEqual(h.weights(), EQUAL);
});

test("shadow preserves an operator CPUWeight write that matches the tuner's live weight", async (t) => {
  const h = host(t);
  await h.allocation("enforce");
  assert.deepEqual(h.tick().weights, PROPORTIONAL);
  h.setOperatorWeight(CORE, PROPORTIONAL[CORE]);

  await h.allocation("shadow");
  const expected = { ...EQUAL, [CORE]: PROPORTIONAL[CORE] };
  assert.deepEqual(h.tick().weights, expected);
  assert.deepEqual(h.weights(), expected);
});

test("shadow preserves an operator's raw same-value write with either Docker cgroup driver", async (t) => {
  for (const driver of ["systemd", "cgroupfs"] as const) {
    const h = host(t, driver);
    await h.allocation("enforce");
    assert.deepEqual(h.tick().weights, PROPORTIONAL);
    h.writeRawWeight(CORE, PROPORTIONAL[CORE]);

    await h.allocation("shadow");
    const expected = { ...EQUAL, [CORE]: PROPORTIONAL[CORE] };
    assert.deepEqual(h.tick().weights, expected);
    assert.deepEqual(h.weights(), expected);
  }
});

test("a state mount with spaces uses the snapshot producer's mountinfo key", async (t) => {
  const h = host(t);
  h.recyclePrimaryIntoNewMount("core state");
  await h.allocation("enforce");
  assert.deepEqual(h.tick(CONSOLE).weights, PROPORTIONAL);
  assert.deepEqual(h.weights(), PROPORTIONAL);
});

test("a filesystem-root bind uses the same fallback instance as the snapshot producer", async (t) => {
  const h = host(t);
  h.mountCoreAtFilesystemRoot();
  await h.allocation("enforce");
  assert.deepEqual(h.tick().weights, PROPORTIONAL);
  assert.deepEqual(h.weights(), PROPORTIONAL);
});

test("a failed CPU weight readback restores the weight already given back and leaves the record alone", async (t) => {
  const h = host(t);
  const previous = h.tick();
  await h.allocation("enforce");
  writeFileSync(h.refuseIncrease, "");
  assert.deepEqual(h.tick(), previous);
  assert.deepEqual(h.weights(), EQUAL);
  rmSync(h.refuseIncrease);
  assert.deepEqual(h.tick().weights, PROPORTIONAL);
});

test("the resident observer distinguishes writers and invalidates interrupted unfenced events", (t) => {
  const { dir } = ownedFixtureDir(t, "cpu-weight-observer-events");
  const file = join(dir, "cpu.weight");
  writeFileSync(file, "101\n");
  execFileSync("python3", ["-I", "-B", "-c", [
    "import importlib.util, os, sys",
    "from contextlib import contextmanager",
    "from pathlib import Path",
    'spec = importlib.util.spec_from_file_location("observer", sys.argv[1])',
    "module = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(module)",
    "observer = module.Observer.__new__(module.Observer)",
    "observer.pid = os.getpid()",
    "observer.pending_write = None",
    "observer.state_path = None",
    "queue, put = os.pipe()",
    "os.set_blocking(queue, False)",
    "key = module.inode(os.stat(sys.argv[2]))",
    "observer.queues = {key: queue}",
    "observer.revisions = {key: 'original'}",
    "def event(writer, mask=module.FAN_MODIFY):",
    "    fd = os.open(sys.argv[2], os.O_RDONLY) if mask == module.FAN_MODIFY else -1",
    "    os.write(put, module.EVENT.pack(module.EVENT.size, 3, 0, module.EVENT.size, mask, fd, writer))",
    "    observer.drain(key)",
    "event(observer.pid)",
    "assert observer.revisions[key] == 'original'",
    "event(observer.pid + 1)",
    "assert observer.revisions[key] != 'original'",
    "external = observer.revisions[key]",
    "event(0, module.FAN_Q_OVERFLOW)",
    "assert observer.revisions[key] != external",
    'path = Path("/sys/fs/cgroup/docker") / ("a" * 64) / "cpu.weight"',
    "observer.watches = {path: key}",
    'observer.state_path = Path(sys.argv[2]).with_name("watches.json")',
    "observer.persist()",
    "restarted = module.Observer.__new__(module.Observer)",
    "restarted.state_path = observer.state_path",
    "restarted.pid = os.getpid()",
    "restarted.watches, restarted.revisions, restarted.queues = {}, {}, {}",
    "restarted.pending_write = None",
    "restarted.restore({module.queue_name(key): queue})",
    "assert restarted.watches == observer.watches",
    "assert restarted.revisions == observer.revisions",
    "observer.persist(interrupted=key)",
    "restarted.restore({module.queue_name(key): queue})",
    "assert restarted.revisions[key] != observer.revisions[key]",
    "prior_pid = 99",
    "observer.pending_write = [prior_pid, 'old-start', key]",
    "observer.persist()",
    "restarted.restore({module.queue_name(key): queue})",
    "module.process_start = lambda pid: None",
    "assert not restarted.tuner_event(prior_pid, (0, 0))",
    "assert restarted.tuner_event(prior_pid, key)",
    "assert not restarted.tuner_event(prior_pid, key)",
    "restarted.restore({module.queue_name(key): queue})",
    "module.process_start = lambda pid: 'reused-pid-start'",
    "assert not restarted.tuner_event(prior_pid, key)",
    "observer.pending_write = None",
    "guard_active = False",
    "@contextmanager",
    "def guard(paths):",
    "    global guard_active",
    "    guard_active = True",
    "    try:",
    "        yield",
    "    finally:",
    "        guard_active = False",
    "def revision(path):",
    "    assert guard_active",
    "    observer.revisions[key] = 'expected'",
    "    return 'expected'",
    "observer.guard_opens = guard",
    "observer.observe = revision",
    "observer.external_writer_open = lambda key, deadline: True",
    "weight = Path(sys.argv[2])",
    "try:",
    "    observer.write(weight, 'expected', 101, 200)",
    "except ValueError as error:",
    "    assert 'another writer' in str(error)",
    "else:",
    "    raise AssertionError('wrote while another writer had an open descriptor')",
    "assert weight.read_text().strip() == '101' and not guard_active",
    "observer.external_writer_open = lambda key, deadline: False",
    "observer.write(weight, 'expected', 101, 200)",
    "assert weight.read_text().strip() == '200' and not guard_active",
    "os.close(put)",
    "os.close(queue)",
  ].join("\n"), OBSERVER, file], { encoding: "utf8" });
});

test("W1-T15013 criterion 1: a standalone registry comment preserves a custom primary", async (t) => {
  const h = host(t);
  const core = "remudero-core-daemon";
  h.renamePrimary(core);
  h.commentOnPrimaryRow();
  await h.allocation("enforce");
  await h.allocation("shadow", 1, 0, 0, CONSOLE);
  assert.deepEqual(h.tick(CONSOLE).weights, { [core]: 101, [CONSOLE]: 17, [SERVE]: 303 });
});

test("W1-T15013 criterion 2: a different watchdog user restores the surviving daemon after a primary recycle", async (t) => {
  const h = host(t);
  await h.allocation("enforce");
  h.tick(CORE, true, "core-user-state");
  assert.deepEqual(h.weights(), PROPORTIONAL);
  h.recyclePrimaryIntoNewMount();
  assert.deepEqual(h.tick(CONSOLE, true, "console-user-state").weights, EQUAL);
  assert.deepEqual(h.weights(), EQUAL);
});

test("W1-T15013 criterion 1: a legacy watchdog discovers a custom core launched with a qualified repository", async (t) => {
  const h = host(t);
  const core = "core-worker";
  h.renamePrimary(core, "craigoley/remudero");
  await h.allocation("enforce");
  await h.allocation("shadow", 1, 0, 0, CONSOLE);
  assert.deepEqual(h.tick(CONSOLE, false).weights, { [core]: 101, [CONSOLE]: 17, [SERVE]: 303 });
  assert.deepEqual(h.weights(), PROPORTIONAL);
});

test("W1-T15013 criterion 2: an interrupted event drain keeps other scopes and fenced writes attributable", (t) => {
  const { dir } = ownedFixtureDir(t, "cpu-observer-interrupted-drain");
  execFileSync("python3", ["-I", "-c", `
import importlib.util
import os
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("cpu_weight_observer", sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(module)
module.checked_path = Path
root = Path(sys.argv[2])
core, console = root / "core.weight", root / "console.weight"
core.touch()
console.touch()
paths = {path: module.inode(path.stat()) for path in (core, console)}
old_revisions = dict(zip(paths.values(), ("core-old", "console-old")))
pipes = {key: os.pipe() for key in paths.values()}
for read_fd, _ in pipes.values():
    os.set_blocking(read_fd, False)

def observer():
    result = module.Observer.__new__(module.Observer)
    result.pid = os.getpid()
    result.state_path = root / "watches.json"
    result.watches, result.revisions, result.queues, result.pending_write = {}, {}, {}, None
    return result

class Interrupted(BaseException):
    pass

def interrupted_drain(path, guarded):
    first = observer()
    first.watches, first.revisions = paths, old_revisions.copy()
    first.queues = {key: pipe[0] for key, pipe in pipes.items()}
    key = paths[path]
    if guarded:
        first.pending_write = [first.pid, "started", key]
    first.persist()
    os.write(pipes[key][1], b"queued event")
    original_read = os.read
    def interrupt_read(fd, size):
        assert fd == pipes[key][0] and original_read(fd, size) == b"queued event"
        raise Interrupted()
    try:
        os.read = interrupt_read
        first.drain(key, guarded=guarded)
        raise AssertionError("fixture missed the interrupted drain")
    except Interrupted:
        pass
    finally:
        os.read = original_read

    second = observer()
    second.restore({module.queue_name(key): pipe[0] for key, pipe in pipes.items()})
    return second

fenced = interrupted_drain(console, guarded=True)
assert fenced.revisions == old_revisions and fenced.pending_write is not None
operator_fd = os.open(console, os.O_RDONLY)
event = module.EVENT.pack(module.EVENT.size, module.FANOTIFY_METADATA_VERSION, 0, module.EVENT.size,
                          module.FAN_MODIFY, operator_fd, fenced.pid + 1)
os.write(pipes[paths[console]][1], event)
fenced.drain(paths[console])
assert fenced.revisions[paths[core]] == old_revisions[paths[core]]
assert fenced.revisions[paths[console]] != old_revisions[paths[console]]

unfenced = interrupted_drain(core, guarded=False)
assert unfenced.revisions[paths[core]] != old_revisions[paths[core]]
assert unfenced.revisions[paths[console]] == old_revisions[paths[console]]
for pipe in pipes.values():
    for fd in pipe:
        os.close(fd)
`, OBSERVER, dir], { encoding: "utf8" });
});

test("W1-T15013 criterion 1: a quoted primary flag selects the custom core ledger", async (t) => {
  const h = host(t);
  const core = "core-worker";
  h.renamePrimary(core);
  h.quotePrimary();
  await h.allocation("enforce");
  await h.allocation("shadow", 1, 0, 0, CONSOLE);
  assert.deepEqual(h.tick(CONSOLE).weights, { [core]: 101, [CONSOLE]: 17, [SERVE]: 303 });
});

test("W1-T15013 criterion 1: a legacy watchdog apportions weights to a registered custom console", async (t) => {
  const h = host(t);
  const console = "remudero-console-worker";
  h.renameConsole(console);
  await h.allocation("enforce");
  assert.deepEqual(h.tick(CORE, false).weights, { [CORE]: 101, [console]: 17, [SERVE]: 303 });
  assert.deepEqual(h.weights(), PROPORTIONAL);
});

test("W1-T15013 criterion 2: omitting a live scope for one tick preserves its baseline for the next watchdog", async (t) => {
  const h = host(t);
  const console = "remudero-console-worker";
  h.renameConsole(console);
  await h.allocation("enforce");
  h.tick(CONSOLE);
  assert.deepEqual(h.weights(), PROPORTIONAL);

  h.hideConsoleCommand();
  await h.allocation("shadow");
  assert.deepEqual(h.tick(CORE, false).weights, { [CORE]: 59, [SERVE]: 303 });
  assert.deepEqual(h.weights(), { ...EQUAL, [CONSOLE]: 17 });
  assert.deepEqual(h.tick(CONSOLE).weights, { [CORE]: 59, [console]: 59, [SERVE]: 303 });
  assert.deepEqual(h.weights(), EQUAL);
});
