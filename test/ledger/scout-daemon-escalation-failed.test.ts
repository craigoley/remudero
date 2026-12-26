import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { ledgerRowsFor } from "#src/lib/ledger-union.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// OBSERVED 2026-12: the host headroom history, a 30-day read by step, failed with "unreadable (N ledger sources)"
// whenever compaction merged old archives into one while it was reading.

const NAMES = ["ledger.2026-12-22T02-53-54-317Z.ndjson.gz", "ledger.2026-12-22T03-15-57-185Z.ndjson.gz",
  "ledger.2026-12-22T03-35-17-484Z.ndjson.gz"];
const MERGED = "ledger.2026-12-22T03-35-17-485Z.ndjson.gz";
const QUERY = { steps: ["host.headroom"] };
const line = (index: number): string =>
  `${JSON.stringify({ ts: `2026-12-22T0${index}:00:00.000Z`, run_id: `r${index}`, step: "host.headroom", n: index })}\n`;

function corpus(t: TestContext): string {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}keyed-merged-archive-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  NAMES.forEach((name, index) => writeFileSync(join(stateDir, name), gzipSync(line(index))));
  writeFileSync(join(stateDir, "ledger.ndjson"), line(9));
  return stateDir;
}

/** What compaction leaves: one archive with every row of `names`, and the originals moved to its store. */
function compact(stateDir: string, names: readonly string[]): void {
  writeFileSync(join(stateDir, MERGED),
    gzipSync(names.map((name) => gunzipSync(readFileSync(join(stateDir, name))).toString()).join("")));
  mkdirSync(join(stateDir, "ledger-superseded"));
  for (const name of names) renameSync(join(stateDir, name), join(stateDir, "ledger-superseded", name));
}

test("W1-T18305 criterion 1: a keyed read survives an archive merged away while it reads", async (t) => {
  const stateDir = corpus(t);
  // The read lists the archives before its first wait, so this compaction lands after the listing.
  const reading = ledgerRowsFor(stateDir, QUERY, { refuseIncomplete: true });
  compact(stateDir, NAMES.slice(1));
  const read = await reading;

  assert.equal(read.ok, true, `the read is complete: ${read.unread.join(", ")}`);
  assert.deepEqual(read.rows.map((row) => row.n), [0, 1, 2, 9], "every row is there once");
  assert.deepEqual(read.unread, [], "no archive is reported as unread");
  assert.deepEqual(read.archivesOpened.map((path) => basename(path)), [NAMES[0], MERGED], "the counts are the last pass's");
});

test("W1-T18305 criterion 2: a listed archive that cannot be read still refuses the read", async (t) => {
  const stateDir = corpus(t);
  const broken = join(stateDir, NAMES[0]!);
  writeFileSync(broken, "not a gzip file");
  const reading = ledgerRowsFor(stateDir, QUERY, { refuseIncomplete: true });
  compact(stateDir, NAMES.slice(1));
  const read = await reading;

  assert.equal(read.ok, false);
  assert.deepEqual(read.rows, [], "an incomplete read answers nothing");
  assert.deepEqual(read.unread, [broken], "and names the broken archive once");
});
