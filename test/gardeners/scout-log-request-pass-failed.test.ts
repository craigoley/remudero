import assert from "node:assert/strict";
import { test } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  createLogRequestPass, logRequestBranch, LOG_REQUEST_BRANCH, LOG_REQUEST_CLOSED_STEP,
  LOG_REQUEST_PASS_FAILED_STEP, LOG_REQUEST_POLL_MS, LOG_REQUEST_START_BYTES,
} from "#src/lib/log-request-answers.js";
import type { LogRequestAnswer } from "#src/lib/log-request.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";

const ANSWER: LogRequestAnswer = { facts: [], tables: [], read: { files: 1, unread: 0, coldArchives: 0, rows: 1, replayed: 0, undated: 0 } };

function world() {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "ops", fileBranch: LOG_REQUEST_BRANCH });
  const branch = logRequestBranch({ api: gh.api }, { owner: "acme", repo: "ops" });
  let now = Date.parse("2026-12-28T12:00:00Z");
  const rows: Array<Record<string, unknown>> = [];
  const runs: string[][] = [];
  const pass = createLogRequestPass({
    destination: () => ({ owner: "acme", repo: "ops" }), api: gh.api, instance: ["core"], primary: true,
    headroom: () => LOG_REQUEST_START_BYTES, clock: clockFromMillisFn(() => now),
    run: async (texts) => { runs.push([...texts]); return { outcome: "answered", answers: texts.map(() => ANSWER) }; },
    log: (step, extra) => { rows.push({ step, ...extra }); },
  });
  const ask = () => JSON.stringify({ instance: "core", form: "count", per: "day", since: "2026-12-28T00:00:00Z", steps: ["a"] });
  const tick = async () => { now += LOG_REQUEST_POLL_MS; return pass(); };
  return { gh, branch, rows, runs, ask, tick };
}

test("W1-T19555: log_request.pass_failed no longer recurs", async (t) => {
  for (const marker of ["{", "null", "[]", '{"state":"running","attempts":"1"}', '{"state":"running","attempts":-1}',
    '{"state":"running","attempts":1.5}', '{"state":"unknown","attempts":0}', '{"attempts":0}']) {
    await t.test(marker, async () => {
      const w = world();
      // The branch's file editor can leave a malformed marker beside otherwise valid requests.
      await w.branch.write("requests and an edited seen marker", {
        "requests/a-broken.json": w.ask(), "seen/a-broken.json": marker,
        "requests/z-healthy.json": w.ask(),
      });
      assert.deepEqual(await w.tick(), { state: "closed", answered: ["z-healthy"], refused: ["a-broken"] });
      assert.match(w.gh.file("answers/a-broken.md")!, /the seen marker .*submit a new request/);
      assert.ok(w.gh.file("answers/z-healthy.md"));
      assert.deepEqual(w.runs.map((texts) => texts.length), [1]);
      for (let n = 0; n < 3; n++) assert.equal((await w.tick()).state, "idle");
      assert.equal(w.rows.filter((row) => row.step === LOG_REQUEST_PASS_FAILED_STEP).length, 0);
      assert.deepEqual(w.rows.filter((row) => row.step === LOG_REQUEST_CLOSED_STEP).map((row) => [row.request, row.outcome]),
        [["a-broken", "refused"], ["z-healthy", "answered"]]);
    });
  }
});

test("W1-T19555: the symptom is still recorded when its failure occurs", async () => {
  const w = world();
  await w.branch.write("a waiting request", { "requests/a-waiting.json": w.ask(), "seen/a-waiting.json": "{" });
  w.gh.failOn.pattern = /GET .*\/git\/blobs\//;
  for (let n = 0; n < 2; n++) {
    const result = await w.tick();
    assert.equal(result.state, "failed");
    const failures = w.rows.filter((row) => row.step === LOG_REQUEST_PASS_FAILED_STEP);
    assert.equal(failures.length, n + 1);
    assert.match(String(failures[n]!.error), /HTTP 422: GET .*\/git\/blobs\//);
    assert.equal(w.gh.file("answers/a-waiting.md"), undefined);
  }
  w.gh.failOn.pattern = undefined;
  assert.deepEqual(await w.tick(), { state: "closed", answered: [], refused: ["a-waiting"] });
  assert.equal(w.rows.filter((row) => row.step === LOG_REQUEST_PASS_FAILED_STEP).length, 2);
});
