import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { GH_BROKER_HEARTBEAT, ghBrokerDir } from "#src/lib/gh-read-broker-client.js";
import { GH_BROKER_LAUNCH_AGENT } from "#src/lib/gh-read-broker-watch.js";
import { GH_BROKER_HEARTBEAT_INTERVAL_S } from "#src/lib/gh-read-broker.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The fake account the Mac read broker installer's suites share (W1-T12938 built it; W1-T13171 moved it here so
// a second suite drives the same stand-in instead of a copy). The REAL installer runs under /bin/bash (3.2 on a
// Mac, 5 in CI) against a fake HOME: a stub `launchctl` first on PATH records each call and, on bootstrap, runs
// the agent file's program once the way launchd would. No real launchd, no real ~/Library, no real broker.

export const MAC_BROKER_INSTALLER = join(REPO_ROOT, "deploy/mac/install-gh-read-broker.sh");
export const MAC_BROKER_LABEL = "com.remudero.gh-read-broker";
const FIXTURE_LOADER_PATH = "node_modules/fixture-broker.mjs";

/** In the stub's state directory: how many more `launchctl print` calls a stopped service stays listed for, one
 *  line per stop (the last line serves every later stop); `never` keeps it listed for good. Absent: a stop is instant. */
export const STOP_TAKES_POLLS = "stop-takes-polls";

/** In the stub's state directory (W1-T13841), each absent by default. */
export const WORLD = {
  /** Nobody is logged in at the screen: launchd has no gui/ domain. */
  noGuiDomain: "no-gui-domain",
  /** The text of a permission refusal: every start in user/ is answered with it. */
  startRefused: "start-refused",
  /** The label of a root job launchd lists in its system domain. */
  bootLoader: "boot-loader",
  /** A broker somebody started by hand answers on the socket. */
  handBroker: "hand-broker",
  /** That broker does not stop when it is asked to. */
  handBrokerStays: "hand-broker-stays",
  /** A broker is started by hand just as launchd starts the agent. */
  handBrokerReturns: "hand-broker-returns",
  /** Whatever broker runs beats but answers nothing on its socket. */
  socketSilent: "socket-silent",
  /** W1-T18434: a signalled job is not started again by itself: launchd's respawn throttle holds it back. */
  respawnHeldBack: "respawn-held-back",
  /** The running job does not end on a signal. */
  killIgnored: "kill-ignored",
} as const;

