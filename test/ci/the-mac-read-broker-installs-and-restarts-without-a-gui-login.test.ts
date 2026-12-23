import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { GH_BROKER_LAUNCH_AGENT } from "#src/lib/gh-read-broker-watch.js";
import { GH_BROKER_HEARTBEAT_INTERVAL_S } from "#src/lib/gh-read-broker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import type { GitRepo } from "#test/helpers/git-repo.js";
import {
  agentProgram, allLaunchctlCalls, asInstalledBeforeTheLauncher, brokerInstallWorld, brokerSource, fileLines, installBrokerWithin, lastServedFrom, loadedDomains,
  MAC_BROKER_INSTALLER, MAC_BROKER_LABEL, nextBrokerVersion, snapshotTree, STOP_TAKES_POLLS, WORLD, type BrokerInstallWorld, type InstallerRun,
} from "#test/helpers/mac-read-broker-install-world.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T13841 — after a reboot with nobody logged in at the screen there is no gui/<uid> domain, so the Mac read
// broker's agent could not be installed or started, and every session of the account shared the 180 s floor
// (2026-11-19, and again on 2026-12-15). The REAL installer and the REAL hook run under /bin/bash against a fake
// HOME, with a stand-in launchctl first on PATH that knows both domains. No real launchd, socket, agent file or
// broker is reached, and a `sudo` on that PATH records a call and refuses it.

const UID = process.getuid?.();
const USER = `user/${UID}`;
const GUI = `gui/${UID}`;
const inUser = `${USER}/${MAC_BROKER_LABEL}`;
const inGui = `${GUI}/${MAC_BROKER_LABEL}`;
const LOADER = `com.craigoley.agents-${UID}`;
/** An install here takes seconds; one that waits without a bound is killed and reads as a null status. */
const BOUND_MS = 120_000;

const install = (w: BrokerInstallWorld, source: GitRepo, ...args: string[]): InstallerRun => installBrokerWithin(w, source, BOUND_MS, ...args);
const set = (w: BrokerInstallWorld, name: string, text = ""): void => writeFileSync(join(w.state, name), text);
const operatorStart = (w: BrokerInstallWorld): string => `sudo launchctl bootstrap ${USER} ${w.plist}`;
const callsSince = (w: BrokerInstallWorld, from: number): string[] => allLaunchctlCalls(w).slice(from);
/** An install's calls once nothing is in its way: the start, the looks at the pid, and the boot loader. */
const startAndProve = (w: BrokerInstallWorld): string[] => [`bootstrap ${USER} ${w.plist}`, `print ${inUser}`, `print ${inUser}`, `print system/${LOADER}`];

/** One raw read at the real hook, as the fake account. */
function fireHook(w: BrokerInstallWorld): { status: number | null; stderr: string } {
  const r = spawnSync("/bin/bash", [join(REPO_ROOT, "hooks/deny-floor.sh")], {
    input: JSON.stringify({ tool_input: { command: "gh pr view 7" } }), encoding: "utf8",
    env: { ...w.env, RMD_GH_CACHE_HOME: join(w.home, ".cache"), XDG_CACHE_HOME: join(w.home, ".cache"), RMD_GH_COOLDOWN_S: "180", RMD_DENY_FLOOR_ONLY: "gh-read" },
  });
  return { status: r.status, stderr: r.stderr };
}

/** The agent file as the installer before this task wrote it: the same file with no session type. */
function asAnEarlierInstallWroteIt(plist: string): string {
  const text = readFileSync(plist, "utf8");
  const earlier = text.replace(/ *<key>LimitLoadToSessionType<\/key><string>Background<\/string>\n/, "");
  assert.notEqual(earlier, text, "the installed file declared the session type");
  return earlier;
}

/** The same agent file as `plutil` writes it, the form `plutil -insert` and PlistBuddy leave a file in: keys sorted,
 *  tabs, and every value on the line after its key. */
