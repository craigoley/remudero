import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

import { waitForManagedCheckout } from "#src/cli/commands/run-task-verb.js";
import { cloneIntegrityPreflight } from "#src/lib/clone-integrity.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type RunGit = NonNullable<NonNullable<Parameters<typeof cloneIntegrityPreflight>[1]>["runGit"]>;
const exec = promisify(execFile);
const readGit: RunGit = async (dir, args) => {
  try {
    return { code: 0, ...await exec("git", ["-C", dir, ...args], { encoding: "utf8" }) };
  } catch (error) {
    const failure = error as Error & { code: number; stdout: string; stderr: string };
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
};
const objectFile = (repo: GitRepo, oid: string) => join(repo.dir, ".git", "objects", oid.slice(0, 2), oid.slice(2));

function world(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "object-scan");
  const { clone } = originWithClone(join(dir, "managed"), { scope: t, seed: { "payload.txt": "upstream\n" } });
  const lock = join(dir, "managed-checkout-app.lock"), scanLock = join(dir, "managed-checkout-app.object-scan.json.lock");
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  /** For each full scan: whether the lock every build waits for was held while it ran. */
  const scans: boolean[] = [];
  let prepared = 0;
  const build = async () => {
    const refresh = await waitForManagedCheckout({ execFilePromise: exec }, clone.dir, lock,
      (step, fields = {}) => void rows.push({ step, fields }), () => {}, undefined, undefined, {
        neededRefs: ["refs/remotes/origin/main", "refs/heads/run-new"],
        prepareHealthyStore: async () => void prepared++,
        runGit: (at, args, budgetMs) => {
          if (args[0] === "fsck") scans.push(existsSync(lock));
          return readGit(at, args, budgetMs);
        },
      });
    refresh.release();
    return refresh;
  };
  /** A commit on a branch of its own, as another build makes one. */
  const otherBuildCommits = (): string => {
    const tree = clone.addWorktree(join(dir, "other-build"), "run-other");
    writeFileSync(join(tree.dir, "work.txt"), "other work\n");
    tree.git("add", "work.txt");
    tree.git("commit", "-qm", "other work");
    return tree.git("rev-parse", "HEAD");
  };
  return { clone, build, scans, rows, scanLock, dir, prepared: () => prepared, otherBuildCommits };
}

test("W1-T20453: the full object scan runs once, and never while a build holds the checkout lock", async (t) => {
  const w = world(t);
  for (let i = 0; i < 3; i++) assert.equal((await w.build()).kind, "unborrowed");
  assert.deepEqual(w.scans, [false]);
  assert.equal(w.prepared(), 3);
  assert.deepEqual(w.rows.filter((r) => r.step === "clone_integrity.scanned").map((r) => r.fields.kind), ["clean"]);
});

test("W1-T20453: a build starts while another build is still scanning the store", async (t) => {
  const w = world(t);
  const scanning = acquireDrainLock(w.scanLock);
  try {
    assert.equal((await w.build()).kind, "unborrowed");
    assert.deepEqual(w.scans, []);
  } finally {
    scanning.release();
  }
  await w.build();
  assert.deepEqual(w.scans, [false], "a scan nobody finished is still due");
});

test("W1-T20453: a commit made while the scan runs is not a missing object", async (t) => {
  const w = world(t);
  const file = objectFile(w.clone, w.otherBuildCommits());
  const midScan: RunGit = async (dir, args, budgetMs) => {
    if (args[0] !== "fsck") return readGit(dir, args, budgetMs);
    renameSync(file, `${file}.later`);
    try {
      const reading = await readGit(dir, args, budgetMs);
      assert.match(reading.stdout + reading.stderr, /invalid sha1 pointer/, "control: the scan did miss it");
      return reading;
    } finally {
      renameSync(`${file}.later`, file);
    }
  };
  assert.deepEqual(await cloneIntegrityPreflight(w.clone.dir, { runGit: midScan }), { kind: "clean" });
});

test("W1-T20453: a commit that arrived without its files is still missing objects", async (t) => {
  const w = world(t);
  const commit = w.otherBuildCommits(), file = objectFile(w.clone, commit);
  unlinkSync(objectFile(w.clone, w.clone.git("rev-parse", `${commit}^{tree}`)));
  // Without its index, only the commit names the lost tree.
  unlinkSync(join(w.clone.dir, ".git", "worktrees", "other-build", "index"));
  const midScan: RunGit = async (dir, args, budgetMs) => {
    if (args[0] !== "fsck" || args.includes("--no-reflogs")) return readGit(dir, args, budgetMs);
    renameSync(file, `${file}.later`);
    try { return await readGit(dir, args, budgetMs); } finally { renameSync(`${file}.later`, file); }
  };
  assert.notEqual((await cloneIntegrityPreflight(w.clone.dir, { runGit: midScan })).kind, "clean");
});

test("W1-T20453: a store with objects missing elsewhere is scanned again by each build until it reads clean, and is not tidied before", async (t) => {
  const w = world(t);
  const file = objectFile(w.clone, w.clone.git("rev-parse", `${w.otherBuildCommits()}:work.txt`));
  renameSync(file, `${file}.lost`);
  for (let i = 0; i < 2; i++) {
    const refresh = await w.build();
    assert.ok(refresh.kind === "skipped" && refresh.integrityIncomplete);
    assert.match(refresh.reason, /missing elsewhere/);
  }
  assert.equal(w.prepared(), 0);
  renameSync(`${file}.lost`, file);
  assert.equal((await w.build()).kind, "unborrowed");
  assert.equal(w.prepared(), 1);
  assert.ok(w.scans.length >= 3 && w.scans.every((held) => !held));
});

test("W1-T20750: an empty tree that Git knows without a file is not a missing object", async (t) => {
  const { clone } = world(t);
  // A dispatch claim is a commit of the empty tree. Git never needs that tree's file, but its object scan asks for it.
  const tree = clone.git("hash-object", "-w", "-t", "tree", "/dev/null");
  clone.git("update-ref", "refs/rmd-dispatch/W1-T1", clone.git("commit-tree", tree, "-m", "claim"));
  unlinkSync(objectFile(clone, tree));
  const scan = await readGit(clone.dir, ["fsck", "--connectivity-only", "--no-dangling", "--name-objects"], 0);
  assert.equal(scan.stdout, `missing tree ${tree} (refs/rmd-dispatch/W1-T1:)\n`, "control: the scan reports it");
  // The real reader, not the fake one above: it is the one that added words of its own to the scan.
  assert.deepEqual(await cloneIntegrityPreflight(clone.dir), { kind: "clean" });

  const full = clone.git("rev-parse", "HEAD^{tree}"), gone = clone.git("commit-tree", full, "-m", "gone");
  clone.git("update-ref", "refs/keep/child", clone.git("commit-tree", full, "-p", gone, "-m", "child"));
  unlinkSync(objectFile(clone, gone));
  assert.equal((await cloneIntegrityPreflight(clone.dir)).kind, "missing", "a commit that is really gone is still reported");
});
