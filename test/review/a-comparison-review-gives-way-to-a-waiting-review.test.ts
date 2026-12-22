import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { recordChildAdmissionReading, resetPrecedenceReadings } from "#src/lib/review-precedence.js";
import {
  liveShadowPairPorts, pairLiveReview, REVIEW_SHADOW_PAIR_STEP, type ShadowPairPorts,
} from "#src/lib/review-shadow-pairs.js";

// W1-T17811 — OBSERVED 2026-12-22 on the core daemon: with 45 green pull requests waiting, a comparison review of #23135 ran
// from 01:57Z to after 02:12Z and one of #23134 from 02:09Z to 02:15Z. Both pull requests had already merged, and each review
// took a worker the waiting ones needed.

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-22T02:00:00.000Z");
const HEAD = "a".repeat(40);
const PR_URL = "https://github.com/acme/remudero/pull/41";
const target = { prUrl: PR_URL, headSha: HEAD };

const posted = (provider: string, model: string, head: string, ts: string): Row => ({ step: "review.posted", ts, pr_url: PR_URL, head_sha: head,
  state: "success", evaluator_provenance: { provider, requestedModel: model }, decision_verdict: { criteria: [{ claim: "it holds", met: true }] } });

function harness(t: TestContext, prState: ShadowPairPorts["prState"] = async () => "open") {
  resetPrecedenceReadings();
  t.after(resetPrecedenceReadings);
  const rows = [posted("claude", "claude-sonnet-5-6", "c".repeat(40), "2026-12-21T10:00:00.000Z"), posted("codex", "gpt-6.2-sol", HEAD, "2026-12-22T01:50:00.000Z")];
  const logged: Row[] = [];
  let runs = 0;
  const asked: number[] = [];
  const ports: ShadowPairPorts = {
    readRows: async () => [...rows, ...logged], reservePercent: 5, clock: fixedClock(NOW), log: (row) => logged.push(row),
    capacity: async (provider) => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }] }),
    prState: async (n) => { asked.push(n); return prState(n); },
    runShadow: async () => { runs++; return { verdict: "PASS", criteria: [{ claim: "it holds", met: true }], costUsd: 0.4 }; },
  };
  return { ports, asked, runs: () => runs, pairRow: () => logged.find((r) => r.step === REVIEW_SHADOW_PAIR_STEP) };
}

/** A sweep pass recorded these green pull requests waiting for a review. */
function waiting(atMs: number, ...prNumbers: number[]): void {
  const lines = prNumbers.map((pr_number) => ({ ts: new Date(atMs - 60 * 60_000).toISOString(), step: "sweep.disposed", pr_number, head_sha: `h${pr_number}`,
    blocker: "awaiting-review", blocker_since: new Date(atMs - 60 * 60_000).toISOString() }));
  recordChildAdmissionReading(atMs, lines, prNumbers.map((prNumber) => ({ prNumber, headSha: `h${prNumber}`, checksState: "green" })));
}

test("W1-T17811 criterion 1: no comparison review starts while another green pull request waits for its review", async (t) => {
  const h = harness(t);
  waiting(NOW - 60_000, 41, 97, 98);
  assert.equal(await pairLiveReview(target, h.ports), "skipped");
  assert.equal(h.runs(), 0);
  assert.equal(h.pairRow()?.short_resource, "reviews-waiting");
  assert.match(String(h.pairRow()?.reason), /^2 green pull request\(s\) wait/, "the head's own pull request is not counted");
  assert.deepEqual(h.asked, [], "no GitHub read is spent on a review that will not run");
});

test("W1-T17811 criterion 2: invariant:pairs-run-when-nothing-waits — a comparison review still starts when no other green pull request waits", async (t) => {
  for (const seed of [() => {}, () => waiting(NOW - 60_000), () => waiting(NOW - 60_000, 41), () => waiting(NOW - 24 * 60 * 60_000, 97)]) {
    const h = harness(t);
    seed();
    assert.equal(await pairLiveReview(target, h.ports), "paired");
    assert.equal(h.runs(), 1);
  }
});

test("W1-T17811 criterion 3: no comparison review starts on a merged or closed pull request, or on one whose state was not read", async (t) => {
  const states: Array<[ShadowPairPorts["prState"], RegExp]> = [[async () => "closed", /state is closed, not open/], [async () => undefined, /state is unread, not open/],
    [async () => { throw new Error("HTTP 502"); }, /unread \(HTTP 502\)/]];
  for (const [state, reason] of states) {
    const h = harness(t, state);
    assert.equal(await pairLiveReview(target, h.ports), "skipped");
    assert.equal(h.runs(), 0);
    assert.deepEqual(h.asked, [41]);
    assert.equal(h.pairRow()?.short_resource, "pull-request-not-open");
    assert.match(String(h.pairRow()?.reason), reason);
  }
});

test("W1-T17811 criterion 4: the live ports read the pull request's own state from GitHub", async () => {
  const reads: string[][] = [];
  const answers: unknown[] = [{ state: "closed", merged: true }, {}];
  const ports = liveShadowPairPorts({ config: { root: "/nonexistent" } as never, ledgerPath: "/nonexistent/state/ledger.ndjson", owner: "acme", repo: "remudero",
    runId: "t17811", reviewCommand: async () => 0, readPull: async (args) => { reads.push(args); return answers.shift(); } });
  assert.equal(await ports.prState(41), "closed");
  assert.equal(await ports.prState(41), undefined);
  assert.deepEqual(reads[0], ["api", "repos/acme/remudero/pulls/41"]);
});
