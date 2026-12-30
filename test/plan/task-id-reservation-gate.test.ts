import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { formatReservationAnchorMessage, taskIdReservationRef } from "#src/lib/task-id-reservation.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @ts-expect-error The executable gate is an .mjs module outside the TypeScript project.
const { checkOwners } = await import("#scripts/task-id-reservation-gate.mjs") as {
  checkOwners: (
    ids: string[],
    remote: string,
    branch: string,
    run: (args: string[]) => { status: number; stdout: string; stderr: string },
  ) => void;
};

const ID = "W1-T12030";
const OTHER_ID = "W1-T12031";
const EXISTING_ID = "W1-T12032";
const BRANCH = "filings/new-task";
const EXISTING_SHARD = `plan/tasks.d/${EXISTING_ID}-existing.yaml`;
const BRANCH_REF = `refs/heads/${BRANCH}`;

const task = (id: string) => ({ id, title: `Task ${id}`, repo: "owner/repo", type: "implement", verify: "auto" });

function fixture(t: TestContext, separateCatalog = false) {
  const publicOrigin = gitRepo({ scope: t, bare: true });
  const origin = separateCatalog ? gitRepo({ scope: t, bare: true }) : publicOrigin;
  const work = gitRepo({ scope: t });
  const gate = separateCatalog ? gitRepo({ scope: t }) : work;
  work.addRemote("origin", origin.dir);
  if (separateCatalog) gate.addRemote("origin", publicOrigin.dir);
  mkdirSync(dirname(join(work.dir, EXISTING_SHARD)), { recursive: true });
  writeFileSync(join(work.dir, EXISTING_SHARD), JSON.stringify([task(EXISTING_ID)]));
  work.git("add", "plan");
  work.git("commit", "-qm", "chore: seed the plan");
  work.git("push", "-q", "origin", "main");
  if (separateCatalog) gate.git("push", "-q", "origin", "main");

  mkdirSync(join(gate.dir, "hooks"));
  const hook = join(gate.dir, "hooks/pre-push");
  copyFileSync(join(REPO_ROOT, "hooks/pre-push"), hook);
  chmodSync(hook, 0o755);
  mkdirSync(join(gate.dir, "scripts"));
  for (const script of ["head-identity-gate.mjs", "task-id-reservation-gate.mjs"]) {
    symlinkSync(join(REPO_ROOT, "scripts", script), join(gate.dir, "scripts", script));
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(gate.dir, "node_modules"));
  work.git("config", "core.hooksPath", join(gate.dir, "hooks"));
  work.git("checkout", "-qb", "local-draft");

  function commitPlan(name: string, tasks: ReturnType<typeof task>[]) {
    writeFileSync(join(work.dir, name), JSON.stringify(tasks));
    work.git("add", name);
    work.git("commit", "-qm", `chore(plan): file ${ID}`);
    return work.git("rev-parse", "HEAD");
  }

  function anchor(id: string, message: string, parent?: string, repository = publicOrigin) {
    const tree = repository.git("hash-object", "-t", "tree", "/dev/null");
    const sha = repository.git("commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message);
    repository.git("update-ref", taskIdReservationRef(id), sha);
    return sha;
  }

  function push(...refspecs: string[]) {
    const result = spawnSync("git", ["push", "origin", ...refspecs], {
      cwd: work.dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", RMD_PREPUSH_GATES: "1" },
      encoding: "utf8",
    });
    assert.equal(result.error, undefined);
    return result;
  }

  return { anchor, commitPlan, gate, origin, publicOrigin, push, work };
}

test("W1-T12030: the pre-push path checks task ID reservation ownership before publication", (t) => {
  const f = fixture(t);
  const filing = f.commitPlan(EXISTING_SHARD, [task(EXISTING_ID), task(ID)]);
  const pushed = f.commitPlan(`plan/tasks.d/${OTHER_ID}-new.yml`, [task(OTHER_ID)]);
  f.work.git("checkout", "-q", "main");
  f.anchor(ID, formatReservationAnchorMessage({ branch: BRANCH }));
  f.anchor(OTHER_ID, formatReservationAnchorMessage({ branch: "filings/another-owner" }));
  const result = f.push(`main:refs/heads/control`, `${pushed}:${BRANCH_REF}`);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /W1-T12031 is held by "filings\/another-owner"/);
  assert.equal(f.origin.git("for-each-ref", BRANCH_REF, "refs/heads/control"), "");

  const admitted = f.push(`${filing}:${BRANCH_REF}`);
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.match(admitted.stdout, /task-id-reservation-gate: OK — W1-T12030 held by filings\/new-task/);
  assert.equal(f.origin.git("rev-parse", BRANCH_REF), filing);
});

