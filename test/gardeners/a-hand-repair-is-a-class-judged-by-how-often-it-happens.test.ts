import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { FIX_LANE_LADDER, FIXLANE_REPORT_FILE, fixLaneGardenSpec, fixLaneInventoryOf, interventionsFromPullRequest, OPERATOR_INTERVENTION_HOURS, readOperatorInterventions,
  withHandChanges, type FixLaneInventory, type FixLaneSources, type InterventionRead, type ListedPullRequest, type OperatorIntervention } from "#src/lib/fix-lane-gardener.js";
import { draftShard, type FlowAction, type Inventory, type LadderResult } from "#src/lib/flow-remedy-gardener.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { countHandRepairs, HAND_REPAIR_BOOK_FILE, handChangeOf, handRepairKey, handRepairResults, handRepairRules, judgeHandRepairRemedy, laneBefore,
  readHandRepairBook, repairsWithOneCause, touchedClasses, type HandRepairBook, type HandRepairDay } from "#src/lib/hand-repairs.js";
import { qualifyingHandFixClasses } from "#src/lib/measurement-cadence.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 30, 12);
const iso = (hours: number) => fixedClock(NOW + hours * HOUR).iso();
const SHA = (c: string) => c.repeat(40);
const OLDER = "hand-repair:an older test", CODE = "hand-repair:code of its own", LIST = "hand-repair:a list or document";
const PATHS = { own: "src/lib/sweep.ts", older: "test/sweep.test.ts" };

