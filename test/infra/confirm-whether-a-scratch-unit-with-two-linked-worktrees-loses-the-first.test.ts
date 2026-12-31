import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { age, fixture, git, repos, run, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

const payloadBytes = 5 * 1024 * 1024;
const growthBytes = 1024 * 1024;
const failure = "fatal: fixture refused to remove";

function runWithUnitMeasurements(fx: Fixture, unit: string, extra: Record<string, string>) {
  const bin = join(fx.root, "bin");
  const hostPath = process.env.PATH ?? "/usr/bin:/bin";
  const trace = join(fx.root, "unit-du.log");
  writeFileSync(trace, "");
  // Record the real readings used for reclaim accounting. Allocated blocks can change between du calls.
  writeFileSync(join(bin, "du"), `#!/usr/bin/env bash
export PATH="$HOST_PATH"
if [[ "$#" == 3 && "$1" == -sk && "$2" == -- && "$3" == "$MEASURE_UNIT" ]]; then
  set -o pipefail
  du "$@" | tee -a "$DU_TRACE"
else
  exec du "$@"
fi
`, { mode: 0o755 });
  const result = run(fx, {
    ...extra,
    PATH: `${bin}:${hostPath}`,
    HOST_PATH: hostPath,
    MEASURE_UNIT: unit,
    DU_TRACE: trace,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const unitMeasurements = Array.from(readFileSync(trace, "utf8").matchAll(/^(\d+)[ \t]/gm), match => Number(match[1]) * 1024);
  return { ...result, unitMeasurements };
}

function measuredReclaim({ unitMeasurements, stdout }: ReturnType<typeof runWithUnitMeasurements>): number {
  assert.equal(unitMeasurements.length, 2, `Expected before and after unit measurements.\n${stdout}`);
  const [before, after] = unitMeasurements;
  assert.ok(before - after >= payloadBytes, stdout);
  return before - after;
}

function setup(t: TestContext) {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const { main } = repos(fx);
  const payload = join(main, "payload");
  writeFileSync(payload, Buffer.alloc(payloadBytes, 0x61));
  git(main, "add", "payload");
  git(main, "commit", "-m", "Add published payload");
  // Distinct sizes make a tally for the failed removal distinguishable from the successful one.
  appendFileSync(payload, Buffer.alloc(growthBytes, 0x62));
  git(main, "commit", "-am", "Grow published payload");
  git(main, "push", "origin", "HEAD:main");

  const unit = join(fx.scratch, "rmd-linked-pair");
  mkdirSync(unit);
  git(main, "worktree", "add", "--detach", join(unit, "alpha"), "main^");
  git(main, "worktree", "add", "--detach", join(unit, "beta"), "main");
  age(unit);

  // Use the sweep's discovery order to inject the failure on the second removal.
  const entries = execFileSync("find", [unit, "-name", "node_modules", "-prune", "-o", "-name", ".git", "-prune", "-print"], { encoding: "utf8" }).trimEnd().split("\n");
  assert.equal(entries.length, 2);
  const [first, second] = entries.map(dirname);
  const registered = (path: string) => git(main, "worktree", "list", "--porcelain").split("\n").includes(`worktree ${path}`);
  for (const path of [first, second]) assert.ok(registered(path), path);

  const bin = join(fx.root, "bin");
  writeFileSync(join(bin, "git"), `#!/usr/bin/env bash
if [[ "\${@: -4:3}" == "worktree remove --" && "\${@: -1}" == "$FAIL_WORKTREE" ]]; then
  printf '%s %s\n' '${failure}' "$FAIL_WORKTREE" >&2
  exit 1
fi
PATH="$HOST_PATH" exec git "$@"
`, { mode: 0o755 });

  function sweep(dryRun: "0" | "1") {
    const result = runWithUnitMeasurements(fx, unit, {
      DRY_RUN: dryRun,
      RMD_CLEANUP_DRY_RUN: "0",
      RMD_CLEANUP_ONLY_TMP: "1",
      RMD_CLEANUP_SCRATCH_ROOTS: fx.scratch,
      RMD_CLEANUP_TMP_ROOTS: "",
      RMD_CLEANUP_PUBLISHED_REMOTES: join(fx.root, "origin.git"),
      FAIL_WORKTREE: second,
    });
    const lines = result.stdout.split("\n");
    const firstRemoval = lines.indexOf(`REMOVE ${first} (linked worktree)`);
    assert.ok(firstRemoval >= 0 && lines.indexOf(`REMOVE ${second} (linked worktree)`) > firstRemoval, result.stdout);
    return {
      ...result,
      lines,
      summary: lines.find(line => line.startsWith("SUMMARY class=sweep ")),
      tally: lines.find(line => line.includes(`reclaim-total sweep ${fx.scratch}: `)),
    };
  }

  return { first, second, unit, registered, sweep };
}

test("W1-T19430 criterion 1: first worktree bytes reach the live SUMMARY when the second removal fails", t => {
  const { first, second, registered, sweep } = setup(t);
  const live = sweep("0");
  assert.ok(live.stderr.includes(`${failure} ${second}`), live.stderr);
  assert.equal(existsSync(first), false, live.stdout);
  assert.equal(registered(first), false, live.stdout);
  assert.equal(live.summary?.endsWith("mode=live"), true, live.stdout);
  const freed = measuredReclaim(live);
  assert.deepEqual(
    {
      freed: live.summary?.match(/\bbytes_freed=(\d+) /)?.[1],
      tally: live.tally?.match(/\((\d+) bytes\) in 1 entries$/)?.[1],
    },
    { freed: String(freed), tally: String(freed) },
    `Expected ${freed} bytes from the first linked worktree in the live SUMMARY and reclaim tally.\n${live.stdout}`,
  );
});

test("W1-T19430 criterion 3: a second worktree whose removal fails is kept on disk and adds no reclaim bytes", t => {
  const { second, unit, registered, sweep } = setup(t);
  const live = sweep("0");
  assert.ok(live.stderr.includes(`${failure} ${second}`), live.stderr);
  assert.ok(live.lines.includes(`KEEP ${unit}: git worktree remove failed; no recursive filesystem fallback`), live.stdout);
  assert.equal(existsSync(join(second, "payload")), true, live.stdout);
  assert.equal(registered(second), true, live.stdout);
  const freed = measuredReclaim(live);
  assert.ok(live.tally?.endsWith(`(${freed} bytes) in 1 entries`), live.stdout);
  assert.ok(live.summary?.includes(` bytes_freed=${freed} `), live.stdout);
});

test("W1-T19430 criterion 4: a dry run projects both worktrees into SUMMARY and removes neither", t => {
  const { first, second, registered, sweep } = setup(t);
  const dry = sweep("1");
  assert.equal(dry.unitMeasurements.length, 1, dry.stdout);
  const [unitBytes] = dry.unitMeasurements;
  assert.ok(unitBytes >= 2 * payloadBytes + growthBytes, dry.stdout);
  assert.ok(dry.summary?.startsWith(`SUMMARY class=sweep bytes_freed=${unitBytes} `) && dry.summary.endsWith("mode=dry-run"), dry.stdout);
  assert.ok(dry.tally?.includes(": would reclaim ") && dry.tally.endsWith(`(${unitBytes} bytes) in 1 entries`), dry.stdout);
  for (const path of [first, second]) {
    assert.equal(existsSync(join(path, "payload")), true, dry.stdout);
    assert.equal(registered(path), true, dry.stdout);
  }

  const live = sweep("0");
  assert.ok(live.summary?.startsWith(`SUMMARY class=sweep bytes_freed=${measuredReclaim(live)} `), live.stdout);
});

test("a failed final scratch removal counts the bytes it removed before failing", t => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const unit = join(fx.scratch, "rmd-partial-remove");
  mkdirSync(unit);
  writeFileSync(join(unit, "removed"), Buffer.alloc(payloadBytes, 0x61));
  writeFileSync(join(unit, "retained"), "retained");
  age(unit);
  const bin = join(fx.root, "bin");
  writeFileSync(join(bin, "rm"), `#!/usr/bin/env bash
export PATH="$HOST_PATH"
if [[ "$#" == 3 && "$1" == -rf && "$2" == -- && "$3" == "$PARTIAL_UNIT" ]]; then
  rm -- "$PARTIAL_UNIT/removed" || exit $?
  exit 1
fi
exec rm "$@"
`, { mode: 0o755 });
  const live = runWithUnitMeasurements(fx, unit, {
    DRY_RUN: "0",
    RMD_CLEANUP_DRY_RUN: "0",
    RMD_CLEANUP_ONLY_TMP: "1",
    RMD_CLEANUP_SCRATCH_ROOTS: fx.scratch,
    RMD_CLEANUP_TMP_ROOTS: "",
    PARTIAL_UNIT: unit,
  });
  assert.equal(existsSync(join(unit, "removed")), false, live.stdout);
  assert.equal(existsSync(join(unit, "retained")), true, live.stdout);
  const freed = measuredReclaim(live);
  const lines = live.stdout.split("\n");
  assert.ok(lines.some(line => line.startsWith(`SUMMARY class=sweep bytes_freed=${freed} `)), live.stdout);
  assert.ok(lines.some(line => line.includes(`reclaim-total sweep ${fx.scratch}: `) && line.endsWith(`(${freed} bytes) in 1 entries`)), live.stdout);
});
