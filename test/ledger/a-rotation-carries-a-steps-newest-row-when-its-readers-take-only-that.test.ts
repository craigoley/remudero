/**
 * W1-T17990: on the fleet host the rows a rotation carried reached 14.3 MB, 3.4 times the 4 MiB ceiling, so the live
 * file rotated every ten minutes. Here a real rotation runs over rows of the steps it stops repeating, and each
 * step's own reader is asked the same question before and after it.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { rotateLedger } from "#src/lib/ledger.js";
import { consumeFixCiHandoff, reviewerImageDecisionDigest, REVIEW_REQUEUED_STEP, type OpenPrView } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2030-01-02T12:00:00Z");
const URL = "https://github.com/acme/remudero/pull/";
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString();
const noise = (): Row[] => Array.from({ length: 200 }, (_, i) =>
  ({ ts: at(60), run_id: "n", task_id: "n", step: "cli.invoked", pad: "x".repeat(200), i }));

/** Rotate `rows` for real; the rows the live file keeps, and the text of the archive. */
function rotate(t: TestContext, rows: Row[]): { live: Row[]; archived: string } {
  const { path, dir } = writeLedger([...rows, ...noise()], { scope: t });
  assert.equal(rotateLedger(path, { ceilingBytes: 40_000, smoothingWindowMs: 0, now: () => new Date(NOW) }).rotated, true);
  const live = readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Row);
  assert.ok(!live.some(row => row.step === "ledger.rotation_shed"), "every drop here is the carry rule, never the shed");
  const archived = readdirSync(dir).filter(name => name.endsWith(".ndjson.gz"))
    .map(name => gunzipSync(readFileSync(join(dir, name))).toString("utf8")).join("");
  return { live, archived };
}

test("W1-T17990 criterion 1: a rotation carries the newest cost-of-delay row of each kind and the archive holds the rest", t => {
  const rows = Array.from({ length: 12 }, (_, i): Row => ({ ts: at(600 - i), run_id: "D", task_id: "DAEMON",
    step: i % 3 === 2 ? "dispatch.cost_of_delay.fallback" : "dispatch.cost_of_delay.ready", key: `k${i}`, unscored: ["W1-T1"] }));
  // run-task.ts dispatchValueContextForSelection takes the newest of the two kinds; the queue judge the newest ready row.
  const newest = (all: Row[], steps: string[]) => all.filter(row => steps.includes(String(row.step))).at(-1);
  const { live, archived } = rotate(t, rows);
  assert.equal(live.filter(row => String(row.step).startsWith("dispatch.cost_of_delay.")).length, 2);
  for (const steps of [["dispatch.cost_of_delay.ready"], ["dispatch.cost_of_delay.ready", "dispatch.cost_of_delay.fallback"]]) {
    assert.deepEqual(newest(live, steps), newest(rows, steps));
  }
  for (const row of rows) assert.ok(archived.includes(JSON.stringify(row)), `${String(row.key)} is in the archive`);
});

test("W1-T17990 criterion 2: a rotation carries the newest mover stand-down for each reason", t => {
  const rows = Array.from({ length: 10 }, (_, i): Row => ({ ts: at(600 - i), run_id: "D", task_id: "DAEMON",
    step: "plan.move.stand_down", reason: i % 2 ? "preview_unknown" : "step_not_applied", detail: `d${i}` }));
  const { live, archived } = rotate(t, rows);
  assert.deepEqual(live.filter(row => row.step === "plan.move.stand_down"), rows.slice(-2));
  for (const row of rows) assert.ok(archived.includes(JSON.stringify(row)));
});

const HEAD = "a".repeat(40), OTHER = "b".repeat(40);
const handoff = (pr: number, headSha: string, roundId: string, secondsAgo: number): Row => ({
  ts: at(secondsAgo), run_id: "F", task_id: `W1-T${pr}`, step: "fix.ci_wait_handoff", pr_number: pr, pr_url: `${URL}${pr}`, head_sha: headSha,
  handoff: { roundId, headSha, priorHeadSha: "c".repeat(40), strikes: 1, retriggers: 0, mode: "ci" } });
