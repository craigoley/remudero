// W1-T13410: a clone that cannot fetch is counted by the beat and raised once.
// Criteria 1 and 2 run the real script with real git: an install clone whose remote `origin` is a
// local bare repository. Criteria 3 to 6 drive the gardener pass with fixture beats.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixedClock } from "#src/lib/clock.js";
import type { Escalation, OpenIssue } from "#src/lib/escalate.js";
import { CLONE_GC_RAISE_AFTER_MS, hostPageIssues, parseHeartbeatPayload, runHostResourcePass, runHostResourcePassAsync, type HostResourcePorts } from "#src/lib/host-resource-gardener.js";
import { meaningOfStep } from "#src/lib/ledger-steps.js";
import { mountedGcFixture, runBeat } from "#test/helpers/fleet-heartbeat-harness.js";
import { installFixtureDuGuard } from "#test/helpers/fixture-du.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const BRANCH = "heartbeat-fixture";
const SCRIPT_REL = "scripts/fleet-heartbeat.sh";
const REAL_GIT = String(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout).trim();
const IDENTITY_ENV = {
  GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
  GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
  GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
  GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
};

interface Fx {
  dir: string;
  rmdRoot: string;
  binDir: string;
  bare: GitRepo;
  install: GitRepo;
  script: string;
  cleanup: () => void;
}

function fixture(): Fx {
  const dir = mkdtempSync(join(tmpdir(), "rmd-hbclone-"));
  const rmdRoot = join(dir, "root");
  const binDir = join(dir, "stubbin");
  for (const d of [join(rmdRoot, "state"), join(dir, "home"), join(dir, "tmp"), binDir]) mkdirSync(d, { recursive: true });
  installFixtureDuGuard(binDir, [dir]);
  // Beat 1 of every 1000 walks no consumer, so each run publishes one beat.
  writeFileSync(join(rmdRoot, "state", "heartbeat-count.txt"), "1\n");

  const bare = gitRepo({ bare: true, kind: "hbclone-remote" });
  const install = gitRepo({ kind: "hbclone-install" });
  mkdirSync(join(install.dir, "scripts"), { recursive: true });
  const script = join(install.dir, SCRIPT_REL);
  copyFileSync(join(REPO_ROOT, SCRIPT_REL), script);
  chmodSync(script, 0o755);
  install.git("add", SCRIPT_REL);
  install.git("commit", "--quiet", "-m", "the install carries the beat");
  install.addRemote("origin", bare.dir);
  install.git("push", "--quiet", "origin", "main");
  install.git("fetch", "--quiet", "origin");
  const cleanup = (): void => {
    for (const d of [dir, bare.dir, install.dir]) rmSync(d, { recursive: true, force: true });
  };
  return { dir, rmdRoot, binDir, bare, install, script, cleanup };
}

function beat(f: Fx, env: Record<string, string> = {}) {
  return spawnSync("bash", [f.script], {
    encoding: "utf8",
    // A backstop for the suite only: a beat that never ends fails here instead of hanging the file.
    timeout: 120_000,
    env: {
      ...process.env,
      PATH: `${f.binDir}:${process.env.PATH ?? ""}`,
      HOME: join(f.dir, "home"),
      TMPDIR: join(f.dir, "tmp"),
      RMD_ROOT: f.rmdRoot,
      RMD_HEARTBEAT_BRANCH: BRANCH,
      RMD_HEARTBEAT_DOCKER: join(f.binDir, "no-such-runtime"),
      RMD_HEARTBEAT_CONTAINER: "none",
      RMD_CONSUMER_EVERY: "1000",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      ...env,
    },
  });
}

const field = (payload: string, key: string): string | undefined => {
  const line = payload.split("\n").find((l) => l.startsWith(`${key}=`));
  return line === undefined ? undefined : line.slice(key.length + 1);
};

const git = (dir: string, args: string[], env: Record<string, string> = {}, input?: string) =>
  spawnSync(REAL_GIT, ["-C", dir, ...args], { encoding: "utf8", input, env: { ...process.env, ...IDENTITY_ENV, ...env } });

const refListing = (r: GitRepo): string => git(r.dir, ["for-each-ref", "--format=%(objectname) %(refname)"]).stdout;

