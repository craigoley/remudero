import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { landFeedback } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { makeLandingReviewRequest } from "#src/run-task.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("feedback landing retries review on the same PR after a transient failure", async (t) => {
  const fixture = ownedFixtureDir(t, "landing-review");
  const { clone } = originWithClone(join(fixture.dir, "checkout"), { scope: t });
  const inbox = join(clone.dir, "plan", "feedback");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "fb-review-retry.yaml"), "id: fb-review-retry\nraw: Review retry fixture\n");

  const prUrl = "https://github.com/o/r/pull/42";
  const rows: Array<[string, unknown]> = [];
  const reviewed: string[] = [];
  let open = false;
  const requestReview = makeLandingReviewRequest(
    (step, fields) => rows.push([step, fields]),
    async (pr) => {
      reviewed.push(pr);
      if (reviewed.length === 1) throw new Error("review transport unavailable");
      return 0;
    },
    "o/r",
  );
  const land = () => withLiveWritesAllowed(() => landFeedback(clone.dir, {
    requestReview,
    gh: ([command, verb]) => {
      if (command === "pr" && verb === "list") return JSON.stringify(open ? [{ url: prUrl }] : []);
      if (command === "pr" && verb === "create") {
        assert.equal(open, false, "the retry must reuse the open pull request");
        open = true;
        return prUrl;
      }
      throw new Error(`unexpected GitHub operation: ${command} ${verb}`);
    },
  }));

  const first = land();
  assert.equal(first.prUrl, prUrl, first.error);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const failureRow = ["feedback.landing_review.failed", { pr_url: prUrl, error: "review transport unavailable" }];
  assert.deepEqual(rows, [failureRow]);

  const retry = land();
  assert.equal(retry.error, undefined);
  assert.equal(retry.prUrl, prUrl);
  assert.equal(retry.pushed, false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(reviewed, ["42", "42"]);
  assert.deepEqual(rows, [failureRow]);
});
