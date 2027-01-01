import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { buildSweepHook } from "#src/cli/commands/sweep.js";
import { systemClock } from "#src/lib/clock.js";
import { createInstallationBudget } from "#src/lib/github-installation-budget.js";
import { configureGithubInstallationBudget, createGhCallPacer, GhPaceFloorStandDownError } from "#src/lib/github-transport.js";
import { SWEEP_OPEN_PRS_STEP } from "#src/lib/ledger-carry.js";
import { fetchOpenPrsRest, type GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import { createTickReadProducer, fetchOpenPrsWithPostedIdsAsync } from "#src/lib/tick-read-worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { sweepCommandHost } from "#test/helpers/run-task-test.js";

const FIRST = "repos/o/r/pulls?state=open&per_page=100";
const SECOND = FIRST + "&page=2";
const DESCENDING = Array.from({ length: 101 }, (_, index) => 101 - index);
const PLAN = { tasks: [], byId: new Map() };
const NO_BOARD = {
  prByRef: () => null, findMergedByTrailer: () => null,
  listOpenHeadBranches: () => [], listMergedHeadBranches: () => [],
  headRefName: () => undefined, prBody: () => undefined,
};

function pull(number: number, fork = false) {
  const now = new Date().toISOString();
  return {
    number, html_url: `https://github.com/o/r/pull/${number}`, state: "open",
    created_at: now, updated_at: now, body: "", draft: true,
    head: { ref: `branch-${number}`, sha: number.toString(16).padStart(40, "0"), repo: { full_name: fork ? "fork/r" : "o/r" } },
  };
}

function rollupAnswer(path: string) {
  if (path.includes("/check-runs")) return {
    check_runs: [{ id: 1, name: "ci-gate", status: "completed", conclusion: "success" }],
  };
  if (path.endsWith("/status")) return { statuses: [{ context: "remudero-review", state: "success" }] };
  return [];
}

function tick(t: TestContext, fetch: GhApiFetcher) {
  const { dir: root, path: ledgerPath, append } = writeLedger([], { scope: t });
  const config = { root, claudeBin: process.execPath };
  const read = createTickReadProducer({ owner: "o", repo: "r", config, ledgerPath, checkoutRoot: root }, {
    fetch, pacer: createGhCallPacer({ minGapMs: 0 }),
    github: NO_BOARD,
    headReads: { lsRemoteHeads: async () => new Set(), holdsDrainLock: () => false, recheckMs: 60_000 },
    issues: { create: () => assert.fail("tick read wrote an issue"), listOpen: () => [] },
    viewsDeps: {
      readRequiredContextsAsync: async () => ({ kind: "contexts", contexts: ["ci-gate"] }),
      readCiGateRequired: () => [],
      fetchCiFailureEvidence: () => [],
      readOpsCatalog: () => undefined,
    },
  });
  return { root, ledgerPath, append, config, read: () => read({ plan: PLAN }) };
}

test("W1-T20456 criterion 1: with 101 open pull requests the REST read returns every one once and reads the oldest one's checks", async () => {
  const calls: string[] = [];
  const oldestPath = `/commits/${pull(1).head.sha}/`;
  const newestPath = `/commits/${pull(101).head.sha}/check-runs`;
  let oldestStartedWhileNewestWasPending = false;
  const rows = await fetchOpenPrsWithPostedIdsAsync("o", "r", async ([, path]) => {
    calls.push(path);
    if (path === FIRST) return DESCENDING.slice(0, 100).map((number) => pull(number));
    // A new PR pushed #2 onto the next page between reads.
    if (path === SECOND) return [pull(2), pull(1)];
    if (path.includes(newestPath)) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      oldestStartedWhileNewestWasPending = calls.some((call) => call.includes(oldestPath) && call.includes("/check-runs"));
    }
    return rollupAnswer(path);
  }, undefined);
  assert.deepEqual(calls.slice(0, 2), [FIRST, SECOND]);
  assert.deepEqual(rows.map(({ number }) => number), DESCENDING);
  const oldestReads = calls.filter((path) => path.includes(oldestPath));
  assert.equal(oldestReads.length, 2);
  assert.equal(oldestStartedWhileNewestWasPending, true);
  assert.deepEqual(rows.at(-1)?.statusCheckRollup?.map((check) => check.name ?? check.context), ["ci-gate", "remudero-review"]);
});

