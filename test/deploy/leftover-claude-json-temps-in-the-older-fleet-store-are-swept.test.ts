import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { age, fixture, run, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

const IDLE = 12 * 24;
const WINDOW = "RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS";
const OLDER_STORE = "RMD_CLEANUP_CLAUDE_FLEET_OLDER_STORE";
const CONTAINER_STORE = "/home/node/.claude/fleet-auth/claude";
const TOTAL = "rmd-host-cleanup: reclaim-total claude-fleet-store-temps ";

function file(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}

function temp(root: string, pid: number, hours = IDLE): string {
  const path = file(join(root, `.claude.json.tmp.${pid}.abcd`), `{"pid":${pid}}\n`);
  age(path, hours);
  return path;
}

function withStores(body: (fx: Fixture, active: string, older: string) => void): void {
  const fx = fixture();
  try {
    body(fx, join(fx.home, ".claude/fleet-auth/claude"), join(fx.home, ".claude-fleet"));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
}

function pass(fx: Fixture, extra: Record<string, string> = {}): string[] {
  const result = run(fx, { RMD_CLEANUP_LIVE_CHECKOUTS: "", RMD_CLEANUP_AGENT_SCRATCH: "", ...extra });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout.split("\n");
}

function assertTotal(lines: string[], root: string): void {
  const prefix = `${TOTAL}${root}: reclaimed `;
  const totals = lines.filter(line => line.startsWith(prefix));
  assert.equal(totals.length, 1, lines.join("\n"));
  assert.match(totals[0].slice(prefix.length), /^\d+ MB \([1-9]\d* bytes\) in 1 entries$/);
}

test("W1-T19914 criterion 1: an idle leftover temp in the older store root is removed and tallied under that store", () => {
  withStores((fx, active, older) => {
    const paths = [temp(active, 1), temp(older, 1)];
    const lines = pass(fx);
    for (const path of paths) {
      assert.equal(existsSync(path), false, path);
      assert.ok(lines.includes(`REMOVE ${path}: leftover claude.json temp idle 7 days`));
    }
    assertTotal(lines, active);
    assertTotal(lines, older);
  });
});

test("W1-T19914 criterion 2: a young or held temp in the older store root is not removed", () => {
  withStores((fx, _active, older) => {
    const young = temp(older, 1, 8 * 24);
    const held = temp(older, 2);
    const mounted = temp(older, 3);
    const idle = temp(older, 4);
    const alias = join(fx.root, "linked-home");
    symlinkSync(fx.home, alias);
    writeFileSync(fx.lsofList, `${held}\n`);
    linkSync(mounted, join(fx.root, "bin/mount-source"));
    writeFileSync(fx.env.RMD_CLEANUP_DOCKER,
      '#!/bin/bash\nif [ "$1" = ps ]; then echo c1; elif [[ "$*" = *Mounts* ]]; then echo "${0%/*}/mount-source"; fi\n');
    pass(fx, { [WINDOW]: "10", [OLDER_STORE]: join(alias, ".claude-fleet") });
    for (const path of [young, held, mounted]) assert.ok(existsSync(path), path);
    assert.equal(existsSync(idle), false, idle);
  });
});

test("W1-T19914 criterion 3: a kept older-store temp is logged with its reason", () => {
  withStores((fx, _active, older) => {
    const young = temp(older, 1, 2 * 24);
    const held = temp(older, 2);
    writeFileSync(fx.lsofList, `${held}\n`);
    const lines = pass(fx);
    assert.ok(lines.includes(`KEEP ${young}: modified or changed within 7 days`), lines.join("\n"));
    assert.ok(lines.includes(`KEEP ${held}: held open by a process`), lines.join("\n"));
  });
});

test("W1-T19914 criterion 4: the active store root pass keeps its removals, keeps and log lines unchanged", () => {
  withStores((fx, active, older) => {
    const idle = temp(active, 1);
    const held = temp(active, 2);
    const young = temp(active, 3, 2 * 24);
    const olderIdle = temp(older, 2);
    writeFileSync(fx.lsofList, `${CONTAINER_STORE}/${basename(held)}\n`);
    const lines = pass(fx);
    assert.equal(existsSync(idle), false, idle);
    assert.ok(existsSync(held), held);
    assert.ok(existsSync(young), young);
    assert.deepEqual(lines.filter(line => line.startsWith(`REMOVE ${active}/`) || line.startsWith(`KEEP ${active}/`)).sort(), [
      `KEEP ${held}: held open by a process`,
      `KEEP ${young}: modified or changed within 7 days`,
      `REMOVE ${idle}: leftover claude.json temp idle 7 days`,
    ]);
    assertTotal(lines, active);
    assert.equal(existsSync(olderIdle), false, "the active container pathname only holds the active temp");
  });
});

test("W1-T19914 criterion 5: the older store's login and transcript files are byte-identical after the pass", () => {
  withStores((fx, _active, older) => {
    const names = [".claude.json", ".credentials.json", "settings.json", "backups/.claude.json.backup.1", "projects/-p/session.jsonl"];
    const paths = names.map(name => file(join(older, name), `${name}\n`));
    const before = paths.map(path => readFileSync(path));
    age(older, IDLE);
    const idle = temp(older, 1);
    pass(fx);
    assert.deepEqual(paths.map(path => readFileSync(path)), before);
    assert.equal(existsSync(idle), false, idle);
  });
});

const BLIND_PROBES = [
  { probe: "docker", reason: "Docker mount snapshot failed (fail closed)" },
  { probe: "lsof", reason: "lsof failed (fail closed)" },
] as const;

function blindProbe(fx: Fixture, probe: "docker" | "lsof"): Record<string, string> {
  if (probe === "lsof") return { FAKE_LSOF_FAIL: "1" };
  writeFileSync(fx.env.RMD_CLEANUP_DOCKER, "#!/bin/bash\nexit 1\n");
  return {};
}

test("W1-T19914 criterion 6: an unreadable docker or lsof keeps every active-store temp", () => {
  for (const { probe, reason } of BLIND_PROBES) withStores((fx, active, older) => {
    const paths = [temp(active, 1), temp(active, 2)];
    temp(older, 1);
    const lines = pass(fx, blindProbe(fx, probe));
    for (const path of paths) assert.ok(existsSync(path), path);
    assert.ok(lines.includes(`KEEP ${active}: ${reason}`), lines.join("\n"));
    assert.ok(lines.includes(`KEEP ${older}: ${reason}`), lines.join("\n"));
    assert.equal(lines.some(line => line.startsWith(TOTAL)), false);
  });
});

test("W1-T19914 criterion 7: a non-temp or nested file under the older store root is never removed", () => {
  withStores((fx, _active, older) => {
    const nonTemp = file(join(older, "claude.json.tmp.1.abcd"), "missing the leading dot\n");
    const nested = temp(join(older, "backups"), 2);
    age(nonTemp, IDLE);
    const idle = temp(older, 2);
    pass(fx);
    assert.ok(existsSync(nonTemp), nonTemp);
    assert.ok(existsSync(nested), nested);
    assert.equal(existsSync(idle), false, idle);
  });
});

test("W1-T19914 criterion 8: a dry run names an idle older-store temp as would-remove and keeps it", () => {
  withStores((fx, active, older) => {
    const paths = [temp(active, 1), temp(older, 1)];
    const lines = pass(fx, { DRY_RUN: "1" });
    for (const path of paths) {
      assert.ok(existsSync(path), path);
      assert.ok(lines.includes(`DRYRUN would: rm -f -- ${path}`), lines.join("\n"));
    }
  });
});

test("W1-T19914 criterion 9: a zero window removes no temp from the active or older store", () => {
  withStores((fx, active, older) => {
    const paths = [temp(active, 1), temp(older, 1)];
    const lines = pass(fx, { [WINDOW]: "0" });
    for (const path of paths) assert.ok(existsSync(path), path);
    assert.equal(lines.some(line => paths.some(path => line.includes(path))), false, lines.join("\n"));
    pass(fx);
    for (const path of paths) assert.equal(existsSync(path), false, path);
  });
});

test("W1-T19914 criterion 10: a shared store path judges each temp once", () => {
  withStores((fx, active, older) => {
    const idle = temp(active, 1);
    const held = temp(active, 2);
    const distinct = temp(older, 1);
    writeFileSync(fx.lsofList, `${held}\n`);
    const alias = `${active}/../${basename(active)}`;
    const lines = pass(fx, { [OLDER_STORE]: alias });
    assert.equal(existsSync(idle), false, idle);
    assert.ok(existsSync(held), held);
    assert.deepEqual(lines.filter(line => /^(REMOVE|KEEP) .*\/\.claude\.json\.tmp\./.test(line)).sort(), [
      `KEEP ${held}: held open by a process`,
      `REMOVE ${idle}: leftover claude.json temp idle 7 days`,
    ]);
    assertTotal(lines, active);
    assert.equal(lines.filter(line => line.startsWith(TOTAL)).length, 1);
    assert.ok(existsSync(distinct), distinct);
    pass(fx);
    assert.equal(existsSync(distinct), false, distinct);
  });
});

test("W1-T19914 criterion 11: an unreadable docker or lsof keeps every older-store temp", () => {
  for (const { probe, reason } of BLIND_PROBES) withStores((fx, _active, older) => {
    const paths = [temp(older, 1), temp(older, 2)];
    const lines = pass(fx, blindProbe(fx, probe));
    for (const path of paths) assert.ok(existsSync(path), path);
    assert.ok(lines.includes(`KEEP ${older}: ${reason}`), lines.join("\n"));
    assert.equal(lines.some(line => line.startsWith(TOTAL)), false);
  });
});

test("W1-T19914 criterion 12: an empty older-store setting leaves the older store's temps in place", () => {
  withStores((fx, active, older) => {
    const activeIdle = temp(active, 1);
    const olderIdle = temp(older, 1);
    const lines = pass(fx, { [OLDER_STORE]: "" });
    assert.equal(existsSync(activeIdle), false, activeIdle);
    assert.ok(existsSync(olderIdle), olderIdle);
    assert.equal(lines.some(line => line.includes(olderIdle)), false, lines.join("\n"));
    pass(fx);
    assert.equal(existsSync(olderIdle), false, olderIdle);
  });
});
