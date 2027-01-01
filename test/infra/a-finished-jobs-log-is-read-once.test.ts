// A finished Actions job keeps one id and one log, so every pass after the first uses what the first one read.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RollupCheck } from "#src/lib/tick-read-worker.js";
import { fetchCiFailuresAsync, type KeptJobEvidence } from "#src/lib/tick-read-worker.js";

const job = (id: number, over: Partial<RollupCheck> = {}): RollupCheck => ({
  name: `shard ${id}`, status: "COMPLETED", conclusion: "FAILURE", checkRunId: id,
  detailsUrl: `https://github.com/acme/widget/actions/runs/1/job/${id}`, ...over,
});

/** A reader over in-memory logs, which counts what it asked GitHub for. */
function reader(answers: { log?: (id: string) => string; annotations?: (id: string) => string[]; limit?: number } = {}) {
  const kept: KeptJobEvidence = new Map();
  const asked: string[] = [];
  const read = (rollup: RollupCheck[], tailLines = 60) => fetchCiFailuresAsync("acme", "widget", rollup, tailLines, {
    keptJobEvidence: kept,
    ...(answers.limit === undefined ? {} : { annotationReadLimit: answers.limit }),
    fetchAnnotations: (_owner, _repo, id) => { asked.push(`annotations ${id}`); return answers.annotations?.(id) ?? []; },
    fetchJobLog: (_owner, _repo, id) => { asked.push(`log ${id}`); return answers.log?.(id) ?? `not ok 1 - the test of job ${id}\n  ...\n`; },
  });
  return { kept, asked, read };
}

test("a finished job's log and annotations are read once, and every later pass gets the same failure", async () => {
  const r = reader({ annotations: (id) => (id === "12" ? ["the test of job 12 broke"] : []),
    log: (id) => `# Subtest: the test of job ${id}\nnot ok 1 - the test of job ${id}\n  ---\n  error: 'the test of job ${id} broke'\n  ...\n` });
  const first = await r.read([job(11), job(12)]);
  assert.deepEqual(r.asked, ["annotations 11", "log 11", "annotations 12", "log 12"]);
  assert.match(first[0]!.logTail, /not ok 1 - the test of job 11/);
  assert.equal(first[1]!.annotations?.length, 1);
  const asRead = structuredClone(first);
  // A caller that changes its own copy changes nothing for the next pass.
  first[1]!.annotations![0]!.message = "changed by a caller";
  const second = await r.read([job(11), job(12)]);
  assert.deepEqual(second, asRead);
  second[1]!.annotations![0]!.message = "changed by a later caller";
  assert.deepEqual(await r.read([job(11), job(12)]), asRead);
  assert.equal(r.asked.length, 4, "later passes ask GitHub for nothing");

  const rerun = await r.read([job(13, { name: "shard 11" }), job(12)]);
  assert.match(rerun[0]!.logTail, /the test of job 13/, "a rerun is a new job, and its log is read");
  assert.deepEqual(r.asked.slice(4), ["annotations 13", "log 13"]);
});

test("what this pass knows about a check still comes from this pass, not from the kept log", async () => {
  const r = reader();
  await r.read([job(21, { title: "old title", completedAt: "2026-01-01T00:00:00Z" })]);
  const [again] = await r.read([job(21, { title: "new title", conclusion: "TIMED_OUT", completedAt: "2026-01-02T00:00:00Z" })]);
  assert.equal(again!.title, "new title");
  assert.equal(again!.conclusion, "TIMED_OUT");
  assert.equal(again!.completedAt, "2026-01-02T00:00:00Z");
  assert.equal(r.asked.length, 2);
  await r.read([job(21)], 5);
  assert.equal(r.asked.length, 4, "a caller that wants another number of lines gets its own read");
});

test("a read that did not finish, and a gate posted by a job that may still run, are read again", async () => {
  let down = true;
  const failing = reader({ log: () => { if (down) throw new Error("gh: something else"); return "not ok 1 - now readable\n  ...\n"; } });
  assert.equal((await failing.read([job(31)]))[0]!.logUnavailable?.kind, "fetch-failed");
  down = false;
  assert.match((await failing.read([job(31)]))[0]!.logTail, /now readable/);

  // The annotations stand in for a log that could not be read, until it can be.
  down = true;
  const standIn = reader({ annotations: () => ["the test of job 36 broke"],
    log: () => { if (down) throw new Error("gh: something else"); return "not ok 1 - now readable\n  ...\n"; } });
  const [without] = await standIn.read([job(36)]);
  assert.match(without!.logTail, /the test of job 36 broke/);
  down = false;
  assert.match((await standIn.read([job(36)]))[0]!.logTail, /now readable/);

  const empty = reader({ log: () => "" });
  await empty.read([job(32)]);
  await empty.read([job(32)]);
  assert.equal(empty.asked.filter((a) => a === "log 32").length, 2, "an empty log is asked for again");

  const noAnnotations = reader({ annotations: () => { throw new Error("gh: something else"); } });
  await noAnnotations.read([job(33)]);
  await noAnnotations.read([job(33)]);
  assert.equal(noAnnotations.asked.length, 4, "a log read without its annotations is not the whole answer");

  const overLimit = reader({ limit: 0 });
  await overLimit.read([job(34)]);
  await overLimit.read([job(34)]);
  assert.equal(overLimit.asked.length, 2, "annotations skipped over the limit are still owed");

  const posted = reader();
  const gate = job(35, { checkRunId: 99, detailsUrl: undefined, externalId: "job:35" });
  await posted.read([gate]);
  await posted.read([gate]);
  assert.equal(posted.asked.length, 4, "the job behind a posted gate may still be writing its log");
  for (const r of [empty, noAnnotations, overLimit, posted]) assert.equal(r.kept.size, 0);
  // Positive control: the same reader keeps a job that did finish.
  await posted.read([job(37)]);
  await posted.read([job(37), gate]);
  assert.deepEqual(posted.asked.slice(4), ["annotations 37", "log 37", "annotations 35", "log 35"]);
});

test("the store of finished jobs is bounded, and drops the one used longest ago", async () => {
  const r = reader();
  const jobs = Array.from({ length: 512 }, (_, i) => job(1000 + i));
  await r.read(jobs.slice(0, 1));
  // The default limit on annotation reads is per call, so each job is read by a call of its own.
  for (const one of jobs.slice(1)) await r.read([one]);
  await r.read([jobs[0]!]);
  await r.read([job(5000)]);
  assert.equal(r.kept.size, 512);
  const before = r.asked.length;
  await r.read([jobs[0]!]);
  assert.equal(r.asked.length, before, "the job used last but one is still kept");
  await r.read([jobs[1]!]);
  assert.equal(r.asked.length, before + 2, "the one used longest ago is read again");
});