function graphPull(number: number) {
  const row = pull(number);
  return {
    number, url: row.html_url, headRefName: row.head.ref, headRefOid: row.head.sha,
    createdAt: row.created_at, updatedAt: row.updated_at, body: row.body, isDraft: row.draft,
    isCrossRepository: false, autoMergeRequest: null,
  };
}

test("W1-T20456 criterion 2: the GraphQL fallback reads on while GitHub says there is another page", async (t) => {
  const reading = { remaining: 1_494, limit: 15_000, resource: "core", reset: Math.floor(Date.now() / 1_000) + 3_600 };
  const budget = createInstallationBudget({ clock: systemClock, consumers: 4, maxWaitMs: 0 });
  budget.record(reading);
  configureGithubInstallationBudget(budget);
  t.after(() => configureGithubInstallationBudget(undefined));
  const admission = budget.admit();
  assert.equal(admission.ok, false);
  assert.equal(admission.reason, "reserve");

  const cursors: Array<string | undefined> = [];
  let lastPage: "complete" | "legacy" | "failed" | "repeat" | "stuck" = "complete";
  const f = tick(t, (args) => {
    if (args[1] === FIRST) throw new GhPaceFloorStandDownError(reading);
    if (args[1] !== "graphql") return rollupAnswer(args[1]);
    assert.match(args[3], /after:\$after/);
    assert.match(args[3], /pageInfo\{hasNextPage endCursor\}/);
    const after = args.find((arg) => arg.startsWith("after="));
    cursors.push(after);
    if (after === "after=cursor-2" && lastPage === "failed") throw new Error("gateway unavailable");
    const nodes = after === undefined ? [graphPull(3)] : after === "after=cursor-1" ? [graphPull(2)]
      : [graphPull(lastPage === "repeat" ? 2 : 1)];
    const pageInfo = after === undefined ? { hasNextPage: true, endCursor: "cursor-1" }
      : after === "after=cursor-1" || lastPage === "stuck" ? { hasNextPage: true, endCursor: "cursor-2" }
      : { hasNextPage: false, endCursor: null };
    return { data: { repository: { pullRequests: { nodes, ...(lastPage === "legacy" ? {} : { pageInfo }) } } } };
  });
  for (const [mode, numbers, reason] of [
    ["complete", [3, 2, 1], undefined],
    ["legacy", [3], undefined],
    ["failed", [3, 2], /page 3 could not be read.*gateway unavailable/],
    ["repeat", [3, 2], /page 3 added no new pull requests/],
    ["stuck", [3, 2, 1], /page 3 did not supply a new cursor/],
  ] as const) {
    lastPage = mode;
    cursors.length = 0;
    const facts = await f.read();
    assert.deepEqual(cursors, mode === "legacy" ? [undefined] : [undefined, "after=cursor-1", "after=cursor-2"]);
    assert.deepEqual(facts.openPrRows?.map(({ number }) => number), numbers);
    assert.ok(facts.openPrRows?.every((row) => row.rollupUnreadable));
    if (reason) {
      assert.equal(facts.openPrRowsWhole, undefined);
      assert.match(facts.openPrRowsCutOff?.reason ?? "", reason);
    } else {
      assert.equal(facts.openPrRowsWhole, true);
      assert.equal(facts.openPrRowsCutOff, undefined);
    }
  }
});

for (const [title, count, pageInfo, cutOff] of [
  ["W1-T20504 criterion 1: a full page without pageInfo is marked incomplete", 100, undefined,
    { read: 100, reason: "GraphQL page 1 was full and did not supply pageInfo" }],
  ["W1-T20504 criterion 2: a short legacy page without pageInfo remains whole", 1, undefined, undefined],
  ["W1-T20504 criterion 3: an explicit terminal page remains whole", 100, { hasNextPage: false, endCursor: null }, undefined],
] as const) {
  test(title, async (t) => {
    const reading = { remaining: 1_494, limit: 15_000, resource: "core", reset: Math.floor(Date.now() / 1_000) + 3_600 };
    const budget = createInstallationBudget({ clock: systemClock, consumers: 4, maxWaitMs: 0 });
    budget.record(reading);
    configureGithubInstallationBudget(budget);
    t.after(() => configureGithubInstallationBudget(undefined));

    const numbers = DESCENDING.slice(0, count);
    const nodes = numbers.map(graphPull);
    const f = tick(t, ([, path]) => {
      if (path === FIRST) throw new GhPaceFloorStandDownError(reading);
      if (path !== "graphql") return rollupAnswer(path);
      return { data: { repository: { pullRequests: { nodes, ...(pageInfo === undefined ? {} : { pageInfo }) } } } };
    });
    const facts = await f.read();
    assert.deepEqual(facts.openPrRows?.map(({ number }) => number), numbers);
    assert.deepEqual(facts.openPrRowsCutOff, cutOff);
    assert.equal(facts.openPrRowsWhole, cutOff === undefined ? true : undefined);
  });
}

