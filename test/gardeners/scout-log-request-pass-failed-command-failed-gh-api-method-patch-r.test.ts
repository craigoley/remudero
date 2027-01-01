import assert from "node:assert/strict";
import { test } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { createLogRequestPass, logRequestBranch, LOG_REQUEST_BRANCH, LOG_REQUEST_PASS_FAILED_STEP, LOG_REQUEST_POLL_MS, LOG_REQUEST_START_BYTES } from "#src/lib/log-request-answers.js";
import { fakeGitDataGitHub, type FakeGhApi } from "#test/helpers/fake-github.js";

const DESTINATION = { owner: "acme", repo: "ops" };
const REF = `repos/acme/ops/git/refs/heads/${LOG_REQUEST_BRANCH}`;
const REQUEST = JSON.stringify({ instance: "core", form: "count", per: "day", since: "2026-12-31T00:00:00Z", steps: ["a"] });
const refusal = (args: string[]) => new Error(`Command failed: gh ${args.join(" ")} -i\ngh: Reference cannot be updated (HTTP 422)\n`);

async function world(patch: (args: string[], api: FakeGhApi, branch: ReturnType<typeof logRequestBranch>) => Promise<unknown>) {
  const gh = fakeGitDataGitHub({ ...DESTINATION, fileBranch: LOG_REQUEST_BRANCH });
  const branch = logRequestBranch({ api: gh.api }, DESTINATION);
  await branch.write("submit a request", { "requests/first.json": REQUEST });
  let now = Date.parse("2026-12-31T12:00:00Z");
  const failures: Record<string, unknown>[] = [];
  const pass = createLogRequestPass({
    destination: () => DESTINATION, instance: ["core"], primary: false,
    api: (args, body) => args[2] === "PATCH" && args[3] === REF ? patch(args, gh.api, branch) : gh.api(args, body),
    headroom: () => LOG_REQUEST_START_BYTES, clock: clockFromMillisFn(() => now),
    run: async () => ({ outcome: "answered", answers: [{ facts: [], tables: [], read: { files: 1, unread: 0, coldArchives: 0, rows: 1, replayed: 0, undated: 0 } }] }),
    log: (step, extra) => { if (step === LOG_REQUEST_PASS_FAILED_STEP) failures.push(extra); },
  });
  return { gh, failures, async tick() { now += LOG_REQUEST_POLL_MS; return pass(); } };
}

test("W1-T20263: log_request.pass_failed no longer recurs", async () => {
  let raced = false;
  const w = await world(async (args, api, branch) => {
    if (raced) return api(args);
    raced = true;
    await branch.write("a thread submits a concurrent request", { "requests/second.json": REQUEST });
    assert.ok(args.includes("force=false"));
    await assert.rejects(api(args), /Update is not a fast forward/);
    throw refusal(args);
  });

  assert.deepEqual(await w.tick(), { state: "closed", answered: ["first"], refused: [] });
  assert.ok(raced);
  assert.ok(w.gh.file("answers/first.md"));
  assert.equal(w.gh.file("requests/second.json"), REQUEST);
  assert.deepEqual(await w.tick(), { state: "closed", answered: ["second"], refused: [] });
  assert.ok(w.gh.file("answers/second.md"));
  assert.deepEqual(w.failures, []);
});

test("W1-T20263: the symptom is still recorded when its failure occurs", async () => {
  const refusals: Error[] = [];
  let blocked = true;
  const w = await world(async (args, api) => {
    if (!blocked) return api(args);
    const error = refusal(args);
    refusals.push(error);
    throw error;
  });

  assert.equal((await w.tick()).state, "failed");
  assert.equal(refusals.length, 3);
  assert.deepEqual(w.failures, [{ error: refusals[2]!.message }]);
  assert.equal(w.gh.file("answers/first.md"), undefined);

  blocked = false;
  assert.deepEqual(await w.tick(), { state: "closed", answered: ["first"], refused: [] });
  assert.ok(w.gh.file("answers/first.md"));
  assert.equal(w.failures.length, 1);
});