const about = (pr: number, step: string, secondsAgo: number, extra: Row = {}): Row =>
  ({ ts: at(secondsAgo), run_id: "S", task_id: `W1-T${pr}`, step, pr_number: pr, pr_url: `${URL}${pr}`, ...extra });
/** Would the sweep resume `roundId` on this head? The real reader's answer over `rows`. */
const resumes = (rows: Row[], pr: number, headSha: string, roundId: string): boolean =>
  consumeFixCiHandoff({ prNumber: pr, prUrl: `${URL}${pr}`, taskId: `W1-T${pr}`, headSha, headRefName: `run-W1-T${pr}-1` } as OpenPrView,
    { handoff: { roundId }, state: "green" } as never, rows, () => {});

test("W1-T17990 criterion 3: a rotation carries only the CI-wait handoffs the sweep can still resume, and it resumes the same ones", t => {
  const rows = [
    handoff(1, HEAD, "old", 900), handoff(1, HEAD, "new", 800),       // superseded on one head
    handoff(1, OTHER, "other-head", 700),                             // the same PR, another head
    handoff(2, HEAD, "resumed", 600), about(2, "fix.live_round_resumed", 500, { head_sha: HEAD, ci_wait_handoff: true }),
    handoff(3, HEAD, "merged", 400), about(3, "pr.terminal", 300, { state: "merged" }),
    handoff(4, HEAD, "closed", 200), about(4, "pr.terminal", 100, { state: "closed" }), // it can be reopened on this head
    handoff(5, HEAD, "plain-resume", 90), about(5, "fix.live_round_resumed", 80, { head_sha: HEAD }), // not a CI wait's
  ];
  const { live, archived } = rotate(t, rows);
  assert.deepEqual(live.filter(row => row.step === "fix.ci_wait_handoff").map(row => (row.handoff as Row).roundId),
    ["new", "other-head", "closed", "plain-resume"]);
  for (const [pr, head, round, expected] of [[1, HEAD, "old", false], [1, HEAD, "new", true], [1, OTHER, "other-head", true],
    [2, HEAD, "resumed", false], [4, HEAD, "closed", true], [5, HEAD, "plain-resume", true]] as const) {
    assert.equal(resumes(rows, pr, head, round), expected, `${round} before the rotation`);
    assert.equal(resumes(live, pr, head, round), expected, `${round} after the rotation`);
  }
  for (const row of rows) assert.ok(archived.includes(JSON.stringify(row)));
});

test("W1-T17990 criterion 4: a merged pull request's re-review requests leave the live file and an open one's stay", t => {
  const request = (pr: number, secondsAgo: number): Row => about(pr, REVIEW_REQUEUED_STEP, secondsAgo,
    { reason: "reviewer-image-changed", head_sha: HEAD.replace(/^a/, String(pr)), new_image_sha: "image" });
  const rows = [request(1, 500), about(1, "pr.terminal", 400, { state: "merged" }), request(2, 300),
    request(3, 200), about(3, "pr.terminal", 100, { state: "closed" }), request(3, 50)]; // reopened, then asked again
  const { live, archived } = rotate(t, rows);
  assert.deepEqual(live.filter(row => row.step === REVIEW_REQUEUED_STEP), [rows[2], rows[5]]);
  for (const pr of [2, 3]) {
    const ctx = { headSha: HEAD.replace(/^a/, String(pr)), runtimeImageSha: "image" };
    const digest = reviewerImageDecisionDigest("d", { ...ctx, requeues: rows });
    assert.notEqual(digest, "d", "the request makes the re-review its own decision");
    assert.equal(reviewerImageDecisionDigest("d", { ...ctx, requeues: live }), digest, "and still does after the rotation");
  }
  for (const row of rows) assert.ok(archived.includes(JSON.stringify(row)));
});

test("W1-T17990 criterion 5: every row an open pull request still waits on is carried", t => {
  const rows = [handoff(1, HEAD, "waiting", 86_400), about(2, REVIEW_REQUEUED_STEP, 86_400, { head_sha: HEAD, review_key: "k" }),
    handoff(3, HEAD, "also-waiting", 60)];
  const { live } = rotate(t, rows);
  assert.deepEqual(live.filter(row => row.step === "fix.ci_wait_handoff" || row.step === REVIEW_REQUEUED_STEP), rows);
});
