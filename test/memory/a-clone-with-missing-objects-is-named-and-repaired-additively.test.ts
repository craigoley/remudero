import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { addWorktreeFromCheckedBase, waitForManagedCheckout } from "#src/cli/commands/run-task-verb.js";
import { cloneIntegrityPreflight, repairMissingObjects } from "#src/lib/clone-integrity.js";
import { BOOT_RECEIPT_DIR } from "#src/lib/object-reaper.js";
import { acquireInflightLock } from "#src/lib/inflight-lock.js";
import { originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const exec = promisify(execFile);

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "store-integrity");
  const { origin, clone } = originWithClone(join(dir, "managed"), { scope: t, seed: { "payload.txt": "available upstream\n" } });
  return { origin, clone, dir };
}

function removeBlob(repo: GitRepo, path: string): string {
  const oid = repo.git("rev-parse", `HEAD:${path}`);
  unlinkSync(join(repo.dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
  return oid;
}

async function missing(repo: GitRepo, deps?: Parameters<typeof cloneIntegrityPreflight>[1]) {
  const reading = await cloneIntegrityPreflight(repo.dir, deps);
  if (reading.kind !== "missing") assert.fail(JSON.stringify(reading));
  return reading;
}

const logRows = () => {
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  return { rows, log: (step: string, fields: Record<string, unknown> = {}) => rows.push({ step, fields }) };
};

const readGit: NonNullable<Parameters<typeof cloneIntegrityPreflight>[1]>["runGit"] = async (dir, args) => {
  try {
    return { code: 0, ...await exec("git", ["-C", dir, ...args], { encoding: "utf8" }) };
  } catch (error) {
    const failure = error as Error & { code: number; stdout: string; stderr: string };
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
};

test("cloneIntegrityPreflight names a deleted loose blob under the ref that reaches it", async (t) => {
  const { clone, dir } = fixture(t);
  assert.deepEqual(await cloneIntegrityPreflight(clone.dir), { kind: "clean" });
  const worktree = clone.addWorktree(join(dir, "borrower"), "run-work");
  const oid = removeBlob(clone, "payload.txt");
  const reading = await missing(clone);
  assert.equal(reading.objects.length, 1);
  const ref = "refs/remotes/origin/main";
  assert.deepEqual(reading.byRef.find((group) => group.ref === ref)?.objects, [
    { oid, type: "blob", name: `${ref}:payload.txt`, ref },
  ]);
  assert.deepEqual(reading.byWorktree.find((tree) => tree.path === worktree.dir)?.objects, [
    { oid, type: "blob", name: "refs/heads/run-work:payload.txt", ref: "refs/heads/run-work" },
  ]);
});

test("repairMissingObjects refetches only affected refs additively and reports the after-count", async (t) => {
  const { origin, clone } = fixture(t);
  // An independent healthy branch avoids reaching the payload through main's history.
  clone.git("switch", "--orphan", "independent");
  writeFileSync(join(clone.dir, "independent.txt"), "independent history\n");
  clone.git("add", "independent.txt");
  clone.git("commit", "-m", "independent history");
  clone.git("push", "--quiet", "origin", "independent");
  clone.git("switch", "main");
  clone.git("fetch", "--quiet", "origin");
  clone.git("config", "remote.origin.prune", "true");
  clone.git("config", "remote.origin.pruneTags", "true");
  clone.git("update-ref", "refs/remotes/origin/stale", "refs/heads/independent");
  clone.git("tag", "keep-local", "refs/heads/independent");
  const oid = removeBlob(clone, "payload.txt");
  assert.equal(origin.git("cat-file", "-t", oid), "blob");
  const beforeRefs = clone.git("show-ref");
  const beforeFetchHead = readFileSync(join(clone.dir, ".git", "FETCH_HEAD"), "utf8");
  const reading = await missing(clone);
  const { log, rows } = logRows();
  const fetches: (readonly string[])[] = [];
  const after = await repairMissingObjects(reading, {
    log,
    runGit: (dir, args, budgetMs) => {
      if (args.includes("fetch")) fetches.push(args);
      return readGit(dir, args, budgetMs);
    },
  });
  assert.deepEqual(after, { kind: "clean" });
  assert.equal(clone.git("cat-file", "-t", oid), "blob");
  assert.equal(clone.git("show-ref"), beforeRefs);
  assert.equal(readFileSync(join(clone.dir, ".git", "FETCH_HEAD"), "utf8"), beforeFetchHead);
  assert.equal(fetches.length, 1);
  const [fetch] = fetches;
  assert.deepEqual(fetch.slice(0, 5), ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "fetch"]);
  assert.ok(fetch.includes("--refetch"));
  assert.ok(fetch.includes("--no-prune"));
  assert.deepEqual(fetch.slice(fetch.indexOf("origin") + 1), ["refs/heads/main"]);
  assert.deepEqual(rows, [{ step: "clone_integrity.repaired", fields: {
    store: reading.store, before: 1, after: 0, refs: ["refs/remotes/origin/main"],
    missing: reading.objects, affected_refs: reading.byRef, worktrees: reading.byWorktree,
    remaining: [], remaining_refs: [], unread_refs: [], reason: "clean",
  } }]);
});

test("no clone-integrity path prunes or replaces a store and a still-missing store escalates once", async (t) => {
  // @source-text-subject — the safety contract also forbids destructive Git commands in this module.
  const source = readFileSync(join(REPO_ROOT, "src/lib/clone-integrity.ts"), "utf8");
  assert.doesNotMatch(source, /"(?:prune|gc|repack|clone|--prune|--prune-tags|--delete|worktree prune)"|\b(?:rm|unlink|remove|rename)(?:Sync)?\(/);

  const { clone, dir } = fixture(t);
  const worktree = clone.addWorktree(join(dir, "active"), "run-held");
  writeFileSync(join(worktree.dir, "local.txt"), "local only");
  worktree.git("add", "local.txt");
  worktree.git("commit", "-m", "local work");
  const oid = worktree.git("rev-parse", "HEAD:local.txt");
  unlinkSync(join(clone.dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
  const inflightDir = join(dir, "inflight");
  const held = acquireInflightLock(inflightDir, "W1-T100", { run_id: "held" });
  t.after(() => held.release());
  writeFileSync(join(inflightDir, "interrupted.lock"), "{");
  const mounts = join(clone.dir, ".git", BOOT_RECEIPT_DIR);
  mkdirSync(mounts);
  writeFileSync(join(mounts, "peer-instance"), '{"boot":1}\n');
  const reading = await missing(clone, { inflightDir });
  assert.deepEqual(reading.byRef.map(({ ref }) => ref), ["refs/heads/run-held"]);
  assert.deepEqual(reading.claims.entries[0].refs, ["refs/heads/run-held", "refs/remotes/origin/run-held"]);
  assert.match(reading.claims.unread ?? "", /interrupted\.lock: invalid claim/);
  const { log, rows } = logRows();
  const bodies: string[] = [];
  const deps = {
    log,
    runGit: async () => assert.fail("a local-only missing object has no applicable refetch"),
    escalation: { runId: "store-check", ledgerPath: writeLedger([], { scope: t }).path, issues: () => ({
      create: (_title: string, body: string) => {
        bodies.push(body);
        return "https://github.com/example/project/issues/1";
      },
    }) },
  };
  assert.deepEqual(await repairMissingObjects(reading, deps), reading);
  assert.deepEqual(await repairMissingObjects(reading, deps), reading);
  assert.equal(bodies.length, 1);
  for (const detail of [oid, "refs/heads/run-held", "peer-instance", worktree.dir, "W1-T100.lock"]) {
    assert.ok(bodies[0].includes(detail), detail);
  }
  assert.equal(rows.filter(({ step }) => step === "clone_integrity.escalate").length, 1);
  assert.equal(rows.find(({ step }) => step === "clone_integrity.repaired")?.fields.after, 1);

  const refresh = await waitForManagedCheckout(
    { execFilePromise: exec }, clone.dir, join(dir, "managed.lock"), log, () => assert.fail("must keep the existing install"),
    undefined, undefined, { inflightDir, neededRefs: ["refs/remotes/origin/main", "refs/heads/run-other"],
      prepareHealthyStore: async () => assert.fail("must defer housekeeping while objects are missing") },
  );
  try {
    assert.equal(refresh.kind, "skipped");
    if (refresh.kind !== "skipped") assert.fail("expected degraded checkout");
    assert.equal(refresh.integrityIncomplete, true);
    assert.match(refresh.reason, /missing elsewhere/);
    const other = join(dir, "other");
    clone.git("update-ref", "refs/remotes/origin/retired", "HEAD");
    clone.git("config", "remote.origin.prune", "true");
    await addWorktreeFromCheckedBase(clone.dir, other, "run-other", { log });
    assert.equal(readFileSync(join(other, "payload.txt"), "utf8"), "available upstream\n");
    assert.equal(clone.git("rev-parse", "refs/remotes/origin/retired"), clone.git("rev-parse", "HEAD"));
  } finally {
    refresh.release();
  }
});

test("managed checkout refresh defers a lane with missing objects on its needed ref", async (t) => {
  const { clone, dir } = fixture(t);
  const oid = removeBlob(clone, "payload.txt");
  clone.git("remote", "set-url", "origin", join(dir, "unavailable-origin"));
  const { log, rows } = logRows();
  const lock = join(dir, "managed.lock");
  await assert.rejects(waitForManagedCheckout(
    { execFilePromise: exec }, clone.dir, lock, log, () => assert.fail("must defer before installing"),
    undefined, undefined, { inflightDir: join(dir, "unreadable-claims"), neededRefs: ["refs/remotes/origin/main"] },
  ), /Git objects still missing or unreadable for refs\/remotes\/origin\/main/);
  assert.ok(rows.some(({ step, fields }) => step === "clone_integrity.repaired" && JSON.stringify(fields.missing).includes(oid)));
  assert.equal(rows.find(({ step }) => step === "clone_integrity.repaired")?.fields.after, 1);
  assert.throws(() => readFileSync(lock), { code: "ENOENT" });
});

test("a Git failure without a missing object report is unreadable", async (t) => {
  const { dir } = ownedFixtureDir(t, "unreadable-store");
  const result = await cloneIntegrityPreflight(dir);
  assert.equal(result.kind, "unreadable");
  if (result.kind === "unreadable") assert.match(result.reason, /not a git repository/);
});
