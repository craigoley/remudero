import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { publicCloneRun } from "#test/helpers/run-task-test.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import {
  formatReservationAnchorMessage,
  gitRemoteRefReserver,
  reserveTaskIdRemote,
  TaskIdReservationError,
  withIdReservationLogging,
} from "#src/lib/task-id-reservation.js";

function fixture(t: TestContext) {
  const origin = gitRepo({ bare: true, scope: t });
  const clone = gitRepo({ scope: t });
  clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  clone.addRemote("origin", origin.dir);
  clone.git("push", "--quiet", "origin", "main");
  const holder = "old-filing-branch";
  const anchor = clone.git("commit-tree", "HEAD^{tree}", "-m", formatReservationAnchorMessage({
    branch: holder, startedAt: new Date(Date.now() - 86_400_000).toISOString(),
  }));
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, extra }); };
  return { origin, clone, holder, anchor, rows, log };
}

test("W1-T20602: approve.id_reservation_failed no longer recurs", (t) => {
  for (const interference of ["missing", "unrelated-fetch"] as const) {
    const f = fixture(t);
    const run = publicCloneRun(f.clone.dir);
    let raced = false;
    const reserver = gitRemoteRefReserver({ filingBranch: "new-filing-branch", run: (args) => {
      if (args[0] === "push" && !raced) {
        // A rival files after the allocator's remote-floor read, before its create-if-absent push.
        f.clone.git("push", "--quiet", "origin", `${f.anchor}:refs/rmd-id/W1-T100`);
        raced = true;
      }
      const answer = run(args);
      if (args[0] === "fetch" && answer.status === 0) {
        // Other production lanes fetch main in this shared clone; a fresh clone can also have no FETCH_HEAD.
        if (interference === "missing") rmSync(join(f.clone.dir, ".git", "FETCH_HEAD"), { force: true });
        else f.clone.git("fetch", "--quiet", "origin", "main");
      }
      return answer;
    } });
    const claimed = withIdReservationLogging(f.log, "approve.id_reservation_failed", () =>
      reserveTaskIdRemote(100, reserver));
    assert.equal(claimed.taskId, "W1-T100", interference);
    assert.equal(f.rows.length, 0);
    const won = f.origin.git("rev-parse", "refs/rmd-id/W1-T100");
    assert.notEqual(won, f.anchor);
    assert.equal(f.origin.git("rev-parse", `${won}^`), f.anchor);
    assert.match(f.origin.git("log", "-1", "--format=%B", won), /branch=new-filing-branch/);
    assert.equal(f.clone.git("for-each-ref", "--format=%(refname)", "refs/rmd-approve-fetch/"), "");
  }
});

test("W1-T20602: the symptom is still recorded when its failure occurs", (t) => {
  const f = fixture(t);
  f.clone.git("push", "--quiet", "origin", `${f.anchor}:refs/rmd-id/W1-T100`);
  const run = publicCloneRun(f.clone.dir);
  assert.equal(run(["fetch", "origin", "refs/rmd-id/W1-T100"]).status, 0);
  // A repository owner can remove origin or make it inaccessible; approval must still refuse and record it.
  f.clone.git("remote", "set-url", "origin", join(f.origin.dir, "missing"));
  assert.notEqual(run(["fetch", "origin", "refs/rmd-id/W1-T100"]).status, 0);
  assert.notEqual(run(["log", "-1", "--format=%B", "FETCH_HEAD"]).status, 0, "a failed fetch cannot reuse the earlier holder");
  assert.equal(f.clone.git("for-each-ref", "--format=%(refname)", "refs/rmd-approve-fetch/"), "");
  const reserver = gitRemoteRefReserver({ filingBranch: "new-filing-branch", run });
  assert.throws(() => withIdReservationLogging(f.log, "approve.id_reservation_failed", () =>
    reserveTaskIdRemote(100, reserver)), TaskIdReservationError);
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0].step, "approve.id_reservation_failed");
  assert.equal(f.rows[0].extra?.id, "W1-T100");
  assert.equal(f.rows[0].extra?.outcome, "unreachable");
  assert.match(String(f.rows[0].extra?.error), /refusing to mint/);
  assert.equal(f.origin.git("rev-parse", "refs/rmd-id/W1-T100"), f.anchor);
});