function asPlutilWritesIt(plist: string): string {
  const text = readFileSync(plist, "utf8");
  const element = /<key>([^<]*)<\/key>|<(dict|array)>|<\/(?:dict|array)>|<(string|integer)>[^<]*<\/\3>|<true\/>/g;
  element.lastIndex = text.indexOf("<dict>");
  const value = (tabs: string): string => {
    const m = element.exec(text);
    assert.ok(m, "the agent file is whole");
    if (m[2] === undefined) return `${tabs}${m[0]}\n`;
    const entries: Array<{ key: string; lines: string }> = [];
    for (let at = element.lastIndex; ; at = element.lastIndex) {
      const next = element.exec(text);
      assert.ok(next, "the agent file is whole");
      if (next[0].startsWith("</")) break;
      if (next[1] === undefined) element.lastIndex = at;
      entries.push({ key: next[1] ?? "", lines: `${next[1] === undefined ? "" : `${tabs}\t${next[0]}\n`}${value(`${tabs}\t`)}` });
    }
    if (m[2] === "dict") entries.sort((a, b) => (a.key < b.key ? -1 : 1));
    return `${tabs}<${m[2]}>\n${entries.map((e) => e.lines).join("")}${tabs}</${m[2]}>\n`;
  };
  return `${text.slice(0, text.indexOf("<dict>"))}${value("")}</plist>\n`;
}

/** An account an earlier install left behind: its agent file names no session, and launchd has it loaded in gui/. */
function accountLoadedInGui(w: BrokerInstallWorld, source: GitRepo): void {
  const first = install(w, source);
  assert.equal(first.status, 0, first.stderr);
  writeFileSync(w.plist, asAnEarlierInstallWroteIt(w.plist));
  for (const args of [["bootout", inUser], ["bootstrap", GUI, w.plist]]) {
    const r = spawnSync("launchctl", args, { encoding: "utf8", env: w.env });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.deepEqual(loadedDomains(w), [GUI], "the agent is where the earlier installer put it");
}

test("W1-T13841 criterion 1: with no gui domain the installer writes a Background agent, starts it in the account's user domain and succeeds once the broker serves", (t) => {
  const w = brokerInstallWorld(t);
  const source = brokerSource(t);
  const sha = source.git("rev-parse", "HEAD");
  set(w, WORLD.noGuiDomain);

  const done = install(w, source);
  assert.equal(done.status, 0, `the install succeeds with nobody logged in at the screen: ${done.stderr}`);
  assert.doesNotMatch(done.stderr, /Bootstrap failed/);
  assert.match(readFileSync(w.plist, "utf8"), /<key>LimitLoadToSessionType<\/key><string>Background<\/string>/);
  assert.deepEqual(loadedDomains(w), [USER]);
  assert.equal(lastServedFrom(w), realpathSync(join(w.copies, sha)), "launchd started the broker from the installed copy");
  assert.equal(existsSync(w.heartbeat), true);
  assert.equal(readFileSync(join(w.copies, "current"), "utf8").trim(), sha);
  assert.match(done.stdout, /^Installed /m);
  assert.deepEqual(allLaunchctlCalls(w), [`print-disabled ${USER}`, `bootout ${inUser}`, `bootout ${inGui}`, `print ${inGui}`, ...startAndProve(w)], "every call it made, in order");

  // The stand-in answers the two starts that failed on the operator Mac as launchd did.
  const direct = (domain: string): { status: number | null; stderr: string } => spawnSync("launchctl", ["bootstrap", domain, w.plist], { encoding: "utf8", env: w.env });
  const gui = direct(GUI);
  assert.deepEqual([gui.status, gui.stderr], [125, "Bootstrap failed: 125: Domain does not support specified action\n"]);
  spawnSync("launchctl", ["bootout", inUser], { env: w.env });
  writeFileSync(w.plist, asAnEarlierInstallWroteIt(w.plist));
  const aqua = direct(USER);
  assert.deepEqual([aqua.status, aqua.stderr], [5, "Bootstrap failed: 5: Input/output error\n"]);

  // With that earlier file on disk and nothing loaded, as after the reboot, the same command restores the broker.
  const again = install(w, source);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(loadedDomains(w), [USER]);
});

test("W1-T13841 criterion 2: a broker started by hand is asked to stop before the start, and the install says so", (t) => {
  const w = brokerInstallWorld(t);
  const source = brokerSource(t);
  mkdirSync(dirname(w.heartbeat), { recursive: true });
  writeFileSync(w.heartbeat, `${GH_BROKER_HEARTBEAT_INTERVAL_S}\n`);
  set(w, WORLD.handBroker);

  const done = install(w, source, "--heartbeat-wait", "20");
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /stopped a broker launchd did not start/);
  assert.equal(existsSync(join(w.state, WORLD.handBroker)), false, "the hand-started broker is gone");
  assert.equal(fileLines(join(w.state, "stop-asked-from")).length, 1, "it was asked once, over its own socket");
  assert.equal(existsSync(join(w.state, "launchd-broker")), true, "and launchd's broker is the one serving");

  // Nobody else on the socket: nothing is asked to stop, and nothing is said about it.
  nextBrokerVersion(source, "v2");
  const quiet = install(w, source);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stdout, /launchd did not start/);
  assert.equal(fileLines(join(w.state, "stop-asked-from")).length, 1);

  // One that does not stop: nothing is replaced, and it is left serving.
  const stays = brokerInstallWorld(t);
  set(stays, WORLD.handBroker);
  set(stays, WORLD.handBrokerStays);
  const refused = install(stays, source, "--heartbeat-wait", "20");
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /a broker launchd did not start is serving this account and did not stop when asked, so nothing was replaced/);
  assert.equal(existsSync(stays.plist), false);
  assert.deepEqual(readdirSync(stays.copies), [], "no copy and no staging directory is left");
  assert.equal(allLaunchctlCalls(stays).some((call) => call.startsWith("bootstrap ")), false);
});

