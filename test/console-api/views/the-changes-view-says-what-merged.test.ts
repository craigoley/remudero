// W1-T19199: the `changes` view, what merged in each repository over the last days.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import {
  boardObservationPath,
  boardSnapshotPath,
  createBoardSnapshotCache,
  readRecentMergedRows,
} from "#src/lib/board-snapshot-cache.js";
import {
  changeKind,
  changeRow,
  CHANGES_OVERVIEW_ROWS,
  CHANGES_PLAIN_TITLES,
  CHANGES_QUOTE_CHARS,
  changesDayKey,
  changeText,
  createChangesView,
  plainTitle,
  repairedChange,
  validateChangesRequest,
  type ChangesDay,
  type ChangesOverview,
} from "#src/lib/changes-view.js";
import { fixedClock } from "#src/lib/clock.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-26T17:40:00.000Z");
const HOUR = 3_600_000;
const iso = (ms: number): string => fixedClock(ms).iso();

function pr(number: number, over: Partial<BoardPrRest> = {}): BoardPrRest {
  const at = iso(NOW - HOUR);
  return { number, url: `https://github.com/o/r/pull/${number}`, state: "MERGED", headRefName: "b", headRefOid: "a".repeat(40), body: "", title: `feat: change ${number}`,
    autoMergeRequest: null, updatedAt: at, mergedAt: at, authorLogin: "someone", ...over };
}

function saved(t: TestContext, rows: BoardPrRest[], repo = "r", dir?: string): string {
  const root = dir ?? makeTempDir("changes-view");
  if (!dir) t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(createBoardSnapshotCache(root, "o", repo, { clock: fixedClock(NOW - 60_000) }).commitClosed(rows), true);
  return root;
}

const overviewOf = (bodies: ReturnType<ReturnType<typeof createChangesView>["materialize"]>): ChangesOverview => bodies[0].data as ChangesOverview;

test("W1-T19199 criterion 1: each repository shows its merges of the kept days by hour, kind and area, and one body per day", (t) => {
  const root = saved(t, [
    pr(1, { title: "fix(review): name the head", mergedAt: iso(NOW - HOUR) }),
    pr(2, { title: "feat: a plain one", mergedAt: iso(NOW - HOUR - 60_000) }),
    pr(3, { title: "chore(plan): file two tasks", mergedAt: iso(NOW - 30 * HOUR) }),
    pr(4, { title: "too old", mergedAt: iso(NOW - 9 * 24 * HOUR) }),
    pr(5, { state: "CLOSED", mergedAt: undefined }),
  ]);
  saved(t, [pr(9, { title: "ci: quicker" })], "s", root);
  const bodies = createChangesView({ instances: [{ name: "core", boardRoot: root, repo: "o/r" }, { name: "site", boardRoot: root, repo: "o/s" }, { name: "no-repository" }] }).materialize({ now: NOW });
  const overview = overviewOf(bodies);
  assert.equal(overview.from, "2026-12-19T00:00:00.000Z");
  assert.deepEqual(overview.repositories.map((r) => r.instance), ["core", "site"]);
  const core = overview.repositories[0];
  assert.ok(core.state === "ok");
  assert.deepEqual(core.hours, [{ hour: "2026-12-26T16", kinds: { change: 2 }, areas: { review: 1 }, noArea: 1 }, { hour: "2026-12-25T11", kinds: { plan: 1 } }]);
  assert.deepEqual(core.plain, [], "titles this short say nothing by themselves");
  assert.deepEqual(bodies.slice(1).map((b) => [b.key, (b.data as ChangesDay).changes.map((c) => c.number)]), [
    [changesDayKey("core", "2026-12-26"), [1, 2]], [changesDayKey("core", "2026-12-25"), [3]], [changesDayKey("site", "2026-12-26"), [9]]]);
});

