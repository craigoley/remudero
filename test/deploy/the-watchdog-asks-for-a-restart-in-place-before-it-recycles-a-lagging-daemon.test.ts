/** W1-T19450: a lag in deploy logic is first a request to restart in place, and only then a recycle that pauses the fleet. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DAEMON_HEAD = "0".repeat(39) + "1";
const INSTALLER = join(REPO_ROOT, "deploy/install-host-units.sh");
const nowS = (): number => Math.floor(Date.now() / 1000);
const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");

function loadedDeployScripts(script: string): string[] {
  const lines = script.split(/\r?\n/);
  const loaded = new Set<string>();
  for (const line of lines) {
    if (!/(?:^\s*|[;&|]\s*)(?:source|\.)\s+/.test(line)) continue;
    const explicit = line.match(/([A-Za-z0-9_-]+\.sh)/);
    if (explicit) {
      loaded.add(`deploy/${explicit[1]}`);
      continue;
    }
    const variable = line.match(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/);
    assert.ok(variable, `source operand has a statically resolvable file: ${line}`);
    const assignment = lines.find((candidate) => new RegExp(`^\\s*${variable[1]}=`).test(candidate));
    const assignedPath = assignment?.match(/([A-Za-z0-9_-]+\.sh)/);
    assert.ok(assignedPath, `source variable ${variable[1]} is assigned a deploy script`);
    loaded.add(`deploy/${assignedPath[1]}`);
  }
  return [...loaded].sort();
}

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A busy daemon at sha 1 that lacks the deploy logic of the install checkout at sha 2, three hours into its lag. */
function laggingHost(t: TestContext, opts: { launchFileChanged?: boolean; changedLaunchFile?: string; requestFails?: boolean; launcher?: string } = {}) {
  // Only that one path differs between the daemon tree and the install head; the diff sees it only if the watchdog lists it.
  const changedOnly = opts.changedLaunchFile === undefined ? "" : `case " \${*:6} " in *' ${opts.changedLaunchFile} '*) exit 1 ;; esac; `;
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}lag-restart-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state-root"), daemon = join(state, "remudero"), install = join(state, "daemon-install"), stubs = join(root, "stubs");
  const recycled = join(root, "recycled"), requested = join(root, "requested"), revivals = join(root, "revivals"), compared = join(root, "compared"), path = join(root, "launcher");
  for (const dir of [stubs, join(daemon, ".git"), join(daemon, "bin"), join(daemon, "src"), join(install, ".git"), join(install, "deploy"),
    join(state, "state", "inflight"), join(state, "worktrees")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(daemon, "src", "run-task.ts"), "export {};\n");
  executable(join(daemon, "bin", "rmd"), `case " $* " in *" --request-restart "*) ${opts.requestFails ? "exit 3" : `echo "$*" >> '${requested}'; echo asked`} ;; esac`);
  const recycle = join(install, "deploy", "recycle-container.sh");
  executable(recycle, `echo ran >> '${recycled}'\nsource "\${SCRIPT_DIR}/scratch-mounts.sh"`);
  if (opts.launcher !== undefined) writeFileSync(recycle, opts.launcher);
  executable(join(stubs, "git"), `if [ "$1" = -C ]; then tree="$2"; shift 2; else tree="$PWD"; fi
case "$1" in
  status|fetch|log|show|rev-list) : ;;
  merge-base|merge) exit 1 ;;
  symbolic-ref) echo main ;;
  rev-parse) if [ "$2" = --show-toplevel ]; then echo "$tree"; elif [ "$tree" = '${daemon}' ]; then printf '%040d\\n' 1; else printf '%040d\\n' 2; fi ;;
  diff) case "$*" in *' -- deploy/recycle-container.sh'*|*' -- deploy/runtime-env-vars.sh '*) printf '%s\\n' "\${@:6}" > '${compared}'; ${changedOnly}exit ${opts.launchFileChanged ? 1 : 0} ;; *--name-only*) : ;; *) exit 1 ;; esac ;;
  *) exit 2 ;;
esac`);
  executable(join(stubs, "docker"), `case "$1" in
  ps) echo healthy-container ;;
  top) echo "PID COMMAND"; echo '7 node /tools/claude --output-format stream-json' ;;
  inspect) echo unknown ;;
  *) exit 1 ;;
esac`);
  const github = ghShim([{ when: "", exit: 1 }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const rendered = spawnSync("bash", [INSTALLER, "--install"], { encoding: "utf8", env: { ...process.env, RMD_STATE_DIR: state,
    RMD_UNIT_DIR: join(root, "units"), RMD_BIN_DIR: join(root, "bin"), RMD_LAUNCHER_PATH: path, RMD_REVIVAL_LOG: revivals, RMD_NODE_MAX_OLD_SPACE_MB: "8192" } });
  assert.equal(rendered.status, 0, rendered.stderr);
  const mark = join(state, "state", "deploy-logic-lag"), since = nowS() - 3 * 3600;
  writeFileSync(mark, `${since} ${DAEMON_HEAD}\n`);
  return {
    since, stateDir: join(state, "state"),
    mark: () => read(mark).trim(), setMark: (text: string) => writeFileSync(mark, `${text}\n`),
    recycles: () => read(recycled).split("\n").filter(Boolean).length,
    compared: () => read(compared).split("\n").filter(Boolean),
    requests: () => read(requested).split("\n").filter(Boolean),
    revivals: () => read(revivals),
    tick: () => {
      const run = spawnSync("bash", [path], { encoding: "utf8", cwd: root, timeout: 30_000, env: { ...process.env, PATH: `${stubs}:${github.dir}:${process.env.PATH}`, RMD_TEST_RECYCLED: recycled } });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      return run.stdout + run.stderr;
    },
  };
}

test("W1-T19450 criterion 1: a lag past its bound asks for one restart in place and runs no recycle", (t) => {
  const host = laggingHost(t);
  assert.match(host.tick(), /deploy-logic lag 108\d\ds at 0+1; restart in place requested, no recycle this tick/);
  assert.deepEqual(host.requests(), [`progress-watchdog --request-restart --state-root ${host.stateDir}`]);
  assert.match(host.mark(), new RegExp(`^${host.since} ${DAEMON_HEAD} asked \\d+$`));
  assert.match(host.revivals(), /watchdog-restart-in-place deploy-logic-lag head=0+1 asked/);

  assert.match(host.tick(), /a restart in place was asked for \d+s ago; a recycle waits 1800s for it/);
  assert.equal(host.requests().length, 1, "the next tick asks no second time");
  assert.equal(host.recycles(), 0);
});

test("W1-T19450 criterion 2: a request the daemon has not answered in time is followed by a recycle", (t) => {
  const host = laggingHost(t);
  host.tick();
  const recordedAsk = host.mark().match(new RegExp(`^${host.since} ${DAEMON_HEAD} asked (\\d+)$`));
  assert.ok(recordedAsk, "the in-place request time is recorded in the lag mark");
  assert.equal(host.recycles(), 0, "the first request does not recycle");

  host.setMark(`${host.since} ${DAEMON_HEAD} asked ${Number(recordedAsk[1]) - 1801}`);
  assert.match(host.tick(), /the daemon never restarted onto it; recycling remudero-daemon/);
  assert.equal(host.recycles(), 1);
  assert.equal(host.requests().length, 1, "the timed-out request is not sent a second time");
  assert.match(host.mark(), / recycled$/);

  {
    // The same timeout when the ask was recorded by an earlier watchdog generation: this tick wrote no request at all.
    const host = laggingHost(t);
    host.setMark(`${host.since} ${DAEMON_HEAD} asked ${nowS() - 1801}`);
    assert.match(host.tick(), /the daemon never restarted onto it; recycling remudero-daemon/);
    assert.equal(host.recycles(), 1);
    assert.deepEqual(host.requests(), [], "the timed-out request is not sent a second time");
    assert.match(host.mark(), / recycled$/);
  }
});

test("W1-T19450 criterion 3: a changed launch file, an unwritten request and an unreadable mark each recycle at once", (t) => {
  for (const [why, opts, flag] of [
    ["a launch file changed", { launchFileChanged: true }, ""],
    ["the request could not be written", { requestFails: true }, ""],
    ["the ask time is unreadable", {}, " asked soon"],
    ["the ask time is in the future", {}, ` asked ${nowS() + 3600}`],
  ] as const) {
    const host = laggingHost(t, opts);
    host.setMark(`${host.since} ${DAEMON_HEAD}${flag}`);
    const output = host.tick();
    assert.equal(host.recycles(), 1, `${why}\n${output}`);
    assert.deepEqual(host.requests(), [], why);
  }

  // An ordinary merge that changes only deploy/runtime-env-vars.sh, which recycle-container.sh loads through a path
  // variable. The launcher keeps the real script's own lines that load it, so the walk meets the shape it meets on a host.
  const realLoad = readFileSync(join(REPO_ROOT, "deploy/recycle-container.sh"), "utf8").split("\n").filter((line) => line.includes("RUNTIME_ENV_VARS_FILE"));
  assert.ok(realLoad.some((line) => /^\s*source\s+"\$\{RUNTIME_ENV_VARS_FILE\}"/.test(line)), "recycle-container.sh loads runtime-env-vars.sh through RUNTIME_ENV_VARS_FILE");
  for (const [why, load] of [
    ["runtime-env-vars.sh, as recycle-container.sh loads it", `${realLoad.join("\n")}\nfi`],
    ["a helper loaded after then", 'HELPER="${SCRIPT_DIR}/runtime-env-vars.sh"\nif [ -f "${HELPER}" ]; then source "${HELPER}"; fi'],
    ["a helper loaded inside braces", '[ -f "${SCRIPT_DIR}/runtime-env-vars.sh" ] && { . "${SCRIPT_DIR}/runtime-env-vars.sh"; }'],
  ] as const) {
    const host = laggingHost(t, { changedLaunchFile: "deploy/runtime-env-vars.sh", launcher: `#!/usr/bin/env bash\necho ran >> "$RMD_TEST_RECYCLED"\n${load}\nexit 0\n` });
    const output = host.tick();
    assert.ok(host.compared().includes("deploy/runtime-env-vars.sh"), `${why}: the watchdog diffs it\n${host.compared().join(" ")}`);
    assert.equal(host.recycles(), 1, `${why}: a changed launch file recycles at once\n${output}`);
    assert.deepEqual(host.requests(), [], `${why}: no restart in place is asked for`);
    assert.match(host.mark(), / recycled$/);
  }
});

test("W1-T19450 criterion 4: the launch files are recycle-container.sh and every script it loads", (t) => {
  const recycle = readFileSync(join(REPO_ROOT, "deploy/recycle-container.sh"), "utf8");
  const expected = loadedDeployScripts(recycle);
  assert.ok(expected.includes("deploy/resource-policy.sh") && expected.length > 5, "the scripts it loads were found");

  const indirectLoad = '\nLATE_HELPER="${SCRIPT_DIR}/late-loaded-helper.sh"\nsource "${LATE_HELPER}"\n';
  const host = laggingHost(t, { launcher: recycle + indirectLoad });
  host.tick();
  assert.equal(host.requests().length, 1);
  assert.deepEqual(host.compared(), ["deploy/recycle-container.sh", ...[...expected, "deploy/late-loaded-helper.sh"].sort()]);
  // Named by hand, not re-derived: the helpers recycle-container.sh loads only through a path variable.
  for (const helper of ["deploy/runtime-env-vars.sh", "deploy/claude-directory.sh", "deploy/registry-shadow.sh"]) {
    assert.ok(existsSync(join(REPO_ROOT, helper)), `${helper} is a real launch helper`);
    assert.ok(host.compared().includes(helper), `the watchdog checks ${helper}, which recycle-container.sh loads through a variable`);
  }

  const unreadable = laggingHost(t, { launcher: "#!/usr/bin/env bash\necho ran >> \"$RMD_TEST_RECYCLED\"\n" });
  unreadable.tick();
  assert.deepEqual(unreadable.requests(), [], "a launch script whose loads cannot be read is a doubt, so the tick asks for no restart in place");
  assert.equal(unreadable.recycles(), 1);
});