function tmp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hand-repair-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function withGh<T>(t: TestContext, routes: GhShimRoute[], fn: (calls: () => string[]) => Promise<T>): Promise<T> {
  const shim = ghShim([...routes, { when: "", stderr: "hand-repair test: unexpected gh call", exit: 1 }], { kind: "hand-repair-gh" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const saved = process.env.PATH;
  process.env.PATH = `${shim.dir}:${saved}`;
  try { return await fn(() => shim.calls()); } finally { process.env.PATH = saved; }
}
const push = (pr: number, hours: number, commit: string, prior = SHA("f")): OperatorIntervention =>
  ({ pr, at: iso(hours), kind: "push", actor: "craigoley", ref: commit.slice(0, 9), detail: `commit ${commit.slice(0, 9)} pushed to a fleet PR`, evidence: { commit, prior_head: prior } });
const readOf = (interventions: OperatorIntervention[], merged: Array<[number, number]> = []): InterventionRead =>
  ({ ok: true, interventions, ...(merged.length ? { mergedFleet: merged.map(([pr, hours]) => ({ pr, at: iso(hours) })) } : {}) });
const EMPTY: HandRepairBook = { days: {}, commits: {} };
/** A book with one count for every day from `from` to `to` days before NOW. */
const bookOf = (counts: (daysAgo: number) => HandRepairDay, from = 35): HandRepairBook => ({ commits: {},
  days: Object.fromEntries(Array.from({ length: from }, (_, ago) => [fixedClock(NOW - ago * DAY).iso().slice(0, 10), counts(ago)])) });
const REMEDY = { id: "W1-T9100", origin: `fix-lane:${OLDER}`, status: "merged", retired: false, files: ["src/lib/build-test-scope.ts"], mergedAt: iso(-15 * 24), mergedPr: 9 };

test("W1-T19795: a hand repair is sorted by what it changed, against the files the pull request already held", () => {
  const own = new Set([PATHS.own, "test/new.test.ts"]);
  const cases: Array<[string, Parameters<typeof handChangeOf>[0]]> = [
    ["an older test", [{ path: PATHS.older, status: "modified" }]],
    ["an older test", [{ path: PATHS.older, status: "modified" }, { path: "test/new.test.ts", status: "modified" }]],
    ["a test of its own", [{ path: "test/new.test.ts", status: "modified" }]],
    ["a test of its own", [{ path: "test/added-by-hand.test.ts", status: "added" }]],
    ["code of its own", [{ path: PATHS.own }, { path: PATHS.older, status: "modified" }]],
    ["code it left alone", [{ path: "scripts/preflight.mjs", status: "modified" }]],
    ["a list or document", [{ path: "plan/census.yaml", status: "modified" }, { path: PATHS.older, status: "modified" }]],
  ];
  for (const [change, files] of cases) assert.equal(handChangeOf(files, own), change, JSON.stringify(files));
  assert.equal(handChangeOf([], own), undefined, "no file is no class");
});

test("W1-T19795: what the lane did before the hand push is read from its last round, and only a refused loosening splits a class", () => {
  const row = (step: string, hours: number, more: object = {}) => ({ step, ts: iso(hours), ...more });
  const before = (...rows: ReturnType<typeof row>[]) => laneBefore(rows, NOW);
  assert.equal(before(), "no repair had started");
  assert.equal(before(row("fix.dispatch", 1)), "no repair had started", "a round after the push says nothing about it");
  assert.equal(before(row("fix.dispatch", -2)), "a repair was running");
  assert.equal(before(row("fix.dispatch", -2), row("fix.done", -1)), "a repair ended with no push");
  assert.equal(before(row("fix.done", -1, { pushed_head_sha: SHA("b") }), row("fix.dispatch", -2)), "a repair was pushed");
  assert.equal(before(row("fix.stood_down", -1)), "a repair stood down");
  assert.equal(before(row("fix.stood_down", -1, { outcome: "handed_off" })), "no repair had started");
  const refused = (reason: string, more: object = {}) => before(row("fix.dispatch", -3), row("fix.commit_refused", -2, { reason, ...more }), row("fix.done", -1));
  assert.equal(refused("fix-round-assertion-drop: test/a.test.ts"), "the check on older tests refused a repair");
  assert.equal(refused("gate-loosening: scripts/x.mjs"), "the check on loosened gates refused a repair");
  assert.equal(refused("edits outside the declared files: src/a.ts"), "the task's file list refused a repair");
  assert.equal(refused("anything", { undeclared: ["src/a.ts"] }), "the task's file list refused a repair");
  assert.equal(refused("branch moved"), "another rule refused a repair");
  assert.equal(handRepairKey("an older test", "the check on older tests refused a repair"), OLDER);
  assert.notEqual(handRepairKey("an older test", "the check on loosened gates refused a repair"), OLDER);
});

test("W1-T19795: a hand push whose change is known is charged to its own class, never to the defect before it", () => {
  const records: LedgerRecord[] = [
    { step: "sweep.disposed", pr_number: 10, ts: iso(-10), blocker: "own-red", blocker_owner: "fix-lane", reason: "coverage-shard failed", head_sha: "h10" },
    { step: "fix.commit_refused", pr_number: 10, ts: iso(-9), reason: "branch moved during fix round" },
    { step: "pr.terminal", pr_number: 10, ts: iso(-1) },
  ];
  const known: OperatorIntervention = { ...push(10, -5, SHA("a")), change: "an older test" };
  const hours = (i: OperatorIntervention, key: string) =>
    fixLaneInventoryOf(records, [], new Map(), readOf([{ ...i, evidence: { ...i.evidence, files: [PATHS.older] } }]), NOW).charges.filter(c => c.key === key).reduce((sum, c) => sum + c.hours, 0);
  assert.equal(hours(known, OLDER), OPERATOR_INTERVENTION_HOURS, "the price of one hand action, and no wait: the push ended it");
  assert.equal(hours(known, "commit-refused:branch moved during fix round"), 8, "the defect keeps the hours it blocked");
  assert.equal(hours({ ...known, change: undefined }, "commit-refused:branch moved during fix round"), 8 + OPERATOR_INTERVENTION_HOURS, "an unread push is charged as before");
  const inv = fixLaneInventoryOf(records, [], new Map(), readOf([{ ...known, evidence: { ...known.evidence, files: ["a", "b", "c", "d", "e", "f"].map(f => `test/${f}.test.ts`) } }]), NOW);
  assert.match(inv.charges.find(c => c.key === OLDER)!.reason,
    /^commit aaaaaaaaa pushed to a fleet PR by hand, changing an older test \(test\/a.*, …\); before it, another rule refused a repair; .* held by own-red: coverage-shard failed$/);
  assert.equal(inv.interventions.fresh[0]!.cause_class, OLDER, "and the ledger row names the same class");
});

test("W1-T19795: hand pushes are found on every fleet pull request of the window, also where the fix lane has no defect on record", async (t) => {
  const fleet = { login: "remudero-fleet" }, person = { login: "craigoley" };
  const by = (login: string, hours: number) => ({ commit: { committedDate: iso(hours), author: { name: login, user: { login } } } });
  const pr = (number: number, commits: ListedPullRequest["commits"], author = fleet): ListedPullRequest =>
    ({ number, headRefName: `run-W1-T${number}-1`, author, createdAt: iso(-20), state: "MERGED", mergedAt: iso(-1), commits });
  const nodes = [
    pr(1, { totalCount: 2, nodes: [by("remudero-fleet", -21), by("craigoley", -5)] }),
    pr(2, { totalCount: 2, nodes: [by("craigoley", -21), by("remudero-fleet", -5)] }), // before it opened: the fleet's own start
    pr(3, { totalCount: 40, nodes: [by("remudero-fleet", -5)] }), // more commits than the list shows
    pr(4, { totalCount: 1, nodes: [by("craigoley", -5)] }, person), // a person's own pull request
  ];
  const detail = (n: number) => ({ author: fleet, state: "MERGED", mergedAt: iso(-1), mergedBy: person, commits: { nodes: [
    { commit: { oid: SHA(String(n)), committedDate: iso(-5), message: "fix", parents: { totalCount: 1, nodes: [{ oid: SHA("f") }] }, author: { name: "craigoley", user: person } } }] } });
  const { read, calls } = await withGh(t, [
    { when: "pullRequests(first:100", stdout: JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes } } } }) },
    { when: "p1:pullRequest", stdout: JSON.stringify({ data: { repository: { p1: detail(1), p3: detail(3) } } }) },
  ], async calls => ({ read: await readOperatorInterventions({ owner: "acme", repo: "remudero" }, [], NOW - 14 * DAY), calls: calls() }));
  assert.deepEqual(read.ok && read.interventions.map(i => [i.pr, i.kind]), [[1, "push"], [3, "push"]], "only pushes: how a person merged such a pull request is not asked here");
  assert.deepEqual(read.ok && read.mergedFleet?.map(m => m.pr), [1, 2, 3]);
  assert.match(calls[0]!, /commits\(last:20\) \{ totalCount nodes \{ commit \{ committedDate author/);
});

test("W1-T19795: a commit is read from GitHub once, and one GitHub no longer has is not asked for again", async (t) => {
  const sources = { owner: "acme", repo: "remudero" }, read = readOf([push(10, -5, SHA("a")), push(11, -6, SHA("b"), SHA("e"))], [[10, -1], [11, -1], [12, -1]]);
  const { first, second, calls } = await withGh(t, [
    { when: `commits/${SHA("a")}`, stdout: JSON.stringify({ files: [{ filename: PATHS.older, status: "modified", additions: 1, deletions: 1 }] }) },
    { when: `compare/main...${SHA("f")}`, stdout: JSON.stringify({ files: [{ filename: PATHS.own }] }) },
    { when: `compare/main...${SHA("e")}`, stderr: "gh: Not Found (HTTP 404)", exit: 1 },
  ], async calls => {
    const first = await withHandChanges(sources, read, EMPTY, [], NOW - 14 * DAY, NOW);
    const asked = calls().length;
    const second = await withHandChanges(sources, read, first.book, [], NOW - 14 * DAY, NOW);
    assert.equal(calls().length, asked, "the second pass asks nothing");
    return { first, second, calls: calls() };
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(first.read.ok && first.read.interventions.map(i => [i.change, i.evidence?.files]), [["an older test", [PATHS.older]], [undefined, undefined]]);
  assert.deepEqual(first.book.days[iso(-1).slice(0, 10)], { merged: 3, repaired: { [OLDER]: 1 } });
  assert.deepEqual(second, first);
});

test("W1-T19795: when GitHub does not answer, the pushes stay unnamed, the day counts stand and the pass stops asking", async () => {
  const day = iso(-1).slice(0, 10), kept: HandRepairBook = { days: { [day]: { merged: 7, repaired: { [CODE]: 2 } } }, commits: {} };
  const logs: Array<[string, unknown]> = [];
  let asked = 0;
  const read = readOf([1, 2, 3, 4].map(n => push(n, -5, SHA(String(n)))), [[1, -1]]);
  const sources = { owner: "acme", repo: "remudero", changeFiles: async () => { asked += 1; throw new Error("HTTP 502"); }, commitFiles: async () => [] };
  const answer = await withHandChanges(sources, read, kept, [], NOW - 14 * DAY, NOW, (step, extra) => logs.push([step, extra]));
  assert.equal(asked, 4, "two pull requests, each asked twice");
  assert.deepEqual(answer, { read, book: kept, unanswered: "HTTP 502" });
  assert.equal(answer.book, kept, "an unchanged book is not written again");
  assert.deepEqual(logs, [["fix-lane.hand_repairs_unread", { prs: [1, 2, 3, 4], reason: "HTTP 502" }]]);
  const unknown: InterventionRead = { ok: false, reason: "no answer" };
  assert.deepEqual(await withHandChanges(sources, unknown, kept, [], 0, NOW), { read: unknown, book: kept });
});

test("W1-T19795: once GitHub stopped answering, the reader of the commit files asks for nothing either", async (t) => {
  let asked = 0;
  const read = readOf([1, 2, 3, 4].map(n => push(n, -5, SHA(String(n)))), [[1, -1]]);
  const { spec } = garden(t, { interventions: () => read, changeFiles: async () => { throw new Error("HTTP 502"); }, commitFiles: async () => { asked += 1; return []; } });
  const inv = await spec.inventoryAsync!() as FixLaneInventory;
  assert.equal(asked, 0);
  assert.deepEqual(inv.interventions.fresh.map(row => row.evidence?.files_unread), Array(4).fill("HTTP 502"));
});

test("W1-T19795: a pull request merged by a merge commit is compared with the base it kept", async (t) => {
  const named = async (base: string) => {
    let answer!: Awaited<ReturnType<typeof withHandChanges>>;
    const logs: string[] = [];
    await withGh(t, [{ when: "compare/main", stdout: JSON.stringify({ files: [] }) }, { when: "pulls/10", stdout: base },
      { when: `compare/${SHA("b")}`, stdout: JSON.stringify({ files: [{ filename: PATHS.own }] }) },
      { when: "commits/", stdout: JSON.stringify({ files: [{ filename: PATHS.own, status: "modified" }] }) }], async () => {
      answer = await withHandChanges({ owner: "acme", repo: "remudero" }, readOf([push(10, -5, SHA("a"))]), EMPTY, [], 0, NOW, (_step, extra) => logs.push(String(extra?.reason)));
    });
    return { change: answer.book.commits[SHA("a")]?.change, logs };
  };
  assert.deepEqual(await named(JSON.stringify({ base: { sha: SHA("b") } })), { change: "code of its own", logs: [] });
  assert.deepEqual(await named("{}"), { change: undefined, logs: ["pull request 10 answered no base commit"] });
});

test("W1-T19795: an answer without a file list names no class", async (t) => {
  for (const [bad, said] of [["compare/", /comparison of f+ with main answered no file list/], ["commits/", /commit a+ answered no file list/]] as const) {
    const logs: string[] = [];
    await withGh(t, [{ when: bad, stdout: "{}" }, { when: "compare/", stdout: JSON.stringify({ files: [{ filename: PATHS.own }] }) }], () =>
      withHandChanges({ owner: "acme", repo: "remudero" }, readOf([push(10, -5, SHA("a"))]), EMPTY, [], 0, NOW, (_step, extra) => logs.push(String(extra?.reason))));
    assert.match(logs.join(), said);
  }
});

test("W1-T19795: the count of a day outlives the window, and a later, partial read of it does not lower it", (t) => {
  const at = (daysAgo: number) => fixedClock(NOW - daysAgo * DAY).iso().slice(0, 10);
  const kept: HandRepairBook = { days: { [at(50)]: { merged: 9, repaired: {} }, [at(30)]: { merged: 9, repaired: { [CODE]: 1 } }, [at(12)]: { merged: 9, repaired: { [CODE]: 1 } } },
    commits: { old: { at: iso(-50 * 24), change: null, files: [] }, young: { at: iso(-24), change: "an older test", files: [] } } };
  const merged = [{ pr: 1, mergedMs: NOW - 12 * DAY, keys: [] }, { pr: 2, mergedMs: NOW - 2 * DAY, keys: [OLDER, OLDER, CODE] }, { pr: 3, mergedMs: NOW - 14 * DAY, keys: [CODE] }];
  const book = countHandRepairs(kept, merged, NOW - 14 * DAY, NOW);
  assert.equal(book.days[at(50)], undefined);
  assert.deepEqual([book.days[at(30)], book.days[at(12)]], [kept.days[at(30)], kept.days[at(12)]]);
  assert.deepEqual(book.days[at(2)], { merged: 1, repaired: { [OLDER]: 1, [CODE]: 1 } }, "a pull request counts once in a class");
  assert.deepEqual(book.days[at(1)], { merged: 0, repaired: {} });
  assert.equal(book.days[at(14)], undefined, "the day the window starts in is only partly read");
  assert.deepEqual(Object.keys(book.commits), ["young"]);
  const dir = tmp(t);
  assert.deepEqual(readHandRepairBook(dir), EMPTY);
  writeFileSync(join(dir, HAND_REPAIR_BOOK_FILE), "{ torn");
  assert.deepEqual(readHandRepairBook(dir), EMPTY);
});

test("W1-T19795: a remedy holds only when its class became rarer per merged pull request, and fell more than the untouched classes", () => {
  const merge = NOW - 15 * DAY, none = new Set<string>();
  const judged = (after: Record<string, number>, now = NOW, touched = none) =>
    judgeHandRepairRemedy(bookOf(ago => ({ merged: 100, repaired: ago > 15 ? { [OLDER]: 6, [CODE]: 6 } : after })), OLDER, touched, merge, now);
  assert.equal(judged({ [OLDER]: 1, [CODE]: 6 }).verdict, "credit");
  assert.equal(judged({ [OLDER]: 6, [CODE]: 6 }).verdict, "debit");
  const quiet = judged({ [OLDER]: 1, [CODE]: 1 });
  assert.equal(quiet.verdict, "pending", "a week without anyone at the keyboard makes every class rarer");
  assert.match(quiet.reason, /the untouched classes fell too/);
  const alone = judged({ [OLDER]: 1, [CODE]: 1 }, NOW, new Set([CODE]));
  assert.equal(alone.verdict, "unmeasurable", "without a comparison a fall is no proof");
  assert.match(alone.reason, /too few to compare with/);
  const few = (othersAfter: number) => judgeHandRepairRemedy(bookOf(ago => ({ merged: 100, repaired: ago > 15
    ? { [OLDER]: 6, ...(ago > 25 && ago <= 29 ? { [CODE]: 1 } : {}) } : { [OLDER]: 1, [CODE]: othersAfter } })), OLDER, none, merge, NOW);
  assert.match(few(0).reason, /^only 4 hand repair/);
  assert.equal(few(0).verdict, "unmeasurable", "four untouched repairs that fell to zero fell further");
  assert.equal(few(6).verdict, "credit", "the untouched classes rose, however few they were before");
  assert.equal(judged({ [OLDER]: 60, [CODE]: 6 }, merge + 6 * DAY).verdict, "pending", "no verdict before seven whole days");
  assert.equal(judged({ [OLDER]: 0, [CODE]: 6 }, merge).verdict, "pending");
});

test("W1-T19795: the overseer gets the verdict once there is one, beside how many untouched classes fell as far", () => {
  const mergedMs = NOW - 15 * DAY, remedy = { taskId: "W1-T9100", key: OLDER, mergedMs };
  const book = bookOf(ago => ({ merged: 100, repaired: ago > 15 ? { [OLDER]: 6, [CODE]: 6, [LIST]: 5 } : { [OLDER]: 1, [CODE]: 6, [LIST]: 0 } }));
  assert.deepEqual(handRepairResults(book, [remedy], NOW), [{ task_id: "W1-T9100", cause: OLDER, before: 0.06, after: 0.01, compared: 2, fellAsFar: 1, verdict: "credit" }]);
  assert.deepEqual(handRepairResults(book, [{ ...remedy, mergedMs: NOW - DAY }], NOW), [], "no verdict yet");
  assert.deepEqual(handRepairResults(book, [{ ...remedy, mergedMs: NOW - 60 * DAY }], NOW), [], "too old to read");
  assert.deepEqual([...touchedClasses([remedy, { taskId: "b", key: CODE, mergedMs: NOW - DAY }, { taskId: "c", key: LIST, mergedMs: NOW - 40 * DAY }], mergedMs, NOW)], [OLDER, CODE]);
});

function garden(t: TestContext, over: Partial<FixLaneSources> = {}) {
  const root = tmp(t), logs: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  const deps: GardenerDeps = { repoRoot: root, stateDir: root, clock: fixedClock(NOW), log: (step, fields) => { logs.push({ step, fields }); },
    openWorkspace: () => { throw new Error("unexpected workspace"); } };
  const read = readOf([push(10, -30, SHA("a")), push(11, -29, SHA("b"))], [[10, -28], [11, -28], [12, -27]]);
  const spec = fixLaneGardenSpec(deps, { owner: "acme", repo: "remudero", mintTaskId: () => "W1-T9101", ledgerRecords: () => [], planState: () => ({ tasks: [] }),
    prOutcomes: () => new Map(), interventions: () => read, changeFiles: async () => [PATHS.own], commitFiles: async () => [{ path: PATHS.older, status: "modified" }],
    ownerSearch: { filesContaining: () => [], fileExists: () => true }, ...over });
  return { root, logs, spec };
}

/** Hand pushes to three merged pull requests: one more than {@link garden} holds. */
const threeRepairs = (): InterventionRead => readOf([push(10, -30, SHA("a")), push(11, -29, SHA("b")), push(12, -28.5, SHA("c"))], [[10, -28], [11, -28], [12, -28]]);

test("W1-T19795: a pass drafts one remedy for the costliest class, and reports how often people repaired by hand", async (t) => {
  const { root, logs, spec } = garden(t, { interventions: () => threeRepairs() });
  const inv = await spec.inventoryAsync!();
  assert.equal(inv.next?.origin, `fix-lane:${OLDER}`);
  spec.scorecard(inv, { actions: [] } as never);
  assert.deepEqual(readHandRepairBook(root).days[iso(-28).slice(0, 10)], { merged: 3, repaired: { [OLDER]: 3 } });
  assert.deepEqual(logs.find(l => l.step === "fixlane.hand_repairs")?.fields, { day: iso(-28).slice(0, 10), merged: 3, repaired: { [OLDER]: 3 } });
  assert.match(readFileSync(join(root, FIXLANE_REPORT_FILE), "utf8"), /\| 2026-11-29 \| 3 \| an older test 3 \|/);
});

test("a hand-repair class is filed only on repairs of one shared file, and skipped with its reason otherwise", async (t) => {
  const skipReason = async (over: Partial<FixLaneSources>) => {
    const { logs, spec } = garden(t, over);
    const inv = await spec.inventoryAsync!();
    assert.equal(inv.next, undefined);
    assert.equal(inv.ladder[0]!.state, "skipped");
    assert.equal((inv as FixLaneInventory).interventions.total, inv.charges.length, "the repairs are still counted");
    return String(logs.find(l => l.step === "fix-lane.cause_skipped")?.fields?.reason);
  };
  const none = /no test, list or document was repaired by hand in 3 pull requests/;
  assert.match(await skipReason({}), none, "one file in two pull requests is no cause yet");
  assert.match(await skipReason({ interventions: () => threeRepairs(), commitFiles: async oid => [{ path: `test/${oid[0]}.test.ts`, status: "modified" }] }), none,
    "three repairs of three files share nothing");
  assert.match(await skipReason({ interventions: () => threeRepairs(), commitFiles: async () => [{ path: PATHS.own, status: "modified" }] }), none,
    "every change touches the largest modules, so repairing one names no cause");

  const charge = (pr: number, files?: string[]) => ({ pr, key: LIST, start: NOW, end: NOW, hours: 4, reason: "", owner: "fix-lane", ...(files ? { files } : {}) });
  const shared = [charge(1, ["docs/index.json"]), charge(2, ["docs/index.json", "docs/a.md"]), charge(3, ["docs/index.json"])];
  assert.deepEqual(repairsWithOneCause([charge(4, ["docs/b.md"]), ...shared, charge(5)]), { charges: shared }, "the task cites only the repairs that share the file");
  assert.ok("none" in repairsWithOneCause([shared[0]!, shared[1]!, charge(2, ["docs/index.json"])]), "two pushes to one pull request count once");
});

test("W1-T19795: a merged remedy of a hand-repair class is judged by the rate, and never by its share of hours", async (t) => {
  const measured = async (records: LedgerRecord[]) => {
    const { root, spec } = garden(t, { planState: () => ({ tasks: [REMEDY] }), ledgerRecords: () => records });
    writeFileSync(join(root, HAND_REPAIR_BOOK_FILE), JSON.stringify(bookOf(ago => ({ merged: 100, repaired: ago > 15 ? { [OLDER]: 6, [CODE]: 6 } : { [OLDER]: 1, [CODE]: 6 } }))));
    const inv = await spec.inventoryAsync!() as Inventory;
    const rung = inv.ladder.find(l => l.cause === OLDER)!;
    assert.equal(rung.state, "resolved");
    assert.match(rung.effect!.reason, /hand repairs per merged fleet pull request/);
    assert.deepEqual(inv.remedies, [], "the hour-based comparison leaves it out");
    return (spec.scorecard(inv, { actions: [] } as never) as { results?: LadderResult[] }).results?.map(r => [r.task_id, r.verdict]);
  };
  const filing = { step: "fix-lane.scorecard", ts: iso(-20 * 24), pr_url: "https://github.com/acme/remudero-ops/pull/9", next: { origin: REMEDY.origin, rung: 1 } };
  assert.deepEqual(await measured([filing]), [["W1-T9100", "credit"]]);
  assert.equal(await measured([]), undefined, "a person's remedy is measured too, and its verdict is not this gardener's");
});

const actionFor = (key: string, rung = 1): FlowAction => ({ class: "draft", target: `fix-lane:${key}`, origin: `fix-lane:${key}`, rung, reason: "it cost 8 PR-hours", population: [8],
  price: { key, hours: 8, prs: 2, owners: ["fix-lane"] },
  charges: [10, 11].map(pr => ({ pr, key, start: NOW, end: NOW, hours: 4, reason: `repair ${pr}`, owner: "fix-lane" })) } as unknown as FlowAction);

test("W1-T19795: the remedy starts at the step that owns the class, and says what it may not do", () => {
  const search = { filesContaining: () => { throw new Error("no text search runs"); }, fileExists: () => true };
  const text = draftShard(actionFor(OLDER), "W1-T9101", search, FIX_LANE_LADDER);
  assert.match(text, /src\/lib\/build-test-scope\.ts/);
  assert.match(text, /may not loosen a check, and may not stop a person\s+from pushing/);
  assert.match(text, /per merged fleet pull request/);
  assert.doesNotMatch(text, /share of (?:total )?PR-hours/);
  assert.ok(text.indexOf("repair 11") < text.indexOf("repair 10"), "the newest repairs come first");
  assert.match(draftShard(actionFor(OLDER, 2), "W1-T9101", search, FIX_LANE_LADDER), /src\/lib\/fix-test-scope\.ts/, "the second remedy starts elsewhere");
  assert.throws(() => draftShard(actionFor(OLDER), "W1-T9101", { ...search, fileExists: () => false }, FIX_LANE_LADDER), /no source owner found .* is gone/);
  assert.equal(handRepairRules("same-red-set"), undefined, "every other class keeps the ladder's own way");
});

test("W1-T19795: a repair the check on loosened gates had refused goes to the operator as a question, never as a task", async (t) => {
  const asked: string[] = [];
  const { spec } = garden(t, { escalate: e => { asked.push(e.detail); return "https://github.com/acme/remudero/issues/1"; }, ledgerRecords: () => [10, 11].flatMap(pr => [
    { step: "fix.commit_refused", pr_number: pr, ts: iso(-31), reason: "gate-loosening: scripts/x.mjs" }, { step: "pr.terminal", pr_number: pr, ts: iso(-30.9) }]) });
  const inv = await spec.inventoryAsync!();
  assert.equal(inv.next?.origin, `fix-lane:${OLDER} after the check on loosened gates refused a repair`);
  assert.match(inv.next!.escalation!, /needs the operator's yes/);
  spec.apply({ root: "", branch: "b" } as never, { actions: [inv.next!] } as never, {}, []);
  assert.match(asked.join(), /needs the operator's yes/);
});

test("W1-T19795: the lessons drawn from hand fixes leave these classes to this gardener", () => {
  const row = (n: number, cause_class: string) => ({ at: iso(-n), surface: "pr" as const, action: "push", target: `pr#${n}@${n}`, actor: "craigoley", cause_class, source: "github", evidence: { files: [PATHS.own] } });
  const rows = [1, 2, 3].flatMap(n => [row(n, CODE), row(n + 10, "own-red:fix-lane")]);
  assert.deepEqual(qualifyingHandFixClasses({ rows, now: new Date(NOW) }, []).map(c => c.cause), ["own-red:fix-lane"]);
});

test("raw intervention parsing classifies a merge by its parents without attaching file evidence", () => {
  const commit = (oid: string, parents: number, message: string) => ({ commit: { oid: SHA(oid), committedDate: iso(-5), message,
    parents: { totalCount: parents, nodes: [{ oid: SHA("f") }] }, author: { user: { login: "craigoley" } } } });
  const found = interventionsFromPullRequest(10, { author: { login: "remudero-fleet" }, state: "OPEN", commits: { nodes: [
    commit("a", 2, "chore: merge main into W1-T9100"), commit("b", 2, "chore: take in the refreshed branch"),
    commit("c", 2, "Merge branch 'main' into run-W1-T9100-1"), commit("d", 1, "chore: merge main into the list by hand")] } }, 0);
  assert.deepEqual(found.map(i => i.kind), ["update-branch", "update-branch", "update-branch", "push"]);
  assert.deepEqual(found.filter(i => i.evidence !== undefined).map(i => i.evidence!.commit), [SHA("d")], "raw parsing leaves merge file evidence to the collector");
});

function handCommitNode(oid: string, prior: string, parents: number) {
  return { commit: { oid, committedDate: iso(-5), parents: { totalCount: parents, nodes: [{ oid: prior }] },
    author: { user: { login: "craigoley" } } } };
}

const fleetNode = (commit: ReturnType<typeof handCommitNode>) => ({
  author: { login: "remudero-fleet" }, state: "MERGED", commits: { nodes: [commit] },
});

function handMerge(t: TestContext, conflict: boolean, readFromClone = false) {
  const repo = gitRepo({ scope: t });
  const edit = (path: string, content: string) => writeFileSync(join(repo.dir, path), `${content}\n`);
  edit("README.md", "base");
  repo.git("add", "README.md");
  repo.git("commit", "-m", "base");
  repo.git("switch", "-c", "fleet");
  edit("README.md", "fleet side");
  repo.git("commit", "-am", "fleet change");
  const prior = repo.git("rev-parse", "HEAD");
  const reader = readFromClone ? gitRepo({ scope: t, cloneFrom: repo.dir }) : repo;
  repo.git("switch", "main");
  edit("incoming.txt", "incoming only");
  repo.git("add", "incoming.txt");
  if (conflict) edit("README.md", "incoming side");
  repo.git("commit", "-am", "incoming changes");
  repo.git("switch", "fleet");
  if (conflict) {
    assert.throws(() => repo.git("merge", "--no-ff", "main"));
    edit("README.md", "hand resolution");
    repo.git("commit", "-am", "resolve conflict");
  } else {
    repo.git("merge", "--no-ff", "--no-edit", "main");
  }
  return { repoRoot: reader.dir, commit: handCommitNode(repo.git("rev-parse", "HEAD"), prior, 2), prior };
}

test("W1-T20012 counts a merge-only hand repair from resolution files", async (t) => {
  const { repoRoot, commit, prior } = handMerge(t, true, true);
  const pr = { ...fleetNode(commit), number: 10, createdAt: iso(-20), mergedAt: iso(-1) };
  const sources = { owner: "acme", repo: "remudero", repoRoot,
    changeFiles: async (head: string) => { assert.equal(head, prior); return ["README.md"]; },
    commitFiles: async () => assert.fail("merge resolutions use Git's replay") };
  const read = await withGh(t, [
    { when: "pullRequests(first:100", stdout: JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [pr] } } } }) },
    { when: "p10:pullRequest", stdout: JSON.stringify({ data: { repository: { p10: pr } } }) },
  ], () => readOperatorInterventions(sources, [], NOW - 14 * DAY));
  const result = await withHandChanges(sources, read, EMPTY, [], NOW - 14 * DAY, NOW);
  assert.deepEqual(result.read.ok && result.read.interventions.map(i => [i.kind, i.evidence?.files, i.evidence?.prior_head]),
    [["update-branch", ["README.md"], prior]]);
  assert.deepEqual(result.book.days[iso(-1).slice(0, 10)], { merged: 1, repaired: { [LIST]: 1 } });
  const inventory = fixLaneInventoryOf([], [], new Map(), result.read, NOW);
  assert.deepEqual(inventory.interventions.fresh.map(row => row.evidence?.files), [["README.md"]]);
  assert.equal(inventory.interventions.total, 0, "the wider scan keeps its existing pricing population");
  assert.deepEqual(await withHandChanges({ ...sources, changeFiles: async () => assert.fail("cached resolution") },
    read, result.book, [], NOW - 14 * DAY, NOW), result);
});

