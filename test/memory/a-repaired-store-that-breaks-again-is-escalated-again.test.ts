import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { cloneIntegrityPreflight, repairMissingObjects } from "#src/lib/clone-integrity.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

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

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "store-recurrence");
  const { origin, clone } = originWithClone(join(dir, "managed"), { scope: t, seed: { "payload.txt": "recoverable\n" } });
  const oid = clone.git("rev-parse", "HEAD:payload.txt");
  const object = join(clone.dir, ".git", "objects", oid.slice(0, 2), oid.slice(2));
  const bytes = readFileSync(object);
  const bodies: string[] = [];
  const deps = {
    log: () => {},
    escalation: { runId: "store-recurrence", ledgerPath: writeLedger([], { scope: t }).path, issues: () => ({
      create: (_title: string, body: string) => {
        bodies.push(body);
        return `https://github.com/example/project/issues/${bodies.length}`;
      },
    }) },
  };
  const missing = async () => {
    const reading = await cloneIntegrityPreflight(clone.dir);
    if (reading.kind !== "missing") assert.fail(JSON.stringify(reading));
    return reading;
  };
  return {
    dir, clone, bodies, deps, missing,
    breakStore: () => unlinkSync(object),
    restore: () => writeFileSync(object, bytes),
    stopFetch: () => clone.git("remote", "set-url", "origin", join(dir, "unavailable-origin")),
    allowFetch: () => clone.git("remote", "set-url", "origin", origin.dir),
  };
}

test("W1-T20670 criterion 4: a clean store opens no escalation issue", async (t) => {
  const w = fixture(t);
  const calls: (readonly string[])[] = [];
  assert.deepEqual(await cloneIntegrityPreflight(w.clone.dir, { ...w.deps, runGit: (dir, args, budget) => {
    calls.push(args);
    return readGit(dir, args, budget);
  } }), { kind: "clean" });
  assert.equal(calls.length, 1, "a process with no escalation latch only runs the scan");
  assert.equal(calls[0][0], "fsck");
  assert.deepEqual(w.bodies, []);
});

test("W1-T20670 criterion 1: a store repaired by a repair and broken again escalates a second time", async (t) => {
  const w = fixture(t);
  w.breakStore();
  w.stopFetch();
  const reading = await w.missing();
  assert.equal((await repairMissingObjects(reading, w.deps)).kind, "missing");
  assert.equal(w.bodies.length, 1);
  w.allowFetch();
  assert.deepEqual(await repairMissingObjects(reading, w.deps), { kind: "clean" });
  assert.equal(w.bodies.length, 1, "recovery opens no issue");
  w.breakStore();
  w.stopFetch();
  assert.equal((await repairMissingObjects(await w.missing(), w.deps)).kind, "missing");
  assert.equal(w.bodies.length, 2);
});

test("W1-T20670 criterion 2: a store read clean by preflight alone and broken again escalates a second time", async (t) => {
  const w = fixture(t);
  const worktree = w.clone.addWorktree(join(w.dir, "borrower"), "run-borrower");
  w.breakStore();
  w.stopFetch();
  assert.equal((await repairMissingObjects(await w.missing(), w.deps)).kind, "missing");
  assert.equal(w.bodies.length, 1);
  w.restore();
  assert.deepEqual(await cloneIntegrityPreflight(worktree.dir), { kind: "clean" });
  assert.equal(w.bodies.length, 1, "a clean reading through another worktree opens no issue");
  w.breakStore();
  assert.equal((await repairMissingObjects(await w.missing(), w.deps)).kind, "missing");
  assert.equal(w.bodies.length, 2);
});

test("W1-T20670 criterion 3: a still-missing store opens one escalation issue across repeated repairs", async (t) => {
  const w = fixture(t);
  w.breakStore();
  w.stopFetch();
  for (let i = 0; i < 3; i++) {
    assert.equal((await repairMissingObjects(await w.missing(), w.deps)).kind, "missing");
    assert.equal(w.bodies.length, 1);
  }
});

