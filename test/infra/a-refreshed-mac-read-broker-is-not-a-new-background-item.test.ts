import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GitRepo } from "#test/helpers/git-repo.js";
import {
  agentFileProgram, agentProgram, allLaunchctlCalls, asInstalledBeforeTheLauncher, brokerInstallWorld, brokerSource, fileLines, installBrokerWithin,
  lastServedFrom, loadedDomains, MAC_BROKER_LABEL, nextBrokerVersion, snapshotTree, WORLD, type BrokerInstallWorld, type InstallerRun,
} from "#test/helpers/mac-read-broker-install-world.js";

// W1-T18434 — the agent file named the installed copy, one directory per commit. Every refresh rewrote the file and
// loaded it again, and macOS announced a new background item each time. The agent now runs a launcher whose path and
// text never change. The REAL installer runs under /bin/bash in the shared fake account; no real launchd is reached.

const USER = `user/${process.getuid?.()}`;
const SERVICE = `${USER}/${MAC_BROKER_LABEL}`;
const install = (w: BrokerInstallWorld, source: GitRepo, ...args: string[]): InstallerRun => installBrokerWithin(w, source, 60_000, ...args);
const set = (w: BrokerInstallWorld, name: string): void => writeFileSync(join(w.state, name), "");
const read = (path: string): string => readFileSync(path, "utf8").trim();

/** What macOS identifies the item by: a file that is written again has another inode or modification time. */
function announced(w: BrokerInstallWorld): unknown {
  return [w.plist, w.launcher].map((path) => {
    const st = lstatSync(path);
    return { path, ino: st.ino, mtimeMs: st.mtimeMs, text: readFileSync(path, "utf8") };
  });
}

/** The calls since `from` that change something: looks and questions are left out. */
const changesSince = (w: BrokerInstallWorld, from: number): string[] =>
  allLaunchctlCalls(w).slice(from).filter((call) => !/^print(-disabled)? /.test(call));

function servingAccount(t: TestContext): { w: BrokerInstallWorld; source: GitRepo; v1: string } {
  const w = brokerInstallWorld(t);
  const source = brokerSource(t);
  const v1 = source.git("rev-parse", "HEAD");
  const first = install(w, source);
  assert.equal(first.status, 0, first.stderr);
  return { w, source, v1 };
}

test("W1-T18434 criterion 1: a refresh to a new commit restarts the loaded job and writes neither the agent file nor the program it names", (t) => {
  const { w, source, v1 } = servingAccount(t);
  assert.equal(agentFileProgram(w), w.launcher);
  assert.ok(lstatSync(w.launcher).isFile(), "a real file, which cannot resolve to another program");
  assert.equal(basename(w.launcher), "remudero-gh-read-broker", "the name macOS shows says what runs");
  assert.doesNotMatch(`${readFileSync(w.plist, "utf8")}${readFileSync(w.launcher, "utf8")}`, /[0-9a-f]{40}/, "neither names a commit");
  const before = announced(w);

  let previous = v1;
  for (const text of ["v2", "v3"]) {
    const next = nextBrokerVersion(source, text);
    const from = allLaunchctlCalls(w).length;
    const done = install(w, source, "--if-drifted");
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(announced(w), before, "both files are the very files the first install wrote");
    assert.deepEqual(changesSince(w, from), [`kill SIGTERM ${SERVICE}`], "one restart of the loaded job: no stop, no load");
    assert.equal(lastServedFrom(w), realpathSync(join(w.copies, next)), "launchd's job serves the new copy");
    assert.ok(fileLines(join(w.state, "copies-at-restart")).includes(previous), "the previous copy was there until the new one served");
    assert.deepEqual(readdirSync(w.copies).sort(), ["current", next].sort(), "and is gone afterwards");
    assert.equal(read(join(w.copies, "current")), next);
    previous = next;
  }

  // The dry run says the same.
  nextBrokerVersion(source, "v4");
  const files = snapshotTree(w.home);
  const dry = install(w, source, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.includes(`would only run: launchctl kill SIGTERM ${SERVICE}`), dry.stdout);
  assert.ok(!dry.stdout.includes(`would write ${w.plist}`), dry.stdout);
  assert.deepEqual(snapshotTree(w.home), files);
});

test("W1-T18434 criterion 1: a job launchd holds back after the signal is started at once", (t) => {
  const { w, source } = servingAccount(t);
  const v2 = nextBrokerVersion(source, "v2");
  set(w, WORLD.respawnHeldBack);
  const from = allLaunchctlCalls(w).length;
  const done = install(w, source);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(changesSince(w, from), [`kill SIGTERM ${SERVICE}`, `kickstart ${SERVICE}`]);
  assert.equal(lastServedFrom(w), realpathSync(join(w.copies, v2)));
});

