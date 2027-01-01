// @source-text-subject: production call sites of the shared daemon registry path resolver.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { test, type TestContext } from "node:test";
import { registryInstanceRoots } from "#src/lib/benchmark-aa-readiness.js";
import { fixedClock } from "#src/lib/clock.js";
import { daemonInstanceRegistryPath } from "#src/lib/deployer.js";
import { livenessInstances } from "#src/lib/instance-gateway.js";
import { readInstanceRegistryText } from "#src/lib/instance-mode.js";
import { withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import { registryInstanceNames } from "#src/lib/plan-destination.js";
import { registryDaemonRoot } from "#src/lib/product-build.js";
import { repoSummarySync } from "#src/lib/repo-dashboard-route.js";
import { buildRegistryRoute, repositoriesSources, type ServeDeps } from "#src/lib/serve.js";
import { createService } from "#src/lib/service.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext) {
  const root = realpathSync(ownedFixtureDir(t, "registry-readers").dir);
  const core = join(root, ".remudero", "daemon-instances.yaml");
  const overlay = join(root, "overlay.yaml");
  mkdirSync(join(root, ".remudero"));
  const registry = (name: string) => [
    "instances:", `  ${name}:`, `    github_repo: owner/${name}`, `    state_dir: ${root}/${name}`,
    `    container_name: remudero-${name}`, "",
  ].join("\n");
  writeFileSync(core, registry("legacy"));
  writeFileSync(overlay, registry("selected"));
  const keys = ["RMD_SELECTED_INSTANCE_REGISTRY", "RMD_INSTANCE_REGISTRY", "RMD_INSTANCE_NAME",
    "RMD_INSTANCE_REGISTRY_DIGEST", "RMD_INSTANCE_REGISTRY_FILE_BINDING"];
  for (const key of keys) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    });
  }
  return { root, core, overlay };
}

