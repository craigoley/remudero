/**
 * A repair filing copies only the feedback entries of its own surface.
 *
 * The sweep's repair capture asked listFeedback for every entry and kept the ones of its surface. Each call cloned all
 * of them: 66 s of structuredClone in the daemon's loop stalls profiled from 03:07 to 12:59 UTC on 2026-12-14.
 */
import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify as stringifyYaml } from "yaml";

import { feedbackEntryPath, listFeedback, type FeedbackEntry } from "#src/lib/feedback.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { captureRepairFeedbackWithPriorVerdictAsync } from "#test/helpers/run-task-test.js";

const TIMEOUT = { timeout: 120_000 };
const SURFACE = "repair#blocked-fixable";
const SETTLE_MS = 2_000;
const idOf = (n: number): string => `fb-${1_700_000_000_000 + n}-${n.toString(16).padStart(6, "0")}`;

function entry(n: number, over: Partial<FeedbackEntry> = {}): FeedbackEntry {
  return {
    id: idOf(n), ts: new Date(Date.UTC(2026, 9, 1) + n * 60_000).toISOString(), raw: `text of entry ${n}`, attachments: [], origin: "cli",
    status: "new", reply_to: null, proposal_pr: null, summary: null, expansion: null, submission_key: null, ...over,
  };
}

async function world(t: TestContext, entries: FeedbackEntry[]): Promise<{ root: string; stateRoot: string }> {
  const root = ownedFixtureDir(t, "feedback-clone").dir;
  const stateRoot = ownedFixtureDir(t, "feedback-clone-state").dir;
  for (const e of entries) {
    mkdirSync(dirname(feedbackEntryPath(root, e.id)), { recursive: true });
    writeFileSync(feedbackEntryPath(root, e.id), stringifyYaml(e));
  }
  const newest = Math.max(...entries.map((e) => statSync(feedbackEntryPath(root, e.id)).ctimeMs));
  while (Date.now() - newest < SETTLE_MS + 100) await new Promise((resolve) => setTimeout(resolve, 50));
  return { root, stateRoot };
}

function structuredCopyCount(t: TestContext): () => number {
  const clone = t.mock.method(globalThis, "structuredClone");
  return () => clone.mock.callCount();
}

test("a repair filing clones only the feedback entries of its own surface", TIMEOUT, async (t) => {
  const prior = entry(300, { origin: SURFACE, status: "rejected" });
  const entries = [...Array.from({ length: 300 }, (_, n) => entry(n)), prior];
  const fx = await world(t, entries);
  listFeedback(fx.root);
  const clones = structuredCopyCount(t);
  const rows: string[] = [];
  const raw = "SWEEP REPAIR RECURRENCE\n- PR #101 at aaa1111";
  await captureRepairFeedbackWithPriorVerdictAsync(fx.root, { id: "fb-repair-window-1", origin: SURFACE, raw }, (step) => rows.push(step), fx.stateRoot);
  assert.deepEqual(rows, ["sweep.repair_filing_suppressed"], "the rejected entry of its surface still suppresses the filing");
  assert.equal(clones(), 1, "only the one entry of its surface is copied");
});

test("listFeedback's origin filter returns that origin's entries, each its own copy, and an unparsable file still throws", TIMEOUT, async (t) => {
  const entries = Array.from({ length: 6 }, (_, n) => entry(n, n % 2 === 0 ? { origin: SURFACE } : {}));
  const fx = await world(t, entries);
  const mine = listFeedback(fx.root, { origin: SURFACE });
  assert.deepEqual(mine, entries.filter((e) => e.origin === SURFACE));
  assert.deepEqual(listFeedback(fx.root, { origin: SURFACE, status: "rejected" }), []);
  mine[0]!.status = "rejected";
  assert.equal(listFeedback(fx.root, { origin: SURFACE })[0]!.status, "new", "a change to a returned entry does not reach the next call");
  writeFileSync(feedbackEntryPath(fx.root, idOf(99)), "{ not yaml: [");
  assert.throws(() => listFeedback(fx.root, { origin: SURFACE }), "a corrupt neighbour still refuses the read");
});
