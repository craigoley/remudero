import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  ciFrictionGardenSpec,
  ciFrictionPaybackMinutes,
  closeCiFrictionReleases,
  releaseCiFrictionEscalations,
  type CiFrictionCausePrice,
  type CiFrictionEscalationIssues,
  type CiFrictionGardenSources,
  type CiFrictionIssueComment,
  type CiFrictionPayback,
  type CiFrictionRound,
} from "#src/lib/ci-friction-gardener.js";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { gitRepo } from "#test/helpers/git-repo.js";
process.env.RMD_ESCALATION_REPOSITORY ??= "acme/remudero";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (ms: number) => fixedClock(ms).iso();
const KEY = "check:nobody names this";
const ISSUE = "https://github.com/acme/remudero/issues/20";
const FLOOR = { minutes: 60, remedies: 5 };

const rounds = (minutes: number, daysAgo: readonly number[]): CiFrictionRound[] =>
  daysAgo.map((d, i) => ({ pr: i + 1, cause: { kind: "check", name: "nobody names this" }, minutes, at: at(NOW - d * DAY) }));
const cost = (list: readonly CiFrictionRound[]) => ciFrictionPaybackMinutes(list, undefined, NOW)[KEY];
const escalated: LedgerRecord = { step: "ci-friction.remedy_escalated", origin: `ci-friction:${KEY}`, issue_url: ISSUE, ts: at(NOW - DAY) };
const priced: CiFrictionCausePrice[] = [{ cause: { kind: "check", name: "nobody names this" }, minutes: 5, rounds: 3, prs: 3 }];

function gateway(comments: CiFrictionIssueComment[] = []) {
  const closed: string[] = [];
  const said: string[] = [];
  const issues: CiFrictionEscalationIssues = {
    listComments: () => comments, comment: (_url, body) => { said.push(body); }, close: (_url, comment) => { closed.push(comment); },
  };
  return { issues, closed, said };
}

test("a cause is priced at what a fix would still save, so a burst that stopped long ago is cheap", () => {
  const burst = cost(rounds(40, [60, 61, 62, 63, 64, 65, 66]))!;
  assert.ok(burst < 10, `280 minutes lost two months ago save ${burst} minute(s) now`);
  const steady = cost(rounds(5, Array.from({ length: 90 }, (_, i) => i + 0.5)))!;
  assert.ok(steady > 400 && steady <= 450, `a steady cost reads the same both ways: ${steady}`);
  assert.equal(cost(rounds(30, [0])), 30, "a new cause costs what it has cost, never a projection of its first day");
  assert.equal(cost([{ ...rounds(30, [0])[0]!, at: undefined }]), 30, "a round with no date counts in full");
});

test("an open notice whose cause costs less than a fix is closed at once, whatever its rank", async () => {
  const { issues, closed } = gateway();
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ ...extra, step }); };
  const decide = (costFloor?: CiFrictionPayback) => releaseCiFrictionEscalations({ records: [escalated], priced, nowMs: NOW, log, ...(costFloor ? { costFloor } : {}) });
  assert.deepEqual(await closeCiFrictionReleases(decide({ ...FLOOR, causes: { [KEY]: 12.5 } }).due, issues, log), [KEY]);
  assert.equal(closed.length, 1);
  assert.match(closed[0]!, /costs 12\.5 PR minute\(s\) over 90 days, and one fix costs 60 \(the median of 5 merged fixes\)/);
  assert.match(closed[0]!, /a cause that grows past the cost of a fix is drafted or escalated again/);
  const released = rows.find((r) => r.step === "ci-friction.remedy_released");
  assert.deepEqual([released?.issue_url, released?.origins], [ISSUE, [`ci-friction:${KEY}`]]);

  assert.deepEqual(decide({ ...FLOOR, causes: { [KEY]: 60 } }).outcomes.map((o) => o.decision), ["inside"], "at the cost of a fix the notice stays");
  assert.deepEqual(decide({ ...FLOOR, causes: {} }).outcomes.map((o) => o.decision), ["inside"], "with an unmeasured cause the notice stays");
  assert.deepEqual(decide().outcomes.map((o) => o.decision), ["inside"], "with an unmeasured fix the notice stays");
});

