/**
 * W1-T16224: proof dependency seeds were never retired on a fleet host (2026-12-06: core 7 seeds 3.93 GB, console 4 of
 * 484 MB, wreckterra 4). A prime that installs a new seed now sweeps its store; the sweep removes only a seed idle six
 * hours, referenced by no checkout and held open by no process, and never fails the prime.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
// @ts-expect-error -- standalone .mjs tool is outside tsconfig and has no declarations.
import { main, retireSeedsAfterPrime, seedIsOpen } from "#scripts/dependency-seeds.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** A store with one seed last used `ageHours` ago per key. */
function store(t: { after: (fn: () => void) => void }, ages: Record<string, number>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-w1-t16224-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "seeds");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".rmd-dependency-seed-root.json"), '{"version":1}');
  for (const [key, ageHours] of Object.entries(ages)) {
    mkdirSync(join(dir, key, "consumers"), { recursive: true });
    writeFileSync(join(dir, key, "ready.json"), JSON.stringify({ version: 1, key, lastUsed: Date.now() - ageHours * 3600_000 }));
    chmodSync(join(dir, key), 0o755);
  }
  chmodSync(dir, 0o700);
  return dir;
}

test("W1-T16224 criterion 1: a fresh prime retires each idle, unreferenced, unopened seed of its store and keeps the one it primed", (t) => {
  const old = "a".repeat(64), fresh = "b".repeat(64), held = "c".repeat(64);
  const dir = store(t, { [old]: 7 * 24, [fresh]: 0, [held]: 7 * 24 });
  const lines: string[] = [];
  const retired = retireSeedsAfterPrime(dir, undefined, (seed: string) => seed.endsWith(held), (line: string) => lines.push(line));
  assert.deepEqual(retired, [join(dir, old)]);
  assert.equal(existsSync(join(dir, old)), false, "the idle seed is removed");
  assert.equal(existsSync(join(dir, fresh)), true, "the seed just primed stays");
  assert.equal(existsSync(join(dir, held)), true, "a seed a process holds open stays");
  assert.deepEqual(JSON.parse(lines[0]!), { seed_retire: { retired: [join(dir, old)], kept: 2, reasons: { "used within six hours": 1, "open file or process": 1 } } });

  // the CLI's prime runs the sweep only after it installed a new seed
  const calls: string[] = [];
  const retire = (root: string) => { calls.push(root); return []; };
  const quiet = console.log;
  console.log = () => {};
  try {
    for (const primed of [{ status: "present" }, { status: "materialized", key: fresh, installed: false }, { status: "materialized", key: fresh, installed: true }]) {
      assert.equal(main(["prime", "/checkout", "--root", dir], { materialize: () => primed, retire }), 0);
    }
  } finally { console.log = quiet; }
  assert.deepEqual(calls, [dir], "only the installing prime sweeps");
});

test("W1-T16224 criterion 2: a sweep that cannot run reports why and never fails the prime", (t) => {
  const dir = store(t, { ["a".repeat(64)]: 7 * 24 });
  const lines: string[] = [];
  const refused = () => { throw new Error("not a dependency seed store"); };
  assert.deepEqual(retireSeedsAfterPrime(dir, refused, undefined, (line: string) => lines.push(line)), []);
  assert.deepEqual(JSON.parse(lines[0]!), { seed_retire: { error: "not a dependency seed store" } });
  assert.equal(existsSync(join(dir, "a".repeat(64))), true);

  // a sweep that runs but cannot judge a seed (no open-file scan) names that reason, not a bare count
  lines.length = 0;
  const noScan = () => { throw new Error("administrator open-file scan required"); };
  assert.deepEqual(retireSeedsAfterPrime(dir, undefined, noScan, (line: string) => lines.push(line)), []);
  assert.deepEqual(JSON.parse(lines[0]!), {
    seed_retire: { retired: [], kept: 1, reasons: { "unverified: administrator open-file scan required": 1 } },
  });
  assert.equal(existsSync(join(dir, "a".repeat(64))), true, "an unjudged seed is kept");

  // a non-Error throw still carries its reason, and an unwritable report never throws
  lines.length = 0;
  retireSeedsAfterPrime(dir, () => { throw "store busy"; }, undefined, (line: string) => lines.push(line));
  assert.deepEqual(JSON.parse(lines[0]!), { seed_retire: { error: "store busy" } });
  assert.deepEqual(retireSeedsAfterPrime(dir, refused, undefined, () => { throw new Error("EPIPE"); }), []);

  // the CLI prime still exits 0 when its retire step throws, and says why on one stderr line
  const out = console.log, err = console.error, errors: string[] = [];
  console.log = () => {};
  console.error = (line: string) => { errors.push(line); };
  try {
    const primed = { status: "materialized", key: "b".repeat(64), installed: true };
    assert.equal(main(["prime", "/checkout", "--root", dir], { materialize: () => primed, retire: refused }), 0);
  } finally { console.log = out; console.error = err; }
  assert.deepEqual(errors.map(line => JSON.parse(line)), [{ seed_retire: { error: "not a dependency seed store" } }]);
});

