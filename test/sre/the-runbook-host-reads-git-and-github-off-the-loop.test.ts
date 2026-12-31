/** The runbook host's Git and GitHub reads are awaited, so the daemon keeps working while they run. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

import { daemonSreRunbookHost } from "#src/lib/sre-runbooks.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

/** Runs `read` and answers what it answered, with whether the event loop turned before it did. A synchronous child
 *  holds the loop, so the read would settle before an immediate could run. */
async function turned<T>(read: () => Promise<T>): Promise<{ answer: T; loopTurned: boolean }> {
  let loopTurned = false;
  const immediate = setImmediate(() => { loopTurned = true; });
  try { return { answer: await read(), loopTurned }; } finally { clearImmediate(immediate); }
}

/** A clean checkout one commit behind its origin. */
function behindByOne(t: TestContext): string {
  const origin = gitRepo({ scope: t, bare: true, kind: "sre-reads-origin" });
  const author = gitRepo({ scope: t, kind: "sre-reads-author" });
  author.addRemote("origin", origin.dir);
  author.git("push", "--quiet", "origin", "main");
  const local = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "sre-reads-local" });
  writeFileSync(join(author.dir, "next.txt"), "next\n");
  author.git("add", "next.txt");
  author.git("commit", "--quiet", "-m", "next");
  author.git("push", "--quiet", "origin", "main");
  return local.dir;
}

test("the daemon keeps working while a runbook looks at the managed checkout", async (t) => {
  const repoDir = behindByOne(t);
  const host = daemonSreRunbookHost({ root: repoDir, repoDir, owner: "o", repo: "r" });
  const { answer, loopTurned } = await turned(() => host.checkout());
  assert.deepEqual(answer, { clean: true, behind: 1, borrowed: false, observed: "clean=true behind=1 borrowed=false" });
  assert.equal(loopTurned, true, "the fetch, the status and the count are awaited");
});

test("the daemon keeps working while a runbook asks GitHub about a failed check", async (t) => {
  const repoDir = gitRepo({ scope: t, kind: "sre-reads-gh" }).dir;
  const host = daemonSreRunbookHost({ root: repoDir, repoDir, owner: "o", repo: "r" });
  await withGhShim([
    { when: "pr view 5", stdout: JSON.stringify({ headRefOid: "head-5", statusCheckRollup: [
      { name: "tests", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1/job/9" }] }) },
    { when: "api", stdout: JSON.stringify([{ name: "tests", conclusion: "success" }]) },
  ], async (shim) => {
    const failed = await turned(() => host.failedCi(5));
    assert.deepEqual(failed.answer, { headSha: "head-5", unrelated: true, jobIds: [9], observed: "red: tests; green on main: true" });
    assert.equal(failed.loopTurned, true, "both reads are awaited");
    const rerun = await turned(() => host.rerunJob(9));
    assert.equal(rerun.loopTurned, true, "the re-run request is awaited");
    assert.match(shim.calls().join("\n"), /api -X POST repos\/o\/r\/actions\/jobs\/9\/rerun/);
  });
});
