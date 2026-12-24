import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T17723: scripts/clock-shift.mjs moved only the process that loaded it, so a Node child, a shell `date` and a
// bigint stat read the real clock, and seven healthy suites were reported as time bombs. Every assertion runs in a
// real child process with the real preload, as test/a-shifted-clock-moves-the-file-clock-with-it.test.ts does.
const PRELOAD = join(REPO_ROOT, "scripts", "clock-shift.mjs");
const DAY_MS = 86_400_000;
const SLACK_MS = 3_600_000;
const run = promisify(execFile);

/** The host's real clock, read by a child no preload reaches, so a shifted sweep of this very file still measures it. */
function realNow(): number {
  const { NODE_OPTIONS: _options, FK_SHIFT_DAYS: _days, ...env } = process.env;
  return Number(execFileSync(process.execPath, ["-p", "Date.now()"], { encoding: "utf8", env }));
}

/** The environment of a shifted parent: the shift on, and the test isolation marker the preload requires. */
function shiftedEnv(days: number): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _options, ...env } = process.env;
  return { ...env, FK_SHIFT_DAYS: String(days), RMD_TEST_LIVE_DENY_ROOT: env.RMD_TEST_LIVE_DENY_ROOT ?? join(tmpdir(), "rmd-w1-t17723-deny") };
}

function assertAhead(label: string, value: number, before: number, after: number, days: number): void {
  assert.ok(Number.isFinite(value), `${label}: no reading`);
  assert.ok(value >= before + days * DAY_MS - SLACK_MS && value <= after + days * DAY_MS + SLACK_MS,
    `${label}: ${new Date(value).toISOString()} is not ${days}d ahead of the real clock`);
}

/** Run `body` as a CommonJS script in a node with the preload loaded explicitly. */
function underShift(days: number, body: string, env: NodeJS.ProcessEnv = shiftedEnv(days)) {
  return spawnSync(process.execPath, ["--import", PRELOAD, "-e", body], { encoding: "utf8", env });
}

/** A node child (and a child of that child) that inherits the environment and prints its Date.now(). */
const NESTED_CHILD = [
  "const { execFileSync } = require('node:child_process');",
  "const grandchild = Number(execFileSync(process.execPath, ['-p', 'Date.now()'], { encoding: 'utf8' }));",
  "const child = Number(execFileSync(process.execPath, ['-p', 'Date.now()'], { encoding: 'utf8' }));",
  "const viaShell = Number(execFileSync('/bin/sh', ['-c', `\"${process.execPath}\" -p 'Date.now()'`], { encoding: 'utf8' }));",
  "const nested = Number(execFileSync(process.execPath, ['-e', `process.stdout.write(require('node:child_process').execFileSync(process.execPath, ['-p', 'Date.now()'], { encoding: 'utf8' }))`], { encoding: 'utf8' }));",
  "process.stdout.write(JSON.stringify({ self: Date.now(), child, grandchild, viaShell, nested }));",
].join("\n");

test("W1-T17723 a Node child reads the shifted clock, and so does a child of that child", () => {
  const before = realNow();
  const r = underShift(7, NESTED_CHILD);
  const after = realNow();
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, number>;
  for (const [label, value] of Object.entries(out)) assertAhead(`a node ${label}`, value, before, after, 7);
});

test("W1-T17723 a Node child whose environment drops the isolation marker stays unshifted instead of crashing", () => {
  const { RMD_TEST_LIVE_DENY_ROOT: _deny, ...bare } = shiftedEnv(7);
  // The parent is isolated; its child is handed a copy of the environment without the marker.
  const body = [
    "const { execFileSync } = require('node:child_process');",
    "const { RMD_TEST_LIVE_DENY_ROOT: _deny, ...env } = process.env;",
    "const out = execFileSync(process.execPath, ['-p', 'Date.now()'], { encoding: 'utf8', env });",
    "process.stdout.write(JSON.stringify({ parent: Date.now(), child: Number(out) }));",
  ].join("\n");
  const before = realNow();
  const r = underShift(7, body, { ...bare, RMD_TEST_LIVE_DENY_ROOT: join(tmpdir(), "rmd-w1-t17723-deny") });
  const after = realNow();
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { parent: number; child: number };
  assertAhead("the isolated parent", out.parent, before, after, 7);
  assertAhead("the child without the marker", out.child, before, after, 0);
});

