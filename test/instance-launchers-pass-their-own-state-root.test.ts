import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { before, describe, test } from "node:test";

const SCRIPT = "deploy/install-host-units.sh";

function instanceRecord(root: string, name: string, stateRoot: string, mountSources: Record<string, string>): string {
  return [
    `  ${name}:`,
    "    repo: remudero",
    `    state_dir: ${stateRoot}`,
    `    container_name: remudero-${name}`,
    "    service_user: test-user",
    "    image: example.invalid/remudero:test",
    "    max_old_space_mb: 8192",
    `    service_name: remudero-${name}.service`,
    `    watchdog_service_name: remudero-${name}-watchdog.service`,
    `    watchdog_timer_name: remudero-${name}-watchdog.timer`,
    `    launcher_path: ${join(root, `${name}-launcher.sh`)}`,
    `    revival_log: ${join(root, `${name}-revivals.log`)}`,
    "    gh_app_id: 1",
    "    gh_app_installation_id: 2",
    "    gh_app_private_key_path: /etc/remudero/key.pem",
    ...Object.entries(mountSources).map(([field, path]) => `    ${field}: ${path}`),
  ].join("\n");
}

function installLaunchers() {
  const root = mkdtempSync(join(tmpdir(), "rmd-instance-launchers-")) + sep;
  try {
    const registry = join(root, "daemon-instances.yaml");
    const instances = ["core", "site", "console"].map((name) => ({
      name,
      stateRoot: `/srv/remudero-${name}`,
      mountSources: {
        claude_dir: join(root, `${name}-claude`),
        codex_dir: join(root, `${name}-codex`),
        container_config_dir: join(root, `${name}-container-config`),
      },
    }));
    writeFileSync(
      registry,
      instances.map(({ name, stateRoot, mountSources }) => instanceRecord(root, name, stateRoot, mountSources)).join("\n") + "\n",
    );
    return instances.map(({ name, stateRoot, mountSources }) => {
      for (const mountSource of Object.values(mountSources)) {
        assert.ok(mountSource.startsWith(root), `${mountSource} must stay under ${root}`);
        mkdirSync(mountSource);
      }
      const result = spawnSync("bash", [SCRIPT, "--install", "--instance", name], {
        encoding: "utf8",
        env: {
          ...process.env,
          RMD_INSTANCE_REGISTRY: registry,
          RMD_UNIT_DIR: join(root, "systemd", name),
          RMD_BIN_DIR: join(root, "bin", name),
        },
      });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      const launcher = readFileSync(join(root, `${name}-launcher.sh`), "utf8");
      return { name, stateRoot, mountSources, launcher, installOutput: result.stdout };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("core, site and console launchers pass their own state root to deploy-run", () => {
  let installed: ReturnType<typeof installLaunchers>;
  before(() => { installed = installLaunchers(); });

  test("W1-T17585 criterion 1: instance install confines all precreated mount sources to its temporary fixture", () => {
    for (const { name, mountSources, installOutput } of installed) {
      const lines = installOutput.split("\n");
      for (const mountSource of Object.values(mountSources)) {
        assert.ok(lines.includes(`install-host-units: ok      ${mountSource}`), `${name} must reuse ${mountSource}`);
      }
    }
  });

  test("W1-T17585 criterion 3: each instance launcher retains its own configured state root after mount fixture isolation", () => {
    const checkouts = new Set<string>();
    for (const { name, stateRoot, launcher } of installed) {
      assert.ok(
        launcher.includes('deploy-run --image-drift-only --state-root "$STATE_DIR"'),
        `${name} must pass its registry state root to deploy-run`,
      );
      assert.ok(launcher.split("\n").includes(`STATE_DIR=${stateRoot}`));
      // W1-T4267: the drift reader inspects THIS instance's container, named at install time.
      assert.ok(launcher.includes(`RMD_RESOURCE_POLICY_CONTAINER='remudero-${name}'`), `${name} must name its own container`);
      const checkout = launcher.match(/^CHECKOUT=(.+)$/m)?.[1];
      assert.equal(checkout, `${stateRoot}/daemon-install`, `${name} must have its own daemon-install checkout`);
      checkouts.add(checkout);
    }
    assert.equal(checkouts.size, installed.length);
  });
});
