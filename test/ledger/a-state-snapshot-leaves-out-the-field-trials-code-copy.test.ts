/**
 * On 2026-12-30 the nightly backup of core's state failed on `state/field-trials-code/node_modules`. A Field Trials pass
 * clones the installation there for its own run. The clone's node_modules link points into the installation, which the
 * backup container does not mount, so the link points nowhere there for as long as the pass runs. The pass makes the
 * clone anew each time, so the backup leaves it out.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { snapshotState } from "#src/lib/ledger.js";

function fixture(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-field-trials-copy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  fs.mkdirSync(join(state, "field-trials"), { recursive: true });
  fs.writeFileSync(join(state, "ledger.ndjson"), '{"step":"run.start"}\n');
  fs.writeFileSync(join(state, "field-trials", "case-files-latest.json"), "{}\n");
  fs.writeFileSync(join(state, "field-trials-code-notes.json"), "{}\n");
  return { state, backups: join(root, "backups") };
}

test("a state snapshot leaves out the code copy of a running field-trials pass, whose link points nowhere", (t) => {
  const { state, backups } = fixture(t);
  fs.mkdirSync(join(state, "field-trials-code", "src"), { recursive: true });
  fs.writeFileSync(join(state, "field-trials-code", "src", "a.ts"), "export {};\n");
  fs.symlinkSync("/not-mounted/daemon-install/node_modules", join(state, "field-trials-code", "node_modules"));
  const snapshot = snapshotState(state, backups);
  assert.deepEqual(snapshot.entries, ["field-trials-code-notes.json", "field-trials/case-files-latest.json", "ledger.ndjson"]);
  assert.deepEqual(snapshot.vanished, [], "nothing was lost on the way");
});

test("a link that points nowhere anywhere else in the state still fails the snapshot, and nothing is published", (t) => {
  const { state, backups } = fixture(t);
  fs.symlinkSync("/not-mounted/daemon-install/node_modules", join(state, "field-trials", "node_modules"));
  assert.throws(() => snapshotState(state, backups), /ENOENT.*field-trials\/node_modules/);
  assert.deepEqual(fs.readdirSync(backups), []);
});
