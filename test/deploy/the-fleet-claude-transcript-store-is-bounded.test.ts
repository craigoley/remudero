/** Runs the real Azure janitor (deploy/rmd-host-cleanup.sh) over a fixture fleet Claude store (W1-T16297). */
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { age, enrollTranscriptStore, fixture, run, SCRIPT, type Fixture } from "#test/helpers/host-cleanup-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

assert.ok(existsSync(join(REPO_ROOT, SCRIPT)), "the janitor under test exists");

const DAY = 24;
const CONTAINER_PROJECTS = "/home/node/.claude/fleet-auth/claude/projects";
const QUIET = { RMD_CLEANUP_LIVE_CHECKOUTS: "", RMD_CLEANUP_AGENT_SCRATCH: "" };

function file(path: string, body = "payload\n"): string {
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); return path;
}
/** The store at its default location, <home>/.claude/fleet-auth/claude: no override names it. */
function store(fx: Fixture) {
  const root = join(fx.home, ".claude/fleet-auth/claude");
  const projects = join(root, "projects");
  /** A session transcript and a tool result beside it, the two shapes Claude Code writes under projects/. */
  const session = (dir: string, name: string, hours: number) => {
    const shapes = [file(join(projects, dir, `${name}.jsonl`), `{"session":"${name}"}\n`),
      file(join(projects, dir, name, "tool-results", "result.txt"), `tool output of ${name}\n`)];
    for (const p of shapes) age(p, hours);
    return shapes;
  };
  return { root, projects, session };
}
function lines(stdout: string, prefix: string): string[] {
  return stdout.split("\n").filter(l => l.startsWith(prefix));
}
function withFixture(body: (fx: Fixture) => void): void {
  const fx = fixture();
  try { body(fx); } finally { rmSync(fx.root, { recursive: true, force: true }); }
}
/** Every file under `dir` (minus `skip`), by relative path, with its bytes and mtime. */
function snapshot(dir: string, skip?: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (p === skip) continue;
      if (e.isDirectory()) { out.set(relative(dir, p) + "/", String(statSync(p).mtimeMs)); walk(p); }
      else out.set(relative(dir, p), `${statSync(p).mtimeMs} ${readFileSync(p, "base64")}`);
    }
  };
  walk(dir);
  return out;
}

test("W1-T16297 criterion 1: a full pass deletes fleet-store transcripts idle eight days, keeps two-day-old ones, logs and tallies them", () => {
  withFixture(fx => {
    const s = store(fx);
    const idle = s.session("-home-node-worktrees-run-a", "11111111-old", 8 * DAY);
    const recent = s.session("-home-node-worktrees-run-a", "22222222-new", 2 * DAY);
    const r = run(fx, QUIET);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const p of idle) {
      assert.equal(existsSync(p), false, p + r.stdout);
      assert.equal(lines(r.stdout, `REMOVE ${p}: `).length, 1, `one REMOVE line for ${p}\n${r.stdout}`);
    }
    for (const p of recent) {
      assert.ok(existsSync(p), p + r.stdout);
      assert.equal(lines(r.stdout, `REMOVE ${p}`).length, 0, r.stdout);
    }
    const total = r.stdout.match(new RegExp(
      `^rmd-host-cleanup: reclaim-total claude-fleet-transcripts ${s.projects.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: reclaimed \\d+ MB \\((\\d+) bytes\\) in 2 entries$`, "m"));
    assert.ok(total, "the store's own reclaim-total line\n" + r.stdout);
    assert.ok(Number(total[1]) > 0, total[0]);
    assert.ok(existsSync(s.projects), "projects/ itself stays");
  });
});

