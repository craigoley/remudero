import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { daemonInstanceRegistryPath, realDeployDeps, type RealDeployOpts } from "#src/lib/deployer.js";
import { trustedInstanceRegistryLaunchPacket, withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import {
  selectedRegistryLaunchEnv, selectedRegistryLifecycleExec,
} from "#src/lib/selected-registry-consumers.js";
import { makeTempDir } from "#src/lib/tmp.js";

test("deployer and the selected-registry shell adapter share the direct launcher and binding environment", async t => {
  const root = makeTempDir("selected-registry-launch-wrapper"), stateRoot = join(root, "state-root");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".remudero"), { recursive: true });
  mkdirSync(join(root, "deploy"), { recursive: true });
  mkdirSync(join(stateRoot, "state"), { recursive: true });
  const selectedPath = join(root, "private-selected.yaml"), recycler = join(root, "deploy/recycle-container.sh");
  const registry = "instances:\n  owner:\n    repo: remudero\n    github_repo: fixture/remudero\n    primary: true\n    mode: shadow\n    state_dir: " + stateRoot
    + "\n    container_name: remudero-daemon\n    image: registry.invalid/remudero:fixture\n";
  writeFileSync(daemonInstanceRegistryPath(root), registry);
  writeFileSync(selectedPath, registry, { mode: 0o600 });
  writeFileSync(recycler, "#!/usr/bin/env bash\ncase \"$1\" in --selected-registry-shadow) : ;; --selected-registry-pin) : ;; esac\nprintf '%s\\n' \"$@\"\n", { mode: 0o700 });

  const calls: Array<{ cmd: string; args: string[]; options?: { env: NodeJS.ProcessEnv } }> = [];
  let expected: ReturnType<typeof selectedRegistryLaunchEnv>;
  const opts: RealDeployOpts = { installPath: root, stateRoot, daemonLabel: "owner", serveLabel: "serve", servePort: 1,
    uid: 1, ledgerPath: join(stateRoot, "state/ledger.ndjson"), log: () => {},
    execFile: (cmd, args, options) => { calls.push({ cmd, args, options }); return ""; } };
  await withInstanceRegistryRuntime(async () => {
    const [, path, digest, binding] = trustedInstanceRegistryLaunchPacket("owner").split("\n");
    expected = selectedRegistryLaunchEnv(path!, digest!, binding!);
    realDeployDeps(opts).restartBackends!()[1]!.restart();
  }, { envPath: selectedPath, instanceName: "owner" });

  const launch = calls.find(call => call.cmd === "bash");
  assert.ok(launch, "the real deployer must launch its container recycler through bash");
  assert.deepEqual(launch.args, [recycler, "--instance", "owner"]);
  assert.deepEqual(launch.options?.env, { ...process.env, RMD_RECYCLE_CALLER: "deploy-tick", ...expected! });
  const output = selectedRegistryLifecycleExec(root, { session: "private-session", pin: "a".repeat(64) })(launch.cmd, launch.args, launch.options);
  assert.deepEqual(output.trim().split("\n"), ["--instance", "owner", "--selected-registry-shadow", "private-session",
    "--selected-registry-pin", "a".repeat(64)]);
});
