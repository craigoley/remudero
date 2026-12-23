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
  LOG_REQUEST_PASS_FAILED_STEP, LOG_REQUEST_POLL_MS, LOG_REQUEST_START_BYTES, LOG_REQUEST_UNSEEN_MS, logRequestInstanceNames,
  type LogRequestPorts, type LogRequestRun,
} from "#src/lib/log-request-answers.js";
import { LOG_REQUEST_MAX_BYTES, logRequestGuide } from "#src/lib/log-request.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";

type Row = Record<string, unknown>;
const REPO = "repos/acme/remudero-ops";
const ASK = { instance: "core", form: "count", per: "day", since: "2026-12-01T00:00:00Z", steps: ["a"] };
const ANSWER: LogRequestRun = { outcome: "answered", answer: { facts: [], tables: [{ title: "Rows per day (UTC)", columns: ["day", "rows"], rows: [["2026-12-01", "7"]], leftOut: 0 }],
  read: { files: 2, unread: 0, coldArchives: 0, rows: 7, replayed: 0, undated: 0, newest: "2026-12-01T09:00:00.000Z" } } };

function world(o: { private?: boolean; visibility?: string } = {}) {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: LOG_REQUEST_BRANCH, ...o });
  const at = { ms: Date.parse("2026-12-20T00:00:00Z") };
  const rows: Row[] = [];
  const ran: string[] = [];
  const daemon = (over: Partial<LogRequestPorts> = {}) => {
    const pass = createLogRequestPass({
      destination: () => ({ owner: "acme", repo: "remudero-ops" }), api: gh.api, instance: ["core", "remudero"], primary: true,
      headroom: () => LOG_REQUEST_START_BYTES, run: async (text) => { ran.push(text); return ANSWER; },
      log: (step, extra) => { rows.push({ step, ...extra }); }, clock: clockFromMillisFn(() => at.ms), ...over,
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
  return { gh, at, rows, ran, daemon, put, seen };
}

test("W1-T18063 criterion 6: a request is marked seen, run once and answered on the branch, one request a pass", async (t) => {
  await t.test("the core daemon writes the branch and its guide, then answers requests in name order", async () => {
    const w = world();
    const tick = w.daemon();
    assert.equal((await tick()).state, "idle");
    assert.equal(w.gh.file("README.md"), logRequestGuide());
    await w.put({ "b-second": ASK, "a-first": ASK });
    assert.deepEqual(await tick(), { state: "closed", id: "a-first", outcome: "answered" });
    assert.equal(w.gh.file("answers/b-second.md"), undefined);
    assert.deepEqual([w.seen("a-first")!.state, w.seen("a-first")!.instance], ["running", "core"]);
    assert.match(w.gh.file("answers/a-first.md")!, /\| 2026-12-01 \| 7 \|/);
    assert.deepEqual(await tick(), { state: "closed", id: "b-second", outcome: "answered" });
    assert.equal(w.ran.length, 2);
    assert.deepEqual(w.rows.map((r) => [r.step, r.request, r.outcome, r.form]), [[LOG_REQUEST_CLOSED_STEP, "a-first", "answered", "count"], [LOG_REQUEST_CLOSED_STEP, "b-second", "answered", "count"]]);
    await tick();
    const before = w.gh.calls.length;
    assert.equal((await tick()).state, "idle");
    assert.equal(w.gh.calls.length - before, 1, "an unchanged branch costs one read");
  });
  await t.test("the branch is read no more often than the poll interval", async () => {
    const w = world();
    const pass = createLogRequestPass({ destination: () => ({ off: "none named" }), api: w.gh.api, instance: ["core"], primary: true, headroom: () => 0,
      run: async () => ANSWER, log: () => {}, clock: clockFromMillisFn(() => w.at.ms) });
    assert.deepEqual([await pass(), await pass(), w.gh.calls.length], [{ state: "off", why: "none named" }, { state: "idle" }, 0]);
  });
  await t.test("a request a thread commits while an answer is written is kept", async () => {
    const w = world();
    const tick = w.daemon({ run: async () => { await w.put({ "late-one": ASK }); return ANSWER; } });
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
    for (let i = 0; i < 3; i++) assert.equal((await tick()).state, "closed");
    assert.match(w.gh.file("answers/bad-json.md")!, /not valid JSON/);
    assert.match(w.gh.file("answers/bad-form.md")!, /form must be one of/);
    assert.match(w.gh.file("answers/too-long.md")!, /larger than 8192 bytes/);
    assert.equal(w.ran.length, 0);
  });
  await t.test("a failed read and a withheld answer are refusals too", async () => {
    const w = world();
    await w.put({ "one-req": ASK, "two-req": ASK });
    await w.daemon({ run: async () => ({ outcome: "failed", why: "the child ended with code 1" }) })();
    assert.match(w.gh.file("answers/one-req.md")!, /the read failed: the child ended with code 1/);
    await w.daemon({ run: async () => ({ ...ANSWER, answer: { ...ANSWER.answer, facts: ["Bearer abcdefghijklmnop"] } }) as LogRequestRun })();
    assert.match(w.gh.file("answers/two-req.md")!, /withheld by the secret-value check/);
  });
});

test("W1-T18063 criterion 7: each instance answers only for itself, and the core daemon refuses by name what nobody takes", async () => {
  assert.deepEqual([logRequestInstanceNames("remudero"), logRequestInstanceNames("remudero-site"), logRequestInstanceNames("oley-arcade")],
    [["core", "remudero"], ["site", "remudero-site"], ["oley-arcade"]]);
  const w = world();
  await w.put({ "for-site": { ...ASK, instance: "site" }, "for-nobody": { ...ASK, instance: "ghost" }, "not-json": "{" });
  const site = w.daemon({ instance: logRequestInstanceNames("remudero-site"), primary: false });
  assert.deepEqual(await site(), { state: "closed", id: "for-site", outcome: "answered" });
  assert.equal(w.seen("for-site")!.instance, "site");
  assert.equal((await site()).state, "idle", "a product daemon leaves other names and unreadable files to core");
  assert.equal(w.gh.file("README.md"), undefined, "only core writes the guide");
  const core = w.daemon();
  assert.deepEqual(await core(), { state: "closed", id: "not-json", outcome: "refused" });
  assert.equal((await core()).state, "waiting");
  w.at.ms += LOG_REQUEST_UNSEEN_MS;
  assert.deepEqual(await core(), { state: "closed", id: "for-nobody", outcome: "refused" });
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
  give = ANSWER;
  assert.equal((await tick()).state, "closed");
  free.bytes = LOG_REQUEST_LIGHT_START_BYTES;
  await w.put({ "light-one": { ...ASK, since: "2026-12-19T12:00:00Z", until: "2026-12-20T00:00:00Z" } });
  assert.deepEqual(await tick(), { state: "closed", id: "light-one", outcome: "answered" });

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
      if (method === "GET") { assert.match(path, /^repos\/acme\/remudero-ops(\/git\/(ref\/heads\/log-requests|commits\/|trees\/|blobs\/).*)?$/); continue; }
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
      const live = liveLogRequestPorts({ stateDir: dir, repo: "remudero", primary: true, entry: "x.ts", execArgv: [], gh: async () => ({}), clock: clockFromMillisFn(() => 0), log: () => {} });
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
  const tick = w.daemon({ run: async (text) => {
    if (w.ran.push(text) === 1) await w.put({ "a-later": ASK });
    return ANSWER;
  } });
  await w.put({ "m-first": ASK, "z-second": ASK });
  const order: unknown[] = [];
  for (let i = 0; i < 3; i++) order.push((await tick() as { id?: string }).id);
  assert.deepEqual(order, ["m-first", "z-second", "a-later"]);
});

test("W1-T18284: a request that waits for memory does not hold back a smaller one", async () => {
  const w = world();
  const day = { ...ASK, since: "2026-12-19T12:00:00Z" };
  const free = { bytes: LOG_REQUEST_LIGHT_START_BYTES };
  const tick = w.daemon({ headroom: () => free.bytes });
  await w.put({ "a-wide": ASK, "b-day": day });
  assert.deepEqual(await tick(), { state: "closed", id: "b-day", outcome: "answered" });
  assert.equal(w.seen("a-wide")!.state, "waiting for memory");
  assert.equal((await tick()).state, "waiting");
  free.bytes = LOG_REQUEST_START_BYTES;
  assert.deepEqual(await tick(), { state: "closed", id: "a-wide", outcome: "answered" });
});
