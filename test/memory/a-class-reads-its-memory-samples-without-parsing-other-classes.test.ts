import assert from "node:assert/strict";
import { test } from "node:test";
import { WORKER_CLASSES } from "#src/lib/host-memory-ledger.js";
import { readEveryClassPeakSamples, readPeakSamples, type PeakStoreOptions } from "#src/lib/host-memory-learning.js";

const at = "2026-12-16T10:00:00.000Z"; // compared with no clock here
const lines = [
  ...WORKER_CLASSES.map((c, i) => JSON.stringify({ c, p: 900 + i, at, basis: "legacy-hwm" })),
  JSON.stringify({ c: "test", p: 300, at, basis: "process-hwm", f: "test/a.test.ts" }),
  JSON.stringify({ c: "fix", p: 2100, at, basis: "concurrent-rss", legacy_p: 1800, why: "listing-incomplete: 4 of 9" }),
  // Forms the store never writes are still parsed: another key order, spaces, an escape, a nested object, a torn row.
  JSON.stringify({ at, p: 1200, c: "review" }),
  `{"c": "review", "p": 1201, "at": "${at}"}`,
  `{"c":"r\\u0065view","p":1202,"at":"${at}"}`,
  `{"c":"review","p":1203,"at":"${at}","more":{"f":"x"}}`,
  '{"c":"review","p":12',
];
const opts: PeakStoreOptions = { location: () => ({ dir: "/nowhere" }), list: () => ["host.ndjson"], readTail: () => `${lines.join("\n")}\n` };

test("a class's memory samples are read without parsing another class's rows", (t) => {
  const parsed: string[] = [];
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (text: string) => { parsed.push(text); return parse(text); });
  const samples = readPeakSamples("implement", opts);
  assert.deepEqual(samples.map((s) => s.peakMib), [900 + WORKER_CLASSES.indexOf("implement")]);
  const written = parsed.filter((line) => line.startsWith('{"c":"') && lines.indexOf(line) < WORKER_CLASSES.length + 2);
  assert.deepEqual(written.map((line) => (parse(line) as { c: string }).c), ["implement"]);
  parsed.length = 0;
  readPeakSamples("test", opts, true);
  assert.ok(parsed.includes(lines[WORKER_CLASSES.length]!), "positive control: a test file's row is parsed when it is asked for");
  assert.ok(!parsed.includes(lines[WORKER_CLASSES.indexOf("test")]!), "a whole-tree test row is not");
});

test("a class's memory samples are the ones a full parse gives, in every form a row can take", () => {
  const every = readEveryClassPeakSamples(opts);
  for (const workerClass of WORKER_CLASSES) {
    assert.deepEqual(readPeakSamples(workerClass, opts), every.filter((s) => s.workerClass === workerClass), workerClass);
  }
  assert.deepEqual(readPeakSamples("review", opts).map((s) => s.peakMib), [900 + WORKER_CLASSES.indexOf("review"), 1200, 1201, 1202, 1203]);
  assert.deepEqual(readPeakSamples("test", opts, true).map((s) => s.testFile), ["test/a.test.ts"]);
});
