import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync, gunzipSync } from "node:zlib";

import { readLedgerUnionRecords, type OpenLedgerUnionOptions } from "#src/lib/ledger-union.js";
import { recordRoutingPolicyEstimates } from "#src/lib/routing-policy-estimate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// OBSERVED on core 2026-12-22..24: four of twelve measurement cadence runs ended with "routing policy ledger unreadable" and
// named archives that compaction had merged into a newer file while the run was reading.

const NAMES = ["ledger.2026-12-22T02-53-54-317Z.ndjson.gz", "ledger.2026-12-22T03-15-57-185Z.ndjson.gz", "ledger.2026-12-22T03-35-17-484Z.ndjson.gz",
  "ledger.2026-12-22T04-05-04-691Z.ndjson.gz"];
const MERGED = "ledger.2026-12-22T04-05-04-692Z.ndjson.gz";
const line = (index: number): string => `${JSON.stringify({ ts: `2026-12-22T0${index}:00:00.000Z`, run_id: `r${index}`, step: "pr.opened", n: index })}\n`;

function corpus(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}merged-archive-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  NAMES.forEach((name, index) => writeFileSync(join(stateDir, name), gzipSync(line(index))));
  writeFileSync(join(stateDir, "ledger.ndjson"), line(9));
  /** What compaction leaves: one archive with every row of `names`, and the originals moved to its store. */
  const compact = (names: readonly string[], into: string): void => {
    writeFileSync(join(stateDir, into), gzipSync(names.map((name) => gunzipSync(readFileSync(join(stateDir, name))).toString()).join("")));
    mkdirSync(join(stateDir, "ledger-superseded"), { recursive: true });
    for (const name of names) renameSync(join(stateDir, name), join(stateDir, "ledger-superseded", name));
  };
  return { stateDir, compact };
}

/** Reads the corpus and runs `after` once, when the first archive's row has been read and later ones are only listed. */
async function readWhile(stateDir: string, after: () => void) {
  const unread: string[] = [];
  let pending = true;
  const where: OpenLedgerUnionOptions["where"] = () => { if (pending) { pending = false; after(); } return true; };
  const rows = await readLedgerUnionRecords(stateDir, { step: "pr.opened", where, onUnreadArchive: (path) => unread.push(path) });
  return { ns: rows.map((row) => row.n), unread };
}

test("W1-T18844 criterion 1: archives merged into one during a read are read from the merged file, each row once", async (t) => {
  const { stateDir, compact } = corpus(t);
  const { ns, unread } = await readWhile(stateDir, () => compact(NAMES.slice(1), MERGED));
  assert.equal(readdirSync(stateDir).filter((name) => name.endsWith(".gz")).length, 2, "fixture: three archives became one during the read");
  assert.deepEqual(unread, [], "no archive is reported as unread");
  assert.deepEqual(ns, [0, 1, 2, 3, 9], "every row is there once");
});

test("W1-T18844 criterion 2: a broken archive is reported once when others were merged away during the read", async (t) => {
  const { stateDir, compact } = corpus(t);
  const broken = join(stateDir, NAMES[1]!);
  writeFileSync(broken, "not a gzip file");
  const { ns, unread } = await readWhile(stateDir, () => compact(NAMES.slice(2), MERGED));
  assert.deepEqual(unread, [broken]);
  assert.deepEqual(ns, [0, 2, 3, 9], "and every readable row is there once");
});

test("W1-T18844 criterion 3: invariant:a-broken-archive-is-still-reported", async (t) => {
  const { stateDir } = corpus(t);
  const broken = join(stateDir, NAMES[1]!);
  writeFileSync(broken, "not a gzip file");
  assert.deepEqual((await readWhile(stateDir, () => undefined)).unread, [broken], "a file that is still listed is reported once");
  await assert.rejects(recordRoutingPolicyEstimates({ stateDir, today: "2026-12-22" }), /routing policy ledger unreadable: .*03-15-57/);
});