test("W1-T16224 criterion 2: a real open-file scan that fails with multiline warnings leaves exactly one retirement stderr line", (t) => {
  const seed = "d".repeat(64);
  const dir = store(t, { [seed]: 7 * 24 });
  const bin = join(dir, "..", "bin");
  mkdirSync(bin);
  // W1-T16667 criterion 2: the child pins linux, so this PATH lsof is the scanner on any host.
  // a scanner that warns on several lines and finds nothing, as macOS lsof does beside another account's disk image
  writeFileSync(join(bin, "lsof"), "#!/bin/sh\necho 'lsof: WARNING: cannot stat hfs file system /Volumes/x' >&2\necho '      Output information may be incomplete.' >&2\nexit 1\n", { mode: 0o755 });
  const script = `const m = await import(${JSON.stringify(join(REPO_ROOT, "scripts/dependency-seeds.mjs"))}); m.retireSeedsAfterPrime(process.argv[1], undefined, undefined, undefined, "linux");`;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, dir], {
    cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(child.status, 0, child.stderr);
  const lines = child.stderr.split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `one stderr line, got: ${child.stderr}`);
  const { seed_retire } = JSON.parse(lines[0]!);
  assert.deepEqual(seed_retire.retired, []);
  assert.equal(seed_retire.kept, 1);
  const [reason] = Object.keys(seed_retire.reasons);
  assert.match(reason!, /^unverified: .*WARNING/s, "the scan's warning is the kept seed's reason, inside the one line");
  assert.equal(existsSync(join(dir, seed)), true, "a seed the scan could not clear is kept");
});

/** An exec seam that records the scanner each call names and fails the way macOS lsof does beside another
 * account's disk image: exit 1 with a multiline warning and nothing found. */
function warningScanner(calls: string[]) {
  return (file: string) => {
    calls.push(file);
    const stderr = "lsof: WARNING: cannot stat /Volumes/x\n      Output information may be incomplete.\n";
    throw Object.assign(new Error(`Command failed: ${file} -nP +D\n${stderr}`), { status: 1, stdout: "", stderr });
  };
}

test("W1-T16667 criterion 2: the injected platform picks the scanner, /usr/sbin/lsof on darwin and the PATH lsof on linux, and a darwin seed the scan cannot clear is kept", (t) => {
  const calls: string[] = [];
  const ownerOnly = () => true;
  for (const platform of ["darwin", "linux"] as const) {
    assert.throws(() => seedIsOpen("/seed", 501, warningScanner(calls), ownerOnly, undefined, platform), /WARNING/);
  }
  assert.deepEqual(calls, ["/usr/sbin/lsof", "lsof"], "the platform argument, not the host, names the scanner");

  // retireSeedsAfterPrime carries its platform to the scan: on darwin the real-path scanner runs and its failure keeps the seed
  calls.length = 0;
  const seed = "e".repeat(64);
  const dir = store(t, { [seed]: 7 * 24 });
  const lines: string[] = [];
  const isOpen = (path: string, uid: number, _exec: unknown, _ownerOnly: unknown, attested: unknown, platform: string) =>
    seedIsOpen(path, uid, warningScanner(calls), ownerOnly, attested, platform);
  assert.deepEqual(retireSeedsAfterPrime(dir, undefined, isOpen, (line: string) => lines.push(line), "darwin"), []);
  assert.deepEqual(calls, ["/usr/sbin/lsof"], "a darwin retirement scans with /usr/sbin/lsof");
  const { seed_retire } = JSON.parse(lines[0]!);
  assert.equal(seed_retire.kept, 1);
  assert.match(Object.keys(seed_retire.reasons)[0]!, /^unverified: .*WARNING/s, "the scan's warning is the kept seed's reason");
  assert.equal(existsSync(join(dir, seed)), true, "a seed the scan could not clear is kept");
});

test("W1-T16667 criterion 3: with no platform injected, seed retirement scans with the scanner of the real process.platform", (t) => {
  const ownerOnly = () => true;
  const unpinned: string[] = [], pinned: string[] = [];
  assert.throws(() => seedIsOpen("/seed", 501, warningScanner(unpinned), ownerOnly), /WARNING/);
  assert.throws(() => seedIsOpen("/seed", 501, warningScanner(pinned), ownerOnly, undefined, process.platform), /WARNING/);
  assert.deepEqual(unpinned, pinned, "seedIsOpen's default reads the real platform");

  const dir = store(t, { ["f".repeat(64)]: 7 * 24 });
  const platforms: string[] = [];
  const isOpen = (_path: string, _uid: unknown, _exec: unknown, _ownerOnly: unknown, _attested: unknown, platform: string) => { platforms.push(platform); return true; };
  retireSeedsAfterPrime(dir, undefined, isOpen, () => {});
  assert.deepEqual(platforms, [process.platform], "retireSeedsAfterPrime's default reads the real platform");
});
