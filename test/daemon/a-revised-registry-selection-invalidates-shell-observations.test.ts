// @source-text-subject: qualification mutants delete rendered transport arms and execute the resulting launcher.
// What the generated children and heartbeats observe of a selected registry: a revised selection invalidates it, and its
// session, pin and paths never reach a worker's arguments, output or mounts. Split from the suite of the other shell
// consumers, which was one of the longest files of every short run (W1-T18704). No case here needs a bash 3.2.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { mountSources, registryShellFixture, within } from "#test/helpers/registry-shell-fixture.js";

function supervisorFixture(t: { after(fn: () => void): void }) {
  const f = registryShellFixture(t), pin = f.capture();
  writeFileSync(f.legacy, `instances:\n  core:\n    repo: remudero\n    github_repo: craigoley/remudero\n    state_dir: ${f.state}\n    container_name: remudero-daemon\n    primary: true\n    image: fixture.azurecr.io/remudero:latest\n    claude_dir: ${f.env.RMD_CLAUDE_DIR}\n    codex_dir: ${f.env.RMD_CODEX_DIR}\n    container_config_dir: ${f.env.RMD_CONTAINER_CONFIG_DIR}\n`);
  mkdirSync(join(f.state, "daemon-install/.remudero"), { recursive: true });
  writeFileSync(join(f.state, "daemon-install/.remudero/daemon-instances.yaml"), readFileSync(f.legacy));
  // W1-T10573 (#15532) reads RMD_INSTANCE_REGISTRY as the ACTIVE selection in the recycler, serve and deploy-run. This
  // supervisor is the legacy, unselected one: its children read the install's default registry above; the shadow
  // candidate travels only in the session.
  delete f.env.RMD_INSTANCE_REGISTRY;
  assert.equal(f.install().status, 0);
  mkdirSync(join(f.state, "remudero/bin"));
  symlinkSync(join(REPO_ROOT, "src"), join(f.state, "remudero/src"));
  writeFileSync(join(f.state, "remudero/bin/rmd"), `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify({bin:'rmd', args}) + '\\n');
if (args[0] !== 'deploy-run') { console.log('{"state":"PROGRESSING","action":"none"}'); process.exit(0); }
const r = cp.spawnSync(process.execPath, ['--import', ${JSON.stringify(join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs"))},
  ${JSON.stringify(join(REPO_ROOT, "src/run-task.ts"))}, ...args, '--repo-root', ${JSON.stringify(join(f.state, "daemon-install"))}],
  {stdio:'inherit', env:process.env});
process.exit(r.status ?? 99);
`, { mode: 0o700 });
  writeFileSync(join(f.state, "state/DEPLOY_REQUESTED"), "fixture\n");
  const docker = join(f.root, "transports/docker"), source = readFileSync(docker, "utf8");
  writeFileSync(docker, source.replaceAll("sha256:fixture", "sha256:" + "a".repeat(64)).replace('if (bin === "docker") {', `if (bin === "docker") {
  if (args[0] === 'top') { out('PID PPID COMMAND\\n1 0 node daemon'); process.exit(0); }
  if (args[0] === 'inspect' && args.join(' ').includes('Config.Env')) { out('GH_TOKEN=fixture-token'); process.exit(0); }
  if (args[0] === 'inspect' && args.join(' ').includes('Config.Image')) { out('fixture.azurecr.io/remudero:latest'); process.exit(0); }
  if (args[0] === 'inspect' && args.join(' ').includes('.Id')) { out('fixture-id'); process.exit(0); }
  if (args[0] === 'inspect' && args.join(' ').includes('.State.Restarting')) { out('true false'); process.exit(0); }
  if (args[0] === 'inspect' && args.includes('remudero-serve') && args.join(' ').includes('.Image')) {
    out('sha256:' + (fs.existsSync(e.FIXTURE_SERVE_STARTED) ? 'a' : 'b').repeat(64)); process.exit(0);
  }
  if (args[0] === 'run' && !args.includes('--entrypoint')) {
    if (args.includes('remudero-serve')) fs.writeFileSync(e.FIXTURE_SERVE_STARTED, 'started');
    else fs.appendFileSync(path.join(e.RMD_STATE_DIR, 'state/ledger.ndjson'), JSON.stringify({step:'daemon.boot', ts:new Date().toISOString(), head_sha:'a'.repeat(40)}) + '\\n');
  }
`));
  const git = join(f.root, "transports/git");
  writeFileSync(git, readFileSync(git, "utf8").replace('if (bin === "git") {', `if (bin === "git") {
  if (args.includes('fetch') && e.FIXTURE_MUTATE === 'session' && !fs.existsSync(e.FIXTURE_SESSION_CHANGED)) {
    fs.appendFileSync(e.FIXTURE_SESSION, ' '); fs.writeFileSync(e.FIXTURE_SESSION_CHANGED, 'changed');
  }
`));
  f.env.RMD_RECYCLE_DOCKERENV_PATH = join(f.root, "no-dockerenv");
  f.env.RMD_RECYCLE_HOST_LOCK = join(f.root, "recycle.lock");
  f.env.RMD_RECYCLE_WAIT_S = "1";
  f.env.RMD_RECYCLE_POLL_S = "1";
  f.env.FIXTURE_SERVE_STARTED = join(f.root, "serve-started");
  f.env.FIXTURE_SESSION = f.session;
  f.env.FIXTURE_SESSION_CHANGED = join(f.root, "session-changed");
  f.env.RMD_SERVE_ADMIT_MEMINFO_PATH = f.env.RMD_MEMINFO;
  f.env.RMD_SERVE_ADMIT_VMSTAT_PATH = join(f.root, "vmstat");
  f.env.RMD_SERVE_ADMIT_PSI_PATH = join(f.root, "psi");
  writeFileSync(f.env.RMD_SERVE_ADMIT_VMSTAT_PATH, "pswpin 0\n");
  writeFileSync(f.env.RMD_SERVE_ADMIT_PSI_PATH, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
  return { ...f, pin };
}

test("selected shell shadow reaches real lifecycle and heartbeat consumers: generated deploy-run supervisor", t => {
  const f = supervisorFixture(t);
  const offset = f.rows().length;
  const launch = f.run(join(f.output, "launcher"), [], { FIXTURE_RUNNING: "1" });
  assert.equal(launch.status, 0, launch.stdout + launch.stderr);
  assert.match(launch.stdout, /asking the supervisor/);
  const call = f.receipts().find(c => c.bin === "rmd" && c.args[0] === "deploy-run");
  assert.ok(call, launch.stdout + launch.stderr);
  assert.deepEqual(call.args.slice(-4), ["--selected-registry-shadow", f.session, "--selected-registry-pin", f.pin]);
  assert.ok(f.rows().slice(offset).some(r => r.action === "recycle"), launch.stdout + launch.stderr);
  for (const name of ["remudero-daemon", "remudero-serve"]) {
    assert.ok(f.receipts().some(c => c.bin === "docker" && c.args[0] === "run" && c.args.includes(name)), launch.stdout + launch.stderr);
  }
  assert.ok(f.rows().slice(offset).some(r => r.action === "serve"), launch.stdout + launch.stderr);
});

for (const mutation of ["pull", "session"] as const) {
test(`selected shell revisions invalidate generated child and heartbeat observations: deploy-run children after ${mutation}`, t => {
  const f = supervisorFixture(t), offset = f.rows().length;
  const launch = f.run(join(f.output, "launcher"), [], { FIXTURE_RUNNING: "1", FIXTURE_MUTATE: mutation });
  assert.equal(launch.status, 0, launch.stdout + launch.stderr);
  for (const action of ["recycle", "serve"]) {
    const rows = f.rows().slice(offset).filter(r => r.action === action);
    assert.ok(rows.length >= 2, `${action}: ${launch.stdout + launch.stderr}`);
    assert.equal(rows.at(-1)?.reason, mutation === "session" ? "session_changed" : "digest_mismatch", action);
    assert.equal(rows.at(-1)?.selected_outcome, "would-refuse", action);
  }
  assert.equal(readFileSync(f.session, "utf8").endsWith(" "), mutation === "session");
  assert.equal(createHash("sha256").update(readFileSync(f.session, "utf8").trimEnd()).digest("hex"), f.pin);
  const workerCalls = f.receipts().filter(c => c.bin === "docker" && c.args[0] === "run");
  assert.ok(workerCalls.some(c => c.args.includes("remudero-daemon")));
  assert.ok(workerCalls.some(c => c.args.includes("remudero-serve")));
  for (const secret of [f.session, f.selected, f.pin]) {
    assert.ok(!JSON.stringify(workerCalls).includes(secret));
    assert.ok(!(launch.stdout + launch.stderr).includes(secret));
  }
});
}

test("selected shell revisions invalidate generated child and heartbeat observations", async t => {
  const f = registryShellFixture(t), pin = f.capture();
  assert.equal(f.install().status, 0);
  writeFileSync(f.selected, f.text.replace("mode: shadow", "mode: live"));
  const launched = f.run(join(f.output, "launcher"), ["--boot"]);
  assert.equal(launched.status, 0, launched.stdout + launched.stderr);
  const launcherRows = f.rows().filter(r => r.action === "launcher");
  assert.ok(launcherRows.length > 0 && launcherRows.every(r => r.reason === "digest_mismatch"));
  writeFileSync(f.selected, f.text);
  const start = f.rows().length;
  const beat = f.run(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), ["--selected-registry-shadow", f.session],
    { FIXTURE_MUTATE: "measurement", FIXTURE_SAME_NAME: "1" });
  assert.equal(beat.status, 0, beat.stderr);
  const emptyIdentity = createHash("sha256").update("").digest("hex");
  const measurements = f.rows().slice(start).filter(r => r.action === "heartbeat" && r.target_digest !== emptyIdentity);
  assert.equal(measurements.length, 2, "each independently measured child rechecks after Docker returns");
  assert.ok(measurements.every(r => r.target_instance === "core" && r.target_repo === "craigoley/remudero"),
    "each measurement retains the actual owner/name target alongside its Docker identity");
  assert.ok(measurements.every(r => r.reason === "digest_mismatch" && r.selected_outcome === "would-refuse"));
  assert.notEqual(measurements[0]!.target_digest, measurements[1]!.target_digest, "same-named containers retain different actual identities");
  assert.equal(readFileSync(f.payload, "utf8").split("mem_remudero-daemon_current_mib=1").length - 1, 2);
  assert.equal(createHash("sha256").update(readFileSync(f.session)).digest("hex"), pin, "later children cannot recapture");
});

