/**
 * W1-T16768 — THE GARDEN'S NO-START RESOLUTION AND THE CATALOGUE'S NO-START CLEAR AGREE ON WHICH RUN STARTS COUNT.
 *
 * Both read starts through `queueDispatchRunStarts`; the garden orders them by timestamp against the newest start the page
 * names (`newestQueueDispatchStartAfter`), and the catalogue (`escalateNoTaskStarted` closing an open page) by ledger
 * position against the page's own row OR by that same timestamp test. This suite feeds ONE ledger to both and asserts one answer.
 * The catalogue runs for real against a scratch ledger and a fake gateway; only the issue gateway is faked.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test } from "node:test";

import { escalateNoTaskStarted, openNoStartPages } from "#src/lib/escalation-catalogue.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { newestQueueDispatchStartAfter } from "#src/lib/issue-revalidation-garden.js";
import type { NoTaskStartedInfo } from "#src/lib/daemon.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

process.env.RMD_ESCALATION_REPOSITORY ??= "craigoley/remudero";

type Row = Record<string, unknown>;
const URL = "https://github.com/o/r/issues/101";
/** The newest start the page names. */
const T = "2026-12-08T01:00:00.000Z";
const PAGED = "2026-12-08T03:00:00.000Z";
const LATER = "2026-12-08T04:00:00.000Z";

const start = (run_id: string, ts: string, extra: Row = {}): Row => ({ ts, step: "run.start", run_id, task_id: run_id, type: "implement", ...extra });
const claim = (run_id: string, proceed: boolean, ts: string): Row => ({ ts, step: "dispatch.claim", run_id, proceed });
const page: Row = {
  ts: PAGED, run_id: "daemon-old", task_id: "daemon", step: "dispatch.no_start.escalated",
  issue_url: URL, delivered: true, last_start_at: T,
};

const info: NoTaskStartedInfo = {
  ticksWithoutStart: 2, sinceLastStartMs: 25 * 60_000, lastStartAt: T, boundMs: 20 * 60_000, source: "pick-gap-p90",
  samples: 10, freeLanes: 1, dispatchable: 3, endStep: "daemon.idle",
};

/** Whether the garden resolves the page over `rows`, and whether the catalogue's clear path closes it over the same rows. */
async function bothAnswers(rows: Row[]): Promise<{ garden: boolean; catalogue: boolean }> {
  const garden = newestQueueDispatchStartAfter(rows, T) !== undefined;
  const fx = writeLedger(rows);
  try {
    const events: string[] = [];
    const issues: IssueGateway = {
      create: () => { events.push("create"); return "https://github.com/o/r/issues/201"; },
      closeWithComment: (url) => { events.push(`close ${url}`); },
    };
    await escalateNoTaskStarted(info, { owner: "o", repo: "r", ledgerPath: fx.path, runId: "daemon-new", issues });
    const ledger = readFileSync(fx.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
    const catalogue = events.includes(`close ${URL}`);
    // The catalogue's close is the one the ledger records: a delivered cleared row names the page, and it is no longer open.
    assert.equal(!openNoStartPages(ledger).includes(URL), catalogue, "the close and the open-page fold agree");
    return { garden, catalogue };
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
}

test("W1-T16768 criterion 1: the garden and the catalogue agree on whether a later queue dispatch start resolves a no-start page", async () => {
  const later: Row[] = [start("OLD", "2026-12-07T20:00:00.000Z"), claim("OLD", true, "2026-12-07T20:00:00.000Z"), page,
    start("W1-T9-1", LATER), claim("W1-T9-1", true, LATER)];
  assert.deepEqual(await bothAnswers(later), { garden: true, catalogue: true }, "a claim-passed implement start after the page resolves it in both");

  // A legacy untyped run.start is a queue dispatch to the shared predicate, so both count it.
  const legacy: Row[] = [page, { ts: LATER, step: "run.start", run_id: "W1-T9-2", task_id: "W1-T9-2" }];
  assert.deepEqual(await bothAnswers(legacy), { garden: true, catalogue: true });

  // A refused run reclaimed by a proceeding row is a real start in both.
  const reclaimed: Row[] = [page, start("W1-T9-3", LATER), claim("W1-T9-3", false, LATER), claim("W1-T9-3", true, LATER)];
  assert.deepEqual(await bothAnswers(reclaimed), { garden: true, catalogue: true });

  // An operator `run-task` start between the start the page names and the page's own row: the page is stale in both.
  const between: Row[] = [start("OP-1", "2026-12-08T02:00:00.000Z"), claim("OP-1", true, "2026-12-08T02:00:00.000Z"), page];
  assert.deepEqual(await bothAnswers(between), { garden: true, catalogue: true }, "a valid start after the named start but before the page row");

  const none: Row[] = [start("OLD", "2026-12-07T20:00:00.000Z"), claim("OLD", true, "2026-12-07T20:00:00.000Z"), page];
  assert.deepEqual(await bothAnswers(none), { garden: false, catalogue: false }, "no start after the page resolves nothing in either");
});

test("W1-T16768 criterion 2: a refused or non-queue run start resolves no no-start page in either module", async () => {
  const cases: Array<[string, Row[]]> = [
    ["a claim-refused run", [page, start("refused-1", LATER), claim("refused-1", false, LATER)]],
    ["a claim-refused run between the named start and the page row", [start("refused-2", "2026-12-08T02:00:00.000Z"), claim("refused-2", false, "2026-12-08T02:00:00.000Z"), page]],
    ["a triage run", [page, start("triage-1", LATER, { type: "triage" })]],
    ["a retro run", [page, start("retro-1", LATER, { type: "retro" })]],
  ];
  for (const [name, rows] of cases) {
    assert.deepEqual(await bothAnswers(rows), { garden: false, catalogue: false }, name);
  }
});

test("W1-T16768 criterion 3: a start at or before the page's newest start resolves nothing", async () => {
  const atNewest: Row[] = [start("W1-T9-4", T), claim("W1-T9-4", true, T), page];
  assert.deepEqual(await bothAnswers(atNewest), { garden: false, catalogue: false }, "a start AT the newest start the page names");

  const before: Row[] = [start("W1-T9-5", "2026-12-08T00:30:00.000Z"), claim("W1-T9-5", true, T), page];
  assert.deepEqual(await bothAnswers(before), { garden: false, catalogue: false }, "a start BEFORE it");
});
