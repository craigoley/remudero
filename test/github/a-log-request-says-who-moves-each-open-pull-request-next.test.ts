// W1-T20392: the `open_prs` log request, asked of a real ledger on disk through the child's own read.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { OPEN_PR_COLUMNS, OPEN_PR_FLEET_TIME_MS, OPEN_PR_UNSEEN_MS } from "#src/lib/log-request-open-prs.js";
import { logRequestGuide, parseLogRequest, renderLogAnswer, type LogRequestAnswer } from "#src/lib/log-request.js";
import { PR_BLOCKER_OWNERS } from "#src/lib/pr-blocker.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const START = Date.UTC(2026, 11, 20, 8);
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();
const row = (step: string, minute: number, pr: number, more: Row = {}): Row => ({ step, ts: at(minute), pr_number: pr, ...more });
const look = (minute: number, pr: number, blocker?: string, owner?: string, more: Row = {}): Row =>
  row("sweep.disposed", minute, pr, { disposition: "blocked-fixable", ...(blocker === undefined ? {} : { blocker, blocker_owner: owner, blocker_since: at(minute) }), ...more });
const red = (minute: number, pr: number): Row => look(minute, pr, "own-red", "fix-lane");

async function ask(t: TestContext, rows: Row[], rotated: Row[] = []): Promise<LogRequestAnswer> {
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "open_prs", since: at(-60) }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  const { dir } = writeLedger(rows, { scope: t, ...(rotated.length === 0 ? {} : { rotations: [{ at: "2026-12-20T08:30:00.000Z", gz: true, rows: rotated }] }) });
  return (await answerLogRequests(dir, [parsed.request]))[0]!;
}
const col = (answer: LogRequestAnswer, name: (typeof OPEN_PR_COLUMNS)[number]): Record<string, string> =>
  Object.fromEntries(answer.tables[0]!.rows.map((r) => [r[0]!, r[OPEN_PR_COLUMNS.indexOf(name)]!]));

test("W1-T20392 a session leaves a pull request alone while its repair is due, queued, running or waiting for files", async (t) => {
  const answer = await ask(t, [
    red(10, 1),
    red(10, 2), row("sweep.fix.child_queued", 11, 2),
    row("fix.dispatch", 12, 3), look(13, 3),
    row("fix.done", 40, 4, { fix_outcome: "NEEDS_SCOPE" }), row("fix.scope_amendment", 39, 4, { outcome: "created" }), red(41, 4),
    look(41, 5, "awaiting-ci", "ci", { disposition: "wait" }),
  ], [red(9, 3)]);
  assert.deepEqual(col(answer, "a session should"), { 1: "leave it", 2: "leave it: a repair is under way", 3: "leave it: a repair is under way", 4: "leave it", 5: "leave it" });
  assert.deepEqual(col(answer, "who moves it next"), { 1: "the fleet (fix-lane)", 2: "the fleet (fix-lane)", 3: "the fleet (fix-lane)", 4: "the fleet (fix-lane)", 5: "the fleet (ci)" });
  assert.deepEqual(col(answer, "newest repair"), { 1: "none", 2: `queued at ${at(11)}`, 3: `started at ${at(12)}`, 4: `ended NEEDS_SCOPE at ${at(40)}`, 5: "none" });
  assert.equal(col(answer, "newest file request")[4], `created at ${at(39)}`);
  assert.deepEqual(col(answer, "in repair since"), { 1: at(10), 2: at(10), 3: at(9), 4: at(41), 5: "(not in repair)" });
});

test("W1-T20392 a session looks at a pull request that no part of the fleet moves, that was in repair too long, or that the sweep left", async (t) => {
  const over = OPEN_PR_FLEET_TIME_MS / 60_000 + 11;
  const answer = await ask(t, [
    look(over, 1, "escalated", "NONE"), look(over, 2, "operator-hold", "operator"),
    // A red head that goes through CI again is still the same repair; a head that could merge ends it.
    red(10, 3), look(60, 3, "awaiting-ci", "ci", { disposition: "wait" }), row("fix.dispatch", over - 1, 3), red(over, 3),
    red(10, 4), look(60, 4, "awaiting-arm", "arm", { disposition: "mergeable" }), red(over, 4),
    look(over - OPEN_PR_UNSEEN_MS / 60_000 - 1, 5, "awaiting-ci", "ci"),
    row("fix.pin_request", over, 6, { outcome: "refused" }), row("sweep.fix.child_refused", over, 6), red(over, 6),
  ]);
  assert.deepEqual(col(answer, "a session should"), { 1: "look: no part of the fleet moves it", 2: "look: no part of the fleet moves it",
    3: "look: in repair for over 2 hours", 4: "leave it", 5: "look: the fleet stopped looking at it", 6: "leave it" });
  assert.deepEqual([col(answer, "who moves it next")[1], col(answer, "who moves it next")[2]], ["a person", "a person"]);
  assert.equal(col(answer, "newest file request")[6], `older test, refused at ${at(over)}`);
  assert.equal(col(answer, "newest repair")[6], `not started at ${at(over)}`);
  assert.ok(Object.values(PR_BLOCKER_OWNERS).includes("NONE") && Object.values(PR_BLOCKER_OWNERS).includes("operator"), "the owners that mean a person are still named so");
});

test("W1-T20392 a merged pull request is not listed, and a closed one only when the sweep looked at it again", async (t) => {
  const answer = await ask(t, [red(10, 1), row("pr.terminal", 20, 1, { state: "merged" }), red(21, 1), red(10, 2), row("pr.terminal", 20, 2, { state: "closed" }),
    red(10, 3), row("pr.terminal", 20, 3, { state: "closed" }), red(30, 3), row("fix.done", 30, 4, { fix_outcome: "FIXED" })]);
  assert.deepEqual(answer.tables[0]!.rows.map((r) => r[0]), ["3"]);
  assert.match(answer.facts.join("\n"), /ended in the window and are not listed: 2/);
});

test("W1-T20392 an open pull request answer prints no free text and the guide tells a session to ask it first", async (t) => {
  const answer = await ask(t, [look(10, 1, "SECRET words", "SECRET words"), look(10, 2), row("fix.done", 11, 2, { worker_tail: "SECRET", fix_outcome: "SECRET words" })]);
  assert.doesNotMatch(renderLogAnswer("q-1", "{}", answer, at(9)), /SECRET/);
  assert.equal(col(answer, "waits for")[2], "(not named yet)");
  assert.match(logRequestGuide(), /\| open_prs \|.*Ask this before you push to a fleet pull request/);
  const refused = parseLogRequest(JSON.stringify({ instance: "core", form: "open_prs", since: at(0), steps: ["fix.done"] }));
  assert.ok(!refused.ok && /open_prs form has no field "steps"/.test(refused.why));
});
