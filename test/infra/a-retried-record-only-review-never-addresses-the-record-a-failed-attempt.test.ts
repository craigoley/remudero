// W1-T15926: a failed record-only attempt can leave its spool record behind, so a retry of the same PR head must judge to
// a name of its own.
import assert from "node:assert/strict";
import { test } from "node:test";

import { AZURE_POST_TARGET, reviewOnce, type ReviewCandidate, type RunCommand } from "#src/lib/remote-review-runner.js";

const HEAD = "a".repeat(40);
const CANDIDATE: ReviewCandidate = { owner: "craigoley", repo: "remudero", number: 21376, headSha: HEAD, createdAt: "t" };
const SPOOL_NAME = new RegExp(`^/spool/craigoley-remudero-21376-${HEAD}-[0-9a-f]{8}\\.json$`);

/** One attempt with no attemptId, as the runner's tick calls it; returns every command it ran. */
async function attempt(reviewExit: number) {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const run: RunCommand = async (file, args) => {
    calls.push({ file, args });
    return { code: file === "/usr/bin/time" ? reviewExit : 0, stdout: "", stderr: "" };
  };
  const result = await reviewOnce({ candidate: CANDIDATE, rmd: ["./bin/rmd"], cwd: "/co", localSpoolDir: "/spool", target: AZURE_POST_TARGET, env: {}, run });
  const judged = calls[0]!.args.at(-1)!;
  return { result, calls, judged };
}

test("W1-T15926 criterion 1: two review attempts for one PR head judge to distinct spool records", async () => {
  const failed = await attempt(1);
  const retried = await attempt(0);
  assert.equal(failed.result.outcome, "unrecorded");
  assert.equal(retried.result.outcome, "posted");
  assert.match(failed.judged, SPOOL_NAME);
  assert.match(retried.judged, SPOOL_NAME);
  assert.notEqual(retried.judged, failed.judged);
  // The retry ships and posts the file it judged, and never names the failed attempt's.
  const name = retried.judged.slice("/spool/".length);
  assert.deepEqual(retried.calls.map((c) => c.file), ["/usr/bin/time", "scp", "ssh"]);
  assert.equal(retried.calls[1]!.args[1], retried.judged);
  assert.equal(retried.calls[1]!.args[2], `${AZURE_POST_TARGET.sshHost}:${AZURE_POST_TARGET.hostSpoolDir}/${name}`);
  assert.equal(retried.calls[2]!.args.at(-1), `${AZURE_POST_TARGET.containerSpoolDir}/${name}`);
});
