// 2026-12-27: a failed serve replace was due again at 01:07Z. The nine watchdog ticks from 01:12Z to 01:52Z each ended at
// "deploy code -- active workers; deferring", before deploy-run, and only deploy-run asked about serve. So none asked.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { main } from "#test/helpers/run-task-test.js";

const DAEMON_HEAD = `${"0".repeat(39)}1`;
const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
const temp = (t: TestContext, name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** The rendered launcher over a daemon with a worker running, whose tree does or does not carry the newest deploy code. */
function launcher(t: TestContext, opts: { carriesDeployCode?: boolean; instance?: string; serveExit?: number } = {}) {
  const root = temp(t, "serve-step");
  const state = join(root, "state-root"), daemon = join(state, "remudero"), install = join(state, "daemon-install");
  const stubs = join(root, "stubs"), asked = join(root, "asked"), recycled = join(root, "recycled");
  for (const dir of [stubs, join(daemon, ".git"), join(daemon, "bin"), join(daemon, "src"), join(install, ".git"), join(install, "bin"),
    join(install, "deploy"), join(state, "state", "inflight"), join(state, "worktrees")]) mkdirSync(dir, { recursive: true });
  const script = (path: string, body: string): void => {
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const cli = (tree: string, exit: number): string =>
    `case "$1" in progress-watchdog|live-edits) exit 0;; host-alert) echo "alert $*" >> '${asked}'; exit 0;; esac\n` +
    `echo "${tree} $* in $(basename "$PWD")" >> '${asked}'\necho "answer from ${tree}"\nexit ${exit}`;
  writeFileSync(join(daemon, "src", "run-task.ts"), "export {};\n");
  script(join(daemon, "bin", "rmd"), cli("daemon", 0));
  script(join(install, "bin", "rmd"), cli("install", opts.serveExit ?? 0));
  script(join(install, "deploy", "recycle-container.sh"), `echo recycled >> '${recycled}'`);
  script(join(stubs, "git"), `if [ "$1" = -C ]; then tree="$2"; shift 2; else tree="$PWD"; fi
case "$1" in
  status|fetch|log|show|rev-list) : ;;
  merge-base|merge) exit 1;;
  symbolic-ref) echo main;;
  rev-parse) if [ "$2" = --show-toplevel ]; then echo "$tree"; elif [ "$tree" = '${daemon}' ]; then echo ${DAEMON_HEAD}; else printf '%040d\\n' 2; fi;;
  diff) exit ${opts.carriesDeployCode ? 0 : 1};;
  *) exit 2;;
esac`);
  script(join(stubs, "docker"), `case "$1" in
  ps) echo healthy-container;;
  top) echo "PID COMMAND"; echo '7 node /tools/claude --output-format stream-json';;
  inspect) echo unknown;;
  *) exit 1;;
esac`);
  const github = ghShim([{ when: "", exit: 1 }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const path = join(root, "launcher");
  const registry = join(root, "instances.yaml");
  if (opts.instance) writeFileSync(registry, `instances:\n  ${opts.instance}:\n${Object.entries({ repo: "remudero-site", state_dir: state,
    container_name: "remudero-site-daemon", service_user: "test-user", image: "example.invalid/remudero:test", max_old_space_mb: 8192,
    service_name: "remudero-site.service", watchdog_service_name: "remudero-site-watchdog.service", watchdog_timer_name: "remudero-site-watchdog.timer",
    launcher_path: path, revival_log: join(root, "revivals"), gh_app_id: 1, gh_app_installation_id: 2, gh_app_private_key_path: "/etc/remudero/key.pem",
    claude_dir: "/var/lib/remudero/claude", codex_dir: "/var/lib/remudero/codex", container_config_dir: "/etc/remudero",
  }).map(([key, value]) => `    ${key}: ${value}\n`).join("")}`);
  const render = spawnSync("bash", ["deploy/install-host-units.sh", "--install", ...(opts.instance ? ["--instance", opts.instance] : [])], {
    cwd: REPO_ROOT, encoding: "utf8",
    env: { ...process.env, RMD_STATE_DIR: state, RMD_UNIT_DIR: join(root, "units"), RMD_BIN_DIR: join(root, "bin"), RMD_LAUNCHER_PATH: path,
      RMD_REVIVAL_LOG: join(root, "revivals"), RMD_NODE_MAX_OLD_SPACE_MB: "8192", ...(opts.instance ? { RMD_INSTANCE_REGISTRY: registry } : {}) },
  });
  assert.equal(render.status, 0, render.stderr);
  const tick = () => {
    const run = spawnSync("bash", [path], { encoding: "utf8", cwd: root, timeout: 30_000, env: { ...process.env, PATH: `${stubs}:${github.dir}:${process.env.PATH}` } });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /deploy code -- active workers; deferring/, "the tick found a worker");
    return run;
  };
  const lines = (kind: RegExp) => read(asked).split("\n").filter((line) => kind.test(line));
  return { tick, state, recycled, asked: () => lines(/^(daemon|install) deploy-run /), alerts: () => lines(/^alert /) };
}

test("W1-T19292 criterion 1: a busy tick that puts the deploy off still runs the serve step, from the install checkout", (t) => {
  const f = launcher(t);
  const run = f.tick();
  assert.match(run.stderr, /lacks install head 0+2's deploy logic .*deferring/, "the deploy was put off");
  assert.deepEqual(f.asked(), [`install deploy-run --serve-only --state-root ${f.state} in daemon-install`]);
  assert.match(run.stdout, /answer from install/, "the step's answer is in the watchdog's log");
});

test("W1-T19292 criterion 2: deploy-run --serve-only runs the serve step and no deploy", async (t) => {
  const origin = gitRepo();
  t.after(() => origin.cleanup());
  writeFileSync(join(origin.dir, "file.txt"), "one\n");
  origin.git("add", "file.txt");
  origin.git("commit", "-q", "-m", "one");
  origin.git("branch", "-M", "main");
  const state = temp(t, "serve-only");
  mkdirSync(join(state, "state"));
  origin.git("clone", "-q", "-b", "main", origin.dir, join(state, "daemon-install"));
  const said = async (...flags: string[]): Promise<string[]> => {
    const lines: string[] = [], argv = process.argv, env = { HOME: process.env.HOME, GH_TOKEN: process.env.GH_TOKEN };
    const log = t.mock.method(console, "log", (...values: unknown[]) => { lines.push(values.join(" ")); });
    const exit = t.mock.method(process, "exit", ((code?: number): never => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    process.argv = ["node", "run-task.js", "deploy-run", ...flags, "--state-root", state];
    Object.assign(process.env, { HOME: state, GH_TOKEN: "test-token" });
    try {
      await assert.rejects(main({ checkFreshness: () => ({ status: "guarded" }) }), /^Error: exit 0$/);
    } finally {
      process.argv = argv;
      for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      log.mock.restore();
      exit.mock.restore();
    }
    return lines.filter((line) => line.startsWith("### rmd deploy-run")).map((line) => line.replace(/:.*/s, ""));
  };
  assert.deepEqual(await said("--serve-only"), ["### rmd deploy-run — serve no-op"]);
  assert.deepEqual(await said("--image-drift-only", "--dry-run"), ["### rmd deploy-run — no-op", "### rmd deploy-run — serve no-op"], "without the flag both run");
});

test("W1-T19292 criterion 3: a tick that asks the full deploy-run does not run the serve step a second time", (t) => {
  const f = launcher(t, { carriesDeployCode: true });
  f.tick();
  assert.deepEqual(f.asked(), [`daemon deploy-run --image-drift-only --state-root ${f.state} in remudero`]);
});

test("W1-T19292 criterion 4: a tick that recycled the daemon starts no serve step after it", (t) => {
  const f = launcher(t);
  writeFileSync(join(f.state, "state", "deploy-logic-lag"), `${Math.floor(Date.now() / 1000) - 3 * 3600} ${DAEMON_HEAD}\n`);
  f.tick();
  assert.equal(read(f.recycled), "recycled\n");
  assert.deepEqual(f.asked(), []);
});

test("W1-T19292 criterion 5: a serve step that fails is named in the log and raises the watchdog's alert, and the tick ends well", (t) => {
  const f = launcher(t, { serveExit: 3 });
  assert.match(f.tick().stderr, /the serve step failed \(exit 3\); the next tick asks again/);
  assert.match(f.alerts().join("\n"), /--condition deploy-run-problem --raise rmd deploy-run --serve-only exited 3: answer from install/);
});

test("W1-T19292 criterion 6: another instance's tick never runs the serve step", (t) => {
  const f = launcher(t, { instance: "site" });
  assert.match(f.tick().stderr, /deploy logic .*deferring/, "it put the deploy off as core does");
  assert.deepEqual(f.asked(), []);
});
