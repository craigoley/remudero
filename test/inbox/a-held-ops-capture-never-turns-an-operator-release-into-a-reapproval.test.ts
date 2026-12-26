import assert from "node:assert/strict";
import { test } from "node:test";
import "#src/lib/live-analytics-snapshot-cache.js";
import { runDaemon, type OpsTaskDispatchRead } from "#src/lib/daemon.js";
import { operatorReleasePin } from "#src/lib/operator-release.js";
import { mergePlanBlobs, RELEASE_LEDGER_STEP, type Plan } from "#src/lib/plan.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const OPS = "OPS-T1", FIRST = "PUBLIC-T1", SIBLING = "PUBLIC-T2", NEXT = "PUBLIC-T3";
type Row = { step: string; data: Record<string, unknown> };

function plans() {
  const load = (records: unknown[]): Plan => mergePlanBlobs([{ label: "fixture", text: JSON.stringify(records) }], {},
    { dependencyMode: "preserve-external" });
  const task = (id: string, priority: number) => ({ id, title: id, repo: "remudero", type: "implement",
    verify: "auto", depends_on: [], priority, files: [`src/${id}.ts`] });
  const primary = load([task(FIRST, 1), task(SIBLING, 2), { ...task(NEXT, 3), verify: "human" }]);
  const secondary = load([{ ...task(OPS, 0), verify: "human", depends_on: [FIRST] }]);
  return { primary, secondary };
}

// A completed capture precedes a held tick. Its public worker finishes while a sibling
// still runs; a recovered catalog can then offer the released ops task to that lane.
async function dispatch(warm: boolean, recover: boolean, durable = false) {
  const { primary, secondary } = plans();
  const pins = new Map([OPS, NEXT].map(id => [id, { pin: operatorReleasePin((id === OPS ? secondary : primary).byId.get(id)!) }]));
  const receipts = [...pins].map(([task_id, { pin }]) =>
    JSON.stringify({ step: RELEASE_LEDGER_STEP, task_id, release_pin: pin, author_class: "operator" }));
  const rows: Row[] = [], ran: string[] = [];
  const selections: Array<{ phase: string; ids: string[] }> = [];
  const merged = new Set<string>();
  let phase: "warm" | "held" | "recovered" = "warm", sleeps = 0, done = false;
  let finishSibling!: () => void;
  const sibling = new Promise<void>(resolve => { finishSibling = resolve; });
  const selected: OpsTaskDispatchRead = { outcome: "selected", publicCommit: "a".repeat(40),
    source: { outcome: "ok", plan: secondary, opsCommit: "b".repeat(40), identityDigest: "c".repeat(64) } };
  const summary = await runDaemon(primary, {
    ...hostIndependentDaemonDeps(),
    targetRepo: "remudero",
    readOpsTaskDispatch: () => phase === "recovered" || (warm && phase === "warm")
      ? selected : { outcome: "unavailable", reason: "selection_unreadable" },
    readLedgerLines: () => durable ? [] : receipts,
    readDurableReleases: () => durable ? pins : new Map(),
    refreshMerged: () => id => merged.has(id),
    isOpenPr: () => phase === "warm" ? 1 : undefined,
    buildDispatchValueContext: plan => {
      selections.push({ phase, ids: plan.tasks.map(task => task.id) });
      return undefined;
    },
    runOne: async id => {
      ran.push(id);
      if (id === SIBLING) await sibling;
      merged.add(id);
      if (id === FIRST) {
        if (recover) phase = "recovered";
      } else if (id !== SIBLING) finishSibling();
      if (id === NEXT) done = true;
      return { taskId: id, runId: id, merged: true, costUsd: 0, verdict: "merged" };
    },
    checkPause: () => undefined,
    checkStop: () => done || sleeps > 3 ? "fixture complete" : undefined,
    sleep: async () => { sleeps++; if (phase === "warm") phase = "held"; },
    log: (step, data = {}) => { rows.push({ step, data }); },
  }, { max: 4, laneCount: 2 });
  return { ran, rows, selections, summary };
}

test("W1-T14930 criterion 1: a held tick keeps the matching ops release for a recovered lane refill", async () => {
  for (const durable of [false, true]) {
    const result = await dispatch(true, true, durable);
    assert.ok(result.rows.some(row => row.step === "dispatch.ops_catalog_held"), "the second tick held its capture");
    assert.ok(result.ran.includes(OPS), "the held tick's release set admits the matching ops contract on refill");
    assert.ok(result.rows.some(row => row.step === "dispatch.lane_refilled" && row.data.next_task === OPS));
    assert.deepEqual(result.rows.filter(row => row.step === "dispatch.released_filtered" && row.data.set_aside), []);
  }
});

test("W1-T14930 criterion 2: release memory leaves tick and refill selection public while held and preserves cold resolution", async () => {
  const recovered = await dispatch(true, true);
  assert.ok(recovered.ran.includes(OPS), "control: the held tick actually retained its composed release authority");
  const held = await dispatch(true, false);
  assert.deepEqual(held.ran, [FIRST, SIBLING, NEXT]);
  assert.ok(held.rows.some(row => row.step === "dispatch.lane_refilled" && row.data.next_task === NEXT));
  const heldSelections = held.selections.filter(selection => selection.phase === "held");
  assert.ok(heldSelections.length >= 2, "both tick and refill consumed a plan during the hold");
  for (const selection of heldSelections) assert.deepEqual(selection.ids, [FIRST, SIBLING, NEXT]);
  assert.ok(held.rows.some(row => row.step === "daemon.idle_reasons"), "the filters were exercised");

  const cold = await dispatch(false, true);
  assert.deepEqual(cold.ran, [FIRST, SIBLING, NEXT], "without a prior composition the held tick grants no ops release");
  assert.ok(cold.rows.some(row => row.step === "dispatch.released_filtered" && row.data.task === OPS &&
    row.data.set_aside === "explicit operator reapproval required"), "cold resolution keeps the existing reapproval result");
});
