import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const nowIso = "2026-10-28T04:20:00.000Z";
const consent = JSON.stringify({ version: "field-trials-consent-v1",
  repos: [{ repo: "o/r", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-test" }] });

type Placement = "owner-only" | "group-readable" | "symlink" | "absent" | "override";

function writeConsent(path: string, mode: number) {
  const previous = process.umask(0o022);
  try { writeFileSync(path, consent, { mode }); }
  finally { process.umask(previous); }
}

/** One full refresh pass through the real script with a fake docker that runs the real command. */
function pass(placement: Placement, credentialsUnavailable = false, cashKey?: string) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-consent-refresh-"));
  const stateDir = join(dir, "core", "state"), outDir = join(stateDir, "field-trials"), bin = join(dir, "bin");
  mkdirSync(outDir, { recursive: true }); mkdirSync(bin);
  writeFileSync(join(bin, "flock"), '#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = -n ] && [ "$2" = 9 ]\n', { mode: 0o700 });
  writeFileSync(join(bin, "stat"), `#!/bin/sh
[ "$#" = 3 ] && [ "$1" = -c ] && [ "$2" = %a ] || exit 2
exec ${JSON.stringify(process.execPath)} -p '(require("node:fs").statSync(process.argv[1]).mode & 0o7777).toString(8)' "$3"
`, { mode: 0o700 });
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  writeFileSync(join(outDir, "case-files-latest.json"), "[]");
  for (const name of ["site", "console"]) {
    mkdirSync(join(dir, name, "state"), { recursive: true });
    writeFileSync(join(dir, name, "state", "ledger.ndjson"), "");
  }
  const registry = join(dir, "instances.yaml");
  writeFileSync(registry, ["core", "site", "console"].map(name => `  ${name}:\n    state_dir: ${join(dir, name)}\n`).join(""));
  const target = join(outDir, "field-trials-consent-v1.json");
  const elsewhere = join(dir, "owner-grant.json");
  if (placement === "owner-only") writeConsent(target, 0o600);
  if (placement === "group-readable") writeConsent(target, 0o640);
  if (placement === "symlink") { writeConsent(elsewhere, 0o600); symlinkSync(elsewhere, target); }
  if (placement === "override") writeConsent(elsewhere, 0o600);
  const driver = join(dir, "driver.mjs");
  const flowUrl = pathToFileURL(join(REPO_ROOT, "src/lib/field-trials-flow.ts")).href;
  writeFileSync(driver, `import { fieldTrialsCommand, buildFieldTrialsFlowSnapshot } from ${JSON.stringify(flowUrl)};
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.TEST_SNAPSHOT_KEY, JSON.stringify(process.env.RMD_OPENWEIGHT_API_KEY ?? null));
// Credential delivery is recorded above; the offline flow must not use the synthetic key.
process.env.RMD_OPENWEIGHT_API_KEY = '';
const args = process.argv.slice(2);
const refresh = args.flatMap((arg, i) => arg.startsWith('--refresh-') ? [arg, ...(arg === '--refresh-record-only' ? [] : [args[i+1]])] : []);
const consent = args.includes('--consent') ? ['--consent', process.env.TEST_CONSENT_SRC] : [];
process.exitCode = await fieldTrialsCommand(['--offline', '--source', 'core=o/r', '--ledger', 'core='+process.env.TEST_STATE,
  '--out-dir', process.env.TEST_OUT, '--case-files', process.env.TEST_OUT+'/case-files-latest.json', ...consent, ...refresh],
  buildFieldTrialsFlowSnapshot, { nowIso: ${JSON.stringify(nowIso)}, resolveConfig: () => ({ root: process.env.TEST_ROOT }) });
`);
  writeFileSync(join(bin, "docker"), `#!/bin/bash
if [[ "$1" == inspect ]]; then echo test-image; exit 0; fi
if [[ "$1" == exec && "$6" == code-copy ]]; then
  # The script's own command, in the daemon's environment. There is no installation here, so the copy fails.
  unset RMD_OPENWEIGHT_API_KEY
  if [[ "\${TEST_DAEMON_CASH_KEY+x}" == x ]]; then export RMD_OPENWEIGHT_API_KEY="$TEST_DAEMON_CASH_KEY"; fi
  exec "$3" "$4" "$5" "$6" "$TEST_ROOT/absent-install" "$TEST_ROOT/absent-copy"
fi
if [[ "$1" == exec && "$*" == *printenv* ]]; then
  if [[ "$TEST_NO_CREDENTIALS" == 1 ]]; then exit 1; fi
  echo test-credential; exit 0
fi
printf '%s\\n' "$*" >> "$TEST_CALLS"
case "$*" in *private-routing-daily-review.mjs*|*private-field-trials-case-files.mjs*) exit 0;; esac
prev=""
# Like docker, a container gets a variable of the caller only when --env names it.
if [[ "$1" == run ]]; then
  # The fake stays active in this shell while ps observes its real argument list.
  ps -ww -o args= -p "$$" > "$TEST_ROOT/docker-argv" || exit 1
  printf '%s' "\${RMD_OPENWEIGHT_API_KEY+x}" > "$TEST_ROOT/docker-key-present"
  caller_key="$RMD_OPENWEIGHT_API_KEY"
  unset RMD_OPENWEIGHT_API_KEY
fi
for arg in "$@"; do
  if [[ "$prev" == --env && "$arg" == RMD_OPENWEIGHT_API_KEY ]]; then export RMD_OPENWEIGHT_API_KEY="$caller_key"; fi
  if [[ "$arg" == *dst=/field-trials/consent.json* ]]; then src="\${arg#*src=}"; mounted="\${src%%,*}"; fi
  if [[ "$prev" == --consent ]]; then consent="$arg"; fi
  prev="$arg"
done
# The container sees the daemon's state volume at /home/node/Remudero/state and a bind mount at its dst.
case "\${consent:-}" in
  /home/node/Remudero/state/*) export TEST_CONSENT_SRC="$TEST_STATE/\${consent#/home/node/Remudero/state/}";;
  /field-trials/consent.json) export TEST_CONSENT_SRC="\${mounted:-/missing-mount}";;
esac
while [[ $# -gt 0 && "$1" != field-trials ]]; do shift; done
shift
exec "$TEST_NODE" --import tsx "$TEST_DRIVER" "$@"
`); chmodSync(join(bin, "docker"), 0o700);
  const result = spawnSync("bash", [join(REPO_ROOT, "deploy/field-trials-refresh.sh")], { cwd: REPO_ROOT, encoding: "utf8",
    env: { ...process.env, NODE_V8_COVERAGE: "", PATH: `${bin}:${process.env.PATH}`, RMD_INSTANCE_REGISTRY: registry,
      RMD_FIELD_TRIALS_CASE_FILES: "", RMD_FIELD_TRIALS_CONSENT: placement === "override" ? elsewhere : "",
      TEST_NODE: process.execPath, TEST_DRIVER: driver, TEST_ROOT: dir, TEST_STATE: stateDir, TEST_OUT: outDir,
      RMD_OPENWEIGHT_API_KEY: "host-key-must-not-be-used", TEST_DAEMON_CASH_KEY: cashKey,
      TEST_SNAPSHOT_KEY: join(dir, "snapshot-key.json"),
      TEST_CALLS: join(dir, "calls"), TEST_NO_CREDENTIALS: credentialsUnavailable ? "1" : "0" } });
  const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
  const rows = readFileSync(join(stateDir, "ledger.ndjson"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const mode = placement === "group-readable" ? statSync(target).mode & 0o777 : null;
  const snapshotKey = JSON.parse(readFileSync(join(dir, "snapshot-key.json"), "utf8"));
  const liveDockerArgs = credentialsUnavailable ? "" : readFileSync(join(dir, "docker-argv"), "utf8");
  const dockerKeyPresent = !credentialsUnavailable && readFileSync(join(dir, "docker-key-present"), "utf8") === "x";
  rmSync(dir, { recursive: true, force: true });
  return { result, calls, rows, mode, target, elsewhere, snapshotKey, liveDockerArgs, dockerKeyPresent };
}

test("W1-T19988 criterion 1: live docker argv contains only the cash-key name", () => {
  const cashKey = "daemon-cash-key+/= with spaces";
  const run = pass("absent", false, cashKey);
  assert.equal(run.result.status, 0, run.result.stderr);
  assert.match(run.liveDockerArgs, /--env RMD_OPENWEIGHT_API_KEY /,
    "live docker process arguments contain the environment name but not the cash key value");
  assert.ok(!run.liveDockerArgs.includes(cashKey) && !run.liveDockerArgs.includes("host-key-must-not-be-used"));
  assert.equal(run.snapshotKey, cashKey);
});

test("W1-T19831 criterion 1: the snapshot container receives the cash key from the daemon / W1-T19988 criterion 3: the snapshot child receives the daemon key, not the host key", () => {
  const cashKey = "daemon-cash-key+/= with spaces";
  const run = pass("absent", false, cashKey);
  assert.equal(run.result.status, 0, run.result.stderr);
  assert.equal(run.snapshotKey, cashKey, "the snapshot process receives the daemon's value, not the host's");
  assert.ok(run.calls.some(call => call.startsWith("run ") && call.includes("--source core=")), "the snapshot uses its own container");
  assert.ok(!run.result.stdout.includes(cashKey) && !run.result.stderr.includes(cashKey), "the key stays out of refresh output");
  assert.match(run.result.stdout, /no copy of the code, .*absent-install/, "the failed copy's own answer is still printed");
  assert.ok(run.calls.every(call => !call.includes(cashKey)), "the key stays out of docker's arguments");
});

test("W1-T19988 criterion 4: an absent or empty daemon key is not forwarded", () => {
  for (const cashKey of [undefined, ""]) {
    const run = pass("absent", false, cashKey);
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.doesNotMatch(run.liveDockerArgs, /RMD_OPENWEIGHT_API_KEY/);
    assert.equal(run.dockerKeyPresent, false, "the Docker client has no cash key variable");
    assert.equal(run.snapshotKey, null, "the snapshot has no cash key variable");
    assert.equal(run.rows.filter(row => row.step === "field-trials.refresh").length, 1);
  }
});

test("W1-T10832: the refresh passes the private consent file only when it is owner-only", () => {
  for (const placement of ["owner-only", "override", "group-readable", "symlink", "absent"] as const) {
    const run = pass(placement);
    assert.equal(run.result.status, 0, `${placement}: ${run.result.stderr}`);
    const snapshot = run.calls.find(call => call.includes(" field-trials ") && call.includes("--source core="));
    assert.ok(snapshot, `${placement}: the snapshot step ran`);
    assert.ok(run.calls.some(call => call.includes("private-routing-daily-review.mjs")), `${placement}: routing review ran`);
    assert.ok(run.calls.some(call => call.includes("private-field-trials-case-files.mjs")), `${placement}: case files ran`);
    assert.equal(run.rows.filter(row => row.step === "field-trials.refresh").length, 1, `${placement}: one refresh row`);
    const siteImport = run.rows.filter(row => row.step === "field-trials.refresh").map(row => row.siteImport);
    assert.equal(siteImport.length, 1, `${placement}: one site-import outcome`);
    const passed = placement === "owner-only" || placement === "override";
    // The default grant is under the core state, which the daemon's volume already holds; an override is mounted.
    const expected = placement === "override" ? "--consent /field-trials/consent.json"
      : "--consent /home/node/Remudero/state/field-trials/field-trials-consent-v1.json";
    assert.equal(snapshot.includes("--consent "), passed, `${placement}: --consent passed`);
    if (passed) assert.ok(snapshot.includes(expected), `${placement}: ${snapshot}`);
    assert.equal(snapshot.includes(`src=${run.elsewhere},dst=/field-trials/consent.json,readonly`), placement === "override",
      `${placement}: only an override outside the core state is bind-mounted`);
    // The command saw a valid grant only when passed; otherwise the release is withheld for want of one.
    assert.deepEqual({ state: siteImport[0].state, reason: siteImport[0].reason },
      { state: "withheld", reason: passed ? "offline-pass" : "no-consent-receipt" }, placement);
    const refresh = run.rows.find(row => row.step === "field-trials.refresh");
    assert.deepEqual(refresh.siteImport, { state: "withheld", reason: passed ? "offline-pass" : "no-consent-receipt" },
      `${placement}: the field-trials.refresh row carries the outcome`);
    if (!passed && placement !== "absent") assert.match(run.result.stderr, /consent file is not an owner-only regular file/);
    if (placement === "absent") assert.doesNotMatch(run.result.stderr, /consent/);
    if (placement === "group-readable") assert.equal(run.mode, 0o640, "the hardening sweep never rewrites the owner's grant");
  }
});

test("W1-T10832: the offline fallback refresh reads the core consent file from the daemon volume", () => {
  const run = pass("owner-only", true);
  assert.equal(run.result.status, 1, "missing App credentials fail the overall pass after recording the snapshot");
  const snapshot = run.calls.find(call => call.includes(" field-trials ") && call.includes("--offline"));
  assert.ok(snapshot, "the offline snapshot still runs");
  assert.ok(snapshot.startsWith("exec "), "inside the daemon itself, which already holds the core state");
  assert.ok(snapshot.includes("--consent /home/node/Remudero/state/field-trials/field-trials-consent-v1.json"),
    "the core grant is passed at its in-container path");
  assert.equal(run.rows.filter(row => row.step === "field-trials.refresh").length, 1);
  const outcome = run.rows.find(row => row.step === "field-trials.refresh").siteImport;
  assert.deepEqual({ state: outcome.state, reason: outcome.reason }, { state: "withheld", reason: "offline-pass" });

  const override = pass("override", true);
  const offline = override.calls.find(call => call.includes(" field-trials ") && call.includes("--offline"));
  assert.ok(offline && !offline.includes("--consent"), "an override the daemon cannot see is never named to it");
  assert.match(override.result.stderr, /consent override outside the core state cannot reach the offline fallback/);
  const withheld = override.rows.find(row => row.step === "field-trials.refresh").siteImport;
  assert.deepEqual({ state: withheld.state, reason: withheld.reason }, { state: "withheld", reason: "no-consent-receipt" });
});
