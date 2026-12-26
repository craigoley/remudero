import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchBoardPrsRest, type RestPullRow } from "#src/lib/open-prs-rest.js";

/** W1-T16358: a cold closed walk with a wanted set stops at the page that settles the last wanted id. */

const PER_PAGE = 100;

function row(n: number, over: Partial<RestPullRow> = {}): RestPullRow {
  return {
    number: n,
    html_url: `https://github.com/o/r/pull/${n}`,
    state: "closed",
    merged_at: `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}Z`,
    updated_at: `2026-01-01T00:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}Z`,
    head: { ref: `b${n}` },
    body: "",
    auto_merge: null,
    title: `pr ${n}`,
    ...over,
  };
}

/** `pages` closed pages: three full ones then a short one when pages=4. Page p holds numbers (p-1)*100+1.. */
function history(pages: number, over: Record<number, Partial<RestPullRow>> = {}) {
  const calls: string[] = [];
  const fetch = (args: string[]): unknown => {
    const url = args[1]!;
    calls.push(url);
    if (url.includes("state=open")) return [];
    const page = Number(/&page=(\d+)/.exec(url)![1]);
    if (page > pages) return [];
    const size = page === pages ? 7 : PER_PAGE;
    return Array.from({ length: size }, (_, i) => {
      const n = (page - 1) * PER_PAGE + i + 1;
      return row(n, over[n]);
    });
  };
  return { fetch, calls, closedCalls: () => calls.filter((c) => c.includes("state=closed")).length };
}

test("W1-T16358 criterion 1: a cold closed walk stops at the page that settles its last wanted credit", () => {
  const h = history(4, { 5: { head: { ref: "run-W1-T1-123" } }, 150: { body: "x\nRemudero-Task: W1-T2\ny" } });
  const r = fetchBoardPrsRest("o", "r", h.fetch, undefined, "closed", new Set(["W1-T1", "W1-T2"]));
  assert.equal(h.closedCalls(), 2);
  assert.equal(r.calls, 2);
  assert.equal(r.rows.length, 200);
  assert.deepEqual([...(r.settledIds ?? [])].sort(), ["W1-T1", "W1-T2"]);
});

test("W1-T16358 criterion 2: an early-settled cold walk reports truncated and settledEarly", () => {
  const h = history(4, { 5: { head: { ref: "run-W1-T1-123" } } });
  const r = fetchBoardPrsRest("o", "r", h.fetch, undefined, "closed", new Set(["W1-T1"]));
  assert.equal(r.truncated, true);
  assert.equal(r.settledEarly, true);
  assert.equal(h.closedCalls(), 1);
});

test("W1-T16358 criterion 3: a wanted credit no merged pull request settles walks the whole history as before", () => {
  // An UNMERGED closed row carrying the trailer settles nothing.
  const h = history(4, { 5: { merged_at: null, body: "Remudero-Task: W1-T9" }, 6: { body: "see Remudero-Task: W1-T9 here" } });
  const r = fetchBoardPrsRest("o", "r", h.fetch, undefined, "closed", new Set(["W1-T9"]));
  assert.equal(h.closedCalls(), 4);
  assert.equal(r.truncated, false);
  assert.equal(r.settledEarly, undefined);
  assert.deepEqual(r.settledIds, []);
  assert.equal(r.rows.length, 307);
});

test("W1-T16358 criterion 4: an empty wanted set reads no closed page", () => {
  const h = history(4);
  const r = fetchBoardPrsRest("o", "r", h.fetch, undefined, "closed", new Set());
  assert.equal(h.closedCalls(), 0);
  assert.equal(r.calls, 0);
  assert.equal(r.truncated, true);
  assert.deepEqual(r.settledIds, []);
});

test("W1-T16358 criterion 5: a walk with no wanted set returns the same rows, calls and truncation as before", () => {
  const h = history(4, { 5: { head: { ref: "run-W1-T1-123" } } });
  const r = fetchBoardPrsRest("o", "r", h.fetch, undefined, "closed");
  assert.equal(h.closedCalls(), 4);
  assert.equal(r.calls, 4);
  assert.equal(r.mode, "full");
  assert.equal(r.truncated, false);
  assert.equal(r.rows.length, 307);
  assert.equal("settledIds" in r, false);
  assert.equal("settledEarly" in r, false);
});

test("W1-T16358 criterion 6: an early-settled walk leaves an unreached wanted id out of settledIds", () => {
  // W1-T1 settles on page 1; W1-T3 would settle only on page 3, past the stop... so wanting both walks on to page 3.
  const h = history(4, { 5: { head: { ref: "run-W1-T1-123" } }, 250: { head: { ref: "run-W1-T3-9" } } });
  const both = fetchBoardPrsRest("o", "r", h.fetch, undefined, "closed", new Set(["W1-T1", "W1-T3"]));
  assert.equal(h.closedCalls(), 3);
  assert.deepEqual([...(both.settledIds ?? [])].sort(), ["W1-T1", "W1-T3"]);
  // Early stop after page 1 for W1-T1 alone: a wanted id settled only later is never reported settled.
  const h2 = history(4, { 5: { head: { ref: "run-W1-T1-123" } }, 250: { head: { ref: "run-W1-T3-9" } } });
  const one = fetchBoardPrsRest("o", "r", h2.fetch, undefined, "closed", new Set(["W1-T1"]));
  assert.equal(one.settledEarly, true);
  assert.equal(one.settledIds?.includes("W1-T3"), false);
  assert.deepEqual(one.settledIds, ["W1-T1"]);
});
