// W1-T17902: a session's complete task draft is filed by the host through the task-files landing. The repositories, the
// landing, its queue and the feedback queue are real; only GitHub, the id reservation and the catalog read are stood in for.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";

import { newFeedbackIdsOldestFirst, refreshFeedbackFromMain } from "#src/lib/auto-triage.js";
import { fixedClock } from "#src/lib/clock.js";
import { captureFeedback, setFeedbackStatus, type FeedbackEntry } from "#src/lib/feedback.js";
import { landTaskFilesAsync, readQueuedFeedbackRecords, stagedTaskFiles, type LandTaskFilesOpts } from "#src/lib/feedback-landing.js";
import { gardenStatePath } from "#src/lib/gardener.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { needsMachineJudgement } from "#src/lib/machine-filing-judge.js";
import { loadPlanFromYaml, parseTasksFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { PLAN_GARDEN_CLASSES, PLAN_STATE_AGREEMENT_STEP } from "#src/lib/plan-gardener.js";
import type { PlanDestinationRepositoryRead } from "#src/lib/plan-destination.js";
import { buildRegisteredGarden, withSessionDrafts } from "#test/helpers/run-task-test.js";
import { runSessionDraftPass, sessionDraftGit, sessionDraftsDue, type SessionDraftPorts } from "#src/lib/triage-session-drafts.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const ENTRY = "fb-1798000000000-aaaaaa";
const ORIGIN = `session-draft:${ENTRY}`;
const PRIVILEGED = ".github/workflows/ci.yml";

const draftOf = (over: Record<string, unknown> = {}): string => stringify([{
  title: "The wave counter shows the current wave", repo: "remudero", depends_on: [], priority: 1, type: "implement",
  files: ["src/hud.ts", "test/hud/the-wave-counter-shows-the-current-wave.test.ts"],
  design: "NO-INVARIANTS: the counter is new.\n",
  acceptance: [{ claim: "the counter shows the current wave", proof: "unit test: the counter shows the current wave" }],
  rationale: "OBSERVED 2026-12-24: the counter stays at wave one.\n", ...over,
}]);

const entryOf = (draft: string | undefined, over: Partial<FeedbackEntry> = {}): FeedbackEntry => ({
  id: ENTRY, ts: "2026-12-24T00:00:00.000Z", raw: "file this task", attachments: [], origin: "cli", status: "new", proposal_pr: null,
  ...(draft === undefined ? {} : { task_draft: draft }), ...over,
});
const relOf = (id: string): string => `plan/feedback/${id}.yaml`;

/** A host whose plan destination is a real clone at `<root>/repos/ops`, with `entries` on its main. */
function host(t: TestContext, entries: FeedbackEntry[], catalog: Task[] = []) {
  const { dir: root } = ownedFixtureDir(t, "w1-t17902");
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const seed: Record<string, string> = { "plan/tasks.yaml": "[]\n", "README.md": "ops\n" };
  for (const entry of entries) seed[relOf(entry.id)] = stringify(entry);
  const { origin, clone } = originWithClone(join(root, "ops-repo"), { scope: t, seed });
  const at: PlanDestinationRepositoryRead = { outcome: "named", owner: "acme", repo: "ops", checkoutDir: clone.dir, kinds: ["task", "feedback"] };
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const reserved: string[] = [];
  const released: string[] = [];
  let now = Date.parse("2026-12-24T12:00:00Z");
  const world = { catalog: async (): Promise<Plan> => ({ tasks: catalog, byId: new Map(catalog.map((x) => [x.id, x])) }),
    reserve: async (): Promise<string> => { const id = `W1-T${90001 + reserved.length}`; reserved.push(id); return id; },
    preflight: undefined as LandTaskFilesOpts["planPrPreflight"], gh: undefined as undefined | (() => string) };
  const ports: SessionDraftPorts = {
    stateDir, stateRoot: root, repo: "remudero",
    log: (step, extra) => void rows.push({ step, ...extra }),
    destination: () => at, git: sessionDraftGit,
    catalog: () => world.catalog(), reserve: () => world.reserve(),
    pathExists: (path) => path === "src/hud.ts" || path === PRIVILEGED,
    release: async (id) => void released.push(id),
    land: (dest, input) => withLiveWritesAllowed(() => landTaskFilesAsync(dest.checkoutDir, [input], {
      stateRoot: root, targetRepository: { owner: "acme", repo: "ops" },
      planPrPreflight: world.preflight ?? (async () => ({ ok: true, failures: [], unreadable: [] })),
      log: (step, extra) => void rows.push({ step, ...extra }),
      gh: (args) => {
        if (args[0] === "pr" && args[1] === "create") return world.gh?.() ?? "https://github.com/acme/ops/pull/1";
        return "[]";
      },
    })),
    get clock() { return fixedClock(now); },
  };
  const answer = (id = ENTRY) => readQueuedFeedbackRecords(root).get(relOf(id)) as unknown as FeedbackEntry | undefined;
  const landedText = (): string => {
    const branches = origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n").filter((b) => b !== "main");
    assert.equal(branches.length, 1, "one landing branch");
    const file = origin.git("ls-tree", "-r", "--name-only", branches[0]!, "plan/tasks.d").trim();
    return origin.git("show", `${branches[0]}:${file}`);
  };
  return { root, stateDir, ports, world, rows, reserved, released, answer, landedText, clone, later: (ms: number) => void (now += ms),
    waits: () => rows.filter((r) => r.step === "session_draft.waiting").map((r) => String(r.reason)) };
}

test("W1-T17902 criterion 1: a complete session draft is filed under a host-reserved id its entry names", async (t) => {
  const f = host(t, [entryOf(draftOf({ id: "W1-T5" }).replace("  repo: remudero", "  repo: remudero # the harness"))]);
  await runSessionDraftPass(f.ports);
  assert.deepEqual(f.reserved, ["W1-T90001"]);
  const text = f.landedText();
  const [task] = parseTasksFromYaml(text, "landed");
  assert.match(text, /^- id: W1-T90001\n/, "the id opens the record");
  assert.deepEqual([task!.id, task!.origin, task!.verify, task!.author_class, task!.status], ["W1-T90001", ORIGIN, "human", "machine", "queued"]);
  assert.match(text, /repo: remudero # the harness/, "the draft's own comments stay");
  assert.equal(task!.acceptance!.length, 1);
  const entry = f.answer()!;
  assert.deepEqual([entry.status, entry.draft_outcome, entry.proposal_pr], ["accepted", "W1-T90001", "https://github.com/acme/ops/pull/1"]);
  assert.equal(entry.task_draft, entryOf(draftOf({ id: "W1-T5" }).replace("  repo: remudero", "  repo: remudero # the harness")).task_draft, "the draft is kept as sent");
});

test("W1-T17902 criterion 2: a draft cannot set its own verify, ruling or a lower risk", async (t) => {
  const f = host(t, [entryOf(draftOf({ verify: "auto", author_class: "operator", risk: "low", status: "merged", attempts: 4,
    risk_ruling: { verdict: "low", action: "proceed" }, files: [PRIVILEGED], operator_build: undefined, dispatch_hold: true }))]);
  await runSessionDraftPass(f.ports);
  const [task] = parseTasksFromYaml(f.landedText(), "landed");
  assert.deepEqual([task!.verify, task!.author_class, task!.risk, task!.band_meaning, task!.status, task!.attempts, task!.risk_ruling, task!.dispatch_hold],
    ["human", "machine", "high", "blast-radius", "queued", 0, undefined, true]);
  // A risk above the one its files earn is the session's to state.
  const g = host(t, [entryOf(draftOf({ risk: "high", band_meaning: "span" }))]);
  await runSessionDraftPass(g.ports);
  const [raised] = parseTasksFromYaml(g.landedText(), "landed");
  assert.deepEqual([raised!.risk, raised!.band_meaning], ["high", "span"]);
  // What only the operator grants is refused with its name, never dropped in silence.
  const h = host(t, [entryOf(draftOf({ expedite: "now", operator_build: true }))]);
  await runSessionDraftPass(h.ports);
  assert.deepEqual([h.answer()!.status, h.answer()!.draft_outcome, h.reserved],
    ["rejected", "task_draft sets expedite, operator_build, which only the operator or this host may set", []]);
});

test("W1-T17902 criterion 3: a refused draft reserves no id and its entry carries the reason", async (t) => {
  const twin = loadPlanFromYaml(draftOf({ id: "W1-T7", verify: "auto", risk: "low", status: "queued", attempts: 0, title: "The  wave counter shows the CURRENT wave" }), "twin").tasks;
  for (const [draft, reason, catalog] of [
    [draftOf(), /repeats the title of W1-T7/, twin],
    [draftOf({ acceptance: [{ claim: "it is good", proof: "grep: waveCounter in src/hud.ts" }] }), /grep-proof-bare-identifier/, []],
    [draftOf({ files: ["src/hud.ts", "test/hud/one.test.ts", "test/hud/two.test.ts"] }), /sizing: spans \d distinct/, []],
    [draftOf({ design: "It counts waves." }), /design-invariant-proof: /, []],
    [draftOf({ files: ["src/not-there.ts"] }), /machine-filing-admission: .*src\/not-there\.ts/, []],
    [`${draftOf()}${draftOf({ title: "Another" })}`, /exactly one task record/, []],
    ["- title: [", /not valid YAML/, []],
  ] as Array<[string, RegExp, Task[]]>) {
    const f = host(t, [entryOf(draft)], catalog);
    await runSessionDraftPass(f.ports);
    assert.deepEqual([f.answer()?.status, f.reserved, stagedTaskFiles(f.root)], ["rejected", [], []], String(reason));
    assert.match(f.answer()!.draft_outcome!, reason);
  }
  // Two drafts of one title in one pass: the second meets the first in the landing's queue.
  const second = entryOf(draftOf(), { id: "fb-1798000000001-bbbbbb" });
  const f = host(t, [entryOf(draftOf()), second]);
  f.world.gh = () => { throw new Error("GitHub is down"); };
  await runSessionDraftPass(f.ports);
  assert.equal(f.reserved.length, 1);
  assert.match(f.answer(second.id)!.draft_outcome!, /repeats the title of W1-T90001/);
});

test("W1-T17902 criterion 4: a repeated pass adopts the first filing", async (t) => {
  const f = host(t, [entryOf(draftOf())]);
  f.world.gh = () => { throw new Error("GitHub is down"); };
  await runSessionDraftPass(f.ports);
  assert.deepEqual([f.reserved, stagedTaskFiles(f.root).length, f.answer()], [["W1-T90001"], 1, undefined], "staged, and not yet answered");
  await runSessionDraftPass(f.ports);
  assert.deepEqual([f.reserved, stagedTaskFiles(f.root).length, f.released], [["W1-T90001"], 1, []], "no second id and no second file");
  assert.match(f.waits()[0]!, /W1-T90001 waits for its landing pull request/);
  // Once main holds the record, the entry names it.
  const [task] = parseTasksFromYaml(readFileSync(join(f.root, "state/task-files-landing-pending", stagedTaskFiles(f.root)[0]!.relPath), "utf8"), "staged");
  f.world.catalog = async () => ({ tasks: [task!], byId: new Map([[task!.id, task!]]) });
  await runSessionDraftPass(f.ports);
  assert.deepEqual([f.reserved.length, f.answer()!.status, f.answer()!.draft_outcome], [1, "accepted", "W1-T90001"]);
  assert.equal(await sessionDraftsDue(f.ports), false, "an answered draft is not due, though main still says new");
});

test("a record the landing refuses answers its entry with the reason and gives its id back, also after the entry was accepted", async (t) => {
  // Its own title: the landing remembers a green verdict by tree, so another test's tree would not be asked about again.
  const f = host(t, [entryOf(draftOf({ title: "The landing refuses this record" }))]);
  f.world.preflight = async () => ({ ok: false, unreadable: [], failures: [{ check: "lint-plan" as const, firstLine: "the record is wrong" }] });
  await runSessionDraftPass(f.ports);
  assert.deepEqual([f.answer()!.status, f.released], ["rejected", ["W1-T90001"]]);
  // The landing asks the plan lint which record is at fault, and its own words are the reason.
  assert.match(f.answer()!.draft_outcome!, /the plan preflight refused it: \[lint-plan\][^]*src\/hud\.ts/);

  const g = host(t, [entryOf(draftOf(), { status: "accepted", draft_outcome: "W1-T90001" })]);
  const aside = join(g.root, "state/task-files-landing-refused/plan/tasks.d/W1-T90001-x.yaml");
  mkdirSync(join(aside, ".."), { recursive: true });
  writeFileSync(aside, `- id: W1-T90001\n  origin: ${ORIGIN}\n`);
  writeFileSync(`${aside}.meta.json`, JSON.stringify({ reason: "the plan destination gate refused it" }));
  await runSessionDraftPass(g.ports);
  assert.deepEqual([g.answer()!.status, g.answer()!.draft_outcome], ["rejected", "the plan destination gate refused it"]);
});

test("W1-T18889 criterion 3: a rejected draft's reason names no id that was given back", async (t) => {
  const [other] = loadPlanFromYaml(draftOf({ id: "W1-T7", verify: "auto", risk: "low", status: "queued", attempts: 0, title: "Another task" }), "other").tasks;
  const f = host(t, [entryOf(draftOf({ title: "The landing refuses a record and quotes its id" }))], [other!]);
  f.world.preflight = async () => ({ ok: false, unreadable: [], failures: [{ check: "task-id-existence" as const, firstLine: "W1-T90001 stands beside W1-T7" }] });
  await runSessionDraftPass(f.ports);
  assert.deepEqual([f.answer()!.status, f.released], ["rejected", ["W1-T90001"]]);
  assert.match(f.answer()!.draft_outcome!, /W1-T<n> stands beside W1-T7/, "a filed task keeps its id, the returned one does not");
  assert.doesNotMatch(f.answer()!.draft_outcome!, /W1-T90001/);
});

test("W1-T17902 criterion 5: an unreadable catalog or failed reservation leaves the draft waiting", async (t) => {
  const f = host(t, [entryOf(draftOf())]);
  const { catalog, reserve } = f.world;
  f.world.catalog = async () => { throw new Error("ops said 502"); };
  await runSessionDraftPass(f.ports);
  await runSessionDraftPass(f.ports);
  assert.deepEqual(f.waits(), ["a task catalog could not be read: ops said 502"], "one row for one cause");
  f.world.catalog = catalog;
  f.world.reserve = async () => { throw new Error("origin refused the ref"); };
  await runSessionDraftPass(f.ports);
  assert.deepEqual(f.waits().slice(1), ["no task id could be reserved: origin refused the ref"]);
  assert.deepEqual([f.answer(), stagedTaskFiles(f.root), f.reserved], [undefined, [], []]);
  assert.equal(await sessionDraftsDue(f.ports), false, "it does not spin");
  f.later(15 * 60_000);
  assert.equal(await sessionDraftsDue(f.ports), true, "it is tried again");
  f.world.reserve = reserve;
  await runSessionDraftPass(f.ports);
  assert.equal(f.answer()!.status, "accepted");
  // A check that ran out of time says nothing about the draft.
  const g = host(t, [entryOf(draftOf({ title: "The landing has no time for this record" }))]);
  g.world.preflight = async () => ({ ok: true, failures: [], unreadable: [], timedOut: [{ check: "lint-plan" as const, firstLine: "no answer in time" }] });
  await runSessionDraftPass(g.ports);
  assert.deepEqual([g.answer(), g.released, g.waits().length], [undefined, ["W1-T90001"], 1]);
  // Another repository's draft is left for the host that files it.
  const h = host(t, [entryOf(draftOf({ repo: "wreckterra" }))]);
  await runSessionDraftPass(h.ports);
  assert.deepEqual([h.answer(), h.reserved, await sessionDraftsDue(h.ports)], [undefined, [], false]);
});

test("W1-T17902 criterion 6: the plan garden child runs the draft pass when the plan garden is not due", async (t) => {
  const f = host(t, [entryOf(draftOf())]);
  let ran = 0;
  const pass = withSessionDrafts(f.ports, Object.assign(() => void ran++, { due: () => false }));
  assert.equal(await pass.due!(), true, "a waiting draft makes the child due");
  await pass();
  assert.deepEqual([f.answer()!.status, ran], ["accepted", 1]);
  assert.equal(await pass.due!(), false, "with no draft left the garden's own answer stands");
  // A failed pass never costs the garden its turn.
  const broken = withSessionDrafts({ ...f.ports, git: () => async () => { throw new Error("no git"); } }, Object.assign(() => void ran++, { due: () => false }));
  assert.equal(await broken.due!(), false);
  await broken();
  assert.equal(ran, 2);
  assert.equal(f.rows.filter((r) => r.step === "session_draft.waiting" && /^the pass (failed|could not look for drafts): /.test(String(r.reason))).length, 2);

  // The registered plan garden carries it: its own due probe sees a draft on this host's plan destination.
  const g = host(t, [entryOf(draftOf())]);
  writeFileSync(join(g.stateDir, "plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: ["task", "feedback"] }));
  mkdirSync(join(g.root, "repos"), { recursive: true });
  g.clone.git("clone", "-q", g.clone.git("config", "remote.origin.url").trim(), join(g.root, "repos", "ops"));
  const garden = await buildRegisteredGarden("plan", { config: { root: g.root } as never, repoRoot: g.clone.dir, owner: "acme", repo: "remudero",
    log: () => {}, raiseDuplicate: () => "" });
  // Held in a filing retry wait, the garden is not due by itself, so only the waiting draft can make it due.
  writeFileSync(gardenStatePath(g.stateDir, "plan"), JSON.stringify({ classes: Object.fromEntries(PLAN_GARDEN_CLASSES.map((c) => [c, { alpha: 3, beta: 1 }])),
    lastCheap: "before", filingFailures: { count: 1, lastAt: new Date().toISOString(), reason: "x" } }));
  // Its two daily checks are done too: today's row and today's after-check day.
  const at = new Date().toISOString();
  writeFileSync(join(g.stateDir, "ledger.ndjson"), `${JSON.stringify({ ts: at, step: PLAN_STATE_AGREEMENT_STEP, day: at.slice(0, 10) })}\n`);
  writeFileSync(join(g.stateDir, "after-checks.json"), JSON.stringify({ day: at.slice(0, 10), judged: {} }));
  assert.equal(await garden.due!(), true);
  writeFileSync(join(g.stateDir, "plan-destination.json"), JSON.stringify({ repository: "acme/none", kinds: ["task", "feedback"] }));
  assert.equal(await garden.due!(), false, "control: the same garden with no draft in reach is not due");
  // A garden that is due says so at once, with no wait on git.
  assert.equal(withSessionDrafts({ ...g.ports, git: () => assert.fail("a due garden asks git nothing") }, Object.assign(() => {}, { due: () => true })).due!(), true);
});

test("W1-T17902 criterion 7: the filing judge selects every filed draft", async (t) => {
  const f = host(t, [entryOf(draftOf({ verify: "auto", risk_ruling: { verdict: "low", action: "proceed" } }))]);
  await runSessionDraftPass(f.ports);
  const [task] = parseTasksFromYaml(f.landedText(), "landed");
  assert.equal(needsMachineJudgement({ ...task!, sourcePath: "plan/tasks.d/W1-T90001-x.yaml" }), true);
});

test("W1-T17902 invariant: feedback with no draft is triaged and written as before", async (t) => {
  const plain = (n: number): FeedbackEntry => entryOf(undefined, { id: `fb-179800000000${n}-cccccc`, ts: `2026-12-24T00:00:0${n}.000Z`,
    raw: "the text says\ntask_draft: in the middle\n" });
  const f = host(t, [plain(2), plain(1), entryOf(draftOf())]);
  const before = stringify(plain(1));
  await runSessionDraftPass(f.ports);
  assert.deepEqual([...readQueuedFeedbackRecords(f.root).keys()], [relOf(ENTRY)], "only the draft's entry is answered");
  await refreshFeedbackFromMain(f.clone.dir);
  // With no plan destination switch on this host, every entry is triaged in its order, a draft included.
  assert.deepEqual(newFeedbackIdsOldestFirst(f.clone.dir), [ENTRY, plain(1).id, plain(2).id]);
  // On a host with the switch on, the drafts on the destination's main are passed over, and nothing else is.
  const { dir: home } = ownedFixtureDir(t, "w1-t17902-home");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root: f.root }));
  writeFileSync(join(f.stateDir, "plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: ["feedback"] }));
  mkdirSync(join(f.root, "repos"), { recursive: true });
  f.clone.git("clone", "-q", f.clone.git("config", "remote.origin.url").trim(), join(f.root, "repos", "ops"));
  const { dir: publicRoot } = ownedFixtureDir(t, "w1-t17902-public");
  const saved = process.env.HOME;
  t.after(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; });
  process.env.HOME = home;
  await refreshFeedbackFromMain(publicRoot);
  assert.deepEqual(newFeedbackIdsOldestFirst(publicRoot), [plain(1).id, plain(2).id]);
  if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
  // A status write that carries no draft answer adds no draft field.
  const path = join(f.clone.dir, relOf(plain(1).id));
  assert.equal(readFileSync(path, "utf8"), before);
  setFeedbackStatus(f.clone.dir, plain(1).id, "accepted");
  assert.deepEqual(Object.keys(parse(readFileSync(path, "utf8")) as object).filter((k) => k.startsWith("draft") || k === "task_draft"), []);
  const captured = captureFeedback(f.clone.dir, { raw: "plain", origin: "cli" });
  assert.ok(existsSync(join(f.clone.dir, relOf(captured.id))));
  assert.ok(!/draft/.test(readFileSync(join(f.clone.dir, relOf(captured.id)), "utf8")));
});
