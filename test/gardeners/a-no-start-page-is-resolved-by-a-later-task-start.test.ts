import assert from "node:assert/strict";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  newestQueueDispatchStartAfter,
  noStartPageNewestStart,
  productionIssueRevalidationPorts,
  runIssueRevalidationGarden,
  type IssueRevalidationPorts,
  type RevalidationIssue,
} from "#src/lib/issue-revalidation-garden.js";
// W1-T14998: an escalation files in the host's escalation repository; this suite's fixtures answer for craigoley/remudero.
process.env.RMD_ESCALATION_REPOSITORY ??= "craigoley/remudero";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const T = "2026-12-08T01:00:00.000Z";
const PLUS_3H = "2026-12-08T04:00:00.000Z";
const iso = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();

function noStartPage(over: { newest?: string | null; title?: string; task?: string } = {}): RevalidationIssue {
  const detail = over.newest === null ? "the newest task started never"
    : `W1-T14608: the newest task started at ${over.newest ?? T}, 327 min ago, past the bound of 90 min.`;
  return {
    number: 7001, url: "https://github.com/craigoley/remudero/issues/7001",
    title: over.title ?? "[BLOCKED] daemon: fleet has started no task for 327 min with 2 free lane(s) and 5 dispatchable task(s)",
    body: ["**Class:** BLOCKED", `**Task:** ${over.task ?? "daemon"}`, "", detail, ""].join("\n"),
    labels: ["needs-human"], createdAt: iso(100), updatedAt: iso(100),
  };
}

type Row = Record<string, unknown>;
const start = (run_id: string, ts: string, extra: Row = {}): Row => ({ step: "run.start", run_id, ts, type: "implement", ...extra });
const claim = (run_id: string, proceed: boolean): Row => ({ step: "dispatch.claim", run_id, proceed, ts: PLUS_3H });

function harness(page: RevalidationIssue, ledger: () => Row[]) {
  const closed: Array<{ url: string; comment: string }> = [];
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let judged = 0;
  let ledgerReads = 0;
  const ports: IssueRevalidationPorts = {
    policy: () => ({ mode: "act", maxClosesPerPass: 5 }),
    listOpenIssues: async () => [page],
    listComments: async () => [],
    referentVerdicts: async () => new Map(),
    hasReferent: () => false,
    livenessVerdict: () => ({ verdict: "unknown", reason: "n/a" }),
    readModelVerdict: () => ({ verdict: "unknown", reason: "n/a" }),
    evidence: () => ({ facts: [] }),
    judge: async () => { judged++; return { verdict: "still-true", reason: "the judge read it as live", citation: "the daemon appears on origin/main" }; },
    priorVerdicts: () => new Map(),
    queueDispatchStartAfter: (afterIso) => { ledgerReads++; return newestQueueDispatchStartAfter(ledger(), afterIso); },
    close: async (url, comment) => { closed.push({ url, comment }); },
    comment: async () => {},
    fileConversion: async () => "fb-1",
    log: (step, extra) => { logs.push({ step, ...(extra ? { extra } : {}) }); },
    clock: fixedClock(NOW),
  };
  return { ports, closed, logs, judged: () => judged, ledgerReads: () => ledgerReads };
}

test("W1-T16311 criterion 1: a queue-dispatch start after the page's newest start resolves it, citing that run, without the judge", async () => {
  const h = harness(noStartPage(), () => [
    start("run-old", "2026-12-07T20:00:00.000Z"), claim("run-old", true),
    start("W1-T9-1", PLUS_3H), claim("W1-T9-1", true),
  ]);
  const summary = await runIssueRevalidationGarden(h.ports);
  const row = summary.rows[0]!;
  assert.equal(row.verdict, "resolved");
  assert.equal(row.action, "close");
  assert.equal(row.acted, true);
  assert.equal(row.judged, false);
  assert.match(row.citation ?? "", /W1-T9-1/);
  assert.ok((row.citation ?? "").includes(PLUS_3H), "the citation names the row's ts");
  assert.equal(h.judged(), 0, "the judge port is never asked");
  assert.deepEqual(h.closed.map((c) => c.url), ["https://github.com/craigoley/remudero/issues/7001"]);
  assert.ok(h.closed[0]!.comment.includes("W1-T9-1"));

  // The same page, with no start after T, goes to the judge, whose still-true keeps it open.
  const none = harness(noStartPage(), () => [start("run-old", "2026-12-07T20:00:00.000Z"), claim("run-old", true)]);
  const kept = await runIssueRevalidationGarden(none.ports);
  assert.equal(none.judged(), 1);
  assert.deepEqual(none.closed, []);
  assert.equal(kept.rows[0]!.verdict, "still-true");
});

