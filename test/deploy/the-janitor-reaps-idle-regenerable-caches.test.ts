/**
 * W1-T14972: regenerable caches no other janitor pass reached: review folders under instance tmp folders, a coverage
 * cache, an old dependency seed variant and a serve generations folder entry neither slot names. Each is removed
 * only on its owner's own proof that it is unused, once idle past the window; the live member of each is kept.
 * Driven as the real deploy/rmd-host-cleanup.sh against fixture roots only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { join } from "node:path";

import { age, fixture, git, repos, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

interface Rig { fx: Fixture; tmp: string; coverage: string; locks: string; seeds: string; gens: string }

function rig(): Rig {
  const fx = fixture();
  const tmp = join(fx.root, "instance-state", "tmp");
  const coverage = join(fx.root, "host", "coverage");
  const locks = join(fx.root, "coverage-locks");
  const seeds = join(fx.root, "share-remudero");
  const gens = join(fx.root, "serve-gens");
  for (const d of [tmp, coverage, locks, seeds, gens]) mkdirSync(d, { recursive: true });
  writeFileSync(join(coverage, "lcov.info"), "TN:\n");
  return { fx, tmp, coverage, locks, seeds, gens };
}

function pass(r: Rig, extra: Record<string, string> = {}) {
  const inherited = { ...process.env };
  delete inherited.RMD_DEPENDENCY_SEED_ROOT;
  const env: Record<string, string | undefined> = {
    ...inherited, ...r.fx.env,
    RMD_CLEANUP_REVIEW_TMP_ROOTS: join(r.fx.root, "*", "tmp"), RMD_CLEANUP_REGEN_COVERAGE_PATHS: r.coverage,
    RMD_CLEANUP_COVERAGE_LOCK_DIR: r.locks, RMD_CLEANUP_SEED_VARIANT_PARENT: r.seeds, RMD_CLEANUP_SERVE_GENS_ROOTS: join(r.fx.root, "serve-gens*"),
    RMD_CLEANUP_TMP_ROOTS: "", RMD_CLEANUP_PRESERVE_ROOTS: "", RMD_CLEANUP_DUMP_ROOTS: "", ...extra,
  };
  const out = spawnSync("bash", ["deploy/rmd-host-cleanup.sh"], { encoding: "utf8", env });
  assert.equal(out.status, 0, out.stderr + out.stdout);
  return out.stdout;
}

function folder(path: string, file = "payload"): string {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, file), "regenerable\n");
  return path;
}

function dockerMounts(r: Rig, ...paths: string[]): void {
  const list = join(r.fx.root, "docker-mounts.txt");
  writeFileSync(list, paths.join("\n") + "\n");
  const docker = join(r.fx.root, "bin", "docker");
  writeFileSync(docker, `#!/usr/bin/env bash
if [ "$1" = ps ]; then echo janitor-fixture; exit 0; fi
case "$*" in
  *Destination*) cat "\${RMD_FAKE_DOCKER_PAIRS:-$RMD_FAKE_DOCKER_MOUNTS}" ;;
  *Mounts*) cat "$RMD_FAKE_DOCKER_MOUNTS" ;;
  *Name*) echo /janitor-fixture ;;
esac
`);
  chmodSync(docker, 0o755);
  r.fx.env.RMD_FAKE_DOCKER_MOUNTS = list;
}

/** The running container's mount table as source and destination pairs, as `docker inspect` prints it. */
function dockerPairs(r: Rig, pairs: [source: string, destination: string][]): void {
  const list = join(r.fx.root, "docker-pairs.txt");
  writeFileSync(list, pairs.map(([s, d]) => `${s}\t${d}`).join("\n") + "\n");
  r.fx.env.RMD_FAKE_DOCKER_PAIRS = list;
}

const mountNamespace = (): string => (existsSync("/proc/self/ns/mnt") ? readlinkSync("/proc/self/ns/mnt") : "host");
const GENERATION = "a".repeat(64);

/** A seed store at `dir` with one generation whose consumer record names `checkout`. */
function seedStore(dir: string, checkout: string): string {
  folder(dir, ".rmd-dependency-seed-root.json");
  const consumers = join(dir, GENERATION, "consumers");
  mkdirSync(consumers, { recursive: true });
  writeFileSync(join(consumers, `${"c".repeat(64)}.json`), JSON.stringify({ checkout, mountNamespace: mountNamespace() }));
  return dir;
}

