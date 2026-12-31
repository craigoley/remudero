import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: execute the entrypoint's shell functions in isolation from container supervision.
const source = readFileSync(join(REPO_ROOT, "deploy/entrypoint.sh"), "utf8");
const functions = source.slice(source.indexOf("shared_git()"), source.indexOf("# Fetch, guard, checkout"));

function run(tree: string, store: string, origin: string, action: string) {
  const result = spawnSync("bash", ["-c", `set -euo pipefail
TREE=$1; SHARED_STORE=$2; REPO_URL=$3
FETCH_LOCK_RETRY_MAX=1; FETCH_LOCK_RETRY_PAUSE_S=0
log() { :; }
${functions}
${action}
`, "fixture", tree, store, origin], { encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "" } });
  assert.equal(result.status, 0, result.stderr);
}

test("test/deploy/the-instance-clones-share-one-object-store.test.ts: clones borrow and existing clones fetch only into the lender", (t) => {
  const origin = gitRepo({ scope: t });
  const store = gitRepo({ scope: t, bare: true });
  const old = gitRepo({ scope: t, cloneFrom: origin.dir });
  const root = mkdtempSync(join(tmpdir(), "rmd-shared-clone-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cold = join(root, "cold");
  run(cold, store.dir, origin.dir, 'shared_git clone');
  assert.equal(readFileSync(join(cold, ".git/objects/info/alternates"), "utf8").trim(), `${store.dir}/objects`);
  writeFileSync(join(origin.dir, "new.txt"), "new content\n");
  origin.git("add", "new.txt");
  origin.git("commit", "-qm", "advance");
  run(old.dir, store.dir, origin.dir, 'boot_fetch; boot_fetch');
  assert.equal(old.git("rev-parse", "origin/main"), origin.git("rev-parse", "HEAD"));
  assert.equal(readFileSync(join(old.dir, ".git/objects/info/alternates"), "utf8"), `${store.dir}/objects\n`);
  const blob = origin.git("rev-parse", "HEAD:new.txt");
  assert.equal(store.git("cat-file", "-p", blob), "new content");
  assert.equal(existsSync(join(old.dir, ".git/objects", blob.slice(0, 2), blob.slice(2))), false);
  assert.equal(store.git("config", "gc.pruneExpire"), "never");
  assert.equal(store.git("config", "gc.auto"), "0");
});

test("W1-T11145 criterion 2: missing or unusable stores retain the origin fetch and never enable lender pruning", (t) => {
  const origin = gitRepo({ scope: t });
  const clone = gitRepo({ scope: t, cloneFrom: origin.dir });
  origin.git("commit", "--allow-empty", "-qm", "advance");
  const stores = [join(origin.dir, "missing"), origin.dir];
  // Root can read mode-000 files; that store would be usable for a root borrower.
  if (process.getuid?.() !== 0) {
    const unreadable = gitRepo({ scope: t, bare: true });
    chmodSync(join(unreadable.dir, "HEAD"), 0);
    stores.push(unreadable.dir);
  }
  for (const store of stores) {
    run(clone.dir, store, origin.dir, "boot_fetch");
    assert.equal(clone.git("rev-parse", "origin/main"), origin.git("rev-parse", "HEAD"));
  }
  assert.throws(() => readFileSync(join(clone.dir, ".git/objects/info/alternates")));
  const lender = gitRepo({ scope: t, bare: true });
  lender.git("config", "gc.pruneExpire", "now");
  lender.git("config", "gc.auto", "1");
  run(clone.dir, lender.dir, origin.dir, "boot_fetch");
  assert.equal(lender.git("config", "gc.pruneExpire"), "never");
  assert.equal(lender.git("config", "gc.auto"), "0");
});

test("a busy lender falls back within the boot retry bound", async (t) => {
  const origin = gitRepo({ scope: t });
  const store = gitRepo({ scope: t, bare: true });
  const clone = gitRepo({ scope: t, cloneFrom: origin.dir });
  origin.git("commit", "--allow-empty", "-qm", "advance");
  const holder = spawn("flock", [join(store.dir, "rmd-fetch.lock"), "bash", "-c", "printf ready; read -r release"],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, NODE_V8_COVERAGE: "" } });
  try {
    await once(holder.stdout, "data");
    run(clone.dir, store.dir, origin.dir, "boot_fetch");
    assert.equal(clone.git("rev-parse", "origin/main"), origin.git("rev-parse", "HEAD"));
    assert.throws(() => readFileSync(join(clone.dir, ".git/objects/info/alternates")));
  } finally {
    const closed = once(holder, "close");
    holder.stdin.end("release\n");
    await closed;
  }
});
