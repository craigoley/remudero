import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { type IssueGateway, type OpenIssue } from "#src/lib/escalate.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}repeat-inbox-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.ndjson");
  const created: Array<OpenIssue & { labels: string[] }> = [];
  const comments: string[] = [];
  let failCreate = false;
  const issues: IssueGateway = {
    create(title, body, labels) {
      if (failCreate) throw new Error("Inbox unavailable");
      const number = created.length + 1;
      const url = `https://github.com/acme/inbox/issues/${number}`;
      created.push({ number, url, title, body, labels });
      return url;
    },
    listOpen: () => created,
    comment: (_url, body) => { comments.push(body); },
  };
  const effects = buildSweepEffects({
    owner: "acme", repo: "core", repoRoot: root,
    config: { root, claudeBin: "claude" } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan,
    ledgerPath, runId: "repeat-test", issuesImpl: issues, log: () => {},
    reloadPlanForFixImpl: () => undefined,
  });
  const deps: SweepDeps = {
    ledgerPath, runId: "repeat-test", arm: () => {}, close: () => {}, dispatchFix: () => {},
    escalate: effects.escalate, escalateRepeat: effects.escalateRepeat,
  };
  const pr: OpenPrView = {
    prNumber: 123, prUrl: "https://github.com/acme/core/pull/123", taskId: "W1-T123",
    headSha: "aaaa1111", reviewState: "success", checksState: "green", unmetCriteria: [],
    priorStrikes: 0, lastActivityAt: new Date().toISOString(), autoMergeArmed: false,
  };
  const pass = (target = pr, dryRun = false) => runSweep([target], { ...deps, dryRun },
    { ...DEFAULT_SWEEP_POLICY, repeatDispositionBound: 2 });
  return { created, comments, pr, pass, ledgerPath, effects, fail: (value: boolean) => { failCreate = value; } };
}

test("a repeat escalation files one operator escalation", async t => {
  const f = fixture(t);
  await f.pass();
  assert.equal(f.created.length, 0);
  await f.pass();
  assert.equal(f.created.length, 1);
  const issue = f.created[0];
  assert.match(issue.title!, /repeat disposition: mergeable/);
  assert.ok(issue.labels.includes("needs-human"));
  assert.match(issue.body!, /2 consecutive time\(s\)/);
  const row = readLedgerLines(f.ledgerPath).findLast(r => r.step === "sweep.disposed")!;
  assert.equal(row.repeat_escalated, true);
  assert.ok(issue.body!.includes(String(row.reason)));
  assert.ok(issue.body!.includes(f.pr.headSha!));
  assert.equal(readLedgerLines(f.ledgerPath).filter(r => r.step === "escalation.issue_opened").length, 1);
});

test("a repeat escalation on the same head files nothing twice", async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) await f.pass();
  assert.equal(f.created.length, 1);
  assert.equal(f.comments.length, 0);
  // Retention can discard the original flag. The real gateway still recognizes the open question.
  const latest = readLedgerLines(f.ledgerPath).findLast(r => r.step === "sweep.disposed")!;
  writeFileSync(f.ledgerPath, JSON.stringify(latest) + "\n");
  await f.pass();
  assert.equal(f.created.length, 1);
  const moved = { ...f.pr, headSha: "bbbb2222" };
  await f.pass(moved);
  await f.pass(moved);
  assert.equal(f.created.length, 2);
  const waiting = { ...moved, checksState: "pending" as const };
  await f.pass(waiting);
  await f.pass(waiting);
  assert.equal(f.created.length, 3);
  assert.match(f.created[2].title!, /repeat disposition: wait/);
});

test("repeat delivery failure retries and dry runs never deliver", async t => {
  const f = fixture(t);
  await f.pass();
  await f.pass(f.pr, true);
  assert.equal(f.created.length, 0);
  f.fail(true);
  await f.pass();
  assert.equal(readLedgerLines(f.ledgerPath).findLast(r => r.step === "sweep.disposed")!.repeat_escalated, undefined);
  f.fail(false);
  await f.pass();
  assert.equal(f.created.length, 1);
});
