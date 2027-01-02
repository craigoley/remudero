import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { daemonHoldRelease } from "#src/cli/commands/daemon.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import type { TaskFileInput, TaskFilesLandingResult } from "#src/lib/feedback-landing.js";
import { LOG_REQUEST_WORD_FIELDS } from "#src/lib/log-request.js";
import { mergedTaskIds } from "#src/lib/hold-readiness.js";
import { HOLD_RELEASE_FIRST_MS, HOLD_RELEASE_INTERVAL_MS, holdConditions, readHoldCondition, releasedRecordText, releaseFinishedHolds, startHoldRelease, type HoldPullRequest, type HoldReleasePorts } from "#src/lib/hold-release.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-23T14:00:00Z");
const record = (id: string, hold: string, status = "queued"): string => `- id: ${id}
  title: "A held fixture"
  repo: remudero
  depends_on: []
  status: ${status}
  dispatch_hold: true  # see the note
${hold}  attempts: 0
  note: |
    dispatch_hold: true is prose here, and it stays.
`;
const until = (...names: string[]): string => `  dispatch_hold_until: [${names.map((name) => JSON.stringify(name)).join(", ")}]\n`;
const live = (over: Partial<HoldPullRequest>): HoldPullRequest | undefined =>
  "state" in over && over.state === undefined ? undefined : { state: "OPEN", branch: "", draft: false, ownRepository: true, ...over };
const landing = (over: Partial<TaskFilesLandingResult> = {}): TaskFilesLandingResult =>
  ({ landed: [], waiting: [], refused: [], setAside: [], pushed: true, ...over });