test("selected shell heartbeat binds owner/name targets without borrowing a same-named instance", t => {
  const f = registryShellFixture(t);
  f.capture();
  const heartbeat = join(REPO_ROOT, "scripts/fleet-heartbeat.sh");
  for (const repo of ["craigoley/remudero", "different-owner/remudero"]) {
    writeFileSync(f.legacy, `instances:\n  core:\n    github_repo: ${repo}\n    state_dir: ${f.state}\n    container_name: remudero-daemon\n`);
    const offset = existsSync(f.session + ".observations") ? f.rows().length : 0;
    writeFileSync(join(f.state, "state/heartbeat-count.txt"), "1\n");
    const callsBefore = f.receipts().length;
    const legacy = f.run(heartbeat, [], { FIXTURE_SAME_NAME: "1" });
    const legacyDocker = f.receipts().slice(callsBefore).filter(c => c.bin === "docker");
    writeFileSync(join(f.state, "state/heartbeat-count.txt"), "1\n");
    const callsAfter = f.receipts().length;
    const qualified = f.run(heartbeat, ["--selected-registry-shadow", f.session], { FIXTURE_SAME_NAME: "1" });
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.equal(qualified.status, legacy.status, qualified.stderr);
    const empty = createHash("sha256").update("").digest("hex");
    const measured = f.rows().slice(offset).filter(r => r.action === "heartbeat" && r.target_digest !== empty);
    assert.equal(measured.length, 2);
    assert.ok(measured.every(r => r.target_instance === "core" && r.target_repo === repo));
    assert.notEqual(measured[0]!.target_digest, measured[1]!.target_digest);
    assert.ok(measured.every(r => r.selected_outcome === "would-refuse" && r.reason === "namespace_unmapped"),
      "owner/name does not certify a host/container mapping");
    assert.deepEqual(f.receipts().slice(callsAfter).filter(c => c.bin === "docker"), legacyDocker,
      "qualification preserves every actual Docker measurement argument");
    assert.equal(readFileSync(f.payload, "utf8").split("mem_remudero-daemon_current_mib=1").length - 1, 2);
    assert.ok(!readFileSync(f.payload, "utf8").includes(f.session));
  }
  writeFileSync(f.legacy, readFileSync(f.legacy, "utf8") +
    `  other:\n    github_repo: another-owner/remudero\n    state_dir: ${f.state}\n    container_name: remudero-daemon\n`);
  const offset = f.rows().length;
  const ambiguous = f.run(heartbeat, ["--selected-registry-shadow", f.session], { FIXTURE_SAME_NAME: "1" });
  assert.equal(ambiguous.status, 0, ambiguous.stderr);
  assert.ok(f.rows().slice(offset).every(r => r.target_instance === undefined && r.target_repo === undefined),
    "two registry rows for one measured name leave its target unknown");
});

