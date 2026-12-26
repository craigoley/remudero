import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { mergeDirectViaRestAsync, squashTextPort, type SquashTextPort } from "#src/lib/arm-auto-merge.js";
import type { Config } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { squashTaskLine } from "#src/lib/squash-task-line.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const HEAD = "a".repeat(40);
const TARGET = { owner: "acme", repo: "widgets", prNumber: 7 };
const URL = "https://github.com/acme/widgets/pull/7";
const COMMITS = "* fix: the first half\n\nWhy it broke.\n\n* fix: the second half\n\nCo-authored-by: Sam <sam@example.com>";

const answer = (over: Record<string, unknown> = {}) => ({ data: { repository: { pullRequest: {
  body: "What changed.\n\nRemudero-Task: W1-T201\n", headRefName: "run-W1-T201-1798153100952", headRefOid: HEAD, viewerMergeBodyText: COMMITS, ...over } } } });
const line = (over?: Record<string, unknown>) => squashTaskLine(TARGET, Promise.resolve(HEAD), async () => answer(over));

/** One direct merge: the message it sent, if any, and the rows it wrote. */
async function merge(read: SquashTextPort["read"], record?: SquashTextPort["record"]) {
  const writes: string[][] = [];
  const rows: Array<Record<string, unknown>> = [];
  await mergeDirectViaRestAsync(URL, async (_file, args) => { writes.push(args); }, undefined, HEAD, undefined, () => {},
    { read, record: record ?? ((row) => { rows.push(row); }) });
  assert.equal(writes.length, 1, "exactly one merge");
  assert.ok(writes[0]!.includes(`sha=${HEAD}`), "the merge still names its head");
  return { message: writes[0]!.find((arg) => arg.startsWith("commit_message="))?.slice("commit_message=".length), rows };
}

test("a squash merge gains the task line its commits lack and keeps the rest of the text", async () => {
  const { message, rows } = await merge(async () => answer());
  assert.equal(message, `${COMMITS}\nRemudero-Task: W1-T201`);
  assert.deepEqual(rows.map(({ step, task_id, pr_number, outcome }) => ({ step, task_id, pr_number, outcome })),
    [{ step: "automerge.squash_task_line", task_id: "W1-T201", pr_number: 7, outcome: "added" }]);
});

test("a text that ends in prose gets a blank line before the task line, and an empty one gets the line alone", async () => {
  const added = async (viewerMergeBodyText: string) => { const got = await line({ viewerMergeBodyText }); return got.outcome === "added" ? got.message : got; };
  assert.equal(await added("Why it broke.\n"), "Why it broke.\n\nRemudero-Task: W1-T201");
  assert.equal(await added(""), "Remudero-Task: W1-T201");
});

test("the line is left out unless the pull request names exactly the task its run branch builds", async () => {
  const reason = async (over: Record<string, unknown>) => { const got = await line(over); return got.outcome === "left_out" ? got.reason : got.outcome; };
  assert.equal(await reason({ body: "Remudero-Task: W1-T999" }), "another_task_named");
  assert.equal(await reason({ body: "Remudero-Task: W1-T2010" }), "another_task_named", "a longer id is another task");
  assert.equal(await reason({ body: "Remudero-Task: W1-T201\nRemudero-Task: W1-T999" }), "several_tasks_named");
  assert.equal(await reason({ body: "It mentions Remudero-Task: W1-T201 in a sentence." }), "no_task_named");
  assert.equal(await reason({ headRefOid: "b".repeat(40) }), "head_moved");
  assert.equal(await reason({ viewerMergeBodyText: "x".repeat(70_000) }), "text_too_long");
});

test("a merge whose commits carry the line, or whose branch builds no task, is untouched and writes no row", async () => {
  for (const over of [{ viewerMergeBodyText: "fix\n\nRemudero-Task: W1-T201" }, { headRefName: "claude/tidy" }, { headRefName: "run-unfiled-1798153100952" }]) {
    assert.deepEqual(await merge(async () => answer(over)), { message: undefined, rows: [] });
  }
});

test("a merge goes ahead with GitHub's own text when the pull request can't be read", async () => {
  for (const read of [async () => { throw new Error("rate limited"); }, async () => ({ data: { repository: null } }), async () => null]) {
    const { message, rows } = await merge(read);
    assert.equal(message, undefined);
    assert.match(String(rows[0]?.reason), /^unreadable/);
  }
  const slow = await squashTaskLine(TARGET, Promise.resolve(HEAD), () => new Promise(() => {}), 5);
  assert.deepEqual(slow, { outcome: "left_out", reason: "unreadable: no answer in 5 ms" });
});

test("a row that can't be written never reports the merge as failed", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  await merge(async () => answer(), () => { throw new Error("disk full"); });
  assert.match(String(said.mock.calls[0]?.arguments[0]), /disk full/);
});

test("the production port reads through gh and writes to the host's ledger, and a test run gets none", async (t) => {
  assert.equal(squashTextPort(), undefined, "a suite that fakes the write alone reads no real pull request");
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}squash-line-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root } as Config;
  const port = squashTextPort({}, () => config)!;
  await withGhShim([{ when: "api graphql", stdout: JSON.stringify(answer()) }], async (shim) => {
    const got = await squashTaskLine(TARGET, Promise.resolve(HEAD), port.read);
    assert.equal(got.outcome, "added");
    assert.match(shim.calls()[0]!, /viewerMergeBodyText\(mergeType:SQUASH\)/);
  });
  port.record({ step: "automerge.squash_task_line", task_id: "W1-T201", outcome: "added" });
  assert.match(readFileSync(ledgerPathFor(config), "utf8"), /"automerge.squash_task_line"/);
});
