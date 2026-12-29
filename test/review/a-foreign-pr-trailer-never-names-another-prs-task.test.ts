import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { reviewLedgerKeyFor } from "#src/lib/review.js";
import { resolvePullRequestTaskSubject } from "#src/lib/task-dispatch-hold.js";
import { escalationTaskIdFor } from "#src/lib/sweep.js";
import type { Config } from "#src/lib/config.js";
import { receiptCommand } from "#src/lib/report-commands.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NUMBER = 13305;
const URL = `https://github.com/acme/remudero/pull/${NUMBER}`;
const HEAD = "a".repeat(40);
const RUN_BRANCH = "run-W1-T10345-1786600000000";
const FOREIGN = "Remudero-Task: PR-13121";

async function boardEntry(ledger: string, body: string, branch: string) {
  const row = {
    number: NUMBER, html_url: URL, head: { ref: branch, sha: HEAD },
    updated_at: new Date().toISOString(), body, auto_merge: null, state: "open",
  };
  const views = await buildOpenPrViewsAsync("acme", "remudero", ledger, {
    fetchAsync: async (args) => args.at(-1)?.includes("state=open") ? [row] : [],
    requiredContexts: () => [],
  });
  assert.equal(views.length, 1);
  return views[0]!;
}

async function reviewSubject(body: string, branch: string) {
  return resolvePullRequestTaskSubject(URL, async (path) => {
    assert.equal(path, `repos/acme/remudero/pulls/${NUMBER}`);
    return { body, head: { ref: branch, sha: HEAD } };
  }, async () => false);
}

test("test/review/a-foreign-pr-trailer-never-names-another-prs-task.test.ts", async (t) => {
  await t.test("W1-T10345: a foreign PR trailer resolves to the PR's own identity", async (t) => {
    const { dir: root } = ownedFixtureDir(t, "foreign-pr-trailer");
    const ledger = join(root, "state", "ledger.ndjson");
    const branch = "codex/manual-fix";
    const body = `## Acceptance\n- it works | grep: review in src/lib/review.ts\n\n${FOREIGN}`;
    const entry = await boardEntry(ledger, body, branch);
    assert.equal(entry.taskId, undefined);
    const review = await reviewSubject(body, branch);
    assert.equal(review.taskId, undefined);
    assert.equal(review.untasked, true);
    assert.equal(reviewLedgerKeyFor(review.taskId, NUMBER), "PR-13305");
    assert.equal((await reviewSubject(body, RUN_BRANCH)).taskId, "W1-T10345");
    assert.equal(escalationTaskIdFor(entry), "PR-13305");
    assert.equal((await boardEntry(ledger, body, RUN_BRANCH)).taskId, "W1-T10345");
  });

  await t.test("W1-T10345: an own PR trailer and a real task trailer resolve as before", async (t) => {
    const { dir } = ownedFixtureDir(t, "valid-pr-trailers");
    const ledger = join(dir, "state", "ledger.ndjson");
    for (const id of ["PR-13305", "W1-T9999"]) {
      const body = `Remudero-Task: ${id}`;
      assert.equal((await reviewSubject(body, RUN_BRANCH)).taskId, id);
      assert.equal((await boardEntry(ledger, body, RUN_BRANCH)).taskId, id);
    }
  });
});

test("W1-T10345: rmd receipt reads the rows under the pull request's own key, not a foreign trailer's", async (t) => {
  const { dir } = ownedFixtureDir(t, "foreign-trailer-receipt");
  const receiptTask = async (trailer: string, branch: string): Promise<unknown> => {
    let printed = "";
    t.mock.method(console, "log", (line: string) => { printed += line; });
    try {
      const code = await receiptCommand(String(NUMBER), [], {
        resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }), config: { root: dir } as Config,
        gh: () => ({ number: NUMBER, html_url: URL, head: { ref: branch, sha: HEAD }, body: trailer, state: "open", auto_merge: null }),
        resolveReceiptLedgerLines: () => ({ ok: true, lines: [] }),
      });
      assert.equal(code, 0);
    } finally { t.mock.restoreAll(); }
    return (JSON.parse(printed) as { subject?: { task_id?: unknown } }).subject?.task_id;
  };
  assert.equal(await receiptTask(FOREIGN, "codex/manual-fix"), "PR-13305");
  assert.equal(await receiptTask(FOREIGN, RUN_BRANCH), "W1-T10345");
  assert.equal(await receiptTask("Remudero-Task: W1-T9999", RUN_BRANCH), "W1-T9999");
});
