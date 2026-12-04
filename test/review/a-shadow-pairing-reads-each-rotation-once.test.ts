// On 2026-12-04 each live review started two whole-union reads of the core ledger (342 archives, 1.5 GB), and three
// were in flight at once holding 96 MB of kept lines between them. A rotation never changes once cut, so the pairing
// keeps its rows and each later read parses only the live file.

import assert from "node:assert/strict";
import { readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { readShadowPairRows } from "#src/lib/review-shadow-pairs.js";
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
