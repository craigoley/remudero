import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { PARKED_PR_REMEDY_STEP, takeParkedPrRemedy, type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const PR = 336;
const HEAD = "e33b14e3ef8f23824c8e248370c79e6b8684f93c";
const URL = "https://github.com/craigoley/remudero-site/pull/336";
const TASK = "W1-T99800";
const CAUSE = "stall:portal-ci";
const CLAIM = "the route recovers";
const SHARD = `- id: ${TASK}
  title: Recover the route
  repo: remudero-site
  type: implement
  status: queued
  attempts: 0
  files: [src/example.ts]
  acceptance:
    - claim: "${CLAIM}"
      proof: "grep: recovered in src/example.ts"
`;

type Row = Record<string, unknown>;
const refused = (overrides: Row = {}): Row => ({
  run_id: "refused", task_id: TASK, step: PARKED_PR_REMEDY_STEP, pr_number: PR, head_sha: HEAD,
  cause: CAUSE, remedy: "close-and-rebuild", outcome: "refused", input_digest: "8".repeat(64),
  refusal_checks: ["lint-plan"], text: "diagnosis ".repeat(200), ...overrides,
});
const terminal = (pr_number: number, state: string) => ({ step: "pr.terminal", pr_number, state });

function rotated(t: TestContext, rows: Row[], ceilingBytes = 20_000) {
  const filler = Array.from({ length: Math.ceil(ceilingBytes / 150) + 100 }, () => ({
    step: "test.rotation-noise", text: "x".repeat(180),
  }));
  const { path } = writeLedger([...rows, ...filler], { scope: t });
  const result = rotateLedger(path, { ceilingBytes, smoothingWindowMs: 0 });
  assert.equal(result.rotated, true);
  assert.ok(result.archivePath);
  // ledger-read-intent: live — the sweep reads these receipts only from the live ledger.
  const live = readLedgerLines(path);
  const raw = readFileSync(result.archivePath);
  const archive = (result.archivePath.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
  return { live, archive };
}

test("W1-T16842 criterion 1: rotation carries the open PR's refused rebuild", (t) => {
  const row = refused();
  const { live, archive } = rotated(t, [row]);
  assert.ok(archive.includes(HEAD), "rotation wrote the original row into its archive");
  const carried = live.find(r => r.run_id === row.run_id);
  assert.ok(carried, "the refusal is still in the live ledger");
  for (const [key, value] of Object.entries(row)) assert.deepEqual(carried[key], value);
});

test("W1-T16842 criterion 2: an unchanged refused rebuild makes no second reservation or landing", async (t) => {
  const rows: Row[] = [];
  const subject = { prNumber: PR, prUrl: URL, headSha: HEAD, taskId: TASK, unmetCriteria: [] };
  const decision = {
    remedy: "close-and-rebuild" as const, reason: "CI stalled", inputCriteria: [{ claim: CLAIM, needsInput: true, ladderSpent: true }],
  };
  let reservations = 0;
  let landings = 0;
  const host: ParkedPrHost = {
    readTaskShard: async () => ({
      outcome: "read", shard: { relPath: `plan/tasks.d/${TASK}-recover.yaml`, text: SHARD },
      target: { owner: "craigoley", repo: "remudero-site", checkoutDir: "/unused" },
    }),
    reserveTaskId: () => `W1-T${99810 + ++reservations}`,
    landTaskFiles: async () => {
      landings++;
      return { error: "the plan preflight refused it: [lint-plan] sizing", refusalChecks: ["lint-plan"] };
    },
    closePr: async () => assert.fail("a refused rebuild cannot close the original"),
  };
  const context = { runId: "site-refusal", ledgerTaskId: TASK, cause: CAUSE,
    nowIso: new Date().toISOString(), text: String(refused().text), append: (row: Row) => rows.push(row) };
  await takeParkedPrRemedy(subject, decision, [], host, context);
  assert.equal(reservations, 1);
  assert.equal(landings, 1);
  assert.equal(rows[0]?.outcome, "refused");
  const { live } = rotated(t, rows);
  const outcome = await takeParkedPrRemedy(subject, decision, live, host, context);
  assert.equal(outcome.unchanged, true);
  assert.match(outcome.reason, /not tried again.*W1-T13830/);
  assert.deepEqual([reservations, landings, rows.length], [1, 1, 1]);
});

test("W1-T16842 criterion 3: rotation keeps the newest refusal per key and archives terminal PR receipts", (t) => {
  const { live, archive } = rotated(t, [
    refused({ text: "old refusal" }), refused({ text: "new refusal" }),
    refused({ head_sha: "a".repeat(40), text: "other head" }),
    refused({ cause: "other", text: "other cause" }), refused({ remedy: "split-follow-up", text: "other remedy" }),
    refused({ remedy: "fix-on-pr", needs_human: true, text: "old needs-human row" }),
    refused({ remedy: "fix-on-pr", needs_human: true, text: "new needs-human row" }),
    refused({ pr_number: 337, text: "closed refusal" }), terminal(337, "closed"),
    refused({ pr_number: 338, text: "merged refusal" }), terminal(338, "merged"),
    refused({ pr_number: 339, text: "closed before reopen" }), terminal(339, "closed"),
    refused({ pr_number: 339, text: "after reopen" }),
  ]);
  assert.deepEqual(live.filter(r => r.step === PARKED_PR_REMEDY_STEP).map(r => r.text), [
    "new refusal", "other head", "other cause", "other remedy", "new needs-human row", "after reopen",
  ]);
  for (const old of ["old refusal", "old needs-human row", "closed refusal", "merged refusal", "closed before reopen"]) {
    assert.ok(archive.includes(JSON.stringify(old)));
  }
});

test("W1-T16842 criterion 4: refused rows do not compete with the existing taken-row quota", (t) => {
  const control = [
    refused({ outcome: undefined, pr_number: 30, text: "legacy taken" }),
    refused({ outcome: "taken", pr_number: PR, text: "old taken" }),
    refused({ outcome: "taken", pr_number: PR, text: "latest taken" }),
    { step: "verdict.merged", pr_number: 10, task_id: "W1-T10" },
  ];
  const extra = Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 1 }, (_, i) =>
    refused({ pr_number: 500 + i, text: `refusal ${i}` }));
  extra.push(refused({ text: "same key as a taken row" }));
  const baseline = rotated(t, control, 200_000).live;
  const observed = rotated(t, [...control, ...extra], 200_000).live;
  assert.deepEqual(observed.filter(r => control.some(c => c.text !== undefined && c.text === r.text)), [
    ...baseline.filter(r => control.some(c => c.text !== undefined && c.text === r.text)),
  ]);
  assert.equal(observed.filter(r => r.outcome === "refused").length, extra.length);
  assert.deepEqual(observed.filter(r => r.step === "verdict.merged"), baseline.filter(r => r.step === "verdict.merged"));
});

test("W1-T16842 refuses to evict existing decisions to retain a remedy refusal at the global byte ceiling", (t) => {
  const taken = refused({ outcome: "taken", run_id: "completed-remedy", text: "x".repeat(3_900) });
  const large = refused({ run_id: "refusal-too-large-for-spare-capacity" });
  const small = refused({ run_id: "fits-spare-capacity", pr_number: 12, text: "" });
  const baseline = rotated(t, [taken], 5_000).live;
  const { live, archive } = rotated(t, [taken, large, small], 5_000);
  assert.ok(baseline.some(row => row.run_id === taken.run_id));
  assert.deepEqual(live.filter(row => row.step === PARKED_PR_REMEDY_STEP && row.outcome !== "refused"),
    baseline.filter(row => row.step === PARKED_PR_REMEDY_STEP));
  assert.ok(live.some(row => row.run_id === small.run_id));
  assert.ok(!live.some(row => row.run_id === large.run_id));
  assert.ok(archive.includes(String(large.run_id)));
});
