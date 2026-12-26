// W1-T19207: one short written summary a day per repository, stored with its cost and shown nowhere.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { dailyChangesSummary } from "#src/cli/commands/daemon.js";
import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import {
  changesSummaryWriter,
  checkedSummary,
  parseSummarySettings,
  pruneSummaryDays,
  readSummaryDay,
  startChangesSummary,
  summaryCostUsd,
  summaryDayPath,
  summaryDirectory,
  summaryShareUsd,
  summaryStartMinute,
  summaryInput,
  summarySettingsPath,
  writeDaySummary,
  type StoredDay,
  type SummaryAnswer,
  type SummaryJob,
  type SummarySettings,
  type SummaryWait,
  type SummaryWriter,
} from "#src/lib/changes-summary.js";
import { changeRow } from "#src/lib/changes-view.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";
import { makeTempDir } from "#src/lib/tmp.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DAY = "2026-12-25";
const TODAY = "2026-12-26";
const NOW = Date.parse("2026-12-26T01:00:00.000Z");
const TOKENS = { input: 900, output: 100, cacheRead: 0, cacheCreation: 0 };
const SETTINGS: SummarySettings = { state: "trial", model: "small-model", provider: "claude", effort: "medium", dailyCostLimitUsd: 0.5, repositories: 10, costShareUsd: {}, inputKb: { default: 40 } };

function pr(number: number, over: Partial<BoardPrRest> = {}): BoardPrRest {
  const at = `${DAY}T12:00:00.000Z`;
  return { number, url: `https://github.com/o/r/pull/${number}`, state: "MERGED", headRefName: "b", headRefOid: "a".repeat(40), body: "It opens faster.", title: `feat: change ${number}`,
    autoMergeRequest: null, updatedAt: at, mergedAt: at, authorLogin: "someone", ...over };
}

function saved(root: string, repo: string, rows: BoardPrRest[], seen = NOW - 60_000): void {
  assert.equal(createBoardSnapshotCache(root, "o", repo, { clock: fixedClock(seen) }).commitClosed(rows), true);
}

const said = (prs: number[], over: object = {}): string => JSON.stringify({ headline: "It opens faster now", themes: [{ title: "Speed", what: "It opens faster.", prs, impact: "noticeable" }],
  check: [{ do: "Open it", why: "It should be quick", prs }], ...over });
const answer = (prs: number[], costUsd = 0.01): SummaryAnswer => ({ started: true, text: said(prs), costUsd, tokens: TOKENS, model: "small-model" });

interface Setup extends SummaryJob { write: SummaryWriter; clock: Clock }
const step = (deps: Setup, wait?: SummaryWait): Promise<"idle" | "wrote"> => writeDaySummary(deps, deps.write, deps.clock, wait);

function setup(t: TestContext, write: SummaryWriter, settings: Partial<SummarySettings> = {}): Setup {
  const root = makeTempDir("changes-summary");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deps = { root, repository: "o/r", readSettings: () => ({ ...SETTINGS, ...settings }), write, clock: fixedClock(NOW) };
  settled(deps);
  return deps;
}

/** Days before the one under test that are settled already. */
function settled(deps: Setup, days = [18, 19, 20, 21, 22, 23, 24]): void {
  mkdirSync(summaryDirectory(join(deps.root, "state")), { recursive: true });
  for (const day of days) writeFileSync(summaryDayPath(join(deps.root, "state"), `2026-12-${day}`), JSON.stringify({ day: `2026-12-${day}`, repository: "o/r", state: "no_changes", attempts: [] }));
}

function stored(deps: Setup): StoredDay {
  const day = readSummaryDay(join(deps.root, "state"), DAY);
  assert.ok(day);
  return day;
}

