/**
 * W1-T15921: on 2026-12-03 the Azure host's nightly state backups were about 90% proof-dependency-seeds (console 1.85 of
 * 2.11 GB, site 0.90 of 1.01 GB). Those are the reviewer's lockfile-keyed npm installs, primed again on a miss, so the
 * snapshot leaves them out and never reads them; the live seeds are untouched.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { snapshotState, STATE_BACKUP_EXCLUDED_RELPATHS } from "#src/lib/ledger.js";
import { REVIEWER_PROOF_SEED_STORE } from "#src/lib/review.js";

test("W1-T15921 criterion 1: a state snapshot leaves out the proof dependency seeds and keeps the ledger, the proposals and a prefix-sharing sibling", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-proof-seed-snapshot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const seed = join(state, REVIEWER_PROOF_SEED_STORE, "c".repeat(64), "node_modules", "dep");
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(join(seed, "index.js"), "module.exports = 1;\n");
  // a seed's .bin link may dangle while a prime is replacing it; the snapshot must never read it
  fs.symlinkSync("../missing/bin.js", join(state, REVIEWER_PROOF_SEED_STORE, "c".repeat(64), "node_modules", ".bin"));
  fs.writeFileSync(join(state, "ledger.ndjson"), '{"step":"run.start"}\n');
  fs.writeFileSync(join(state, "inbox-proposals.json"), '{"proposals":["P45"]}\n');
  fs.writeFileSync(join(state, `${REVIEWER_PROOF_SEED_STORE}-notes.json`), "{}\n");

  assert.ok(STATE_BACKUP_EXCLUDED_RELPATHS.has(REVIEWER_PROOF_SEED_STORE), "the excluded path is the reviewer's own seed store name");
  const snapshot = snapshotState(state, join(root, "backups"));
  assert.equal(snapshot.entries.some((rel) => rel.startsWith(`${REVIEWER_PROOF_SEED_STORE}/`)), false, snapshot.entries.join(", "));
  assert.equal(fs.existsSync(join(snapshot.archiveDir, REVIEWER_PROOF_SEED_STORE)), false);
  for (const rel of ["ledger.ndjson", "inbox-proposals.json", `${REVIEWER_PROOF_SEED_STORE}-notes.json`]) {
    assert.ok(snapshot.entries.includes(rel), `${rel} is kept`);
  }
  assert.ok(fs.existsSync(join(seed, "index.js")), "the live seed is untouched");
});