test("W1-T20012 keeps clean branch refreshes out of hand repairs", async (t) => {
  const { repoRoot, commit } = handMerge(t, false);
  const read = readOf(interventionsFromPullRequest(10, fleetNode(commit), 0), [[10, -1]]);
  const result = await withHandChanges({ owner: "acme", repo: "remudero", repoRoot,
    changeFiles: async () => assert.fail("a clean refresh needs no baseline file list") }, read, EMPTY, [], NOW - 14 * DAY, NOW);
  assert.deepEqual(result.read, read);
  assert.equal(read.ok && read.interventions[0]?.kind, "update-branch");
  assert.equal(read.ok && read.interventions[0]?.evidence, undefined);
  assert.deepEqual(result.book.commits[commit.commit.oid]?.files, []);
  assert.deepEqual(result.book.days[iso(-1).slice(0, 10)], { merged: 1, repaired: {} });
});

test("W1-T20012 preserves ordinary hand push file evidence", async () => {
  const oid = SHA("a"), prior = SHA("f");
  const read = readOf(interventionsFromPullRequest(10, fleetNode(handCommitNode(oid, prior, 1)), 0), [[10, -1]]);
  const result = await withHandChanges({ owner: "acme", repo: "remudero",
    changeFiles: async head => { assert.equal(head, prior); return [PATHS.own]; },
    commitFiles: async head => { assert.equal(head, oid); return [{ path: PATHS.own, additions: 3, deletions: 2 }]; } },
  read, EMPTY, [], NOW - 14 * DAY, NOW);
  assert.deepEqual(result.read.ok && result.read.interventions[0]?.evidence,
    { commit: oid, prior_head: prior, files: [PATHS.own], files_total: 1, insertions: 3, deletions: 2 });
  assert.deepEqual(result.book.days[iso(-1).slice(0, 10)], { merged: 1, repaired: { [CODE]: 1 } });
});

test("W1-T20012 leaves unsupported merges unread and preserves day counts", async (t) => {
  const { repoRoot, commit, prior } = handMerge(t, true);
  const day = iso(-1).slice(0, 10), kept: HandRepairBook = { days: { [day]: { merged: 4, repaired: { [LIST]: 2 } } }, commits: {} };
  for (const unread of [handCommitNode(commit.commit.oid, prior, 3), handCommitNode(commit.commit.oid, SHA("f"), 2)]) {
    const read = readOf(interventionsFromPullRequest(10, fleetNode(unread), 0), [[10, -1]]);
    const reasons: unknown[] = [];
    const result = await withHandChanges({ owner: "acme", repo: "remudero", repoRoot }, read, kept, [], 0, NOW,
      (_step, extra) => reasons.push(extra?.reason));
    assert.deepEqual(result, { read, book: kept });
    assert.match(String(reasons[0]), /parents? (?:information for|for) merge/);
  }
});
