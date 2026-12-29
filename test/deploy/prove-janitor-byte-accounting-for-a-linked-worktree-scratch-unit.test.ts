import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { age, fixture, git, repos, run, scratchDir } from "#test/helpers/host-cleanup-fixture.js";

test("W1-T19426 criterion 1: overlapping scans count one shared unit once in reclaim-total", t => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const { main } = repos(fx);
  const payloadBytes = 5 * 1024 * 1024;
  writeFileSync(join(main, "payload"), Buffer.alloc(payloadBytes, 0x61));
  git(main, "add", "payload");
  git(main, "commit", "-m", "Add published payload");
  git(main, "push", "origin", "HEAD:main");
  const worktree = join(fx.scratch, "rmd-linked-unit");
  git(main, "worktree", "add", "--detach", worktree, "main");
  age(worktree);
  const registered = () => git(main, "worktree", "list", "--porcelain").split("\n").includes(`worktree ${worktree}`);
  // Measured once, while the tree still exists: after removal there is nothing left to size.
  const measured = Number(execFileSync("du", ["-sk", "--", worktree], { encoding: "utf8" }).split("\t")[0]) * 1024;
  assert.ok(measured >= payloadBytes, `measured ${measured}`);
  assert.equal(registered(), true);

  const config = {
    RMD_CLEANUP_ONLY_TMP: "1",
    RMD_CLEANUP_SCRATCH_ROOTS: fx.scratch,
    // Both root scans reach the worktree; the large-file scan also reaches its payload.
    RMD_CLEANUP_TMP_ROOTS: fx.scratch,
    RMD_CLEANUP_BIG_MB: "1",
    RMD_CLEANUP_PUBLISHED_REMOTES: join(fx.root, "origin.git"),
  };
  const summary = `SUMMARY class=sweep bytes_freed=${measured} bytes_kept=0 refused=0 `;
  const tally = `(${measured} bytes) in 1 entries`;

  const dry = run(fx, { ...config, DRY_RUN: "1" });
  assert.equal(dry.status, 0, dry.stderr);
  const dryLines = dry.stdout.split("\n");
  assert.ok(dryLines.includes(`REMOVE ${worktree} (linked worktree)`), dry.stdout);
  assert.ok(dryLines.includes(`DRYRUN would reclaim ${measured} bytes from ${worktree}`), dry.stdout);
  assert.equal(dryLines.filter(line => line === `REMOVE ${worktree} (linked worktree)`).length, 2, dry.stdout);
  assert.ok(dryLines.includes(`REMOVE ${join(worktree, "payload")}`), dry.stdout);
  assert.deepEqual(dryLines.filter(line => line.startsWith("rmd-host-cleanup: reclaim-total ")), [
    `rmd-host-cleanup: reclaim-total sweep ${fx.scratch}: would reclaim ${Math.floor(measured / 1048576)} MB ${tally}`,
  ]);
  assert.ok(dryLines.some(line => line.startsWith(summary) && line.endsWith("mode=dry-run")), dry.stdout);
  assert.equal(existsSync(join(worktree, "payload")), true);
  assert.equal(registered(), true);

  const live = run(fx, config);
  assert.equal(live.status, 0, live.stderr);
  const liveLines = live.stdout.split("\n");
  assert.ok(liveLines.includes(`REMOVE ${worktree} (linked worktree)`), live.stdout);
  assert.ok(liveLines.some(line => line.includes(`reclaim-total sweep ${fx.scratch}: reclaimed `) && line.endsWith(tally)), live.stdout);
  assert.ok(liveLines.some(line => line.startsWith(summary) && line.endsWith("mode=live")), live.stdout);
  assert.equal(existsSync(worktree), false);
  // A bare `rm -rf` would leave the registration behind as prunable; only Git removal drops it.
  assert.equal(registered(), false);
});

test("W1-T19426 criterion 2: distinct units in overlapping roots contribute independently", t => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const nested = join(fx.scratch, "nested");
  mkdirSync(nested);
  const units = [scratchDir(fx, "rmd-first", false), scratchDir(fx, "rmd-second", false), scratchDir(fx, "nested/rmd-third", false)];
  for (const [i, unit] of units.entries()) {
    writeFileSync(join(unit, "payload"), Buffer.alloc((i + 2) * 1024 * 1024, 0x62));
    age(unit);
  }
  const sizes = units.map(unit => Number(execFileSync("du", ["-sk", "--", unit], { encoding: "utf8" }).split("\t")[0]) * 1024);
  const result = run(fx, {
    DRY_RUN: "1", RMD_CLEANUP_ONLY_TMP: "1", RMD_CLEANUP_BIG_MB: "1",
    // Configured roots may end in /; joining a glob then reaches the same unit via //.
    RMD_CLEANUP_TMP_ROOTS: `${fx.scratch}:${nested}:${fx.scratch}/:${nested}/`,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const lines = result.stdout.split("\n");
  for (const unit of units) {
    assert.ok(lines.includes(`REMOVE ${unit}`), result.stdout);
    assert.ok(lines.includes(`REMOVE ${unit.replace(/\/([^/]+)$/, "//$1")}`), result.stdout);
    assert.equal(existsSync(join(unit, "payload")), true);
  }
  const firstRootBytes = sizes[0]! + sizes[1]!;
  assert.deepEqual(lines.filter(line => line.startsWith("rmd-host-cleanup: reclaim-total ")), [
    `rmd-host-cleanup: reclaim-total sweep ${fx.scratch}: would reclaim ${Math.floor(firstRootBytes / 1048576)} MB (${firstRootBytes} bytes) in 2 entries`,
    `rmd-host-cleanup: reclaim-total sweep ${nested}: would reclaim ${Math.floor(sizes[2]! / 1048576)} MB (${sizes[2]} bytes) in 1 entries`,
  ]);
});
