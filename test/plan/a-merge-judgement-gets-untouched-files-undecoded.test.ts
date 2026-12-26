/**
 * THE MERGE JUDGE'S READ LEAVES THE FILES A MERGE DOES NOT TOUCH AS GIT PRINTED THEM.
 *
 * The daemon decoded some 8,000 files into strings on its loop and copied them to the thread that counts them. On one real
 * pull request that held the loop for 0.45 s at a time and cost its thread 1.9 CPU seconds per judgement. The bytes now go to
 * the thread in shared memory, and the thread decodes them.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runStepsAsync } from "#src/lib/git-push.js";
import { judgeMergedRatchets, readMergedRatchetInputsSteps } from "#src/lib/merged-ratchet-verdict.js";
import { judgeMergedRatchetsInWorker } from "#src/lib/merged-ratchet-worker.js";
import { planSafetyGitAsync, type PlanSafetyGit } from "#src/lib/plan-pr-merge-safety.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const START: Record<string, string> = {
  "scripts/fixture-copy-baseline.json": JSON.stringify({ repoBuilderFunctionNames: 1 }),
  "scripts/affected-reach-baseline.json": JSON.stringify({ importerCount: 9, largestScc: 9, medianReachPercent: 100 }),
  "src/one.ts": "export const one = \"é — 語\";\n",
  "src/two.ts": "export const two = 2;",
  "test/old.test.ts": "function seedRepo(dir: string) { return dir; }\n",
};
const UNTOUCHED = ["src/one.ts", "src/two.ts", "test/old.test.ts"];

/** Main moved past the base of a pull request that adds one module and one suite with a second copied fixture. */
function clone(t: TestContext): string {
  const origin = gitRepo({ scope: t, seedCommit: false, kind: "judge-undecoded" });
  const commit = (files: Record<string, string>): void => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(origin.dir, path)), { recursive: true });
      writeFileSync(join(origin.dir, path), text);
    }
    origin.git("add", "-A");
    origin.git("commit", "-q", "-m", "files");
  };
  commit(START);
  origin.git("branch", "-M", "main");
  origin.git("checkout", "-q", "-b", "pr");
  commit({ "src/land.ts": "export const land = 1;\n", "test/land.test.ts": `import ${JSON.stringify("../src/land.js")};\nfunction initRepo(dir: string) { return dir; }\n` });
  origin.git("update-ref", "refs/pull/1/head", "HEAD");
  origin.git("checkout", "-q", "main");
  commit({ "docs/note.md": "main moved on\n" });
  return gitRepo({ scope: t, cloneFrom: origin.dir, kind: "judge-undecoded-clone" }).dir;
}

async function readWith(run: PlanSafetyGit) {
  const input = await runStepsAsync(readMergedRatchetInputsSteps({ owner: "o", repo: "r", prNumber: 1 }, () => ({ base: { ref: "main" } }), run));
  if (!("changed" in input) || input.blobs === undefined) assert.fail(`the read gave no texts: ${JSON.stringify(input)}`);
  return { ...input, blobs: input.blobs };
}

test("a merge judgement hands the files a merge leaves alone to the counting thread undecoded", async (t) => {
  const input = await readWith(planSafetyGitAsync(clone(t)));
  assert.deepEqual(input.blobs.printed.flatMap((batch) => batch.paths).sort(), UNTOUCHED);
  for (const path of UNTOUCHED) {
    assert.ok(!input.blobs.main.has(path) && !input.blobs.merged.has(path), `${path} is not decoded by the read`);
    assert.deepEqual([input.readMain(path), input.readMerged(path)], [START[path], START[path]], path);
  }
  for (const { bytes } of input.blobs.printed) assert.ok(bytes.buffer instanceof SharedArrayBuffer, "the thread is given the memory, not a copy");
  const judgement = await judgeMergedRatchetsInWorker(input);
  assert.deepEqual(judgement, judgeMergedRatchets(input), "the judgement made in place");
  assert.deepEqual(judgement.rows.map((row) => [row.gate, row.field, row.merged]), [["fixture-copy", "repoBuilderFunctionNames", 2]]);
});

test("files git printed only in part leave the gates that count them unread, and the others counted", async (t) => {
  const real = planSafetyGitAsync(clone(t));
  const input = await readWith(async (args, stdin, as) => {
    const res = await real(args, stdin, as);
    return res.bytes === undefined ? res : { ...res, bytes: res.bytes.subarray(0, res.bytes.length - 40) };
  });
  const judgement = await judgeMergedRatchetsInWorker(input);
  assert.equal(judgement.verdict, "unread");
  assert.match(judgement.reason ?? "", /fixture-copy: a ratchet counter threw: git cat-file --batch could not read test\/old\.test\.ts/);
  assert.ok(judgement.counted.includes("claude-md-budget") && !judgement.counted.includes("fixture-copy"), judgement.counted.join());
});
