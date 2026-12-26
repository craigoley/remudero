// On 2026-12-04 each live review started two whole-union reads of the core ledger (342 archives, 1.5 GB), and three
// were in flight at once holding 96 MB of kept lines between them. A rotation never changes once cut, so the pairing
// keeps its rows and each later read parses only the live file.

import assert from "node:assert/strict";
import { readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { readValidatedRotationDigest } from "#src/lib/ledger-union.js";
import { postedLiveReviewOf, readShadowPairRows } from "#src/lib/review-shadow-pairs.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const posted = (head: string) => ({ step: "review.posted", ts: "2026-12-04T08:00:00.000Z", pr_url: "https://github.com/o/r/pull/7", head_sha: head });

test("shadow pair read criterion 1: a rotation's pairing rows are read once, and a later read parses only the live file", async () => {
  const fx = writeLedger([posted("live1"), { step: "other.row", ts: "2026-12-04T09:00:00.000Z" }],
    { rotations: [{ at: "2026-12-04T08:30:00.000Z", gz: true, rows: [posted("archived"), { step: "unrelated.row" }] }] });
  // A whole-second mtime, so restoring it after the swap is exact on every filesystem.
  const [archive] = readdirSync(fx.dir).filter((name) => name.endsWith(".gz")).map((name) => join(fx.dir, name));
  utimesSync(archive!, 1_796_000_000, 1_796_000_000);
  try {
    const first = await readShadowPairRows(fx.dir);
    assert.deepEqual(first.map((r) => r.head_sha).sort(), ["archived", "live1"], "positive control: the archive and the live file are both read");
    // The archive's bytes change but not its identity (size and mtime): a re-read would now find a different row.
    const before = statSync(archive!);
    const swapped = gzipSync(`${JSON.stringify(posted("REREAD"))}\n`);
    assert.ok(swapped.length <= before.size, "the swapped archive fits in the original's size");
    writeFileSync(archive!, Buffer.concat([swapped, Buffer.alloc(before.size - swapped.length)]));
    utimesSync(archive!, 1_796_000_000, 1_796_000_000);
    assert.deepEqual([statSync(archive!).size, statSync(archive!).mtimeMs], [before.size, before.mtimeMs], "the archive's identity is unchanged");
    fx.append([posted("live2")]);
    const second = await readShadowPairRows(fx.dir);
    assert.deepEqual(second.map((r) => r.head_sha).sort(), ["archived", "live1", "live2"], "the archive's rows come from the first read; the live file is read again");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// On 2026-12-05 the union's 15,662 review.posted rows were 86 MB, 96% of what the pairing kept: each row carries the whole
// review, and the pairing reads a handful of its fields.
test("shadow pair read criterion 2: a kept review.posted row holds only the fields the pairing reads, and pairs as the full row does", async () => {
  const full = {
    ts: "2026-12-05T01:00:00.000Z", run_id: "r1", task_id: "REVIEW", step: "review.posted", state: "failure",
    pr_url: "https://github.com/o/r/pull/9", head_sha: "abc", review_attempt_id: "att-1", body: "x".repeat(20_000),
    evaluator_provenance: { provider: "codex", requestedModel: "m-1", routedModel: "m-1-routed", servedModel: "m-1-served", promptDigest: "d".repeat(64) },
    decision_verdict: { criteria: [{ claim: "c1", met: false, reason: "r".repeat(5_000), proof_exec: "executed_fail" }], reasons: ["why"] },
  };
  const fx = writeLedger([{ ...full, head_sha: "live" }], { rotations: [{ at: "2026-12-05T00:30:00.000Z", gz: true, rows: [full] }] });
  try {
    const rows = await readShadowPairRows(fx.dir);
    const expected = (head: string) => ({
      ts: full.ts, step: "review.posted", state: "failure", pr_url: full.pr_url, head_sha: head, review_attempt_id: "att-1",
      // The expected provenance line: every model field the pairing reads, and not the prompt digest.
      evaluator_provenance: { provider: "codex", requestedModel: "m-1", routedModel: "m-1-routed", servedModel: "m-1-served" }, decision_verdict: { criteria: [{ claim: "c1", met: false }] },
    });
    assert.deepEqual(rows.sort((a, b) => String(a.head_sha).localeCompare(String(b.head_sha))), [expected("abc"), expected("live")]);
    assert.ok(postedLiveReviewOf(full) !== undefined, "positive control: the full row is a pairable live review");
    assert.deepEqual(rows.map((row) => postedLiveReviewOf(row)), [postedLiveReviewOf(full), postedLiveReviewOf({ ...full, head_sha: "live" })]);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("provenance matches checkpoint after update", async () => {
  const row = { ...posted("archived"), evaluator_provenance: { provider: "codex", requestedModel: "m-1", routedModel: "m-1-routed", servedModel: "m-1-served", promptDigest: "d".repeat(64) } };
  const expected = { provider: "codex", requestedModel: "m-1", routedModel: "m-1-routed", servedModel: "m-1-served" };
  const fx = writeLedger([], { rotations: [{ at: "2026-12-04T08:30:00.000Z", gz: true, rows: [row] }] });
  try {
    const rows = await readShadowPairRows(fx.dir);
    assert.deepEqual(rows.map((r) => r.evaluator_provenance), [expected]);
    const [archive] = readdirSync(fx.dir).filter((name) => name.endsWith(".gz"));
    const stat = statSync(join(fx.dir, archive!));
    const checkpoint = await readValidatedRotationDigest(join(fx.dir, "cache", "rotation-digests", "review-shadow-pairs", `${archive}.json`),
      { holder: "review-shadow-pairs", archive: archive!, key: `${stat.size}:${stat.mtimeMs}`, reducerVersion: "3" });
    assert.ok(checkpoint.kind === "hit", `the rotation's checkpoint is readable, got ${checkpoint.kind}`);
    assert.deepEqual(checkpoint.read.rows.map((r) => (r as Record<string, unknown>).evaluator_provenance), [expected]);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
