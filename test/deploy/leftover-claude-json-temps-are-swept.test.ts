/** Runs the real Azure janitor (deploy/rmd-host-cleanup.sh) over leftover claude.json temps in a fixture fleet store (W1-T16391). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { age, fixture, run, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

const IDLE = 8 * 24;
const YOUNG = 2 * 24;
const CONTAINER_STORE = "/home/node/.claude/fleet-auth/claude";
const QUIET = { RMD_CLEANUP_LIVE_CHECKOUTS: "", RMD_CLEANUP_AGENT_SCRATCH: "" };
const HEX = "0a1b2c3d4e5f";

function file(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); return path;
}
function store(fx: Fixture) {
  const root = join(fx.home, ".claude/fleet-auth/claude");
  /** The name the Claude CLI gives its atomic write: `.claude.json.tmp.<pid>.<hex>`. */
  const temp = (pid: number, hours = IDLE, suffix = HEX) => {
    const p = file(join(root, `.claude.json.tmp.${pid}.${suffix}`), `{"pid":${pid}}\n`);
    age(p, hours);
    return p;
  };
  return { root, temp };
}
function withFixture(body: (fx: Fixture) => void): void {
  const fx = fixture();
  try { body(fx); } finally { rmSync(fx.root, { recursive: true, force: true }); }
}
function ok(fx: Fixture, extra: Record<string, string> = {}): string {
  const r = run(fx, { ...QUIET, ...extra });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r.stdout;
}
function has(stdout: string, line: string): boolean {
  return stdout.split("\n").includes(line);
}
/** Every file under `dir`, by relative path, with its bytes and mtime. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(relative(dir, p), `${statSync(p).mtimeMs} ${readFileSync(p, "base64")}`);
    }
  };
  walk(dir);
  return out;
}

test("a leftover claude.json temp idle past the window is removed from the fleet store root and tallied", () => {
  withFixture(fx => {
    const s = store(fx);
    // Both suffixes the CLI has used: random hex, and the write time in milliseconds.
    const temps = [s.temp(101), s.temp(102, IDLE, "1798306446444")];
    const out = ok(fx);
    for (const p of temps) {
      assert.equal(existsSync(p), false, p + out);
      assert.ok(has(out, `REMOVE ${p}: leftover claude.json temp idle 7 days`), out);
    }
    const total = out.split("\n").find(l => l.startsWith(`rmd-host-cleanup: reclaim-total claude-fleet-store-temps ${s.root}: `));
    assert.match(total ?? "", /: reclaimed \d+ MB \([1-9]\d* bytes\) in 2 entries$/, out);
  });
});

test("W1-T19923 criterion 1: every root-level claude.json temp name is swept", () => {
  withFixture(fx => {
    const s = store(fx);
    const names = [`.claude.json.tmp.101.${HEX}`, ".claude.json.tmp.102.1798306446444",
      ".claude.json.tmp.1234.5678", ".claude.json.tmp.orphan", ".claude.json.tmp.",
      ".claude.json.tmp.no-pid.UPPER", ".claude.json.tmp.with spaces", ".claude.json.tmp.line\nbreak"];
    const temps = names.map(name => file(join(s.root, name), `${name}\n`));
    age(s.root, IDLE);
    const out = ok(fx);
    for (const p of temps) {
      assert.equal(existsSync(p), false, p + out);
      assert.ok(out.includes(`REMOVE ${p}: leftover claude.json temp idle 7 days`), out);
    }
    const total = out.split("\n").find(l => l.startsWith(`rmd-host-cleanup: reclaim-total claude-fleet-store-temps ${s.root}: `));
    assert.match(total ?? "", /: reclaimed \d+ MB \([1-9]\d* bytes\) in 8 entries$/, out);
  });
});

test("W1-T19923 criterion 2: newly eligible temp names retain the configured idle, open and mount guards", () => {
  withFixture(fx => {
    const s = store(fx);
    const young = s.temp(1, 8 * 24, "young");
    const host = s.temp(2, 12 * 24, "host");
    const container = s.temp(3, 12 * 24, "container");
    const mounted = s.temp(4, 12 * 24, "mounted");
    const gone = s.temp(5, 12 * 24, "unheld");
    writeFileSync(fx.lsofList, `${host}\n${CONTAINER_STORE}/.claude.json.tmp.3.container\n`);
    writeFileSync(join(fx.root, "bin/docker"),
      `#!/bin/bash\nif [ "$1" = ps ]; then echo c1; elif [[ "$*" = *Mounts* ]]; then echo '${mounted}'; fi\n`, { mode: 0o755 });
    const out = ok(fx, { RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS: "10" });
    for (const [p, why] of [[young, "modified or changed within 10 days"], [host, "held open by a process"],
      [container, "held open by a process"], [mounted, "running container mount"]]) {
      assert.ok(existsSync(p), p + out);
      assert.ok(has(out, `KEEP ${p}: ${why}`), out);
    }
    assert.equal(existsSync(gone), false, out);
    assert.ok(has(out, `REMOVE ${gone}: leftover claude.json temp idle 10 days`), out);
  });
});

test("the root temp pass leaves the fleet login and projects byte-identical", () => {
  withFixture(fx => {
    const s = store(fx);
    const nested = [`projects/-p/.claude.json.tmp.8.${HEX}`, "projects/-p/session.jsonl"];
    for (const name of [".claude.json", ".credentials.json", ".claude.json.lock", `claude.json.tmp.1.${HEX}`,
      "settings.json", "backups/.claude.json.backup.1",
      `backups/.claude.json.tmp.7.${HEX}`, ...nested]) {
      file(join(s.root, name), `${name}\n`);
    }
    age(s.root, 60 * 24);
    const before = snapshot(s.root);
    const gone = s.temp(9, 60 * 24, "5678");
    // The transcript sweep shares the window: holding the projects/ files open leaves them to this pass alone.
    writeFileSync(fx.lsofList, nested.map(n => `${join(s.root, n)}\n`).join(""));
    const out = ok(fx);
    assert.equal(existsSync(gone), false, "the pass ran and removed the control temp\n" + out);
    assert.deepEqual(snapshot(s.root), before, out);
  });
});

test("a young or open claude.json temp in the fleet store root is kept with its reason logged", () => {
  withFixture(fx => {
    const s = store(fx);
    const young = s.temp(1, YOUNG);
    const heldOnHost = s.temp(2);
    const heldInContainer = s.temp(3);
    const mounted = s.temp(4);
    const gone = s.temp(5);
    writeFileSync(fx.lsofList, `${heldOnHost}\n${CONTAINER_STORE}/.claude.json.tmp.3.${HEX}\n`);
    writeFileSync(join(fx.root, "bin/docker"),
      `#!/bin/bash\nif [ "$1" = ps ]; then echo c1; elif [[ "$*" = *Mounts* ]]; then echo '${mounted}'; fi\n`, { mode: 0o755 });
    const out = ok(fx);
    for (const [p, why] of [[young, "modified or changed within 7 days"], [heldOnHost, "held open by a process"],
      [heldInContainer, "held open by a process"], [mounted, "running container mount"]]) {
      assert.ok(existsSync(p), p + out);
      assert.ok(has(out, `KEEP ${p}: ${why}`), `${why}\n${out}`);
    }
    assert.equal(existsSync(gone), false, "an idle, unheld neighbour still goes\n" + out);
  });
});

test("a claude.json temp whose ctime is fresh is kept although its mtime is idle", () => {
  withFixture(fx => {
    const p = store(fx).temp(1, IDLE, "orphan");
    // The real find reads the kernel ctime, which a fixture cannot backdate.
    const out = ok(fx, { RMD_CLEANUP_FIND: "find" });
    assert.ok(existsSync(p), out);
    assert.ok(has(out, `KEEP ${p}: modified or changed within 7 days`), out);
  });
});

test("a claude.json temp whose activity probe fails is kept", () => {
  withFixture(fx => {
    const p = store(fx).temp(1, IDLE, "orphan");
    const find = join(fx.root, "bin/find-no-probe");
    writeFileSync(find, `#!/bin/bash\n[[ "$*" = *"-maxdepth 0"* ]] && exit 1\nexec '${fx.env.RMD_CLEANUP_FIND}' "$@"\n`, { mode: 0o755 });
    const out = ok(fx, { RMD_CLEANUP_FIND: find });
    assert.ok(existsSync(p), out);
    assert.ok(has(out, `KEEP ${p}: activity probe failed (unknown)`), out);
  });
});

test("an unreadable docker or lsof keeps every claude.json temp in the fleet store root", () => {
  const blind: [string, Record<string, string>, string][] = [
    ["docker", {}, "Docker mount snapshot failed (fail closed)"],
    ["lsof", { FAKE_LSOF_FAIL: "1" }, "lsof failed (fail closed)"],
  ];
  for (const [probe, extra, why] of blind) {
    withFixture(fx => {
      if (probe === "docker") writeFileSync(join(fx.root, "bin/docker"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
      const s = store(fx);
      const kept = [s.temp(1, IDLE, "orphan"), s.temp(2, 30 * 24, "5678")];
      const out = ok(fx, extra);
      for (const p of kept) assert.ok(existsSync(p), probe + p + out);
      assert.ok(has(out, `KEEP ${s.root}: ${why}`), out);
    });
  }
});

test("a dry run or a zero window removes no claude.json temp", () => {
  withFixture(fx => {
    const p = store(fx).temp(1, IDLE, "orphan");
    const dry = ok(fx, { DRY_RUN: "1" });
    assert.ok(existsSync(p), dry);
    assert.ok(dry.includes(`DRYRUN would: rm -f -- ${p}`), dry);
    const off = ok(fx, { RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS: "0" });
    assert.ok(existsSync(p), off);
    assert.equal(off.includes(p), false, off);
  });
});
