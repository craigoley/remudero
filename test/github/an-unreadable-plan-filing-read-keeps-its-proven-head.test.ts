import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createGhCallPacer } from "#src/lib/github-transport.js";
import {
  createPlanFilingFileCache,
  loadPlanFilingFileCache,
  PLAN_FILING_FILE_CACHE_MAX_ENTRIES,
  type GhApiFetcher,
} from "#src/lib/open-prs-rest.js";
import { classifyPlanFiling, createTickReadProducer, type PlanFilingClassificationEvent } from "#src/lib/tick-read-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { buildOpenPrViews, createPlanFilingClassificationTelemetry } from "#test/helpers/run-task-test.js";
import { planOnlyRunBranchReceipts, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

/*
 * #13008 (2026-10-20): one plan-only head read `github-files` 24 times and `unreadable` 8 times. Each unreadable read
 * made it a code PR, and the fix lane spent five admissions on it. Each build here gets an empty file cache, as a read
 * path that never saw the head has, and a file read that fails.
 */

const PR = 13008;
const HEAD = "8".repeat(40);
const OLDER_HEAD = "7".repeat(40);
const PLAN_FILE = "plan/tasks.d/W1-T3000-a-filing.yaml";

const FILING = [{ filename: PLAN_FILE }];
const CODE = [{ filename: "src/lib/a.ts" }];

/** GitHub's REST answers for one read; with no `files` the file-list read fails. */
function restAnswers(opts: { files?: unknown; numbers?: number[]; head?: string }, fileReads: string[] = []): GhApiFetcher {
  return (args) => {
    const path = args[args.length - 1] ?? "";
    if (/pulls\?state=open/.test(path)) {
      return (opts.numbers ?? [PR]).map((number) => ({
        number, html_url: `https://github.com/o/r/pull/${number}`, head: { ref: `run-W1-T${number}-1792157600000`, sha: opts.head ?? HEAD },
        updated_at: new Date().toISOString(), created_at: new Date().toISOString(),
        body: "a filing", auto_merge: null, state: "open",
      }));
    }
    if (/\/files/.test(path)) {
      fileReads.push(path);
      if (opts.files === undefined) throw new Error("the file read failed");
      return opts.files;
    }
    if (/\/pulls\/\d+$/.test(path)) return { mergeable: true, mergeable_state: "blocked" };
    if (/check-runs/.test(path)) {
      return { check_runs: [{ name: "lint-plan", status: "completed", conclusion: "failure", started_at: new Date().toISOString() }] };
    }
    if (/\/status$/.test(path)) return { statuses: [] };
    return [];
  };
}

function scene(t: TestContext) {
  const ledger = writeLedger([], { scope: t });
  return {
    stateDir: ledger.dir,
    ledgerPath: ledger.path,
    emit: (pr: number) => ledger.append([{ step: "pr.opened", pr_url: `https://github.com/o/r/pull/${pr}`, plan_only: true }]),
    forgetRows: () => writeLedger([], { dir: ledger.dir }),
    keepFiles: (paths: string[], head = HEAD) => {
      const kept = loadPlanFilingFileCache(ledger.dir);
      kept.entries.set(`o/r#${PR}@${head}`, paths);
      assert.deepEqual(kept.save(), { ok: true, written: true });
    },
    build(opts: { files?: unknown; numbers?: number[]; missCap?: number; head?: string } = {}) {
      const events: PlanFilingClassificationEvent[] = [];
      const fileReads: string[] = [];
      const views = buildOpenPrViews("o", "r", ledger.path, {
        fetch: restAnswers(opts, fileReads),
        requiredContexts: () => ["lint-plan"],
        readCiGateRequired: () => ["lint-plan"],
        readMainPlan: () => ({ tasks: [], byId: new Map() }),
        fetchCiFailureEvidence: () => [{ name: "lint-plan", logTail: "", conclusion: "FAILURE" }],
        planFilingFileCache: createPlanFilingFileCache(),
        planFilingFileMissCap: opts.missCap ?? 3,
        onPlanFilingClassification: (event) => events.push(event),
      });
      return { view: views[0], views, events, fileReads };
    },
  };
}

/** The fields that two builds of one head may differ in: when each was built, and what it read. */
const lasting = ({ ciStartedAt: _a, lastActivityAt: _b, createdAt: _c, planFilingSource: _d, ...rest }: OpenPrView & { ciStartedAt?: unknown; createdAt?: unknown }) => rest;

/** What the sweep decides for the view: the disposition and reason of its one `sweep.disposed` row. */
async function disposed(view: OpenPrView): Promise<string> {
  const rows: Record<string, unknown>[] = [];
  const deps: SweepDeps = {
    arm: () => {},
    close: () => {},
    dispatchFix: () => {},
    escalate: () => {},
    ledgerPath: "/nonexistent/rmd-plan-filing-carry/rows.ndjson",
    runId: "SWEEP-PLAN-FILING-CARRY",
    readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); },
  };
  await runSweep([view], deps);
  const decided = rows.filter((row) => row.step === "sweep.disposed");
  assert.equal(decided.length, 1);
  return `${String(decided[0].disposition)}: ${String(decided[0].reason)}`;
}

