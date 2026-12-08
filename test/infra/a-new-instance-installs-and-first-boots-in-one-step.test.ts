/**
 * W1-T14582: `install-host-units.sh --install --instance <name>` makes a new instance's state dir and
 * primed engine checkout, so one launcher run boots it. The installer runs for real, from a checkout
 * of a local bare origin, with a real clone and a real offline proof install.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { snapshotState } from "#src/lib/ledger.js";

const MANIFEST = { name: "engine-fixture", version: "1.0.0", workspaces: ["packages/*"] };
const LOCK = {
  name: "engine-fixture",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": MANIFEST,
    "node_modules/dep": { resolved: "packages/dep", link: true },
    "packages/dep": { version: "1.0.0" },
  },
};

function fixture(t: TestContext, manifest: object = MANIFEST) {
  const origin = gitRepo({ bare: true, kind: "engine-origin" });
  const seed = gitRepo({ seedCommit: false, kind: "engine-seed" });
  const work = gitRepo({ kind: "new-instance" });
  const root = realpathSync(work.dir);
  t.after(() => {
    spawnSync("chmod", ["-R", "u+w", root]); // a published seed generation is read-only
    for (const repo of [origin, seed, work]) repo.cleanup();
  });

  const put = (rel: string, content: string) => {
    mkdirSync(dirname(join(seed.dir, rel)), { recursive: true });
    writeFileSync(join(seed.dir, rel), content);
  };
  for (const rel of ["deploy", "scripts/dependency-seeds.mjs", "src/lib/dependency-seeds.ts", "src/lib/clock.ts"]) {
    mkdirSync(dirname(join(seed.dir, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(seed.dir, rel), { recursive: true });
  }
  put("package.json", JSON.stringify(manifest));
  put("package-lock.json", JSON.stringify(LOCK));
  put("packages/dep/package.json", JSON.stringify({ name: "dep", version: "1.0.0" }));
  put(".gitignore", "node_modules/\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "chore: engine");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const installer = join(root, "installer");
  seed.git("clone", "--quiet", origin.dir, installer);

  const stateDir = join(root, "new-state");
  const launcher = join(root, "rmd-relaunch.sh");
  const registry = join(root, "instances.yaml");
  writeFileSync(registry, [
    "instances:",
    "  fresh:",
    "    repo: remudero-fresh",
    `    state_dir: ${stateDir}`,
    "    container_name: remudero-fresh-daemon",
    `    service_user: ${userInfo().username}`,
    "    image: example.invalid/remudero:latest",
    "    max_old_space_mb: 4096",
    "    service_name: rmd-fresh.service",
    "    watchdog_service_name: rmd-fresh-watchdog.service",
    "    watchdog_timer_name: rmd-fresh-watchdog.timer",
    `    launcher_path: ${launcher}`,
    `    revival_log: ${join(root, "revivals.log")}`,
    "    gh_app_id: 1",
    "    gh_app_installation_id: 2",
    "    gh_app_private_key_path: /home/node/.claude/rmd-app.pem",
    `    claude_dir: ${join(root, "claude")}`,
    `    codex_dir: ${join(root, "codex")}`,
    `    container_config_dir: ${join(root, "container-config")}`,
    "",
  ].join("\n"));

  const bin = join(root, "stubs");
  const calls = join(root, "docker-calls");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${calls}'\n[ "$1" != inspect ]\n`, { mode: 0o755 });
  writeFileSync(join(bin, "findmnt"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(root, "meminfo"), "MemTotal:       16371996 kB\n");

  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("RMD_"))),
    HOME: join(root, "home"),
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    NODE_V8_COVERAGE: "",
    RMD_INSTANCE_REGISTRY: registry,
    RMD_UNIT_DIR: join(root, "systemd"),
    RMD_BIN_DIR: join(root, "bin"),
    RMD_ENGINE_BOOTSTRAP: "1",
    RMD_DEPENDENCY_SEED_ROOT: join(root, "seeds"),
    RMD_NODESOURCE_PATH: join(root, "no-nodesource"),
    RMD_MEMINFO_PATH: join(root, "meminfo"),
    RMD_SCRATCH_ROOT: join(root, "no-scratch"),
    RMD_SCRATCH_CHECKOUTS_SWITCH: join(root, "no-switch"),
  };
  const bash = (script: string, ...args: string[]) => spawnSync("bash", [script, ...args], { encoding: "utf8", env });
  return {
    origin,
    seed,
    installer,
    stateDir,
    engine: join(stateDir, "daemon-install"),
    ledger: join(stateDir, "state", "ledger.ndjson"),
    calls,
    run: (...args: string[]) => bash(join(installer, "deploy", "install-host-units.sh"), ...args, "--instance", "fresh"),
    boot: () => bash(launcher),
  };
}

test("W1-T14582: install creates the state dir and a primed daemon install for a new instance", (t) => {
  const f = fixture(t);
  const installed = f.run("--install");
  assert.equal(installed.status, 0, installed.stderr);

  // The nightly state backup refuses a ledger line that does not parse; the new state dir must pass it.
  const snapshot = snapshotState(dirname(f.ledger), join(f.stateDir, "backups"));
  assert.ok(snapshot.entries.includes("ledger.ndjson"), "the state backup accepts the new instance's ledger");
  const rows = readFileSync(f.ledger, "utf8").split("\n");
  assert.equal(rows.pop(), "", "the seeded ledger ends with a newline");
  assert.deepEqual(rows.map((row) => JSON.parse(row).step), ["host.instance_provisioned"], "one provisioning row, no blank line");
  assert.equal(JSON.parse(rows[0]).instance, "fresh");
  const git = (...args: string[]) => f.seed.git("-C", f.engine, ...args);
  assert.equal(git("symbolic-ref", "--short", "HEAD"), "main", "the launcher converges only a checkout on main");
  assert.equal(git("rev-parse", "HEAD"), f.seed.git("rev-parse", "HEAD"));
  const marker = JSON.parse(readFileSync(join(f.engine, "node_modules", ".rmd-dependency-seed.json"), "utf8"));
  assert.equal(marker.checkout, realpathSync(f.engine));
  assert.notEqual(marker.method, "readonly-links", "a proof install never borrows its tools from the seed");
  assert.ok(existsSync(join(f.engine, "node_modules", "dep", "package.json")));

  const booted = f.boot();
  assert.equal(booted.status, 0, `${booted.stdout}${booted.stderr}`);
  assert.match(readFileSync(f.calls, "utf8"), /^run -d --name remudero-fresh-daemon /m, "one launcher run starts the daemon");

  const checked = f.run("--check");
  assert.equal(checked.status, 0, checked.stdout);
  assert.ok(checked.stdout.includes(`ok      ${f.engine}\n`), checked.stdout);
});

test("W1-T14582: check mode reports a missing daemon install", (t) => {
  const f = fixture(t);
  const checked = f.run("--check");
  assert.equal(checked.status, 1, checked.stderr);
  assert.ok(checked.stdout.includes(`MISSING ${f.engine}\n`), checked.stdout);
  assert.ok(checked.stdout.includes(`MISSING ${join(f.stateDir, "state")}\n`), checked.stdout);
  assert.ok(!existsSync(f.stateDir), "check mode creates nothing");
});

test("W1-T14582: an existing daemon install is left untouched", (t) => {
  const f = fixture(t);
  mkdirSync(f.engine, { recursive: true });
  mkdirSync(dirname(f.ledger));
  writeFileSync(f.ledger, "{}\n");
  writeFileSync(join(f.engine, "local-edit"), "kept\n");

  const installed = f.run("--install");
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(installed.stdout.includes(`ok      ${f.engine} (existing; left as it is)`), installed.stdout);
  assert.deepEqual(readdirSync(f.engine), ["local-edit"], "no clone and no prime into an existing install");
  assert.equal(readFileSync(join(f.engine, "local-edit"), "utf8"), "kept\n");
  assert.equal(readFileSync(f.ledger, "utf8"), "{}\n", "an existing ledger is not reset");
});

test("W1-T14582: a failed proof install removes the checkout this run made, so a re-run retries it", (t) => {
  // The manifest asks for a package the lockfile does not hold, so `npm ci` refuses offline.
  const f = fixture(t, { ...MANIFEST, dependencies: { "not-in-the-lock": "1.0.0" } });
  const installed = f.run("--install");
  assert.equal(installed.status, 2, installed.stdout);
  assert.match(installed.stderr, /FATAL -- the proof install failed/);
  assert.ok(!existsSync(f.engine));
});

test("W1-T14582: an origin that cannot be named or cloned is refused by name", (t) => {
  const f = fixture(t);
  f.origin.cleanup();
  const unclonable = f.run("--install");
  assert.equal(unclonable.status, 2, unclonable.stdout);
  assert.match(unclonable.stderr, /FATAL -- could not clone origin\/main/);

  f.seed.git("-C", f.installer, "remote", "remove", "origin");
  const unnamed = f.run("--install");
  assert.equal(unnamed.status, 2, unnamed.stdout);
  assert.match(unnamed.stderr, /FATAL -- .* has no origin remote/);
  assert.ok(!existsSync(f.engine));
});
