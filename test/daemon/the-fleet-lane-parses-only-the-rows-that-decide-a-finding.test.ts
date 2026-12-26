import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { triageFleetLane, writeClassificationSnapshot, type FleetLaneDeps } from "#src/lib/fleet-lane.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// Synthetic chronology only: the lane is given this clock and no row is compared with the wall clock.
const NOW = Date.UTC(2026, 11, 11, 20, 30);
const at = (seconds: number): string => new Date(NOW - 3_600_000 + seconds * 1000).toISOString();
// One subject: the lane merges every finding it holds open into the first one, so its merges name what the ledger left open.
const [OPEN, RATIFIED, DECLINED, RESTORED] = ["open", "ratified", "declined", "restored"].map((what) => `codeql-quality:${what}:src/lib/one.ts`) as [string, string, string, string];
const IDS = [OPEN, RATIFIED, DECLINED, RESTORED];

function lane(t: TestContext): FleetLaneDeps {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}lane-verdicts-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const ledger = writeLedger([
    ...Array.from({ length: 40 }, (_, i) => ({ ts: at(i), run_id: `noise-${i}`, step: "daemon.tick", note: "the fleet lane needs none of this" })),
    { ts: at(50), run_id: "a", step: "ratify.approved", task_id: RATIFIED },
    { ts: at(51), run_id: "b", step: "panel.proposal_declined", task_id: DECLINED, reason: "not needed" },
    { ts: at(52), run_id: "c", step: "panel.proposal_declined", task_id: RESTORED, reason: "not needed" },
    { ts: at(53), run_id: "d", step: "panel.proposal_restored", task_id: RESTORED },
  ], { dir: stateDir });
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: IDS.map((id) => ({ id, summary: `the finding ${id}`, evidenceAnchors: [] })) }));
  writeFileSync(join(stateDir, "inbox-drafts.json"), JSON.stringify({}));
  writeClassificationSnapshot(stateDir, IDS.map((proposalId) => ({ proposalId, state: "not_ready", displayOwner: "fleet" })), fixedClock(NOW - 60_000));
  return { stateDir, ledgerPath: ledger.path, mergedLastDay: () => 5, approve: () => {}, handoffInFlight: () => false,
    isPidAlive: () => false, originMainSha: () => "5a6e7567a0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5", clock: fixedClock(NOW) };
}

test("the fleet lane parses only the live ledger rows that decide a finding", (t) => {
  const deps = lane(t);
  const parsed: string[] = [];
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (text: string, ...rest: []) => { parsed.push(text); return parse(text, ...rest); });
  const pass = triageFleetLane(deps);
  assert.deepEqual(pass.merged, [RESTORED], "a ratified or declined finding is held, and a restored one is open again");
  assert.deepEqual(parsed.filter((text) => text.includes("daemon.tick")), [], "no other row is parsed");
  assert.ok(parsed.some((text) => text.includes("ratify.approved")), "positive control: a deciding row is parsed");
});
