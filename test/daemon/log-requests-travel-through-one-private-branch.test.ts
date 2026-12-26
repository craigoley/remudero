// W1-T18063: a log request travels through one branch of the private ops repository. These tests drive the daemon's pass
// over an in-memory GitHub that keeps refs, commits, trees and blobs the way the git-data API does.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { runDaemon } from "#src/lib/daemon.js";
import {
  createLogRequestPass, liveLogRequestPorts, LOG_REQUEST_ATTEMPTS, LOG_REQUEST_BRANCH, LOG_REQUEST_CLOSED_STEP, LOG_REQUEST_LIGHT_START_BYTES,
  LOG_REQUEST_PASS_FAILED_STEP, LOG_REQUEST_PASS_STEP, LOG_REQUEST_POLL_MS, LOG_REQUEST_START_BYTES, LOG_REQUEST_TRACE_MS, LOG_REQUEST_UNSEEN_MS, logRequestInstanceNames,
  type LogRequestPorts, type LogRequestRun,
} from "#src/lib/log-request-answers.js";
import { LOG_REQUEST_MAX_BYTES, logRequestGuide, type LogRequestAnswer } from "#src/lib/log-request.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";

type Row = Record<string, unknown>;
const REPO = "repos/acme/remudero-ops";
const ASK = { instance: "core", form: "count", per: "day", since: "2026-12-01T00:00:00Z", steps: ["a"] };
const ANSWER: LogRequestAnswer = { facts: [], tables: [{ title: "Rows per day (UTC)", columns: ["day", "rows"], rows: [["2026-12-01", "7"]], leftOut: 0 }],
  read: { files: 2, unread: 0, coldArchives: 0, rows: 7, replayed: 0, undated: 0, newest: "2026-12-01T09:00:00.000Z" } };
/** A child that answers every request it is given. */
const answerAll = (texts: readonly string[]): LogRequestRun => ({ outcome: "answered", answers: texts.map(() => ANSWER) });

function world(o: { private?: boolean; visibility?: string } = {}) {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: LOG_REQUEST_BRANCH, ...o });
  const at = { ms: Date.parse("2026-12-20T00:00:00Z") };
  const rows: Row[] = [];
  /** What the passes came to, apart from the rows about requests (W1-T18444). */
  const passes: Row[] = [];
  /** The requests of each read, by read. */
  const ran: string[][] = [];
  const daemon = (over: Partial<LogRequestPorts> = {}) => {
    const pass = createLogRequestPass({
      destination: () => ({ owner: "acme", repo: "remudero-ops" }), api: gh.api, instance: ["core", "remudero"], primary: true,
      headroom: () => LOG_REQUEST_START_BYTES, run: async (texts) => { ran.push([...texts]); return answerAll(texts); },
      log: (step, extra) => { (step === LOG_REQUEST_PASS_STEP ? passes : rows).push({ step, ...extra }); }, clock: clockFromMillisFn(() => at.ms), ...over,
    });
    return async () => { at.ms += LOG_REQUEST_POLL_MS; return pass(); };
  };
  /** A thread's commit of request files, made the way a thread makes it. */
  const put = async (files: Record<string, unknown>) => {
    const parent = gh.refs.get(LOG_REQUEST_BRANCH);
    const base = parent === undefined ? {} : { base_tree: ((await gh.api(["api", `${REPO}/git/commits/${parent}`])) as { tree: { sha: string } }).tree.sha };
    const tree = await gh.api(["api", "--method", "POST", `${REPO}/git/trees`], { ...base, tree: Object.entries(files).map(([name, body]) =>
      ({ path: `requests/${name}.json`, content: typeof body === "string" ? body : JSON.stringify(body) })) }) as { sha: string };
    const commit = await gh.api(["api", "--method", "POST", `${REPO}/git/commits`], { tree: tree.sha, parents: parent === undefined ? [] : [parent] }) as { sha: string };
    gh.refs.set(LOG_REQUEST_BRANCH, commit.sha);
  };
  const seen = (id: string) => JSON.parse(gh.file(`seen/${id}.json`) ?? "null") as { state: string; attempts: number; instance: string } | null;
  return { gh, at, rows, passes, ran, daemon, put, seen };
}

