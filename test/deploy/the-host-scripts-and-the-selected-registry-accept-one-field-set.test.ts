/**
 * W1-T18239: the host scripts and the selected registry accept the same instance fields.
 * These two checks load no server code, so they stay quick on a busy host.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as registryGrammar from "#src/lib/instance-registry.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The two shell readers REFUSE an unknown field, so the project layer is only safe to add because
// both now list `project`, `github_repo`, `retired` and `escalation_repository` as known-and-ignored. Each check below has
// a control: the same fixture with an unknown field is refused, proving the probe can see a refusal.
const BASH_BIN =
  ["/opt/homebrew/opt/bash/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash"].find(existsSync) ?? "bash";

function shellRow(dir: string, extra: string): string {
  return [
    "instances:",
    "  demo:",
    "    repo: demo",
    extra,
    `    state_dir: ${join(dir, "state")}`,
    "    container_name: demo-daemon",
    "    service_user: test-user",
    "    image: example.invalid/remudero:test",
    "    max_old_space_mb: 8192",
    "    service_name: demo.service",
    "    watchdog_service_name: demo-watchdog.service",
    "    watchdog_timer_name: demo-watchdog.timer",
    `    launcher_path: ${join(dir, "demo-launcher.sh")}`,
    `    revival_log: ${join(dir, "demo-revivals.log")}`,
    "    gh_app_id: 1",
    "    gh_app_installation_id: 2",
    "    gh_app_private_key_path: /etc/remudero/key.pem",
    `    claude_dir: ${join(dir, "claude")}`,
    `    codex_dir: ${join(dir, "claude")}`,
    `    container_config_dir: ${join(dir, "claude")}`,
    "",
  ].join("\n");
}

const PROJECT_FIELDS = "    project: wild-trails\n    github_repo: someone/demo\n    retired: false\n    escalation_repository: someone/private";

test("recycle-container and install-host-units accept the project layer's fields and an escalation repository", (t) => {
  const dir = ownedFixtureDir(t, "registry-fields").dir;
  mkdirSync(join(dir, "state", "state"), { recursive: true });
  mkdirSync(join(dir, "claude"), { recursive: true });
  const accepted = join(dir, "accepted.yaml");
  const refused = join(dir, "refused.yaml");
  writeFileSync(accepted, shellRow(dir, PROJECT_FIELDS));
  writeFileSync(refused, shellRow(dir, "    bogus_field: x"));

  const recycle = (registryPath: string) =>
    // `--no-such-flag` stops the script at argument parsing, which runs AFTER the registry read and
    // before any docker call — so reaching "unknown argument" proves the registry was accepted.
    spawnSync(BASH_BIN, [join(REPO_ROOT, "deploy", "recycle-container.sh"), "--instance", "demo", "--no-such-flag"], {
      encoding: "utf8",
      cwd: REPO_ROOT,
      env: { ...process.env, RMD_INSTANCE_REGISTRY: registryPath, RMD_RECYCLE_DOCKERENV_PATH: join(dir, "no-dockerenv") },
    });
  const ok = recycle(accepted);
  assert.equal(ok.status, 2, "the unsupported argument remains an error, not a successful lifecycle effect");
  assert.match(ok.stderr, /selected lifecycle diagnostic \(private details withheld\)/, ok.stderr);
  assert.equal((ok.stdout + ok.stderr).includes(dir), false);
  assert.equal(ok.stderr.includes("--no-such-flag"), false, "argument details may contain private data and remain redacted");
  const acceptedReader = spawnSync(BASH_BIN, ["-c",
    'source "$1"; selected_registry_init "$2" demo fixture || exit; printf selected-reader-ready',
    "selected-reader-control", join(REPO_ROOT, "deploy", "recycle-container.sh"), REPO_ROOT], {
    encoding: "utf8", cwd: REPO_ROOT, env: { ...process.env, RMD_INSTANCE_REGISTRY: accepted },
  });
  assert.equal(acceptedReader.status, 0, acceptedReader.stderr);
  assert.equal(acceptedReader.stdout, "selected-reader-ready", "actual shared launcher reader is the healthy acceptance control");
  assert.doesNotMatch(ok.stderr, /unknown field/);
  const recycleRefused = recycle(refused);
  assert.notEqual(recycleRefused.status, 0, "control: explicit invalid selection still refuses");
  assert.match(recycleRefused.stderr, /REFUSING -- selected registry unavailable \(malformed\)/);
  assert.equal((recycleRefused.stdout + recycleRefused.stderr).includes(dir), false, "selected diagnostics expose no private file path");
  assert.equal(recycleRefused.stderr.includes("bogus_field"), false, "selected diagnostics do not echo private field names or values");

  const install = (registryPath: string, name: string) =>
    spawnSync(BASH_BIN, [join(REPO_ROOT, "deploy", "install-host-units.sh"), "--install", "--instance", "demo"], {
      encoding: "utf8",
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        RMD_INSTANCE_REGISTRY: registryPath,
        RMD_UNIT_DIR: join(dir, "systemd", name),
        RMD_BIN_DIR: join(dir, "bin", name),
      },
    });
  const installed = install(accepted, "accepted");
  assert.equal(installed.status, 0, installed.stderr);
  const installRefused = install(refused, "refused");
  assert.notEqual(installRefused.status, 0);
  assert.match(installRefused.stderr, /unknown field 'bogus_field'/, "control: the probe sees a refusal");
});

test("selected registry lifecycle field contract is immutable and shared by both consumers", () => {
  const fields = (registryGrammar as unknown as Record<string, unknown>).SELECTED_INSTANCE_REGISTRY_FIELDS;
  assert.ok(Array.isArray(fields), "the two consumers need one public field vocabulary");
  assert.ok(fields.every(f => typeof f === "string")); assert.ok(Object.isFrozen(fields));
  assert.equal(new Set(fields).size, fields.length);
  const opened: string[] = [], observed = new Set<string>();
  for (const file of ["deploy/install-host-units.sh", "deploy/recycle-container.sh"]) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8"); opened.push(file);
    const start = text.indexOf("while IFS='=' read -r key value; do"); assert.ok(start >= 0, file);
    const block = text.slice(start), end = block.indexOf("esac"); assert.ok(end > 0, file);
    const keys = [...block.slice(0, end).matchAll(/^\s+([a-z_]+(?:\|[a-z_]+)*)\)/gm)].flatMap(m => m[1].split("|"));
    assert.ok(keys.includes("gh_app_private_key_host_path") && keys.includes("repo"), "each real case block has positive controls");
    for (const key of keys) observed.add(key);
  }
  assert.equal(opened.length, 2); observed.add("mode");
  assert.deepEqual([...fields].sort(), [...observed].sort(), "full lifecycle grammar plus existing selected mode, no wildcard or invented field");
  assert.throws(() => fields.push("future_authority"), TypeError);
  assert.throws(() => Object.defineProperty(fields, "0", { value: "future_authority" }), TypeError);
});