test("W1-T10334: an unreadable read keeps a head proven plan-only", async (t) => {
  const board = scene(t);
  const proven = board.build({ files: FILING });
  assert.deepEqual(proven.events, [{ prNumber: PR, headSha: HEAD, source: "github-files" }]);

  const { view, events, fileReads } = board.build();
  assert.equal(view.isPlanFiling, true);
  assert.equal(view.taskId, undefined, "a filing does not take the task its run branch names");
  assert.deepEqual([view.changedFiles, view.introducedTaskIds], [[PLAN_FILE], ["W1-T3000"]], "a plan repair needs the files as well as the answer");
  assert.deepEqual(lasting(view), lasting(proven.view), "every rule that reads the view decides as it does after a proven read");
  assert.equal(fileReads.length, 1, "the proof costs no request beyond the pass's own failed read");
  assert.match(await disposed(view), /^refused-escalate: plan-only PR is red on lint-plan — the code-fix lane cannot stage/);

  assert.equal(view.planFilingSource, "unreadable", "the view still says this pass read no file list");
  assert.equal(planOnlyRunBranchReceipts([proven.view]).length, 1);
  assert.deepEqual(planOnlyRunBranchReceipts([view]), [], "a carried classification releases no run branch");
  assert.deepEqual(events, [{ prNumber: PR, headSha: HEAD, source: "carried-from-github-files" }]);

  const producer = tickRead(t, board.ledgerPath);
  assert.deepEqual((await producer.read({})).map((served) => served.isPlanFiling), [true]);
  assert.deepEqual(producer.rows, [classifiedRow("carried-from-github-files")], "the read plane records the carry");
});

test("W1-T10334: an unreadable read of an unproven head is still not a plan filing", async (t) => {
  type Board = ReturnType<typeof scene>;
  const cases: Array<[why: string, before: (board: Board) => unknown]> = [
    ["no reading", () => {}],
    ["a proof of an older head only", (board) => board.build({ files: FILING, head: OLDER_HEAD })],
    ["another pull request's proof", (board) => board.build({ files: FILING, numbers: [PR + 1] })],
    ["only an unreadable reading", (board) => board.build()],
    ["a complete reading that found code", (board) => board.build({ files: CODE })],
    ["a proof that a later complete reading contradicts", (board) => [FILING, CODE, FILING].map((files) => board.build({ files }))],
    ["a kept file list with code", (board) => board.keepFiles(["src/lib/a.ts"])],
    ["a kept file list of an older head", (board) => board.keepFiles([PLAN_FILE], OLDER_HEAD)],
    ["a file store that does not parse", (board) => {
      mkdirSync(join(board.stateDir, "cache"));
      writeFileSync(join(board.stateDir, "cache", "plan-filing-files.json"), "{");
    }],
  ];
  for (const [why, before] of cases) {
    const board = scene(t);
    before(board);
    const { view, events } = board.build();
    assert.equal(view.isPlanFiling, false, why);
    assert.equal(view.planFilingSource, "unreadable", why);
    assert.equal(view.changedFiles, undefined, why);
    assert.equal(view.taskId, `W1-T${PR}`, why);
    assert.deepEqual(events.map((event) => event.source), ["unreadable"], why);
    if (why === "no reading") assert.match(await disposed(view), /^blocked-fixable: required checks red — ci-log fix, strike 1/);
  }
});

test("W1-T10334: the kept file lists prove a head to a process that never read it, and no request is made", (t) => {
  const board = scene(t);
  board.keepFiles([PLAN_FILE]);
  const { view, events, fileReads } = board.build({ missCap: 0 });
  assert.equal(view.isPlanFiling, true);
  assert.equal(view.planFilingSource, "unreadable");
  assert.deepEqual(view.changedFiles, [PLAN_FILE]);
  assert.deepEqual(events.map((event) => event.source), ["carried-from-github-files"]);
  assert.deepEqual(fileReads, []);
});