/** Writes a node_modules seed marker naming `seed` into the folder at `path`, as the owner's registerConsumer writes it. */
function withSeedMarker(path: string, seed: string): string {
  mkdirSync(join(path, "node_modules"), { recursive: true });
  writeFileSync(join(path, "node_modules", ".rmd-dependency-seed.json"), JSON.stringify({ version: 1, key: GENERATION, seed, checkout: path, method: "copy" }));
  return path;
}

/** The link census must tolerate a refused sibling outside the seed store being judged. */
function refuseSymlinkWalkInside(r: Rig, denied: string): void {
  const wrapper = join(r.fx.root, "bin", "find-refused-symlink-walk");
  writeFileSync(wrapper, [
    "#!/usr/bin/env bash",
    'case " $* " in',
    '  *" -type l -print "*)',
    `    find "$@" 2>&1 | awk -v d='${denied}' 'index($0, d "/") != 1 { print }'`,
    `    echo "find: '${denied}': Permission denied" >&2`,
    "    exit 1 ;;",
    `  *) exec '${r.fx.env.RMD_CLEANUP_FIND}' "$@" ;;`,
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  r.fx.env.RMD_CLEANUP_FIND = wrapper;
}

/** Seal a store read-only, files then folders, the way the owner seals a published generation. */
function sealReadOnly(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sealReadOnly(path);
    else chmodSync(path, 0o444);
  }
  chmodSync(dir, 0o555);
}

test("W1-T14972 criterion 1: an idle tmp review folder and an idle coverage cache with no lock held are removed", () => {
  const r = rig();
  const review = folder(join(r.tmp, "governed-app-review-pr6-20261005"));
  const fresh = folder(join(r.tmp, "governed-app-review-pr7-now"));
  age(review);
  age(r.coverage);
  const out = pass(r);
  assert.equal(existsSync(review), false, out);
  assert.equal(existsSync(r.coverage), false, out);
  assert.match(out, new RegExp(`REMOVE ${r.coverage}: coverage cache idle past the window, no lock held`));
  assert.equal(existsSync(fresh), true, "a review folder written within the window stays");
});

test("W1-T14972 criterion 1: idle review children of the container-mounted tmp root are swept, while a mounted folder stays", () => {
  const r = rig();
  const review = folder(join(r.tmp, "governed-app-review-pr8-20261005"));
  const mounted = folder(join(r.tmp, "governed-app-review-pr9-20261005"));
  age(review); age(mounted);
  dockerMounts(r, r.tmp, mounted);
  const out = pass(r);
  assert.equal(existsSync(review), false, out);
  assert.equal(existsSync(mounted), true, out);
  assert.match(out, new RegExp(`KEEP ${mounted}: running container mount`));
});

test("W1-T14972 criterion 2: a seed variant that is not current and no checkout links to is removed", () => {
  const r = rig();
  const current = seedStore(join(r.seeds, "dependencies"), join(r.fx.root, "gone-checkout"));
  const variant = seedStore(join(r.seeds, "dependencies-w1-t9001"), join(r.fx.root, "gone-checkout"));
  const liveCheckout = withSeedMarker(join(r.fx.root, "live-checkout"), join(r.seeds, "dependencies-w1-t9002", GENERATION));
  const used = seedStore(join(r.seeds, "dependencies-w1-t9002"), liveCheckout);
  for (const p of [variant, used]) age(p);
  // A published generation is read-only; the janitor restores owner write only once the variant is proven unused.
  sealReadOnly(variant);
  const dry = pass(r, { DRY_RUN: "1" });
  assert.equal(existsSync(variant), true, dry);
  assert.equal(statSync(variant).mode & 0o777, 0o555, `dry run preserves the sealed store mode:\n${dry}`);
  assert.equal(statSync(join(variant, GENERATION, "consumers", `${"c".repeat(64)}.json`)).mode & 0o777, 0o444, dry);
  const out = pass(r);
  assert.equal(existsSync(variant), false, out);
  assert.match(out, new RegExp(`REMOVE ${variant}: seed variant that is not the current store and that nothing uses`));
  assert.equal(existsSync(used), true, out);
  assert.match(out, new RegExp(`KEEP ${used}: seed variant; consumer checkout ${liveCheckout} links to this store`));
  assert.equal(existsSync(current), true, out);
});

test("W1-T14972 criterion 2: a variant whose recorded checkouts still exist but link elsewhere, or not at all, is removed", () => {
  const r = rig();
  const current = seedStore(join(r.seeds, "dependencies"), join(r.fx.root, "gone-checkout"));
  // The checkout registered with this variant was later re-pointed at the current store, as a re-prime leaves it.
  const repointed = withSeedMarker(join(r.fx.root, "repointed-checkout"), join(current, GENERATION));
  const stale = seedStore(join(r.seeds, "dependencies-w1-t9005"), repointed);
  // A recorded checkout that exists with no node_modules seed marker at all does not link to anything either.
  const unlinked = folder(join(r.fx.root, "unlinked-checkout"));
  const orphan = seedStore(join(r.seeds, "dependencies-w1-t9006"), unlinked);
  for (const p of [stale, orphan]) age(p);
  const out = pass(r);
  for (const removed of [stale, orphan]) {
    assert.equal(existsSync(removed), false, `${removed}:\n${out}`);
    assert.match(out, new RegExp(`REMOVE ${removed}: seed variant that is not the current store and that nothing uses`));
  }
  for (const checkout of [repointed, unlinked]) assert.equal(existsSync(checkout), true, "the checkouts themselves are never touched");
  assert.equal(existsSync(join(repointed, "node_modules", ".rmd-dependency-seed.json")), true, out);
});

test("W1-T14972 criterion 2: a refused symlink-scan folder outside the candidate does not keep an unused seed variant", () => {
  const r = rig();
  const current = seedStore(join(r.seeds, "dependencies"), join(r.fx.root, "gone-checkout"));
  const variant = seedStore(join(r.seeds, "dependencies-w1-t9010"), join(r.fx.root, "gone-checkout"));
  const denied = join(r.fx.home, "account", ".claude", "worktrees", "root-only-tmp-entry");
  folder(denied);
  age(variant);
  refuseSymlinkWalkInside(r, denied);

  const out = pass(r);
  assert.equal(existsSync(variant), false, out);
  assert.match(out, new RegExp(`REMOVE ${variant}: seed variant that is not the current store and that nothing uses`));
  assert.equal(existsSync(current), true, out);
});

test("W1-T14972 criterion 2: a variant is kept when a recorded checkout's seed marker cannot be read or its namespace is foreign", () => {
  const r = rig();
  seedStore(join(r.seeds, "dependencies"), join(r.fx.root, "gone-checkout"));
  const garbled = folder(join(r.fx.root, "garbled-checkout"));
  mkdirSync(join(garbled, "node_modules"), { recursive: true });
  writeFileSync(join(garbled, "node_modules", ".rmd-dependency-seed.json"), "{ not json");
  const unreadable = seedStore(join(r.seeds, "dependencies-w1-t9007"), garbled);
  const foreign = folder(join(r.seeds, "dependencies-w1-t9008"), ".rmd-dependency-seed-root.json");
  mkdirSync(join(foreign, GENERATION, "consumers"), { recursive: true });
  writeFileSync(join(foreign, GENERATION, "consumers", `${"d".repeat(64)}.json`), JSON.stringify({ checkout: join(r.fx.root, "gone-checkout"), mountNamespace: "mnt:[1]" }));
  for (const p of [unreadable, foreign]) age(p);
  const out = pass(r);
  assert.equal(existsSync(unreadable), true, out);
  assert.match(out, new RegExp(`KEEP ${unreadable}: seed variant; consumer checkout ${garbled} has an unreadable seed marker`));
  assert.equal(existsSync(foreign), true, out);
  assert.match(out, new RegExp(`KEEP ${foreign}: seed variant; consumer .* in mount namespace mnt:\\[1\\]`));
});

test("W1-T14972 criterion 3: a serve generation neither serve pointer names is removed", () => {
  const r = rig();
  const stray = folder(join(r.gens, "operator-cockpit"));
  folder(join(r.gens, "a"));
  folder(join(r.gens, "b"));
  age(r.gens);
  const out = pass(r);
  assert.equal(existsSync(stray), false, out);
  assert.match(out, new RegExp(`REMOVE ${stray}: serve generations folder entry neither slot names`));
});

test("W1-T14972 criterion 3: a serve child of the container-mounted generations root is removable", () => {
  const r = rig();
  const stray = folder(join(r.gens, "operator-cockpit"));
  folder(join(r.gens, "a")); folder(join(r.gens, "b"));
  age(r.gens);
  dockerMounts(r, r.gens);
  const out = pass(r);
  assert.equal(existsSync(stray), false, out);
  assert.match(out, new RegExp(`REMOVE ${stray}: serve generations folder entry neither slot names`));
});

test("W1-T14972 criterion 3: git-worktree serve generations under the container-mounted root are removed once published, container-path gitdir included", () => {
  const r = rig();
  const { main } = repos(r.fx);
  const slotA = folder(join(r.gens, "a"));
  const slotB = folder(join(r.gens, "b"));
  const worktree = (name: string): string => {
    const dir = join(r.gens, name);
    git(main, "worktree", "add", "--quiet", "--detach", dir, "HEAD");
    return dir;
  };
  // An operator's worktree generation the host's Git reads directly.
  const published = worktree("operator-cockpit");
  // The same, holding a commit no remote has: the publication checks still keep it.
  const unpublished = worktree("operator-draft");
  git(unpublished, "commit", "--allow-empty", "-q", "-m", "operator work");
  // A generation made inside the serve container (serve-slots.ts): both Git pointers name container paths.
  const containerMade = worktree("container-made");
  const record = join(main, ".git", "worktrees", "container-made");
  writeFileSync(join(containerMade, ".git"), "gitdir: /home/node/remudero/.git/worktrees/container-made\n");
  writeFileSync(join(record, "gitdir"), "/home/node/rmd-serve-gens/container-made/.git\n");
  // A container-path pointer no running container's mounts map: its Git state is unreadable, so it stays.
  const unmapped = folder(join(r.gens, "unmapped"), "README");
  writeFileSync(join(unmapped, ".git"), "gitdir: /elsewhere/.git/worktrees/unmapped\n");
  age(r.gens);
  age(join(main, ".git", "worktrees"));
  dockerMounts(r, r.gens, main);
  dockerPairs(r, [[r.gens, "/home/node/rmd-serve-gens"], [main, "/home/node/remudero"]]);
  const out = pass(r);
  assert.equal(existsSync(published), false, out);
  assert.match(out, new RegExp(`REMOVE ${published}`));
  assert.equal(existsSync(containerMade), false, out);
  assert.match(out, new RegExp(`REMOVE ${containerMade}`));
  assert.equal(existsSync(record), false, `the container-made generation's worktree record goes with it:\n${out}`);
  assert.equal(existsSync(unpublished), true, out);
  assert.match(out, new RegExp(`KEEP ${unpublished}: not-proven-published`));
  assert.equal(existsSync(unmapped), true, out);
  assert.match(out, new RegExp(`KEEP ${unmapped}: serve generation; its Git metadata is not readable from the host`));
  for (const slot of [slotA, slotB]) assert.equal(existsSync(slot), true, out);
  assert.doesNotMatch(out, new RegExp(`KEEP ${r.gens}/[^:]*: running container mount`), "the generations root's mount holds none of its children");
});

test("W1-T14972 criterion 4: invariant:the-live-member-is-kept — the current seed, serve's current and previous generations and a locked cache are kept", () => {
  const r = rig();
  const current = seedStore(join(r.seeds, "dependencies-w1-t9003"), join(r.fx.root, "gone-checkout"));
  const slotA = folder(join(r.gens, "a"));
  const slotB = folder(join(r.gens, "b"));
  const lock = join(r.locks, "rmd-c-0123456789ab.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "holder.json"), JSON.stringify({ pid: process.pid, host: hostname(), scratch: r.coverage }));
  for (const p of [current, r.gens, r.coverage]) age(p);
  const out = pass(r, { RMD_DEPENDENCY_SEED_ROOT: current });
  for (const kept of [current, slotA, slotB, r.coverage]) assert.equal(existsSync(kept), true, `${kept} stays:\n${out}`);
  assert.match(out, new RegExp(`KEEP ${current}: the current dependency seed store`));
  assert.match(out, new RegExp(`KEEP ${r.coverage}: coverage cache; its lock .* is held by live pid ${process.pid}`));
});

test("W1-T14972 criterion 4: invariant:the-live-member-is-kept — the store the account's seed config names is kept", () => {
  const r = rig();
  const configured = seedStore(join(r.seeds, "dependencies-w1-t9004"), join(r.fx.root, "gone-checkout"));
  mkdirSync(join(r.fx.home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(r.fx.home, ".config", "remudero", "dependency-seeds.json"), JSON.stringify({ enabled: true, root: configured }, null, 2));
  age(configured);
  const out = pass(r);
  assert.equal(existsSync(configured), true, out);
  assert.match(out, new RegExp(`KEEP ${configured}: the current dependency seed store`));
});

test("W1-T14972 criterion 4: coverage lock owner records with live, foreign or incomplete holders keep the matching cache", () => {
  for (const [label, holder] of [
    ["live pid", { pid: process.pid, host: hostname(), scratch: "/different/scratch" }],
    ["foreign host", { pid: 987654321, host: "another-host", scratch: "/different/scratch" }],
    ["empty holder", null],
  ] as const) {
    const r = rig();
    const lock = join(r.locks, "coverage.lock");
    mkdirSync(lock, { recursive: true });
    if (holder) writeFileSync(join(lock, "holder.json"), JSON.stringify(holder));
    else writeFileSync(join(lock, "holder.json"), "");
    age(r.coverage);
    const out = pass(r);
    assert.equal(existsSync(r.coverage), true, `${label}: ${out}`);
    assert.match(out, new RegExp(`KEEP ${r.coverage}: coverage cache; its lock .* ${label === "live pid" ? `is held by live pid ${process.pid}` : label === "foreign host" ? "is held from host another-host" : "has an unattributed holder"}`));
  }
});

const WEEK_HOURS = 7 * 24;

/** A test slot folder whose compile cache holds a file of `hours` in each of two Node versions, and one younger file. */
function slotCache(r: Rig, hours: number) {
  const slots = join(r.fx.root, "test-slots");
  const cache = join(slots, "node-compile-cache");
  const retired = folder(join(cache, "v24.22.2-x64-964aae3f-1000"), "0a1b2c3d");
  const current = folder(join(cache, "v24.24.0-x64-964aae3f-1000"), "00000001");
  writeFileSync(join(current, "00000002"), "written by a recent test run\n");
  age(join(retired, "0a1b2c3d"), hours);
  age(join(current, "00000001"), hours);
  age(join(current, "00000002"), WEEK_HOURS - 1);
  return { slots, cache, retired, current, env: { RMD_CLEANUP_SLOT_COMPILE_CACHES: cache } };
}

test("the test slots' compile cache loses the files not written for seven days, then the emptied version folder", () => {
  const r = rig();
  const { cache, retired, current, env } = slotCache(r, WEEK_HOURS + 1);
  const out = pass(r, env);
  assert.match(out, new RegExp(`PRUNE ${cache}: [0-9]+ bytes, 2 compile cache files not written for 7 days`));
  assert.deepEqual(readdirSync(retired), [], "a Node version no longer in use loses every file");
  assert.deepEqual(readdirSync(current), ["00000002"], "the version in use loses only its old file");

  age(retired, WEEK_HOURS + 1);
  pass(r, env);
  assert.equal(existsSync(retired), false, "the emptied version folder goes on a later pass");
  assert.equal(existsSync(current), true);
});

test("trimming the slots' compile cache keeps younger files, slot records and other folders, and a dry run removes nothing", () => {
  const r = rig();
  const { slots, cache, retired, current, env } = slotCache(r, WEEK_HOURS + 1);
  const note = join(folder(join(cache, "notes")), "payload");
  const record = join(slots, "slot-1.json");
  writeFileSync(record, "{}\n");
  age(note, WEEK_HOURS + 1);
  age(record, WEEK_HOURS + 1);
  const dry = pass(r, { ...env, DRY_RUN: "1" });
  assert.deepEqual([readdirSync(retired), readdirSync(current)], [["0a1b2c3d"], ["00000001", "00000002"]], `a dry run removes nothing:\n${dry}`);
  pass(r, env);
  assert.deepEqual(readdirSync(current), ["00000002"], "the younger file stays");
  assert.equal(existsSync(note), true, "a folder that is no Node version's stays");
  assert.equal(existsSync(record), true, "the slot records beside the cache stay");
});