test("selected shell revisions invalidate generated child and heartbeat observations: host update launch and measurement", t => {
  const snapshot = registryShellFixture(t), snapshotPin = snapshot.capture();
  const nightly = snapshot.run(join(REPO_ROOT, "deploy/host-update.sh"),
    ["--reclaim-only", "--selected-registry-shadow", snapshot.session], { FIXTURE_MUTATE: "snapshot" });
  assert.equal(nightly.status, 0, nightly.stdout + nightly.stderr);
  assert.ok(snapshot.receipts().some(c => c.bin === "docker" && c.args[0] === "run"
    && c.args.includes("--entrypoint") && c.args.includes("node")), "the real snapshot child launched");
  assert.match(nightly.stdout, /state snapshot.*verified/);
  const snapshotRows = snapshot.rows().filter(r => r.action === "host-update");
  assert.ok(snapshotRows.length >= 3, "startup, child launch and closing measurement each observe");
  assert.notEqual(snapshotRows[0]?.reason, "digest_mismatch", "startup saw the original selected bytes");
  assert.ok(snapshotRows.slice(1).every(r => r.reason === "digest_mismatch"
    && r.selected_outcome === "would-refuse"), "every later boundary sees the revision");
  assert.equal(createHash("sha256").update(readFileSync(snapshot.session)).digest("hex"), snapshotPin);

  const final = registryShellFixture(t), finalPin = final.capture();
  const normal = final.run(join(REPO_ROOT, "deploy/host-update.sh"),
    ["--selected-registry-shadow", final.session], { FIXTURE_MUTATE: "pull" });
  assert.equal(normal.status, 0, normal.stdout + normal.stderr);
  assert.ok(final.receipts().some(c => c.bin === "docker" && c.args[0] === "pull"), "legacy pull actually ran");
  assert.match(normal.stdout, /host-update: AFTER/);
  const finalRows = final.rows().filter(r => r.action === "host-update");
  assert.equal(finalRows.length, 2, "normal run checks startup and final measurement");
  assert.notEqual(finalRows[0]?.reason, "digest_mismatch");
  assert.equal(finalRows[1]?.reason, "digest_mismatch");
  assert.equal(finalRows[1]?.selected_outcome, "would-refuse");
  assert.equal(createHash("sha256").update(readFileSync(final.session)).digest("hex"), finalPin);
});

