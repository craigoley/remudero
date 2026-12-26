/**
 * W1-T18626: a request whose file name held an underscore or a capital letter was passed over without a word: 18 of them
 * by 2026-12-24. Such a name is now read, and core answers any other file under requests/ with the rule for names.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  createLogRequestPass, LOG_REQUEST_BRANCH, LOG_REQUEST_CLEAN_MS, LOG_REQUEST_CLOSED_STEP, LOG_REQUEST_KEPT_MS, LOG_REQUEST_START_BYTES, type LogRequestPorts,
} from "#src/lib/log-request-answers.js";
import { LOG_REQUEST_NAME_RULE, logRequestGuide } from "#src/lib/log-request.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";

const REPO = "repos/acme/remudero-ops";
const HOUR = 60 * 60_000;
const ASK = JSON.stringify({ instance: "core", form: "count", per: "day", since: "2026-12-19T00:00:00Z", steps: ["a"] });

async function world(paths: string[]) {
  const at = { ms: Date.parse("2026-12-20T00:00:00Z") };
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: LOG_REQUEST_BRANCH, nowMs: () => at.ms });
  const rows: Array<Record<string, unknown>> = [];
  let reads = 0;
  const daemon = (over: Partial<LogRequestPorts> = {}) => createLogRequestPass({
    destination: () => ({ owner: "acme", repo: "remudero-ops" }), api: gh.api, instance: ["core"], primary: true, headroom: () => LOG_REQUEST_START_BYTES,
    run: async (texts) => {
      reads += texts.length;
      return { outcome: "answered", answers: texts.map(() => ({ facts: [], tables: [], read: { files: 1, unread: 0, coldArchives: 0, rows: 1, replayed: 0, undated: 0 } })) };
    },
    log: (step, extra) => { rows.push({ step, ...extra }); }, clock: clockFromMillisFn(() => at.ms), ...over,
  });
  const tree = await gh.api(["api", "--method", "POST", `${REPO}/git/trees`], { tree: paths.map((path) => ({ path, content: ASK })) }) as { sha: string };
  const commit = await gh.api(["api", "--method", "POST", `${REPO}/git/commits`], { tree: tree.sha, parents: [] }) as { sha: string };
  gh.refs.set(LOG_REQUEST_BRANCH, commit.sha);
  return { at, gh, daemon, reads: () => reads, closed: () => rows.filter((row) => row.step === LOG_REQUEST_CLOSED_STEP) };
}

test("W1-T18626: a request whose name holds an underscore or a capital letter is answered", async () => {
  const w = await world(["requests/1224-0549-s-in_flight.json", "requests/m-1224-0225-A-baseline.json"]);
  await w.daemon()();
  assert.equal(w.reads(), 2);
  assert.deepEqual(w.closed().map((row) => [row.request, row.outcome]).sort(), [["1224-0549-s-in_flight", "answered"], ["m-1224-0225-A-baseline", "answered"]]);
  assert.match(w.gh.file("answers/1224-0549-s-in_flight.md") ?? "", /^# /);
  assert.match(w.gh.file("answers/m-1224-0225-A-baseline.md") ?? "", /^# /);
});

test("W1-T18626: a file name that cannot be used gets one page that says which names can", async () => {
  const names = ["two words", "no-ending.yaml", "folder/inside", "ab"];
  const w = await world(["requests/two words.json", "requests/no-ending.yaml", "requests/folder/inside.json", "requests/ab.json"]);
  await w.daemon({ instance: ["console"], primary: false })();
  assert.equal(w.closed().length, 0, "a product daemon leaves them to core");
  const core = w.daemon();
  await core();
  for (const name of names) assert.ok(w.gh.file(`answers/${name}.md`)?.includes(LOG_REQUEST_NAME_RULE), name);
  assert.ok(logRequestGuide().includes(LOG_REQUEST_NAME_RULE), "the guide states the same rule");
  w.at.ms += HOUR;
  assert.equal((await core()).state, "idle");
  assert.equal(w.closed().length, names.length, "each is answered once");
  assert.equal(w.reads(), 0, "none of them is run");

  w.at.ms += LOG_REQUEST_KEPT_MS + LOG_REQUEST_CLEAN_MS;
  await core();
  for (const path of ["requests/two words.json", "requests/no-ending.yaml", "requests/folder/inside.json", "answers/two words.md", "answers/no-ending.yaml.md"]) {
    assert.equal(w.gh.file(path), undefined, `${path} is removed after a week like any other`);
  }
});
