// W1-T20513: the `open_prs` log request, asked of a real ledger whose pull requests ended before the window.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { OPEN_PRS_MERGE_REACH_MS, parseLogRequest, type LogRequestAnswer } from "#src/lib/log-request.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const SINCE = Date.UTC(2026, 11, 31, 21, 39);
const at = (minute: number): string => new Date(SINCE + minute * 60_000).toISOString();
const ended = (minute: number, pr: number, state: string): Row => ({ step: "pr.terminal", ts: at(minute), pr_number: pr, state });
const look = (minute: number, pr: number): Row =>
  ({ step: "sweep.disposed", ts: at(minute), pr_number: pr, disposition: "mergeable", blocker: "awaiting-arm", blocker_owner: "arm" });

async function ask(t: TestContext, rows: Row[], rotated: Row[]): Promise<LogRequestAnswer> {
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "open_prs", since: at(0) }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  const { dir } = writeLedger(rows, { scope: t, rotations: [{ at: at(-1), gz: true, rows: rotated }] });
  return (await answerLogRequests(dir, [parsed.request]))[0]!;
}
const listed = (answer: LogRequestAnswer): string[] => answer.tables[0]!.rows.map((r) => r[0]!);

test("W1-T20513 criterion 1: a pull request that merged just before the window is not listed, though a late pass looked at it inside", async (t) => {
  // Core 25901 and 25908, 2026-12-31: merged 14 and 7 minutes before the window, looked at 11 and 4 minutes into it. Archived by then.
  const answer = await ask(t, [look(11, 25901), look(4, 25908), look(5, 25905), ended(20, 25905, "merged"), look(30, 25909)],
    [ended(-14, 25901, "merged"), ended(-7, 25908, "merged")]);
  assert.deepEqual(listed(answer), ["25909"]);
  assert.match(answer.facts.join("\n"), /ended in the window and are not listed: 1/, "only 25905 ended inside the window");
});

test("W1-T20513 criterion 2: the earlier rows say only that a pull request ended, and a reopened one stays listed", async (t) => {
  const early = OPEN_PRS_MERGE_REACH_MS / 60_000;
  const answer = await ask(t, [look(5, 1), look(5, 2)],
    [look(-30, 3), { step: "fix.dispatch", ts: at(-20), pr_number: 1 }, ended(-10, 1, "closed"), ended(-early - 1, 2, "merged")]);
  assert.deepEqual(listed(answer), ["2", "1"], "1 was looked at after it closed; 2 ended before the rows that count");
  assert.equal(answer.tables[0]!.rows[1]![answer.tables[0]!.columns.indexOf("newest repair")], "none", "a repair from before the window is not shown");
});