test("W1-T18063 criterion 6: a request is marked seen, run once and answered on the branch, every waiting request in one read", async (t) => {
  await t.test("the core daemon writes the branch and its guide, then answers every request in one read and one commit", async () => {
    const w = world();
    const tick = w.daemon();
    assert.equal((await tick()).state, "idle");
    assert.equal(w.gh.file("README.md"), logRequestGuide());
    await w.put({ "b-second": ASK, "a-first": ASK });
    const commits = () => w.gh.calls.filter(({ args }) => args.includes("PATCH")).length;
    const before = commits();
    assert.deepEqual(await tick(), { state: "closed", answered: ["a-first", "b-second"], refused: [] });
    assert.equal(commits() - before, 2, "one commit marks both as running, one carries both answers");
    assert.match(w.gh.file("answers/b-second.md")!, /\| 2026-12-01 \| 7 \|/);
    assert.deepEqual([w.seen("a-first")!.state, w.seen("a-first")!.instance], ["running", "core"]);
    assert.match(w.gh.file("answers/a-first.md")!, /\| 2026-12-01 \| 7 \|/);
    assert.deepEqual(w.ran.map((read) => read.length), [2]);
    assert.deepEqual(w.rows.map((r) => [r.step, r.request, r.outcome, r.form]), [[LOG_REQUEST_CLOSED_STEP, "a-first", "answered", "count"], [LOG_REQUEST_CLOSED_STEP, "b-second", "answered", "count"]]);
    await tick();
    const calls = w.gh.calls.length;
    assert.equal((await tick()).state, "idle");
    assert.equal(w.gh.calls.length - calls, 1, "an unchanged branch costs one read");
  });
  await t.test("the branch is read no more often than the poll interval", async () => {
    const w = world();
    const pass = createLogRequestPass({ destination: () => ({ off: "none named" }), api: w.gh.api, instance: ["core"], primary: true, headroom: () => 0,
      run: async (texts) => answerAll(texts), log: () => {}, clock: clockFromMillisFn(() => w.at.ms) });
    assert.deepEqual([await pass(), await pass(), w.gh.calls.length], [{ state: "off", why: "none named" }, { state: "idle" }, 0]);
  });
  await t.test("a request a thread commits while an answer is written is kept", async () => {
    const w = world();
    const tick = w.daemon({ run: async (texts) => { await w.put({ "late-one": ASK }); return answerAll(texts); } });
    await tick();
    await w.put({ "early-one": ASK });
    let raced = false;
    const api = w.gh.api;
    const racing = w.daemon({ api: async (args, body) => {
      if (args.includes("PATCH") && !raced) { raced = true; await w.put({ "raced-one": ASK }); }
      return api(args, body);
    } });
    assert.equal((await racing()).state, "closed");
    assert.ok(raced && w.gh.file("requests/raced-one.json") && w.gh.file("answers/early-one.md"));
  });
  await t.test("each refusal is an answer page that says why", async () => {
    const w = world();
    const tick = w.daemon();
    await w.put({ "bad-json": "{", "bad-form": { ...ASK, form: "grep" }, "too-long": `{"x":"${"y".repeat(LOG_REQUEST_MAX_BYTES)}"}` });
    assert.deepEqual(await tick(), { state: "closed", answered: [], refused: ["bad-form", "bad-json", "too-long"] });
    assert.match(w.gh.file("answers/bad-json.md")!, /not valid JSON/);
    assert.match(w.gh.file("answers/bad-form.md")!, /form must be one of/);
    assert.match(w.gh.file("answers/too-long.md")!, /larger than 8192 bytes/);
    assert.equal(w.ran.length, 0);
  });
  await t.test("a failed read and a withheld answer are refusals too", async () => {
    const w = world();
    await w.put({ "one-req": ASK });
    await w.daemon({ run: async () => ({ outcome: "failed", why: "the child ended with code 1" }) })();
    assert.match(w.gh.file("answers/one-req.md")!, /the read failed: the child ended with code 1/);
    await w.put({ "two-req": ASK, "clean-req": ASK });
    const mixed = await w.daemon({ run: async () => ({ outcome: "answered", answers: [ANSWER, { ...ANSWER, facts: ["Bearer abcdefghijklmnop"] }] }) })();
    assert.deepEqual(mixed, { state: "closed", answered: ["clean-req"], refused: ["two-req"] });
    assert.match(w.gh.file("answers/two-req.md")!, /withheld by the secret-value check/);
  });
});