test("W1-T13841 criterion 2: a fresh heartbeat and an answer from a broker launchd did not start are not success, and the previous agent comes back", (t) => {
  const w = brokerInstallWorld(t);
  const source = brokerSource(t);
  const v1 = source.git("rev-parse", "HEAD");
  assert.equal(install(w, source).status, 0);
  const v2 = nextBrokerVersion(source, "v2");
  // Somebody starts one by hand between the stop and the start: it beats and answers, and launchd's own refuses
  // the socket and is started again and again.
  set(w, WORLD.handBrokerReturns);
  utimesSync(w.heartbeat, 1, 1);
  const failed = install(w, source, "--heartbeat-wait", "2");
  assert.equal(failed.status, 1, `an install whose broker never served reports failure: ${failed.stdout}`);
  assert.doesNotMatch(failed.stdout, /^Installed /m);
  assert.match(readFileSync(join(w.state, "agent.out"), "utf8"), /a broker is already serving/, "launchd's broker was refused the socket");
  assert.match(failed.stderr, /a heartbeat was written at .*, but not by the broker launchd started/);
  assert.ok(failed.stderr.includes(join(w.home, "Library/Logs/remudero-gh-read-broker.err.log")), "the agent's log is named");
  assert.equal(existsSync(join(w.copies, v2)), false, "the copy that never served is gone");
  assert.equal(agentProgram(w), join(w.copies, v1, "bin/rmd"), "the previous agent file is back");
  assert.equal(readFileSync(join(w.copies, "current"), "utf8").trim(), v1);
  assert.deepEqual(loadedDomains(w), [USER]);
});

test("W1-T13841 criterion 2: a broker launchd holds at one pid that beats but answers nothing is not success", (t) => {
  const w = brokerInstallWorld(t);
  set(w, WORLD.socketSilent);
  const failed = install(w, brokerSource(t), "--heartbeat-wait", "2");
  assert.equal(failed.status, 1, failed.stdout);
  assert.equal(existsSync(w.heartbeat), true, "it did beat");
  assert.equal(existsSync(join(w.state, "launchd-broker")), true, "and launchd did start it");
  assert.match(failed.stderr, /did not hold one pid and answer gh-broker status/);
  assert.equal(existsSync(join(w.copies, "current")), false, "nothing is recorded as serving");
});