test("selected shell revisions invalidate generated child and heartbeat observations: host update missing selection", t => {
  for (const [args, mutation, effect] of [
    [["--reclaim-only"], "snapshot-delete", "run"],
    [[], "pull-delete", "pull"],
  ] as const) {
    const f = registryShellFixture(t); f.capture();
    const run = f.run(join(REPO_ROOT, "deploy/host-update.sh"),
      [...args, "--selected-registry-shadow", f.session], { FIXTURE_MUTATE: mutation });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.ok(f.receipts().some(c => c.bin === "docker" && c.args[0] === effect), effect);
    const rows = f.rows().filter(r => r.action === "host-update");
    assert.ok(rows.length >= 2);
    assert.notEqual(rows[0]?.reason, "missing", "startup read the selected file");
    assert.ok(rows.slice(1).every(r => r.reason === "missing"
      && r.selected_state === "unknown" && r.selected_outcome === "would-refuse"),
    `missing selection remains an explicit invalidation at later observations: ${JSON.stringify(rows)}`);
  }
});

test("selected shell revisions invalidate generated child and heartbeat observations: host update recheck deletion falsifiers", t => {
  const source = readFileSync(join(REPO_ROOT, "deploy/host-update.sh"), "utf8");
  const mutantRoot = mkdtempSync(join(tmpdir(), "rmd-host-update-recheck-mutant-"));
  t.after(() => rmSync(mutantRoot, { recursive: true, force: true }));
  const mutantDeploy = join(mutantRoot, "deploy"), script = join(mutantDeploy, "host-update.sh");
  mkdirSync(mutantDeploy);
  for (const name of readdirSync(join(REPO_ROOT, "deploy"))) {
    if (name !== "host-update.sh" && name !== "registry-shadow.sh")
      symlinkSync(join(REPO_ROOT, "deploy", name), join(mutantDeploy, name));
  }
  const shadowSource = readFileSync(join(REPO_ROOT, "deploy/registry-shadow.sh"), "utf8");
  const localShadow = shadowSource.replace(/^registry_shadow_root=.*$/m, `registry_shadow_root='${REPO_ROOT}'`);
  assert.notEqual(localShadow, shadowSource);
  writeFileSync(join(mutantDeploy, "registry-shadow.sh"), localShadow);
  const launchArm = '    registry_shadow_observe host-update "" "" host "$snap_root|$STATE_SNAPSHOT_IMAGE"\n';
  const measureArm = 'registry_shadow_observe host-update "" "" host "$STATE_DIR|$DAEMON_REPO"\nAFTER_DIGEST=';
  for (const [arm, mutation, args, effect, expectedRows] of [
    [launchArm, "snapshot", ["--reclaim-only"], "run", 4],
    [measureArm, "pull", [], "pull", 2],
  ] as const) {
    const f = registryShellFixture(t); f.capture();
    const removed = source.replace(arm, arm === measureArm ? "AFTER_DIGEST=" : "");
    assert.notEqual(removed, source, "the mutant deletes an actual observation call");
    writeFileSync(script, removed, { mode: 0o700 });
    let offset = 0;
    const without = f.run(script, [...args, "--selected-registry-shadow", f.session], { FIXTURE_MUTATE: mutation });
    assert.equal(without.status, 0, without.stdout + without.stderr);
    assert.ok(existsSync(f.session + ".observations"), without.stdout + without.stderr);
    const missingRows = f.rows().slice(offset).filter(r => r.action === "host-update");
    assert.equal(missingRows.length, expectedRows - 1, "deleted arm loses precisely its boundary observation");
    assert.ok(f.receipts().some(c => c.bin === "docker" && c.args[0] === effect), "legacy effect still runs");
    writeFileSync(f.selected, f.text);
    writeFileSync(script, source, { mode: 0o700 });
    offset = f.rows().length;
    const restored = f.run(script, [...args, "--selected-registry-shadow", f.session], { FIXTURE_MUTATE: mutation });
    assert.equal(restored.status, without.status, restored.stdout + restored.stderr);
    const restoredRows = f.rows().slice(offset).filter(r => r.action === "host-update");
    assert.equal(restoredRows.length, expectedRows, "exact restoration recovers the observation");
    assert.ok(restoredRows.slice(1).every(r => r.reason === "digest_mismatch"));
  }
});