/** Point each ref at a commit that only a removed object directory held. */
function danglingRefs(f: Fx, names: string[]): string {
  const store = join(f.dir, "removed-objects");
  mkdirSync(store);
  const env = { GIT_OBJECT_DIRECTORY: store };
  const blob = git(f.install.dir, ["hash-object", "-w", "--stdin"], env, "a lost object\n").stdout.trim();
  const tree = git(f.install.dir, ["mktree"], env, `100644 blob ${blob}\tlost.txt\n`).stdout.trim();
  const commit = git(f.install.dir, ["commit-tree", tree, "-m", "lost"], env).stdout.trim();
  assert.match(commit, /^[0-9a-f]{40,64}$/, "fixture sanity: the removed store built a commit");
  for (const name of names) assert.equal(git(f.install.dir, ["update-ref", name, commit], env).status, 0);
  rmSync(store, { recursive: true, force: true });
  return commit;
}

test("W1-T13410 criterion 1: invariant:the-count-is-read-not-constant — a clone whose refs resolve publishes 0 and none, two refs naming a missing id publish 2 and the first ref, and the probe changes no ref", () => {
  const f = fixture();
  try {
    const clean = beat(f, { RMD_HEARTBEAT_DRY_RUN: "1" });
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(field(clean.stdout, "unresolvable_refs"), "0", "every ref resolves");
    assert.equal(field(clean.stdout, "unresolvable_ref_first"), "none");

    danglingRefs(f, ["refs/remotes/origin/lost-b", "refs/heads/lost-a"]);
    const before = refListing(f.install);
    assert.match(before, /refs\/heads\/lost-a/, "fixture sanity: for-each-ref lists the dangling refs");
    const dangling = beat(f, { RMD_HEARTBEAT_DRY_RUN: "1" });
    assert.equal(dangling.status, 0, dangling.stderr);
    assert.equal(field(dangling.stdout, "unresolvable_refs"), "2");
    assert.equal(field(dangling.stdout, "unresolvable_ref_first"), "refs/heads/lost-a", "the first such ref in for-each-ref order");
    assert.equal(refListing(f.install), before, "the probe changes no ref");
  } finally {
    f.cleanup();
  }
});