test("W1-T12030: a mismatched reservation refuses with its holder and recovery command", (t) => {
  const f = fixture(t);
  f.commitPlan(EXISTING_SHARD, [task(EXISTING_ID), task(ID)]);
  const holder = "filings/original";
  const original = f.anchor(ID, formatReservationAnchorMessage({ branch: holder, startedAt: "2026-12-30T10:00:00Z" }));
  const takeover = f.anchor(ID, formatReservationAnchorMessage({
    branch: BRANCH, source: "reclaimed", takenOverFrom: holder, startedAt: "2026-12-30T11:00:00Z",
  }), original);
  const result = f.push(`HEAD:${BRANCH_REF}`);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /W1-T12030 is held by "filings\/original"/);
  assert.match(result.stderr, /rmd next-task-id --branch filings\/new-task/);
  assert.equal(f.publicOrigin.git("rev-parse", taskIdReservationRef(ID)), takeover);
  assert.equal(f.origin.git("for-each-ref", BRANCH_REF), "");
});

test("W1-T12030: matching reservations pass and unknown reservations remain held", (t) => {
  const f = fixture(t, true);
  const filing = f.commitPlan(EXISTING_SHARD, [task(EXISTING_ID), task(ID)]);
  const push = () => f.push(`HEAD:${BRANCH_REF}`);
  const missing = push();
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /W1-T12030 reservation is unknown \(no durable ref advertised\)/);
  assert.equal(f.publicOrigin.git("for-each-ref", taskIdReservationRef(ID)), "");

  const malformed = f.anchor(ID, "reserve an id\n\nrmd-id holder branch=%invalid");
  const unreadable = push();
  assert.equal(unreadable.status, 1, unreadable.stderr);
  assert.match(unreadable.stderr, /W1-T12030 reservation has no readable holder/);
  assert.equal(f.publicOrigin.git("rev-parse", taskIdReservationRef(ID)), malformed);

  const contradiction = f.anchor(ID, `rmd-id holder branch=other branch=${BRANCH}`);
  const contradictory = push();
  assert.equal(contradictory.status, 1, contradictory.stderr);
  assert.match(contradictory.stderr, /contradictory reservation holder fields/);
  assert.equal(f.publicOrigin.git("rev-parse", taskIdReservationRef(ID)), contradiction);

  const matching = f.anchor(ID, formatReservationAnchorMessage({ branch: BRANCH }));
  f.publicOrigin.git("symbolic-ref", "HEAD", "refs/heads/missing");
  const noControl = push();
  assert.equal(noControl.status, 1, noControl.stderr);
  assert.match(noControl.stderr, /reservation listing did not include its HEAD control/);
  f.publicOrigin.git("symbolic-ref", "HEAD", "refs/heads/main");
  f.gate.git("remote", "set-url", "origin", join(f.gate.dir, "missing-reservation-origin"));
  const unavailable = push();
  assert.equal(unavailable.status, 1, unavailable.stderr);
  assert.match(unavailable.stderr, /could not list the durable reservation refs/);
  assert.equal(f.publicOrigin.git("rev-parse", taskIdReservationRef(ID)), matching);
  assert.equal(f.origin.git("for-each-ref", BRANCH_REF), "");

  f.gate.git("remote", "set-url", "origin", f.publicOrigin.dir);
  const admitted = push();
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.match(admitted.stdout, /task-id-reservation-gate: OK/);
  assert.equal(f.origin.git("rev-parse", BRANCH_REF), filing);
  assert.equal(f.publicOrigin.git("rev-parse", taskIdReservationRef(ID)), matching);
});