test("W1-T18063 criterion 7: each instance answers only for itself, and the core daemon refuses by name what nobody takes", async () => {
  assert.deepEqual([logRequestInstanceNames("remudero"), logRequestInstanceNames("remudero-site"), logRequestInstanceNames("oley-arcade")],
    [["core", "remudero"], ["site", "remudero-site"], ["oley-arcade"]]);
  const w = world();
  await w.put({ "for-site": { ...ASK, instance: "site" }, "for-nobody": { ...ASK, instance: "ghost" }, "not-json": "{" });
  const site = w.daemon({ instance: logRequestInstanceNames("remudero-site"), primary: false });
  assert.deepEqual(await site(), { state: "closed", answered: ["for-site"], refused: [] });
  assert.equal(w.seen("for-site")!.instance, "site");
  assert.equal((await site()).state, "idle", "a product daemon leaves other names and unreadable files to core");
  assert.equal(w.gh.file("README.md"), undefined, "only core writes the guide");
  const core = w.daemon();
  assert.deepEqual(await core(), { state: "closed", answered: [], refused: ["not-json"] });
  assert.equal((await core()).state, "waiting");
  w.at.ms += LOG_REQUEST_UNSEEN_MS;
  assert.deepEqual(await core(), { state: "closed", answered: [], refused: ["for-nobody"] });
  assert.match(w.gh.file("answers/for-nobody.md")!, /no daemon answers for "ghost"/);
});

