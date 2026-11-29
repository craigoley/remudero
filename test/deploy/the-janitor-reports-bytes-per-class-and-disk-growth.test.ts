import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";

import { age, fixture, git, repos, run, scratchDir } from "#test/helpers/host-cleanup-fixture.js";

/** Bytes the janitor's own kept-size probe (`du -skx`) reports for a path. */
const keptBytes = (path: string) => Number(execFileSync("du", ["-skx", "--", path], { encoding: "utf8" }).split(/\s+/)[0]) * 1024;
const summaryRow = (stdout: string, cls: string) => stdout.split("\n").find(line => line.startsWith(`SUMMARY class=${cls} `));

function setup() {
  const fx = fixture();
  const sample = join(fx.root, "disk-usage.tsv");
  const df = fx.env.RMD_CLEANUP_DF!;
  writeFileSync(df, [
    "#!/bin/bash",
    "printf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on'",
    "printf '/dev/fake 1000000 %s %s 50%% /\\n' \"\$FAKE_USED\" \"\$((1000000 - FAKE_USED))\"",
  ].join("\n"));
  chmodSync(df, 0o755);
  return { fx, sample, env: { RMD_CLEANUP_GROWTH_FILE: sample, FAKE_USED: "500000" } };
}

test("W1-T14973 criterion 1: a pass totals freed and kept bytes and refusals by class", () => {
  const { fx, env } = setup();
  const idle = scratchDir(fx, "rmd-idle", true);
  const active = scratchDir(fx, "rmd-active", false);
  const result = run(fx, { ...env, RMD_CLEANUP_ONLY_TMP: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(idle), false);
  assert.equal(existsSync(active), true);
  const rows = result.stdout.split("\n").filter(line => line.startsWith("SUMMARY class=sweep "));
  assert.equal(rows.length, 1, result.stdout);
  assert.match(rows[0]!, /bytes_freed=[1-9]\d* bytes_kept=[1-9]\d* refused=0/);

  const refused = run(fx, { ...env, FAKE_LSOF_FAIL: "1", DRY_RUN: "1", RMD_CLEANUP_ONLY_TMP: "1" });
  assert.equal(refused.status, 0, refused.stderr);
  assert.match(refused.stdout, /^SUMMARY class=pass .* refused=[1-9]\d* /m);
});

// The production wt-reserve layout: one checkout is a live checkout and a child of a swept hand root, so the
// worktree-root loop keeps it as protected. Its readable tree is measured, not reported as unknown.
test("W1-T14973 criterion 1: a protected checkout under a hand root reports measured kept bytes and refusals", t => {
  const { fx, env } = setup();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const handRoot = join(fx.root, "hand-worktrees");
  const reserve = join(handRoot, "wt-reserve");
  mkdirSync(reserve, { recursive: true });
  git(reserve, "init", "-q", "-b", "main");
  writeFileSync(join(reserve, "payload"), Buffer.alloc(512 * 1024, 0x41));
  const config = {
    ...env,
    RMD_CLEANUP_ONLY_TMP: "0",
    RMD_CLEANUP_WORKTREE_ROOTS: handRoot,
    RMD_CLEANUP_LIVE_CHECKOUTS: reserve,
    RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS: "",
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_DUMP_ROOTS: "",
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_AGENT_SCRATCH: "",
  };
  const live = run(fx, config);
  assert.equal(live.status, 0, live.stderr);
  assert.ok(live.stdout.includes(`KEEP ${reserve}: protected by janitor configuration`), live.stdout);
  assert.equal(existsSync(join(reserve, "payload")), true);
  const bytes = keptBytes(reserve);
  assert.ok(bytes >= 512 * 1024, String(bytes));
  assert.equal(summaryRow(live.stdout, "sweep")?.startsWith(`SUMMARY class=sweep bytes_freed=0 bytes_kept=${bytes} refused=0 `), true, live.stdout);
  assert.doesNotMatch(live.stdout, /^SUMMARY class=(sweep|pass) .*bytes_kept=unknown/m);

  // A pass whose open-file probe fails refuses its sweeps once, in its own class; the kept checkout is still measured.
  const refused = run(fx, { ...config, FAKE_LSOF_FAIL: "1", DRY_RUN: "1" });
  assert.equal(refused.status, 0, refused.stderr);
  assert.match(refused.stdout, /^REFUSE sweeps: /m);
  assert.equal(summaryRow(refused.stdout, "pass")?.includes(" refused=1 "), true, refused.stdout);
  assert.equal(summaryRow(refused.stdout, "sweep")?.startsWith(`SUMMARY class=sweep bytes_freed=0 bytes_kept=${bytes} refused=0 `), true, refused.stdout);
});

// A state-disk worktree root that a running container reaches is kept whole; that readable root is measured.
test("W1-T14973 criterion 1: a container-reached shadowed root reports measured kept bytes", t => {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const state = join(fx.root, "mnt-rmd");
  const root = join(state, "state2", "worktrees");
  const tree = join(root, "run-W1-T9100-1");
  mkdirSync(tree, { recursive: true });
  git(tree, "init", "-q", "-b", "main");
  writeFileSync(join(tree, "payload"), Buffer.alloc(256 * 1024, 0x42));
  age(tree, 240);
  const docker = join(fx.root, "docker-mounts");
  writeFileSync(docker, `#!/usr/bin/env bash
case "$1" in
  ps) printf 'fixture-container\\n' ;;
  inspect) case "$*" in *.Name*) printf '/fixture-container\\n' ;; *Destination*) printf '${root}\\t/home/node/Remudero/worktrees\\n' ;; *) printf '${root}\\n' ;; esac ;;
  *) exit 64 ;;
esac
`, { mode: 0o755 });
  const result = run(fx, {
    RMD_CLEANUP_DOCKER: docker,
    RMD_CLEANUP_STATE_DISK: state, RMD_CLEANUP_WORKTREE_ROOTS: "", RMD_CLEANUP_LIVE_CHECKOUTS: "", RMD_CLEANUP_HOME_CLONES: "",
    RMD_CLEANUP_PRESERVE_ROOTS: "", RMD_CLEANUP_DUMP_ROOTS: "", RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "", RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_AGENT_SCRATCH: "", RMD_CLEANUP_TMP_ROOTS: "", RMD_CLEANUP_STATE_PARENTS: "", RMD_CLEANUP_RULING_NAMESPACES: "",
    RMD_CLEANUP_REVIEW_TMP_ROOTS: "", RMD_CLEANUP_REGEN_COVERAGE_PATHS: "", RMD_CLEANUP_SEED_VARIANT_PARENT: "",
    RMD_CLEANUP_SERVE_GENS_ROOTS: "", RMD_CLEANUP_PUBLISHED_REMOTES: join(fx.root, "origin.git"),
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(result.stdout.includes(`KEEP ${root}: a running container reaches this worktree root`), result.stdout);
  assert.equal(existsSync(join(tree, "payload")), true);
  const bytes = keptBytes(root);
  assert.ok(bytes >= 256 * 1024, String(bytes));
  assert.equal(summaryRow(result.stdout, "sweep")?.startsWith(`SUMMARY class=sweep bytes_freed=0 bytes_kept=${bytes} refused=0 `), true, result.stdout);
  assert.match(result.stdout, new RegExp(`^SUMMARY class=sweep .*kept_bytes_observed=${bytes} kept_size_unknown=0 `, "m"));
});

// Dumps a pass would compress: an incompressible one (its packed copy is larger, so it frees nothing) and a base64
// one. The dry run tallies the same freed bytes the live pass does, and the dry run changes nothing.
test("W1-T14973 criterion 3: a dry run tallies the bytes compression actually frees", t => {
  const { fx, env } = setup();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const root = join(fx.root, "dumps");
  const unit = join(root, "run");
  mkdirSync(unit, { recursive: true });
  const noise = join(unit, "noise.log");
  const text = join(unit, "base64.log");
  writeFileSync(noise, randomBytes(3 * 1024 * 1024));
  writeFileSync(text, randomBytes(3 * 1024 * 1024).toString("base64"));
  age(unit);
  assert.equal(statSync(text).size, 4 * 1024 * 1024);
  const packed = (path: string) => Number(execFileSync("sh", ["-c", 'gzip -6 -c -- "$1" | wc -c', "sh", path], { encoding: "utf8" }).trim());
  const expected = [noise, text].reduce((sum, path) => sum + Math.max(0, statSync(path).size - packed(path)), 0);
  assert.ok(expected > 0 && expected < 4 * 1024 * 1024, String(expected));
  const config = {
    ...env,
    RMD_CLEANUP_DUMP_ROOTS: root,
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_DUMP_MIN_MB: "1",
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_STATE_DISK: join(fx.root, "unused-state"),
    RMD_CLEANUP_AGENT_SCRATCH: "",
  };
  const freed = (stdout: string) => Number(summaryRow(stdout, "dumps")?.match(/ bytes_freed=(\d+) /)?.[1]);
  const dry = run(fx, { ...config, DRY_RUN: "1" });
  assert.equal(dry.status, 0, dry.stderr);
  for (const path of [noise, text]) assert.ok(dry.stdout.includes("DRYRUN would: gzip " + path), dry.stdout);
  assert.equal(existsSync(noise) && existsSync(text), true);
  assert.equal(existsSync(noise + ".gz") || existsSync(text + ".gz"), false);
  const live = run(fx, config);
  assert.equal(live.status, 0, live.stderr);
  assert.equal(existsSync(noise + ".gz") && existsSync(text + ".gz"), true, live.stdout);
  assert.equal(freed(live.stdout), expected, live.stdout);
  assert.equal(freed(dry.stdout), freed(live.stdout), dry.stdout);
});

test("W1-T14973 criterion 2: falling free space inside the horizon triggers a disk growth alert", () => {
  const { fx, sample, env } = setup();
  const first = run(fx, { ...env, RMD_CLEANUP_ONLY_TMP: "1" });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /^DISK-GROWTH /m);
  const saved = readFileSync(sample, "utf8");
  assert.match(saved, /^\/dev\/fake\t\d+\t500000$/m);
  const previousHour = Math.floor(Date.now() / 1000) - 3600;
  writeFileSync(sample, saved.replace(/\t\d+\t500000/, "\t" + previousHour + "\t500000"));
  const second = run(fx, { ...env, FAKE_USED: "600000", RMD_CLEANUP_ONLY_TMP: "1" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^DISK-GROWTH .*device=\/dev\/fake .*fills_within_hours=4\.0 /m);
  assert.match(readFileSync(sample, "utf8"), /^\/dev\/fake\t\d+\t600000$/m);
});

test("W1-T14973 criterion 3: dry-run reports reclaimable bytes without writing state", () => {
  const { fx, sample, env } = setup();
  const idle = scratchDir(fx, "rmd-idle", true);
  const result = run(fx, { ...env, DRY_RUN: "1", RMD_CLEANUP_ONLY_TMP: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^SUMMARY class=sweep bytes_freed=[1-9]\d* bytes_kept=0 refused=0 .*mode=dry-run$/m);
  assert.equal(existsSync(idle), true);
  assert.equal(existsSync(sample), false);
});

test("W1-T14973 criterion 4: a report write refusal preserves the existing removal and keep decisions", () => {
  const { fx, env } = setup();
  const idle = scratchDir(fx, "rmd-idle", true);
  const active = scratchDir(fx, "rmd-active", false);
  const dry = run(fx, { ...env, DRY_RUN: "1", RMD_CLEANUP_ONLY_TMP: "1" });
  const live = run(fx, { ...env, RMD_CLEANUP_GROWTH_FILE: fx.root, RMD_CLEANUP_ONLY_TMP: "1" });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(live.status, 0, live.stderr);
  const decisions = (output: string) => output.split("\n").filter(line => /^(KEEP|REMOVE) /.test(line));
  assert.deepEqual(decisions(live.stdout), decisions(dry.stdout));
  assert.ok(decisions(live.stdout).includes("REMOVE " + idle));
  assert.ok(decisions(live.stdout).some(line => line.startsWith("KEEP " + active + ":")));
  assert.match(live.stdout, /^WARN .*disk growth sample/m);
  assert.equal(existsSync(idle), false);
  assert.equal(existsSync(active), true);
});

test("W1-T14973: nested kept paths in one class contribute bytes only once", () => {
  const { fx, env } = setup();
  const parent = scratchDir(fx, "rmd-parent", false);
  const childRoot = join(parent, "nested-root");
  mkdirSync(childRoot);
  const child = join(childRoot, "rmd-child");
  mkdirSync(child);
  writeFileSync(join(child, "data"), "nested");
  const result = run(fx, {
    ...env,
    RMD_CLEANUP_ONLY_TMP: "1",
    RMD_CLEANUP_TMP_ROOTS: `${fx.scratch}:${childRoot}`,
  });
  assert.equal(result.status, 0, result.stderr);
  const row = result.stdout.split("\n").find(line => line.startsWith("SUMMARY class=sweep "));
  assert.ok(row, result.stdout);
  const observed = Number(row!.match(/kept_bytes_observed=(\d+)/)?.[1]);
  const parentBytes = Number(execFileSync("du", ["-skx", "--", parent], { encoding: "utf8" }).split("\t")[0]) * 1024;
  const childBytes = Number(execFileSync("du", ["-skx", "--", child], { encoding: "utf8" }).split("\t")[0]) * 1024;
  assert.equal(observed, parentBytes);
  assert.ok(observed < parentBytes + childBytes, row);
});

test("W1-T14973: interrupted preservation copies tally measured bytes in dry-run and live passes", () => {
  const { fx, env } = setup();
  const preserveRoot = join(fx.root, "preserved");
  const incoming = join(preserveRoot, ".incoming-interrupted");
  mkdirSync(incoming, { recursive: true });
  writeFileSync(join(incoming, "payload"), "interrupted copy");
  age(incoming);
  const roots = {
    ...env,
    RMD_CLEANUP_ONLY_TMP: "0",
    RMD_CLEANUP_PRESERVE_ROOT: preserveRoot,
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_DUMP_ROOTS: "",
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_AGENT_SCRATCH: "",
  };
  const dry = run(fx, { ...roots, DRY_RUN: "1" });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^REMOVE .*\.incoming-interrupted: interrupted preservation$/m);
  assert.match(dry.stdout, /^SUMMARY class=retention bytes_freed=[1-9]\d* bytes_kept=0 refused=0 .*mode=dry-run$/m);
  assert.equal(existsSync(incoming), true);

  const live = run(fx, roots);
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /^SUMMARY class=retention bytes_freed=[1-9]\d* bytes_kept=0 refused=0 .*mode=live$/m);
  assert.equal(existsSync(incoming), false);
});

test("W1-T14973: readable dump and seed-variant holds report measured kept bytes", () => {
  const { fx, env } = setup();
  const dumpRoot = join(fx.root, "dumps");
  const dump = join(dumpRoot, "large.log");
  mkdirSync(dumpRoot);
  writeFileSync(dump, Buffer.alloc(2 * 1024 * 1024));
  age(dump);
  writeFileSync(fx.lsofList, `${dump}\n`);

  const seedParent = join(fx.root, "seeds");
  const seed = join(seedParent, "dependencies-current");
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "payload"), "current store");
  const seedConfig = join(fx.home, ".config", "remudero", "dependency-seeds.json");
  mkdirSync(join(fx.home, ".config", "remudero"), { recursive: true });
  writeFileSync(seedConfig, JSON.stringify({ root: seed }));

  const result = run(fx, {
    ...env,
    RMD_CLEANUP_ONLY_TMP: "0",
    RMD_CLEANUP_DUMP_ROOTS: dumpRoot,
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_DUMP_MIN_MB: "1",
    RMD_CLEANUP_SEED_VARIANT_PARENT: seedParent,
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_AGENT_SCRATCH: "",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^SUMMARY class=dumps bytes_freed=0 bytes_kept=${2 * 1024 * 1024} refused=0 `, "m"));
  assert.match(result.stdout, /^SUMMARY class=regenerable-cache bytes_freed=0 bytes_kept=[1-9]\d* refused=0 /m);
});

test("W1-T14973: an orphan home worktree reports bytes for the tree being kept", () => {
  const { fx, env } = setup();
  const { main } = repos(fx);
  const tree = join(main, ".claude", "worktrees", "orphan");
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "missing-admin")}\n`);
  writeFileSync(join(tree, "payload"), "kept orphan tree");
  const result = run(fx, {
    ...env,
    RMD_CLEANUP_ONLY_TMP: "0",
    RMD_CLEANUP_HOME_CLONES: main,
    RMD_CLEANUP_PRESERVE_ROOTS: fx.root,
    RMD_CLEANUP_DUMP_ROOTS: "",
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_AGENT_SCRATCH: "",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.split("\n").some(line => line.startsWith(`KEEP ${tree}:`)), result.stdout);
  assert.match(result.stdout, /^SUMMARY class=home-orphan bytes_freed=0 bytes_kept=[1-9]\d* refused=0 /m);
  assert.match(result.stdout, /^SUMMARY class=preserve-retire bytes_freed=0 bytes_kept=[1-9]\d* refused=0 /m);
});

test("W1-T14973: a protected listed home worktree is measured by the home-clone class", () => {
  const { fx, env } = setup();
  const { main, addWorktree } = repos(fx);
  const tree = addWorktree("protected-home-tree", "protected-home-tree-branch");
  writeFileSync(join(tree, "payload"), "kept worktree payload");
  const result = run(fx, {
    ...env,
    RMD_CLEANUP_ONLY_TMP: "0",
    RMD_CLEANUP_HOME_CLONES: main,
    RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS: tree,
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_DUMP_ROOTS: "",
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_AGENT_SCRATCH: "",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`KEEP ${tree}: protected by janitor configuration`), result.stdout);
  assert.match(result.stdout, /^SUMMARY class=home-orphan bytes_freed=0 bytes_kept=[1-9]\d* refused=0 /m);
});

test("W1-T14973: dry-run tsx reclaim is excluded from the kept cache size", () => {
  const { fx } = setup();
  const cache = join(fx.scratch, "tsx-fixture");
  mkdirSync(cache);
  const stale = join(cache, "stale.tsx");
  const young = join(cache, "young.tsx");
  writeFileSync(young, Buffer.alloc(64 * 1024, 0x27));
  writeFileSync(stale, Buffer.alloc(3 * 1024 * 1024, 0x31));
  age(stale);
  const expected = stateAllocatedBytes(stale);
  const kept = stateAllocatedBytes(cache) - expected;
  const result = run(fx, { DRY_RUN: "1", RMD_CLEANUP_ONLY_TMP: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(stale) && existsSync(young), true);
  assert.match(result.stdout, new RegExp(`^SUMMARY class=tsx bytes_freed=${expected} bytes_kept=${kept} refused=0 .*mode=dry-run$`, "m"));
});

test("W1-T14973: dry-run held-worktree retirement does not also project cache pruning", () => {
  const { fx } = setup();
  const { main, addWorktree } = repos(fx);
  const tree = addWorktree("held-dry-run", "held-dry-run-branch");
  mkdirSync(join(tree, "node_modules"));
  writeFileSync(join(tree, ".gitignore"), "node_modules/\n");
  writeFileSync(join(tree, "node_modules", "payload"), Buffer.alloc(2 * 1024 * 1024, 0x32));
  // Dirty worktrees are held and preserved; the dry-run projects removing the entire unit.
  writeFileSync(join(tree, "uncommitted"), "work in progress\n");
  age(tree, 72);
  const expected = Number(execFileSync("du", ["-sk", tree], { encoding: "utf8" }).split("\t")[0]) * 1024;
  const env = {
    DRY_RUN: "1",
    RMD_CLEANUP_ONLY_TMP: "0",
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_DUMP_ROOTS: "",
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_AGENT_SCRATCH: "",
    RMD_CLEANUP_WORKTREE_ROOTS: join(tree, ".."),
    RMD_CLEANUP_LIVE_CHECKOUTS: "",
    RMD_CLEANUP_HOME_CLONES: main,
    RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS: "",
    RMD_CLEANUP_STATE_PARENTS: "",
    RMD_CLEANUP_STATE_DISK: join(fx.root, "unused-state"),
    RMD_CLEANUP_HELD_WORKTREE_DAYS: "1",
  };
  const result = run(fx, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(tree), true);
  assert.match(result.stdout, new RegExp(`^SUMMARY class=held-worktree bytes_freed=${expected} bytes_kept=0 refused=0 .*mode=dry-run$`, "m"));
  assert.ok(result.stdout.includes("KEEP " + tree + ": uncommitted changes"), result.stdout);
  assert.ok(result.stdout.includes("PRUNE " + join(tree, "node_modules") + ":"), result.stdout);
  assert.match(result.stdout, /^SUMMARY class=prune bytes_freed=0 bytes_kept=0 /m);

  writeFileSync(join(tree, ".rmd-janitor-keep"), "keep the source tree\n");
  age(tree, 72);
  const ctime = statSync(tree).ctimeMs;
  const deps = join(tree, "node_modules");
  const kept = run(fx, env);
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(existsSync(deps), true);
  assert.match(kept.stdout, new RegExp('^SUMMARY class=prune bytes_freed=' + stateAllocatedBytes(deps) + ' ', 'm'));
  assert.equal(statSync(tree).ctimeMs, ctime);
});

const stateAllocatedBytes = (path: string) => Number(execFileSync("du", ["-sk", path], { encoding: "utf8" }).split(/\s+/)[0]) * 1024;
test("W1-T14973: a dry run distinguishes kept state children from reclaimed ones", () => {
  const fx = fixture();
  const state = join(fx.root, "state-device");
  const kept = join(state, "agent-claude");
  const idle = join(state, "old-cache");
  mkdirSync(kept, { recursive: true });
  mkdirSync(idle);
  writeFileSync(join(kept, "data"), Buffer.alloc(2 * 1024 * 1024, 0x34));
  writeFileSync(join(idle, "data"), Buffer.alloc(4 * 1024 * 1024, 0x38));
  age(idle);
  const result = run(fx, { DRY_RUN: "1", RMD_CLEANUP_ONLY_TMP: "1", RMD_CLEANUP_STATE_DISK: state, RMD_CLEANUP_STATE_PARENTS: state });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split("\n");
  const summary = lines.find(line => line.startsWith("SUMMARY class=sweep "));
  const decision = lines.filter(line => line.startsWith("KEEP ") || line.startsWith("REMOVE ")).join("\n");
  assert.ok(decision.includes(`KEEP ${kept}: state-disk deny-list`), decision);
  assert.ok(decision.includes(`REMOVE ${idle}`), decision);
  assert.match(summary ?? "", new RegExp(`^SUMMARY class=sweep bytes_freed=${stateAllocatedBytes(idle)} bytes_kept=${stateAllocatedBytes(kept)} refused=0 `));
  assert.equal(existsSync(kept) && existsSync(idle), true);
});

test("W1-T14973: live and dry reports put expired and held dumps on one line", t => {
  const { fx, env } = setup();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const root = join(fx.root, "dumps");
  const unit = join(root, "run");
  mkdirSync(unit, { recursive: true });
  const expired = join(unit, "expired.json");
  const held = join(unit, "held.json");
  writeFileSync(expired, Buffer.alloc(2 * 1024 * 1024, 0x32));
  writeFileSync(held, Buffer.alloc(3 * 1024 * 1024, 0x45));
  age(unit, 72);
  writeFileSync(fx.lsofList, held + "\n");
  const expiredBytes = stateAllocatedBytes(expired);
  const heldBytes = stateAllocatedBytes(held);
  const config = {
    ...env,
    RMD_CLEANUP_DUMP_ROOTS: root,
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_DUMP_MIN_MB: "1",
    RMD_CLEANUP_DUMP_RETAIN_DAYS: "1",
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_STATE_DISK: join(fx.root, "unused-state"),
    RMD_CLEANUP_AGENT_SCRATCH: "",
  };
  const dry = run(fx, { ...config, DRY_RUN: "1" });
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.includes("REMOVE " + expired + ": dump unchanged"), dry.stdout);
  assert.ok(dry.stdout.includes("DRYRUN would: gzip " + expired), dry.stdout);
  assert.equal(existsSync(expired), true);
  const live = run(fx, config);
  assert.equal(live.status, 0, live.stderr);
  assert.equal(existsSync(expired), false);
  assert.equal(existsSync(held), true);
  for (const result of [dry, live]) {
    const expected = "SUMMARY class=dumps bytes_freed=" + expiredBytes + " bytes_kept=" + heldBytes + " refused=0 ";
    assert.ok(result.stdout.split("\n").some(line => line.startsWith(expected)), result.stdout);
    assert.doesNotMatch(result.stdout, /^SUMMARY class=dumps-/m);
  }
});

test("W1-T14973: a dry scratch pass and a live pass agree when two scans reach the same payload", t => {
  const { fx, env } = setup();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const unit = scratchDir(fx, "rmd-overlap", false);
  const leaf = join(unit, "large.log");
  writeFileSync(leaf, Buffer.alloc(3 * 1024 * 1024, 0x51));
  age(unit);
  const bytes = stateAllocatedBytes(unit);
  const config = { ...env, RMD_CLEANUP_ONLY_TMP: "1", RMD_CLEANUP_BIG_MB: "1" };
  const dry = run(fx, { ...config, DRY_RUN: "1" });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(existsSync(leaf), true);
  const decisions = dry.stdout.split("\n");
  for (const path of [unit, leaf]) assert.ok(decisions.includes("REMOVE " + path), dry.stdout);
  const live = run(fx, config);
  assert.equal(live.status, 0, live.stderr);
  assert.equal(existsSync(unit), false);
  const expected = "SUMMARY class=sweep bytes_freed=" + bytes + " bytes_kept=0 refused=0 ";
  for (const result of [dry, live]) {
    assert.ok(result.stdout.split("\n").some(line => line.startsWith(expected)), result.stdout);
  }
});
