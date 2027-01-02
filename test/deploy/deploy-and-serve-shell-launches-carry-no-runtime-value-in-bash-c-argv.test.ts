import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { daemonInstanceRegistryPath, realDeployDeps, readMountPlanDrift, readResourcePolicyDrift, type RealDeployOpts } from "#src/lib/deployer.js";
import { loadHostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import { trustedInstanceRegistryLaunchPacket, withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import { selectedRegistryLifecycleExec } from "#src/lib/selected-registry-consumers.js";
import { realServePolicyDeps } from "#src/lib/serve-policy-convergence.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { hostIndependentPolicyEnv } from "#test/helpers/host-independent-policy-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { deadHostSwitchEnv } from "#test/setup/no-live-remote.js";

const NOW = Date.UTC(2026, 0, 1);
const BARE_LIMITS = { Memory: 0, MemorySwap: 0, CpuShares: 0, MemoryReservation: 0 };
const BUDGET = loadHostMemoryBudgetPolicy(join(REPO_ROOT, "plan", "policy.yaml"));

function fixture(t: TestContext) {
  const root = makeTempDir("deploy-shell-launches");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "state-root");
  const recycler = join(root, "deploy", "recycle-container.sh");
  const launcher = join(root, "deploy", "serve-container.sh");
  const ledgerPath = join(stateRoot, "state", "ledger.ndjson");
  const selected = join(root, "private selection.yaml");
  for (const dir of [join(root, "deploy"), join(root, ".remudero"), join(stateRoot, "state", "inflight")]) {
    mkdirSync(dir, { recursive: true });
  }
  const registry = `instances:
  core:
    repo: remudero
    github_repo: fixture/remudero
    primary: true
    mode: shadow
    state_dir: ${stateRoot}
    container_name: remudero-daemon
    image: registry.invalid/remudero:fixture
`;
  writeFileSync(daemonInstanceRegistryPath(root), registry);
  writeFileSync(selected, registry, { mode: 0o600 });
  writeFileSync(launcher, "");
  writeFileSync(recycler, "");
  writeFileSync(ledgerPath, "");
  const opts: RealDeployOpts = {
    installPath: root, stateRoot, ledgerPath, daemonLabel: "daemon", serveLabel: "serve", servePort: 4317, uid: 1, log: () => {},
  };
  return { root, stateRoot, recycler, launcher, selected, opts };
}

function clearWaitEnv(t: TestContext): void {
  const { RMD_RECYCLE_WAIT_S, RMD_DEPLOY_STEP_ENDS_AT } = process.env;
  t.after(() => {
    if (RMD_RECYCLE_WAIT_S === undefined) delete process.env.RMD_RECYCLE_WAIT_S;
    else process.env.RMD_RECYCLE_WAIT_S = RMD_RECYCLE_WAIT_S;
    if (RMD_DEPLOY_STEP_ENDS_AT === undefined) delete process.env.RMD_DEPLOY_STEP_ENDS_AT;
    else process.env.RMD_DEPLOY_STEP_ENDS_AT = RMD_DEPLOY_STEP_ENDS_AT;
  });
  delete process.env.RMD_RECYCLE_WAIT_S;
  delete process.env.RMD_DEPLOY_STEP_ENDS_AT;
}

test("W1-T17671 criterion 1: no shell call from the deploy or serve seams puts a runtime value in bash -c argv", async t => {
  const f = fixture(t);
  clearWaitEnv(t);
  let host = BARE_LIMITS;
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const exec = (cmd: string, args: string[]) => {
    if (cmd === "docker") {
      if (args[0] === "exec") {
        calls.push({ cmd, args });
        if (args[2]?.startsWith("rmd_blocker_pid=")) return "100\ndone\n";
        const shell = args.indexOf("sh");
        return execFileSync("env", [
          `RMD_SERVE_GENS_DIR=${f.root}`, ...args.filter((_, i) => args[i - 1] === "-e"), ...args.slice(shell),
        ], { encoding: "utf8" });
      }
      if (args.includes("{{json .HostConfig}}")) return JSON.stringify(host);
      if (args[0] === "update") host = { ...host, Memory: 8, MemorySwap: 12 };
      return "[]";
    }
    calls.push({ cmd, args });
    if (args.includes("--instance-mount-plan")) return "instance\tother\t/mount/other\n";
    if (args[args.indexOf("-c") + 1]?.includes("memory.swap.max")) return "8\n4\n";
    return "";
  };
  const deploy = realDeployDeps({ ...f.opts, execFile: exec });
  deploy.resourcePolicyDrift!();
  deploy.mountPlanDrift!();
  deploy.raiseResourcePolicy!([{ field: "Memory", expected: 8, actual: 0 }, { field: "MemorySwap", expected: 12, actual: 0 }]);
  const blocker = { kind: "worker", pid: 2345, ageS: 120 } as const;
  assert.equal(deploy.blockerSettled!(blocker, { atMs: NOW, toHead: "head", blockers: [blocker] }), true);
  deploy.restartBackends!().find(b => b.name === "recycle-container")!.restart();
  const targetSha = "a".repeat(40);
  const askPath = join(f.root, "handoff.ask");
  let askRead = false;
  const serve = realServePolicyDeps(f.opts, exec, undefined, () => BUDGET, () => {
    assert.deepEqual(JSON.parse(readFileSync(askPath, "utf8")), { id: `${NOW}-aaaaaaaaa`, targetSha });
    askRead = true;
  });
  serve.servePolicyDrift!();
  serve.serveMountPlanDrift!();
  assert.deepEqual(serve.serveUnmountedInstances!(NOW, true), ["other"]);
  serve.growServe!([{ field: "MemoryHigh", expected: 8, actual: 4 }]);
  assert.equal(serve.askServeSourceHandoff!("build", targetSha, NOW).acked, false);
  assert.equal(askRead, true);
  assert.equal(existsSync(askPath), false);
  serve.replaceServe!();
  await withInstanceRegistryRuntime(() => {
    realServePolicyDeps(f.opts, exec, undefined, () => BUDGET).replaceServe!();
  }, { envPath: f.selected, instanceName: "core" });

  const shellArgs = calls.map(({ cmd, args }) => {
    if (cmd === "bash" || cmd === "sh") return args;
    if (cmd === "docker") {
      assert.equal(args[1], "-e");
      const shell = args.indexOf("sh");
      assert.ok(shell >= 4);
      assert.ok(!args.at(-1)!.includes("2345"));
      assert.ok(!args.at(-1)!.includes(targetSha));
      return args.slice(shell + 1);
    }
    assert.equal(cmd, "env");
    const shell = args.findIndex(arg => arg === "bash" || arg === "sh");
    assert.ok(shell > 0);
    assert.ok(args.slice(0, shell).every(arg => /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)));
    return args.slice(shell + 1);
  });
  assert.equal(shellArgs.length, 13);
  for (const args of shellArgs) {
    if (args.includes("-c")) {
      assert.equal(args[0], "-c");
      assert.equal(args.length, 2, "only the script text follows -c");
    }
  }
  assert.ok(shellArgs.some(args => args[0] === f.recycler));
  assert.ok(shellArgs.some(args => args[0] === f.launcher && args[1] === "--instance-mount-plan"));
  assert.ok(shellArgs.some(args => args[0] === f.launcher && args[1] === "--replace" && args[2] === "--instance"));
});

