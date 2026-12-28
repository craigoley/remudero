/**
 * W1-T19693: the expiring-fixture census lists a pull request's own dates before the ones main already holds.
 *
 * Core #25008 was refused for one date of its own, listed after dates that main held and that expire sooner.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error The JavaScript census is outside the TypeScript project.
const { formatReport, isBlocked } = (await import("#scripts/expiring-fixture-census.mjs")) as {
  formatReport: (result: Record<string, unknown>) => string;
  isBlocked: (result: Record<string, unknown>) => boolean;
};

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-28T00:00:00Z");
const row = (file: string, daysLeft: number, inherited?: boolean) => ({
  file, line: 1, field: "updatedAt", stamp: "2026-12-20T00:00:00Z", threshold: "sweep.staleDays",
  daysLeft, expiresAt: NOW + daysLeft * DAY, ...(inherited === undefined ? {} : { inherited }),
});
const report = (reported: ReturnType<typeof row>[]) => formatReport({ population: 9, reported, exempt: [] });
const listed = (text: string) => [...text.matchAll(/^ {2}- (\S+):1 /gm)].map((match) => match[1]);

test("W1-T19693 criterion 1: a pull request's own dates are listed before the ones main already holds", () => {
  const rows = [row("main-soon", 2, true), row("own-late", 6, false), row("main-later", 5, true), row("own-early", 3, false)];
  const text = report(rows);
  assert.deepEqual(listed(text), ["own-early", "own-late", "main-soon", "main-later"], "each group keeps the soonest first");
  assert.deepEqual(rows.map((r) => r.file), ["main-soon", "own-late", "main-later", "own-early"], "the caller's rows keep their order");
});

test("W1-T19693 criterion 2: the line under the headline says how many dates are the pull request's own", () => {
  const lines = report([row("main-a", 2, true), row("own", 3, false), row("main-b", 4, true)]).split("\n");
  assert.equal(lines[0], "expiring-fixture-census: BLOCKED -- 3 fixture(s) CROSS their threshold within 7 day(s):");
  assert.equal(lines[1], "  This diff added 1 of these 3, listed first; the base already had the other 2.");
});

test("W1-T19693 invariant: what blocks is unchanged, and a report of one kind only has no count line", () => {
  const own = [row("own-b", 5, false), row("own-a", 3, false)];
  const held = [row("main-b", 5, true), row("main-a", 3, true)];
  assert.deepEqual([own, held, [...held, ...own]].map((reported) => isBlocked({ reported })), [true, false, true]);
  for (const reported of [own, held, [row("no-base-b", 5), row("no-base-a", 3)]]) {
    const text = report(reported);
    assert.deepEqual(listed(text), reported.map((r) => r.file).reverse());
    assert.doesNotMatch(text, /listed first/);
  }
});