test("a person's newer comment holds a cheap cause's notice for one pass and gets the reason", async () => {
  const { issues, closed, said } = gateway([{ authorLogin: "someone", authorType: "User", authorAssociation: "OWNER", createdAt: at(NOW - MINUTE), body: "why is this open?" }]);
  const { due } = releaseCiFrictionEscalations({ records: [escalated], priced, nowMs: NOW, log: () => {}, costFloor: { ...FLOOR, causes: { [KEY]: 3 } } });
  assert.deepEqual(await closeCiFrictionReleases(due, issues, () => {}), []);
  assert.deepEqual(closed, []);
  assert.match(said[0]!, /The cause costs less than a fix\. This page releases at the next pass unless you reply again/);
});

test("a pass closes a cheap cause's notice, records its cost, and opens a notice again once the cause costs more than a fix", async () => {
  const root = gitRepo({ kind: "ci-friction-cheap-notice" }).dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const events: Array<Record<string, unknown> & { step: string }> = [];
  const deps: GardenerDeps = {
    stateDir, repoRoot: root, seed: 1, clock: clockFromMillisFn(() => NOW),
    openWorkspace: () => { throw new Error("no workspace"); },
    log: (step, extra) => { events.push({ ...extra, step }); },
  };
  const { issues, closed } = gateway();
  // Five merged fixes, each with its pull request open for an hour: one fix costs 60 minutes.
  const merged = NOW - 40 * DAY;
  const tasks = Array.from({ length: 5 }, (_, i) => ({ id: `W1-T${i + 1}`, origin: `ci-friction:check:other-${i}`, status: "merged", retired: false, files: [], mergedAt: at(merged), mergedPr: 100 + i }));
  const fixes: LedgerRecord[] = tasks.map((task) => ({ step: "pr.opened", ts: at(merged - 60 * MINUTE), run_id: `${task.id}-${merged}`, pr_url: `https://github.com/acme/remudero/pull/${task.mergedPr}` }));
  /** One red round on its own pull request that cost `minutes`. */
  const round = (n: number, minutes: number): LedgerRecord[] => {
    const run_id = `run-${n}`;
    const end = NOW - n * 60 * MINUTE;
    return [
      { step: "pr.opened", run_id, pr_url: `https://github.com/acme/remudero/pull/${n}`, ts: at(end - minutes * MINUTE) },
      { step: "fix.dispatch", run_id, mode: "nobody names this", round: 1, ts: at(end) },
    ];
  };
  const pass = (ledger: LedgerRecord[]) => {
    const sources: CiFrictionGardenSources = {
      ledgerRecords: () => [...fixes, ...ledger], planState: () => ({ tasks }), ownerSearch: { filesContaining: () => [], fileExists: () => true },
      mintTaskId: () => { throw new Error("mints nothing"); }, issues,
    };
    return ciFrictionGardenSpec(deps, sources).inventory();
  };
  const cheap = pass([escalated, ...round(1, 20)]);
  assert.equal(cheap.next, undefined, "a cheap cause opens no notice");
  assert.deepEqual(cheap.ladder.map((l) => [l.cause, l.state]), [[KEY, "below_cost"]]);
  assert.deepEqual([cheap.costFloor?.minutes, cheap.costFloor?.causes[KEY]], [60, 20], "the cost stays on record");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed.length, 1);
  const releasedRow = { ...events.find((e) => e.step === "ci-friction.remedy_released")!, ts: at(NOW - MINUTE) } as LedgerRecord;
  const grown = pass([escalated, releasedRow, ...round(1, 20), ...round(2, 50)]);
  assert.equal(grown.next?.origin, `ci-friction:${KEY}`, "the notice opens again");
  assert.equal(grown.next?.decision.kind, "escalate");
  assert.equal(closed.length, 1, "and nothing closes it");
});
