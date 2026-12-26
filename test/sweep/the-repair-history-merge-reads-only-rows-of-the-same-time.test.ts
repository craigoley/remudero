/**
 * W1-T19042: a sweep pass merges the kept repair history with its own snapshot of the live log, and drops a snapshot row the
 * history already holds. It wrote out all 90,000 kept rows to find those, 121 MiB of text each time. Equal rows carry the
 * same time, so only kept rows of a snapshot row's time are written out now. The merged history stays the same.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergePriorRoundHistory } from "#src/lib/sweep.js";

type Row = Record<string, unknown>;

/** The merge as it was: every kept row is written out. */
function mergeByWritingAll(union: readonly Row[], snapshot: readonly Row[]): Row[] {
  const seen = new Set(union.map((row) => JSON.stringify(row)));
  const extra = snapshot.filter((row) => !seen.has(JSON.stringify(row)));
  const time = (row: Row): number => (typeof row.ts === "string" ? Date.parse(row.ts) : NaN);
  const merged: Row[] = [];
  let i = 0, j = 0;
  while (i < union.length || j < extra.length) {
    const takeExtra = i >= union.length || (j < extra.length && time(extra[j]!) < time(union[i]!));
    merged.push(takeExtra ? extra[j++]! : union[i++]!);
  }
  return merged;
}

const at = (second: number): string => new Date(Date.UTC(2026, 11, 1, 0, 0, second)).toISOString();
const row = (ts: unknown, id: string, more: Row = {}): Row => ({ step: "fix.done", ...(ts === undefined ? {} : { ts }), id, ...more });
/** A copy, as a second read of the same log line gives it. */
const copy = (value: Row): Row => JSON.parse(JSON.stringify(value)) as Row;

/** The rows, counting each time one of them is written out as text. */
function counting(rows: readonly Row[]): { rows: Row[]; written(): number } {
  let written = 0;
  return { written: () => written, rows: rows.map((value) => Object.defineProperty({ ...value }, "toJSON",
    { enumerable: false, value(this: Row) { written++; return { ...this }; } })) };
}

test("W1-T19042 criterion 1: the merged history is the same as when every kept row was written out, for a part of the writing", () => {
  const kept = [row(at(1), "a"), row(at(2), "b"), row(at(2), "c"), row(at(2), "b"), row(undefined, "undated"), row(null, "null"),
    row(7, "number"), row({ at: 1 }, "object"), row("not a date", "unreadable"), row(at(5), "d", { reason: "計画" }), row(at(9), "e")];
  const cases: Array<[string, Row[], Row[]]> = [
    ["rows with no time or an unreadable one, held already", kept, kept.slice(4, 9).map(copy)],
    ["rows with no time that are new", kept, [row(undefined, "other"), row(null, "other"), row(7, "other"), row({ at: 2 }, "object")]],
    ["several rows of one time, held and new", kept, [row(at(2), "c"), row(at(2), "new"), row(at(2), "b"), row(at(2), "new")]],
    ["a row that the history holds twice", kept, [row(at(2), "b"), row(at(2), "b")]],
    ["the same time and another text", kept, [row(at(5), "d", { reason: "計画 " }), row(at(5), "d")]],
    ["the same instant written another way", kept, [row("2026-12-01T00:00:01Z", "a")]],
    ["older, between and newer rows", kept, [row(at(0), "older"), row(at(4), "between"), row(at(12), "newer")]],
    ["nothing kept", [], [row(at(1), "a"), row(undefined, "b")]],
    ["nothing new", kept, []],
  ];
  for (const [name, union, snapshot] of cases) {
    const { rows, written } = counting(union);
    assert.deepEqual(mergePriorRoundHistory(rows, snapshot), mergeByWritingAll(union, snapshot), name);
    const dated = (value: Row) => typeof value.ts === "string" ? value.ts : undefined;
    assert.equal(written(), union.filter((held) => snapshot.some((value) => dated(value) === dated(held))).length, `${name}: rows written out`);
  }
  assert.deepEqual(mergePriorRoundHistory(kept, kept.map(copy)), kept, "a snapshot the history holds in full adds nothing");
});

test("W1-T19042 criterion 2: a long history writes out only the rows of the snapshot's own times", () => {
  const { rows, written } = counting(Array.from({ length: 500 }, (_, i) => row(at(i), `kept ${i}`)));
  const merged = mergePriorRoundHistory(rows, [row(at(498), "kept 498"), row(at(499), "new")]);
  assert.deepEqual([merged.length, merged.at(-1)?.id, written()], [501, "new", 2]);
});
