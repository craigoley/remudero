import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GitRepo } from "#test/helpers/git-repo.js";
import {
  agentProgram, brokerInstallWorld, brokerSource, executable, fileLines, installBroker, lastServedFrom, launchctlCalls, loadedDomains,
  MAC_BROKER_INSTALLER, MAC_BROKER_LABEL, nextBrokerVersion, snapshotTree, type BrokerInstallWorld,
} from "#test/helpers/mac-read-broker-install-world.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T17303 — the Mac read broker no longer vanished after W1-T13841; it went OUT OF DATE. Its private copy is one
// commit, and every merge that touched one of the broker's source paths left `rmd gh` warning "installed Mac
// broker ... differs from checkout ... Reinstall it" until a person ran the installer again. The installer now
// sets up a second Background agent that runs it again with --if-drifted from the same checkout.
//
// These tests drive the REAL installer under /bin/bash (3.2 on a Mac, 5 in CI) in the shared fake account of
// #test/helpers/mac-read-broker-install-world.js: a stand-in launchctl first on PATH, a fake HOME, no real launchd,
// no real ~/Library, no real broker. launchd keeps one job per label and the shared stand-in models one, so the
// refresh agent's calls go to a second stand-in here, first on PATH, which hands every other call to the shared one.
// A launchd tick is simulated by running the refresh agent file's own ProgramArguments with its output appended to
// the file's own log, in the fake account's environment: the file's own PATH would reach the real launchctl.

const UID = process.getuid?.();
const USER = `user/${UID}`;
const REFRESH_LABEL = `${MAC_BROKER_LABEL}-refresh`;
const REFRESH_INSTALLER = "deploy/mac/install-gh-read-broker.sh";
/** The broker source list lives in this module; the installer reads it from the checkout's commit. */
const BROKER_MODULE = "src/lib/gh-read-broker.ts";
const STAMP = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ`;

interface RefreshWorld {
  w: BrokerInstallWorld;
  source: GitRepo;
  /** The checkout's physical path: the installer resolves `--rmd` with `pwd -P`. */
  checkout: string;
  refreshPlist: string;
  refreshState: string;
}

/** A launchd that knows the refresh agent's label: its calls are kept apart, every other call is the shared stand-in's. */
function refreshLaunchctl(shared: string): string {
  return `#!/bin/bash
state="$STUB_STATE/refresh"
case " $* " in *"/${REFRESH_LABEL} "*|*"/${REFRESH_LABEL}.plist "*) ;; *) exec "${shared}" "$@" ;; esac
mkdir -p "$state"
printf '%s\\n' "$*" >> "$state/calls"
case "$1" in
  bootout) rm -f "$state/loaded"; exit 0 ;;
  print)
    if [ -f "$state/loaded" ]; then printf '%s = {\\n\\ttype = LaunchAgent\\n\\tstate = not running\\n}\\n' "$2"; exit 0; fi
    printf 'Bad request.\\nCould not find service "%s"\\n' "\${2##*/}" >&2; exit 113 ;;
  bootstrap)
    if [ -f "$state/bootstrap-fails" ] || [ -f "$state/loaded" ]; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    case "$2" in user/*)
      if ! grep -A 3 '<key>LimitLoadToSessionType</key>' "$3" | grep -q '<string>Background</string>'; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi ;;
    esac
    printf '%s\\n' "$2" > "$state/loaded"; exit 0 ;;
esac
exit 0
`;
}

/** The shared fake account, with a checkout that carries the installer and the broker module, as the real one does. */
function refreshWorld(t: TestContext): RefreshWorld {
  const w = brokerInstallWorld(t);
  const source = brokerSource(t);
  executable(join(source.dir, REFRESH_INSTALLER), readFileSync(MAC_BROKER_INSTALLER, "utf8"));
  mkdirSync(dirname(join(source.dir, BROKER_MODULE)), { recursive: true });
  writeFileSync(join(source.dir, BROKER_MODULE), readFileSync(join(REPO_ROOT, BROKER_MODULE), "utf8"));
  source.git("add", "--", REFRESH_INSTALLER, BROKER_MODULE);
  source.git("commit", "--quiet", "-m", "the installer and the broker module");
  const root = dirname(w.state);
  executable(join(root, "refresh-bin", "launchctl"), refreshLaunchctl(join(root, "bin", "launchctl")));
  w.env.PATH = `${join(root, "refresh-bin")}:${w.env.PATH ?? ""}`;
  return {
    w, source, checkout: realpathSync(source.dir),
    refreshPlist: join(w.home, "Library/LaunchAgents", `${REFRESH_LABEL}.plist`),
    refreshState: join(w.state, "refresh"),
  };
}

function commitFile(source: GitRepo, path: string, text: string): string {
  executable(join(source.dir, path), text);
  source.git("add", "--", path);
  source.git("commit", "--quiet", "-m", `change ${path}`);
  return source.git("rev-parse", "HEAD");
}