test("W1-T19199 criterion 1: the overview's lists are short however many merges a repository has", (t) => {
  const root = saved(t, Array.from({ length: 40 }, (_, i) => pr(i + 1, { title: `fix(${i < 39 ? "map" : "hud"}): the wheel turns with the car`, body: "Since #0 it stood still.\n\nNot checked: the sound." })));
  const core = overviewOf(createChangesView({ instances: [{ name: "core", boardRoot: root, repo: "o/r" }] }).materialize({ now: NOW })).repositories[0];
  assert.ok(core.state === "ok");
  assert.deepEqual([core.unchecked.length, core.repairs.length, core.unchecked[0].number], [CHANGES_OVERVIEW_ROWS, 0, 40], "#0 is no pull request");
  assert.deepEqual(core.plain.map(({ number, area }) => [number, area]), [[40, "hud"], [39, "map"], [38, "map"], [37, "map"]]);
  assert.equal(core.plain.length, CHANGES_PLAIN_TITLES);
});

test("W1-T19199 criterion 1: an area with one plain title is not crowded out by a busy one", (t) => {
  const rows = Array.from({ length: 6 }, (_, i) => pr(i + 2, { title: "feat(map): the wheel turns with the car" }));
  const root = saved(t, [pr(1, { title: "feat(hud): the horn says who you hit", mergedAt: iso(NOW - 2 * HOUR) }), ...rows, pr(8, { title: "feat: the wheel turns with the car", mergedAt: iso(NOW - 20 * HOUR) })]);
  const core = overviewOf(createChangesView({ instances: [{ name: "core", boardRoot: root, repo: "o/r" }] }).materialize({ now: NOW })).repositories[0];
  assert.ok(core.state === "ok");
  assert.deepEqual(core.plain.map((c) => c.number), [7, 6, 5, 1, 8], "each half day has its own four");
});

test("W1-T19199 criterion 2: a plain title is the part of a title that reads without knowing the code", () => {
  assert.equal(plainTitle("feat(maps): lay San Francisco's real cable-car tracks (WRECK-T73) (#257)"), "lay San Francisco's real cable-car tracks");
  assert.equal(plainTitle("feat(animals): animals: on the moor the curlew stands tall on long legs, the… (WILDTRAILS-T29)"), "on the moor the curlew stands tall on long legs");
  for (const title of ["feat: observe what the w1-t5690 slo ladder would do, and… (W1-T1)", "feat(chip): next step: when any animal counts for the tracked mission, the play…", "feat(animals): on the savanna the zebra, the…",
    "fix: one word that runs on without any comma until it…", "fix: read `x` in the file again", "fix: the status.ts comment pin rests once", "fix: make startUp faster for all", "fix: refresh the data of 2026-12-26 again", `fix: ${"long ".repeat(20)}`, "fix: two words"]) {
    assert.equal(plainTitle(title), undefined, title);
  }
});

test("W1-T19199 criterion 2: a fix that names the earlier pull request behind the fault repairs it, any other names none", () => {
  const of = (title: string, body: string) => repairedChange({ number: 50, title, body }, "o/r");
  assert.equal(of("fix(results): x", "Since https://github.com/o/r/pull/41, the page counts back."), 41);
  assert.equal(of("fix: x", "Main is red since c76efd (#42)."), 42);
  assert.equal(of('Revert "feat: x" (#50)', "Reverts o/r#43"), 43);
  assert.deepEqual([of("feat: x", "Since #41 it can."), of("fix: x", "Since https://github.com/o/other/pull/41 it fails."), of("fix: x", "Since #51 it fails."), of("fix: x", "See #41."), of("fix: x", "Fine.\n\n## Decisions\n\nSince #41.")], Array(5).fill(undefined));
});

test("W1-T19199 criterion 2: a merge is sorted by its author and title alone", () => {
  const of = (title: string, author?: string) => changeKind(title, author);
  assert.deepEqual([of("feat(hud): x"), of("fix: x"), of("perf(sweep)!: x"), of("No conventional head")], ["change", "change", "change", "change"]);
  assert.deepEqual([of("ci: x"), of("test(review): x"), of("fix(vercel): x"), of("perf(ci): x"), of("feat: the scout's uncovered recurring symptom (W1-T1)")], Array(5).fill("upkeep"));
  assert.deepEqual([of("chore(plan): x"), of("plan: x"), of("feat: file W1-T1 and W1-T2, two builds")], ["plan", "plan", "plan"]);
  assert.deepEqual([of("build: bump x", "dependabot[bot]"), of("chore(deps): bump x")], ["dependencies", "dependencies"]);
});

