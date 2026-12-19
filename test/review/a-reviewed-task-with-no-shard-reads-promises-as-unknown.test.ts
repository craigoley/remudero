/**
 * W1-T15070 (invariant no-shard-no-silent-empty): a reviewed task with no sourcePath that is not an ops-catalog task
 * must identify its shard in the pinned plan before its promised follow-ups can read complete. These tests drive the
 * real Git reader (no runGit fake) against a fixture whose origin/main holds one filed shard.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { observePromisedFollowUps } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const FILED = "W1-T88001";
const SHARD = `plan/tasks.d/${FILED}-a-filed-task.yaml`;
const NEW_FILING = "W1-T88002";

function fixture(t: TestContext) {
  const repo = gitRepo({ kind: "no-shard-promises" }); t.after(() => repo.cleanup());
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, SHARD), [
    `- id: ${FILED}`, "  title: a filed task", "  design: |", "    Follow-up tasks this record files:",
    "    - bounded retry of the filed reader", "",
  ].join("\n"));
  writeFileSync(join(repo.dir, "src", "example.ts"), "export const x = 1;\n");
  repo.git("add", "-A"); repo.git("commit", "-m", "base");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("switch", "-c", "pr-head");
  writeFileSync(join(repo.dir, "src", "example.ts"), "export const x = 2;\n");
  repo.git("add", "-A"); repo.git("commit", "-m", "change");
  const head = repo.git("rev-parse", "HEAD");
  const diff = repo.git("diff", `${base}...${head}`);
  return { repo, base, head, diff };
}

test("W1-T15070 criterion 1: a reviewed task with no identified shard reads its promises as unknown", async t => {
  const { repo, head, diff } = fixture(t);
  for (const task of [{ id: "PR-4242" }, { id: "PR-4242", catalog: "public" as const }]) {
    const observed = await observePromisedFollowUps({ diff, headSha: head, headCheckoutDir: repo.dir, task });
    assert.equal(observed.state, "unknown");
    if (observed.state !== "unknown") return;
    assert.match(observed.reason, /no task shard identifies PR-4242 at the pinned origin\/main or the PR head/);
  }
  const noCheckout = await observePromisedFollowUps({ diff, headSha: head, task: { id: "PR-4242" } });
  assert.equal(noCheckout.state, "unknown");
  if (noCheckout.state === "unknown") assert.match(noCheckout.reason, /no task shard is identified for PR-4242/);
});

test("W1-T15070 criterion 2: an ops-catalog task with no core sourcePath still reads complete", async () => {
  const noRead = async (): Promise<string> => { throw new Error("an ops task with no ADR reads nothing"); };
  const observed = await observePromisedFollowUps({
    diff: "+++ b/src/example.ts\n+changed", headSha: "a".repeat(40), headCheckoutDir: "/never-read",
    task: { id: "W1-T88003", catalog: "ops" }, runGit: noRead,
  });
  assert.deepEqual(observed, { state: "complete", promised: [], planRecords: [] });
});

test("W1-T15070 criterion 3: a missing task shard never yields a complete empty promise set", async t => {
  const { repo, head, diff } = fixture(t);
  const adrDiff = "+++ b/docs/adr/0001-x.md\n+changed";
  for (const catalog of [undefined, "public" as const]) {
    for (const changed of [diff, adrDiff]) {
      for (const headCheckoutDir of [repo.dir, undefined]) {
        const observed = await observePromisedFollowUps({ diff: changed, headSha: head, headCheckoutDir,
          task: { id: "PR-4242", ...(catalog ? { catalog } : {}) } });
        assert.equal(observed.state, "unknown", `catalog=${catalog} adr=${changed === adrDiff} checkout=${headCheckoutDir}`);
      }
    }
  }
  // Positive control: a filed task with no sourcePath identifies its shard at origin/main and reads its promise.
  const filed = await observePromisedFollowUps({ diff, headSha: head, headCheckoutDir: repo.dir, task: { id: FILED } });
  assert.equal(filed.state, "complete");
  if (filed.state === "complete") assert.deepEqual(filed.promised, [{ path: SHARD, text: "bounded retry of the filed reader", taskId: FILED }]);
  // A shard present only at the head is a filing this PR adds: it is identified, and owes no promise here.
  writeFileSync(join(repo.dir, "plan", "tasks.d", `${NEW_FILING}-filed-here.yaml`), `- id: ${NEW_FILING}\n  title: filed here\n`);
  repo.git("add", "-A"); repo.git("commit", "-m", "filing");
  const filingHead = repo.git("rev-parse", "HEAD");
  const filing = await observePromisedFollowUps({ diff, headSha: filingHead, headCheckoutDir: repo.dir, task: { id: NEW_FILING } });
  assert.deepEqual(filing, { state: "complete", promised: [], planRecords: [] });
});
