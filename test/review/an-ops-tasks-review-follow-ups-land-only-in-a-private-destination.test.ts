// W1-T15995: an ops-catalog task's review text stays private (W1-T12207). W1-T15491's follow-up filer queues each
// review's follow-up clauses as plan feedback, and queued feedback lands in the PUBLIC checkout unless the host's plan
// destination is named and takes the feedback kind; an entry already in the public checkout stays there. So an ops
// task's follow-ups file only where they stay private, and otherwise one row says they were withheld.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fileFollowUpsAfterPost, opsFollowUpsWithheldReason, REVIEW_FOLLOW_UP_FILED_STEP, REVIEW_FOLLOW_UP_FILING_FAILED_STEP } from "#src/cli/commands/review.js";
import { feedbackEntryPath } from "#src/lib/feedback.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { reviewFollowUpEntryId, type ReviewFollowUpFilingInput } from "#src/lib/review-follow-up-filing.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HEAD = "b".repeat(40);
const ID = reviewFollowUpEntryId("acme", "remudero", 41, 2);

function input(): Omit<ReviewFollowUpFilingInput, "prNumber"> & { prNumber: number } {
  return { owner: "acme", repo: "remudero", prNumber: 41, headSha: HEAD, provider: "openai", model: "m",
    followUps: [{ criterion: 2, clause: "an empty list is not handled", source: "fail-b" }] };
}

/** A host state dir and a public checkout. `destination` is the plan-destination.json body, or undefined for none. */
function host(t: Parameters<typeof ownedFixtureDir>[0], destination: string | undefined, publicEntry = false) {
  const { dir } = ownedFixtureDir(t, "ops-follow-up-destination");
  const stateDir = join(dir, "state"), publicRoot = join(dir, "public");
  mkdirSync(stateDir, { recursive: true });
  if (destination !== undefined) writeFileSync(planDestinationPath(stateDir), destination);
  if (publicEntry) {
    mkdirSync(join(feedbackEntryPath(publicRoot, ID), ".."), { recursive: true });
    writeFileSync(feedbackEntryPath(publicRoot, ID), "status: new\nraw: earlier\n");
  }
  return (ids: readonly string[]) => opsFollowUpsWithheldReason(stateDir, publicRoot, ids);
}

function recorder() {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const filed: unknown[] = [];
  return { rows, filed, log: (step: string, extra: Record<string, unknown> = {}) => { rows.push([step, extra]); },
    filer: async (i: ReviewFollowUpFilingInput) => { filed.push(i); return { filed: [ID], updated: [], unchanged: [], triaged: [] }; } };
}

const PRIVATE = JSON.stringify({ repository: "acme/ops", kinds: ["feedback", "task"] });

test("W1-T15995 criterion 1: an ops-catalog task's follow-ups are withheld unless the plan destination is named, takes feedback and holds no public entry", async (t) => {
  for (const [label, destination, publicEntry, reason] of [
    ["no destination file", undefined, false, /withheld: the plan destination is off, so queued feedback lands in the public repository/],
    ["an unreadable destination", "{not json", false, /withheld: the plan destination is unreadable/],
    ["a destination without the feedback kind", JSON.stringify({ repository: "acme/ops", kinds: ["task"] }), false, /does not take the feedback kind/],
    ["an entry already in the public checkout", PRIVATE, true, /already stands in the public repository/],
  ] as const) {
    await t.test(label, async (st) => {
      const r = recorder();
      await fileFollowUpsAfterPost(r.filer, { ...input(), catalog: "ops", opsWithheld: host(st, destination, publicEntry) }, r.log);
      assert.equal(r.filed.length, 0, "nothing is filed");
      assert.equal(r.rows.length, 1);
      const [step, extra] = r.rows[0]!;
      assert.equal(step, REVIEW_FOLLOW_UP_FILING_FAILED_STEP);
      assert.equal(extra.withheld, true);
      assert.match(String(extra.reason), reason);
      assert.match(String(extra.reason), /stay in their private review\.follow_up_finding rows$/);
      assert.equal(JSON.stringify(extra).includes("acme/ops"), false, "the row never names the private destination");
    });
  }

  await t.test("an ops task given no destination check files nothing", async () => {
    const r = recorder();
    await fileFollowUpsAfterPost(r.filer, { ...input(), catalog: "ops" }, r.log);
    assert.deepEqual([r.filed.length, r.rows[0]![0], r.rows[0]![1].withheld], [0, REVIEW_FOLLOW_UP_FILING_FAILED_STEP, true]);
  });

  await t.test("the check reads one entry id per criterion", async (st) => {
    const r = recorder();
    const seen: string[][] = [];
    const check = host(st, PRIVATE);
    await fileFollowUpsAfterPost(r.filer, { ...input(), followUps: [...input().followUps, { criterion: 2, clause: "x", source: "follow-up-line" },
      { criterion: 3, clause: "y", source: "follow-up-line" }], catalog: "ops", opsWithheld: (ids) => { seen.push([...ids]); return check(ids); } }, r.log);
    assert.deepEqual(seen, [[ID, reviewFollowUpEntryId("acme", "remudero", 41, 3)]]);
  });
});

test("W1-T15995 criterion 2: any other catalog files as before whatever the destination, and an ops task with a private destination files too", async (t) => {
  for (const catalog of ["public", undefined] as const) {
    await t.test(`catalog ${String(catalog)} with no destination files and never consults the check`, async (st) => {
      const r = recorder();
      let consulted = 0;
      const check = host(st, undefined);
      await fileFollowUpsAfterPost(r.filer, { ...input(), catalog, opsWithheld: (ids) => { consulted++; return check(ids); } }, r.log);
      assert.equal(consulted, 0);
      assert.equal(r.filed.length, 1);
      assert.deepEqual(r.rows.map(([s]) => s), [REVIEW_FOLLOW_UP_FILED_STEP]);
    });
  }

  await t.test("an ops task with a named destination taking feedback files, and the filer sees only the filing input", async (st) => {
    const r = recorder();
    await fileFollowUpsAfterPost(r.filer, { ...input(), catalog: "ops", opsWithheld: host(st, PRIVATE) }, r.log);
    assert.deepEqual(r.filed, [input()], "catalog and the check never reach the filer");
    assert.deepEqual(r.rows.map(([s]) => s), [REVIEW_FOLLOW_UP_FILED_STEP]);
  });
});