const xmlText = (text: string): string => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** The value element after one `<key>` of an agent file. */
function plistValue(plist: string, key: string): string | undefined {
  const m = new RegExp(`<key>${key}</key>\\s*<(string|integer)>([^<]*)</\\1>`).exec(readFileSync(plist, "utf8"));
  return m ? xmlText(m[2]!) : undefined;
}
function programArguments(plist: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(readFileSync(plist, "utf8"));
  assert.ok(array, `the agent file names a program: ${plist}`);
  return [...array[1]!.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => xmlText(m[1]!));
}

/** One launchd tick of the refresh agent: its ProgramArguments, stdout and stderr appended to its own log. */
function tick(r: RefreshWorld): { status: number | null; logged: string[] } {
  const log = plistValue(r.refreshPlist, "StandardErrorPath")!;
  assert.equal(plistValue(r.refreshPlist, "StandardOutPath"), log, "one log holds what the refresh did and why it stopped");
  const before = fileLines(log).length;
  const run = spawnSync("/bin/bash", ["-c", 'exec "$@" >> "$REFRESH_LOG" 2>&1', "tick", ...programArguments(r.refreshPlist)], {
    encoding: "utf8", env: { ...r.w.env, REFRESH_LOG: log }, timeout: 120_000, killSignal: "SIGKILL",
  });
  return { status: run.status, logged: fileLines(log).slice(before) };
}

const refreshCalls = (r: RefreshWorld): string[] => fileLines(join(r.refreshState, "calls"));
const current = (w: BrokerInstallWorld): string => readFileSync(join(w.copies, "current"), "utf8").trim();
/** What a refresh that changes nothing must leave equal: the copies, both agent files, and what launchd holds. */
function serving(r: RefreshWorld): unknown {
  return {
    copies: snapshotTree(r.w.copies), current: current(r.w),
    agents: snapshotTree(join(r.w.home, "Library/LaunchAgents")), broker: readFileSync(r.w.plist, "utf8"),
    // Reads such as the disabled list change nothing; a stop or a start of either agent would.
    stopsAndStarts: [...launchctlCalls(r.w), ...refreshCalls(r)].filter((call) => /^(bootout|bootstrap) /.test(call)),
    loaded: loadedDomains(r.w), refreshLoaded: existsSync(join(r.refreshState, "loaded")),
  };
}

test("W1-T17303 criterion 1: an install with no source drift is left alone and a drifted one is replaced", (t) => {
  const r = refreshWorld(t);
  const { w, source } = r;
  const v1 = source.git("rev-parse", "HEAD");
  const first = installBroker(w, source);
  assert.equal(first.status, 0, first.stderr);

  // The checkout moves on past the installed commit, and nothing the broker loads changed.
  const homeBefore = snapshotTree(w.home);
  const callsBefore = launchctlCalls(w);
  const docs = commitFile(source, "README.md", "not a broker source path\n");
  const calm = installBroker(w, source, "--if-drifted");
  assert.equal(calm.status, 0, calm.stderr);
  assert.match(calm.stdout, new RegExp(`^${STAMP} no broker source path differs .*nothing to do$`, "m"), calm.stdout);
  assert.ok(calm.stdout.includes(v1) && calm.stdout.includes(docs), `it names the installed commit and the checkout's: ${calm.stdout}`);
  assert.deepEqual(snapshotTree(w.home), homeBefore, "not one file under HOME was written");
  assert.deepEqual(launchctlCalls(w), callsBefore, "the broker was never stopped or started");
  assert.equal(current(w), v1);

  // A path only the INSTALLED copy's manifest names counts too: the union of both lists, as `rmd gh` compares them.
  const manifest = join(w.copies, v1, "source-paths");
  writeFileSync(manifest, `${readFileSync(manifest, "utf8")}docs/retired-broker-input.md\n`);
  const byManifest = commitFile(source, "docs/retired-broker-input.md", "now changed\n");
  const replaced = installBroker(w, source, "--if-drifted");
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, new RegExp(`^${STAMP} refreshing the broker: .*docs/retired-broker-input\\.md`, "m"), replaced.stdout);
  assert.equal(current(w), byManifest);

  // A change to a path on the checkout's own list installs as a hand run does: two phases, the old copy removed.
  const v2 = nextBrokerVersion(source, "v2");
  const drifted = installBroker(w, source, "--if-drifted");
  assert.equal(drifted.status, 0, drifted.stderr);
  assert.match(drifted.stdout, /refreshing the broker: broker source changed .*src\/run-task\.ts/, drifted.stdout);
  assert.equal(current(w), v2);
  assert.equal(agentProgram(w), join(w.copies, v2, "bin/rmd"), "the broker agent moved to the new copy");
  assert.equal(lastServedFrom(w), realpathSync(join(w.copies, v2)), "and launchd started it there");
  assert.equal(existsSync(join(w.copies, byManifest)), false, "the copy it replaced is gone");

  // With no drift, an install that is not all there is put back.
  rmSync(w.plist);
  const healed = installBroker(w, source, "--if-drifted");
  assert.equal(healed.status, 0, healed.stderr);
  assert.match(healed.stdout, /refreshing the broker: the agent file .* is missing/, healed.stdout);
  assert.equal(agentProgram(w), join(w.copies, v2, "bin/rmd"));
});

