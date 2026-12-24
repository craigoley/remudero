/**
 * W1-T18512 — an edited host registry replaces the daemon containers that pin its old digest.
 *
 * On 2026-12-23 one registry row was edited and a restarted daemon failed every start on digest_mismatch; on 2026-12-24 a
 * running one refused every worker. REAL BASH: the installer renders the launcher against a fixture host and one tick runs.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MOUNT = "/home/node/.config/remudero/selected-registry.yaml";
const OLD_TEXT = "version: 1\ninstances:\n";
const NEW_TEXT = `${OLD_TEXT}  # one more row\n`;
const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");

interface Host {
  /** What the container's environment records; undefined = no such variable. */
  recorded?: string;
  /** Where its registry mount points; default is the fixture's registry file. */
  source?: string;
  /** False = the daemon was not told to read the mounted registry. */
  selected?: boolean;
  /** False = the container has exited and `docker ps` does not list it. */
  running?: boolean;
  /** Seconds since the last watchdog recycle; undefined = none. */
  lastRecycleAgoS?: number;
  recycleExit?: number;
}

/** One tick of the rendered launcher on a host whose registry file now holds NEW_TEXT. */
function tick(t: TestContext, host: Host) {
  const root = ownedFixtureDir(t, "registry-edit").dir;
  const state = join(root, "state-root");
  for (const dir of ["bin", "tmp", "state-root/state/inflight", "state-root/daemon-install/deploy", "state-root/remudero/bin"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const executable = (path: string, body: string): void => {
    writeFileSync(join(root, path), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(root, path), 0o755);
  };
  const at = { revivals: join(root, "revivals.log"), recycle: join(root, "recycle.env"), format: join(root, "format"), started: join(root, "started") };
  const registry = join(root, "registry.yaml");
  writeFileSync(registry, NEW_TEXT);
  writeFileSync(at.revivals, "");
  writeFileSync(join(state, "state/ledger.ndjson"), "{}\n");
  if (host.lastRecycleAgoS !== undefined) {
    writeFileSync(join(state, "state/watchdog-recycle-at"), `${Math.floor(Date.now() / 1000) - host.lastRecycleAgoS}\n`);
  }
  const rows = [
    ...(host.recorded === undefined ? [] : [`digest\t${host.recorded}`]),
    ...(host.selected === false ? [] : ["selected\tyes"]),
    `source\t${host.source ?? registry}`,
  ];
  writeFileSync(join(root, "rows"), `${rows.join("\n")}\n`);
  executable("state-root/daemon-install/deploy/recycle-container.sh",
    `env | grep -E '^(RMD_RECYCLE_|RMD_DAEMON_CONTAINER)' > '${at.recycle}'; echo 'fixture recycle'; exit ${host.recycleExit ?? 0}`);
  executable("state-root/remudero/bin/rmd",
    `[ "$1" = progress-watchdog ] && echo '{"state":"PROGRESSING","action":"none","drainWaitS":4321}'; exit 0`);
  executable("bin/docker", [
    'case "$1" in',
    host.running === false ? "  ps) : ;;" : "  ps) echo fixture-container ;;",
    '  inspect) case "$*" in',
    `    *RMD_INSTANCE_REGISTRY_DIGEST*) printf '%s' "$4" > '${at.format}'; cat '${join(root, "rows")}' ;;`,
    "    *) echo 1 ;;",
    "  esac ;;",
    `  run) echo run > '${at.started}' ;;`,
    "esac",
  ].join("\n"));
  executable("bin/findmnt", "exit 0");
  executable("bin/mountpoint", "exit 0");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("RMD_RECYCLE_") || key === "RMD_SELF_SYNC_DONE") delete env[key];
  Object.assign(env, { PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: join(root, "tmp"), GH_TOKEN: "fixture-token" });
  const launcher = join(root, "launcher.sh");
  const rendered = spawnSync("bash", [join(REPO_ROOT, "deploy/install-host-units.sh"), "--install"], { encoding: "utf8", env: { ...env,
    RMD_STATE_DIR: state, RMD_UNIT_DIR: join(root, "units"), RMD_BIN_DIR: join(root, "unitbin"), RMD_LAUNCHER_PATH: launcher,
    RMD_REVIVAL_LOG: at.revivals, RMD_NODE_MAX_OLD_SPACE_MB: "8192" } });
  assert.equal(rendered.status, 0, rendered.stderr);
  const ran = spawnSync("bash", [launcher], { encoding: "utf8", timeout: 60_000, env });
  const read = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
  return { output: ran.stdout + ran.stderr, revivals: read(at.revivals)!, recycle: read(at.recycle), format: read(at.format), started: read(at.started) };
}

test("W1-T18512 criterion 1: a running daemon that pins an older registry is replaced and the revival log names the edit", (t) => {
  const ran = tick(t, { recorded: digestOf(OLD_TEXT) });
  assert.match(ran.recycle ?? "", /^RMD_RECYCLE_CALLER=watchdog:registry edit$/m, `recycle-container.sh ran\n${ran.output}`);
  assert.match(ran.recycle ?? "", /^RMD_DAEMON_CONTAINER=\S+$/m);
  assert.match(ran.revivals, /^\S+Z watchdog-recycle result=ok rc=0 cause=registry-edit reason=replaced$/m);
  assert.equal(ran.revivals.split("\n").filter((line) => line.includes("watchdog-recycle")).length, 1);
  assert.ok((ran.format ?? "").includes(`"RMD_SELECTED_INSTANCE_REGISTRY=${MOUNT}"`), "the daemon must read this mount");
  assert.ok((ran.format ?? "").includes(`eq .Destination "${MOUNT}"`));
  assert.doesNotMatch(ran.format ?? "", /\{\{(?:json )?\.Config\.Env\}\}|\{\{\.\}\}/, "no other environment value is printed");
});

test("W1-T18512 criterion 2: a daemon that already died on digest_mismatch is replaced on the next tick, not revived without its registry", (t) => {
  const ran = tick(t, { recorded: digestOf(OLD_TEXT), running: false });
  assert.match(ran.recycle ?? "", /^RMD_RECYCLE_CALLER=watchdog:registry edit$/m, ran.output);
  assert.equal(ran.started, undefined, "the revive arm started no container");
  assert.match(ran.revivals, / watchdog-recycle result=ok rc=0 cause=registry-edit /);
  assert.doesNotMatch(ran.revivals, / revive boot=/);
});

test("W1-T18512 criterion 3: an unreadable file, no recorded digest, an unread mount or an equal digest starts no recycle", (t) => {
  const quiet: Record<string, Host> = {
    "equal digest": { recorded: digestOf(NEW_TEXT) },
    "no recorded digest": {},
    "a digest that is no digest": { recorded: "unknown" },
    "a file that is gone": { recorded: digestOf(OLD_TEXT), source: "/nonexistent/registry.yaml" },
    "a mount that is no file": { recorded: digestOf(OLD_TEXT), source: "/" },
    "a daemon that does not read the mount": { recorded: digestOf(OLD_TEXT), selected: false },
  };
  for (const [name, host] of Object.entries(quiet)) {
    const ran = tick(t, host);
    assert.notEqual(ran.format, undefined, `${name}: the tick asked for the digest\n${ran.output}`);
    assert.equal(ran.recycle, undefined, `${name}\n${ran.output}`);
    assert.doesNotMatch(ran.revivals, /watchdog-recycle/, name);
  }
});

test("W1-T18512 criterion 4: the registry rung keeps the recycle gap and passes the drain wait of every watchdog recycle", (t) => {
  const early = tick(t, { recorded: digestOf(OLD_TEXT), lastRecycleAgoS: 60 });
  assert.equal(early.recycle, undefined, early.output);
  assert.match(early.output, /registry edit -- a recycle ran \d+s ago; at most one per 1800s/);

  const later = tick(t, { recorded: digestOf(OLD_TEXT), lastRecycleAgoS: 1_900, recycleExit: 1 });
  assert.match(later.recycle ?? "", /^RMD_RECYCLE_WAIT_S=4321$/m, later.output);
  assert.match(later.recycle ?? "", /^RMD_RECYCLE_HANDOVER=1$/m);
  assert.match(later.revivals, / watchdog-recycle result=refused rc=1 cause=registry-edit reason=fixture recycle\s*$/m, "a refusal is logged with its reason");
});