test("W1-T16297 criterion 2: an idle fleet-store transcript is kept when open, dry, disabled, or when docker or lsof is unreadable", () => {
  // Control: the same shape, unguarded, is deleted — every case below keeps what this one removes.
  withFixture(fx => {
    const [idle] = store(fx).session("-p", "control", 8 * DAY);
    const r = run(fx, QUIET);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(existsSync(idle), false, "the unguarded control is removed\n" + r.stdout);
  });
  for (const via of ["host", "container"] as const) {
    withFixture(fx => {
      const s = store(fx);
      const [held] = s.session("-p", `open-${via}`, 8 * DAY);
      const [gone] = s.session("-p", `beside-${via}`, 8 * DAY);
      writeFileSync(fx.lsofList, (via === "host" ? held : `${CONTAINER_PROJECTS}/-p/open-${via}.jsonl`) + "\n");
      const r = run(fx, QUIET);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.ok(existsSync(held), via + r.stdout);
      assert.match(r.stdout, new RegExp(`^KEEP ${held.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: held open by a process$`, "m"));
      assert.equal(existsSync(gone), false, "its idle neighbour still goes\n" + r.stdout);
    });
  }
  withFixture(fx => {
    const [kept] = store(fx).session("-p", "dry", 8 * DAY);
    const r = run(fx, { ...QUIET, DRY_RUN: "1" });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(existsSync(kept), r.stdout);
    assert.ok(r.stdout.includes(`DRYRUN would: rm -f -- ${kept}`), r.stdout);
  });
  withFixture(fx => {
    const s = store(fx);
    const kept = s.session("-p", "off", 60 * DAY);
    const r = run(fx, { ...QUIET, RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS: "0" });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const p of kept) assert.ok(existsSync(p), p + r.stdout);
    assert.equal(lines(r.stdout, `REMOVE ${s.projects}`).length, 0, r.stdout);
  });
  const blind: [string, Record<string, string>, RegExp][] = [
    ["docker", {}, /Docker mount snapshot failed \(fail closed\)$/],
    ["lsof", { FAKE_LSOF_FAIL: "1" }, /lsof failed \(fail closed\)$/],
  ];
  for (const [probe, extra, why] of blind) {
    withFixture(fx => {
      if (probe === "docker") writeFileSync(join(fx.root, "bin/docker"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
      const s = store(fx);
      const kept = [...s.session("-p", "a", 8 * DAY), ...s.session("-q", "b", 30 * DAY)];
      const r = run(fx, { ...QUIET, ...extra });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      for (const p of kept) assert.ok(existsSync(p), probe + p + r.stdout);
      const keeps = lines(r.stdout, `KEEP ${s.projects}`);
      assert.equal(keeps.length, 1, `one KEEP line when ${probe} is unreadable\n${r.stdout}`);
      assert.ok(keeps[0].startsWith(`KEEP ${s.projects}: `), keeps[0]);
      assert.match(keeps[0], why);
    });
  }
});

test("W1-T16297 criterion 3: a live pass over a sixty-day-idle store leaves the fleet login and the operator's own projects byte-identical", () => {
  withFixture(fx => {
    const s = store(fx);
    const claude = join(fx.home, ".claude");
    file(join(s.root, ".credentials.json"), '{"claudeAiOauth":{"accessToken":"fixture"}}\n');
    file(join(s.root, ".claude.json"), '{"userID":"fixture"}\n');
    file(join(s.root, ".claude.json.tmp.1234.5678"), "{}\n");
    file(join(s.root, "backups/.claude.json.backup.1"), "{}\n");
    file(join(s.root, "sessions/4242.json"), '{"pid":4242}\n');
    file(join(s.root, "session-env/abc/hook-1.sh"), "export X=1\n");
    file(join(s.root, "todos/abc-agent-abc.json"), "[]\n");
    file(join(s.root, "settings.json"), "{}\n");
    file(join(s.root, "shell-snapshots/snapshot-bash-1.sh"), "true\n");
    const operator = [file(join(claude, "projects/-home-operator-remudero/33333333.jsonl"), '{"operator":true}\n'),
      file(join(claude, "projects/-home-operator-remudero/33333333/tool-results/r.txt"), "operator tool output\n")];
    file(join(claude, ".credentials.json"), '{"operator":true}\n');
    const transcripts = s.session("-home-node-worktrees-run-b", "44444444-idle", 60 * DAY);
    age(claude, 60 * DAY);
    const login = snapshot(s.root, s.projects);
    const operatorHome = snapshot(claude, join(claude, "fleet-auth"));
    assert.ok(login.size >= 9 && operatorHome.has(relative(claude, operator[0])), "the snapshots saw their corpus");
    const r = run(fx, QUIET);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.doesNotMatch(r.stdout, /DRY_RUN=1/, "a live pass");
    for (const p of transcripts) assert.equal(existsSync(p), false, "the store's projects/ was swept\n" + p + r.stdout);
    assert.deepEqual(snapshot(s.root, s.projects), login, r.stdout);
    assert.deepEqual(snapshot(claude, join(claude, "fleet-auth")), operatorHome, r.stdout);
  });
});

test("a fleet-store transcript whose ctime is fresh is kept, and an empty folder idle for the window goes", () => {
  withFixture(fx => {
    const s = store(fx);
    // The real find reads the kernel ctime, which a fixture cannot backdate: mtime alone is not idle.
    const touched = s.session("-p", "chmodded", 8 * DAY);
    const empty = join(s.projects, "-home-node-worktrees-run-gone");
    mkdirSync(empty, { recursive: true });
    age(empty, 8 * DAY);
    const r = run(fx, { ...QUIET, RMD_CLEANUP_FIND: "find" });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const p of touched) assert.ok(existsSync(p), p + r.stdout);
    const r2 = run(fx, QUIET);
    assert.equal(r2.status, 0, r2.stderr + r2.stdout);
    for (const p of touched) assert.equal(existsSync(p), false, p + r2.stdout);
    assert.equal(existsSync(empty), false, "an empty folder idle for the window is removed\n" + r2.stdout);
    assert.ok(existsSync(join(s.projects, "-p")), "a folder emptied this pass is not yet idle");
    assert.ok(existsSync(s.projects), "projects/ itself stays");
  });
});

test("an enrolled fleet store whose writer lock is held keeps every transcript", { skip: process.platform !== "linux" }, () => {
  withFixture(fx => {
    const s = store(fx);
    const kept = s.session("-p", "locked", 8 * DAY);
    const { lock, env } = enrollTranscriptStore(fx, s.root);
    const merged = { ...process.env, ...fx.env, ...QUIET, ...env };
    const r = spawnSync(fx.flock, [lock, "bash", SCRIPT], { encoding: "utf8", env: merged });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const p of kept) assert.ok(existsSync(p), p + r.stdout);
    assert.ok(r.stdout.includes(`KEEP ${s.projects}: a coordinated writer holds the transcript store`), r.stdout);
    const free = run(fx, { ...QUIET, ...env });
    assert.equal(free.status, 0, free.stderr + free.stdout);
    for (const p of kept) assert.equal(existsSync(p), false, "the claimed store is swept\n" + p + free.stdout);
  });
});
