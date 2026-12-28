import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixLineageSource, type FieldTrialsConsent } from "#src/lib/field-trials-flow.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const consent: FieldTrialsConsent = { version: "field-trials-consent-v1", repos: [
  { repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-core" }] };
const at = "2026-12-20T12:00:00.000Z";
const cases = Array.from({ length: 12 }, (_, i) => [
  { step: "fix.lineage_replay", ts: at, arm: "A", case_key: `case-${i}`, run_id: "replay", fixer_model: "claude-sonnet-5-5", shadow_verdict: "pass",
    skipped_reason: null, regressed_criteria: [], tokens: { input: 100 }, wall_ms: 60_000 },
  { step: "fix.lineage_replay.case", ts: at, case_key: `case-${i}`, run_id: "replay" }]).flat();
const others = Array.from({ length: 40 }, (_, i) => ({ step: "worker.attempt", ts: at, run_id: `run-${i}`, task_id: "task" }));

test("W1-T19658 criterion 1: the pass reads only the fix replay's own rows from core's ledger", async (t) => {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-12-20T13:00:00.000Z", rows: [...others, ...cases], gz: true }] });
  const { derivation } = await fixLineageSource({ sources: [{ label: "core", repo: "craigoley/remudero", dir: ledger.dir }], consent });
  assert.equal(derivation.state, "derived");
  assert.deepEqual("input" in derivation && derivation.input.rows.map((row) => [row.arm, row.cases]), [["fresh", 12]]);
  // The reader keeps the lines it took from each archive, so what it took is there to see.
  const kept = join(ledger.dir, "cache", "rotation-digests", "fix-lineage-rows");
  const [file] = readdirSync(kept);
  const lines = (JSON.parse(readFileSync(join(kept, file!), "utf8")) as { lines: string[] }).lines;
  assert.deepEqual([...new Set(lines.map((line) => (JSON.parse(line) as { step: string }).step))].sort(), ["fix.lineage_replay", "fix.lineage_replay.case"]);
  assert.equal(lines.length, cases.length);
});

test("W1-T19658 criterion 1: the reader is asked for the replay's two steps and for nothing without a grant", async () => {
  const asked: string[][] = [];
  const readRows = async (_dir: string, steps: readonly string[]) => { asked.push([...steps]); return cases; };
  const sources = [{ label: "core", repo: "craigoley/remudero", dir: "/no-such-ledger" }];
  assert.equal((await fixLineageSource({ sources, consent, readRows })).derivation.state, "derived");
  assert.deepEqual((await fixLineageSource({ sources, consent: { ...consent, repos: [] }, readRows })).derivation,
    { state: "withheld", reason: "no-consented-core-ledger" });
  assert.deepEqual(asked, [["fix.lineage_replay", "fix.lineage_replay.case"]]);
});