test("W1-T10334: the emitter's proof of a head outlives its ledger row", (t) => {
  const board = scene(t);
  board.emit(PR);
  assert.deepEqual(board.build().events.map((event) => event.source), ["emitter-ledger"]);
  board.forgetRows();
  const { view, events } = board.build();
  assert.equal(view.isPlanFiling, true);
  assert.deepEqual(events.map((event) => event.source), ["carried-from-emitter-ledger"]);
});

test("W1-T10334: the remembered readings are bounded, and the oldest goes first", (t) => {
  const numbers = Array.from({ length: PLAN_FILING_FILE_CACHE_MAX_ENTRIES + 1 }, (_, i) => i + 1);
  const board = scene(t);
  board.build({ numbers, files: FILING, missCap: numbers.length });
  const { views } = board.build({ numbers: [1, numbers.length], missCap: 0 });
  assert.deepEqual(views.map((view) => view.isPlanFiling), [false, true]);
});

test("W1-T10334: the ledger row names a carried classification apart from a proven one", (t) => {
  const rows: Array<Record<string, unknown>> = [];
  const report = createPlanFilingClassificationTelemetry((step, extra) => rows.push({ step, ...extra }));
  const board = scene(t);
  for (const files of [FILING, undefined, undefined]) for (const event of board.build({ files }).events) report(event);
  assert.deepEqual(rows, ["github-files", "carried-from-github-files"].map((classification_source) =>
    ({ step: "sweep.plan_filing_classified", pr_number: PR, head_sha: HEAD, classification_source })));
});

test("W1-T10334: the tick read producer logs each change of head or source once", async (t) => {
  const board = scene(t);
  board.build({ files: FILING });
  const { read, rows } = tickRead(t, board.ledgerPath);

  await read({});
  await read({});
  assert.deepEqual(rows, [classifiedRow("carried-from-github-files")], "an unchanged classification writes no second row");

  await read({ head: OLDER_HEAD });
  await read({ head: OLDER_HEAD, files: FILING });
  assert.deepEqual(rows.slice(1), [classifiedRow("unreadable", OLDER_HEAD), classifiedRow("github-files", OLDER_HEAD)]);
});

const classifiedRow = (classification_source: string, head_sha = HEAD) =>
  ({ step: "sweep.plan_filing_classified", pr_number: PR, head_sha, classification_source });

/** The producer as the read plane runs it: its own empty file store, its own log, and no classification callback. */
function tickRead(t: TestContext, ledgerPath: string) {
  const root = makeTempDir("t10334-tick-read");
  const shim = ghShim([{ when: "", stdout: "[]" }], { kind: "t10334-tick-read" });
  const path = process.env.PATH;
  process.env.PATH = `${shim.dir}:${path}`;
  t.after(() => {
    process.env.PATH = path;
    rmSync(shim.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const gh: { files?: unknown; head?: string } = {};
  const answer: GhApiFetcher = (args) => restAnswers(gh)(args);
  const rows: Array<Record<string, unknown>> = [];
  const produce = createTickReadProducer(
    { owner: "o", repo: "r", config: { root, claudeBin: process.execPath } as never, ledgerPath, checkoutRoot: root },
    {
      pacer: createGhCallPacer({ minGapMs: 0 }), fetch: answer, fetchAsync: async (args) => answer(args),
      headReads: { lsRemoteHeads: async () => new Set([HEAD, OLDER_HEAD]), recheckMs: 600_000, holdsDrainLock: () => true },
      changedFilesFetch: async () => [], commitTrailerIndex: () => new Map(), evidenceRootFor: () => undefined,
      issues: { create: () => assert.fail("a read opens no issue"), listOpen: () => [] },
      viewsDeps: { requiredContexts: () => ["lint-plan"], readCiGateRequired: () => ["lint-plan"], fetchCiFailureEvidence: () => [] },
      log: (step, extra) => { if (step === "sweep.plan_filing_classified") rows.push({ step, ...extra }); },
    },
  );
  const read = async (next: typeof gh) => {
    Object.assign(gh, { files: undefined, head: HEAD }, next);
    return (await produce({ plan: { tasks: [], byId: new Map() } as never })).openPrViews;
  };
  return { read, rows };
}

test("W1-T10334: a complete read decides by itself whatever was proven before", () => {
  const code = { state: "complete", paths: ["src/lib/a.ts"], cache: "miss" } as const;
  assert.deepEqual(classifyPlanFiling(false, code, "github-files"), { isPlanFiling: false, source: "not-plan-only" });
  assert.deepEqual(classifyPlanFiling(true, undefined, "github-files"), { isPlanFiling: true, source: "emitter-ledger" });
  assert.deepEqual(classifyPlanFiling(false, undefined), { isPlanFiling: false, source: "unreadable" });
});
