import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  backfillRecommendations,
  readRecommendationStore,
  recommendationStorePath,
  startRecommendationBackfill,
  type RecommendationEvidence,
} from "#src/lib/inbox-recommendation.js";

function stateDirFor(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-recommendation-parks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  return stateDir;
}

const evidence: RecommendationEvidence = {
  shards: async () => new Map(),
  shardText: async () => undefined,
  taskHistory: async () => [],
  resolve: async (entry) => (/^W1-T\d+$/.test(entry) ? "task" : undefined),
};

const ID = "machine-judge:W1-T5418";
const at = (n: number) => ({ id: ID, summary: `A parked decision needs review, edit ${n}.` });
const valid = { action: "approve", why: "Its proof passed on main.", evidence: ["W1-T5418"], obsolete: false };

/** One daemon pump tick over the proposal as it stands now; the rows it logged. */
async function pump(stateDir: string, proposal: { id: string; summary: string }, summarize: () => Promise<unknown>) {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const worker = startRecommendationBackfill({
    stateDir, evidence, readProposals: () => [proposal], readLanes: () => ({ [proposal.id]: "ready" }), summarize,
  }, 60_000, (step, extra) => rows.push({ step, extra }));
  try { await worker.settled(); } finally { worker.stop(); }
  return rows;
}

const historyOf = (stateDir: string): Record<string, string[]> =>
  JSON.parse(readFileSync(join(stateDir, "inbox-recommendation-refusal-history.json"), "utf8")) as Record<string, string[]>;

test("W1-T15592 criterion 1: a recommendation refused at three changed fingerprints is parked, not asked a fourth time", async (t) => {
  const stateDir = stateDirFor(t);
  let asks = 0;
  const refuse = async () => { asks += 1; return null; };
  assert.deepEqual((await pump(stateDir, at(1), refuse)).map((r) => r.step), ["inbox.recommendation_refused"]);
  assert.deepEqual((await pump(stateDir, at(2), refuse)).map((r) => r.step), ["inbox.recommendation_refused"]);
  assert.equal(asks, 4);
  const third = await pump(stateDir, at(3), refuse);
  assert.deepEqual(third.map((r) => r.step), ["inbox.recommendation_parked"]);
  assert.equal(third[0]!.extra?.count, 1);
  assert.equal(asks, 6);
  assert.equal(historyOf(stateDir)[ID]!.length, 3);
  assert.deepEqual(await pump(stateDir, at(4), refuse), [], "no fourth writer ask, no row");
  assert.equal(asks, 6);
});

test("W1-T15592 criterion 2: a parked recommendation is not asked again when its fingerprint changes", async (t) => {
  const stateDir = stateDirFor(t);
  let asks = 0;
  const refuse = async () => { asks += 1; return null; };
  for (const n of [1, 2, 3]) await pump(stateDir, at(n), refuse);
  const before = readFileSync(join(stateDir, "inbox-recommendation-refusals.json"), "utf8");
  const parked = historyOf(stateDir);
  for (const n of [4, 5, 6]) assert.deepEqual(await pump(stateDir, at(n), refuse), []);
  assert.equal(asks, 6);
  assert.equal(readFileSync(join(stateDir, "inbox-recommendation-refusals.json"), "utf8"), before, "no further refusal row");
  assert.deepEqual(historyOf(stateDir), parked, "the history is untouched");
  const tick = await backfillRecommendations({ stateDir, evidence, readProposals: () => [at(7)], readLanes: () => ({ [ID]: "ready" as const }), summarize: refuse }, 1);
  assert.deepEqual([tick.refused, tick.parked, tick.written], [0, 0, 0]);
});

test("W1-T15592 criterion 3: a recommendation refused at two changed fingerprints and then answered is written, not parked", async (t) => {
  const stateDir = stateDirFor(t);
  const refuse = async () => null;
  await pump(stateDir, at(1), refuse);
  await pump(stateDir, at(2), refuse);
  assert.deepEqual((await pump(stateDir, at(3), async () => valid)).map((r) => r.step), ["inbox.recommendation_written"]);
  assert.equal(readRecommendationStore(recommendationStorePath(stateDir))[ID]?.why, valid.why);
  assert.equal(historyOf(stateDir)[ID], undefined, "an answered item forgets its refusals");
  // Two further refusals after the answer do not park it either.
  await pump(stateDir, at(4), refuse);
  assert.deepEqual((await pump(stateDir, at(5), refuse)).map((r) => r.step), ["inbox.recommendation_refused"]);
});

test("W1-T15592 criterion 4: re-refusing an already-recorded fingerprint does not advance the refusal count", async (t) => {
  const stateDir = stateDirFor(t);
  let asks = 0;
  const refuse = async () => { asks += 1; return null; };
  await pump(stateDir, at(1), refuse);
  await pump(stateDir, at(2), refuse);
  // The memo holds fingerprint 2, so fingerprint 1 comes back as a changed one and is refused again.
  assert.deepEqual((await pump(stateDir, at(1), refuse)).map((r) => r.step), ["inbox.recommendation_refused"]);
  assert.equal(asks, 6);
  assert.equal(historyOf(stateDir)[ID]!.length, 2, "two distinct fingerprints, three refusals");
  assert.deepEqual((await pump(stateDir, at(2), refuse)).map((r) => r.step), ["inbox.recommendation_refused"]);
  assert.equal(historyOf(stateDir)[ID]!.length, 2);
  assert.equal(asks, 8, "never parked while only two fingerprints were refused");
});

test("W1-T15592 criterion 5: a recommendation refused once keeps the once-per-fingerprint refusal memo", async (t) => {
  const stateDir = stateDirFor(t);
  let asks = 0;
  const refuse = async () => { asks += 1; return null; };
  assert.deepEqual((await pump(stateDir, at(1), refuse)).map((r) => r.step), ["inbox.recommendation_refused"]);
  assert.deepEqual(await pump(stateDir, at(1), refuse), [], "the same fingerprint is not asked again");
  assert.equal(asks, 2);
  const memo = JSON.parse(readFileSync(join(stateDir, "inbox-recommendation-refusals.json"), "utf8")) as Record<string, string>;
  assert.equal(typeof memo[ID], "string", "the memo keeps one fingerprint string per proposal id");
  assert.equal(historyOf(stateDir)[ID]!.length, 1);
  assert.ok(!existsSync(join(stateDir, "inbox-recommendation-failures.json")));
});
