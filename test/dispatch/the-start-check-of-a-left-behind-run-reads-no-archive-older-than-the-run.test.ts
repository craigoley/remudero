import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { bootSweepDispatchClaimsAsync, readRunLedgerState, type ClaimAnchorIdentity, type DispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { realLedgerFs } from "#src/lib/ledger-union.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { anchorMessage, DEAD_PID, fakeReserver, FIXED_HOST_PROBE, LOCAL, MINT_ISO, NAMESPACE_BOOT_ISO, orphanRunRows, RUN_ID, TASK } from "#test/helpers/restart-orphan.js";

const anchor: ClaimAnchorIdentity = { pid: DEAD_PID, host: LOCAL, mintedAtMs: Date.parse(MINT_ISO), mintedAtIso: MINT_ISO };
// The run began at 1999-12-31T23:59:59.000Z.
const older = ["ledger.1999-12-30T00-00-00-000Z.ndjson.gz", "ledger.1999-12-31T23-59-58-999Z.ndjson"];
const sinceStart = "ledger.1999-12-31T23-59-59-000Z.ndjson.gz";
const jsonl = (rows: Array<Record<string, unknown>>): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function history(t: TestContext, runId = RUN_ID): string {
  const dir = makeTempDir("orphan-read");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [start, ...later] = orphanRunRows(TASK, runId);
  const unrelated = jsonl([{ ts: "1999-12-30T00:00:00.000Z", run_id: "W1-T1-1", step: "run.start" }]);
  writeFileSync(join(dir, older[0]!), gzipSync(unrelated));
  writeFileSync(join(dir, older[1]!), unrelated);
  writeFileSync(join(dir, sinceStart), gzipSync(jsonl([start!])));
  writeFileSync(join(dir, "ledger.ndjson"), jsonl(later));
  return dir;
}

function filesRead(dir: string, runId: string): { read: string[]; state: ReturnType<typeof readRunLedgerState> } {
  const read: string[] = [];
  const state = readRunLedgerState(dir, runId, anchor, { ...realLedgerFs, readFileSync: (path) => { read.push(basename(path)); return readFileSync(path); } });
  return { read, state };
}

test("the start check of a left-behind run reads only the archives cut since the run began", (t) => {
  const { read, state } = filesRead(history(t), RUN_ID);
  assert.deepEqual(read, [sinceStart, "ledger.ndjson"]);
  assert.deepEqual(state, { started: true, verdict: false }, "the run's start, in the first archive cut after it, is still found");
});

test("a run id that carries no time still reads every archive", (t) => {
  const runId = `${TASK}-20`;
  const { read, state } = filesRead(history(t, runId), runId);
  assert.deepEqual(read, [...older, sinceStart, "ledger.ndjson"]);
  assert.deepEqual(state, { started: true, verdict: false });
});

test("a damaged archive from before a left-behind run does not keep its run from ending at the start", async (t) => {
  const dir = history(t);
  writeFileSync(join(dir, older[0]!), "not gzip");
  const rows: Array<Record<string, unknown>> = [];
  await bootSweepDispatchClaimsAsync(fakeReserver({ [TASK]: anchorMessage(DEAD_PID, LOCAL, MINT_ISO) }) as unknown as DispatchClaimReserverAsync, {
    hostProbe: FIXED_HOST_PROBE, lockHeldSinceMs: Date.parse(NAMESPACE_BOOT_ISO), lockHeldSinceIso: NAMESPACE_BOOT_ISO, stateDir: dir,
    log: (step, fields) => rows.push({ step, ...fields }),
  });
  const verdicts = rows.filter((row) => row.step === "verdict");
  assert.deepEqual(verdicts.map((row) => [row.run_id, row.verdict]), [[RUN_ID, "handed_off"]]);
});
