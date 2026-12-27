/** W1-T19456: a recycle keeps the scripts a container launched from, and a container whose launch settings main has since changed is replaced. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import * as deployer from "#src/lib/deployer.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const RECYCLE = "deploy/recycle-container.sh";
const SCRIPT = readFileSync(join(REPO_ROOT, RECYCLE), "utf8");
const tempDir = (t: TestContext, name: string): string => {
  const dir = makeTempDir(name);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** Runs the real recycle-container.sh against a stub docker; returns the launch's argv and the folder of scripts it kept. */
function launch(t: TestContext, prepare: (record: string) => void = () => {}) {
  const root = tempDir(t, "launch-label");
  const bin = join(root, "bin"), state = join(root, "state-root");
  for (const dir of [bin, state]) mkdirSync(dir);
  writeFileSync(join(bin, "docker"), String.raw`#!/usr/bin/env bash
if [ "$1" = run ]; then printf '%s\n' "$@" > "$REC/launch"; fi
case "$*" in
  inspect*Mounts*) printf '%s\t%s\ttrue\n' "$RMD_STATE_DIR" /home/node/Remudero "$RMD_CLAUDE_DIR" /home/node/.claude ;;
  inspect*Config.Image*) echo fixture/remudero:old ;;
  inspect*Config.Env*) printf 'PATH=/usr/local/bin\nHOME=/home/node\nGH_TOKEN=fixture-token\n' ;;
  "image inspect"*Config.Env*) printf 'PATH=/usr/local/bin\nHOME=/home/node\n' ;;
  inspect*Image*|"image inspect"*--format*) echo sha256:PULLED ;;
  "container run"*) echo "WORKER-SMOKE PASS fixture" ;;
esac
exit 0
`, { mode: 0o755 });
  writeFileSync(join(bin, "az"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  const record = join(state, "state/launch-settings/fixture-daemon");
  prepare(record);
  writeFileSync(join(root, "cash-key"), "fixture-key\n", { mode: 0o600 });
  const run = spawnSync("bash", [join(REPO_ROOT, RECYCLE)], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000, env: { ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`, REC: root, RMD_STATE_DIR: state, RMD_CLAUDE_DIR: join(root, "claude"),
    RMD_CODEX_DIR: join(root, "absent-codex"), RMD_CONTAINER_CONFIG_DIR: join(root, "absent-config"), RMD_DAEMON_CONTAINER: "fixture-daemon",
    RMD_RECYCLE_FIRST_BOOT: "1", RMD_RECYCLE_SKIP_RECLAIM: "1", RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_POLL_S: "1",
    RMD_RECYCLE_DOCKERENV_PATH: join(root, "absent-dockerenv"), RMD_OPENWEIGHT_API_KEY_PATH: join(root, "cash-key"), RMD_SCRATCH: "off",
    GH_TOKEN: "fixture-token", GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "" } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return { argv: readFileSync(join(root, "launch"), "utf8").split("\n"), record };
}

/** A host whose container launched from today's scripts, and whose install checkout has since moved to what `edit` leaves. */
function host(t: TestContext, edit: (script: string) => string, extra: Record<string, string> = {}) {
  const root = tempDir(t, "launch-drift");
  const install = join(root, "install"), state = join(root, "state-root"), record = join(state, "state/launch-settings/fixture-daemon");
  mkdirSync(join(install, "deploy"), { recursive: true });
  mkdirSync(record, { recursive: true });
  for (const file of deployer.LAUNCH_SETTING_FILES) for (const to of [join(record, basename(file)), join(install, file)]) cpSync(join(REPO_ROOT, file), to);
  writeFileSync(join(record, "id"), "77-88\n");
  const edited = edit(SCRIPT);
  for (const [file, text] of Object.entries({ [RECYCLE]: edited, ...extra })) writeFileSync(join(install, file), text);
  const asked: string[] = [];
  const drift = (label = "77-88"): string[] | undefined =>
    deployer.readLaunchDrift((cmd) => { asked.push(cmd); return `${label}\n`; }, install, state, "fixture-daemon");
  return { drift, edited, state, record, asked };
}

const replaced = (from: string, to: string) => (script: string): string => {
  assert.ok(script.includes(from), `the script still holds ${from}`);
  return script.replace(from, to);
};
const tick = { markerPresent: false, autoMode: false, installHead: "a".repeat(40), originMain: "a".repeat(40), runningHead: "a".repeat(40),
  daemonAlive: true, stopPresent: false, imageDriftOnly: true, imageBakedCommitsBehind: 0, nowMs: 1_798_400_000_000 };

test("W1-T19456 criterion 1: a recycle keeps the scripts it launched from and labels the container with their id", (t) => {
  const { argv, record } = launch(t);
  const label = argv[argv.indexOf("--label") + 1];
  assert.match(label ?? "", /^rmd\.launch=\d+-\d+$/);
  assert.ok(argv.indexOf("--label") < argv.indexOf("./bin/rmd"), "a docker option, before the image and its command");
  assert.equal(`rmd.launch=${readFileSync(join(record, "id"), "utf8").trim()}`, label);
  assert.deepEqual(readdirSync(record).sort(), ["id", ...deployer.LAUNCH_SETTING_FILES.map((file) => basename(file))].sort());
  const readBack = deployer.readLaunchDrift(() => `${label?.slice("rmd.launch=".length)}\n`, REPO_ROOT, join(record, "../../.."), "fixture-daemon");
  assert.deepEqual(readBack, [], "the copy is what the checkout holds, so the new container has no drift");

  const unwritable = launch(t, (path) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "not a folder\n"); });
  assert.ok(!unwritable.argv.includes("--label"), "with no copy there is no label, and the launch goes on");
});

test("W1-T19456 criterion 2: a container launched with other settings is replaced, and the setting is named", (t) => {
  for (const [why, from, to, named] of [
    ["an environment variable", 'DOCKER_RUN_ARGS+=(-e "RMD_SERVE_API_URL=${SERVE_API_URL}")', 'DOCKER_RUN_ARGS+=(-e "RMD_SERVE_URL=${SERVE_API_URL}")', /\+DOCKER_RUN_ARGS\+=\(-e "RMD_SERVE_URL/],
    ["a value a setting reads", 'SERVE_API_URL="http://', 'SERVE_API_URL="https://', /\+SERVE_API_URL="https/],
    ["the restart policy", "--restart=on-failure:5", "--restart=no", /\+--restart=no/],
    ["a mount", '(-v "${CODEX_DIR}:${CODEX_MOUNT_DEST}")', '(-v "${CODEX_DIR}:${CODEX_MOUNT_DEST}:ro")', /CODEX_MOUNT_DEST\}:ro/],
  ] as const) {
    const launchDrift = host(t, replaced(from, to)).drift();
    assert.match(launchDrift?.join("\n") ?? "", named, why);
    const decision = deployer.decideDeployTrigger({ ...tick, launchDrift });
    assert.equal(decision.deploy, true, why);
    assert.equal(decision.recycle, "create-drift");
    assert.match(decision.reason, /^automatic launch-settings recycle: deploy\/recycle-container\.sh \+/);
  }
  const names = readFileSync(join(REPO_ROOT, "deploy/runtime-env-vars.sh"), "utf8");
  const added = host(t, (script) => script, { "deploy/runtime-env-vars.sh": `${names}\n# a comment\nRMD_NEW_NAME\n` }).drift();
  assert.deepEqual(added, ["deploy/runtime-env-vars.sh +RMD_NEW_NAME"], "a helper script counts");
  assert.match(deployer.decideDeployTrigger({ ...tick, stopPresent: true, launchDrift: added! }).reason, /^launch settings drift .*STOP is set/);
  assert.equal(deployer.decideDeployTrigger({ ...tick, launchDrift: added!, lastFailedAtMs: tick.nowMs - 60_000 }).deploy, false, "a recent failure holds it");
});

test("W1-T19456 criterion 3: a change to comments, messages or drain logic replaces nothing", (t) => {
  const { drift, edited } = host(t, (script) => replaced('  echo "recycle-container: docker stop ${CONTAINER_NAME}"', '  echo "stopping ${CONTAINER_NAME}"\n  sleep 0')(
    replaced("DOCKER_RUN_ARGS=(\n", "# another comment\nDOCKER_RUN_ARGS=(\n")(script)));
  assert.notEqual(edited, SCRIPT);
  assert.deepEqual(drift(), []);
  assert.match(deployer.decideDeployTrigger({ ...tick, launchDrift: [] }).reason, /up-to-date/);
});

test("W1-T19456 criterion 4: a container with no record, or one that cannot be read, is not replaced", (t) => {
  const changed = host(t, replaced("--restart=on-failure:5", "--restart=no"));
  assert.equal(changed.drift()?.length, 2, "the control: a readable record finds the change");
  for (const label of ["<no value>", "", "77-89"]) assert.equal(changed.drift(label), undefined, `label ${JSON.stringify(label)}`);
  writeFileSync(join(changed.record, "id"), "");
  changed.asked.length = 0;
  assert.equal(changed.drift(), undefined, "no whole copy was kept");
  assert.deepEqual(changed.asked, [], "and docker is not asked");
  assert.equal(host(t, () => "#!/usr/bin/env bash\n").drift(), undefined, "a script with no argument block");
  const { state } = host(t, (script) => script);
  assert.equal(deployer.readLaunchDrift(() => { throw new Error("no such container"); }, REPO_ROOT, state, "fixture-daemon"), undefined);
  assert.equal(deployer.decideDeployTrigger({ ...tick, launchDrift: undefined }).deploy, false);
});

test("W1-T19456 criterion 5: every argument list the launch uses is compared here or by an existing drift check", () => {
  const settings = deployer.launchSettings(SCRIPT) ?? [];
  const lists = [...new Set(settings.join("\n").match(/\b[A-Z_]+_ARGS\b/g))];
  assert.ok(lists.length > 7, `the lists were found: ${lists.join(" ")}`);
  const helpers = deployer.LAUNCH_SETTING_FILES.slice(1).map((file) => readFileSync(join(REPO_ROOT, file), "utf8")).join("\n");
  const ownCheck = new Map([["RESOURCE_POLICY_BUILD_ARGS", "deploy/resource-policy.sh"], ["SCRATCH_ARGS", "deploy/scratch-mounts.sh"]]);
  for (const list of lists) {
    const own = ownCheck.get(list);
    const compared = own ? readFileSync(join(REPO_ROOT, own), "utf8") : `${settings.join("\n")}\n${helpers}`;
    assert.match(compared, new RegExp(`(^|\\s)${list}\\+?=\\(.*\\S`, "m"), `${list} is filled in a compared place`);
  }
});
