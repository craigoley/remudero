import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-registry-refusal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deploy = join(root, "deploy"), output = join(root, "output"), traps = join(root, "traps");
  for (const dir of [deploy, output, traps, join(root, ".remudero")]) mkdirSync(dir);
  const script = join(deploy, "install-host-units.sh");
  copyFileSync(join(REPO_ROOT, "deploy/install-host-units.sh"), script);
  const calls = join(root, "calls"), meminfo = join(root, "meminfo");
  writeFileSync(calls, "");
  writeFileSync(meminfo, "MemTotal:       16371996 kB\n");
  for (const name of ["docker", "az", "systemctl", "crontab"]) {
    const path = join(traps, name);
    writeFileSync(path, `#!/bin/bash\nprintf '%s\\n' '${name}' >> '${calls}'\nexit 97\n`);
    chmodSync(path, 0o755);
  }
  const registry = join(root, ".remudero/daemon-instances.yaml");
  const identity = ["instances:", "  wreckterra:", "    repo: wreckterra", "    project: remudero",
    "    github_repo: craigoley/wreckterra", "    mode: live", "    container_name: remudero-wreckterra-daemon",
    `    state_dir: ${root}/state`];
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("RMD_"))),
    RMD_UNIT_DIR: join(output, "systemd"), RMD_BIN_DIR: join(output, "bin"),
    RMD_SERVICE_UID: "42424", RMD_MEMINFO_PATH: meminfo,
    RMD_GH_APP_PRIVATE_KEY_HOST_PATH: "", RMD_CASH_SECRET_DIR: join(root, "secrets"),
    RMD_CLEANUP_PATH: "", RMD_LEGACY_USER_UNIT_DIR: "", RMD_ENGINE_BOOTSTRAP: "0", RMD_FLEET_CRON: "0",
    RMD_CRONTAB_CMD: join(traps, "crontab"), PATH: `${traps}:${process.env.PATH ?? ""}`,
  };
  const invoke = (selected?: string) => spawnSync("/bin/bash", [script, "--install", "--instance", "wreckterra"], {
    encoding: "utf8", timeout: 10_000, cwd: root,
    env: { ...env, RMD_INSTANCE_REGISTRY: selected },
  });
  return { root, deploy, output, registry, calls, identity, invoke };
}

function snapshot(root: string): [string, string][] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map(entry => [join(entry.parentPath, entry.name).slice(root.length + 1),
      entry.isDirectory() ? "directory" : readFileSync(join(entry.parentPath, entry.name), "base64")] as [string, string])
    .sort(([a], [b]) => a.localeCompare(b));
}

test("a repo-tracked instance refusal names the overlay", t => {
  const f = fixture(t);
  writeFileSync(f.registry, f.identity.join("\n") + "\n");
  const before = snapshot(f.root);
  for (const selected of [undefined, f.registry]) {
    const result = f.invoke(selected);
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /missing required field 'service_user'/);
    assert.match(result.stderr, /RMD_INSTANCE_REGISTRY=\/etc\/remudero\/daemon-instances\.yaml/);
    assert.match(result.stderr, /checked-in \.remudero\/daemon-instances\.yaml carries no host fields/);
    assert.equal(result.stderr.trim().split("\n").length, 2, "append exactly one remedy line");
    assert.deepEqual(snapshot(f.root), before, "refusal writes no artifact or host command log");
  }
});

test("a complete overlay row passes the field check unchanged", t => {
  const f = fixture(t), registry = join(f.root, "overlay.yaml");
  cpSync(join(REPO_ROOT, "deploy"), f.deploy, { recursive: true });
  const fields = ["service_user: fixture", "image: example.invalid/remudero:fixture", "max_old_space_mb: 4096",
    "service_name: rmd-wreckterra.service", "watchdog_service_name: rmd-wreckterra-watch.service",
    "watchdog_timer_name: rmd-wreckterra-watch.timer", `launcher_path: ${f.output}/rmd-relaunch.sh`,
    `revival_log: ${f.output}/revivals.log`, "gh_app_id: 1234", "gh_app_installation_id: 5678",
    "gh_app_private_key_path: /home/node/.claude/fixture.pem", `claude_dir: ${f.root}/claude`,
    `codex_dir: ${f.root}/codex`, `container_config_dir: ${f.root}/config`];
  writeFileSync(registry, [...f.identity, ...fields.map(field => `    ${field}`)].join("\n") + "\n");
  const result = f.invoke(registry);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /missing required field|RMD_INSTANCE_REGISTRY=\/etc\/remudero/);
  assert.match(readFileSync(join(f.output, "rmd-relaunch.sh"), "utf8"), /RMD_INSTANCE_NAME=wreckterra/);
  assert.match(readFileSync(join(f.output, "systemd/rmd-wreckterra.service"), "utf8"), /User=fixture/);
  assert.equal(readFileSync(f.calls, "utf8"), "", "installation executes no host transports");

  writeFileSync(registry, f.identity.join("\n") + "\n");
  const before = snapshot(f.root), refused = f.invoke(registry);
  assert.ifError(refused.error);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /missing required field 'service_user'/);
  assert.doesNotMatch(refused.stderr, /RMD_INSTANCE_REGISTRY=\/etc\/remudero|checked-in/);
  assert.equal(refused.stderr.trim().split("\n").length, 1);
  assert.deepEqual(snapshot(f.root), before, "an incomplete operator overlay remains a read-only refusal");
});