test("a verified public shard copy into the catalog can keep its original reservation", (t) => {
  const f = fixture(t, true);
  const path = `plan/tasks.d/${ID}-move.yaml`;
  const original = `- id: ${ID}\n  title: A previously filed task\n  repo: owner/repo\n  type: implement\n`;
  mkdirSync(dirname(join(f.gate.dir, path)), { recursive: true });
  writeFileSync(join(f.gate.dir, path), original);
  f.gate.git("add", path);
  f.gate.git("commit", "-qm", "chore: file the original record");
  f.gate.git("push", "-q", "origin", "main");
  const source = f.gate.git("rev-parse", "refs/remotes/origin/main");
  f.anchor(ID, formatReservationAnchorMessage({ branch: "filings/original" }));
  const moved = original.replace(`- id: ${ID}\n`, `- id: ${ID}\n  moved_from: remudero@${source}\n`);
  writeFileSync(join(f.work.dir, path), moved);
  f.work.git("add", path);
  f.work.git("commit", "-qm", `chore(plan): move ${ID} into the ops catalog`);
  const admitted = f.push(`HEAD:${BRANCH_REF}`);
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.equal(f.origin.git("show", `${BRANCH_REF}:${path}`), moved.trimEnd());
});

test("a product filing resolves its prefixed reservation on the destination remote", (t) => {
  const f = fixture(t, true);
  const id = "CONSOLE-T1";
  const filing = f.commitPlan(EXISTING_SHARD, [task(EXISTING_ID), task(id)]);
  f.anchor(id, formatReservationAnchorMessage({ branch: "filings/product-owner" }), undefined, f.origin);
  const refused = f.push(`HEAD:${BRANCH_REF}`);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /CONSOLE-T1 is held by "filings\/product-owner".*contact the reservation owner/i);
  f.anchor(id, formatReservationAnchorMessage({ branch: BRANCH }), undefined, f.origin);
  const admitted = f.push(`HEAD:${BRANCH_REF}`);
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.equal(f.origin.git("rev-parse", BRANCH_REF), filing);
});

test("inconsistent reservation advertisements, objects and takeover records fail closed", () => {
  const ref = taskIdReservationRef(ID);
  const listedSha = "1".repeat(40);
  const head = `${"2".repeat(40)}\tHEAD\n`;
  const row = `${listedSha}\t${ref}\n`;
  const message = formatReservationAnchorMessage({ branch: BRANCH });
  function read({ listings = [head + row], type = "commit", chain = [message] } = {}) {
    const output = { "cat-file": type, log: chain.join("\0") + "\0", fetch: "" };
    return ([verb]: string[]) => {
      const stdout = verb === "ls-remote" ? listings.shift() : output[verb as keyof typeof output];
      assert.ok(stdout !== undefined, `unexpected git read: ${verb}`);
      return { status: 0, stdout, stderr: "" };
    };
  }
  const check = (run: ReturnType<typeof read>) => checkOwners([ID], "origin", BRANCH, run);
  assert.throws(() => check(read({ listings: [head + row + row] })), /contradictory reservation listing/);
  assert.throws(() => check(read({ listings: [head + row, head] })), /changed during the reservation read/);
  assert.throws(() => check(read({ type: "blob" })), /reservation object is not a readable commit/);
  assert.throws(() => check(read({ chain: [`${message} started_at=unfinished`] })), /unreadable reservation start time/);
  const reclaim = formatReservationAnchorMessage({ branch: BRANCH, source: "reclaimed", takenOverFrom: "filings/other" });
  assert.throws(() => check(read({ chain: [reclaim, message] })), /contradictory reservation takeover history/);
});

test("W1-T12030: filing-shaped heads still require the matching task ID reservation", (t) => {
  const f = fixture(t);
  f.commitPlan(EXISTING_SHARD, [task(EXISTING_ID), task(ID)]);
  f.anchor(ID, formatReservationAnchorMessage({ branch: "local-draft" }));
  const result = f.push(`HEAD:${BRANCH_REF}`);
  assert.match(result.stdout, /head-identity-gate: OK — filing-shaped subject/);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /W1-T12030 is held by "local-draft"/);
  assert.equal(f.origin.git("for-each-ref", BRANCH_REF), "");
});