const LAUNCHCTL_STUB = `#!/bin/bash
# Stands in for launchd. Records each call; on bootstrap it notes which copies exist at that moment, then
# runs the agent file's program once, as launchd would start it.
# W1-T13171: it also keeps whether launchd LISTS the service, which is what \`launchctl print\` answers and what
# decides a bootstrap. On the real one a bootout returns before the service is gone, and a bootstrap while it
# is still listed fails with "5: Input/output error" (measured on the operator Mac, 2026-11-16).
#   loaded   the domains the service was bootstrapped into and not stopped in since, one per line.
#   going    it was stopped and is still listed: the number of \`print\` calls it stays listed for, or "never".
#            (going.gui is the same for an agent in gui/.)
# W1-T13841: gui/<uid> and user/<uid> are two domains. gui/ is there only while somebody is logged in at the
# screen, and user/ takes only an agent file that declares the Background session. The texts and exit codes are
# the operator Mac's (2026-11-19, 2026-12-15). Every call is in all-calls. \`calls\` leaves out the questions
# that install added: stops and looks in gui/, looks at a service that is loaded, and the system domain.
state="$STUB_STATE"
label="\${2##*/}"
domain="\${2:-}"
case "\${1:-}" in print|bootout|kickstart) domain="\${2%/*}" ;; kill) domain="\${3%/*}" ;; esac
going="$state/going"
case "$domain" in gui/*) going="$state/going.gui" ;; esac
loaded_here() { [ -f "$state/loaded" ] && grep -Fxq "$domain" "$state/loaded"; }
printf '%s\\n' "$*" >> "$state/all-calls"
case "\${1:-} $domain" in
  'print gui/'*|'bootout gui/'*|'print system') ;;
  'print '*) loaded_here || printf '%s\\n' "$*" >> "$state/calls" ;;
  *) printf '%s\\n' "$*" >> "$state/calls" ;;
esac
if [ -f "$state/${WORLD.noGuiDomain}" ]; then
  case "\${1:-} $domain" in
    'print-disabled gui/'*) echo 'Could not print cache: 125: Domain does not support specified action' >&2; exit 125 ;;
    'print gui/'*) echo 'Could not print domain: 125: Domain does not support specified action' >&2; exit 125 ;;
    'bootout gui/'*) echo 'Boot-out failed: 125: Domain does not support specified action' >&2; exit 125 ;;
    'bootstrap gui/'*) echo 'Bootstrap failed: 125: Domain does not support specified action' >&2; exit 125 ;;
  esac
fi
run_agent() {
  if [ -f "$state/${WORLD.handBrokerReturns}" ]; then mv "$state/${WORLD.handBrokerReturns}" "$state/${WORLD.handBroker}"; fi
  if [ -f "$state/${WORLD.handBroker}" ]; then
    # A broker started by hand goes on beating while launchd's own is refused.
    mkdir -p "$HOME/.cache/remudero/gh-broker"
    printf '${GH_BROKER_HEARTBEAT_INTERVAL_S}\\n' > "$HOME/.cache/remudero/gh-broker/heartbeat.tmp"
    mv -f "$HOME/.cache/remudero/gh-broker/heartbeat.tmp" "$HOME/.cache/remudero/gh-broker/heartbeat"
  fi
  program="$(sed -n '/<key>ProgramArguments<\\/key>/,/<\\/array>/p' "$state/agent-file" | sed -n 's/.*<string>\\(.*\\)<\\/string>.*/\\1/p' | sed -n '1p')"
  if "$program" gh-broker serve >> "$state/agent.out" 2>&1; then : > "$state/launchd-broker"; fi
}
note_copies() { ls -A "$HOME/Library/Application Support/remudero/gh-read-broker" > "$state/$1" 2>/dev/null; }
new_pid() { echo $(( $(cat "$state/pid" 2>/dev/null || echo 700) + 1 )) > "$state/pid"; }
case "\${1:-}" in
  print-disabled)
    [ ! -f "$state/disabled" ] || cat "$state/disabled"
    exit 0 ;;
  bootout)
    # Always returns at once. Without ${STOP_TAKES_POLLS} the service is gone at once too.
    if loaded_here; then
      grep -Fxv "$domain" "$state/loaded" > "$state/loaded.next"
      mv -f "$state/loaded.next" "$state/loaded"
      [ -s "$state/loaded" ] || rm -f "$state/loaded"
      rm -f "$state/launchd-broker"
      if [ -f "$state/${STOP_TAKES_POLLS}" ]; then
        sed -n '1p' "$state/${STOP_TAKES_POLLS}" > "$going"
        if [ -n "$(sed -n '2p' "$state/${STOP_TAKES_POLLS}")" ]; then
          sed '1d' "$state/${STOP_TAKES_POLLS}" > "$state/${STOP_TAKES_POLLS}.next"
          mv -f "$state/${STOP_TAKES_POLLS}.next" "$state/${STOP_TAKES_POLLS}"
        fi
      fi
    fi
    exit 0 ;;
  print)
    if [ "$domain" = system ]; then
      if [ -f "$state/${WORLD.bootLoader}" ] && [ "$(cat "$state/${WORLD.bootLoader}")" = "$label" ]; then
        printf 'system/%s = {\\n\\ttype = LaunchDaemon\\n\\tstate = not running\\n}\\n' "$label"
        exit 0
      fi
      printf 'Bad request.\\nCould not find service "%s" in domain for system\\n' "$label" >&2
      exit 113
    fi
    if loaded_here; then
      if [ -f "$state/held-back" ]; then printf '%s = {\\n\\tstate = spawn scheduled\\n}\\n' "$2"; exit 0; fi
      # KeepAlive: a program that exits is started again, so whoever looks later finds another pid.
      [ -f "$state/launchd-broker" ] || new_pid
      printf '%s = {\\n\\tactive count = 1\\n\\ttype = LaunchAgent\\n\\tstate = running\\n\\n\\tdomain = %s\\n\\truns = 1\\n\\tpid = %s\\n\\n\\tspawn type = daemon (3)\\n\\tresource coalition = {\\n\\t\\tstate = active\\n\\t}\\n}\\n' "$2" "$domain" "$(cat "$state/pid")"
      exit 0
    fi
    if [ -f "$going" ]; then
      left="$(cat "$going")"
      [ "$left" != never ] || exit 0
      if [ "$left" -gt 0 ]; then printf '%s\\n' "$(( left - 1 ))" > "$going"; exit 0; fi
      rm -f "$going"
    fi
    printf 'Bad request.\\nCould not find service "%s" in domain for %s\\n' "$label" "$(printf '%s' "$domain" | sed -e 's,^gui/,user gui: ,' -e 's,^user/,uid: ,')" >&2
    exit 113 ;;
  bootstrap)
    nth="$(grep -c '^bootstrap ' "$state/calls")"
    note_copies "copies-at-bootstrap.$nth"
    # A service launchd still lists cannot be started: only a \`print\` that failed has cleared "going".
    if [ -f "$state/bootstrap-fails" ] || loaded_here || [ -f "$going" ]; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    case "$domain" in user/*)
      if [ -f "$state/${WORLD.startRefused}" ]; then cat "$state/${WORLD.startRefused}" >&2; exit 1; fi
      # An agent file that names no session is an Aqua agent: the user domain is a Background session.
      if ! grep -A 3 '<key>LimitLoadToSessionType</key>' "$3" | grep -q '<string>Background</string>'; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi ;;
    esac
    printf '%s\\n' "$domain" >> "$state/loaded"
    new_pid
    # launchd reads the file once, here: what it starts later is what the file said at this load.
    cp "$3" "$state/agent-file"
    run_agent
    exit 0 ;;
  kill)
    # W1-T18434: a signal ends the running job, and KeepAlive starts it again from what was loaded. The restart is
    # over when this returns, unless the job is held back: then the next \`kickstart\` starts it.
    if ! loaded_here; then echo 'Could not find service' >&2; exit 113; fi
    if [ -f "$state/${WORLD.killIgnored}" ]; then exit 0; fi
    note_copies copies-at-restart
    rm -f "$state/launchd-broker"
    if [ -f "$state/${WORLD.respawnHeldBack}" ]; then : > "$state/held-back"; exit 0; fi
    new_pid
    run_agent
    exit 0 ;;
  kickstart)
    if [ -f "$state/held-back" ]; then rm -f "$state/held-back"; new_pid; run_agent; fi
    exit 0 ;;
esac
exit 0
`;