test("W1-T20670 criterion 5: the clone-integrity module keeps no destructive git or filesystem call", () => {
  // @source-text-subject — the contract explicitly forbids destructive calls in this module's source.
  const source = readFileSync(join(REPO_ROOT, "src/lib/clone-integrity.ts"), "utf8");
  assert.doesNotMatch(source, /"(?:prune|gc|repack|clone|--prune|--prune-tags|--delete|worktree prune)"|\b(?:rm|unlink|remove|rename)(?:Sync)?\(/);
});

test("a clean scan that cannot resolve its store retains that store's escalation latch", async (t) => {
  for (const failure of ["git", "realpath"]) await t.test(failure, async (t) => {
    const w = fixture(t);
    w.breakStore();
    w.stopFetch();
    await repairMissingObjects(await w.missing(), w.deps);
    assert.equal(w.bodies.length, 1);
    w.restore();
    let resolutions = 0;
    assert.deepEqual(await cloneIntegrityPreflight(w.clone.dir, { runGit: (dir, args, budget) => {
      if (args[0] !== "rev-parse") return readGit(dir, args, budget);
      resolutions++;
      return Promise.resolve(failure === "git"
        ? { code: 1, stdout: "", stderr: "common directory unreadable" }
        : { code: 0, stdout: join(w.dir, "absent-store"), stderr: "" });
    } }), { kind: "clean" });
    assert.equal(resolutions, 1);
    w.breakStore();
    await repairMissingObjects(await w.missing(), w.deps);
    assert.equal(w.bodies.length, 1, "failed identity resolution keeps the latch");
  });
});

test("reading one store clean leaves another missing store's escalation latch intact", async (t) => {
  const repaired = fixture(t), stillMissing = fixture(t);
  for (const w of [repaired, stillMissing]) {
    w.breakStore();
    w.stopFetch();
    await repairMissingObjects(await w.missing(), w.deps);
    assert.equal(w.bodies.length, 1);
  }
  repaired.restore();
  assert.deepEqual(await cloneIntegrityPreflight(repaired.clone.dir), { kind: "clean" });
  repaired.breakStore();
  for (const w of [repaired, stillMissing]) await repairMissingObjects(await w.missing(), w.deps);
  assert.equal(repaired.bodies.length, 2);
  assert.equal(stillMissing.bodies.length, 1);
});

test("objects arriving during a scan also clear the recovered store's escalation latch", async (t) => {
  const w = fixture(t);
  w.breakStore();
  w.stopFetch();
  await repairMissingObjects(await w.missing(), w.deps);
  assert.equal(w.bodies.length, 1);
  w.restore();
  const other = w.clone.addWorktree(join(w.dir, "other-build"), "run-other");
  writeFileSync(join(other.dir, "work.txt"), "another build\n");
  other.git("add", "work.txt");
  other.git("commit", "-qm", "other work");
  const head = other.git("rev-parse", "HEAD");
  const commit = join(w.clone.dir, ".git", "objects", head.slice(0, 2), head.slice(2));
  assert.deepEqual(await cloneIntegrityPreflight(w.clone.dir, { runGit: async (dir, args, budget) => {
    if (args[0] !== "fsck") return readGit(dir, args, budget);
    renameSync(commit, `${commit}.arriving`);
    try {
      const reading = await readGit(dir, args, budget);
      assert.match(reading.stdout + reading.stderr, /invalid sha1 pointer/, "control: the scan missed the commit");
      return reading;
    } finally {
      renameSync(`${commit}.arriving`, commit);
    }
  } }), { kind: "clean" });
  w.breakStore();
  await repairMissingObjects(await w.missing(), w.deps);
  assert.equal(w.bodies.length, 2);
});

test("an issue still open for a recovered store suppresses a duplicate on recurrence", async (t) => {
  const w = fixture(t);
  let reads = 0;
  const deps = { ...w.deps, escalation: { ...w.deps.escalation, issues: () => ({
    ...w.deps.escalation.issues(),
    listOpen: () => {
      reads++;
      return w.bodies.map((body, i) => ({ number: i + 1, url: `https://github.com/example/project/issues/${i + 1}`,
        state: "open", title: "Missing Git objects", body }));
    },
  }) } };
  w.breakStore();
  w.stopFetch();
  await repairMissingObjects(await w.missing(), deps);
  assert.equal(w.bodies.length, 1);
  const before = reads;
  w.restore();
  assert.deepEqual(await cloneIntegrityPreflight(w.clone.dir), { kind: "clean" });
  w.breakStore();
  await repairMissingObjects(await w.missing(), deps);
  assert.ok(reads > before, "recurrence checks open issues after clearing the in-process latch");
  assert.equal(w.bodies.length, 1);
});