test("W1-T17671 criterion 2: the recycler env keeps an operator wait and carries the derived or handoff wait with no -c", t => {
  const f = fixture(t);
  clearWaitEnv(t);
  t.mock.method(Date, "now", () => NOW);
  writeFileSync(f.opts.ledgerPath, JSON.stringify({ step: "implement.done", worker_duration_ms: 1_800_000 }) + "\n");
  writeFileSync(join(f.stateRoot, "state", "inflight", "W1-T9001.lock"),
    JSON.stringify({ pid: 1, run_id: "run-9001", host: "h", startedAt: new Date(NOW - 600_000).toISOString() }));
  writeFileSync(f.recycler, 'printf "%s\\n" "$RMD_RECYCLE_WAIT_S"\n');
  const seen: string[] = [];
  const calls: Array<{ cmd: string; args: string[]; wait?: string }> = [];
  const deploy = realDeployDeps({
    ...f.opts,
    execFile: (cmd, args, opts) => {
      calls.push({ cmd, args, wait: opts?.env.RMD_RECYCLE_WAIT_S });
      seen.push(execFileSync(cmd, args, { ...opts, encoding: "utf8" }).trim());
      return "";
    },
  });
  const restart = deploy.restartBackends!().find(b => b.name === "recycle-container")!.restart;

  restart();
  process.env.RMD_RECYCLE_WAIT_S = "";
  restart();
  process.env.RMD_RECYCLE_WAIT_S = "1900";
  restart();
  process.env.RMD_DEPLOY_STEP_ENDS_AT = String(NOW / 1_000 + 960);
  writeFileSync(join(f.stateRoot, "state", "DEPLOY_FIT_DEFERRAL"), JSON.stringify({ since_ms: NOW - 4_000_000 }));
  restart();

  const waits = ["1200", "1200", "1900", "200"];
  assert.deepEqual(seen, waits);
  assert.deepEqual(calls, waits.map(wait => ({ cmd: "bash", args: [f.recycler, "--instance", "core"], wait })));
});

