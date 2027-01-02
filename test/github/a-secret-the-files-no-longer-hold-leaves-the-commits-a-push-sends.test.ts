/**
 * W1-T20718: a secret the finished files no longer hold does not stay in the commits below them.
 *
 * Real git: a bare origin, a clone and the host's own push scan. FIXTURES ONLY: every repository is under the test's own directory.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { scanUnpublishedCommits } from "#src/lib/git-push.js";
import { joinCommitsThatHeldASecret } from "#src/lib/unpublished-history.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

// Built at run time, so this file holds no line that the scan itself would refuse.
const KEY = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
const BRANCH = "run-W1-T1-1";
const MESSAGE = "feat(k): the file\n\nRemudero-Task: W1-T1";

function world(t: TestContext) {
  const origin = gitRepo({ bare: true, scope: t }), seed = gitRepo({ scope: t });
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const work = gitRepo({ cloneFrom: origin.dir, scope: t });
  work.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  work.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  work.git("checkout", "--quiet", "-b", BRANCH);
  const commit = (text: string, file = "k.txt", message = MESSAGE) => {
    writeFileSync(join(work.dir, file), text);
    work.git("add", file);
    work.git("commit", "--quiet", "-m", message);
    return work.git("rev-parse", "HEAD");
  };
  /** Main moves on at origin, and this clone hears of it. */
  const mainMoves = () => {
    writeFileSync(join(seed.dir, "main.txt"), "newer\n");
    seed.git("add", "main.txt");
    seed.git("commit", "--quiet", "-m", "feat: main moves");
    seed.git("push", "--quiet", "origin", "main");
    work.git("fetch", "--quiet", "origin");
  };
  return { work, commit, mainMoves, head: () => work.git("rev-parse", "HEAD"), ask: () => joinCommitsThatHeldASecret(work.dir, BRANCH) };
}

test("W1-T20718 criterion 1: a secret only an older unpublished commit holds is gone from what the push sends", async (t) => {
  const w = world(t);
  w.commit(`${KEY}\n`, "k.txt", "feat(k): first try");
  w.commit("a plain word\n");
  w.mainMoves();
  w.work.git("merge", "--quiet", "--no-edit", "origin/main");
  const before = w.head(), tree = w.work.git("rev-parse", "HEAD^{tree}");
  assert.deepEqual((await scanUnpublishedCommits(w.work.dir, before)).map((row) => row.endsWith(" in k.txt")), [true], "the control: the scan refuses this history");

  const joined = await w.ask();
  assert.deepEqual(joined, { outcome: "joined", commits: 2, dropped_head: before, head: w.head(), found: (joined as { found: string[] }).found });
  assert.ok(!JSON.stringify(joined).includes(KEY), "the value is never repeated");
  assert.deepEqual(await scanUnpublishedCommits(w.work.dir, w.head()), []);
  assert.equal(w.work.git("rev-parse", "HEAD^{tree}"), tree, "the files are the build's own");
  assert.equal(w.work.git("rev-parse", "HEAD^"), w.work.git("rev-parse", "origin/main"));
  assert.equal(w.work.git("show", "--no-patch", "--format=%B", "HEAD").trim(), MESSAGE);
  assert.equal(w.work.git("symbolic-ref", "HEAD"), `refs/heads/${BRANCH}`);
  assert.equal(w.work.git("status", "--porcelain"), "");
  assert.equal(await w.ask(), undefined, "one commit is left, so there is nothing more to do");
});

test("W1-T20718 criterion 3: a secret the files still hold keeps its commits, and the scan still refuses them", async (t) => {
  const w = world(t);
  w.commit(`${KEY}\n`);
  w.commit("another file\n", "other.txt");
  const before = w.head();
  assert.equal((await w.ask())?.outcome, "still-there");
  assert.equal(w.head(), before);
  assert.notDeepEqual(await scanUnpublishedCommits(w.work.dir, before), []);
});

test("W1-T20718 criterion 4: published commits stay, and a history without a secret is not touched", async (t) => {
  const w = world(t);
  w.commit("one\n");
  w.commit("two\n");
  const clean = w.head();
  assert.equal(await w.ask(), undefined);
  assert.equal(w.head(), clean, "two clean commits stay two");

  w.work.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  w.work.git("fetch", "--quiet", "origin");
  w.commit(`${KEY}\n`);
  w.commit("three\n");
  assert.equal((await w.ask())?.outcome, "joined");
  assert.equal(w.work.git("show", "--no-patch", "--format=%P", "HEAD"), clean, "the joined commit continues the published branch");

  w.mainMoves();
  w.commit(`${KEY}\n`);
  w.work.git("merge", "--quiet", "--no-edit", "origin/main");
  w.commit("four\n");
  assert.equal((await w.ask())?.outcome, "joined");
  assert.equal(w.work.git("show", "--no-patch", "--format=%P", "HEAD"), `${clean} ${w.work.git("rev-parse", "origin/main")}`, "main's own commits are still main's");
  assert.deepEqual(await scanUnpublishedCommits(w.work.dir, w.head()), []);
});

test("W1-T20718: an open merge and a history that cannot be read are left alone", async (t) => {
  const w = world(t);
  w.commit(`${KEY}\n`);
  w.commit("a plain word\n");
  w.mainMoves();
  w.work.git("merge", "--quiet", "--no-commit", "--no-ff", "origin/main");
  const before = w.head();
  assert.equal(await w.ask(), undefined);
  w.work.git("merge", "--abort");
  w.work.git("update-ref", "-d", "refs/remotes/origin/main");
  w.work.git("symbolic-ref", "-d", "refs/remotes/origin/HEAD");
  const unread = await w.ask();
  assert.equal(unread?.outcome, "unread");
  assert.ok(!JSON.stringify(unread).includes(KEY));
  assert.equal(w.head(), before);
  await assert.rejects(scanUnpublishedCommits(w.work.dir, "1".repeat(40)), /the scan of the unpublished commits failed/);
});