test("W1-T17303 criterion 2: the refresh agent runs the installer in its drift mode from the checkout the broker was copied from", (t) => {
  const r = refreshWorld(t);
  const { w, source } = r;
  const done = installBroker(w, source);
  assert.equal(done.status, 0, done.stderr);
  const v1 = source.git("rev-parse", "HEAD");

  // A second Background agent beside the broker's, in user/<uid>, so the boot loader loads it with no GUI login.
  assert.equal(plistValue(r.refreshPlist, "Label"), REFRESH_LABEL);
  assert.equal(plistValue(r.refreshPlist, "LimitLoadToSessionType"), "Background");
  assert.match(readFileSync(r.refreshPlist, "utf8"), /<key>RunAtLoad<\/key><true\/>/, "it runs at load");
  assert.equal(plistValue(r.refreshPlist, "StartInterval"), "900", "and on the documented default interval");
  assert.equal(dirname(r.refreshPlist), dirname(w.plist), "beside the broker's agent file");
  assert.deepEqual(refreshCalls(r), [`print ${USER}/${REFRESH_LABEL}`, `bootstrap ${USER} ${r.refreshPlist}`]);
  assert.deepEqual(fileLines(join(r.refreshState, "loaded")), [USER]);
  if (process.platform === "darwin") {
    const lint = spawnSync("/usr/bin/plutil", ["-lint", r.refreshPlist], { encoding: "utf8" });
    assert.equal(lint.status, 0, `the agent file parses as launchd reads it: ${lint.stdout}${lint.stderr}`);
  }
  // Its program is the installer of the checkout the serving copy records as its source, in drift mode.
  const recorded = /^source=(.*)$/m.exec(readFileSync(join(w.copies, v1, ".gh-read-broker-source"), "utf8"))?.[1];
  assert.equal(recorded, r.checkout);
  const args = programArguments(r.refreshPlist);
  assert.deepEqual(args.slice(0, 5), ["/bin/bash", join(r.checkout, REFRESH_INSTALLER), "--if-drifted", "--rmd", join(r.checkout, "bin/rmd")]);
  assert.deepEqual(args.slice(5), ["--login", "octo", "--heartbeat-wait", "60", "--boot-loader", `com.craigoley.agents-${UID}`, "--refresh-interval", "900"]);
  assert.match(done.stdout, new RegExp(`refresh agent: loaded ${REFRESH_LABEL} into ${USER}; .* every 900s`), done.stdout);

  // A tick with nothing changed does nothing; a tick after a broker source change installs the new commit.
  const calm = tick(r);
  assert.equal(calm.status, 0, calm.logged.join("\n"));
  assert.equal(calm.logged.length, 1, calm.logged.join("\n"));
  assert.match(calm.logged[0]!, /nothing to do$/);
  const v2 = nextBrokerVersion(source, "v2");
  const moved = tick(r);
  assert.equal(moved.status, 0, moved.logged.join("\n"));
  assert.equal(current(w), v2);
  assert.equal(lastServedFrom(w), realpathSync(join(w.copies, v2)));
  assert.ok(moved.logged.some((line) => /refresh agent: .* is loaded and unchanged/.test(line)), moved.logged.join("\n"));
  assert.equal(refreshCalls(r).filter((call) => call.startsWith("bootout ")).length, 0, "a refresh never stops the agent it runs in");

  // A drift-mode run whose agent file is out of date writes the file and leaves the loaded agent running.
  nextBrokerVersion(source, "v3");
  const callsBefore = refreshCalls(r).length;
  const rewritten = installBroker(w, source, "--if-drifted", "--refresh-interval", "600");
  assert.equal(rewritten.status, 0, rewritten.stderr);
  assert.equal(plistValue(r.refreshPlist, "StartInterval"), "600");
  assert.deepEqual(refreshCalls(r).slice(callsBefore), [`print ${USER}/${REFRESH_LABEL}`], "no stop, no start: it may be the agent it would stop");
  assert.match(rewritten.stdout, /takes effect at its next load/, rewritten.stdout);
  // Run by hand, a changed agent file is stopped, waited for and started again.
  const byHand = installBroker(w, source, "--refresh-interval", "1200");
  assert.equal(byHand.status, 0, byHand.stderr);
  assert.equal(plistValue(r.refreshPlist, "StartInterval"), "1200");
  assert.deepEqual(refreshCalls(r).slice(callsBefore + 1).map((call) => call.split(" ")[0]), ["print", "bootout", "print", "bootstrap"]);

  // --dry-run prints the refresh agent and changes nothing.
  const before = { home: snapshotTree(w.home), calls: refreshCalls(r) };
  const dry = installBroker(w, source, "--dry-run", "--refresh-interval", "300");
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.includes(`<string>${REFRESH_LABEL}</string>`) && dry.stdout.includes("<string>--if-drifted</string>"), dry.stdout);
  assert.ok(dry.stdout.includes("<key>StartInterval</key><integer>300</integer>"), dry.stdout);
  assert.ok(dry.stdout.includes(`would run: launchctl bootstrap ${USER} ${r.refreshPlist}`), dry.stdout);
  assert.deepEqual({ home: snapshotTree(w.home), calls: refreshCalls(r) }, before);
  assert.equal(installBroker(w, source, "--dry-run", "--refresh-interval", "0").status, 2, "an interval is a positive number of seconds");
});