test("W1-T17671 criterion 3: a selected registry launch binds through env and forwards the session and pin", async t => {
  const f = fixture(t);
  clearWaitEnv(t);
  const selectionReceipt = join(f.root, "selection-receipt");
  const recyclerReceipt = join(f.root, "recycler-receipt");
  writeFileSync(f.recycler, [
    'case "$1" in --selected-registry-shadow) : ;; --selected-registry-pin) : ;; esac',
    'printf "%s\\n" "$RMD_INSTANCE_REGISTRY" "$RMD_INSTANCE_REGISTRY_DIGEST" "$RMD_INSTANCE_REGISTRY_LAUNCH_BINDING" "$@"',
    'printf "%s\\n" "$RMD_INSTANCE_REGISTRY" "$RMD_INSTANCE_REGISTRY_DIGEST" "$RMD_INSTANCE_REGISTRY_LAUNCH_BINDING" "$@" > "${0%/*}/../recycler-receipt"',
  ].join("\n"));
  writeFileSync(f.launcher, [
    'case "$1" in --selected-registry-shadow) : ;; --selected-registry-pin) : ;; esac',
    'printf "%s\\n" "$RMD_INSTANCE_REGISTRY" "$RMD_INSTANCE_REGISTRY_DIGEST" "$RMD_INSTANCE_REGISTRY_LAUNCH_BINDING" "$@" > "${0%/*}/../selection-receipt"',
  ].join("\n"));
  const session = "fixture shadow session", pin = "a".repeat(64);
  const exec = selectedRegistryLifecycleExec(f.root, { session, pin });
  await withInstanceRegistryRuntime(() => {
    const [, path, digest, binding] = trustedInstanceRegistryLaunchPacket("core").split("\n");
    let output: string[] = [];
    let command: string[] = [];
    let childEnv: NodeJS.ProcessEnv | undefined;
    const restart = (execFile: NonNullable<RealDeployOpts["execFile"]>) =>
      realDeployDeps({ ...f.opts, execFile }).restartBackends!().find(b => b.name === "recycle-container")!.restart();
    restart((cmd, args, options) => {
      command = [cmd, ...args];
      childEnv = options?.env;
      output = exec(cmd, args, options).trim().split("\n");
      return "";
    });
    assert.deepEqual(command, ["bash", f.recycler, "--instance", "core"]);
    assert.deepEqual([childEnv?.RMD_INSTANCE_REGISTRY, childEnv?.RMD_INSTANCE_REGISTRY_DIGEST,
      childEnv?.RMD_INSTANCE_REGISTRY_LAUNCH_BINDING], [path, digest, binding]);
    assert.deepEqual(output, [path, digest, binding, "--instance", "core", "--selected-registry-shadow", session, "--selected-registry-pin", pin]);
    realDeployDeps(f.opts).restartBackends!().find(b => b.name === "recycle-container")!.restart();
    assert.deepEqual(readFileSync(recyclerReceipt, "utf8").trim().split("\n"), [path, digest, binding, "--instance", "core"]);
    realServePolicyDeps(f.opts, undefined, undefined, () => BUDGET).replaceServe!();
    assert.deepEqual(readFileSync(selectionReceipt, "utf8").trim().split("\n"), [path, digest, binding, "--replace", "--instance", "core"]);
    realServePolicyDeps(f.opts, exec, undefined, () => BUDGET).replaceServe!();
    assert.deepEqual(readFileSync(selectionReceipt, "utf8").trim().split("\n"),
      [path, digest, binding, "--replace", "--instance", "core", "--selected-registry-shadow", session, "--selected-registry-pin", pin]);
    assert.throws(() => restart(() => { throw new Error([path, digest, binding].join(" ")); }), {
      message: "selected instance registry unavailable (launcher_failed)",
    });
  }, { envPath: f.selected, instanceName: "core" });
});