test("selected shell revisions invalidate generated child and heartbeat observations: deleted forwarding and pin falsifiers", t => {
  const f = registryShellFixture(t); f.capture();
  assert.equal(f.install().status, 0);
  const launcher = join(f.output, "launcher"), source = readFileSync(launcher, "utf8");
  const withoutForwarding = source.replace(/^    INSTALLER_SHADOW_ARGS=\(.*$/m, "    INSTALLER_SHADOW_ARGS=()");
  assert.notEqual(withoutForwarding, source);
  writeFileSync(launcher, withoutForwarding);
  writeFileSync(join(f.output, "systemd/rmd-fleet.service"), "drifted\n");
  let offset = f.rows().length;
  const dropped = f.run(launcher, [], { FIXTURE_RUNNING: "1" });
  assert.equal(dropped.status, 0, dropped.stdout + dropped.stderr);
  assert.ok(f.receipts().some(c => c.bin === "sudo" && c.args.includes("--install")));
  assert.equal(f.rows().slice(offset).filter(r => r.action === "install").length, 0,
    "deleting real forwarding destroys child evidence while legacy convergence still succeeds");
  writeFileSync(launcher, source);
  writeFileSync(join(f.output, "systemd/rmd-fleet.service"), "drifted again\n");
  offset = f.rows().length;
  const restored = f.run(launcher, [], { FIXTURE_RUNNING: "1" });
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.ok(f.rows().slice(offset).some(r => r.action === "install"), "exact restoration restores child evidence");
  const wrongPin = source.replace(/^registry_shadow_pin=.*$/m, `registry_shadow_pin=${"0".repeat(64)}`);
  assert.notEqual(wrongPin, source);
  writeFileSync(launcher, wrongPin); offset = f.rows().length;
  const rebound = f.run(launcher, ["--boot"]);
  assert.equal(rebound.status, 0, rebound.stderr);
  const reboundRows = f.rows().slice(offset).filter(r => r.action === "launcher");
  assert.ok(reboundRows.length > 0 && reboundRows.every(r => r.reason === "session_changed"));
  writeFileSync(launcher, source); offset = f.rows().length;
  const pinned = f.run(launcher, ["--boot"]);
  assert.equal(pinned.status, 0, pinned.stderr);
  const rows = f.rows().slice(offset).filter(r => r.action === "launcher");
  assert.ok(rows.length > 0 && rows.every(r => r.reason !== "session_changed"));
  assert.equal(readFileSync(launcher, "utf8"), source);
});

test("selected shell revisions invalidate generated child and heartbeat observations: real reader recheck falsifier", t => {
  const f = registryShellFixture(t), pin = f.capture();
  const source = readFileSync(join(REPO_ROOT, "src/selected-registry-shadow-main.ts"), "utf8");
  const mutant = source.replace("readSelectedInstanceRegistry({ ...session.input, signal })",
    "readSelectedInstanceRegistry({ ...session.input, expectedDigest: undefined, signal })");
  assert.notEqual(mutant, source);
  const entry = join(f.root, "observer.ts");
  symlinkSync(join(REPO_ROOT, "src/lib"), join(f.root, "lib"));
  writeFileSync(join(f.root, "package.json"), '{"type":"module"}\n');
  writeFileSync(f.selected, f.text + "# revised\n");
  const args = ["--shadow", "--session", f.session, "--pin", pin, "--consumer", "heartbeat",
    "--instance", "core", "--repository", "craigoley/remudero", "--namespace", "host"];
  const run = (text: string) => {
    writeFileSync(entry, text);
    const r = spawnSync(process.execPath, ["--import", join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs"), entry, ...args],
      { env: f.env, encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    return f.rows().at(-1)!;
  };
  assert.equal(run(source).reason, "digest_mismatch");
  assert.equal(run(mutant).selected_outcome, "would-observe", "removing the pinned digest admits revised bytes");
  assert.equal(run(source).reason, "digest_mismatch", "exact restoration refuses the revision again");
});

test("selected shell qualification does not disclose private inputs", async t => {
  const f = registryShellFixture(t);
  f.capture();
  // Also cover Docker's name-only -e forwarding: a trusted host environment may
  // contain the private input, but only explicitly admitted values reach workers.
  f.env.RMD_INSTANCE_REGISTRY = f.selected;
  assert.equal(f.install().status, 0);
  const launcher = f.run(join(f.output, "launcher"), ["--boot"]);
  assert.equal(launcher.status, 0, launcher.stderr);
  const beat = f.run(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), ["--selected-registry-shadow", f.session]);
  assert.equal(beat.status, 0, beat.stderr);
  const publicBytes = readFileSync(f.payload, "utf8");
  assert.match(publicBytes, /beat_host=fixture-host/);
  const workerCalls = f.receipts().filter(c => c.bin === "docker" && ["run", "exec"].includes(c.args[0]!));
  assert.ok(workerCalls.some(c => c.args[0] === "run"), "a real worker launch is the positive control");
  const workerInputs = workerCalls.map(({ bin, args, workerEnv }) => ({ bin, args, workerEnv }));
  assert.ok(workerCalls.some(c => c.workerEnv?.NODE_OPTIONS), "name/value environment transport was actually captured");
  for (const bytes of [publicBytes, JSON.stringify(workerInputs), launcher.stdout + launcher.stderr + beat.stdout + beat.stderr,
    JSON.stringify(f.rows())]) {
    for (const secret of [f.selected, f.session, "private-material-sentinel", f.text.trim()]) assert.ok(!bytes.includes(secret), secret);
  }
  assert.ok(f.rows().every(r => r.publication_permission === "not-granted"));
  assert.ok(!publicBytes.includes("binding_digest="), "a digest grants no public publication field");
});

test("selected shell qualification does not disclose private inputs: a session inside a worker-mounted root is never written", t => {
  const f = registryShellFixture(t);
  const installer = join(REPO_ROOT, "deploy/install-host-units.sh");
  const legacy = f.install(false);
  assert.equal(legacy.status, 0, legacy.stderr);
  // The state root and an explicit credential directory (both mounted by the generated launcher), and a HOME default
  // a consumer mounts when its variable is unset: an owned 0700 directory inside any is still readable by workers.
  for (const mounted of [f.state, f.env.RMD_CLAUDE_DIR!, join(f.env.HOME!, ".config/remudero-container"), f.env.RMD_SCRATCH_ROOT!]) {
    const dir = join(mounted, "shadow-private");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const session = join(dir, "session.json");
    const qualified = f.run(installer, ["--install", "--selected-registry-shadow", session]);
    assert.equal(qualified.status, legacy.status, qualified.stdout + qualified.stderr);
    assert.match(qualified.stderr, /instance_registry\.shell_shadow_unrecorded/);
    assert.equal(existsSync(session), false, `${mounted}: the capture writes no private session inside a worker mount`);
    assert.equal(existsSync(session + ".observations"), false, `${mounted}: and no observation sink`);
    assert.ok(!qualified.stderr.includes(session) && !qualified.stderr.includes(f.selected));
  }
  // Positive control: the same capture outside every mounted root is written.
  const outside = f.run(installer, ["--install", "--selected-registry-shadow", f.session]);
  assert.equal(outside.status, 0, outside.stderr);
  assert.equal(existsSync(f.session), true, "a session outside every worker mount is captured");
  assert.ok(f.rows().some(row => row.action === "install"));
});

test("selected shell qualification does not disclose private inputs: registry-derived mounts precede capture", t => {
  const f = registryShellFixture(t);
  const roots = [f.state, f.env.RMD_CLAUDE_DIR!, f.env.RMD_CODEX_DIR!, f.env.RMD_CONTAINER_CONFIG_DIR!,
    join(f.root, "credential-owner"), join(f.root, "codex-session-store")];
  for (const root of roots) mkdirSync(root, { recursive: true });
  writeFileSync(join(roots[4]!, ".credentials.json"), "fixture credential\n");
  writeFileSync(join(f.state, "codex-sessions.ready"), roots[5]! + "\n");
  const fields = {
    repo: "remudero", github_repo: "craigoley/remudero", mode: "shadow", state_dir: roots[0],
    container_name: "remudero-daemon", service_user: "fixture", image: "fixture.azurecr.io/remudero:latest",
    max_old_space_mb: "8192", service_name: "rmd-fleet.service", watchdog_service_name: "rmd-fleet-watchdog.service",
    watchdog_timer_name: "rmd-fleet-watchdog.timer", launcher_path: join(f.output, "launcher"),
    revival_log: join(f.output, "revivals.log"), gh_app_id: "123", gh_app_installation_id: "456",
    gh_app_private_key_path: "/home/node/.claude/fixture.pem", claude_dir: roots[1], codex_dir: roots[2],
    container_config_dir: roots[3],
  };
  writeFileSync(f.legacy, "instances:\n  core:\n" + Object.entries(fields).map(([key, value]) =>
    `    ${key}: ${value}\n`).join("") + `  owner:\n    primary: true\n    claude_dir: ${roots[4]}\n`);
  for (const key of ["RMD_STATE_DIR", "RMD_CLAUDE_DIR", "RMD_CODEX_DIR", "RMD_CONTAINER_CONFIG_DIR"])
    delete f.env[key];
  const installer = join(REPO_ROOT, "deploy/install-host-units.sh"), launcher = join(f.output, "launcher");
  const install = (session?: string, pin?: string) => f.run(installer, ["--install", "--instance", "core",
    ...(session ? ["--selected-registry-shadow", session] : []), ...(pin ? ["--selected-registry-pin", pin] : [])]);
  assert.equal(install().status, 0);
  const legacy = f.run(launcher, ["--boot"]);
  assert.equal(legacy.status, 0, legacy.stdout + legacy.stderr);
  const legacyLaunch = f.receipts().filter(c => c.bin === "docker" && c.args[0] === "run" && c.args.includes("-d")).at(-1);
  assert.ok(legacyLaunch, "the no-option launcher starts the controlled instance");
  for (const root of roots) {
    const dir = join(root, "registry-private");
    mkdirSync(dir, { mode: 0o700 });
    const session = join(dir, "session.json");
    const qualified = install(session);
    assert.equal(qualified.status, 0, qualified.stdout + qualified.stderr);
    assert.equal(existsSync(session), false, `${root}: capture must not leave private input in a registry mount`);
    assert.match(qualified.stderr, /instance_registry\.shell_shadow_unrecorded/);
    const launched = f.run(launcher, ["--boot"]);
    assert.equal(launched.status, legacy.status, launched.stdout + launched.stderr);
    assert.equal(existsSync(session), false, `${root}: independent children must not recapture in a registry mount`);
    assert.equal(existsSync(session + ".observations"), false);
    const daemon = f.receipts().filter(c => c.bin === "docker" && c.args[0] === "run" && c.args.includes("-d")).at(-1);
    assert.ok(daemon && mountSources(daemon.args).some(source => within(source, root)),
      `${root}: positive control, the generated launcher really mounts this registry source`);
    assert.deepEqual(daemon.args, legacyLaunch.args, "qualification preserves the actual launch including sessions binds");
    // A session captured by an older caller must also be refused by the later launcher itself.
    const pin = f.cli(["--shadow", "--capture", "--session", session, "--registry", f.selected],
      { RMD_INSTANCE_REGISTRY: undefined });
    const saved = readFileSync(session, "utf8");
    assert.equal(install(session, pin).status, 0);
    assert.equal(existsSync(session + ".observations"), false, `${root}: the pinned installer rechecks resolved sources`);
    assert.equal(f.run(launcher, ["--boot"]).status, legacy.status);
    assert.equal(readFileSync(session, "utf8"), saved, "observation never rewrites the private session");
    assert.equal(existsSync(session + ".observations"), false, `${root}: the rendered launcher rechecks its own sources`);
  }
  assert.equal(install(f.session).status, 0);
  assert.ok(existsSync(f.session), "the identical reader captures outside the resolved mounts");
  assert.equal(f.run(launcher, ["--boot"]).status, 0);
  assert.ok(f.rows().some(row => row.action === "launcher"));
  const olderLibrary = join(f.root, "older-registry-shadow.sh"), olderLauncher = join(f.root, "older-library-launcher");
  writeFileSync(olderLibrary, '. "$FIXTURE_SHADOW_LIB"\nunset -f registry_shadow_codex_mount_root\n');
  writeFileSync(olderLauncher, readFileSync(launcher, "utf8").replaceAll(join(REPO_ROOT, "deploy/registry-shadow.sh"), olderLibrary));
  const before = readFileSync(f.session + ".observations", "utf8");
  const older = f.run(olderLauncher, ["--boot"], { FIXTURE_SHADOW_LIB: join(REPO_ROOT, "deploy/registry-shadow.sh") });
  assert.equal(older.status, 0, older.stdout + older.stderr);
  assert.match(older.stderr, /instance_registry\.shell_shadow_unrecorded/);
  const olderLaunch = f.receipts().filter(c => c.bin === "docker" && c.args[0] === "run" && c.args.includes("-d")).at(-1);
  assert.deepEqual(olderLaunch?.args, legacyLaunch.args, "the unavailable-reader arm preserves the actual launch");
  assert.equal(readFileSync(f.session + ".observations", "utf8"), before,
    "a library without the maintained mount reader leaves qualification unknown and the launch unchanged");
  // An incomplete checkout cannot determine that later launcher's sessions bind, so it records nothing.
  const checkout = join(f.root, "incomplete-checkout"), deploy = join(checkout, "deploy");
  mkdirSync(deploy, { recursive: true });
  for (const name of readdirSync(join(REPO_ROOT, "deploy"))) {
    if (name !== "codex-sessions-mount.sh") symlinkSync(join(REPO_ROOT, "deploy", name), join(deploy, name));
  }
  for (const name of ["src", "node_modules"]) symlinkSync(join(REPO_ROOT, name), join(checkout, name));
  const unavailable = join(f.root, "unavailable-session.json");
  const incomplete = f.run(join(deploy, "install-host-units.sh"),
    ["--install", "--instance", "core", "--selected-registry-shadow", unavailable]);
  assert.equal(incomplete.status, 0, incomplete.stdout + incomplete.stderr);
  assert.match(incomplete.stderr, /instance_registry\.shell_shadow_unrecorded/);
  assert.equal(existsSync(unavailable), false, "unknown mount sources refuse capture without blocking the install");
});

test("selected shell qualification does not disclose private inputs: the generated launcher's own mounts never hold the session", t => {
  const f = registryShellFixture(t);
  const scratch = f.env.RMD_SCRATCH_ROOT!, mounts = join(f.root, "mounts");
  mkdirSync(scratch);
  writeFileSync(mounts, `/dev/fixture ${scratch} ext4 rw 0 0\n`);
  f.env.RMD_SCRATCH = "on"; f.env.RMD_SCRATCH_MOUNTS_FILE = mounts;
  f.capture();
  assert.equal(f.install().status, 0);
  const launched = f.run(join(f.output, "launcher"), ["--boot"]);
  assert.equal(launched.status, 0, launched.stdout + launched.stderr);
  const daemon = f.receipts().filter(c => c.bin === "docker" && c.args[0] === "run" && c.args.includes("-d")).at(-1);
  assert.ok(daemon, "positive control: the generated launcher's daemon docker run was recorded");
  const sources = mountSources(daemon!.args);
  assert.ok(sources.some(source => within(source, scratch)), "positive control: generated launcher binds the real scratch plan");
  assert.ok(sources.some(source => within(f.state, source) && within(source, f.state)),
    "positive control: the launcher bind-mounts the state root into its UID-1000 workers");
  for (const source of sources) {
    for (const secret of [f.session, f.session + ".observations"]) {
      assert.equal(within(secret, source), false, `${secret} is reachable through mount ${source}`);
    }
  }
  assert.ok(f.rows().some(row => row.action === "launcher"), "positive control: outside every mount, the launcher observes");
  // Every directory this launcher actually mounts refuses a session planted inside it (an older capture's shape).
  const directories = sources.filter(source => existsSync(source) && fs.statSync(source).isDirectory());
  assert.ok(directories.some(source => within(f.state, source)), "the planted sweep reaches the mounted state root");
  for (const source of directories) {
    const dir = join(source, `shadow-private-${createHash("sha256").update(source).digest("hex").slice(0, 8)}`);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const planted = join(dir, "session.json");
    f.cli(["--shadow", "--capture", "--session", planted, "--registry", f.selected], { RMD_INSTANCE_REGISTRY: undefined });
    const install = f.run(join(REPO_ROOT, "deploy/install-host-units.sh"), ["--install", "--selected-registry-shadow", planted]);
    assert.equal(install.status, 0, install.stdout + install.stderr);
    assert.match(install.stderr, /instance_registry\.shell_shadow_unrecorded/, `${source}: the observation is refused`);
    assert.equal(existsSync(planted + ".observations"), false, `${source}: nothing is recorded inside a worker mount`);
  }
});