test("W1-T13841 criterion 3: an agent an earlier install left in the gui domain is stopped there first, and the label is listed in the user domain alone", (t) => {
  const w = brokerInstallWorld(t);
  const source = brokerSource(t);
  accountLoadedInGui(w, source);
  set(w, STOP_TAKES_POLLS, "2\n");
  nextBrokerVersion(source, "v2");
  const from = allLaunchctlCalls(w).length;

  const done = install(w, source);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(loadedDomains(w), [USER], "one domain lists the label");
  assert.deepEqual(
    callsSince(w, from),
    [`print-disabled ${USER}`, `bootout ${inUser}`, `print ${inUser}`, `bootout ${inGui}`, `print ${inGui}`, `print ${inGui}`, `print ${inGui}`, ...startAndProve(w)],
    "it looked until launchd had let go of the gui agent, and only then started the new one",
  );

  // A gui agent that never goes away ends the install with its own service and its own start named.
  const stuck = brokerInstallWorld(t);
  accountLoadedInGui(stuck, source);
  set(stuck, STOP_TAKES_POLLS, "never\n");
  const before = snapshotTree(stuck.home);
  const refused = install(stuck, source, "--heartbeat-wait", "1");
  assert.equal(refused.status, 1, refused.stdout);
  assert.ok(refused.stderr.includes(`launchd still lists ${inGui} 1s after`), refused.stderr);
  assert.ok(refused.stderr.trimEnd().endsWith(`launchctl bootstrap ${GUI} ${stuck.plist}`), refused.stderr);
  assert.deepEqual(snapshotTree(stuck.home), before, "nothing on disk was replaced");
});

test("W1-T13841 criterion 3: the disabled check reads the user domain and names the command that enables the agent there", (t) => {
  const w = brokerInstallWorld(t);
  const source = brokerSource(t);
  set(w, "disabled", `disabled services = {\n\t"com.remudero.serve" => disabled\n\t"${MAC_BROKER_LABEL}" => disabled\n}\n`);
  const refused = install(w, source);
  assert.equal(refused.status, 1);
  assert.deepEqual(allLaunchctlCalls(w), [`print-disabled ${USER}`]);
  assert.ok(refused.stderr.includes(`run this installer again: launchctl enable ${inUser}\n`), refused.stderr);
});

test("W1-T13841 criterion 3: a failed install over an agent from an earlier install puts that agent back in the domain its file loads into, or says it is not running", (t) => {
  const source = brokerSource(t);
  const v1Program = (w: BrokerInstallWorld, sha: string): string => join(w.copies, sha, "bin/rmd");
  const v1 = source.git("rev-parse", "HEAD");
  const screen = brokerInstallWorld(t);
  accountLoadedInGui(screen, source);
  const headless = brokerInstallWorld(t);
  accountLoadedInGui(headless, source);
  // The second account was rebooted: nothing is loaded, and nobody is logged in at the screen.
  rmSync(join(headless.state, "loaded"));
  rmSync(join(headless.state, "launchd-broker"));
  set(headless, WORLD.noGuiDomain);
  nextBrokerVersion(source, "BROKEN v2");

  const back = install(screen, source, "--heartbeat-wait", "1");
  assert.equal(back.status, 1);
  assert.match(back.stderr, /the new agent wrote no heartbeat/);
  assert.ok(back.stderr.includes(`the previous agent is back, running ${v1Program(screen, v1)}`), back.stderr);
  assert.deepEqual(loadedDomains(screen), [GUI]);

  const notBack = install(headless, source, "--heartbeat-wait", "1");
  assert.equal(notBack.status, 1);
  assert.deepEqual(loadedDomains(headless), []);
  assert.match(notBack.stderr, /launchctl would not start it/);
  assert.ok(notBack.stderr.trimEnd().endsWith(`it is NOT running; at one, start it with: launchctl bootstrap ${GUI} ${headless.plist}`), notBack.stderr);
});