test("W1-T17303 criterion 3: a refresh that cannot install keeps the broker that is serving", (t) => {
  const r = refreshWorld(t);
  const { w, source } = r;
  const done = installBroker(w, source);
  assert.equal(done.status, 0, done.stderr);
  const v1 = source.git("rev-parse", "HEAD");
  nextBrokerVersion(source, "v2");
  const serve = serving(r);
  const refused = (why: RegExp, code: number): void => {
    const run = tick(r);
    assert.equal(run.status, code, run.logged.join("\n"));
    assert.equal(run.logged.length, 1, `one line in the agent's log: ${run.logged.join("\n")}`);
    assert.match(run.logged[0]!, why);
    assert.deepEqual(serving(r), serve, "the serving copy, both agent files and what launchd holds are as they were");
    assert.equal(agentProgram(w), join(w.copies, v1, "bin/rmd"));
    assert.ok(existsSync(join(w.copies, v1, "bin/rmd")), "the copy that serves is still there");
  };

  writeFileSync(join(source.dir, "src/run-task.ts"), "// edited, not committed\n");
  refused(new RegExp(`^${STAMP} refusing to refresh the broker \\(broker source changed .*\\): .*uncommitted changes to tracked files`), 2);
  source.git("checkout", "--quiet", "--", "src/run-task.ts");

  renameSync(join(source.dir, "node_modules"), join(source.dir, "node_modules.away"));
  refused(/refusing to refresh the broker .*no node_modules to copy/, 2);
  renameSync(join(source.dir, "node_modules.away"), join(source.dir, "node_modules"));

  writeFileSync(join(w.state, "disabled"), `disabled services = {\n\t"${MAC_BROKER_LABEL}" => disabled\n}\n`);
  refused(/refusing to refresh the broker .*DISABLED.*launchctl enable /, 1);
  rmSync(join(w.state, "disabled"));

  const lock = join(w.home, "Library/Application Support/remudero/gh-read-broker.install-lock");
  symlinkSync(String(process.pid), lock);
  refused(new RegExp(`refusing to refresh the broker .*another install .*pid ${process.pid}`), 1);
  rmSync(lock);

  // The checkout is gone: launchd cannot even open the installer, and says so in one line.
  renameSync(source.dir, join(ownedFixtureDir(t, "retired-checkout").dir, "checkout"));
  const gone = tick(r);
  assert.notEqual(gone.status, 0);
  assert.equal(gone.logged.length, 1, gone.logged.join("\n"));
  assert.ok(gone.logged[0]!.includes(join(r.checkout, REFRESH_INSTALLER)), gone.logged[0]);
  assert.deepEqual(serving(r), serve);
  const restarted = spawnSync(agentProgram(w), ["gh-broker", "serve"], { encoding: "utf8", env: w.env });
  assert.equal(restarted.status, 0, `the serving copy still starts: ${restarted.stderr}`);
});

test("W1-T17303: an install lock left by a run that died is taken over, and a finished install leaves none", (t) => {
  const r = refreshWorld(t);
  const { w, source } = r;
  assert.equal(installBroker(w, source).status, 0);
  const lock = join(w.home, "Library/Application Support/remudero/gh-read-broker.install-lock");
  // The lock is a link to a pid, so a dangling one is still there: look at the directory, not through the link.
  const locked = (): boolean => readdirSync(dirname(lock)).includes(basename(lock));
  assert.equal(locked(), false, "a finished install leaves no lock");
  const dead = spawnSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(dead, lock);
  const v2 = nextBrokerVersion(source, "v2");
  const run = tick(r);
  assert.equal(run.status, 0, run.logged.join("\n"));
  assert.equal(current(w), v2);
  assert.equal(locked(), false);
});
