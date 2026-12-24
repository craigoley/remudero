/**
 * W1-T18596: the log-requests branch grew by 1,300 files a day and nothing ever removed one. GitHub cuts a tree listing
 * short at 7 MB, and from then on no daemon could read a request. The core daemon now removes what was answered a week ago.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  createLogRequestPass, LOG_REQUEST_BRANCH, LOG_REQUEST_CLEAN_MS, LOG_REQUEST_CLEANED_STEP, LOG_REQUEST_CLOSED_STEP, LOG_REQUEST_KEPT_MS,
  LOG_REQUEST_PASS_FAILED_STEP, LOG_REQUEST_START_BYTES, type LogRequestPorts,
} from "#src/lib/log-request-answers.js";
import type { LogRequestAnswer } from "#src/lib/log-request.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";

const REPO = "repos/acme/remudero-ops";
const HOUR = 60 * 60_000;
const ANSWER: LogRequestAnswer = { facts: [], tables: [], read: { files: 1, unread: 0, coldArchives: 0, rows: 1, replayed: 0, undated: 0 } };

function world() {
  const at = { ms: Date.parse("2026-12-20T00:00:00Z") };
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: LOG_REQUEST_BRANCH, nowMs: () => at.ms });
  const rows: Array<Record<string, unknown>> = [];
  const daemon = (over: Partial<LogRequestPorts> = {}) => createLogRequestPass({
    destination: () => ({ owner: "acme", repo: "remudero-ops" }), api: gh.api, instance: ["core"], primary: true, headroom: () => LOG_REQUEST_START_BYTES,
    run: async (texts) => ({ outcome: "answered", answers: texts.map(() => ANSWER) }), log: (step, extra) => { rows.push({ step, ...extra }); },
    clock: clockFromMillisFn(() => at.ms), ...over,
  });
  const ask = async (id: string, instance = "core") => {
    const parent = gh.refs.get(LOG_REQUEST_BRANCH)!;
    const base = await gh.api(["api", `${REPO}/git/commits/${parent}`]) as { tree: { sha: string } };
    const content = JSON.stringify({ instance, form: "count", per: "day", since: "2026-12-19T00:00:00Z", steps: ["a"] });
    const tree = await gh.api(["api", "--method", "POST", `${REPO}/git/trees`], { base_tree: base.tree.sha, tree: [{ path: `requests/${id}.json`, content }] }) as { sha: string };
    const commit = await gh.api(["api", "--method", "POST", `${REPO}/git/commits`], { tree: tree.sha, parents: [parent] }) as { sha: string };
    gh.refs.set(LOG_REQUEST_BRANCH, commit.sha);
  };
  const held = (id: string) => [`requests/${id}.json`, `seen/${id}.json`, `answers/${id}.md`].map((path) => gh.file(path) !== undefined);
  const steps = (step: string) => rows.filter((row) => row.step === step);
  return { at, gh, daemon, ask, held, steps };
}
const ALL = [true, true, true];
const NONE = [false, false, false];

test("W1-T18596: an answered request is removed a week after its answer and a request without an answer stays", async () => {
  const w = world();
  const tick = w.daemon();
  await tick();
  await w.ask("old-one");
  await w.ask("never-taken", "console");
  w.at.ms += HOUR;
  assert.equal((await tick()).state, "closed");
  // Console took its request and never finished it, so core does not refuse it.
  const console = w.daemon({ instance: ["console"], primary: false, headroom: () => 0 });
  await console();
  w.at.ms += 6 * 24 * HOUR;
  await w.ask("new-one");
  await tick();
  assert.deepEqual([w.held("old-one"), w.held("new-one"), w.held("never-taken")], [ALL, ALL, [true, true, false]], "six days: nothing goes");

  w.at.ms += LOG_REQUEST_KEPT_MS - 6 * 24 * HOUR + 1;
  assert.equal((await tick()).state, "idle");
  assert.deepEqual([w.held("old-one"), w.held("new-one"), w.held("never-taken")], [NONE, ALL, [true, true, false]]);
  assert.ok(w.gh.file("README.md"), "the guide stays");
  assert.deepEqual(w.steps(LOG_REQUEST_CLEANED_STEP).map((row) => [row.requests, row.files, row.files_left]), [[1, 3, 6]]);
  assert.equal(w.steps(LOG_REQUEST_CLOSED_STEP).length, 2, "a removed request is not answered again");
});

test("W1-T18596: only the core daemon cleans up, at most every six hours", async () => {
  const w = world();
  const core = w.daemon();
  await core();
  await w.ask("old-one");
  w.at.ms += HOUR;
  await core();
  w.at.ms += LOG_REQUEST_KEPT_MS + HOUR;
  await w.daemon({ instance: ["console"], primary: false })();
  assert.deepEqual(w.held("old-one"), ALL, "a product daemon removes nothing");
  await core();
  assert.deepEqual(w.held("old-one"), NONE);
  const looks = () => w.gh.calls.filter(({ args }) => args.some((a) => a.includes("&until="))).length;
  const before = looks();
  w.at.ms += LOG_REQUEST_CLEAN_MS - 1;
  await core();
  assert.equal(looks(), before);
  w.at.ms += 1;
  w.at.ms += HOUR;
  await core();
  assert.equal(looks(), before + 1);
  await w.daemon({ destination: () => ({ off: "none named" }) })();
  assert.equal(looks(), before + 1, "a daemon with no private repository looks at nothing");
});

test("W1-T18596: a clean-up that fails leaves one row and never stops the answers", async () => {
  const w = world();
  await w.daemon()();
  await w.ask("first-one");
  w.at.ms += HOUR;
  const answers = [async () => { throw new Error("HTTP 502"); }, async () => ({ message: "odd" })];
  for (const [n, history] of answers.entries()) {
    const result = await w.daemon({ api: async (args, body) => (args.some((a) => a.includes("&until=")) ? history() : w.gh.api(args, body)) })();
    assert.equal(result.state, n === 0 ? "closed" : "idle");
    assert.equal(w.steps(LOG_REQUEST_PASS_FAILED_STEP).length, n + 1);
    w.at.ms += HOUR;
  }
  assert.deepEqual(w.held("first-one"), ALL);
  assert.deepEqual(w.steps(LOG_REQUEST_PASS_FAILED_STEP).map((row) => row.phase), ["clean", "clean"]);
});