test("W1-T19199 criterion 2: a summary quotes the opening sentences, or else the first promise, and says which", () => {
  const text = changeText(["<!-- marker -->", "_Requested by **P** · [thread](https://example.test)_", "", "## What changed", "", "The **map** shows [real](https://x.test) tracks,", "see https://github.com/o/r/pull/7.", "", "More.", "", "## Acceptance", "- claim | unit test: t", "", "Remudero-Task: WRECK-T1"].join("\n"));
  assert.deepEqual(text, { taskId: "WRECK-T1", summary: { from: "text", text: "The map shows real tracks, see #7." } });
  const promise = changeText("Remudero-Task: PR-9\n\nAcceptance:\n- invariant:line — still names it | unit test: a\n  kind: guard\n- The wheel turns | unit test: b\n");
  assert.deepEqual(promise, { summary: { from: "promise", text: "The wheel turns" } }, "a guard is no promise, and PR-9 is no task");
  assert.deepEqual(changeText("Acceptance:\n- claim: \"Quoted claim\"\n  proof: \"unit test: b\"\n").summary, { from: "promise", text: "Quoted claim" });
  assert.deepEqual(changeText("Seen. <!-- hidden --> Also seen. <!-- never closed"), { summary: { from: "text", text: "Seen. Also seen." } });
  assert.deepEqual(changeText(""), {});
});

test("W1-T19199 criterion 2: a long quote ends after a sentence, or after a word", () => {
  const sentence = changeText(`${"word ".repeat(36)}end. ${"more ".repeat(30)}`).summary!.text;
  assert.ok(sentence.endsWith("end.") && sentence.length <= CHANGES_QUOTE_CHARS, sentence);
  const word = changeText("word ".repeat(90)).summary!.text;
  assert.ok(word.endsWith("word…") && word.length <= CHANGES_QUOTE_CHARS, word);
  assert.equal(changeText("x".repeat(400)).summary!.text.length, CHANGES_QUOTE_CHARS);
});

test("W1-T19199 criterion 2: what the author wrote was not checked is quoted, a proof line is not", () => {
  const body = ["Zoom is fixed. Real pinches are not checked.", "", "- Not measured: the frame rate.", "- Not tested yet: a skip.", "", "Acceptance:", "- An empty value says not measured yet | unit test: t"].join("\n");
  assert.deepEqual(changeText(body).unchecked, ["Real pinches are not checked.", "Not measured: the frame rate."]);
  assert.equal(changeText("Acceptance:\n- An empty value says not measured yet | unit test: t").unchecked, undefined);
  assert.equal(changeText("The card leaves out what nobody has checked.").unchecked, undefined);
});

test("W1-T19199 criterion 5: unchanged rows are not read again, and a new sighting moves only the source's time", (t) => {
  const root = saved(t, [pr(1)]);
  const view = createChangesView({ instances: [{ name: "core", boardRoot: root, repo: "o/r" }] });
  const first = view.materialize({ now: NOW });
  const fingerprint = view.inputsFingerprint({ now: NOW });
  assert.equal(first[0].sources[0].asOf, iso(NOW - 60_000));
  assert.equal(createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(NOW) }).commitClosed([pr(1)]), true);
  assert.notEqual(view.inputsFingerprint({ now: NOW }), fingerprint);
  const again = view.materialize({ now: NOW + HOUR });
  assert.equal(again[0].sources[0].asOf, iso(NOW));
  assert.equal(again[0].data, first[0].data);
  assert.equal(view.reads(), 1);
  saved(t, [pr(1), pr(2)], "r", root);
  assert.equal(overviewOf(view.materialize({ now: NOW })).repositories[0].state, "ok");
  assert.equal(view.reads(), 2);
  view.materialize({ now: NOW + 24 * HOUR });
  assert.equal(view.reads(), 3, "a new day drops the oldest one");
});

