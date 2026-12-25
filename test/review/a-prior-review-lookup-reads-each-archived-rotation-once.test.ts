/**
 * test/review/a-prior-review-lookup-reads-each-archived-rotation-once.test.ts — W1-T15806.
 *
 * priorPostedReviewRow re-read and re-parsed every rotation since the PR opened on each call. Its bounded archive read
 * now comes from per-rotation kept `review.posted` rows: a rotation is read once, and again only when its stat key moved.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { appendLedger } from "#src/lib/ledger.js";
import { priorPostedReviewRow, priorReviewArchiveReader, type ReviewVerdict } from "#src/lib/review.js";
import { createPriorReviewArchiveReader } from "#src/lib/sweep.js";

const URL = "https://github.com/acme/scratch/pull/16763";
const TASK = "PR-16763";
const CREATED_AT = "2026-11-04T16:20:07Z";
const VERDICT = { state: "success", criteria: [{ claim: "c", proof: "grep: x in y", met: true }] } as unknown as ReviewVerdict;

const posted = (ts: string, head: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ ts, run_id: "r", task_id: TASK, step: "review.posted", state: "success", pr_url: URL, head_sha: head,
    decision_verdict: VERDICT, ...extra });

const A1 = join("ledger.2026-11-05T00-00-00-000Z.ndjson.gz");
const A2 = join("ledger.2026-11-06T00-00-00-000Z.ndjson");
const A3 = join("ledger.2026-11-07T00-00-00-000Z.ndjson.gz");

/** A live ledger with no row for the PR, one archive cut before the PR opened, and three cut since. */
function fixture(): { root: string; ledgerPath: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "rmd-t15806-"));
  const ledgerPath = join(root, "ledger.ndjson");
  appendLedger(ledgerPath, { run_id: "r", task_id: "PR-1", step: "review.posted", pr_url: "https://github.com/acme/scratch/pull/1", decision_verdict: VERDICT });
  writeFileSync(join(root, "ledger.2026-10-20T00-00-00-000Z.ndjson.gz"), gzipSync(`${posted("2026-10-20T00:00:00.000Z", "pre-pr")}\n`));
  writeFileSync(join(root, A1), gzipSync(`${posted("2026-11-05T00:00:00.000Z", "a1")}\n`));
  writeFileSync(join(root, A2), [
    posted("2026-11-06T00:00:00.000Z", "a2"),
    '{"ts":"2026-11-06T00:00:01.000Z","step":"review.posted","pr_url":"torn',
    JSON.stringify({ ts: "2026-11-06T00:00:02.000Z", task_id: "PR-9", step: "review.posted", pr_url: "https://github.com/acme/scratch/pull/9",
      head_sha: "other", decision_verdict: VERDICT }),
  ].join("\n") + "\n");
  // A row naming the PR with no verdict is no answer: the lookup skips it.
  writeFileSync(join(root, A3), gzipSync(`${JSON.stringify({ ts: "2026-11-07T00:00:00.000Z", task_id: TASK, step: "review.posted", pr_url: URL, head_sha: "no-verdict" })}\n`));
  return { root, ledgerPath, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** The reader over a counting `readFile`, so a test sees which rotations' bytes were read. */
function countingReader(): { reader: ReturnType<typeof createPriorReviewArchiveReader>; reads: string[] } {
  const reads: string[] = [];
  const reader = createPriorReviewArchiveReader({ readFile: async (path) => { reads.push(path); return readFile(path); } });
  return { reader, reads };
}

test("W1-T15806 criterion 1: a second prior review lookup for the same PR reads no archived rotation bytes", async () => {
  const f = fixture();
  try {
    const { reader, reads } = countingReader();
    const first = await priorPostedReviewRow(f.ledgerPath, TASK, URL, { prCreatedAt: CREATED_AT, archiveReader: reader });
    assert.equal(first?.head_sha, "a2");
    assert.deepEqual(reads.map((path) => path.slice(f.root.length + 1)).sort(), [A1, A2, A3].sort(),
      "the first lookup read each rotation cut since the PR opened, and not the one cut before it");
    reads.length = 0;
    const second = await priorPostedReviewRow(f.ledgerPath, TASK, URL, { prCreatedAt: CREATED_AT, archiveReader: reader });
    assert.equal(second?.head_sha, "a2");
    assert.deepEqual(reads, [], "the second lookup answered from kept rows and read no rotation");
    // A proof re-check runs in its own process: its reader is new, and answers from the digests the first one left on disk.
    const child = countingReader();
    const third = await priorPostedReviewRow(f.ledgerPath, TASK, URL, { prCreatedAt: CREATED_AT, archiveReader: child.reader });
    assert.equal(third?.head_sha, "a2");
    assert.deepEqual(child.reads, [], "a lookup in another process read no rotation");
  } finally {
    f.cleanup();
  }
});

test("W1-T15806 criterion 2: a prior review lookup answers the same row the full bounded union answers", async () => {
  const f = fixture();
  try {
    const kept = countingReader().reader;
    for (const lookup of [{ prCreatedAt: CREATED_AT }, {}]) {
      const union = await priorPostedReviewRow(f.ledgerPath, TASK, URL, lookup);
      const served = await priorPostedReviewRow(f.ledgerPath, TASK, URL, { ...lookup, archiveReader: kept });
      assert.ok(union?.head_sha, "the control: the union found a row");
      assert.deepEqual(served, union);
    }
    // The shared reader the sweep binds reaches the same lookup through the store, with the real file reads.
    const bound = await priorReviewArchiveReader.run(createPriorReviewArchiveReader(), () =>
      priorPostedReviewRow(f.ledgerPath, TASK, URL, { prCreatedAt: CREATED_AT }));
    assert.equal(bound?.head_sha, "a2");
    assert.equal(await priorPostedReviewRow(f.ledgerPath, "PR-404", "https://github.com/acme/scratch/pull/404",
      { prCreatedAt: CREATED_AT, archiveReader: kept }), undefined);
  } finally {
    f.cleanup();
  }
});

test("W1-T15806 criterion 3: a prior review lookup reads its archives through an awaited read", async () => {
  const f = fixture();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reader = createPriorReviewArchiveReader({ readFile: async (path) => { await gate; return readFile(path); } });
    let settled = false;
    const lookup = priorPostedReviewRow(f.ledgerPath, TASK, URL, { prCreatedAt: CREATED_AT, archiveReader: reader })
      .finally(() => { settled = true; });
    for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "the lookup is waiting on the archive read, not running it synchronously");
    release();
    assert.equal((await lookup)?.head_sha, "a2");
    assert.equal(settled, true);
  } finally {
    f.cleanup();
  }
});

test("W1-T15806 criterion 4: a rewritten archived rotation is read again before a prior review lookup answers", async () => {
  const f = fixture();
  try {
    const { reader, reads } = countingReader();
    assert.equal((await priorPostedReviewRow(f.ledgerPath, TASK, URL, { prCreatedAt: CREATED_AT, archiveReader: reader }))?.head_sha, "a2");
    reads.length = 0;
    const path = join(f.root, A2);
    writeFileSync(path, `${readFileSync(path, "utf8")}${posted("2026-11-06T00:00:03.000Z", "a2-compacted")}\n`);
    utimesSync(path, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    const again = await priorPostedReviewRow(f.ledgerPath, TASK, URL, { prCreatedAt: CREATED_AT, archiveReader: reader });
    assert.equal(again?.head_sha, "a2-compacted", "the rewritten rotation's new row answers");
    assert.deepEqual(reads, [path], "only the rewritten rotation was read again");
  } finally {
    f.cleanup();
  }
});