test("W1-T18063 criterion 5b: a read starts only with memory to spare, and one cut off three times is closed", async () => {
  const w = world();
  const free = { bytes: LOG_REQUEST_START_BYTES - 1 as number | undefined };
  let give: LogRequestRun = { outcome: "memory" };
  const tick = w.daemon({ headroom: () => free.bytes, run: async () => give });
  await w.put({ "wide-one": ASK });
  assert.equal((await tick()).state, "waiting");
  assert.deepEqual([w.seen("wide-one")!.state, w.seen("wide-one")!.attempts], ["waiting for memory", 0]);
  const head = w.gh.refs.get(LOG_REQUEST_BRANCH);
  await tick();
  assert.equal(w.gh.refs.get(LOG_REQUEST_BRANCH), head, "a request that still waits is not marked again");
  free.bytes = undefined;
  assert.equal((await tick()).state, "waiting", "an unknown reading starts nothing");
  free.bytes = LOG_REQUEST_START_BYTES;
  assert.equal((await tick()).state, "waiting", "the child gave its memory back");
  assert.equal(w.seen("wide-one")!.attempts, 0, "giving memory back is not a failed attempt");
  give = { outcome: "answered", answers: [ANSWER] };
  assert.equal((await tick()).state, "closed");
  free.bytes = LOG_REQUEST_LIGHT_START_BYTES;
  await w.put({ "light-one": { ...ASK, since: "2026-12-19T12:00:00Z", until: "2026-12-20T00:00:00Z" } });
  assert.deepEqual(await tick(), { state: "closed", answered: ["light-one"], refused: [] });

  const cut = world();
  await cut.put({ "long-one": ASK });
  for (let i = 0; i < LOG_REQUEST_ATTEMPTS; i++) {
    // A restart: the daemon ends inside the read, so its pass never settles, and a new daemon starts.
    void cut.daemon({ run: () => new Promise(() => {}) })();
    while (cut.seen("long-one")?.attempts !== i + 1) await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal((await cut.daemon()()).state, "closed");
  assert.match(cut.gh.file("answers/long-one.md")!, /cut off 3 times by a daemon restart/);
});

test("W1-T18063 criterion 8: invariant:answers-change-nothing: only the log-requests ref of a private repository is written, and the daemon runs as without it", async (t) => {
  await t.test("every call is a read, a tree, a commit or the one ref", async () => {
    const w = world();
    await w.put({ "one-req": ASK });
    const from = w.gh.calls.length;
    await w.daemon()();
    for (const { args } of w.gh.calls.slice(from)) {
      const method = args.includes("--method") ? args[args.indexOf("--method") + 1]! : "GET";
      const path = args.find((a) => a.startsWith("repos/"))!;
      if (method === "GET") { assert.match(path, /^repos\/acme\/remudero-ops(\/git\/(ref\/heads\/log-requests|commits\/|trees\/|blobs\/).*|\/commits\?sha=log-requests&until=.*)?$/); continue; }
      assert.match(`${method} ${path}`, /^(POST repos\/acme\/remudero-ops\/git\/(trees|commits|refs)|PATCH repos\/acme\/remudero-ops\/git\/refs\/heads\/log-requests)$/);
      assert.ok(!args.includes("force=true"));
    }
    assert.deepEqual([...w.gh.refs.keys()], [LOG_REQUEST_BRANCH]);
  });
  await t.test("a repository GitHub does not report private receives nothing, and the request is not run", async () => {
    for (const meta of [{ private: false }, { private: true, visibility: "internal" }]) {
      const w = world(meta);
      await w.put({ "one-req": ASK });
      const head = w.gh.refs.get(LOG_REQUEST_BRANCH);
      assert.equal((await w.daemon()()).state, "failed");
      assert.deepEqual([w.gh.refs.get(LOG_REQUEST_BRANCH), w.ran.length], [head, 0]);
      assert.match(String(w.rows[0]!.error), /refused: GitHub does not report acme\/remudero-ops private/);
    }
  });
  await t.test("a GitHub failure is one row and the request stays open", async () => {
    const w = world();
    await w.put({ "one-req": ASK });
    w.gh.failOn.pattern = /git\/ref\/heads/;
    const tick = w.daemon();
    assert.equal((await tick()).state, "failed");
    assert.deepEqual(w.rows.map((r) => r.step), [LOG_REQUEST_PASS_FAILED_STEP]);
    w.gh.failOn.pattern = undefined;
    assert.equal((await tick()).state, "closed");
  });
  await t.test("an answer GitHub cannot return whole fails the pass", async () => {
    const w = world();
    await w.put({ "one-req": ASK });
    const broken = (match: RegExp, value: unknown) => w.daemon({ api: async (args, body) => (args.some((a) => match.test(a)) ? value : w.gh.api(args, body)) });
    for (const [match, value] of [[/git\/ref\//, {}], [/git\/trees\/.*recursive/, { truncated: true, tree: [] }], [/git\/blobs/, {}], [/git\/commits$/, {}]] as const) {
      assert.equal((await broken(match, value)()).state, "failed", String(match));
    }
  });
  await t.test("the live ports name the state directory's private repository", () => {
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}log-requests-`));
    try {
      const live = liveLogRequestPorts({ stateDir: dir, owner: "acme", repo: "remudero", primary: true, entry: "x.ts", execArgv: [], gh: async () => ({}), registry: () => undefined, clock: clockFromMillisFn(() => 0), log: () => {} });
      assert.deepEqual(live.destination(), { off: "no private plan destination is named" });
      writeFileSync(join(dir, "plan-destination.json"), "{not json");
      assert.match(JSON.stringify(live.destination()), /not valid JSON/);
      writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
      assert.deepEqual(live.destination(), { owner: "acme", repo: "remudero-ops" });
      assert.deepEqual([live.instance[0], typeof live.headroom()], ["core", process.platform === "linux" ? "number" : typeof live.headroom()]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await t.test("the daemon starts the pass beside its tick, and a pass that throws leaves the loop as it was", async () => {
    const run = async (answerLogRequests?: () => Promise<unknown>) => {
      const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}log-requests-daemon-`));
      try {
        writeFileSync(join(root, "tasks.yaml"), "[]\n");
        let ticks = 0;
        const steps: string[] = [];
        const summary = await runDaemon(loadPlan(join(root, "tasks.yaml")), {
          ...hostIndependentDaemonDeps(), refreshMerged: () => () => false,
          runOne: async (id: string) => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" as const }),
          sweepOrphans: async () => { ticks++; return { killed: [], leftAlone: [] }; },
          ...(answerLogRequests === undefined ? {} : { answerLogRequests }),
          checkStop: () => (ticks >= 2 ? "two ticks seen" : undefined),
          sleep: async () => { await new Promise((resolve) => setImmediate(resolve)); }, log: (step) => { steps.push(step); },
        });
        return { reason: summary.stopReason, steps };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    let passes = 0;
    const [off, on, thrown] = [await run(), await run(async () => { passes++; }), await run(async () => { throw new Error("offline"); })];
    assert.ok(passes >= 1);
    assert.deepEqual([on.reason, thrown.reason], [off.reason, off.reason]);
    assert.ok(thrown.steps.includes(LOG_REQUEST_PASS_FAILED_STEP));
  });
});

test("W1-T18284: a request that was there first is answered before a later one with an earlier name", async () => {
  const w = world();
  const tick = w.daemon({ run: async (texts) => {
    if (w.ran.push([...texts]) === 1) await w.put({ "a-later": ASK });
    return answerAll(texts);
  } });
  await w.put({ "m-first": ASK, "z-second": ASK });
  assert.deepEqual([await tick(), await tick()], [
    { state: "closed", answered: ["m-first", "z-second"], refused: [] }, { state: "closed", answered: ["a-later"], refused: [] }]);
});

test("W1-T18284: a request that waits for memory does not hold back a smaller one", async () => {
  const w = world();
  const day = { ...ASK, since: "2026-12-19T12:00:00Z" };
  const free = { bytes: LOG_REQUEST_LIGHT_START_BYTES };
  const tick = w.daemon({ headroom: () => free.bytes });
  await w.put({ "a-wide": ASK, "b-day": day });
  assert.deepEqual(await tick(), { state: "closed", answered: ["b-day"], refused: [] });
  assert.equal(w.seen("a-wide")!.state, "waiting for memory");
  assert.equal((await tick()).state, "waiting");
  free.bytes = LOG_REQUEST_START_BYTES;
  assert.deepEqual(await tick(), { state: "closed", answered: ["a-wide"], refused: [] });
});

/** Requests over windows of the given lengths, all ending now. */
const windows = (w: ReturnType<typeof world>, days: Record<string, number>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(days).map(([name, d]) => [name, { ...ASK, since: new Date(w.at.ms - d * 86_400_000 + 3_600_000).toISOString() }]));
const sinceOf = (text: string): string => (JSON.parse(text) as { since: string }).since;

test("W1-T18374 criterion 1: waiting requests share one read for each window length, the short ones first", async () => {
  const w = world();
  const ask = windows(w, { "a-year": 365, "b-day": 1, "c-week": 6, "d-month": 30, "e-day": 1 });
  await w.put(ask);
  assert.deepEqual(await w.daemon()(), { state: "closed", answered: ["b-day", "e-day", "c-week", "d-month", "a-year"], refused: [] });
  const since = (id: string) => (ask[id] as { since: string }).since;
  assert.deepEqual(w.ran.map((read) => read.map(sinceOf)), [[since("b-day"), since("e-day")], [since("c-week")], [since("d-month"), since("a-year")]]);
  assert.equal(w.rows.find((r) => r.request === "a-year")!.shared, 2);
});

test("W1-T18374 criterion 3: after a read that was stopped, the next one takes the half with the shortest windows", async (t) => {
  const ids = (texts: readonly string[], ask: Record<string, unknown>) => texts.map((text) => Object.keys(ask).find((id) => JSON.stringify(ask[id]) === text)!);
  await t.test("a stop for memory", async () => {
    const w = world();
    const ask = windows(w, { "a-long": 6, "b-mid": 5, "c-short": 4, "d-least": 3 });
    await w.put(ask);
    const reads: string[][] = [];
    const tick = w.daemon({ run: async (texts) => { reads.push(ids(texts, ask)); return reads.length <= 2 ? { outcome: "memory" } : answerAll(texts); } });
    assert.equal((await tick()).state, "waiting");
    assert.deepEqual([w.seen("a-long")!.state, w.seen("a-long")!.attempts], ["waiting for memory", 0]);
    assert.equal((await tick()).state, "waiting");
    assert.deepEqual(await tick(), { state: "closed", answered: ["d-least"], refused: [] });
    assert.deepEqual(await tick(), { state: "closed", answered: ["c-short", "b-mid", "a-long"], refused: [] });
    assert.deepEqual(reads.map((r) => r.length), [4, 2, 1, 3]);
  });
  await t.test("a read that failed: the request that breaks it is refused alone, and the others are answered", async () => {
    const w = world();
    const ask = windows(w, { "a-good": 3, "b-breaks": 4, "c-good": 5 });
    await w.put(ask);
    const tick = w.daemon({ run: async (texts) => (ids(texts, ask).includes("b-breaks") ? { outcome: "failed", why: "it needed more than 1 GiB of memory" } : answerAll(texts)) });
    assert.equal((await tick()).state, "waiting");
    assert.deepEqual([w.seen("b-breaks")!.state, w.seen("b-breaks")!.attempts], ["waiting for a smaller read", 0]);
    const closed = { answered: [] as string[], refused: [] as string[] };
    for (let i = 0; i < 4; i++) {
      const result = await tick();
      if (result.state === "closed") { closed.answered.push(...result.answered); closed.refused.push(...result.refused); }
    }
    assert.deepEqual(closed, { answered: ["a-good", "c-good"], refused: ["b-breaks"] });
  });
  await t.test("a restart, which only the marks on the branch remember", async () => {
    const w = world();
    const ask = windows(w, { "a-long": 6, "b-mid": 5, "c-short": 4, "d-least": 3 });
    await w.put(ask);
    void w.daemon({ run: () => new Promise(() => {}) })();
    while (w.seen("a-long")?.attempts !== 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await w.daemon()(), { state: "closed", answered: ["d-least", "c-short"], refused: [] });
  });
});

/** The windows of the 46 requests that shared one read on 2026-12-23: hours ago they begin, hours ago they end, how many. */
const WAITING_46: ReadonlyArray<readonly [from: number, to: number, count: number]> = [
  [1.2, 0.2, 3], [3.2, 0, 1], [3.3, 0, 1], [5.4, 0, 1], [7.9, 0, 1], [8.6, 2.6, 7], [9.4, 2.9, 2], [9.4, 3.4, 1], [10.4,
  0.4, 4], [15.7, 0, 1], [16.9, 0, 4], [17.4, 0, 6], [23.4, 0, 2], [25.4, 2.9, 2], [26.7, 2.7, 1], [29.4, 6.4, 1], [41.4,
  17.4, 1], [52.4, 29.4, 1], [75.4, 52.4, 1], [281.4, 257.4, 1], [401.4, 377.4, 1], [521.4, 497.4, 1], [617.4, 593.4, 1],
  [713.4, 689.4, 1],
];

test("W1-T18449 criterion 1: no recent request shares a read with an old one, whatever the length of their windows", async () => {
  const w = world();
  const hoursAgo = (hours: number) => new Date(w.at.ms - hours * 3_600_000).toISOString();
  const asks = WAITING_46.flatMap(([from, to, count]) => Array.from({ length: count }, () => ({ ...ASK, since: hoursAgo(from), until: hoursAgo(to) })));
  assert.equal(asks.length, 46);
  await w.put(Object.fromEntries(asks.map((ask, i) => [`ask-${i}`, ask])));
  assert.equal((await w.daemon()()).state, "closed");
  const reachDays = w.ran.map((read) => read.map((text) => (w.at.ms - Date.parse(sinceOf(text))) / 86_400_000));
  assert.deepEqual(reachDays.map((read) => read.length), [39, 2, 5]);
  assert.ok(Math.max(...reachDays[0]!) <= 2 && Math.max(...reachDays[1]!) <= 8 && Math.min(...reachDays[2]!) > 8);
});

test("W1-T18449 criterion 3: in one reach, a request for a day does not wait for the memory a longer one needs", async () => {
  const w = world();
  await w.put(windows(w, { "a-longer": 2, "b-day": 1 }));
  const free = { bytes: LOG_REQUEST_LIGHT_START_BYTES };
  const tick = w.daemon({ headroom: () => free.bytes });
  assert.deepEqual(await tick(), { state: "closed", answered: ["b-day"], refused: [] });
  assert.equal(w.seen("a-longer")!.state, "waiting for memory");
  free.bytes = LOG_REQUEST_START_BYTES;
  assert.deepEqual(await tick(), { state: "closed", answered: ["a-longer"], refused: [] });
});

test("W1-T18374 criterion 4: invariant:one-low-priority-read: reads never overlap, and each still waits for its own memory limit", async () => {
  const w = world();
  await w.put(windows(w, { "a-day": 1, "b-week": 6, "c-month": 30 }));
  const free = { bytes: LOG_REQUEST_LIGHT_START_BYTES };
  let running = 0;
  const tick = w.daemon({ headroom: () => free.bytes, run: async (texts) => {
    assert.equal(++running, 1);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    return answerAll(texts);
  } });
  assert.deepEqual(await tick(), { state: "closed", answered: ["a-day"], refused: [] });
  assert.deepEqual(["b-week", "c-month"].map((id) => w.seen(id)!.state), ["waiting for memory", "waiting for memory"]);
  free.bytes = LOG_REQUEST_START_BYTES;
  assert.deepEqual(await tick(), { state: "closed", answered: ["b-week", "c-month"], refused: [] });
});

/** A daemon whose long read ends when the test says so, and whose looks beside it are counted by `sleep`. */
function longRead(w: ReturnType<typeof world>, beside: (look: number) => Promise<void>, over: Partial<LogRequestPorts> = {}) {
  let end = (): void => {};
  let looks = 0;
  const live = { long: 0, short: 0, most: [0, 0] };
  const tick = w.daemon({
    sleep: async () => { await beside(++looks); if (looks === 4) { end(); await new Promise((resolve) => setImmediate(resolve)); } },
    run: async (texts) => {
      w.ran.push([...texts]);
      const kind = texts.some((text) => w.at.ms - Date.parse(sinceOf(text)) > 2 * 86_400_000 + LOG_REQUEST_POLL_MS) ? "long" : "short";
      live[kind]++;
      live.most = [Math.max(live.most[0]!, live.long), Math.max(live.most[1]!, live.short)];
      await (kind === "long" ? new Promise<void>((resolve) => { end = resolve; setTimeout(resolve, 2_000); }) : new Promise((resolve) => setImmediate(resolve)));
      live[kind]--;
      return answerAll(texts);
    },
    ...over,
  });
  return { tick, live };
}

test("W1-T19006: a short request that arrives during a long read is answered before that read ends", async () => {
  const w = world();
  await w.put(windows(w, { "a-week": 6 }));
  // Two restarts cut the long read off before, so it now runs for the last time: a look beside it must not close it as cut off.
  for (const attempts of [1, 2]) {
    void w.daemon({ run: () => new Promise(() => {}) })();
    while (w.seen("a-week")?.attempts !== attempts) await new Promise((resolve) => setImmediate(resolve));
  }
  const during: unknown[] = [];
  const { tick, live } = longRead(w, async (look) => {
    if (look === 1) await w.put(windows(w, { "b-day": 1, "c-day": 1, "d-month": 30 }));
    if (look === 3) during.push(w.gh.file("answers/b-day.md") !== undefined, w.gh.file("answers/a-week.md") !== undefined, w.seen("a-week")!.attempts, w.seen("d-month"));
  });
  assert.deepEqual(await tick(), { state: "closed", answered: ["a-week"], refused: [] });
  assert.deepEqual(during, [true, false, LOG_REQUEST_ATTEMPTS, null], "the short one is answered, the long one still runs, and a second long one has not started");
  assert.deepEqual(live.most, [1, 1], "at most one read of each kind at a time");
  assert.deepEqual(w.ran.map((read) => read.length), [1, 2]);
  assert.deepEqual(await w.daemon()(), { state: "closed", answered: ["d-month"], refused: [] });
});

test("W1-T19006: a short read beside a long one still waits for its own memory, and a failed look leaves the long read alone", async () => {
  const w = world();
  await w.put(windows(w, { "a-week": 6 }));
  const free = { bytes: LOG_REQUEST_START_BYTES };
  const api = w.gh.api;
  let broken = false;
  const { tick } = longRead(w, async (look) => {
    if (look === 1) { free.bytes = LOG_REQUEST_LIGHT_START_BYTES - 1; await w.put(windows(w, { "b-day": 1 })); }
    if (look === 2) assert.equal(w.seen("b-day")!.state, "waiting for memory");
    broken = look === 3;
  }, { headroom: () => free.bytes, api: async (args, body) => { if (broken) throw new Error("read ECONNRESET"); return api(args, body); } });
  assert.deepEqual(await tick(), { state: "closed", answered: ["a-week"], refused: [] });
  assert.deepEqual(w.rows.filter((r) => r.step === LOG_REQUEST_PASS_FAILED_STEP).map((r) => [r.error, r.phase]), [["read ECONNRESET", "beside"]]);
  assert.equal(w.ran.length, 1);
});

test("W1-T18444 criterion 1: a daemon that finds nothing to answer writes a row at its first look and then every hour", async () => {
  const w = world();
  const tick = w.daemon();
  const startedAt = w.at.ms;
  while (w.at.ms - startedAt < 3 * LOG_REQUEST_TRACE_MS) await tick();
  assert.deepEqual(w.passes.map((row) => [row.state, row.open, row.instance]), Array.from({ length: 3 }, () => ["idle", 0, "core"]));
});

test("W1-T18444 criterion 2: each change of what a look came to writes a row at once, with the number of open requests and the reason", async () => {
  const w = world();
  let free = LOG_REQUEST_START_BYTES;
  let broken = false;
  let off = false;
  const tick = w.daemon({ headroom: () => free, destination: () => (off ? { off: "no private repository" } : { owner: "acme", repo: "remudero-ops" }),
    api: async (args, body) => { if (broken) throw new Error("HTTP 502"); return w.gh.api(args, body); } });
  await tick();
  free = 0;
  await w.put({ "a-first": ASK, "b-second": ASK });
  await tick();
  await tick();
  free = LOG_REQUEST_START_BYTES;
  assert.equal((await tick()).state, "closed");
  await tick();
  broken = true;
  assert.equal((await tick()).state, "failed");
  broken = false;
  await tick();
  off = true;
  await tick();
  assert.deepEqual(w.passes.map((row) => [row.state, row.open, row.why]), [
    ["idle", 0, undefined], ["waiting", 2, undefined], ["idle", 0, undefined], ["idle", 0, undefined], ["off", 0, "no private repository"]]);
  assert.deepEqual(w.rows.map((row) => row.step), [LOG_REQUEST_CLOSED_STEP, LOG_REQUEST_CLOSED_STEP, LOG_REQUEST_PASS_FAILED_STEP], "closed requests and a failed look keep their own rows");
});