test("W1-T13841 criterion 3: an agent file plutil wrote declares the Background session too, so a failed install puts its agent back in the user domain", (t) => {
  const source = brokerSource(t);
  const v1 = source.git("rev-parse", "HEAD");
  const accounts = [
    (text: string): string => text,
    (text: string): string => text.replace("\t<string>Background</string>", "\t<array>\n\t\t<string>Background</string>\n\t</array>"),
  ].map((form) => {
    const w = brokerInstallWorld(t);
    assert.equal(install(w, source).status, 0);
    const text = form(asPlutilWritesIt(w.plist));
    assert.match(text, /\n\t<key>LimitLoadToSessionType<\/key>\n\t(<array>\n\t\t)?<string>Background<\/string>\n/);
    writeFileSync(w.plist, text);
    return { w, text };
  });
  nextBrokerVersion(source, "BROKEN v2");
  for (const { w, text } of accounts) {
    set(w, WORLD.noGuiDomain);
    const failed = install(w, source, "--heartbeat-wait", "1");
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /the new agent wrote no heartbeat/);
    assert.ok(failed.stderr.includes(`the previous agent is back, running ${join(w.copies, v1, "bin/rmd")}`), failed.stderr);
    assert.deepEqual(loadedDomains(w), [USER]);
    assert.equal(readFileSync(w.plist, "utf8"), text, "the agent file is back as it was");
    assert.equal(lastServedFrom(w), realpathSync(join(w.copies, v1)), "and its broker was started from the previous copy");
  }
});

test("W1-T13841 criterion 4: a start the account is not permitted to make ends the install with the exact operator command, and the copy and agent file stay for it", (t) => {
  const source = brokerSource(t);
  const sha = source.git("rev-parse", "HEAD");
  for (const text of ["Bootstrap failed: 1: Operation not permitted", "Not privileged to bootstrap service."]) {
    const w = brokerInstallWorld(t);
    set(w, WORLD.noGuiDomain);
    set(w, WORLD.startRefused, `${text}\n`);
    const refused = install(w, source);
    assert.equal(refused.status, 1, refused.stdout);
    assert.ok(refused.stderr.includes(`launchctl bootstrap failed: ${text}`), refused.stderr);
    assert.ok(refused.stderr.includes(`an operator starts the broker with: ${operatorStart(w)}\n`), refused.stderr);
    assert.equal(agentProgram(w), join(w.copies, sha, "bin/rmd"), "the agent file is in place");
    assert.equal(existsSync(join(w.copies, sha, "bin/rmd")), true, "and so is the copy it runs");
    assert.deepEqual(fileLines(join(w.state, "sudo-calls")), [], "the installer only names the command");
  }

  // Any other failure to start keeps the line it had, with no operator command.
  const other = brokerInstallWorld(t);
  set(other, "bootstrap-fails");
  const failed = install(other, source);
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stderr, /sudo launchctl/);
});

test("W1-T13841 criterion 4: after a success the installer says whether a root job loads the agent at boot, and names the operator command when none is listed", (t) => {
  const w = brokerInstallWorld(t);
  const source = brokerSource(t);
  const bootLine = (run: InstallerRun): string => {
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stdout.split("\n").filter((line) => line.startsWith("after a reboot:"));
    assert.equal(lines.length, 1, run.stdout);
    return lines[0]!;
  };
  const none = bootLine(install(w, source));
  assert.ok(none.includes(`no root job ${LOADER} is listed`) && none.endsWith(operatorStart(w)), none);

  set(w, WORLD.bootLoader, LOADER);
  const listed = bootLine(install(w, source));
  assert.ok(listed.includes(`the root job ${LOADER} is listed`) && listed.includes(USER), listed);
  assert.doesNotMatch(listed, /sudo/);

  // Another host names its loader.
  set(w, WORLD.bootLoader, "org.example.agents");
  assert.ok(bootLine(install(w, source, "--boot-loader", "org.example.agents")).includes("the root job org.example.agents is listed"));
  assert.equal(install(w, source, "--boot-loader").status, 2, "the flag needs a label");
});

test("W1-T13841 criterion 4: a dry run prints the domain, the session type, the loader it would look for and the operator command, and calls nothing", (t) => {
  const w = brokerInstallWorld(t);
  const dry = install(w, brokerSource(t), "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  for (const said of [
    "<key>LimitLoadToSessionType</key><string>Background</string>", `the agent loads into ${USER} as a Background agent`,
    `would run: launchctl bootout ${inGui} `, `would run: launchctl bootstrap ${USER} ${w.plist}`, `would run: launchctl print system/${LOADER},`, operatorStart(w),
  ]) assert.ok(dry.stdout.includes(said), `missing: ${said}\n${dry.stdout}`);
  assert.deepEqual(allLaunchctlCalls(w), [], "not one launchctl call, of any kind");
  assert.deepEqual(readdirSync(w.home), [], "and nothing under HOME");
});

