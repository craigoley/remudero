/**
 * W1-T20688 — ROWS OF A SLOW STEP THAT NAMES NO PULL REQUEST LEAVE THE LIVE LOG AFTER THREE DAYS.
 *
 * OBSERVED 2027-01-01 on core: 5.8 of the 14.1 MB a rotation carried named no pull request, so no merge could end them, and
 * steps written about 14 times a day were still filling up to the newest-200 cap. Their live readers look at the newest row or
 * the last day; whoever reads further back reads the archives.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import * as carry from "#src/lib/ledger-carry.js";
import * as ledger from "#src/lib/ledger.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const row = (step: string, hoursAgo: number, extra: Row = {}): Row => ({ step, ts: new Date(NOW - hoursAgo * 3_600_000).toISOString(), ...extra });
const kept = (rows: Row[]): Row[] => carry.pruneCarriedRows(rows.map((json) => ({ step: json.step as string, json })), NOW).map(({ json }) => json!);

test("W1-T20688: rows of a listed step leave after three days and the step's newest row stays", () => {
  assert.ok(carry.AGE_ENDED_STEPS.size > 0, "control: the list names steps");
  for (const [step, reader] of carry.AGE_ENDED_STEPS) {
    const rows = [row(step, 100), row(step, 73), row(step, 71), row(step, 1)];
    assert.deepEqual(kept(rows), rows.slice(2), step);
    assert.deepEqual(kept(rows.slice(0, 2)), [rows[1]], `${step}: the newest row stays however old it is`);
    assert.equal(ledger.retainedStepEnd(step), "age", step);
    assert.ok(reader.length > 20, `${step} names its reader`);
  }
});

test("W1-T20688: invariant: rows that a gate, a stop or a spending cap reads stay whatever their age", () => {
  const rows = [
    row("automerge.hold_engaged", 900, { pr_number: 7 }), row("auto_triage.fired", 900), row("pr.open_refused", 900, { task_id: "W1-T1" }),
    row("cost.anomaly", 900), row("daemon.restart_cycle", 900), row("daemon.clean_exit.observed", 900), row("approve.error", 900),
    row("verify_human.judged", 900, { task_id: "W1-T1" }), row("redesign.judged", 900, { task_id: "W1-T1" }),
  ];
  const newer = rows.map((old) => ({ ...old, ts: new Date(NOW).toISOString() }));
  assert.deepEqual(kept([...rows, ...newer]), [...rows, ...newer]);
});

test("W1-T20688: invariant: a row with no readable time stays", () => {
  const rows = [{ step: "daemon.summary", ts: "torn" }, row("daemon.summary", 1)];
  assert.deepEqual(kept(rows), rows);
});
