import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { buildSweepHook, buildSweepLightHook } from "#test/helpers/run-task-test.js";

const SNAPSHOT = "sweep.open_prs";
const DECISION = "review.replay_input";
const CAP = MAX_RETAINED_LINES_PER_STEP;
const prUrl = (number: number, repo = "o/r") => `https://github.com/${repo}/pull/${number}`;
const snapshot = (repo: string, ...open_prs: string[]) => ({ step: SNAPSHOT, repo, open_prs });

test("W1-T15477 criterion 1: the full sweep pass records its open PR set once per change", async (t) => {
  const { dir: root, path } = writeLedger([snapshot("o/other", "o/other#7")], { scope: t });
  const response = join(root, "open-pulls.json");
  const shim = ghShim([
    { when: "repos/o/r/pulls?state=open", stdoutFile: response },
    { when: "/check-runs", stdout: '{"check_runs":[]}' },
    { when: "/status", stdout: '{"state":"pending","statuses":[]}' },
    { when: "/actions/runs", stdout: '{"workflow_runs":[]}' },
    { when: "", stdout: "[]" },
  ], { parent: root });
  const originalPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${originalPath ?? ""}`;
  t.after(() => { process.env.PATH = originalPath; });

  const setOpen = (...numbers: number[]) => {
    const now = new Date().toISOString();
    writeFileSync(response, JSON.stringify(numbers.map((number) => ({
      number, state: "open", html_url: prUrl(number), title: `Draft ${number}`, body: "",
      head: { ref: `draft-${number}`, sha: `head${number}`, repo: { full_name: "o/r" } },
      base: { ref: "main" }, created_at: now, updated_at: now, draft: true, labels: [],
    }))));
  };
  const plan = { tasks: [], byId: new Map() };
  const runId = "T15477";
  const log = (step: string, fields: Record<string, unknown> = {}) => {
    appendLedger(path, { run_id: runId, task_id: "SWEEP", step, ...fields });
  };
  const full = buildSweepHook("o", "r", { root } as never, path, runId, plan, log);
  const light = buildSweepLightHook("o", "r", { root } as never, path, runId, plan, log,
    undefined, undefined, undefined, undefined, undefined, { openPrViews: async () => [] });
  const sets = () => readLedgerLines(path).filter((row) => row.step === SNAPSHOT && row.repo === "o/r").map((row) => row.open_prs);

  setOpen(9, 7);
  await full();
  assert.deepEqual(sets(), [["o/r#7", "o/r#9"]]);
  setOpen(7, 9);
  await full();
  await light({ reviewOnly: true });
  assert.deepEqual(sets(), [["o/r#7", "o/r#9"]]);
  setOpen();
  await full();
  assert.deepEqual(sets(), [["o/r#7", "o/r#9"], []]);
});

const decisions = (count: number, fields: Record<string, unknown>) =>
  Array.from({ length: count }, (_, index) => ({ step: DECISION, index, ...fields }));

const noise = { step: "ci.polling", pad: "x".repeat(180_000) };

function rotate(path: string) {
  assert.equal(rotateLedger(path, { ceilingBytes: 120_000, smoothingWindowMs: 0 }).rotated, true);
  return readLedgerLines(path);
}

function retainedDecisions(t: TestContext, rows: Array<Record<string, unknown>>) {
  return rotate(writeLedger([...rows, noise], { scope: t }).path).filter((row) => row.step === DECISION);
}

test("W1-T15477 criterion 2: a decision row of an open PR outlives the per-step count", (t) => {
  const open = [
    ...decisions(CAP + 50, { pr_url: prUrl(7) }),
    ...decisions(1, { pr_number: 8 }),
  ];
  const other = decisions(CAP + 10, { pr_url: prUrl(7, "o/other"), pr_number: 7 });
  assert.deepEqual(retainedDecisions(t, [...open, ...other, snapshot("o/r", "o/r#7"), snapshot("o/second", "o/second#8")]),
    [...open, ...other.slice(-CAP)]);
});

test("W1-T15477 criterion 3: without a recorded open set the count pass is unchanged", (t) => {
  const rows = decisions(CAP + 2, { pr_url: prUrl(7) });
  const baseline = retainedDecisions(t, rows);
  assert.deepEqual(baseline, rows.slice(-CAP));

  const ledger = writeLedger([...rows, snapshot("o/r", "o/r#7"), noise], { scope: t });
  assert.deepEqual(rotate(ledger.path).filter((row) => row.step === DECISION), rows);
  ledger.append([snapshot("o/r"), noise, noise]);
  assert.deepEqual(rotate(ledger.path).filter((row) => row.step === DECISION), baseline);
});

test("W1-T15477 criterion 4: rotation carries only the newest open PR set per repo", (t) => {
  const second = snapshot("o/other", "o/other#7");
  const latest = snapshot("o/r");
  const { path } = writeLedger([snapshot("o/r", "o/r#7"), second, latest, noise], { scope: t });
  assert.deepEqual(rotate(path).filter((row) => row.step === SNAPSHOT), [second, latest]);
});
