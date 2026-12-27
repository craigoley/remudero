// W1-T19254: the `changes` view hands on the stored text of a finished day, or says why there is none.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { changesDayKey, createChangesView, summaryDayPath, summaryDirectory, writtenDay, type ChangesDay, type ChangesOverview } from "#src/lib/changes-view.js";
import { fixedClock } from "#src/lib/clock.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";
import { summaryInput, writeDaySummary, type SummarySettings } from "#src/lib/changes-summary.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-26T17:40:00.000Z");
const THEME = { title: "Speed", what: "It opens faster.", prs: [1, 2], impact: "noticeable" };
const TEXT = { headline: "It opens faster now", themes: [THEME], check: [{ do: "Open it", why: "It should be quick", prs: [2] }], dropped: { statements: 0, unknownPrs: [] } };
const TOKENS = { input: 900, output: 100, cacheRead: 0, cacheCreation: 0 };
const SETTINGS: SummarySettings = { state: "trial", model: "small-model", provider: "claude", effort: "medium", dailyCostLimitUsd: 0.5, repositories: 10, costShareUsd: {}, inputKb: { default: 40 } };

function pr(number: number, day: number, over: Partial<BoardPrRest> = {}): BoardPrRest {
  const at = `2026-12-${day}T12:00:00.000Z`;
  return { number, url: `https://github.com/o/r/pull/${number}`, state: "MERGED", headRefName: "b", headRefOid: "a".repeat(40), body: "", title: `feat: change ${number}`,
    autoMergeRequest: null, updatedAt: at, mergedAt: at, authorLogin: "someone", ...over };
}

function setup(t: TestContext, rows: BoardPrRest[]) {
  const root = makeTempDir("changes-written");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(NOW - 60_000) }).commitClosed(rows), true);
  const stateDir = join(root, "state");
  mkdirSync(summaryDirectory(stateDir), { recursive: true });
  const store = (day: number, over: object = {}): void => writeFileSync(summaryDayPath(stateDir, `2026-12-${day}`),
    JSON.stringify({ day: `2026-12-${day}`, repository: "o/r", state: "written", attempts: [], input: { listed: [1, 2, 3], leftOut: 1 }, summary: TEXT, ...over }));
  const view = createChangesView({ instances: [{ name: "core", boardRoot: root, repo: "o/r", ledgerDir: stateDir }] });
  const read = () => {
    const bodies = view.materialize({ now: NOW });
    const [core] = (bodies[0].data as ChangesOverview).repositories;
    assert.ok(core.state === "ok");
    return { written: core.written, day: (day: number) => bodies.find(({ key }) => key === changesDayKey("core", `2026-12-${day}`))?.data as ChangesDay };
  };
  return { root, stateDir, store, view, read };
}

test("W1-T19254 criterion 1: a finished day's stored text is served with its citations and how many changes it names", (t) => {
  const { store, read } = setup(t, [pr(3, 26), pr(2, 25), pr(1, 25)]);
  store(25);
  store(26);
  const { written, day } = read();
  assert.deepEqual(written, [{ day: "2026-12-25", state: "written", headline: TEXT.headline, cited: 2, changes: 4 }]);
  assert.deepEqual(day(25).written, { state: "written", headline: TEXT.headline, themes: TEXT.themes, check: TEXT.check, cited: 2, changes: 4 });
  assert.equal("written" in day(26), false, "today has no text until it ends");
});