test("W1-T17723 a bigint stat is shifted like a number stat across the child boundary", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t17723-"));
  try {
    const body = [
      "const fs = require('node:fs');",
      `const f = ${JSON.stringify(join(dir, "probe.txt"))};`,
      "fs.writeFileSync(f, 'x');",
      "const n = fs.statSync(f), b = fs.statSync(f, { bigint: true });",
      "process.stdout.write(JSON.stringify({ number: n.mtimeMs, bigMs: Number(b.mtimeMs), bigNs: Number(b.mtimeNs / 1000000n) }));",
    ].join("\n");
    const before = realNow();
    const r = underShift(7, body);
    const after = realNow();
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as Record<string, number>;
    for (const [label, value] of Object.entries(out)) assertAhead(`the ${label} mtime`, value, before, after, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The host `date` spells an explicit instant `-d @N` (GNU) or `-r N` (BSD). */
const INSTANT = spawnSync("date", ["-u", "-d", "@0", "+%s"], { encoding: "utf8" }).status === 0 ? (n: number) => ["-d", `@${n}`] : (n: number) => ["-r", String(n)];

test("W1-T17723 a shell child's date prints the shifted now, and date with an explicit instant still prints that instant", () => {
  const shell = [
    "now=$(date +%s)",
    `explicit=$(date -u ${INSTANT(86_400).join(" ")} +%s)`,
    `clustered=$(date ${INSTANT(172_800).join(" ")} -u +%s)`,
    "iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)",
    'printf \'{"now":%s,"explicit":%s,"clustered":%s,"iso":"%s"}\' "$now" "$explicit" "$clustered" "$iso"',
  ].join("\n");
  const body = `process.stdout.write(require('node:child_process').execFileSync('/bin/sh', ['-c', ${JSON.stringify(shell)}], { encoding: 'utf8' }))`;
  const before = realNow();
  const r = underShift(7, body);
  const after = realNow();
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { now: number; explicit: number; clustered: number; iso: string };
  assertAhead("the shell date", out.now * 1000, before, after, 7);
  assertAhead("the shell date in ISO form", Date.parse(out.iso), before, after, 7);
  assert.equal(out.explicit, 86_400, "an explicit instant is printed as given");
  assert.equal(out.clustered, 172_800, "an explicit instant is printed as given");
});

/** The three suites that read git or a shell `date`. */
const SUITES = [
  "test/a-duration-adoption-waits-for-the-noise-to-settle.test.ts",
  "test/a-frozen-daemon-recycle-survives-a-worktree-with-no-git-admin-dir.test.ts",
  "test/a-stall-recycle-reclaims-only-what-a-frozen-daemon-holds.test.ts",
];

test("W1-T17723 the three shell and git suites pass a week ahead", async () => {
  const runs = await Promise.all(SUITES.map(async (file) => {
    const tmp = mkdtempSync(join(tmpdir(), "rmd-w1-t17723-suite-"));
    try {
      const { NODE_TEST_CONTEXT: _context, NODE_OPTIONS: _options, ...env } = process.env;
      const result = await run(process.execPath, ["--test", "--test-reporter=tap", "--import", "tsx",
        "--import", join(REPO_ROOT, "test", "setup", "tmp-hygiene.ts"), "--import", PRELOAD, file],
      { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...env, TMPDIR: tmp, FK_SHIFT_DAYS: "7" } })
        .catch((error: { stdout?: string; stderr?: string }) => ({ stdout: `${error.stdout ?? ""}${error.stderr ?? ""}`, stderr: "", failed: true }));
      return { file, output: result.stdout, failed: "failed" in result };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }));
  for (const { file, output, failed } of runs) {
    const tests = Number(/^# tests (\d+)$/m.exec(output)?.[1] ?? 0);
    const fails = Number(/^# fail (\d+)$/m.exec(output)?.[1] ?? -1);
    assert.ok(!failed && tests > 0 && fails === 0, `${file} passes 7 days ahead (tests ${tests}, fail ${fails}): ${output.split("\n").filter((l) => /^\s*not ok/.test(l)).join(" | ")}`);
  }
});

test("W1-T17723 an aged literal still fails under the shift, in the parent and in a child", () => {
  // A literal that is still ahead of the real clock: it passes unshifted and ages past the shift.
  const literal = new Date(realNow() + 3 * DAY_MS).toISOString();
  const check = `const ok = Date.now() < Date.parse(${JSON.stringify(literal)}); process.exitCode = ok ? 0 : 3;`;
  const inChild = `require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(check)}], { stdio: 'inherit' });`;
  const unshifted = shiftedEnv(0);
  assert.equal(underShift(0, check, unshifted).status, 0, "unshifted, the literal is still in the future");
  assert.equal(underShift(0, inChild, unshifted).status, 0, "unshifted, a child agrees");
  assert.equal(underShift(7, check).status, 3, "a week ahead, the literal has aged in the parent");
  assert.notEqual(underShift(7, inChild).status, 0, "a week ahead, the literal has aged in a child");
});