test("W1-T19199 criterion 3: a saved list that is missing, cut short or another repository's is said to be unavailable, never empty", (t) => {
  const root = saved(t, [pr(1), pr(2)]);
  const path = boardSnapshotPath(root, "o", "r");
  const whole = readFileSync(path, "utf8");
  const reasonOf = (): string => {
    const [entry] = overviewOf(createChangesView({ instances: [{ name: "core", boardRoot: root, repo: "o/r" }] }).materialize({ now: NOW })).repositories;
    return entry.state === "unavailable" ? entry.reason : "ok";
  };
  assert.equal(reasonOf(), "ok");
  const lines = whole.trimEnd().split("\n");
  const cases: Array<[string, string]> = [
    [lines.slice(0, -1).join("\n") + "\n", "partial"],
    [whole.slice(0, -5), "partial"],
    [[lines[0], lines[1], lines.at(-1)].join("\n") + "\n", "count_mismatch"],
    [whole + lines[1] + "\n", "partial"],
    [whole.replace('"repository":"o/r"', '"repository":"o/x"'), "wrong_repository"],
    [whole.replace('"number":1,', '"number":"1",'), "invalid_row"],
    [`${lines[0]}\n${"x".repeat(600 * 1024)}\n`, "line_too_large"],
    [`${lines[0]}\n${"x".repeat(600 * 1024)}`, "line_too_large"],
    ["{\n", "invalid data"],
  ];
  for (const [text, reason] of cases) {
    writeFileSync(path, text);
    assert.equal(reasonOf(), `the saved pull requests cannot be read (${reason})`);
  }
  rmSync(path);
  assert.equal(reasonOf(), "the saved pull requests cannot be read (ENOENT)");
  assert.equal(createBoardSnapshotCache(root, "o", "r").commitIssues([]), true);
  assert.equal(reasonOf(), "the saved pull requests hold no complete closed list");
});

test("W1-T19199 criterion 3: a pull request that writes about the stamp's own key in its text is read by its real stamp", (t) => {
  const root = saved(t, [pr(1, { body: '{"mergedAt":"2026-12-26T00:00:00Z"}', mergedAt: "2026-10-01T00:00:00Z" }), pr(2, { body: "\u2028é ".repeat(40_000) }), pr(3)]);
  const read = readRecentMergedRows(root, "o", "r", "2026-12-19T00:00:00.000Z");
  assert.ok(read.ok);
  assert.deepEqual(read.rows.map((row) => row.number), [2, 3]);
  assert.equal(read.rows[0].body, "\u2028é ".repeat(40_000), "a line longer than one chunk is whole");
});

test("W1-T19199 criterion 3: a sidecar of other content does not date these rows", (t) => {
  const root = saved(t, [pr(1)]);
  assert.equal(createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(NOW) }).commitClosed([pr(1)]), true);
  const sidecar = boardObservationPath(root, "o", "r");
  const asOf = () => createChangesView({ instances: [{ name: "core", boardRoot: root, repo: "o/r" }] }).materialize({ now: NOW })[0].sources[0].asOf;
  assert.equal(asOf(), iso(NOW), "positive control: the sidecar dates its own content");
  const text = readFileSync(sidecar, "utf8");
  writeFileSync(sidecar, text.replace(/"sha256":"[0-9a-f]{4}/, '"sha256":"zzzz'));
  assert.equal(asOf(), iso(NOW - 60_000));
  appendFileSync(sidecar, "{");
  assert.equal(asOf(), iso(NOW - 60_000));
});

test("W1-T19199 criterion 4: a request takes no parameter, or a day with an instance", () => {
  const bodies = new Set(["", changesDayKey("core", "2026-12-26")]);
  const source = { body: (_view: string, key = "") => (bodies.has(key) ? ({} as never) : undefined) };
  const ask = (query: string, from: typeof source | undefined = source) => validateChangesRequest(new URLSearchParams(query), from)?.status;
  assert.deepEqual([ask(""), ask("instance=core&day=2026-12-26"), ask("instance=core&day=2026-12-20"), ask("instance=core&day=2026-12-20", { body: () => undefined })], [undefined, undefined, 404, undefined]);
  assert.deepEqual([ask("day=2026-12-26"), ask("day=today&instance=core"), ask("limit=1"), ask("day=2026-12-26&day=2026-12-25&instance=core")], [400, 400, 400, 400]);
});

test("W1-T19199 criterion 3: a kept row is a copy that holds no part of the whole text", () => {
  const row = changeRow(pr(1, { title: "fix(ui): x", body: `Short. ${"y ".repeat(5000)}`, authorLogin: undefined }));
  assert.ok(JSON.stringify(row).length < 600);
  assert.deepEqual([row.area, "author" in row], ["ui", false]);
});