test("W1-T16311 criterion 2: a claim-refused run, a triage run and a retro run after T do not resolve the page", async () => {
  const h = harness(noStartPage(), () => [
    start("refused-1", PLUS_3H), claim("refused-1", false),
    start("triage-1", PLUS_3H, { type: "triage" }),
    start("retro-1", PLUS_3H, { type: "retro" }),
  ]);
  const summary = await runIssueRevalidationGarden(h.ports);
  assert.equal(h.ledgerReads(), 1, "the ledger was read");
  assert.equal(h.judged(), 1, "the page goes to the judge as before");
  assert.deepEqual(h.closed, []);
  assert.equal(summary.rows[0]!.verdict, "still-true");

  // A claim refused first and then reclaimed with a proceeding row is a real start.
  assert.equal(newestQueueDispatchStartAfter([start("r", PLUS_3H), claim("r", false), claim("r", true)], T)?.runId, "r");
  // A start at or before T is not "after".
  assert.equal(newestQueueDispatchStartAfter([start("r", T)], T), undefined);
});

test("W1-T16311 criterion 3: an unreadable ledger, or a body with no parseable newest start, never closes on that read", async () => {
  const broken = harness(noStartPage(), () => { throw new Error("ledger union unreadable"); });
  const summary = await runIssueRevalidationGarden(broken.ports);
  assert.equal(broken.judged(), 1, "the issue falls through to the judge");
  assert.deepEqual(broken.closed, []);
  assert.equal(summary.rows[0]!.verdict, "still-true");
  assert.ok(broken.logs.some((l) => l.step === "issue_revalidation.failed" && l.extra?.stage === "no-start-ledger"));

  for (const newest of [null, "not-a-time"]) {
    const page = noStartPage({ newest });
    assert.equal(noStartPageNewestStart(page), undefined);
    const h = harness(page, () => [start("W1-T9-1", PLUS_3H), claim("W1-T9-1", true)]);
    await runIssueRevalidationGarden(h.ports);
    assert.equal(h.ledgerReads(), 0, "no ledger read without a parseable timestamp");
    assert.equal(h.judged(), 1);
    assert.deepEqual(h.closed, []);
  }
});

test("W1-T16311 criterion 4: invariant:other-issues-judged-as-today — only a no-start page reads the ledger or skips the judge", async () => {
  const rows = () => [start("W1-T9-1", PLUS_3H), claim("W1-T9-1", true)];
  const others: RevalidationIssue[] = [
    noStartPage({ task: "W1-T8707" }),
    noStartPage({ title: "[BLOCKED] daemon: the daemon has crashed" }),
    { ...noStartPage(), body: noStartPage().body.replace("**Class:** BLOCKED", "**Class:** MANUAL") },
  ];
  for (const page of others) {
    assert.equal(noStartPageNewestStart(page), undefined, page.title);
    const h = harness(page, rows);
    await runIssueRevalidationGarden(h.ports);
    assert.equal(h.ledgerReads(), 0);
    assert.equal(h.judged(), 1);
    assert.deepEqual(h.closed, []);
  }
  assert.equal(noStartPageNewestStart(noStartPage()), T);

  // A ports object without the new optional port judges a no-start page as it did before.
  const bare = harness(noStartPage(), rows);
  delete bare.ports.queueDispatchStartAfter;
  await runIssueRevalidationGarden(bare.ports);
  assert.equal(bare.judged(), 1);
  assert.deepEqual(bare.closed, []);
});

test("W1-T16311 criterion 1: the production port reads run.start and dispatch.claim rows since the page's start", () => {
  const reads: Array<{ steps: readonly string[]; since: string }> = [];
  const ports = productionIssueRevalidationPorts({
    owner: "craigoley", repo: "remudero", stateDir: "/nonexistent-state", repoRoot: "/nonexistent-repo",
    log: () => {}, referentVerdicts: async () => new Map(), hasReferent: () => false,
    judgeText: async () => "", clock: fixedClock(NOW),
    readLedgerRows: (steps, since) => {
      reads.push({ steps, since });
      return [start("refused-1", PLUS_3H), claim("refused-1", false), start("W1-T9-2", "2026-12-09T00:00:00.000Z"), claim("W1-T9-2", true)];
    },
  });
  assert.deepEqual(ports.queueDispatchStartAfter?.(T), { runId: "W1-T9-2", ts: "2026-12-09T00:00:00.000Z" });
  assert.deepEqual(reads, [{ steps: ["run.start", "dispatch.claim", "daemon.spawn_infra_blocked"], since: T }]);
});