test("W1-T20456 criterion 3: a list that stays cut off keeps what was read, is not marked whole and says why", async (t) => {
  const first = DESCENDING.slice(0, 100).map((number) => pull(number, number !== 101));
  let next: "short" | "failed" | "repeated" | "empty tail" = "short";
  const f = tick(t, ([, path]) => {
    if (path === FIRST) return next === "short" ? first.slice(0, 1) : first;
    if (path === SECOND) {
      if (next === "failed") throw new Error("gateway unavailable\nextra output");
      return next === "repeated" ? first : [];
    }
    return rollupAnswer(path);
  });
  const shim = ghShim([{ when: "", stdout: "[]" }], { parent: f.root });
  const before = process.env.PATH;
  process.env.PATH = `${shim.dir}:${before ?? ""}`;
  t.after(() => { process.env.PATH = before; });
  const output: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { output.push(args.join(" ")); });
  let facts = await f.read();
  const pass = buildSweepHook(sweepCommandHost(), "o", "r", f.config, f.ledgerPath, "SWEEP-T20456", PLAN,
    (step, fields) => f.append([{ step, ...fields }]), undefined, NO_BOARD, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, async () => facts);
  const rows = () => readLedgerLines(f.ledgerPath).filter(({ step }) => step === SWEEP_OPEN_PRS_STEP);
  await pass(() => false);
  assert.equal(rows().at(-1)?.whole, true);

  for (const mode of ["failed", "repeated"] as const) {
    next = mode;
    facts = await f.read();
    assert.deepEqual(facts.openPrRows?.map(({ number }) => number), [101]);
    assert.equal(facts.openPrRowsWhole, undefined);
    assert.equal(facts.openPrError, undefined);
    await pass(() => false);
    const row = rows().at(-1);
    assert.deepEqual(row?.open_prs, ["o/r#101"]);
    assert.equal(row?.whole, undefined);
    assert.equal(row?.cut_off, true);
    assert.match(String(row?.reason), mode === "failed" ? /REST page 2 could not be read.*gateway unavailable/ : /REST page 2 repeated/);
    const lines = output.splice(0).filter((line) => line.includes("The list is cut off"));
    assert.deepEqual(lines, [`The sweep read 100 open pull requests for o/r. The list is cut off. ${row?.reason}.`]);
  }
  next = "empty tail";
  facts = await f.read();
  await pass(() => false);
  assert.equal(rows().at(-1)?.whole, true);
  assert.equal(rows().at(-1)?.cut_off, undefined);
  assert.equal(rows().length, 4);
});

test("W1-T20456 invariant: a list shorter than a full page makes the same single request as before", () => {
  const calls: string[][] = [];
  const rows = fetchOpenPrsRest("o", "r", (args) => {
    calls.push(args);
    return args[1] === FIRST ? [pull(1)] : rollupAnswer(args[1]);
  });
  assert.deepEqual(rows.map(({ number }) => number), [1]);
  assert.deepEqual(calls.filter(([, path]) => path.includes("/pulls?")), [["api", FIRST]]);
  assert.equal(calls.length, 3);
});

test("W1-T20456 invariant: a first page that can't be read still throws", () => {
  const calls: string[][] = [];
  const outage = new Error("listing unavailable");
  assert.throws(() => fetchOpenPrsRest("o", "r", (args) => { calls.push(args); throw outage; }), (error) => error === outage);
  assert.deepEqual(calls, [["api", FIRST]]);
  assert.throws(() => fetchOpenPrsRest("o", "r", () => ({ message: "service unavailable" })));
});