test("W1-T13841 criterion 5: the hook reads the session type in the form plutil writes, alone or in an array, and nothing else that says Background counts", (t) => {
  const w = brokerInstallWorld(t);
  assert.equal(install(w, brokerSource(t)).status, 0);
  const plutil = asPlutilWritesIt(w.plist);
  const key = "\t<key>LimitLoadToSessionType</key>\n\t<string>Background</string>\n";
  assert.ok(plutil.includes(key));
  const as = (other: string): string => plutil.replace(key, other);
  const forms: Array<[what: string, text: string, background: boolean]> = [
    ["plutil's two lines", plutil, true],
    ["an array", as("\t<key>LimitLoadToSessionType</key>\n\t<array>\n\t\t<string>Aqua</string>\n\t\t<string>Background</string>\n\t</array>\n"), true],
    ["a comment between the key and its value", as(key.replace("</key>", "</key> <!-- no login -->")), true],
    ["no session type", as(""), false],
    ["the key in a comment", as(`\t<!--\n${key}\t-->\n`), false],
    ["another session beside another Background key", as("\t<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>\n\t<key>ProcessType</key>\n\t<string>Background</string>\n"), false],
    ["an array without it beside another Background key", as("\t<key>LimitLoadToSessionType</key>\n\t<array>\n\t\t<string>Aqua</string>\n\t</array>\n\t<key>ProcessType</key>\n\t<string>Background</string>\n"), false],
  ];
  utimesSync(w.heartbeat, 1, 1);
  assert.equal(fireHook(w).status, 0, "the first read takes the floor's one slot");
  for (const [what, text, background] of forms) {
    writeFileSync(w.plist, text);
    const lines = fireHook(w).stderr.trimEnd().split("\n");
    const last = lines.at(-1)!;
    assert.match(lines.at(-2)!, /is DOWN/, `${what}: one line follows the broker-down line`);
    if (background) assert.equal(last, `  No GUI login is needed: launchctl bootstrap ${USER} ${w.plist}`, what);
    else assert.match(last, /^ {2}Its agent loads only at a GUI login/, what);
  }
});

test("W1-T13841 criterion 5: with the agent file in place the broker-down refusal keeps its line and adds the start that works, and the hook asks launchd and the network nothing", (t) => {
  const w = brokerInstallWorld(t);
  const network = [ghShim(), ...["curl", "nc", "ssh"].map((command) => ghShim([], { command }))];
  w.env.PATH = [...network.map((tool) => tool.dir), w.env.PATH].join(delimiter);
  const fire = (): { status: number | null; stderr: string } => fireHook(w);
  const agent = join(w.home, GH_BROKER_LAUNCH_AGENT);
  const down = (detail: string): string => `  The read broker installed for this account is DOWN: ${detail}, so every session shares this floor. Restore it: bash ${MAC_BROKER_INSTALLER}`;
  /** The refusal from its broker-down line on. */
  const fromDownLine = (): string[] => {
    const refused = fire();
    assert.equal(refused.status, 2);
    const lines = refused.stderr.trimEnd().split("\n");
    const at = lines.findIndex((line) => line.includes("is DOWN"));
    assert.notEqual(at, -1, refused.stderr);
    return lines.slice(at);
  };
  mkdirSync(dirname(w.heartbeat), { recursive: true });
  assert.equal(fire().status, 0, "the first read takes the floor's one slot");
  const missing = down("no heartbeat was ever written");
  assert.deepEqual(fromDownLine(), [missing], "with no agent file the refusal is what it was");

  // The files are the installer's own: the one it writes now, then the one it wrote before this task.
  const dry = install(w, brokerSource(t), "--dry-run").stdout;
  mkdirSync(dirname(agent), { recursive: true });
  writeFileSync(agent, dry.slice(0, dry.indexOf("</plist>") + "</plist>\n".length));
  const background = `  No GUI login is needed: launchctl bootstrap ${USER} ${agent}`;
  assert.deepEqual(fromDownLine(), [missing, background]);
  writeFileSync(w.heartbeat, `${GH_BROKER_HEARTBEAT_INTERVAL_S}\n`);
  const twoDaysAgo = Date.now() / 1000 - 2 * 86_400 - 60;
  utimesSync(w.heartbeat, twoDaysAgo, twoDaysAgo);
  assert.deepEqual(fromDownLine(), [down("its last heartbeat was 2d 0h ago"), background], "a stale heartbeat reads the same");

  writeFileSync(agent, asAnEarlierInstallWroteIt(agent));
  const aqua = fromDownLine();
  assert.equal(aqua.length, 2);
  assert.equal(aqua[0], down("its last heartbeat was 2d 0h ago"));
  assert.match(aqua[1]!, /^ {2}Its agent loads only at a GUI login .*the installer rewrites it/);
  assert.ok(aqua[1]!.includes(agent));
  assert.doesNotMatch(aqua[1]!, /launchctl/, "a start that cannot work is not offered");

  assert.deepEqual(allLaunchctlCalls(w), [], "the hook ran no launchctl");
  assert.deepEqual(network.flatMap((tool) => tool.calls()), [], "and no network tool");
});

