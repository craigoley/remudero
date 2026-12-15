/**
 * W1-T16981 — a flow snapshot history never lands in the filesystem root.
 *
 * Sweep tests hand the pass a sentinel ledger path of "/unused". The history path is the ledger's directory plus
 * flow-snapshot-history.json, so it became "/flow-snapshot-history.json", and the W1-T15659 guard (write only where the
 * ledger's directory exists) let it through because "/" always exists. As root (cloud sessions) the write landed and the
 * pass appended a flow.snapshot row its pinned rows did not expect; as any other user the write failed with EACCES.
 * A ledger at the filesystem root has no state directory, so nothing is published, whoever runs it.
 */
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { publishFlowSnapshot } from "#src/lib/flow-snapshot.js";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const ROOT_HISTORY = "/flow-snapshot-history.json";

const instance = () => ({ name: "core", hostUnique: true });
const missing = () => { throw Object.assign(new Error("no history yet"), { code: "ENOENT" }); };
const mtimeOf = (path: string) => { try { return statSync(path).mtimeMs; } catch { return "absent"; } };

test("W1-T16981 criterion 1: a ledger at the filesystem root publishes nothing and never writes beside it", () => {
  for (const ledgerPath of ["/unused", "/ledger.ndjson"]) {
    const written: string[] = [];
    const logged: Array<Record<string, unknown>> = [];
    const snap = publishFlowSnapshot([], [], ledgerPath, {
      instance, clock: fixedClock(NOW), read: missing,
      write: (path) => { written.push(path); },
      log: (event) => { logged.push(event); },
    });
    assert.equal(snap, undefined, `${ledgerPath}: no snapshot is published for a ledger with no state directory`);
    assert.deepEqual(written, [], `${ledgerPath}: no history and no snapshot file is written`);
    assert.deepEqual(logged.map((event) => event.event), ["flow.snapshot_error"], `${ledgerPath}: one diagnostic`);
    assert.match(String(logged[0]?.reason), /filesystem root/, `${ledgerPath}: the diagnostic names the cause`);
  }
});

test("W1-T16981 criterion 1: the real default writer leaves the filesystem root untouched", (t) => {
  const before = mtimeOf(ROOT_HISTORY);
  const snap = publishFlowSnapshot([], [], "/unused", {
    instance, clock: fixedClock(NOW), location: () => { throw new Error("the snapshot directory is never reached"); },
    log: () => {},
  });
  assert.equal(snap, undefined);
  assert.equal(mtimeOf(ROOT_HISTORY), before, "the root history file is neither created nor rewritten");
  if (before !== "absent") t.diagnostic(`${ROOT_HISTORY} predates this run (a root-run origin/main suite wrote it)`);
});

test("W1-T16981: an explicit history path is the caller's choice and still writes", () => {
  const written: string[] = [];
  const snap = publishFlowSnapshot([], [], "/unused", {
    instance, clock: fixedClock(NOW), read: missing, historyPath: "/chosen/flow-snapshot-history.json",
    location: () => ({ dir: "/slot", scope: "local" as const }),
    write: (path) => { written.push(path); },
  });
  assert.ok(snap !== undefined, "a named history home publishes");
  assert.deepEqual(written, ["/chosen/flow-snapshot-history.json", "/slot/flow-snapshot/core.json"]);
});