function select(path: string) {
  process.env.RMD_SELECTED_INSTANCE_REGISTRY = path;
  process.env.RMD_INSTANCE_REGISTRY_DIGEST = createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("W1-T13766 criterion 1: daemon registry path callers share the selected registry and preserve the checkout default", async t => {
  const { root, core, overlay } = fixture(t);
  // A caller replaced with a local path disappears from the census, even if other readers still work.
  const expected = new Map([
    ["cli/commands/daemon.ts", 1], ["lib/deployer.ts", 1], ["lib/instance-mode.ts", 1],
    ["lib/product-build.ts", 2], ["lib/serve-policy-convergence.ts", 1], ["lib/serve.ts", 14],
    ["lib/sre-lane.ts", 1], ["lib/sweep.ts", 1], ["run-task.ts", 3],
  ]);
  const src = join(REPO_ROOT, "src");
  const callers = new Map<string, number>();
  for (const file of readdirSync(src, { recursive: true }).map(String).filter(file => file.endsWith(".ts"))) {
    const code = readFileSync(join(src, file), "utf8");
    const count = [...code.matchAll(/\bdaemonInstanceRegistryPath\(/g)].length - Number(file === "lib/deployer.ts");
    if (count > 0) callers.set(file, count);
  }
  assert.deepEqual(callers, expected);
  const checkReaders = (path: string, name: string) => {
    assert.equal(daemonInstanceRegistryPath(root), path, "shared path resolver");
    assert.equal(readInstanceRegistryText(root), readFileSync(path, "utf8"), "daemon instance-mode reader");
    mkdirSync(join(root, "state"), { recursive: true });
    const target = registryDaemonRoot(root, { repoRoot: root, registryPath: core, coreInstance: name })({ id: 1, owner: "owner", name, defaultBranch: "main" });
    assert.deepEqual(target, { state: "found", root, instance: name }, "product build routing");
    assert.ok(livenessInstances({ registryPath: core }).some(instance => instance.name === name), "serve liveness");
    mkdirSync(join(root, name, "state"), { recursive: true });
    const shell = execFileSync("bash", ["-eu", "-c", 'source "$1"; resource_policy_instance_state_dir "$2"; printf "\\n"; mht_cpu_registry_rows',
      "registry-readers", join(REPO_ROOT, "deploy/memory-high-tuner.sh"), `remudero-${name}`],
    { encoding: "utf8", env: { ...process.env, BASH_ENV: "", RMD_INSTANCE_REGISTRY: core, RMD_MEMORY_HIGH_TUNED_DIR: "" } });
    const [stateDir, cpuRow] = shell.trim().split("\n");
    assert.equal(stateDir, join(root, name, "state"), "host resource policy");
    assert.equal(cpuRow, `daemon remudero-${name}`, "host CPU tuner");
  };
  await withInstanceRegistryRuntime(() => checkReaders(core, "legacy"));
  process.env.RMD_INSTANCE_REGISTRY = core;
  select(overlay);
  await withInstanceRegistryRuntime(() => {
    checkReaders(overlay, "selected");
    assert.deepEqual(registryInstanceNames(), ["selected"], "daemon escalation registry");
    assert.deepEqual(registryInstanceRoots(root, undefined, root), {
      roots: [{ instance: "selected", stateDir: join(root, "selected", "state") }],
    }, "benchmark discovery");
  });
});

test("W1-T13766 criterion 2: GET /v1/registry returns identical bodies from core and overlay copies", { timeout: 10_000 }, async t => {
  const { core, overlay } = fixture(t);
  writeFileSync(overlay, readFileSync(core));
  const response = (path: string) => {
    select(path);
    return withInstanceRegistryRuntime(async () => {
      const route = buildRegistryRoute({ repoRegistryPath: core, clock: fixedClock(0),
        readText: async () => { assert.fail("the registry endpoint tried the legacy reader"); } });
      const server = createService({ tokens: { read: "registry-read", write: "registry-write" }, routes: [route] });
      const [client, accepted] = duplexPair();
      try {
        const body = await new Promise<string>((resolve, reject) => {
          get({
            path: "/v1/registry",
            headers: { authorization: "Bearer registry-read" },
            createConnection: () => { server.emit("connection", accepted); return client; },
          }, res => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", chunk => { body += chunk; });
            res.on("error", reject);
            res.on("end", () => {
              if (res.statusCode === 200) resolve(body);
              else reject(new Error(`HTTP ${res.statusCode}: ${body}`));
            });
          }).on("error", reject);
        });
        assert.equal(JSON.parse(body).source, "selected");
        assert.match(body, /owner\/legacy/);
        return body;
      } finally {
        client.destroy();
        accepted.destroy();
      }
    });
  };
  assert.equal(await response(overlay), await response(core));
});

test("serve publishes the selected path and digest used by the repository read model", async t => {
  const { root, core, overlay } = fixture(t);
  select(overlay);
  writeFileSync(join(root, "ledger.ndjson"), "");
  const options = await withInstanceRegistryRuntime(() => repositoriesSources({
    questionsRoot: root, ledgerPath: join(root, "ledger.ndjson"), registry: { repoRegistryPath: core },
    panelGraph: { planPath: join(root, "tasks.yaml") },
  } as ServeDeps)[0]!.options);
  const summary = repoSummarySync({ ...options, ledgerPath: undefined }, 0);
  assert.ok(summary.ok);
  assert.equal(summary.fileReads.registry, readFileSync(overlay, "utf8"));
  writeFileSync(overlay, readFileSync(core));
  const revised = repoSummarySync({ ...options, ledgerPath: undefined }, 0);
  assert.ok(revised.ok);
  assert.equal(revised.fileReads.registry, null);
});

test("standalone host scripts read the selected registry and refuse bytes that differ from its digest", t => {
  const { root, core, overlay } = fixture(t);
  mkdirSync(join(root, "config", "remudero"), { recursive: true });
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "df"), [
    "#!/bin/sh", "case \"$2\" in /) dev=os ;; *) dev=persistent ;; esac",
    "printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n%s 100 1 99 1%% %s\\n' \"$dev\" \"$2\"", "",
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(root, "config", "remudero", "cost-export-account"), "abc123\n");
  writeFileSync(overlay, readFileSync(overlay, "utf8").replace("  selected:", "  core:"));
  const fallback = readFileSync(core, "utf8").replace("container_name: remudero-legacy", "container_name: remudero-selected");
  writeFileSync(core, "instances:\n");
  select(overlay);
  const run = (script: string, args: string[] = []) => spawnSync("bash", [join(REPO_ROOT, script), ...args], {
    encoding: "utf8", env: { ...process.env, BASH_ENV: "", XDG_CONFIG_HOME: join(root, "config"), RMD_INSTANCE_REGISTRY: core,
      RMD_PERSISTENT_ROOT: root, RMD_EPHEMERAL_ROOT: join(root, "absent"), RMD_STATE_DIR: root,
      PATH: `${join(root, "bin")}:${process.env.PATH}` },
  });
  // The selected `core` row names a state directory that does not exist; the legacy file has no row at all.
  const cost = run("deploy/cost-export-copy.sh");
  assert.equal(cost.status, 2, cost.stderr);
  assert.equal(cost.stderr.trimEnd(), `cost-export-copy: state directory absent: ${root}/selected/state`);
  const trials = run("deploy/field-trials-refresh.sh");
  assert.equal(trials.status, 2, trials.stderr);
  assert.equal(trials.stderr.trimEnd(), `field-trials-refresh: ledger directory absent: ${root}/selected/state`);
  mkdirSync(join(root, "selected", "state"), { recursive: true });
  const checked = run("deploy/host-update.sh", ["--check-state-roots"]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /core.*ok — on the persistent data disk/);
  assert.match(run("deploy/install-host-units.sh", ["--instance", "core"]).stderr, /missing required field 'repo'/);
  const shellReader = (command: string) => spawnSync(
    "bash", ["-c", `source "$1"; ${command}`, "registry-readers", join(REPO_ROOT, "deploy/memory-high-tuner.sh")],
    { encoding: "utf8", env: { ...process.env, BASH_ENV: "", RMD_INSTANCE_REGISTRY: core, RMD_MEMORY_HIGH_TUNED_DIR: "" } },
  );
  const stateDir = "resource_policy_instance_state_dir remudero-selected";
  assert.equal(shellReader(stateDir).stdout, join(root, "selected", "state"));
  assert.equal(shellReader("mht_cpu_registry_rows").stdout.trimEnd(), "daemon remudero-selected");

  writeFileSync(overlay, "# revised after selection\n", { flag: "a" });
  for (const [script, args] of [["deploy/cost-export-copy.sh", []], ["deploy/field-trials-refresh.sh", []],
    ["deploy/host-update.sh", ["--check-state-roots"]], ["deploy/install-host-units.sh", ["--instance", "core"]]] as const) {
    const refused = run(script, [...args]);
    assert.equal(refused.status, 2, `${script}: ${refused.stderr}`);
    assert.match(refused.stderr, /does not match its digest/, script);
  }
  mkdirSync(join(root, "legacy", "state"), { recursive: true });
  writeFileSync(core, fallback);
  for (const command of [stateDir, "mht_cpu_registry_rows"]) {
    const refused = shellReader(command);
    assert.equal(refused.status, 1, `${command}: ${refused.stderr}`);
    assert.equal(refused.stdout, "", command);
  }
});
