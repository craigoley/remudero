import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { evaluateIncidentInvariants, type IncidentInvariantRow } from "#src/lib/incident-invariants.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { startIncidentInvariantsMonitor } from "#src/lib/serve.js";
import type { SwapProbeRow } from "#src/lib/serve-swap-probe.js";
import { admitTemplatedEvents, incidentEventFromLedgerRow } from "#src/lib/sre-lane.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.UTC(2026, 11, 30, 15);
const SHA = "abcdef0";
const OTHER_SHA = "7654321";
const RULE = "serve-swap-probe";
const at = (ms: number) => new Date(ms).toISOString();

function probe(views: SwapProbeRow["views"], probeFailed?: string): SwapProbeRow {
  return {
    run_id: "serve", task_id: "", step: "serve.swap_probe",
    trigger: "handoff", generation: 2, sha: SHA, ms: 9, views,
    ...(probeFailed === undefined ? {} : { probe_failed: probeFailed }),
  };
}

const findings = (rows: readonly IncidentInvariantRow[], nowMs = NOW) =>
  evaluateIncidentInvariants(rows, nowMs).filter((finding) => finding.ruleId === RULE);

test("W1-T13892 criterion 1: a swap without its own probe fires after 60 s and names the swap", () => {
  const ts = at(NOW - 60_001);
  const swaps = [
    { step: "serve.handoff_done", fromSha: OTHER_SHA, toSha: SHA, ts },
    { step: "serve.supervisor_ready", sha: SHA, ts },
    { step: "serve.generation_crashed", sha: SHA, toSha: SHA, ts },
    { step: "serve.handoff_rolled_back", sha: OTHER_SHA, toSha: SHA, ts },
  ];
  for (const swap of swaps) {
    assert.deepEqual(findings([swap], NOW - 1), [], "the probe still has its full 60 seconds");
    assert.deepEqual(findings([swap]), [{
      ruleId: RULE, message: `no swap probe within 60 s of ${swap.step} ${SHA} at ${ts}`,
      longMs: 180 * 60_000, shortMs: 15 * 60_000,
    }]);
  }

  const clean = probe({ board: { key: "", status: 200, code: "ok", stale: false } });
  const swap = swaps[0]!;
  const beforeSwap = { ...clean, ts: at(NOW - 60_002) };
  const wrongSha = { ...clean, sha: OTHER_SHA, ts: at(NOW) };
  const missing = `no swap probe within 60 s of ${swap.step} ${SHA} at ${ts}`;
  assert.deepEqual(findings([beforeSwap, swap, wrongSha]).map((finding) => finding.message), [missing],
    "an earlier probe or another SHA cannot answer this swap");
  assert.deepEqual(findings([swap, { ...clean, ts }, wrongSha]), [],
    "a probe at the swap's timestamp counts even with a newer probe for another SHA");
  const newerSwap = { ...swap, toSha: OTHER_SHA, ts: at(NOW - 1) };
  assert.deepEqual(findings([newerSwap, swap]), [], "only the newest swap is checked");
  assert.deepEqual(findings([]), []);
});

test("W1-T13892 criterion 2: the latest failed probe names its trigger, SHA, probe error and failing views", () => {
  const probeFailed = { ...probe({}, "timeout after 10000 ms"), ts: at(NOW - 2_000) };
  assert.equal(findings([probeFailed])[0]?.message, `handoff ${SHA} probe_failed=timeout after 10000 ms`);

  const badViews = {
    board: { key: "", status: 503, code: "internal_error", stale: false },
    tasks: { key: "", status: 404, code: "view_not_ready", stale: true },
    runs: { key: null, code: "no_key" },
    health: { key: "", status: 200, code: "ok", stale: true },
  };
  const bad = { ...probe(badViews), ts: at(NOW - 1_000) };
  const oldSwap = { step: "serve.supervisor_ready", sha: OTHER_SHA, ts: at(NOW - 16 * 60_000) };
  assert.deepEqual(findings([oldSwap, bad, probeFailed]).map((finding) => finding.message), [
    `handoff ${SHA} views: board=503 internal_error, tasks=404 view_not_ready`,
  ]);
  const both = { ...bad, probe_failed: "threw: read aborted" };
  assert.equal(findings([both, probeFailed])[0]?.message,
    `handoff ${SHA} probe_failed=threw: read aborted; views: board=503 internal_error, tasks=404 view_not_ready`);
});

test("W1-T13892 criterion 3: serve's next clean probe clears the firing, including stale and no-key answers", (t) => {
  const { dir } = ownedFixtureDir(t, "serve-swap-invariant");
  const path = join(dir, "ledger.ndjson");
  const written: LedgerLine[] = [];
  let nowMs = NOW;
  let tick: (() => void) | undefined;
  const stop = startIncidentInvariantsMonitor(path, {
    clock: { now: () => nowMs, date: () => new Date(nowMs), iso: () => at(nowMs) },
    eventLoopLag: () => undefined,
    setInterval: ((cb: () => void) => {
      tick = cb;
      return { unref() {} };
    }) as typeof setInterval,
    clearInterval: () => {},
    writeLedger: (_path, line) => written.push({ ts: at(nowMs), ...line }),
  });
  t.after(stop);
  assert.ok(tick);

  const append = (line: LedgerLine, ms = nowMs) => appendLedger(path, line, { clock: fixedClock(ms) });
  append({ run_id: "SERVE-SUPERVISOR-1", task_id: "SERVE", step: "serve.handoff_done", fromSha: OTHER_SHA, toSha: SHA });
  nowMs += 60_000;
  tick();
  assert.equal(written.length, 0);
  nowMs += 1;
  tick();
  assert.equal(written.length, 1);
  assert.equal(written[0]?.step, "incident.event");
  assert.equal(written[0]?.name, RULE);
  assert.equal(written[0]?.template_id, "invariant.serve-swap-probe");
  assert.equal(written[0]?.message, `no swap probe within 60 s of serve.handoff_done ${SHA} at ${at(NOW)}`);
  assert.match(String(written[0]?.fingerprint), /^[0-9a-f]{64}$/);

  append(probe({ board: { key: "", status: 404, code: "view_not_ready", stale: false } }));
  tick();
  assert.equal(written.length, 2);
  assert.equal(written[1]?.fingerprint, written[0]?.fingerprint);
  assert.match(String(written[1]?.message), /board=404 view_not_ready/);
  const events = written.map((row) => {
    const event = incidentEventFromLedgerRow(row, "core");
    assert.ok(event);
    return event;
  });
  const admission = admitTemplatedEvents(events, { stateDir: dir, nowMs, log: () => {} });
  assert.equal(admission.events.length, 2);
  assert.equal(admission.admitted.size, 1);

  nowMs += 60_000;
  append(probe({
    board: { key: "", status: 200, code: "ok", stale: true },
    runs: { key: null, code: "no_key" },
  }));
  tick();
  assert.equal(written.length, 2, "the late, clean probe clears the missing and unhealthy readings");
});