test("W1-T15641 criterion 1: W1-T13410 criterion 2: invariant:the-count-is-bounded — a cat-file that does not end inside the BACKSTOP is stopped, the beat publishes unknown and its other fields", () => {
  const f = fixture();
  const pidFile = join(f.dir, "sleeper.pid");
  const slowRead = join(f.dir, "slow-first-read");
  try {
    writeFileSync(join(f.binDir, "git"), [
      "#!/usr/bin/env bash",
      // The probe's first read is slower than the 1 s backstop, as on a loaded host: only the handshake below keeps
      // the sleeping cat-file reachable inside the bound.
      `case " $* " in *" cat-file --batch-check "*) echo $$ > ${JSON.stringify(pidFile)}; exec sleep 300 ;; *" for-each-ref "*) sleep 1.5; : > ${JSON.stringify(slowRead)} ;; esac`,
      `exec ${JSON.stringify(REAL_GIT)} "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    // A handshake `timeout`: its DURATION clock starts once the sleeping cat-file has written its pid, so the bound
    // measures the stop of a probe that reached the sleeper, never how fast the host started processes before it.
    writeFileSync(join(f.binDir, "timeout"), [
      "#!/usr/bin/env bash",
      'duration="$1"; shift',
      '"$@" & child=$!',
      `until [ -e ${JSON.stringify(pidFile)} ] || ! kill -0 "$child" 2>/dev/null; do sleep 0.05; done`,
      '( sleep "$duration"; kill -TERM "$child" 2>/dev/null ) & killer=$!',
      'wait "$child"; status=$?',
      'kill "$killer" 2>/dev/null',
      'exit "$status"',
      "",
    ].join("\n"), { mode: 0o755 });
    danglingRefs(f, ["refs/heads/lost-a"]);
    const r = beat(f, { RMD_HEARTBEAT_REFS_BACKSTOP_S: "1", GH_TOKEN: "fixture-token" });
    assert.equal(r.signal, null, `the beat ended by itself: ${r.stderr}`);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(existsSync(slowRead), "positive control: the probe's first git read outlasted the 1 s backstop");
    assert.ok(existsSync(pidFile), "fixture sanity: the probe reached the sleeping cat-file");

    const published = f.bare.git("show", `${BRANCH}:heartbeat.txt`);
    assert.equal(field(published, "unresolvable_refs"), "unknown", "a probe that did not finish is unknown, never 0");
    assert.equal(field(published, "unresolvable_ref_first"), "none");
    for (const key of ["beat_ts", "beat_host", "gc_verdict", "install_dir", "daemon_verdict"]) {
      assert.notEqual(field(published, key), undefined, `the beat still publishes ${key}`);
    }
  } finally {
    if (existsSync(pidFile)) spawnSync("kill", [readFileSync(pidFile, "utf8").trim()]);
    f.cleanup();
  }
});

const HOST = "azure";
const INSTALL = "/home/fleet/daemon-install";

function garden(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-hbclone-garden-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const escalations: Escalation[] = [];
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let beats: Array<{ host: string; payload: string }> = [];
  const ports: HostResourcePorts = {
    stateDir,
    clock: fixedClock(Date.parse("2026-11-17T16:00:00Z")),
    log: (step, extra) => rows.push({ step, extra }),
    readHeartbeats: () => beats,
    planOrigins: () => [],
    escalate: (e) => {
      escalations.push(e);
      return `https://issue/${escalations.length}`;
    },
  };
  const read = (lines: Array<Record<string, string>>): void => {
    beats = lines.map((l) => ({ host: l["host"] ?? HOST, payload: Object.entries({ install_dir: INSTALL, ...l }).filter(([k]) => k !== "host").map(([k, v]) => `${k}=${v}`).join("\n") }));
  };
  const pass = (...lines: Array<Record<string, string>>): void => {
    read(lines);
    runHostResourcePass(ports);
  };
  const passAsync = async (...lines: Array<Record<string, string>>): Promise<void> => {
    read(lines);
    await runHostResourcePassAsync(ports);
  };
  const count = (step: string): number => rows.filter((r) => r.step === step).length;
  return { stateDir, escalations, rows, pass, passAsync, ports, count };
}

const at = (minutes: number): string => new Date(Date.parse("2026-11-17T14:00:00Z") + minutes * 60_000).toISOString();

test("W1-T13410 criterion 3: invariant:one-incident-per-episode — a count above zero raises once per host and episode, 0 ends it, unknown and a missing field do neither", (t) => {
  const g = garden(t);
  const refs = (minutes: number, n: string) => ({ beat_ts: at(minutes), unresolvable_refs: n, unresolvable_ref_first: "refs/remotes/origin/heartbeat-azure" });
  g.pass(refs(0, "1"));
  g.pass(refs(0, "1"));
  g.pass(refs(5, "2"));
  assert.equal(g.escalations.length, 1, "one escalation for the episode");
  assert.equal(g.escalations[0]!.taskId, `host-clone-refs-${HOST}`);
  assert.equal(g.escalations[0]!.class, "MANUAL");
  assert.equal(g.escalations[0]!.headDedup, "independent");
  assert.deepEqual(g.escalations[0]!.options.map((o) => o.kind?.type), ["operator-only"]);
  assert.equal(g.count("host_resource.clone_refs_unresolvable"), 1);

  g.pass(refs(10, "unknown"));
  g.pass({ beat_ts: at(15) });
  g.pass(refs(20, "3"));
  assert.equal(g.escalations.length, 1, "unknown and a missing field do not end the episode");
  assert.equal(g.count("host_resource.clone_refs_recovered"), 0);

  g.pass(refs(25, "0"));
  g.pass(refs(30, "0"));
  assert.equal(g.count("host_resource.clone_refs_recovered"), 1, "the first count of 0 ends the episode once");
  g.pass(refs(20, "4"));
  assert.equal(g.escalations.length, 1, "an older beat cannot open an episode");
  g.pass(refs(35, "1"));
  assert.equal(g.escalations.length, 2, "a later count above zero raises again");
  g.pass({ host: "mini", ...refs(35, "1") });
  assert.equal(g.escalations.length, 3, "episodes belong to each host");
  assert.equal(g.count("host_resource.clone_refs_unresolvable"), 3);

  // An old state file with no clone key loads and keeps its other episodes.
  const g2 = garden(t);
  writeFileSync(join(g2.stateDir, "host-resource-state.json"), JSON.stringify({ episodes: {}, filed: {}, acrLogin: {}, stateBackup: {} }));
  g2.pass(refs(0, "1"));
  assert.equal(g2.escalations.length, 1);
  // An unreadable state file starts every episode again.
  const g3 = garden(t);
  writeFileSync(join(g3.stateDir, "host-resource-state.json"), "{ not json");
  g3.pass(refs(0, "1"));
  assert.equal(g3.escalations.length, 1);
});

test("W1-T13410 criterion 4: the escalation names the host, the install dir, the count, the first ref and the refetch command, and says not to delete other refs without a look", (t) => {
  const g = garden(t);
  g.pass({ beat_ts: at(0), unresolvable_refs: "2", unresolvable_ref_first: "refs/remotes/origin/heartbeat-azure" });
  const detail = g.escalations[0]!.detail;
  for (const part of [HOST, INSTALL, "2 refs", "refs/remotes/origin/heartbeat-azure"]) assert.ok(detail.includes(part), `the text names ${part}: ${detail}`);
  assert.ok(
    detail.includes(`git -C ${INSTALL} -c gc.auto=0 -c maintenance.auto=false fetch --refetch --no-tags origin '+refs/heads/heartbeat-azure:refs/remotes/origin/heartbeat-azure'`),
    detail,
  );
  assert.match(detail, /Do not delete a local branch, a tag or a refs\/rmd-dispatch ref without a look/);

  const other = garden(t);
  other.pass({ beat_ts: at(0), unresolvable_refs: "1", unresolvable_ref_first: "refs/rmd-dispatch/W1-T1" });
  const text = other.escalations[0]!.detail;
  assert.ok(!text.includes("fetch --refetch"), "no refetch command for a ref that is not a tracking ref");
  assert.match(text, /Look at refs\/rmd-dispatch\/W1-T1 first.*do not delete it/);
});

test("W1-T13410 criterion 5: invariant:a-gc-log-that-stays-is-raised-once — the same reason across the set time raises once, a changed reason starts the time again, ok ends the episode", (t) => {
  const g = garden(t);
  const step = CLONE_GC_RAISE_AFTER_MS / 60_000;
  const reasonA = "fatal: bad object refs/remotes/origin/heartbeat-azure";
  const gc = (minutes: number, reason: string) => ({ beat_ts: at(minutes), gc_verdict: "DISABLED — .git/gc.log is present, automatic gc will not run until it is removed", gc_disabled_reason: reason });
  g.pass(gc(0, reasonA));
  g.pass(gc(step - 5, reasonA));
  assert.equal(g.escalations.length, 0, "no raise before the set time");
  g.pass(gc(step - 1, "error: another reason"));
  g.pass(gc(step + 5, "error: another reason"));
  assert.equal(g.escalations.length, 0, "a changed reason starts the time again");
  g.pass(gc(2 * step - 1, "error: another reason"));
  assert.equal(g.escalations.length, 1, "the same reason across the set time raises");
  g.pass(gc(2 * step + 30, "error: another reason"));
  assert.equal(g.escalations.length, 1, "once per episode");
  const e = g.escalations[0]!;
  assert.equal(e.taskId, `host-clone-gc-${HOST}`);
  assert.ok(e.detail.includes("error: another reason"), "the text carries git's own first line");
  assert.ok(e.detail.includes(`rm ${INSTALL}/.git/gc.log`), "and the command that removes the file");
  assert.equal(g.count("host_resource.clone_gc_disabled"), 1);

  g.pass({ beat_ts: at(3 * step + 1), gc_verdict: "ok", gc_disabled_reason: "none" });
  assert.equal(g.count("host_resource.clone_gc_recovered"), 1);
  g.pass(gc(3 * step + 5, reasonA));
  g.pass(gc(4 * step + 5, reasonA));
  assert.equal(g.escalations.length, 2, "a new episode raises again");
});

test("W1-T13410 criterion 6: meaningOfStep returns a row for each of the four new host_resource steps", () => {
  for (const step of ["clone_refs_unresolvable", "clone_refs_recovered", "clone_gc_disabled", "clone_gc_recovered"]) {
    const row = meaningOfStep(`host_resource.${step}`);
    assert.ok(row, `host_resource.${step} is registered`);
    assert.deepEqual(row.writer, ["observeCloneHealth"]);
  }
});

const TREE = "/mnt/fleet/remudero";
const OTHER_TREE = "/mnt/fleet/managed repos/other";
const GC_REASON = "error: unable to write packed objects";
const GC_MINUTES = 30;

function gcRow(tree: string, verdict: string, persistent: string, reason?: string): string {
  return `${tree} mounters=remudero-daemon verdict=${verdict} source=docker gc_log=${reason === undefined ? "absent" : "present"} ` +
    `leftovers=none persistent=${persistent} loose_count=1 loose_bytes=40 loose_count_delta=0 loose_bytes_delta=0` +
    (reason === undefined ? "" : ` gc_log_reason=${reason}`);
}

test("W1-T19696 criterion 1: a persistent gc.log on a mounted tree raises once, naming that tree and not the install dir", (t) => {
  const { tree, opts } = mountedGcFixture(t);
  const path = realpathSync(tree.dir);
  const reason = `${GC_REASON} (object=abc)`;
  writeFileSync(join(path, ".git/gc.log"), `${reason}\nsecond line\n`);
  const g = garden(t);
  const publish = () => {
    const beat = runBeat(opts);
    assert.equal(beat.status, 0, beat.stderr);
    const payload = parseHeartbeatPayload(beat.published);
    return Object.fromEntries(Object.entries(payload).filter(([key]) => key.startsWith("gc_") || key === "install_dir"));
  };
  const first = publish();
  assert.match(first.gc_verdict, /^first-seen — /);
  g.pass({ ...first, beat_ts: at(0) });
  const persistent = publish();
  assert.match(persistent.gc_verdict, /^UNHEALTHY — /);
  g.pass({ ...persistent, beat_ts: at(5) });
  g.pass({ ...persistent, beat_ts: at(5 + GC_MINUTES - 1) });
  assert.equal(g.escalations.length, 0);
  g.pass({ ...persistent, beat_ts: at(5 + GC_MINUTES) });
  g.pass({ ...persistent, beat_ts: at(5 + GC_MINUTES + 5) });

  assert.equal(g.escalations.length, 1);
  const [e] = g.escalations;
  const hash = createHash("sha256").update(path).digest("hex").slice(0, 12);
  assert.equal(e.taskId, `host-clone-gc-${HOST}-${hash}`);
  assert.equal(e.class, "MANUAL");
  assert.equal(e.headDedup, "independent");
  assert.deepEqual(e.options.map((option) => option.kind?.type), ["operator-only"]);
  assert.equal(e.options[0].detail, `repair the cause, then rm ${path}/.git/gc.log on ${HOST}`);
  for (const text of [e.summary, e.detail]) {
    for (const part of [HOST, path, reason]) assert.ok(text.includes(part), text);
    assert.ok(!text.includes(persistent.install_dir), text);
  }
  assert.ok(e.detail.includes(`rm ${path}/.git/gc.log`));
  assert.deepEqual(g.rows.filter((row) => row.step === "host_resource.clone_gc_disabled").map((row) => row.extra), [
    { host: HOST, ts: at(5 + GC_MINUTES), source: "gc_tree", tree: path, since: at(5), reason, issue_url: "https://issue/1" },
  ]);
});

test("W1-T19696 criterion 2: a DISABLED top-level verdict beside tree rows that read ok raises nothing", (t) => {
  const g = garden(t);
  const legacy = { gc_verdict: "DISABLED — .git/gc.log is present", gc_disabled_reason: GC_REASON };
  const gc_tree_1 = gcRow(TREE, "ok", "none");
  g.pass({ beat_ts: at(0), ...legacy, gc_tree_1 });
  g.pass({ beat_ts: at(GC_MINUTES), ...legacy, gc_tree_1 });
  assert.equal(g.escalations.length, 0);
  assert.equal(g.count("host_resource.clone_gc_disabled"), 0);
  g.pass({ beat_ts: at(2 * GC_MINUTES), ...legacy });
  assert.equal(g.escalations.length, 0, "the tree beats did not start a legacy episode");
});

test("W1-T19696 criterion 3: a first-seen gc.log on a mounted tree raises nothing yet", (t) => {
  const g = garden(t);
  g.pass({ beat_ts: at(0), gc_tree_1: gcRow(TREE, "first-seen", "none", GC_REASON) });
  assert.equal(g.escalations.length, 0);
  const gc_tree_1 = gcRow(TREE, "UNHEALTHY", "gc.log", GC_REASON);
  g.pass({ beat_ts: at(GC_MINUTES), gc_tree_1 });
  assert.equal(g.escalations.length, 0, "the first-seen row did not start the timer");
  g.pass({ beat_ts: at(2 * GC_MINUTES), gc_tree_1 });
  assert.equal(g.escalations.length, 1);
});

test("W1-T19696 criterion 4: a changed reason restarts only its own tree's set time, and two trees open two episodes", (t) => {
  const g = garden(t);
  const other = gcRow(OTHER_TREE, "UNHEALTHY", "gc.log,objects/maintenance.lock", GC_REASON);
  const both = (minutes: number, reason: string) => ({ beat_ts: at(minutes), gc_tree_1: gcRow(TREE, "UNHEALTHY", "gc.log", reason), gc_tree_2: other });
  const changed = "fatal: cannot repack after gc failure";
  g.pass(both(0, GC_REASON));
  g.pass(both(10, changed));
  g.pass(both(GC_MINUTES, changed));
  assert.equal(g.escalations.length, 1);
  assert.ok(g.escalations[0].summary.includes(OTHER_TREE));
  assert.equal(g.escalations[0].options[0].detail, `repair the cause, then rm '${OTHER_TREE}/.git/gc.log' on ${HOST}`);
  g.pass(both(GC_MINUTES + 9, changed));
  assert.equal(g.escalations.length, 1);
  g.pass(both(GC_MINUTES + 10, changed));
  g.pass(both(GC_MINUTES + 11, changed));
  assert.equal(g.escalations.length, 2);
  assert.ok(g.escalations[1].detail.includes(changed));
  assert.ok(g.escalations[1].summary.includes(TREE));
  assert.notEqual(g.escalations[0].taskId, g.escalations[1].taskId);
  assert.deepEqual(g.rows.filter((row) => row.step === "host_resource.clone_gc_disabled").map((row) => row.extra?.since), [at(0), at(10)]);
});

test("W1-T19696 criterion 5: a clean row ends its tree's episode once, and an unknown or absent row does not", (t) => {
  const g = garden(t);
  const gc_tree_1 = gcRow(TREE, "UNHEALTHY", "gc.log", GC_REASON);
  const gc_tree_2 = gcRow(OTHER_TREE, "ok", "none");
  const recovered = () => g.rows.filter((row) => row.step === "host_resource.clone_gc_recovered").map((row) => row.extra);
  g.pass({ beat_ts: at(0), gc_tree_1 });
  g.pass({ beat_ts: at(GC_MINUTES), gc_tree_1 });
  assert.equal(g.escalations.length, 1);
  g.pass({ beat_ts: at(35), gc_tree_1: `${TREE} mounters=remudero-daemon verdict=unknown source=docker reason=ENOTDIR` });
  g.pass({ beat_ts: at(40), gc_tree_2 });
  g.pass({ beat_ts: at(45), gc_verdict: "ok" });
  assert.deepEqual(recovered(), []);
  g.pass({ beat_ts: at(50), gc_tree_1 });
  g.pass({ beat_ts: at(50 + GC_MINUTES), gc_tree_1 });
  assert.equal(g.escalations.length, 1, "the original episode is still open");
  const clean = gcRow(TREE, "ok", "none");
  g.pass({ beat_ts: at(85), gc_tree_1: clean });
  g.pass({ beat_ts: at(90), gc_tree_1: clean });
  assert.deepEqual(recovered(), [{ host: HOST, ts: at(85), source: "gc_tree", tree: TREE }]);
  g.pass({ beat_ts: at(95), gc_tree_1 });
  assert.equal(g.escalations.length, 1);
  g.pass({ beat_ts: at(95 + GC_MINUTES), gc_tree_1 });
  assert.equal(g.escalations.length, 2, "persistent gc.log can open a fresh episode after recovery");
});

test("W1-T19696 criterion 6: invariant:a-beat-without-tree-rows-is-judged-as-before — a DISABLED beat with no tree rows raises once with the install-dir remedy", (t) => {
  const g = garden(t);
  const legacy = { gc_verdict: "DISABLED — .git/gc.log is present", gc_disabled_reason: GC_REASON };
  g.pass({ beat_ts: at(0), ...legacy });
  g.pass({ beat_ts: at(GC_MINUTES - 1), ...legacy });
  assert.equal(g.escalations.length, 0);
  g.pass({ beat_ts: at(GC_MINUTES), ...legacy });
  g.pass({ beat_ts: at(GC_MINUTES + 5), ...legacy });
  assert.equal(g.escalations.length, 1);
  assert.equal(g.escalations[0].taskId, `host-clone-gc-${HOST}`);
  assert.ok(g.escalations[0].detail.includes(`rm ${INSTALL}/.git/gc.log`));
  g.pass({ beat_ts: at(GC_MINUTES + 10), gc_verdict: "ok" });
  assert.deepEqual(g.rows.filter((row) => row.step === "host_resource.clone_gc_disabled" || row.step === "host_resource.clone_gc_recovered").map((row) => row.extra?.source), ["gc_verdict", "gc_verdict"]);
});

test("W1-T19696 criterion 7: invariant:a-clone-steps-keep-their-names — the two gc steps stay registered with writer observeCloneHealth", () => {
  for (const step of ["host_resource.clone_gc_disabled", "host_resource.clone_gc_recovered"]) {
    const row = meaningOfStep(step);
    assert.ok(row);
    assert.deepEqual(row.writer, ["observeCloneHealth"]);
    assert.match(row.meaning, /gc_tree_/);
    assert.ok(row.meaning.includes("`tree`"));
  }
});

test("W1-T19696 criterion 8: a leftover lock with no gc.log raises no gc escalation", (t) => {
  const g = garden(t);
  const lock = gcRow(TREE, "UNHEALTHY", "gc.log.lock").replace("leftovers=none", "leftovers=gc.log.lock@1700000000000000000");
  g.pass({ beat_ts: at(0), gc_tree_1: lock });
  g.pass({ beat_ts: at(GC_MINUTES), gc_tree_1: lock });
  assert.equal(g.escalations.length, 0);
  const gc_tree_1 = gcRow(TREE, "UNHEALTHY", "gc.log", GC_REASON);
  g.pass({ beat_ts: at(GC_MINUTES + 5), gc_tree_1 });
  g.pass({ beat_ts: at(2 * GC_MINUTES + 5), gc_tree_1 });
  assert.equal(g.escalations.length, 1);
  g.pass({ beat_ts: at(2 * GC_MINUTES + 10), gc_tree_1: lock });
  g.pass({ beat_ts: at(3 * GC_MINUTES + 10), gc_tree_1: lock });
  assert.equal(g.count("host_resource.clone_gc_recovered"), 1);
  assert.equal(g.escalations.length, 1);
});

const YOUNG_LOOSE_WARNING = "warning: There are too many unreachable loose objects; run 'git prune' to remove them.";

function gcPage(number: number, host = HOST, tree = TREE): OpenIssue {
  const treeId = createHash("sha256").update(tree).digest("hex").slice(0, 12);
  return { number, url: `https://issue/${number}`, body: `**Class:** MANUAL\n**Task:** host-clone-gc-${host}-${treeId}\n` };
}

test("young loose objects criterion 1: git's own size warning records a row and opens no page", (t) => {
  const g = garden(t);
  const gc_tree_1 = gcRow(TREE, "UNHEALTHY", "gc.log", YOUNG_LOOSE_WARNING);
  g.pass({ beat_ts: at(0), gc_tree_1 });
  g.pass({ beat_ts: at(GC_MINUTES - 1), gc_tree_1 });
  assert.equal(g.count("host_resource.clone_gc_disabled"), 0);
  g.pass({ beat_ts: at(GC_MINUTES), gc_tree_1 });
  g.pass({ beat_ts: at(2 * GC_MINUTES), gc_tree_1 });
  g.pass({ beat_ts: at(7 * 24 * 60), gc_tree_1 });
  assert.equal(g.escalations.length, 0);
  assert.deepEqual(g.rows.filter((row) => row.step === "host_resource.clone_gc_disabled").map((row) => row.extra), [
    { host: HOST, ts: at(GC_MINUTES), source: "gc_tree", tree: TREE, since: at(0), reason: YOUNG_LOOSE_WARNING },
  ]);
});

test("young loose objects criterion 2: a recovered tree closes its own open page", async (t) => {
  for (const saved of [false, true]) {
    for (const reason of [undefined, YOUNG_LOOSE_WARNING]) {
      await t.test(`${saved ? "saved" : "forgotten"} episode, ${reason ? "size warning" : "no gc.log"}`, async (t) => {
        const g = garden(t);
        const page = gcPage(1);
        const open = [page];
        const closes: Array<{ url: string; comment: string }> = [];
        Object.assign(g.ports, hostPageIssues({
          listOpen: async () => [...open],
          closeWithComment: async (url, comment) => { closes.push({ url, comment }); open.splice(open.findIndex((i) => i.url === url), 1); },
        }));
        if (saved) {
          const gc_tree_1 = gcRow(TREE, "UNHEALTHY", "gc.log", GC_REASON);
          g.pass({ beat_ts: at(0), gc_tree_1 });
          g.pass({ beat_ts: at(GC_MINUTES), gc_tree_1 });
          assert.equal(g.escalations.length, 1);
        }
        const gc_tree_1 = gcRow(TREE, reason ? "UNHEALTHY" : "ok", reason ? "gc.log" : "none", reason);
        await g.passAsync({ beat_ts: at(GC_MINUTES + 5), gc_tree_1 });
        await g.passAsync({ beat_ts: at(GC_MINUTES + 10), gc_tree_1 });
        assert.deepEqual(closes.map((c) => c.url), [page.url]);
        assert.ok(closes[0].comment.includes(HOST));
        assert.ok(closes[0].comment.includes(TREE));
        assert.match(closes[0].comment, /gc\.log/);
        assert.equal(open.length, 0);

        const previousEscalations = g.escalations.length;
        const broken = gcRow(TREE, "UNHEALTHY", "gc.log", GC_REASON);
        await g.passAsync({ beat_ts: at(60), gc_tree_1: broken });
        await g.passAsync({ beat_ts: at(90), gc_tree_1: broken });
        assert.equal(g.escalations.length, previousEscalations + 1, "a later gc failure pages again");
        open.push(page);
        await g.passAsync({ beat_ts: at(95), gc_tree_1 });
        assert.equal(closes.length, 2, "a later recovery in the same day closes its page too");
      });
    }
  }
});

test("young loose objects criterion 3: only the recovered tree's page closes, and a failed close is retried", async (t) => {
  const g = garden(t);
  const own = gcPage(1);
  const otherTree = gcPage(2, HOST, OTHER_TREE);
  const otherHost = gcPage(3, "mini");
  const open = [own, otherTree, otherHost];
  const attempts: string[] = [];
  let refuse = true;
  Object.assign(g.ports, hostPageIssues({
    listOpen: async () => [...open],
    closeWithComment: async (url) => {
      attempts.push(url);
      if (refuse) throw new Error("GitHub close refused");
      open.splice(open.findIndex((i) => i.url === url), 1);
    },
  }));
  await g.passAsync({ beat_ts: at(0), gc_tree_1: `${TREE} mounters=remudero-daemon verdict=unknown source=docker reason=ENOTDIR` });
  await g.passAsync({ beat_ts: at(5), gc_tree_1: gcRow(OTHER_TREE, "UNHEALTHY", "gc.log", GC_REASON) });
  await g.passAsync({ beat_ts: at(10) });
  assert.deepEqual(attempts, [], "unknown, absent and unhealthy rows close nothing");
  const recovered = { beat_ts: at(15), gc_tree_1: gcRow(TREE, "ok", "none") };
  await g.passAsync(recovered);
  assert.deepEqual(attempts, [own.url]);
  assert.deepEqual(open, [own, otherTree, otherHost]);
  const failure = g.rows.find((r) => r.step === "host_resource.failed" && r.extra?.stage === "close_page");
  assert.match(String(failure?.extra?.error), /GitHub close refused/);
  refuse = false;
  await g.passAsync(recovered);
  assert.deepEqual(attempts, [own.url, own.url], "the next pass retries even when the beat is unchanged");
  assert.deepEqual(open, [otherTree, otherHost]);
});

test("young loose objects criterion 4: another gc failure still opens one page", (t) => {
  for (const reason of ["fatal: bad object refs/remotes/origin/heartbeat-azure", "fatal: unable to read worktree HEAD", GC_REASON]) {
    const g = garden(t);
    const gc_tree_1 = gcRow(TREE, "UNHEALTHY", "gc.log", reason);
    g.pass({ beat_ts: at(0), gc_tree_1 });
    g.pass({ beat_ts: at(GC_MINUTES - 1), gc_tree_1 });
    assert.equal(g.escalations.length, 0);
    g.pass({ beat_ts: at(GC_MINUTES), gc_tree_1 });
    g.pass({ beat_ts: at(2 * GC_MINUTES), gc_tree_1 });
    assert.equal(g.escalations.length, 1, reason);
    const treeId = createHash("sha256").update(TREE).digest("hex").slice(0, 12);
    assert.equal(g.escalations[0].taskId, `host-clone-gc-${HOST}-${treeId}`);
    assert.ok(g.escalations[0].detail.includes(reason));
    assert.equal(g.count("host_resource.clone_gc_disabled"), 1);
  }
});