/** Core main: #100 merged, W1-T1 built, W1-T2 only filed. The private catalog holds `records`. */
function world(records: Record<string, string>) {
  const core = gitRepo({ seedCommit: false, kind: "hold-release-core" });
  const commit = (path: string, subject: string, trailer?: string): void => {
    mkdirSync(join(core.dir, path, ".."), { recursive: true });
    writeFileSync(join(core.dir, path), subject);
    core.git("add", "-A");
    core.git("commit", "-q", "-m", subject, ...(trailer ? ["-m", trailer] : []));
  };
  commit("src/a.ts", "feat: the bundle starts (#100)");
  commit("src/b.ts", "feat: built", "Remudero-Task: W1-T1");
  commit("plan/tasks.d/W1-T2.yaml", "plan: file W1-T2 (W1-T2) (#101)", "Remudero-Task: W1-T2");
  commit("src/c.ts", 'Revert "feat: other (#102)" (#103)');
  core.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const origin = gitRepo({ seedCommit: false, kind: "hold-release-ops" });
  mkdirSync(join(origin.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(origin.dir, "plan", "tasks.d", "W1-T9-free.yaml"), record("W1-T9", "").replace("dispatch_hold: true  #", "origin: x  #"));
  for (const [name, text] of Object.entries(records)) writeFileSync(join(origin.dir, "plan", "tasks.d", name), text);
  origin.git("add", "-A");
  origin.git("commit", "-q", "-m", "plan");
  origin.git("branch", "-M", "main");
  origin.git("remote", "add", "origin", origin.dir);
  origin.git("fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const at = { owner: "o", repo: "ops", checkoutDir: origin.dir };
  const rows: Array<Record<string, unknown>> = [], landed: TaskFileInput[] = [], reports: Escalation[] = [];
  const deps: HoldReleasePorts = {
    destination: () => at, coreCheckout: core.dir, clock: fixedClock(NOW), staged: () => new Set(),
    openPullRequests: () => [], openPullRequestsReadAtMs: () => NOW, readOpenPullRequests: async () => { throw new Error("a recent list is not read again"); },
    branchMovedAtMs: async () => NOW,
    pullRequest: async (number) => live({ state: { 200: "OPEN", 201: "CLOSED", 202: "MERGED" }[number] }),
    land: async (_at, inputs) => { landed.push(...inputs); return landing({ landed: inputs.map((input) => input.relPath), prUrl: "https://github.com/o/ops/pull/1" }); },
    report: async (escalation) => { reports.push(escalation); },
    log: (step, fields) => void rows.push({ step, ...fields }),
  };
  return { core, at, deps, rows, landed, reports, close: () => { core.cleanup(); origin.cleanup(); } };
}

test("W1-T18356 criterion 1: a hold ends once every pull request and task it names has merged, and the record says why", async () => {
  const w = world({ "W1-T10-ready.yaml": record("W1-T10", until("remudero#100", "W1-T1")) });
  try {
    const settled = new Map<string, string>();
    await releaseFinishedHolds(w.deps, settled);
    assert.deepEqual(w.landed.map((input) => input.relPath), ["plan/tasks.d/W1-T10-ready.yaml"]);
    const reason = "2026-12-23: every condition is met (remudero#100, W1-T1)";
    assert.match(w.landed[0]!.content, /^  hold_released: "2026-12-23: every condition is met \(remudero#100, W1-T1\)"$/m);
    assert.doesNotMatch(w.landed[0]!.content, /^  dispatch_hold/m);
    assert.match(w.landed[0]!.content, /dispatch_hold: true is prose here, and it stays\./);
    assert.equal(w.landed[0]!.proof, 'grep: hold_released: "2026-12-23 in plan/tasks.d/W1-T10-ready.yaml');
    assert.deepEqual(w.rows, [{ step: "dispatch_hold.release", hold_task: "W1-T10", path: "plan/tasks.d/W1-T10-ready.yaml", outcome: "released",
      reason, conditions: { "remudero#100": "met", "W1-T1": "met" }, pr_url: "https://github.com/o/ops/pull/1" }]);
    w.deps.staged = () => new Set(["plan/tasks.d/W1-T10-ready.yaml"]);
    await releaseFinishedHolds(w.deps, settled);
    assert.equal(w.landed.length, 1, "a release that waits to land is not asked again");
  } finally { w.close(); }
});

test("W1-T18356 criterion 2: a hold that names no condition, or one not merged yet, stays", async () => {
  const w = world({
    "W1-T11-person.yaml": record("W1-T11", "").replace("# see the note", "# hold until PR #100 merges; the operator releases it"),
    "W1-T12-open.yaml": record("W1-T12", until("remudero#100", "remudero#200")),
    "W1-T13-filed.yaml": record("W1-T13", until("W1-T2")),
    "W1-T14-reverted.yaml": record("W1-T14", until("remudero#202")),
    "W1-T15-unread.yaml": record("W1-T15", until("remudero#102")),
    "W1-T16-word.yaml": record("W1-T16", until("2026-12-24")),
    "W1-T17-blocked.yaml": record("W1-T17", until("remudero#100"), "blocked"),
  });
  try {
    const settled = new Map<string, string>();
    await releaseFinishedHolds(w.deps, settled);
    await releaseFinishedHolds(w.deps, settled);
    assert.deepEqual(w.landed, []);
    assert.deepEqual(w.rows.map((row) => [row.hold_task, row.outcome, row.conditions ?? row.entry]).sort(), [
      ["W1-T12", "waiting", { "remudero#100": "met", "remudero#200": "waiting" }],
      ["W1-T13", "waiting", { "W1-T2": "waiting" }],
      ["W1-T14", "waiting", { "remudero#202": "waiting" }],
      ["W1-T15", "waiting", { "remudero#102": "unreadable" }],
      ["W1-T16", "malformed", "2026-12-24"],
    ], "each answer is ledgered once, and a hold for a person is not read at all");
  } finally { w.close(); }
});

test("W1-T18356 criterion 3: a named pull request that closed unmerged is reported once and never released", async () => {
  const w = world({ "W1-T18-closed.yaml": record("W1-T18", until("remudero#201")) });
  try {
    const settled = new Map<string, string>();
    await releaseFinishedHolds(w.deps, settled);
    await releaseFinishedHolds(w.deps, settled);
    assert.deepEqual(w.landed, []);
    assert.deepEqual(w.reports.map((report) => [report.class, report.taskId]), [["MANUAL", "HOLD:W1-T18:remudero#201"]]);
    assert.ok(w.reports[0]!.options.some((option) => option.label === w.reports[0]!.recommendation));
    assert.deepEqual(w.rows.map((row) => row.outcome), ["prerequisite_closed"]);
  } finally { w.close(); }
});

test("W1-T18356 criterion 4: a plan commit that files a task gives it no merged credit", () => {
  const log = ["plan: file W1-T2, a leak search (W1-T2) (#6073)", "chore(plan): amend it (W1-T3) (#6074)", "plan(core): file it (W1-T4) (#6075)",
    "fix(review): read it again (W1-T5) (#6076)", "planner: a real change (W1-T6) (#6077)"].join("\n");
  assert.deepEqual([...mergedTaskIds(log)].sort(), ["W1-T5", "W1-T6"]);
});

test("W1-T18356: a refused landing is ledgered once and keeps the hold", async () => {
  const path = "plan/tasks.d/W1-T10-ready.yaml";
  for (const [result, reason] of [
    [landing({ refused: [{ path, reason: "red lint" }] }), "red lint"],
    [landing({ setAside: [{ path, reason: "closed" }] }), "closed"],
    [landing({ error: "lock held" }), "lock held"],
    [landing(), "the landing staged nothing"],
  ] as const) {
    const w = world({ "W1-T10-ready.yaml": record("W1-T10", until("remudero#100")) });
    try {
      w.deps.land = async () => result;
      const settled = new Map<string, string>();
      await releaseFinishedHolds(w.deps, settled);
      await releaseFinishedHolds(w.deps, settled);
      assert.deepEqual(w.rows.map((row) => [row.outcome, row.reason]), [["refused", reason]]);
    } finally { w.close(); }
  }
});

test("W1-T18356 criterion 7: every hold that is ready in one pass lands in one call, and one refused record does not stop the others", async () => {
  const w = world({ "W1-T10-a.yaml": record("W1-T10", until("remudero#100")), "W1-T11-b.yaml": record("W1-T11", until("W1-T1")),
    "W1-T12-c.yaml": record("W1-T12", until("remudero#200")), "W1-T13-d.yaml": record("W1-T13", until("remudero#100")) });
  try {
    const calls: string[][] = [];
    w.deps.land = async (_at, inputs) => {
      calls.push(inputs.map((input) => input.relPath));
      return landing({ landed: ["plan/tasks.d/W1-T10-a.yaml", "plan/tasks.d/W1-T13-d.yaml"], refused: [{ path: "plan/tasks.d/W1-T11-b.yaml", reason: "red lint" }] });
    };
    await releaseFinishedHolds(w.deps, new Map());
    assert.deepEqual(calls, [["plan/tasks.d/W1-T10-a.yaml", "plan/tasks.d/W1-T11-b.yaml", "plan/tasks.d/W1-T13-d.yaml"]]);
    assert.deepEqual(w.rows.map((row) => [row.hold_task, row.outcome]).sort(),
      [["W1-T10", "released"], ["W1-T11", "refused"], ["W1-T12", "waiting"], ["W1-T13", "released"]]);
  } finally { w.close(); }
});

test("W1-T18356: the edit changes the hold and nothing else, or is refused", async () => {
  const block = record("W1-T10", '  dispatch_hold_until:\n    - "remudero#100"\n    - W1-T1\n').replace("  attempts: 0\n", "  hold_released: earlier\n  attempts: 0\n");
  const edited = releasedRecordText(block, "now");
  assert.ok("text" in edited, JSON.stringify(edited));
  assert.equal(edited.text, record("W1-T10", "").replace("  dispatch_hold: true  # see the note", '  hold_released: "now"'));
  const flush = record("W1-T10", '  dispatch_hold_until:\n  - W1-T1\n');
  assert.ok("text" in releasedRecordText(flush, "now"));
  assert.deepEqual(releasedRecordText(block + block, "now"), { refused: "the file does not hold exactly one record" });
  assert.deepEqual(releasedRecordText(block.replace("  dispatch_hold: true  #", '  "dispatch_hold": true  #'), "now"),
    { refused: "removing the hold would change another field" });
  const spaced = record("W1-T10", "  dispatch_hold_until:\n\n    - W1-T1\n");
  assert.match(String((releasedRecordText(spaced, "now") as { refused: string }).refused), /^the edited record does not parse: /);
});

test("W1-T18356: a condition list that is not one is malformed, and an unreadable core checkout keeps the hold", async () => {
  assert.equal(holdConditions({}), undefined);
  assert.deepEqual(holdConditions({ dispatch_hold_until: "remudero#1" }), { malformed: "dispatch_hold_until is not a list with an entry" });
  assert.deepEqual(holdConditions({ dispatch_hold_until: [] }), { malformed: "dispatch_hold_until is not a list with an entry" });
  assert.deepEqual(holdConditions({ dispatch_hold_until: ["other#1"] }), { malformed: "other#1" });
  assert.deepEqual(holdConditions({ id: "W1-T1", dispatch_hold_until: ["open:run-W1-T2-1"] }), { malformed: "open:run-W1-T2-1" }, "another task's build");
  const broken = async (): Promise<string> => { throw new Error("no such checkout"); };
  assert.deepEqual(await readHoldCondition({ kind: "task", id: "W1-T1", name: "W1-T1" }, { coreCheckout: "/absent", git: broken,
    openPullRequests: () => [], pullRequest: async () => live({ state: "MERGED" }) }), { reading: "unreadable" });
});

const BRANCH = "run-W1-T20-1797926004955";
test("W1-T18356 criterion 5: a finished build's hold ends when its own pull request is open and ready, and not before", async () => {
  const path = "plan/tasks.d/W1-T20-built.yaml";
  const cases: Array<[string, HoldReleasePorts["openPullRequests"], HoldPullRequest | undefined, string]> = [
    ["ready", () => [{ number: 300, headRefName: BRANCH }], live({ branch: BRANCH }), "met"],
    ["no pull request yet", () => [{ number: 301, headRefName: `${BRANCH}1` }, { number: 302 }], live({ branch: BRANCH }), "waiting"],
    ["a draft", () => [{ number: 300, headRefName: BRANCH }], live({ branch: BRANCH, draft: true }), "waiting"],
    ["a fork's branch of that name", () => [{ number: 300, headRefName: BRANCH }], live({ branch: BRANCH, ownRepository: false }), "waiting"],
    ["closed since the list was read", () => [{ number: 300, headRefName: BRANCH }], live({ branch: BRANCH, state: "CLOSED" }), "waiting"],
    ["an unread list", () => undefined, live({ branch: BRANCH }), "unreadable"],
    ["an unread pull request", () => [{ number: 300, headRefName: BRANCH }], undefined, "unreadable"],
  ];
  const w = world({ "W1-T20-built.yaml": record("W1-T20", until(`open:${BRANCH}`)) });
  try {
    for (const [name, openPullRequests, row, reading] of cases) {
      w.rows.length = w.landed.length = 0;
      await releaseFinishedHolds({ ...w.deps, openPullRequests, pullRequest: async () => row }, new Map());
      assert.deepEqual(w.rows.map((r) => r.conditions), [{ [`open:${BRANCH}`]: reading }], name);
      assert.deepEqual(w.landed.map((input) => input.relPath), reading === "met" ? [path] : [], name);
    }
    await releaseFinishedHolds({ ...w.deps, openPullRequests: cases[0]![1], pullRequest: async () => cases[0]![2] }, new Map());
    assert.match(w.landed[0]!.content, new RegExp(`hold_released: "2026-12-23: every condition is met \\(open:${BRANCH} as remudero#300\\)"`));
  } finally { w.close(); }
});

test("W1-T18356 criterion 6: a released build whose pull request closed unmerged is reported once as buildable", async () => {
  const released = (id: string, number: number): string =>
    record(id, "").replace("dispatch_hold: true  #", `hold_released: "2026-12-23: every condition is met (open:run-${id}-1 as remudero#${number})"  #`);
  const w = world({ "W1-T21-a.yaml": released("W1-T21", 201), "W1-T22-b.yaml": released("W1-T22", 202), "W1-T23-c.yaml": released("W1-T23", 200),
    "W1-T24-d.yaml": released("W1-T24", 299) });
  try {
    const asked: number[] = [];
    const deps: HoldReleasePorts = { ...w.deps, openPullRequests: () => [{ number: 200 }], pullRequest: async (number) => { asked.push(number); return w.deps.pullRequest(number); } };
    const settled = new Map<string, string>();
    await releaseFinishedHolds({ ...deps, openPullRequests: () => undefined }, settled);
    assert.deepEqual(asked, [], "an unread list proves no pull request closed");
    await releaseFinishedHolds(deps, settled);
    await releaseFinishedHolds(deps, settled);
    assert.deepEqual(w.reports.map((report) => report.taskId), ["HOLD:W1-T21:closed-build:201"]);
    assert.deepEqual(w.rows, [{ step: "dispatch_hold.release", hold_task: "W1-T21", outcome: "build_closed", buildable: true, pr_number: 201 }]);
    assert.deepEqual(asked, [201, 202, 299, 299], "a settled answer is not asked again; an unread one is");
  } finally { w.close(); }
});

const closedBuild = (id: string, more = ""): string =>
  record(id, more).replace("dispatch_hold: true  #", `hold_released: "2026-12-24: every condition is met (open:run-${id}-1 as remudero#201)"  #`);

test("a retired task whose released build closed unmerged asks nobody anything", async () => {
  const w = world({ "W1-T25-a.yaml": closedBuild("W1-T25", "  retirement: withdrawn  # shipped as W1-T26\n"), "W1-T27-b.yaml": closedBuild("W1-T27") });
  try {
    await releaseFinishedHolds(w.deps, new Map());
    assert.deepEqual(w.reports.map((report) => report.taskId), ["HOLD:W1-T27:closed-build:201"], "only the task the fleet can still build");
  } finally { w.close(); }
});

/** `boot` is one start of the daemon: new memory, the same state directory. `filed` holds the title of each question opened. */
function restarts(t: TestContext, records: Record<string, string>) {
  const w = world(records), stateRoot = ownedFixtureDir(t, "hold-questions").dir, filed: string[] = [];
  t.after(w.close);
  const boot = async (create = (title: string): string => `https://github.com/o/core/issues/${filed.push(title)}`): Promise<void> => {
    const ports = daemonHoldRelease({ destination: w.deps.destination, openPullRequests: () => [], openPullRequestsReadAtMs: () => NOW, coreCheckout: w.core.dir,
      stateRoot, owner: "o", repo: "core", ledgerPath: join(stateRoot, "ledger.ndjson"), runId: "run", log: () => {} }, {
      fetch: async () => ({ state: "closed", merged_at: null }),
      landTaskFiles: async (_root, inputs) => landing({ refused: inputs.map(({ relPath: path }) => ({ path, reason: "a rule refused it" })) }),
      issues: { findOpen: async () => null, create: async (title: string) => create(title), comment: async () => {} } as never,
    });
    await releaseFinishedHolds(ports, new Map());
  };
  return { w, stateRoot, filed, boot };
}

test("a hold question that was filed is not asked again after the daemon restarts", async (t) => {
  const { filed, boot } = restarts(t, { "W1-T27-b.yaml": closedBuild("W1-T27"), "W1-T18-closed.yaml": record("W1-T18", until("remudero#201")),
    "W1-T19-ready.yaml": record("W1-T19", until("remudero#100")) });
  await boot();
  assert.deepEqual(filed.map((title) => /W1-T\d+/.exec(title)![0]).sort(), ["W1-T18", "W1-T19", "W1-T27"], "each kind of question is asked once");
  await boot();
  assert.equal(filed.length, 3, "its owner may have closed it, and nothing changed since");
});

test("a hold question that could not be filed, or whose memory is unreadable, is asked again", async (t) => {
  const { stateRoot, filed, boot } = restarts(t, { "W1-T27-b.yaml": closedBuild("W1-T27") });
  await boot(() => { throw new Error("HTTP 502"); });
  assert.equal(filed.length, 0);
  await boot();
  assert.equal(filed.length, 1, "a question nobody received is still open");
  writeFileSync(join(stateRoot, "hold-questions-asked.json"), "{ torn");
  await boot();
  assert.equal(filed.length, 2);
});

test("W1-T18356: no private catalog, or no hold in it, costs nothing", async () => {
  const w = world({});
  try {
    const git: HoldReleasePorts["git"] = async () => "";
    await releaseFinishedHolds({ ...w.deps, git }, new Map());
    await releaseFinishedHolds({ ...w.deps, destination: () => undefined, git: async () => { throw new Error("read with no catalog"); } }, new Map());
    assert.deepEqual([w.rows, w.landed], [[], []]);
  } finally { w.close(); }
});

test("W1-T18356: the daemon's ports read one pull request, land through the sealed ops landing and file the report", async () => {
  const w = world({ "W1-T20-built.yaml": record("W1-T20", until(`open:${BRANCH}`)), "W1-T18-closed.yaml": record("W1-T18", until("remudero#201")) });
  try {
    const roots: string[] = [], bodies: string[] = [];
    const ports = daemonHoldRelease({ destination: w.deps.destination, openPullRequests: () => [], openPullRequestsReadAtMs: () => undefined, coreCheckout: w.core.dir,
      stateRoot: join(w.core.dir, "absent-state"), owner: "o", repo: "core", ledgerPath: join(w.core.dir, "ledger.ndjson"), runId: "run", log: w.deps.log }, {
      fetch: async (args) => {
        if (args[1] === "repos/o/core/pulls?state=open&per_page=100") return [{ number: 300, head: { ref: BRANCH } }];
        if (args[1] === "repos/o/core/pulls/300") return { state: "open", draft: false, head: { ref: BRANCH, repo: { full_name: "O/core" } } };
        if (args[1] === "repos/o/core/pulls/201") return { state: "closed", merged_at: null };
        throw new Error(`HTTP 502 ${args[1]}`);
      },
      landTaskFiles: async (root, inputs, opts) => { roots.push(root, opts.targetRepository!.repo, opts.lane!); return landing({ waiting: inputs.map((input) => input.relPath) }); },
      issues: { findOpen: async () => null, create: async (_title: string, body: string) => { bodies.push(body); return "https://github.com/o/core/issues/1"; }, comment: async () => {} } as never,
    });
    assert.deepEqual([...ports.staged()], []);
    assert.equal(await ports.pullRequest(999), undefined);
    assert.deepEqual(await ports.pullRequest(201), { state: "CLOSED", branch: "", draft: true, ownRepository: false }, "a fact GitHub left out never releases");
    await releaseFinishedHolds(ports, new Map());
    assert.deepEqual(roots, [w.at.checkoutDir, "ops", "plan"]);
    assert.equal(bodies.length, 1);
    assert.deepEqual(w.rows.filter((row) => row.step === "dispatch_hold.release").map((row) => [row.hold_task, row.outcome]),
      [["W1-T18", "prerequisite_closed"], ["W1-T20", "released"]]);
  } finally { w.close(); }
});

test("W1-T18356: the timer runs one pass at a time and ledgers a failed one", async () => {
  const rows: unknown[] = [];
  let calls = 0, fail: (error: Error) => void = () => {};
  const at = { owner: "o", repo: "ops", checkoutDir: "/absent" };
  await new Promise<void>((resolve) => {
    const timer = startHoldRelease({ destination: () => at, coreCheckout: "/absent", openPullRequests: () => undefined, pullRequest: async () => undefined,
      openPullRequestsReadAtMs: () => undefined, readOpenPullRequests: async () => undefined, branchMovedAtMs: async () => undefined, staged: () => new Set(), land: async () => landing(), report: async () => {},
      git: () => { calls += 1; return new Promise((_ok, reject) => { fail = reject; }); },
      log: (step, extra) => { rows.push([step, extra]); timer.close(); resolve(); } }, 1);
    setTimeout(() => { assert.equal(calls, 1, "a pass in flight makes the next tick a no-op"); fail(new Error("no such checkout")); }, 40);
  });
  assert.deepEqual(rows, [["dispatch_hold.release", { outcome: "pass_failed", reason: "no such checkout" }]]);
});

/** The daemon's timers on a clock the test moves. `calls` counts the looks that began, and `end` ends the one in flight. */
function startedTimers(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let calls = 0, fail: (error: Error) => void = () => {};
  const ended: unknown[] = [];
  const timer = startHoldRelease({ destination: () => ({ owner: "o", repo: "ops", checkoutDir: "/absent" }), coreCheckout: "/absent", openPullRequests: () => undefined,
    pullRequest: async () => undefined, openPullRequestsReadAtMs: () => undefined, readOpenPullRequests: async () => undefined, branchMovedAtMs: async () => undefined,
    staged: () => new Set(), land: async () => landing(), report: async () => {}, log: (_step, fields) => { ended.push(fields?.outcome); },
    git: () => { calls += 1; return new Promise((_ok, reject) => { fail = reject; }); } });
  const end = async (): Promise<void> => { fail(new Error("no such checkout")); await new Promise((resolve) => setImmediate(resolve)); };
  return { timer, ended, end, calls: () => calls, pass: (ms: number) => t.mock.timers.tick(ms) };
}

test("W1-T20759 criterion 1: the first look at the holds comes one minute after the start", (t) => {
  const d = startedTimers(t);
  assert.ok(HOLD_RELEASE_FIRST_MS * 10 <= HOLD_RELEASE_INTERVAL_MS, "the first look is much earlier than the interval");
  d.pass(HOLD_RELEASE_FIRST_MS - 1);
  assert.equal(d.calls(), 0, "the boot itself is not loaded with a look");
  d.pass(1);
  assert.equal(d.calls(), 1);
  d.timer.close();
});

test("W1-T20759 criterion 2: a daemon that stops in its first minute looks at nothing", (t) => {
  const d = startedTimers(t);
  d.pass(HOLD_RELEASE_FIRST_MS - 1);
  d.timer.close();
  d.pass(HOLD_RELEASE_INTERVAL_MS * 2);
  assert.equal(d.calls(), 0);
});

test("W1-T20759 criterion 3: a first look in flight makes the timer's look a no-op", async (t) => {
  const d = startedTimers(t);
  d.pass(HOLD_RELEASE_FIRST_MS);
  d.pass(HOLD_RELEASE_INTERVAL_MS - HOLD_RELEASE_FIRST_MS);
  assert.equal(d.calls(), 1, "the interval passed while the first look still ran");
  await d.end();
  assert.deepEqual(d.ended, ["pass_failed"]);
  d.pass(HOLD_RELEASE_INTERVAL_MS);
  assert.equal(d.calls(), 2, "the timer goes on after the first look ended");
  d.timer.close();
});

test("W1-T18530 criterion 1: a pass whose open pull request list is older than the interval reads it once itself", async () => {
  const other = "run-W1-T25-1797926004956";
  const w = world({ "W1-T20-built.yaml": record("W1-T20", until(`open:${BRANCH}`)), "W1-T25-built.yaml": record("W1-T25", until(`open:${other}`)) });
  try {
    let reads = 0;
    const deps: HoldReleasePorts = { ...w.deps, openPullRequestsReadAtMs: () => NOW - HOLD_RELEASE_INTERVAL_MS - 1,
      readOpenPullRequests: async () => { reads += 1; return [{ number: 300, headRefName: BRANCH }, { number: 301, headRefName: other }]; },
      pullRequest: async (number) => live({ branch: number === 300 ? BRANCH : other }) };
    assert.deepEqual(await releaseFinishedHolds(deps, new Map()), { holds: 2, ready: 2, list: "direct", list_age_ms: HOLD_RELEASE_INTERVAL_MS + 1 });
    assert.equal(reads, 1, "one read serves every hold in the pass");
    assert.equal(w.landed.length, 2);
  } finally { w.close(); }
});

test("W1-T18530 criterion 2: a recent list, or a hold that waits for no build, costs no read, and a failed read keeps the older list", async () => {
  const built = world({ "W1-T20-built.yaml": record("W1-T20", until(`open:${BRANCH}`)) }), merged = world({ "W1-T12-open.yaml": record("W1-T12", until("remudero#200")) });
  try {
    assert.deepEqual(await releaseFinishedHolds({ ...built.deps, openPullRequestsReadAtMs: () => NOW - HOLD_RELEASE_INTERVAL_MS }, new Map()),
      { holds: 1, ready: 0, list: "daemon", list_age_ms: HOLD_RELEASE_INTERVAL_MS });
    assert.deepEqual(await releaseFinishedHolds({ ...merged.deps, openPullRequestsReadAtMs: () => undefined }, new Map()),
      { holds: 1, ready: 0, list: "not_needed", list_age_ms: null });
    const older: HoldReleasePorts = { ...built.deps, openPullRequestsReadAtMs: () => undefined, readOpenPullRequests: async () => undefined,
      openPullRequests: () => [{ number: 300, headRefName: BRANCH }], pullRequest: async () => live({ branch: BRANCH }) };
    assert.deepEqual(await releaseFinishedHolds(older, new Map()), { holds: 1, ready: 1, list: "direct", list_age_ms: null });
    const ports = daemonHoldRelease({ destination: built.deps.destination, openPullRequests: () => [], openPullRequestsReadAtMs: () => undefined, coreCheckout: built.core.dir,
      stateRoot: built.core.dir, owner: "o", repo: "core", ledgerPath: join(built.core.dir, "ledger.ndjson"), runId: "run", log: built.deps.log },
    { fetch: async () => { throw new Error("HTTP 502"); } });
    assert.equal(await ports.readOpenPullRequests(), undefined);
  } finally { built.close(); merged.close(); }
});

test("W1-T18530 criterion 3: every pass writes one row, also when no answer changed", async () => {
  const w = world({ "W1-T20-built.yaml": record("W1-T20", until(`open:${BRANCH}`)) });
  try {
    await new Promise<void>((resolve) => {
      const passes = (): number => w.rows.filter((row) => row.outcome === "pass").length;
      const timer = startHoldRelease({ ...w.deps, log: (step, fields) => { w.rows.push({ step, ...fields }); if (passes() === 2) { timer.close(); resolve(); } } }, 1);
    });
    const pass = { step: "dispatch_hold.release", outcome: "pass", holds: 1, ready: 0, list: "daemon", list_age_ms: 0 };
    assert.deepEqual(w.rows.map((row) => row.outcome), ["waiting", "pass", "pass"]);
    assert.deepEqual(w.rows.slice(1), [pass, pass]);
  } finally { w.close(); }
});

test("W1-T18564 criterion 3: a release refused for the record itself is reported to its owner once, and one that can clear by itself is not", async () => {
  const path = "plan/tasks.d/W1-T10-ready.yaml";
  const text = record("W1-T10", until("remudero#100"));
  for (const [result, reports] of [
    [landing({ refused: [{ path, reason: "red lint" }] }), 1],
    [landing({ refused: [{ path, reason: "main is red too", mainRed: true }] }), 0],
    [landing({ error: "lock held" }), 0],
  ] as const) {
    const w = world({ "W1-T10-ready.yaml": text });
    try {
      const reasons = ["on main 1", "on main 2"];
      w.deps.land = async () => ({ ...result, refused: result.refused.map((entry) => ({ ...entry, reason: `${entry.reason} ${reasons.shift()}` })) });
      const settled = new Map<string, string>();
      await releaseFinishedHolds(w.deps, settled);
      await releaseFinishedHolds(w.deps, settled);
      assert.equal(w.reports.length, reports, "the same record refused again on a newer main is not reported again");
      for (const report of w.reports) {
        assert.deepEqual([report.class, report.taskId], ["MANUAL", "HOLD:W1-T10:refused"]);
        assert.match(report.detail, /plan\/tasks\.d\/W1-T10-ready\.yaml.*red lint on main 1/);
        assert.ok(report.options.some((option) => option.label === report.recommendation));
      }
    } finally { w.close(); }
  }
  // An edit that cannot be made is the record's own fault too.
  const unedited = world({ "W1-T10-ready.yaml": record("W1-T10", '  dispatch_hold_until:\n\n    - "remudero#100"\n') });
  try {
    await releaseFinishedHolds(unedited.deps, new Map());
    assert.deepEqual([unedited.landed, unedited.reports.map((report) => report.taskId)], [[], ["HOLD:W1-T10:refused"]]);
  } finally { unedited.close(); }
});

const HOUR_MS = 3_600_000;
const quietRows = (rows: Array<Record<string, unknown>>): unknown[] => rows.filter((row) => row.outcome !== "waiting").map((row) => [row.outcome, row.pushed, row.last_sign_of_life]);

test("W1-T19787: a held build that rests for a day gets one row a day, and the hold stays without a question", async () => {
  const started = NOW - 30 * HOUR_MS, branch = `run-W1-T20-${started}`;
  const w = world({ "W1-T20-built.yaml": record("W1-T20", until(`open:${branch}`)) });
  try {
    let moved = NOW - 23 * HOUR_MS, reads = 0;
    const settled = new Map<string, string>();
    const pass = (hours: number): Promise<unknown> => releaseFinishedHolds({ ...w.deps, clock: fixedClock(NOW + hours * HOUR_MS), openPullRequestsReadAtMs: () => NOW + hours * HOUR_MS,
      branchMovedAtMs: async (task, asked) => { reads++; assert.deepEqual([task, asked], ["W1-T20", branch]); return moved; } }, settled);
    await pass(0);
    await pass(0.5);
    assert.deepEqual([reads, quietRows(w.rows)], [1, []], "a build that moved today is not read again before its day is over");
    await pass(1);
    await pass(2);
    assert.deepEqual([reads, quietRows(w.rows)], [2, [["build_quiet", true, fixedClock(moved).iso()]]], "one row a day");
    moved = NOW + 20 * HOUR_MS;
    await pass(25);
    assert.equal(quietRows(w.rows).length, 1, "a build that moved again gets no row");
    await pass(44);
    assert.equal(quietRows(w.rows).length, 2);
    assert.deepEqual([w.landed, w.reports], [[], []], "no clock ends a hold, and nobody is asked");
    assert.ok(LOG_REQUEST_WORD_FIELDS.has("hold_task"), "a log request lists the rows with their task");
  } finally { w.close(); }
});

test("W1-T19787: a branch that was never pushed counts from the time in its name, and one that cannot be read is called unread", async () => {
  const [old, young, unread, later] = [NOW - 25 * HOUR_MS, NOW - HOUR_MS, NOW - 25 * HOUR_MS, NOW + HOUR_MS];
  const w = world(Object.fromEntries([old, young, unread, later].map((ms, i) => [`W1-T2${i}-built.yaml`, record(`W1-T2${i}`, until(`open:run-W1-T2${i}-${ms}`))])));
  try {
    await releaseFinishedHolds({ ...w.deps, branchMovedAtMs: async (task) => (task === "W1-T22" ? undefined : task === "W1-T23" ? NOW - 48 * HOUR_MS : null) }, new Map());
    assert.deepEqual(w.rows.filter((row) => row.outcome !== "waiting").map((row) => [row.hold_task, row.outcome, row.pushed]),
      [["W1-T20", "build_quiet", false], ["W1-T22", "build_unread", undefined], ["W1-T23", "build_quiet", true]], "a name with a later time is no sign of life");
  } finally { w.close(); }
});

test("W1-T19787: the daemon reads a branch's newest commit from origin, and an unpushed branch from an unreadable origin apart", async () => {
  const w = world({});
  try {
    w.core.git("branch", "run-W1-T20-1797926004955");
    w.core.git("remote", "add", "origin", w.core.dir);
    const ports = daemonHoldRelease({ destination: w.deps.destination, openPullRequests: () => [], openPullRequestsReadAtMs: () => undefined, coreCheckout: w.core.dir,
      stateRoot: join(w.core.dir, "absent-state"), owner: "o", repo: "core", ledgerPath: join(w.core.dir, "ledger.ndjson"), runId: "run", log: w.deps.log });
    assert.equal(await ports.branchMovedAtMs("W1-T20", "run-W1-T20-1797926004955"), Number(w.core.git("log", "-1", "--format=%ct").trim()) * 1000);
    assert.equal(await ports.branchMovedAtMs("W1-T20", "run-W1-T20-1797926004956"), null);
    w.core.git("remote", "set-url", "origin", join(w.core.dir, "gone"));
    assert.equal(await ports.branchMovedAtMs("W1-T20", "run-W1-T20-1797926004955"), undefined);
  } finally { w.close(); }
});
