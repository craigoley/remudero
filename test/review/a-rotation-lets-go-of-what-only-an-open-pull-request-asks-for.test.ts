/**
 * W1-T19725: rows of merged pull requests filled over half of what a rotation carried on the fleet host. Twelve more steps
 * are asked for only by an open pull request, so a merged one's rows of them leave the live file at the next rotation.
 * Here a real rotation runs over such rows, and the steps' own readers are asked the same questions before and after it.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { isRatifiedInLedger } from "#src/lib/inbox.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { securityArmRefusalAtHead } from "#src/lib/pr-blocker.js";
import { headProviderClaimsOf } from "#src/lib/review-cross-lab.js";
import { checkRequeueDeferralsFromLedger, requeuedCheckKeysFromLedger, reviewInFlightOnHead, type OpenPrView } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2030-01-02T12:00:00Z");
const url = (pr: number) => `https://github.com/acme/remudero/pull/${pr}`;
const head = (pr: number) => String(pr).repeat(40).slice(0, 40);
let clock = 0;
const row = (pr: number, step: string, extra: Row = {}): Row => ({ ts: new Date(NOW - 3_600_000 + 1000 * clock++).toISOString(),
  run_id: `R${pr}`, task_id: `W1-T${pr}`, step, pr_number: pr, pr_url: url(pr), head_sha: head(pr), ...extra });
const ended = (pr: number, state: string): Row => row(pr, "pr.terminal", { state });
const swept = (pr: number): Row => row(pr, "sweep.disposed", { disposition: "awaiting-ci" });

/** The rows of the twelve steps about `pr`, with the claim that a finished review's row settles. */
const asked = (pr: number): Row[] => [
  row(pr, "sweep.review_eligible", { review_key: `k${pr}` }),
  row(pr, "review.replay_input"),
  row(pr, "review.stood_down", { run_id: `stood-${pr}`, reason: "head moved" }),
  row(pr, "sweep.fix_deferred_review_in_flight", { head: head(pr), review_run: `R${pr}` }),
  row(pr, "sweep.check_requeued", { check_name: "ci" }),
  row(pr, "sweep.check_requeue.deferred", { check_name: "lint", outcome: "deferred", refusal: "already_running" }),
  row(pr, "automerge.rearmed_after_disarm"),
  row(pr, "automerge.arm_failed", { error: "security merge blocked: open-alert" }),
  row(pr, "automerge.clean_status_direct_merge"),
  row(pr, "pr.head_provider", { availability: "known", provider: "claude" }),
  row(pr, "report.followups", { entries: [{ type: "task", text: "measure the queue" }] }),
  row(pr, "review.unwired_advisory"),
];
const STEPS = asked(0).map(each => String(each.step)).sort();

function rotate(t: TestContext, rows: Row[]): { live: Row[]; archived: string; path: string } {
  const noise = Array.from({ length: 200 }, (_, i) => ({ ts: new Date(NOW).toISOString(), run_id: "n", task_id: "n", step: "cli.invoked", pad: "x".repeat(400), i }));
  const { path, dir } = writeLedger([...rows, ...noise], { scope: t });
  assert.equal(rotateLedger(path, { ceilingBytes: 60_000, smoothingWindowMs: 0, now: () => new Date(NOW) }).rotated, true);
  const live = readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Row);
  const archived = readdirSync(dir).filter(name => name.endsWith(".ndjson.gz"))
    .map(name => gunzipSync(readFileSync(join(dir, name))).toString("utf8")).join("");
  return { live, archived, path };
}
const stepsOf = (rows: Row[], pr: number): string[] =>
  rows.filter(each => each.pr_number === pr && STEPS.includes(String(each.step))).map(each => String(each.step)).sort();

/** What the steps' readers answer about one pull request. */
const answers = (rows: Row[], pr: number) => {
  const view = { prNumber: pr, prUrl: url(pr), headSha: head(pr), taskId: `W1-T${pr}`, reviewState: "pending" } as OpenPrView;
  return {
    inFlight: reviewInFlightOnHead(view, rows, () => true) ?? "none",
    requeued: [...requeuedCheckKeysFromLedger(rows)].filter(key => key.startsWith(head(pr))),
    deferred: [...checkRequeueDeferralsFromLedger(rows)].filter(([key]) => key.startsWith(head(pr))),
    armRefusal: securityArmRefusalAtHead(rows, pr, head(pr)),
    writers: headProviderClaimsOf(rows, url(pr)),
  };
};

test("rows that only an open pull request asks for leave the live file once it has merged", t => {
  const rows = [...asked(1), ended(1, "merged"), ...asked(2), swept(2)];
  const { live, archived } = rotate(t, rows);
  assert.deepEqual(stepsOf(live, 1), [], "the merged one");
  assert.deepEqual(stepsOf(live, 2), STEPS, "the open one");
  for (const each of rows) assert.ok(archived.includes(JSON.stringify(each)), `${String(each.step)} is in the archive`);
});

test("the readers of those rows answer the same about every open or closed pull request", t => {
  const claim = (pr: number) => row(pr, "review.pending_posted");
  const rows = [...asked(1), ended(1, "merged"), claim(2), ...asked(2), swept(2), claim(3), ...asked(3), ended(3, "closed"),
    ...asked(4), swept(4), claim(4)];
  const { live } = rotate(t, rows);
  assert.ok(live.length < rows.length, "the rotation did drop rows");
  for (const pr of [2, 3, 4]) {
    const before = answers(rows, pr);
    assert.deepEqual(answers(live, pr), before, `pull request ${pr}`);
    assert.equal(before.inFlight, pr === 4 ? "R4" : "none", "a settled claim holds nothing and a new one does");
    assert.ok(before.requeued.length === 1 && before.deferred.length === 1 && before.armRefusal?.state === "blocked" &&
      before.writers.length === 1, "each reader had its row to find");
  }
});

test("what is still asked about merged work stays in the live file after its pull request merged", t => {
  const rows = [row(1, "ratify.approved", { task_id: "fb-1" }), row(1, "fix.scope_amendment", { identity_key: "one" }),
    ...asked(1), ended(1, "merged")];
  const { live } = rotate(t, rows);
  assert.equal(isRatifiedInLedger(live, "fb-1"), true, "a filed proposal is not filed twice");
  assert.ok(live.some(each => each.step === "fix.scope_amendment" && each.identity_key === "one"), "the amendment is found again");
});