test("W1-T19207 criterion 1: a repository's finished day is written once and stored with its tokens, cost and the same day by rule", async (t) => {
  const calls: string[] = [];
  const deps = setup(t, async ({ prompt, day }) => {
    assert.equal(day, DAY);
    calls.push(prompt);
    return answer([1]);
  });
  saved(deps.root, "r", [pr(1), pr(2, { title: "chore(plan): file two tasks" }), pr(3, { mergedAt: "2026-12-26T00:10:00.000Z" }), pr(4, { mergedAt: "2026-12-24T23:59:59.000Z" })]);
  assert.equal(await step({ ...deps, readSettings: () => ({ ...SETTINGS, state: "off" }) }), "idle");
  assert.equal(await step({ ...deps, clock: fixedClock(Date.parse("2026-12-26T00:00:00.000Z") + summaryStartMinute("o/r") * 60_000 - 1) }), "idle", "not before its turn");
  assert.equal(await step(deps), "wrote");
  assert.equal(await step(deps), "idle");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^#1 feat: change 1 :: It opens faster\.$/m);
  assert.match(calls[0], /Merged too, not listed: plan: 1/);
  assert.doesNotMatch(calls[0], /^#[234] /m, "a plan record and the days before and after are not listed");
  const day = stored(deps);
  assert.equal(day.state, "written");
  assert.equal(day.summary?.headline, "It opens faster now");
  assert.deepEqual(day.byRule?.kinds, { change: 1, plan: 1 });
  assert.equal(day.input?.bytes, Buffer.byteLength(calls[0]));
  assert.equal(day.attempts[0].costUsd, 0.01);
  assert.deepEqual(day.attempts[0].tokens, TOKENS);
  const quiet = setup(t, async () => assert.fail("a day with nothing but upkeep asks no model"));
  saved(quiet.root, "r", [pr(8, { title: "ci: quicker" })]);
  assert.equal(await step(quiet), "wrote");
  assert.equal(stored(quiet).state, "no_changes");
});

test("W1-T19207 criterion 2: the model, provider and each repository's text limit come from the settings file, and a wrong value stops the writer", () => {
  const shipped = readFileSync(summarySettingsPath(REPO_ROOT), "utf8");
  const settings = parseSummarySettings(shipped);
  assert.equal(settings.model, "claude-haiku-5-5");
  assert.equal(settings.dailyCostLimitUsd, 0.5);
  assert.ok(settings.inputKb.remudero < 167 && settings.inputKb.default > 0);
  for (const [from, to, key] of [["state: trial", "state: on", "state"], ["provider: claude", "provider: other", "provider"], ["effort: medium", "effort: most", "effort"],
    ["dailyCostLimitUsd: 0.5", "dailyCostLimitUsd: none", "dailyCostLimitUsd"], ["model: claude-haiku-5-5", "model: 5", "model"], ["  default: 40", "  default: 0", "inputKb"],
    ["  remudero: 0.2", "  remudero: x", "costShareUsd"], ["  remudero: 0.2", "  remudero: 0.5", "costShareUsd"], ["repositories: 12", "repositories: 1", "repositories"]]) {
    assert.ok(shipped.includes(from), from);
    assert.throws(() => parseSummarySettings(shipped.replace(from, to)), new RegExp(`'${key}'`));
  }
  assert.throws(() => parseSummarySettings(""), /inputKb/);
});

test("W1-T19207 criterion 3: a repository's text stays under its limit by shorter descriptions first, then by counting the oldest changes", () => {
  const rows = Array.from({ length: 60 }, (_, at) => changeRow(pr(at + 1, { body: `${"word ".repeat(40)}end.`, mergedAt: `${DAY}T12:00:${String(at).padStart(2, "0")}.000Z` }), "o/r"));
  const size = (chars: number): number => Buffer.byteLength(summaryInput("o/r", DAY, rows, chars).text);
  const whole = summaryInput("o/r", DAY, rows, 1_000_000);
  assert.equal(whole.descriptionChars, 240);
  const shorter = summaryInput("o/r", DAY, rows, size(1_000_000) - 1);
  assert.ok(shorter.descriptionChars < 240);
  assert.equal(shorter.listed.length, 60);
  const cut = summaryInput("o/r", DAY, rows, 2_800);
  assert.ok(Buffer.byteLength(cut.text) <= 2_800);
  assert.ok(cut.leftOut > 0 && cut.listed.length + cut.leftOut === 60);
  assert.equal(cut.listed[0], 60, "the newest stay");
  assert.match(cut.text, new RegExp(`older changes: ${cut.leftOut}`));
});

test("W1-T19207 criterion 4: a statement that cites no listed pull request is left out and counted, and an answer without a usable one is refused", () => {
  const theme = (prs: unknown, over: object = {}) => ({ title: "A", what: "B", prs, impact: "internal", ...over });
  const kept = checkedSummary({ headline: "H", themes: [theme([1, 1]), theme([1, 99]), theme([]), theme([2], { impact: "big" }), "x"], check: [{ do: "Look", why: "It moved", prs: [2] }, { do: "", why: "", prs: [2] }] }, [1, 2]);
  assert.deepEqual(kept, { headline: "H", themes: [{ title: "A", what: "B", prs: [1], impact: "internal" }], check: [{ do: "Look", why: "It moved", prs: [2] }],
    dropped: { statements: 5, unknownPrs: [99] } });
  assert.equal(checkedSummary({ headline: "H", themes: [theme([3])] }, [1]), undefined);
  assert.equal(checkedSummary({ themes: [theme([1])] }, [1]), undefined);
  assert.equal(checkedSummary(null, [1]), undefined);
});

test("W1-T19207 criterion 5: an answer that cannot be used is asked for once more, then the day is failed", async (t) => {
  let calls = 0;
  const deps = setup(t, async () => {
    calls += 1;
    return calls === 1 ? { started: true, text: "no answer", costUsd: 0.001, tokens: TOKENS } : answer([404], 0.001);
  });
  saved(deps.root, "r", [pr(1)]);
  await step(deps);
  assert.equal(stored(deps).state, "trying");
  await step(deps);
  await step(deps);
  assert.equal(await step(deps), "idle");
  const day = stored(deps);
  assert.equal(day.state, "failed");
  assert.match(day.attempts[0].error ?? "", /no statement/);
  assert.match(day.attempts[1].error ?? "", /no statement/);
  assert.equal(calls, 2);
});

test("W1-T19207 criterion 6: a call reserves what is left of the share before it starts, and an unknown cost counts in full", async (t) => {
  const shipped = parseSummarySettings(readFileSync(summarySettingsPath(REPO_ROOT), "utf8"));
  const all = summaryShareUsd(shipped, "remudero") + (shipped.repositories - 1) * summaryShareUsd(shipped, "any-other");
  assert.ok(Math.abs(all - 0.5) < 1e-9, "the shares of all repositories add up to the limit of a day");
  const budgets: number[] = [];
  const share = summaryShareUsd(SETTINGS, "r");
  const deps = setup(t, async ({ maxBudgetUsd }) => {
    budgets.push(maxBudgetUsd);
    // The money is on disk before the call starts, so a daemon that dies here has still counted it.
    assert.equal(summaryCostUsd([stored(deps)], TODAY), share);
    if (budgets.length === 1) return { started: true, text: "no answer", costUsd: share - 0.02, tokens: TOKENS };
    throw new Error("the worker died");
  });
  saved(deps.root, "r", [pr(1)]);
  await step(deps);
  await step(deps);
  assert.deepEqual(budgets.map((usd) => Number(usd.toFixed(6))), [share, 0.02]);
  assert.match(stored(deps).attempts[1].error ?? "", /the worker died/);
  const unknown = setup(t, async () => ({ started: true, text: "no answer", tokens: TOKENS }));
  saved(unknown.root, "r", [pr(1)]);
  await step(unknown);
  await step(unknown);
  assert.deepEqual([stored(unknown).state, stored(unknown).attempts.length], ["over_limit", 1], "an unknown cost counts as all it had reserved");
  for (const [text, says] of [["{", /JSON/], [JSON.stringify({ day: "2026-01-01", attempts: [] }), /does not hold/]] as const) {
    writeFileSync(summaryDayPath(join(unknown.root, "state"), DAY), text);
    await assert.rejects(step(unknown), says, "an unreadable day is not read as one that cost nothing");
  }
});

test("W1-T19207 criterion 7: a daemon that slept writes the missed days when it next runs, within that day's one share, and only a running call keeps it up", async (t) => {
  const asked: string[] = [];
  const share = summaryShareUsd(SETTINGS, "r");
  const deps = setup(t, async ({ day }) => { asked.push(day); return answer([Number(day.slice(8))], share / 2); });
  for (const day of [22, 23, 24]) rmSync(summaryDayPath(join(deps.root, "state"), `2026-12-${day}`));
  const merged = [21, 23, 24, 25].map((day) => pr(day, { mergedAt: `2026-12-${day}T12:00:00.000Z` }));
  // It wakes with the list from before its sleep. That list is not enough, and does not keep it up.
  saved(deps.root, "r", merged, Date.parse(`${DAY}T10:00:00.000Z`));
  const timer = startChangesSummary(deps, deps.write, 60_000_000, deps.clock);
  await timer.settled();
  assert.equal(timer.isBusy(), false);
  assert.equal(stored(deps).state, "not_ready");
  await timer.settled();
  // Its first pass sees the list again. Asked whether it may sleep, it first writes what it missed: the newest day, then the older ones.
  saved(deps.root, "r", merged);
  const kept: boolean[] = [];
  for (let step = 0; step < 6; step += 1) {
    kept.push(timer.isBusy());
    await timer.settled();
  }
  assert.deepEqual(kept, [true, true, false, false, false, false]);
  assert.deepEqual(asked, [DAY, "2026-12-24"], "today's share is used up");
  timer.stop();
  assert.equal(timer.isBusy(), false);
  const state = (day: number): string | undefined => readSummaryDay(join(deps.root, "state"), `2026-12-${day}`)?.state;
  assert.deepEqual([22, 23, 24, 25].map(state), [undefined, undefined, "written", "written"], "a day that is not written yet has no file, unlike a day without changes");
  // The next day has its own share. The day nothing merged costs no call.
  const later = { ...deps, clock: fixedClock(NOW + 24 * 3_600_000) };
  saved(deps.root, "r", merged, NOW + 24 * 3_600_000 - 60_000);
  while (await step(later) === "wrote");
  assert.deepEqual(asked, [DAY, "2026-12-24", "2026-12-23"]);
  assert.deepEqual([22, 23, 26].map(state), ["no_changes", "written", "no_changes"]);
});

test("W1-T19207: a list not seen since the day ended is looked at again when it is seen or after an hour, and a worker that never started costs nothing", async (t) => {
  let started = false;
  const deps = setup(t, async () => (started ? answer([1]) : { started: false, error: "no memory" }));
  const wait = {};
  await step(deps, wait);
  assert.match(stored(deps).reason ?? "", /cannot be read/);
  saved(deps.root, "r", [pr(1)], Date.parse(`${DAY}T23:00:00.000Z`));
  await step(deps, {});
  assert.match(stored(deps).reason ?? "", /last seen at 2026-12-25T23/);
  saved(deps.root, "r", [pr(1)]);
  await step(deps, wait);
  assert.equal(stored(deps).state, "trying", "a list that was seen again is read at once");
  started = true;
  assert.equal(await step(deps, wait), "idle", "a worker that did not start is asked again after an hour");
  started = false;
  await step({ ...deps, clock: fixedClock(NOW + 3_600_001) }, wait);
  assert.deepEqual([stored(deps).state, stored(deps).attempts, stored(deps).reason], ["trying", [], undefined]);
  started = true;
  await step({ ...deps, clock: fixedClock(NOW + 2 * 3_600_002) }, wait);
  assert.equal(stored(deps).state, "written");
});

test("W1-T19207: the timer runs one call at a time, says a fault once and deletes days older than a month", async (t) => {
  const deps = setup(t, async () => answer([1]));
  const stateDir = join(deps.root, "state");
  saved(deps.root, "r", [pr(1)]);
  mkdirSync(summaryDirectory(stateDir), { recursive: true });
  for (const day of ["2026-11-25", "2026-11-26"]) writeFileSync(summaryDayPath(stateDir, day), "{}");
  const timer = startChangesSummary(deps, deps.write, 60_000, deps.clock);
  assert.equal(timer.isBusy(), true);
  await timer.settled();
  timer.stop();
  assert.equal(timer.isBusy(), false);
  const files = readdirSync(summaryDirectory(stateDir)).sort();
  assert.deepEqual([files[0], files.at(-1), files.includes("2026-11-25.json")], ["2026-11-26.json", `${DAY}.json`, false]);
  const warned: string[] = [];
  const broken = startChangesSummary({ ...deps, readSettings: () => { throw new Error("no settings"); } }, deps.write, 5, deps.clock, (message) => warned.push(message));
  await new Promise((resolve) => setTimeout(resolve, 40));
  broken.stop();
  await broken.settled();
  assert.deepEqual(warned, ["changes summary: no settings"]);
  pruneSummaryDays(join(deps.root, "absent"));
});

test("W1-T19207: the production writer asks the configured model without tools, and reports what the worker reported", async () => {
  const asked: SpawnWorkerArgs[] = [];
  const result = (over: Partial<WorkerResult>) => ({ text: said([1]), costUsd: 0.02, tokens: TOKENS, model: "small-model", subtype: "success", ...over }) as WorkerResult;
  const writer = (over: Partial<WorkerResult>) => changesSummaryWriter({ cwd: "/c", settingsFile: () => "/s.json", spawn: async (args) => { asked.push(args); return result(over); } });
  const call = { prompt: "p", day: DAY, maxBudgetUsd: 0.1, settings: SETTINGS };
  assert.deepEqual(await writer({})(call), { started: true, text: said([1]), costUsd: 0.02, tokens: TOKENS, model: "small-model" });
  const { model, mountProvider, effort, tools, maxBudgetUsd, runId, settingsFile } = asked[0];
  assert.deepEqual({ model, mountProvider, effort, tools, maxBudgetUsd, runId, settingsFile },
    { model: "small-model", mountProvider: "claude", effort: "medium", tools: [], maxBudgetUsd: 0.1, runId: `changes-summary-${DAY}`, settingsFile: "/s.json" });
  assert.deepEqual(await writer({ notStarted: "held" as WorkerResult["notStarted"] })(call), { started: false, error: "held" });
  const failed = await writer({ isError: true, costUsd: 0, subtype: "error", text: "gone" })(call);
  assert.deepEqual(failed, { started: true, text: "gone", tokens: TOKENS, model: "small-model", error: "error: gone" });
});

test("W1-T19207: a daemon's summary reads its own root, and its worker settings come from the installed template", async (t) => {
  const root = makeTempDir("changes-summary-ports");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ports = dailyChangesSummary({ root, installRoot: REPO_ROOT } as Config, REPO_ROOT, "o/r");
  assert.deepEqual([ports.job.root, ports.job.repository, ports.job.readSettings().state], [root, "o/r", "trial"]);
  // A provider no worker serves stops the call after its settings file was made.
  await assert.rejects(ports.write({ prompt: "p", day: DAY, maxBudgetUsd: 0.01, settings: { ...SETTINGS, provider: "none" as SummarySettings["provider"] } }), /provider 'none' is not enabled/);
  assert.equal(existsSync(join(root, "tmp", "changes-summary-settings.json")), true);
});