test("W1-T13841 criterion 7: invariant:the-broker-runs-as-its-own-account-with-no-stored-credential, the agent file names no other identity and no credential, and no other service is stopped, started or enabled", (t) => {
  const source = brokerSource(t);
  const w = brokerInstallWorld(t);
  w.env.GH_TOKEN = "fixture-not-a-token";
  w.env.GITHUB_TOKEN = "fixture-not-a-token";
  accountLoadedInGui(w, source);
  set(w, WORLD.handBroker);
  nextBrokerVersion(source, "v2");
  assert.equal(install(w, source).status, 0);
  const plist = readFileSync(w.plist, "utf8");
  nextBrokerVersion(source, "BROKEN v3");
  assert.equal(install(w, source, "--heartbeat-wait", "1").status, 1);
  // Only an agent that has to be loaded again can be refused its start: one that runs the launcher stays loaded.
  asInstalledBeforeTheLauncher(w);
  set(w, WORLD.startRefused, "Bootstrap failed: 1: Operation not permitted\n");
  assert.equal(install(w, source).status, 1);

  assert.doesNotMatch(plist, /UserName|GroupName|fixture-not-a-token/);
  const environment = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist);
  assert.ok(environment);
  assert.deepEqual([...environment[1]!.matchAll(/<key>([^<]*)<\/key>/g)].map((m) => m[1]), ["PATH", "HOME", "RMD_SELF_SYNC_DONE"]);

  const calls = allLaunchctlCalls(w);
  assert.ok(calls.length > 20, `the runs above stopped and started agents: ${calls.length} calls`);
  // Two questions name no service of their own: the disabled list, and whether the boot loader is there.
  const asks = new Set([`print-disabled ${USER}`, `print system/${LOADER}`]);
  for (const call of calls.filter((c) => !asks.has(c))) {
    assert.ok([`bootout ${inUser}`, `bootout ${inGui}`, `print ${inUser}`, `print ${inGui}`, `bootstrap ${USER} ${w.plist}`, `bootstrap ${GUI} ${w.plist}`, `kill SIGTERM ${inUser}`, `kickstart ${inUser}`].includes(call), `an unexpected call: ${call}`);
  }
  assert.deepEqual(fileLines(join(w.state, "sudo-calls")), [], "no run used sudo");

  // The one sudo the script holds adds a second account to the shared pace directory's ACL, as before this task.
  const code = readFileSync(MAC_BROKER_INSTALLER, "utf8").split("\n").filter((line) => !/^\s*#/.test(line));
  assert.deepEqual(code.filter((line) => /(^|[;&|]|\b(then|else|do)\b)\s*sudo\s/.test(line)).map((line) => /sudo [^;]*/.exec(line)![0]), ['sudo chmod +a "$acl_entry" "$pace_dir"']);
  assert.equal(code.some((line) => /(^|[^~E$])\/Library\//.test(line.replaceAll("$HOME/Library/", ""))), false, "no path under the system's /Library");
});
