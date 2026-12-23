/**
 * W1-T18271: the trial results sent to the site come from a complete ledger read. The union reader skips a file it cannot
 * read; when that file holds the row that decided a trial, the page would say the trial is still collecting.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { modelTrialsSource, type FieldTrialsConsent } from "#src/lib/field-trials-flow.js";
import { readModelTrialRows } from "#src/lib/field-trials-model-trials.js";
import { openLedgerUnion } from "#src/lib/ledger-union.js";
import { evaluateModelTrial, MODEL_TRIAL_RESULT_STEP, type ModelTrial } from "#src/lib/model-trial.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const OF: ModelTrial = { id: "new-vs-old", capability: "frontier", startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old-1" }, candidate: { modelId: "claude-new-2" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 40, horizonHours: 48, stopOn: "2026-03-28" } };
const resultLine = (day: string, status: string): string => `${JSON.stringify({ ts: `${day}T06:00:00.000Z`, step: MODEL_TRIAL_RESULT_STEP,
  run_id: `MODEL-TRIAL-${OF.id}-${day}`, task_id: OF.id, ...evaluateModelTrial([], OF, Date.parse(`${day}T06:00:00.000Z`)), status })}\n`;

/** An older undecided row in the live file, and the deciding row in a rotation. */
function ledger(t: TestContext): { dir: string; rotation: string } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18271-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rotation = join(dir, "ledger.2026-03-09T07-00-00-000Z.ndjson.gz");
  writeFileSync(join(dir, "ledger.ndjson"), resultLine("2026-03-08", "running"));
  writeFileSync(rotation, gzipSync(resultLine("2026-03-09", "stopped-harm")));
  return { dir, rotation };
}

test("W1-T18271 criterion 1: a ledger file that cannot be read withholds the trials instead of publishing an older result", async (t) => {
  const { dir, rotation } = ledger(t);
  const consent = { version: "field-trials-consent-v1",
    repos: [{ repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: "owner-2026-02-27-craig-oley" }] } as FieldTrialsConsent;
  const pass = async () => (await modelTrialsSource({ sources: [{ label: "core", repo: "craigoley/remudero", dir }], consent, trials: () => [OF] })).derivation;

  const whole = await pass();
  assert.ok(whole.state === "derived");
  assert.equal(whole.input.trials[0]!.status, "stopped-harm");

  writeFileSync(rotation, "not a gzip file");
  assert.deepEqual(await pass(), { state: "withheld",
    reason: "trial-unreadable: ledger read incomplete: ledger.2026-03-09T07-00-00-000Z.ndjson.gz" });
});

test("W1-T18271 criterion 2: a read made incomplete by a moving file is made once more and then used", async (t) => {
  const { dir } = ledger(t);
  let reads = 0;
  const moving: typeof openLedgerUnion = async function* (stateDir, opts) {
    reads += 1;
    if (reads === 1) { opts?.onUnreadArchive?.("/state/ledger.moved.ndjson"); return; }
    yield* openLedgerUnion(stateDir, opts);
  };
  const rows = await readModelTrialRows(dir, moving);
  assert.deepEqual([reads, rows.map((row) => row.status).sort()], [2, ["running", "stopped-harm"]]);
});
