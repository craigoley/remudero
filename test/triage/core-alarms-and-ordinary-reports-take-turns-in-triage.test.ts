import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as triage from "#src/lib/auto-triage.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const AT = new Date("2026-12-31T19:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const alarm = (n: number) => `incident-a${n}`;
const report = (n: number) => `incident-b${n}`;
const upTo = (count: number, id: (n: number) => string) => Array.from({ length: count }, (_, n) => id(n));

function withRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}alarm-turns-`));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T20429: three alarms filed after 27 ordinary reports take the first, third and fifth turn", () => {
  const alarms = upTo(3, alarm), reports = upTo(27, report);
  const order = triage.orderFeedbackByClass([...reports, ...alarms], new Set(alarms));
  assert.deepEqual(order.slice(0, 7), [alarm(0), report(0), alarm(1), report(1), alarm(2), report(2), report(3)]);
});

test("W1-T20429: while alarms keep coming, every second incident taken is still an ordinary report", () => {
  let reports = upTo(4, report), next = 0, reportFirst = false;
  const taken: string[] = [];
  while (reports.length > 0) {
    const alarms = [alarm(next), alarm(next + 1)];
    const first = triage.orderFeedbackByClass([...reports, ...alarms], new Set(alarms), reportFirst)[0]!;
    taken.push(first);
    reportFirst = alarms.includes(first);
    if (reportFirst) next++;
    else reports = reports.filter((id) => id !== first);
  }
  assert.deepEqual(taken, [alarm(0), report(0), alarm(1), report(1), alarm(2), report(2), alarm(3), report(3)]);
});

test("W1-T20429: the turns drop, add and repeat no entry, and operator feedback stays ahead of every incident", () => {
  const alarms = upTo(2, alarm);
  const given = ["review-follow-up-x-pr1-c1", ...upTo(3, report), ...alarms, "fb-1797000000000-abcdef"];
  const order = triage.orderFeedbackByClass(given, new Set(alarms), true);
  assert.deepEqual([...order].sort(), [...given].sort());
  assert.equal(order[0], "fb-1797000000000-abcdef");
  assert.equal(order.at(-1), "review-follow-up-x-pr1-c1");
});

test("W1-T20429: the marker remembers that an alarm had the last turn until an ordinary report has one", () => {
  withRoot((root) => {
    const path = triage.autoTriageMarkerPath(root);
    const had = () => triage.alarmHadLastTurn(triage.readAutoTriageMarker(path));
    assert.equal(had(), false, "no marker yet");
    triage.recordAutoTriageFire(path, AT, DAY, true);
    assert.equal(had(), true);
    triage.recordAutoTriageFire(path, AT, DAY);
    assert.equal(had(), true, "an operator's entry takes no incident turn");
    triage.recordFollowUpBatch(path, AT);
    assert.equal(had(), true, "nor does the weekly batch");
    triage.recordAutoTriageFire(path, AT, DAY, false);
    assert.equal(had(), false);
    writeFileSync(path, "{broken");
    assert.equal(had(), false, "a corrupt marker names no turn");
  });
});