test("W1-T19254 criterion 2: a day without a text says whether it waits, has nothing to write about, failed or cannot be read", async (t) => {
  const { stateDir, store, read } = setup(t, [pr(5, 25), pr(4, 24), pr(3, 23), pr(2, 22), pr(1, 21)]);
  store(24, { state: "not_ready" });
  store(23, { state: "no_changes" });
  store(22, { state: "over_limit" });
  store(21, { state: "failed" });
  store(20);
  assert.deepEqual(read().written, [["25", "waiting"], ["24", "waiting"], ["23", "nothing"], ["22", "failed"], ["21", "failed"]].map(([day, state]) => ({ day: `2026-12-${day}`, state })), "a day without a merge has no entry");
  const because = (reason: string) => ({ state: "unreadable", reason });
  store(25, { day: "2026-12-01" });
  assert.deepEqual(writtenDay(stateDir, "2026-12-25"), because("the stored text is about another day"));
  store(25, { state: "new" });
  assert.deepEqual(writtenDay(stateDir, "2026-12-25"), because("the stored state is not known"));
  assert.deepEqual(read().written?.[0], { day: "2026-12-25", ...because("the stored state is not known") });
  const broken: object[] = [{ summary: undefined }, { input: {} }, { summary: { ...TEXT, headline: "" } }, { summary: { ...TEXT, themes: [] } },
    { summary: { ...TEXT, themes: [{ ...THEME, prs: [] }] } }, { summary: { ...TEXT, themes: [{ ...THEME, impact: "huge" }] } }, { summary: { ...TEXT, check: [{ do: "Open it", prs: [2] }] } }];
  for (const over of broken) {
    store(25, over);
    assert.deepEqual(writtenDay(stateDir, "2026-12-25"), because("the stored text is not whole"), JSON.stringify(over));
  }
  writeFileSync(summaryDayPath(stateDir, "2026-12-25"), "{");
  assert.deepEqual(writtenDay(stateDir, "2026-12-25"), because("the stored text is not whole"));
  rmSync(summaryDayPath(stateDir, "2026-12-25"));
  mkdirSync(summaryDayPath(stateDir, "2026-12-25"));
  assert.deepEqual(writtenDay(stateDir, "2026-12-25"), because("the stored text cannot be read (EISDIR)"));
  // The same words from the writer itself: a day of upkeep or of plan records asks no model, and a day of dependency updates does.
  const real = setup(t, [pr(9, 25, { title: "chore(deps): bump a package", authorLogin: "dependabot[bot]" }), pr(8, 24, { title: "ci: quicker" }), pr(7, 23, { title: "chore(plan): file a task" }), pr(6, 22)]);
  // An earlier writer passed over such a day. It is written now.
  real.store(25, { state: "no_changes", summary: undefined, byRule: { kinds: { dependencies: 1 }, titles: [] }, input: { listed: [], leftOut: 0 } });
  const asked: string[] = [];
  const job = { root: real.root, repository: "o/r", readSettings: () => SETTINGS };
  while (await writeDaySummary(job, async ({ day, prompt }) => {
    asked.push(day);
    if (day !== "2026-12-25") throw new Error("no answer");
    assert.match(prompt, /^#9 chore\(deps\): bump a package/m);
    return { started: true, text: JSON.stringify({ headline: "One package was updated", themes: [{ ...THEME, prs: [9] }], check: [] }), costUsd: 0.001, tokens: TOKENS };
  }, fixedClock(NOW)) === "wrote");
  assert.deepEqual([...new Set(asked)], ["2026-12-25", "2026-12-22"]);
  assert.deepEqual(real.read().written, [{ day: "2026-12-25", state: "written", headline: "One package was updated", cited: 1, changes: 1 },
    ...[["24", "nothing"], ["23", "nothing"], ["22", "failed"]].map(([day, state]) => ({ day: `2026-12-${day}`, state }))]);
  assert.deepEqual(real.read().day(24).written, { state: "nothing" });
});

test("W1-T19254 criterion 3: a new text moves the view without reading the saved pull requests again", (t) => {
  const { stateDir, store, view, read } = setup(t, [pr(2, 26), pr(1, 25)]);
  const before = view.inputsFingerprint({ now: NOW });
  const first = read();
  assert.equal(first.written?.[0].state, "waiting");
  assert.equal(read().day(26), first.day(26), "an unchanged body is the same one");
  store(25);
  assert.notEqual(view.inputsFingerprint({ now: NOW }), before);
  assert.equal(read().written?.[0].state, "written");
  assert.equal(view.reads(), 1);
  store(25, { summary: { ...TEXT, headline: "It opens slower now" } });
  utimesSync(summaryDayPath(stateDir, "2026-12-25"), 1, 1);
  assert.equal((read().written?.[0] as { headline?: string }).headline, "It opens slower now");
  writeFileSync(join(stateDir, "file"), "");
  const odd = createChangesView({ instances: [{ name: "core", boardRoot: join(stateDir, ".."), repo: "o/r", ledgerDir: join(stateDir, "file") }] });
  assert.match(odd.inputsFingerprint({ now: NOW }), /ENOTDIR|=0/);
});

test("W1-T19254 criterion 4: the writer is told that a window ending at midnight leaves out its last date", () => {
  assert.match(summaryInput("o/r", "2026-12-25", [], 40_000).text, /ends at 00:00 does not include its last date/);
});