// Mirror bin/rmd's final exec with the fixture's own loader and no cache preload.
const FIXTURE_RMD = `#!/bin/bash
DIR="$(cd -P "$(dirname "$0")/.." && pwd -P)"
RMD_CACHE_PRELOAD=
RMD_TSX_LOADER="$(node -pe 'require("node:url").pathToFileURL(process.argv[1]).href' "$DIR/${FIXTURE_LOADER_PATH}")" || exit 1
exec node \${RMD_CACHE_PRELOAD:+--require "$RMD_CACHE_PRELOAD"} --import "$RMD_TSX_LOADER" "$DIR/src/run-task.ts" "$@"
`;

// Stands in for tsx running the broker: it needs the policy file the real CLI reads as it loads, refuses an
// entry marked BROKEN, and writes the heartbeat the way the broker does (a new file renamed into place).
// W1-T13841: `status` and `stop` answer from this world's state alone, so no socket is ever opened: a broker
// answers while launchd's is up or one was started by hand, and `serve` refuses while that one holds the socket.
const FIXTURE_LOADER = String.raw`
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

const [, entry, command, action] = process.argv;
if (command !== "gh-broker") process.exit(64);

const root = realpathSync(join(dirname(entry), ".."));
const state = process.env.STUB_STATE;
const brokerDir = join(process.env.HOME, ".cache/remudero/gh-broker");
const heartbeat = join(brokerDir, "${GH_BROKER_HEARTBEAT}");
const hand = join(state, "${WORLD.handBroker}");
const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile();

switch (action) {
  case "status":
    if (isFile(join(state, "${WORLD.socketSilent}"))) process.exit(1);
    if (isFile(hand) || isFile(join(state, "launchd-broker"))) {
      writeSync(1, '{ "type": "status" }\n');
      process.exit(0);
    }
    writeSync(1, "gh-broker: not running (no live heartbeat)\n");
    process.exit(1);
  case "stop":
    appendFileSync(join(state, "stop-asked-from"), root + "\n");
    if (isFile(hand) && !isFile(join(state, "${WORLD.handBrokerStays}"))) {
      rmSync(hand, { force: true });
      rmSync(heartbeat, { force: true });
    }
    writeSync(1, '{ "type": "stopped" }\n');
    process.exit(0);
  case "serve":
    break;
  default:
    process.exit(64);
}

if (isFile(hand)) {
  writeSync(2, "gh-broker: a broker is already serving\n");
  process.exit(1);
}
if (!isFile(join(root, "plan/policy.yaml"))) {
  writeSync(2, "no policy file in " + root + "\n");
  process.exit(1);
}
if (readFileSync(entry, "utf8").includes("BROKEN")) {
  writeSync(2, "the broker cannot start\n");
  process.exit(1);
}
mkdirSync(brokerDir, { recursive: true });
writeFileSync(heartbeat + ".tmp", "${GH_BROKER_HEARTBEAT_INTERVAL_S}\n");
renameSync(heartbeat + ".tmp", heartbeat);
appendFileSync(join(state, "served-from"), root + "\n");
process.exit(0);
`;

