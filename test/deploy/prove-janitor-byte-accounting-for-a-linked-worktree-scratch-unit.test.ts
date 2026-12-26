import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { age, fixture, git, repos, run } from "#test/helpers/host-cleanup-fixture.js";

test("a scratch unit that is itself a linked worktree reports measured bytes in dry and live sweeps", t => {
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
    // The fixture's temp-root scan also globs this folder; leave only the scratch-unit sweep to reach it.
    RMD_CLEANUP_TMP_ROOTS: "",
    RMD_CLEANUP_PUBLISHED_REMOTES: join(fx.root, "origin.git"),
  };
  const summary = `SUMMARY class=sweep bytes_freed=${measured} bytes_kept=0 refused=0 `;
  const tally = `(${measured} bytes) in 1 entries`;

  const dry = run(fx, { ...config, DRY_RUN: "1" });
  assert.equal(dry.status, 0, dry.stderr);
  const dryLines = dry.stdout.split("\n");
  assert.ok(dryLines.includes(`REMOVE ${worktree} (linked worktree)`), dry.stdout);
  assert.ok(dryLines.includes(`DRYRUN would reclaim ${measured} bytes from ${worktree}`), dry.stdout);
  assert.ok(dryLines.some(line => line.includes(`reclaim-total sweep ${fx.scratch}: would reclaim `) && line.endsWith(tally)), dry.stdout);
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
