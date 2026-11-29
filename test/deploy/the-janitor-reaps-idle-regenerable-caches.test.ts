/**
 * W1-T14972: regenerable caches no other janitor pass reached: review folders under instance tmp folders, a coverage
 * cache, an old dependency seed variant and a serve generations folder entry neither slot names. Each is removed
 * only on its owner's own proof that it is unused, once idle past the window; the live member of each is kept.
 * Driven as the real deploy/rmd-host-cleanup.sh against fixture roots only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { join } from "node:path";

import { age, fixture, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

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
  *Mounts*) cat "$RMD_FAKE_DOCKER_MOUNTS" ;;
  *Name*) echo /janitor-fixture ;;
esac
`);
  chmodSync(docker, 0o755);
  r.fx.env.RMD_FAKE_DOCKER_MOUNTS = list;
}

const mountNamespace = (): string => (existsSync("/proc/self/ns/mnt") ? readlinkSync("/proc/self/ns/mnt") : "host");

/** A seed store at `dir` with one generation whose consumer record names `checkout`. */
function seedStore(dir: string, checkout: string): string {
  folder(dir, ".rmd-dependency-seed-root.json");
  const consumers = join(dir, "a".repeat(64), "consumers");
  mkdirSync(consumers, { recursive: true });
  writeFileSync(join(consumers, `${"c".repeat(64)}.json`), JSON.stringify({ checkout, mountNamespace: mountNamespace() }));
  return dir;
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
  seedStore(join(r.seeds, "dependencies"), join(r.fx.root, "gone-checkout"));
  const variant = seedStore(join(r.seeds, "dependencies-w1-t9001"), join(r.fx.root, "gone-checkout"));
  for (const p of [variant, join(variant, "a".repeat(64)), join(variant, "a".repeat(64), "consumers")]) chmodSync(p, 0o555);
  chmodSync(join(variant, "a".repeat(64), "consumers", `${"c".repeat(64)}.json`), 0o444);
  const liveCheckout = folder(join(r.fx.root, "live-checkout"));
  const used = seedStore(join(r.seeds, "dependencies-w1-t9002"), liveCheckout);
  for (const p of [variant, used]) age(p);
  const rmGuard = join(r.fx.root, "bin", "rm");
  writeFileSync(rmGuard, `#!/usr/bin/env bash
for arg; do
  if [ "$arg" = "$RMD_READONLY_SEED_CHECK" ] && find "$arg" ! -perm -u+w -print -quit | grep -q .; then
    echo 'seed tree still has read-only entries' >&2
    exit 73
  fi
done
exec /bin/rm "$@"
`);
  chmodSync(rmGuard, 0o755);
  const out = pass(r, { PATH: `${join(r.fx.root, "bin")}:${process.env.PATH}`, RMD_READONLY_SEED_CHECK: variant });
  assert.equal(existsSync(variant), false, out);
  assert.match(out, new RegExp(`REMOVE ${variant}: seed variant that is not the current store and that nothing uses`));
  assert.equal(existsSync(used), true, out);
  assert.match(out, new RegExp(`KEEP ${used}: seed variant; consumer checkout ${liveCheckout} exists`));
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