export interface BrokerInstallWorld {
  home: string;
  state: string;
  copies: string;
  /** W1-T18434: the one program the agent file names, and the file beside it that names the copy it runs. */
  launcher: string;
  starts: string;
  plist: string;
  heartbeat: string;
  env: NodeJS.ProcessEnv;
}

export interface InstallerRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function executable(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

/** A fake account: its HOME, the stub tools first on PATH, and a pace root of its own. */
export function brokerInstallWorld(t: TestContext): BrokerInstallWorld {
  const root = ownedFixtureDir(t, "broker-install").dir;
  const home = join(root, "home");
  const bin = join(root, "bin");
  const state = join(root, "stub");
  for (const dir of [home, bin, state]) mkdirSync(dir);
  executable(join(bin, "launchctl"), LAUNCHCTL_STUB);
  // No suite may reach the real one: a call is recorded and refused.
  executable(join(bin, "sudo"), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_STATE/sudo-calls"\nexit 1\n`);
  executable(join(bin, "codex"), "#!/bin/bash\necho 'codex-cli 0.0.0-fixture'\n");
  if (process.platform !== "darwin") {
    // The pace directory's ACL calls are BSD forms (`chmod +a`, `ls -lde`). Off a Mac two shims keep that
    // unchanged step running: the ACL entry is kept in a file and listed back. Every other call is the real tool.
    const real = (tool: string): string => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    executable(join(bin, "chmod"), `#!/bin/bash\nif [ "\${1:-}" = "+a" ]; then printf '%s\\n' "$2" >> "$3/.acl"; exit 0; fi\nexec ${real("chmod")} "$@"\n`);
    executable(join(bin, "ls"), `#!/bin/bash\nif [ "\${1:-}" = "-lde" ]; then ${real("ls")} -ld "$2" || exit 1; [ ! -f "$2/.acl" ] || sed 's/^/ 0: /' "$2/.acl"; exit 0; fi\nexec ${real("ls")} "$@"\n`);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}`, STUB_STATE: state,
    REMUDERO_GH_PACE_ROOT: join(root, "shared", "gh-pace"),
  };
  delete env.REMUDERO_RMD_BIN;
  delete env.REMUDERO_GH_LOGIN;
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  return {
    home, state, env,
    copies: join(home, "Library/Application Support/remudero/gh-read-broker"),
    launcher: join(home, "Library/Application Support/remudero/gh-read-broker-agent/remudero-gh-read-broker"),
    starts: join(home, "Library/Application Support/remudero/gh-read-broker-agent/starts"),
    plist: join(home, GH_BROKER_LAUNCH_AGENT),
    heartbeat: join(ghBrokerDir({ HOME: home })!, GH_BROKER_HEARTBEAT),
  };
}

/** A small checkout shaped like this one: a launcher, an entry, a policy file, a test tree, and installed (untracked) dependencies. */
export function brokerSource(t: TestContext): GitRepo {
  const source = gitRepo({ scope: t, kind: "broker-source", seedCommit: false });
  executable(join(source.dir, "bin/rmd"), FIXTURE_RMD);
  const loader = join(source.dir, FIXTURE_LOADER_PATH);
  mkdirSync(dirname(loader), { recursive: true });
  writeFileSync(loader, FIXTURE_LOADER);
  for (const [path, text] of [
    ["src/run-task.ts", "// v1\n"], ["plan/policy.yaml", "values: {}\n"], ["test/a.test.ts", "// never copied\n"],
    ["package.json", "{}\n"], [".gitignore", "node_modules\n"],
  ] as const) {
    mkdirSync(dirname(join(source.dir, path)), { recursive: true });
    writeFileSync(join(source.dir, path), text);
  }
  commit(source, "v1");
  return source;
}

/** Commits everything tracked or new in the fixture and returns the commit's sha. */
function commit(source: GitRepo, message: string): string {
  source.git("add", ".");
  source.git("commit", "--quiet", "-m", message);
  return source.git("rev-parse", "HEAD");
}

/** Rewrites the fixture's entry and commits it: a new source sha. `BROKEN` in the text makes the stub broker fail. */
export function nextBrokerVersion(source: GitRepo, text: string): string {
  writeFileSync(join(source.dir, "src/run-task.ts"), `// ${text}\n`);
  return commit(source, text);
}

/** Runs the real installer from the fixture checkout as the fake account. */
export function installBroker(w: BrokerInstallWorld, source: GitRepo, ...args: string[]): InstallerRun {
  const r = spawnSync("/bin/bash", [MAC_BROKER_INSTALLER, "--rmd", join(source.dir, "bin/rmd"), "--login", "octo", ...args], { encoding: "utf8", env: w.env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** The same run, killed after `timeoutMs`: an installer that waits without a bound comes back with a null status. */
export function installBrokerWithin(w: BrokerInstallWorld, source: GitRepo, timeoutMs: number, ...args: string[]): InstallerRun {
  const r = spawnSync("/bin/bash", [MAC_BROKER_INSTALLER, "--rmd", join(source.dir, "bin/rmd"), "--login", "octo", ...args], { encoding: "utf8", env: w.env, timeout: timeoutMs, killSignal: "SIGKILL" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** One call of the stand-in service manager itself, as the fake account: its exit status and what it said. */
export function launchctl(w: BrokerInstallWorld, ...args: string[]): { status: number | null; stderr: string } {
  const r = spawnSync("launchctl", args, { encoding: "utf8", env: w.env });
  return { status: r.status, stderr: r.stderr };
}

/** The program that serves when the agent starts: the copy the launcher runs, or, in the agent file of an install from
 *  before W1-T18434, the copy that file names itself. */
export function agentProgram(w: BrokerInstallWorld): string {
  const program = agentFileProgram(w);
  return program === w.launcher ? join(w.copies, readFileSync(w.starts, "utf8").trim(), "bin/rmd") : program;
}

/** Turns an installed account into one an installer from before W1-T18434 left: its agent file names the copy itself. */
export function asInstalledBeforeTheLauncher(w: BrokerInstallWorld): void {
  const text = readFileSync(w.plist, "utf8");
  const program = agentProgram(w);
  assert.ok(text.includes(w.launcher), "the agent file runs the launcher");
  writeFileSync(w.plist, text.replace(w.launcher, program));
  rmSync(dirname(w.launcher), { recursive: true });
}

/** The program the installed agent file runs: its first ProgramArguments string. */
export function agentFileProgram(w: BrokerInstallWorld): string {
  const args = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(readFileSync(w.plist, "utf8"));
  assert.ok(args, "the agent file names a program");
  return args[1]!;
}

export const fileLines = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
/** The calls that read the disabled list, stop or start the agent, or look whether a stopped one is gone from user/. */
export const launchctlCalls = (w: BrokerInstallWorld): string[] => fileLines(join(w.state, "calls"));
/** Every call, in order, with nothing left out. */
export const allLaunchctlCalls = (w: BrokerInstallWorld): string[] => fileLines(join(w.state, "all-calls"));
/** The domains launchd lists the agent in now. */
export const loadedDomains = (w: BrokerInstallWorld): string[] => fileLines(join(w.state, "loaded"));
/** The copy the stub broker last served from, as launchd would have started it. */
export const lastServedFrom = (w: BrokerInstallWorld): string | undefined => fileLines(join(w.state, "served-from")).at(-1);

/** Every path under `dir` with its size and modification time: what a run that "changes nothing" must leave equal. */
export function snapshotTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const st = lstatSync(path);
      out.push(`${path} ${st.isDirectory() ? "dir" : `${st.size} ${st.mtimeMs}`}`);
      if (st.isDirectory()) walk(path);
    }
  };
  walk(dir);
  return out;
}
