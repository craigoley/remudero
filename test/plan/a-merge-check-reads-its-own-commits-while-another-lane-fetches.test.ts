import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runStepsAsync } from "#src/lib/git-push.js";
import { judgeMergedRatchets, readMergedRatchetInputsSteps } from "#src/lib/merged-ratchet-verdict.js";
import { planSafetyGitAsync, type PlanSafetyGit } from "#src/lib/plan-pr-merge-safety.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

const PR = 7;
const OTHER_PR = 8;
const TARGET = { owner: "o", repo: "r", prNumber: PR };

function commit(repo: GitRepo, path: string, text: string): string {
  writeFileSync(join(repo.dir, path), text);
  repo.git("add", "--", path);
  repo.git("commit", "-q", "-m", path);
  return repo.git("rev-parse", "HEAD");
}

/** An origin whose main moved after two pull requests branched off, and a clone taken before any of it. */
function world(t: TestContext) {
  const origin = gitRepo({ kind: "merge-check-origin" });
  t.after(() => origin.cleanup());
  const start = commit(origin, "start.txt", "start\n");
  const clone = gitRepo({ cloneFrom: origin.dir, kind: "merge-check-clone" });
  t.after(() => clone.cleanup());
  const pull = (number: number, path: string): string => {
    origin.git("checkout", "-q", "--detach", start);
    const sha = commit(origin, path, `${path}\n`);
    origin.git("update-ref", `refs/pull/${number}/head`, sha);
    return sha;
  };
  const headSha = pull(PR, "mine.txt");
  const otherSha = pull(OTHER_PR, "theirs.txt");
  origin.git("checkout", "-q", "main");
  const mainSha = commit(origin, "main.txt", "main\n");
  const git = planSafetyGitAsync(clone.dir) as PlanSafetyGit;
  /** The judge's reads, with `after` run in the clone after each of its git calls, as a parallel lane's work can. */
  const read = async (after: (args: readonly string[]) => void = () => {}) => {
    const calls: string[][] = [];
    const inputs = await runStepsAsync(readMergedRatchetInputsSteps(TARGET, () => ({ base: { ref: "main" } }), (async (args: readonly string[], ...rest: []) => {
      calls.push([...args]);
      const result = await git(args, ...rest);
      after(args);
      return result;
    }) as unknown as PlanSafetyGit));
    return { inputs, fetches: calls.filter(([verb]) => verb === "fetch") };
  };
  return { origin, clone, headSha, mainSha, otherSha, read };
}
const shas = (inputs: { mainSha?: string; headSha?: string; error?: string }) => ({ mainSha: inputs.mainSha, headSha: inputs.headSha, error: inputs.error });

test("W1-T19420 criterion 1: another lane's fetch between two of its own reads does not change which commits the check combines", async (t) => {
  const w = world(t);
  const { inputs } = await w.read((args) => {
    if (args[0] === "fetch" || args[0] === "ls-remote") w.clone.git("fetch", "-q", "origin", `refs/pull/${OTHER_PR}/head`);
  });
  assert.equal(w.clone.git("rev-parse", "FETCH_HEAD"), w.otherSha, "the other lane's fetch did land in the shared file");
  assert.deepEqual(shas(inputs), { mainSha: w.mainSha, headSha: w.headSha, error: undefined });
  assert.ok("changed" in inputs);
  assert.deepEqual(inputs.changed, ["main.txt", "mine.txt"], "only this pull request's change and main's own are combined");
});

test("W1-T19420 criterion 2: another lane that has just emptied the shared fetch file does not leave the merge unread", async (t) => {
  const w = world(t);
  const { inputs } = await w.read((args) => {
    if (args[0] === "fetch" || args[0] === "ls-remote") writeFileSync(join(w.clone.dir, ".git", "FETCH_HEAD"), "");
  });
  assert.deepEqual(shas(inputs), { mainSha: w.mainSha, headSha: w.headSha, error: undefined });
  assert.notEqual(judgeMergedRatchets(inputs).verdict, "unread");
});

test("W1-T19420 criterion 3: commits the clone already holds are not fetched again, and the check writes no shared fetch file", async (t) => {
  const w = world(t);
  const first = await w.read();
  assert.equal(first.fetches.length, 2);
  assert.equal(existsSync(join(w.clone.dir, ".git", "FETCH_HEAD")), false);
  const second = await w.read();
  assert.deepEqual(second.fetches, []);
  assert.deepEqual(shas(second.inputs), shas(first.inputs));
});

test("W1-T19420: a pull request origin does not name, or a commit no fetch brings, is unread with the reason", async (t) => {
  const w = world(t);
  w.origin.git("update-ref", "-d", `refs/pull/${PR}/head`);
  const gone = await w.read();
  assert.equal(shas(gone.inputs).error, `origin names no refs/pull/${PR}/head`);
  const unread = judgeMergedRatchets(gone.inputs);
  assert.equal(unread.verdict, "unread");

  const moved = world(t);
  // The head is replaced between the listing and the fetch: the commit that was listed is no longer served.
  const { inputs } = await moved.read((args) => {
    if (args[0] === "ls-remote") moved.origin.git("update-ref", `refs/pull/${PR}/head`, moved.otherSha);
  });
  assert.equal(shas(inputs).error, `${moved.headSha} is not in the clone after fetching refs/pull/${PR}/head`);
});