test("W1-T17671 criterion 4: the drift readers pass hostile values through env and report the same drift without executing them", t => {
  const f = fixture(t);
  const marker = join(f.root, "expanded");
  const literal = 'space; $(touch expanded)';
  const install = join(f.root, `install ${literal}`);
  const state = join(f.root, `state ${literal}`);
  const container = `${literal}-daemon`;
  mkdirSync(join(install, "deploy"), { recursive: true });
  mkdirSync(state);
  for (const name of ["resource-policy.sh", "scratch-mounts.sh"]) {
    copyFileSync(join(REPO_ROOT, "deploy", name), join(install, "deploy", name));
  }
  const scratch = join(f.root, "scratch");
  mkdirSync(scratch);
  writeFileSync(join(f.root, "mounts"), `/dev/nvme1n1 ${scratch} ext4 rw 0 0\n`);
  const env = { ...deadHostSwitchEnv(), PATH: process.env.PATH, ...hostIndependentPolicyEnv(f.root),
    RMD_MEMINFO_PATH: join(f.root, "absent-meminfo"), RMD_SCRATCH: "on", RMD_SCRATCH_CHECKOUTS: "off",
    RMD_SCRATCH_ROOT: scratch, RMD_SCRATCH_MOUNTS_FILE: join(f.root, "mounts"),
  };
  const shellCalls: Array<{ cmd: string; args: string[] }> = [];
  const dockerCalls: string[] = [];
  let inspectFails = false;
  const exec = (cmd: string, args: string[]) => {
    if (cmd === "docker") {
      dockerCalls.push(args[1]!);
      if (inspectFails) throw new Error("inspect failed");
      return JSON.stringify(args.includes("{{json .HostConfig}}") ? BARE_LIMITS : { Mounts: [], Env: [] });
    }
    shellCalls.push({ cmd, args });
    return execFileSync(cmd, args, { cwd: f.root, encoding: "utf8", env, stdio: "pipe" });
  };
  const baselinePolicy = readResourcePolicyDrift(exec, install, "build", "same-policy-daemon", state);
  assert.ok(baselinePolicy?.length);
  assert.deepEqual(readResourcePolicyDrift(exec, install, "build", container, state), baselinePolicy);
  const policyLaunch = shellCalls.at(-1)!;
  assert.equal(policyLaunch.args.at(-1), shellCalls[0]!.args.at(-1), "the policy script is the same for either container");
  const safeContainer = "mount-plan-daemon";
  const mounts = readMountPlanDrift(exec, install, state, safeContainer);
  assert.deepEqual(mounts?.find(drift => drift.target === "/tmp"), {
    target: "/tmp", expected: join(scratch, "rmd", basename(state).replace(/[^A-Za-z0-9_.-]/g, "_"), "containers", safeContainer, "tmp"),
    actual: undefined,
  });
  const ordinaryInstall = join(f.root, "ordinary-install");
  mkdirSync(join(ordinaryInstall, "deploy"), { recursive: true });
  copyFileSync(join(install, "deploy", "scratch-mounts.sh"), join(ordinaryInstall, "deploy", "scratch-mounts.sh"));
  assert.deepEqual(readMountPlanDrift(exec, ordinaryInstall, state, safeContainer), mounts);
  assert.equal(readMountPlanDrift(exec, install, state, container), undefined, "scratch_plan rejects an invalid Docker name");
  const mountLaunch = shellCalls.at(-1)!;
  assert.equal(mountLaunch.args.at(-1), shellCalls.at(-2)!.args.at(-1), "the mount script is the same for either install and container");
  assert.deepEqual(dockerCalls, ["same-policy-daemon", container, safeContainer, safeContainer, container]);
  inspectFails = true;
  assert.equal(readResourcePolicyDrift(exec, install, "build", container, state), undefined);
  assert.equal(readMountPlanDrift(exec, install, state, container), undefined);
  assert.equal(readResourcePolicyDrift(exec, f.root, "build", container, state), undefined);
  assert.equal(readMountPlanDrift(exec, f.root, state, container), undefined);
  assert.equal(existsSync(marker), false);
  for (const { cmd, args } of [policyLaunch, mountLaunch]) {
    assert.equal(cmd, "env");
    assert.deepEqual(args.slice(-3, -1), ["bash", "-c"]);
    assert.ok(args.slice(0, -3).some(arg => arg.endsWith(`=${container}`)));
    assert.ok(args.slice(0, -3).some(arg => arg.endsWith(`=${state}`)));
    assert.ok(args.slice(0, -3).some(arg => arg.includes(install)));
    assert.ok(!args.at(-1)!.includes(literal));
  }
});
