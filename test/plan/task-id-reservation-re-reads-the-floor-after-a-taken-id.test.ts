/**
 * W1-T17682 — reserveTaskIdRemote seeded from max(refs/rmd-id/*)+1 once, then walked n+1 after every
 * taken id. While the fleet minted a run of ids, a reservation replayed each of them one push at a
 * time (about 11 probes, about 50 min on 2026-12-21). A taken id now re-reads the namespace and the
 * next attempt jumps above every id it holds; with no contention the one read stays one.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import * as reservation from "#src/lib/task-id-reservation.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";

type Git = (args: string[]) => { status: number; stdout: string; stderr: string };

/** A bare origin and a clone, with a git runner that records every call the reserver makes. */
function remoteFixture(kind: string): { origin: ReturnType<typeof gitRepo>; git: Git } {
  const origin = gitRepo({ bare: true, kind: `${kind}-origin` });
  const work = gitRepo({ cloneFrom: origin.dir, kind: `${kind}-work` });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
    GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
    GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
    GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const git: Git = (args) => {
    const r = spawnSync("git", args, { cwd: work.dir, encoding: "utf8", env });
    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { origin, git };
}

/** Another writer's claims on `ids`, held by a live branch so a reclaim leaves them taken. */
function rivalClaims(git: Git, ids: number[], branch: string): void {
  const tree = git(["hash-object", "-t", "tree", "/dev/null"]).stdout.trim();
  const msg = reservation.formatReservationAnchorMessage({ branch, pid: 4242, host: "rival-host", startedAt: new Date().toISOString(), source: "automatic" });
  const sha = git(["commit-tree", tree, "-m", msg]).stdout.trim();
  const refspecs = ids.map((n) => `${sha}:refs/rmd-id/W1-T${n}`);
  const pushed = git(["push", "origin", ...refspecs, `${sha}:refs/heads/${branch}`]);
  assert.equal(pushed.status, 0, `the rival claims landed: ${pushed.stderr}`);
}

const isNamespaceRead = (args: string[]) => args[0] === "ls-remote" && args.includes("refs/rmd-id/*");

test("W1-T17682 a taken id re-reads the namespace and the next attempt jumps above it", () => {
  const { origin, git } = remoteFixture("w17682-jump");
  rivalClaims(git, [100], "plan-file-w17682-seed");
  const calls: string[][] = [];
  let rivalDone = false;
  // The rival mints W1-T101..W1-T110 AFTER this reserver read its floor (101) and before its first push.
  const run: Git = (args) => {
    if (!rivalDone && args[0] === "push" && /refs\/rmd-id\//.test(args.join(" "))) {
      rivalDone = true;
      rivalClaims(git, Array.from({ length: 10 }, (_, i) => 101 + i), "plan-file-w17682-rival");
    }
    calls.push(args);
    return git(args);
  };
  const base = reservation.gitRemoteRefReserver({ run, filingBranch: "plan-file-w17682", policyCurrency: () => ({ status: "current" }), say: () => {} });
  const tried: string[] = [];
  const reserver: reservation.RemoteRefReserver = {
    ...base,
    attempt: (taskId, anchor) => {
      const outcome = base.attempt(taskId, anchor);
      tried.push(`${taskId}:${outcome}`);
      return outcome;
    },
  };

  const handle = reservation.reserveTaskIdRemote(90, reserver);

  assert.ok(rivalDone, "control: the rival really minted ids mid-walk");
  assert.deepEqual(tried, ["W1-T101:taken", "W1-T111:created"], "after the taken id the walk jumped above the rival's run");
  assert.equal(handle.taskId, "W1-T111");
  assert.equal(handle.attempts, 2);
  assert.equal(calls.filter(isNamespaceRead).length, 2, "one seeding read, one re-read after the taken id");
  const holder = reservation.parseReservationHolderLine(origin.git("log", "-1", "--format=%B", "refs/rmd-id/W1-T111"));
  assert.equal(holder.status === "known" && holder.holder.branch, "plan-file-w17682", "origin holds our claim on the id we got");
  for (const n of [101, 105, 110]) {
    const rival = reservation.parseReservationHolderLine(origin.git("log", "-1", "--format=%B", `refs/rmd-id/W1-T${n}`));
    assert.equal(rival.status === "known" && rival.holder.branch, "plan-file-w17682-rival", `the rival's W1-T${n} is untouched`);
  }
});

test("W1-T17682 a jump is bounded by maxScan attempts and never moves below n+1", () => {
  const tried: string[] = [];
  const floors = [200, 150, 260];
  const reserver: reservation.RemoteRefReserver = {
    mintAnchor: () => "a".repeat(40),
    reservedFloor: () => floors.shift() ?? "unknown",
    attempt(taskId: string) {
      tried.push(taskId);
      return "taken";
    },
  };
  assert.throws(
    () => reservation.reserveTaskIdRemote(10, reserver, { maxScan: 3 }),
    (e: unknown) => e instanceof reservation.TaskIdReservationError && e.outcome === "exhausted" && /W1-T200\.\.W1-T260/.test(e.message),
  );
  assert.deepEqual(tried, ["W1-T200", "W1-T201", "W1-T260"], "a floor below n+1 is ignored; one above is jumped to; three attempts in all");
});

test("W1-T17682 a reservation with no taken id still reads the namespace once", () => {
  const { git } = remoteFixture("w17682-quiet");
  rivalClaims(git, [300], "plan-file-w17682-seed");
  const calls: string[][] = [];
  const run: Git = (args) => {
    calls.push(args);
    return git(args);
  };
  const reserver = reservation.gitRemoteRefReserver({ run, filingBranch: "plan-file-w17682", policyCurrency: () => ({ status: "current" }), say: () => {} });
  const block = reservation.reserveTaskIdBlockRemote(280, 3, reserver);
  assert.deepEqual(block.taskIds, ["W1-T301", "W1-T302", "W1-T303"]);
  assert.equal(calls.filter((a) => a[0] === "ls-remote").length, 1, "an uncontended block reads the namespace exactly once");

  // A reserver that offers no floor walks n+1 exactly as before.
  const tried: string[] = [];
  const noFloor: reservation.RemoteRefReserver = {
    mintAnchor: () => "b".repeat(40),
    attempt(taskId: string) {
      tried.push(taskId);
      return tried.length < 3 ? "taken" : "created";
    },
  };
  assert.equal(reservation.reserveTaskIdRemote(500, noFloor).taskId, "W1-T502");
  assert.deepEqual(tried, ["W1-T500", "W1-T501", "W1-T502"]);

  // A non-default id family never consults the W1 floor, taken or not.
  const prefixed: string[] = [];
  let floorReads = 0;
  const family: reservation.RemoteRefReserver = {
    mintAnchor: () => "c".repeat(40),
    reservedFloor: () => {
      floorReads++;
      return 9000;
    },
    attempt(taskId: string) {
      prefixed.push(taskId);
      return prefixed.length < 2 ? "taken" : "created";
    },
  };
  assert.equal(reservation.reserveTaskIdRemote(7, family, { idFor: (n) => `PORTAL-T${n}` }).taskId, "PORTAL-T8");
  assert.equal(floorReads, 0);
});
