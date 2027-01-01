import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { checkReaderAgreement, type ReaderAgreementOptions } from "#src/lib/reader-agreement.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** The reader-agreement check counts the queued tasks from the ledger. A merged task's status is settled by its saved
 *  credit, so its own rows, which are most of the window, are not parsed for that count. */

type Row = Record<string, unknown>;
const CREDITED = "W1-T1";
const HELD = "W1-T2";
const QUEUED = "W1-T3";
const at = (minute: number): string => `2026-10-10T08:${String(minute).padStart(2, "0")}:00.000Z`;
const pull = (number: number): string => `https://github.com/o/r/pull/${number}`;

/** The rows of a build that failed for data it cannot fetch: they turn an unmerged task's status to blocked. */
const heldRows = (id: string): Row[] => [
  { ts: at(1), task_id: id, run_id: `run-${id}`, step: "run.start" },
  { ts: at(2), task_id: id, run_id: `run-${id}`, step: "verdict", verdict: "blocked_external_data" },
  { ts: at(3), task_id: id, run_id: `run-${id}`, step: "dispatch.blocked_independent", verdict: "blocked_external_data" },
];
const ownRows = (id: string): Row[] => Array.from({ length: 200 }, (_, i) =>
  ({ ts: at(i % 50), host: "fixture", actor_pid: process.pid, task_id: id, run_id: `run-${id}`, step: "worker.turn", n: i, fixture: "own-row" }));

let instances = 0;
function setUp(t: TestContext, rows: Row[], merged: Row[] = []) {
  const { dir } = ownedFixtureDir(t, "credited-rows");
  const state = join(dir, "state");
  mkdirSync(state);
  mkdirSync(join(dir, "plan"));
  const lines = rows.map(row => JSON.stringify(row));
  writeFileSync(join(state, "ledger.2026-10-10T08-55-00-000Z.ndjson.gz"), gzipSync(lines.join("\n") + "\n"));
  writeFileSync(join(state, "ledger.ndjson"), JSON.stringify({ ts: at(59), task_id: "DAEMON", run_id: "d", step: "daemon.alive" }) + "\n");
  writeFileSync(join(state, "status.json"), JSON.stringify({ tasks: {} }));
  writeFileSync(join(state, "merge-credit.json"), JSON.stringify({
    [CREDITED]: { trailer: { source: "trailer", prUrl: pull(1), prNumber: 1, prState: "MERGED" } },
  }));
  const github = { ...buildBatchedGithub("o", `credited-rows-${process.pid}-${instances++}`, {
    fetchAll: () => merged as never, fetchAllIssues: () => [], commitTrailerIndex: () => new Map(), ttlMs: 3_600_000,
  }), changedFiles: () => undefined };
  const reads: number[] = [];
  const check = async ({ everyLine = false, defaultCorpus = false } = {}): Promise<unknown> => {
    const options: ReaderAgreementOptions = {
      ledgerPath: join(state, "ledger.ndjson"), runId: "SWEEP-credited", owner: "o", repo: "r", openPrCount: 0, appendLine: () => {},
      plan: loadPlanFromYaml([CREDITED, HELD, QUEUED].map(id =>
        `- id: ${id}\n  title: fixture ${id}\n  repo: r\n  type: implement\n  depends_on: []\n  status: queued\n`).join(""), "fixture"),
      queueGithub: () => github, boardReader: () => ({ dispatchStreaks: {}, healthyDeploys: {}, queuedTaskCount: -1 }),
      independentCorpus: defaultCorpus ? undefined : async (root, opts) => {
        const read = await readLedgerUnionRawLinesAsync(root, { ...opts, keep: line => opts?.keep?.(line) === true || everyLine });
        reads.push(read.rawLines.length);
        return read;
      },
    };
    return (await checkReaderAgreement(options)).find(finding => finding.figure === "queued_task_count")?.independent_value;
  };
  return { dir, check, reads };
}

/** An operator's ruling that pull request 1 does not credit the task its saved credit names. */
function refuseCredit(dir: string): void {
  writeFileSync(join(dir, "plan", "credit-overrides.yaml"), `- task: ${CREDITED}\n  pr: 1\n  action: remove-credit\n` +
    "  reason: the pull request did other work\n  author_class: operator\n");
}

async function ownRowsParsed(run: () => Promise<void>): Promise<string[]> {
  const original = JSON.parse;
  const parsed: string[] = [];
  JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    if (typeof text === "string" && text.includes('"own-row"')) parsed.push(text);
    return original(text, reviver);
  }) as typeof JSON.parse;
  try {
    await run();
  } finally {
    JSON.parse = original;
  }
  return parsed;
}

test("the queued count parses no row of a task whose merge is credited", async (t) => {
  const { check } = setUp(t, [...heldRows(CREDITED), ...ownRows(CREDITED), ...heldRows(HELD)]);
  let counted: unknown;
  assert.deepEqual(await ownRowsParsed(async () => { counted = await check(); }), []);
  assert.equal(counted, 1, "one task is credited, one is held by its own rows, and one is queued");
  assert.equal(await check({ everyLine: true }), counted, "the whole window gives the same count");
});

test("W1-T20618 criterion 1: an uncredited task row is parsed once", async t => {
  const { check } = setUp(t, ownRows(QUEUED));
  const parsed = await ownRowsParsed(async () => {
    assert.equal(await check({ defaultCorpus: true }), 2, "the default corpus computes the queued figure");
  });
  assert.equal(parsed.length, 200);
  assert.equal(new Set(parsed).size, 200);
});

test("a task whose saved credit is refused is counted from its own rows, in the same check", async (t) => {
  const { dir, check, reads } = setUp(t, heldRows(CREDITED));
  refuseCredit(dir);
  assert.equal(await check(), 2, "the refused task is held by its own rows, and the other two are queued");
  assert.equal(reads.length, 3, "the steps, the uncredited tasks' rows, then the refused task's too");
  assert.equal(await check(), 2);
  assert.equal(reads.length, 5, "the next check reads the refused task's rows at once");
  assert.equal(await check({ everyLine: true }), 2, "the whole window gives the same count");
});

test("a correction that refuses a later credit still counts for a task with a saved one", async (t) => {
  const claimed = { number: 2, url: pull(2), state: "MERGED", title: "other work", body: `Remudero-Task: ${CREDITED}`,
    headRefName: `run-${CREDITED}-1`, headRefOid: "a".repeat(40), mergedAt: at(5) };
  const correction = { ts: at(9), task_id: CREDITED, run_id: "fix", step: "correction.provenance", claimed_pr_url: pull(2) };
  const counts: unknown[] = [];
  for (const rows of [[], [correction]]) {
    const { dir, check } = setUp(t, rows, [claimed]);
    refuseCredit(dir);
    const counted = await check();
    assert.equal(await check({ everyLine: true }), counted, "the whole window gives the same count");
    counts.push(counted);
  }
  assert.deepEqual(counts, [2, 3], "the second pull request credits the task until a correction refuses it");
});