test("W1-T18434 criterion 2: an agent file that names a copy is moved to the launcher by the next refresh, once, with no source change", (t) => {
  const { w, source, v1 } = servingAccount(t);
  asInstalledBeforeTheLauncher(w);
  assert.equal(agentFileProgram(w), join(w.copies, v1, "bin/rmd"));

  const from = allLaunchctlCalls(w).length;
  const moved = install(w, source, "--if-drifted");
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(moved.stdout, /refreshing the broker: the agent file .* not the launcher/);
  assert.equal(agentFileProgram(w), w.launcher);
  assert.equal(changesSince(w, from).filter((call) => call.startsWith("bootstrap ")).length, 1, "it is loaded again this one time");
  assert.equal(lastServedFrom(w), realpathSync(join(w.copies, v1)));

  const settled = announced(w);
  const calm = install(w, source, "--if-drifted");
  assert.match(calm.stdout, /nothing to do$/m);
  nextBrokerVersion(source, "v2");
  assert.equal(install(w, source, "--if-drifted").status, 0);
  assert.deepEqual(announced(w), settled);
});

test("W1-T18434 criterion 2: a launcher that is gone, changed, or names another copy than the serving one is put right", (t) => {
  const { w, source, v1 } = servingAccount(t);
  const text = readFileSync(w.launcher, "utf8");
  for (const [damage, why] of [
    [() => rmSync(w.launcher), /the launcher .* is missing or is not the one/],
    [() => writeFileSync(w.launcher, "#!/bin/bash\nexit 1\n"), /the launcher .* is missing or is not the one/],
    [() => rmSync(w.starts), /the launcher runs no copy, not the serving copy/],
    [() => writeFileSync(w.starts, `${"a".repeat(40)}\n`), /the launcher runs a{40}, not the serving copy/],
  ] as const) {
    damage();
    const healed = install(w, source, "--if-drifted");
    assert.equal(healed.status, 0, healed.stderr);
    assert.match(healed.stdout, why);
    assert.equal(readFileSync(w.launcher, "utf8"), text);
    assert.equal(agentProgram(w), join(w.copies, v1, "bin/rmd"));
    assert.deepEqual(readdirSync(w.copies).sort(), ["current", v1].sort());
  }
});

test("W1-T18434 criterion 3: a new copy that does not serve is switched back to the previous one without a load", (t) => {
  const { w, source, v1 } = servingAccount(t);
  const before = announced(w);
  const broken = nextBrokerVersion(source, "BROKEN v2");
  const from = allLaunchctlCalls(w).length;
  const failed = install(w, source, "--if-drifted", "--heartbeat-wait", "1");
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /the new agent wrote no heartbeat/);
  assert.ok(failed.stderr.includes(`the previous agent is back, running ${join(w.copies, v1, "bin/rmd")}`), failed.stderr);
  assert.deepEqual(changesSince(w, from).filter((call) => !call.startsWith("kill ")), []);
  assert.equal(lastServedFrom(w), realpathSync(join(w.copies, v1)));
  assert.equal(existsSync(join(w.copies, broken)), false);
  assert.deepEqual([read(w.starts), read(join(w.copies, "current"))], [v1, v1]);
  assert.deepEqual(announced(w), before);

  // A job that does not end on the signal: the old broker is never cut off, and the failure says what may be wrong.
  nextBrokerVersion(source, "v3");
  set(w, WORLD.killIgnored);
  const stuck = install(w, source, "--heartbeat-wait", "1");
  assert.equal(stuck.status, 1, stuck.stdout);
  assert.ok(stuck.stderr.includes(`launchd did not restart ${SERVICE} within 1s`), stuck.stderr);
  assert.ok(stuck.stderr.trimEnd().endsWith(`Start it with: launchctl kickstart -k ${SERVICE}`), stuck.stderr);
  assert.equal(read(w.starts), v1);
  assert.equal(existsSync(join(w.state, "launchd-broker")), true, "the old broker still runs");
  assert.deepEqual(readdirSync(w.copies).sort(), ["current", v1].sort());
});

test("W1-T18434 criterion 3: a job that is not running or does not answer is loaded again, not restarted", (t) => {
  const { w, source } = servingAccount(t);
  rmSync(join(w.state, "launchd-broker"));
  const v2 = nextBrokerVersion(source, "v2");
  const from = allLaunchctlCalls(w).length;
  const done = install(w, source);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(changesSince(w, from).map((call) => call.split(" ")[0]), ["bootout", "bootout", "bootstrap"]);
  assert.deepEqual(loadedDomains(w), [USER]);
  assert.equal(agentProgram(w), join(w.copies, v2, "bin/rmd"));
  assert.equal(dirname(w.starts), dirname(w.launcher));
});
