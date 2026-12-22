import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { escalateNoTaskStarted } from "#src/lib/escalation-catalogue.js";
import { withCodeRepositoryField } from "#src/lib/escalate.js";
import { issueRevalidationPolicyForTarget } from "#src/lib/garden-registry.js";
import {
  ISSUE_REVALIDATION_FAILED_STEP, ISSUE_REVALIDATION_VERDICT_STEP, loadIssueRevalidationPolicy, noStartPageNewestStart,
  productionIssueRevalidationPorts, runIssueRevalidationGarden,
} from "#src/lib/issue-revalidation-garden.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { writeDaemonTargetRecord } from "#src/lib/repo-location.js";
import { withTempDir } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const owner = "craigoley";
const target = "remudero-console";
const pool = "remudero-ops";
const now = Date.now();
const before = (minutes: number) => now - minutes * 60_000;
const newest = fixedClock(before(240)).iso();
const createdAt = fixedClock(before(125)).iso();
const url = (repo: string, number: number) => `https://github.com/${owner}/${repo}/issues/${number}`;

async function fixture(t: TestContext, stateDir: string, { routed = false, defaultCloser = false } = {}) {
  const previousRoute = process.env.RMD_ESCALATION_REPOSITORY;
  process.env.RMD_ESCALATION_REPOSITORY = `${owner}/${routed ? pool : target}`;
  t.after(() => {
    if (previousRoute === undefined) delete process.env.RMD_ESCALATION_REPOSITORY;
    else process.env.RMD_ESCALATION_REPOSITORY = previousRoute;
  });
  const ledgerPath = join(stateDir, "ledger.ndjson");
  assert.deepEqual(writeDaemonTargetRecord(stateDir, { owner, repo: target, isSelf: false, checkoutRoot: REPO_ROOT }), { written: true });
  const pages: Array<{ number: number; html_url: string; title: string; body: string; created_at: string; updated_at: string }> = [];
  await escalateNoTaskStarted({
    ticksWithoutStart: 3, sinceLastStartMs: before(125) - before(240), lastStartAt: newest, freeLanes: 2,
    dispatchable: 2146, endStep: "target_job.capacity_deferred", boundMs: 90 * 60_000, source: "pick-gap-p90", samples: 10,
  }, {
    owner, repo: target, ledgerPath, runId: "DAEMON-test",
    issues: { listOpen: () => [], ensureLabel: () => true, create: (title, body) => {
      const html_url = url(target, 4354);
      pages.push({ number: 4354, html_url, title, body, created_at: createdAt, updated_at: createdAt });
      return html_url;
    } },
  });
  assert.equal(pages.length, 1, "the no-start escalation producer created a page");
  const page = pages[0]!;
  const poolPages = routed ? [
    { ...page, html_url: url(pool, 4354), body: withCodeRepositoryField(page.body, `${owner}/${target}`) },
    { ...page, number: 5432, html_url: url(pool, 5432) },
  ] : [];
  const closed = new Map<string, string>();
  const reads: string[] = [];
  let legacyUnavailable = false;
  const appendStart = (repo: string, runId: string, at: number, proceed = true) => {
    const identity = { run_id: runId, task_id: "W1-T42", lane: "run-task" };
    appendLedger(ledgerPath, { ...identity, step: "run.start", repo, type: "implement" }, { clock: fixedClock(at) });
    appendLedger(ledgerPath, { ...identity, step: "dispatch.claim", proceed }, { clock: fixedClock(at + 1) });
  };
  const ports = productionIssueRevalidationPorts({
    owner, repo: target, stateDir, repoRoot: REPO_ROOT, clock: fixedClock(now), managedTarget: true,
    policy: () => issueRevalidationPolicyForTarget(loadIssueRevalidationPolicy(), false),
    hasReferent: () => false, referentVerdicts: async () => new Map(), runGit: () => "",
    judgeText: async () => "REVALIDATION_VERDICT: still-true\nREVALIDATION_REASON: the generic judge saw a stall",
    readText: async ([, endpoint]) => {
      assert.ok(endpoint);
      reads.push(endpoint);
      if (endpoint === `repos/${owner}/${target}/issues?state=open&per_page=100`) {
        if (legacyUnavailable) throw new Error("legacy issue read unavailable");
        return JSON.stringify(pages);
      }
      if (endpoint === `repos/${owner}/${pool}/issues?state=open&per_page=100`) return JSON.stringify(poolPages);
      if (endpoint.endsWith("/comments?per_page=100")) return "[]";
      throw new Error(`unexpected GitHub read ${endpoint}`);
    },
    log: (step, fields) => appendLedger(ledgerPath, { run_id: "GARDEN-test", task_id: "DAEMON", step, ...fields }, { clock: fixedClock(now) }),
    ...(defaultCloser ? {} : { issues: { closeWithComment: async (issueUrl: string, comment: string) => void closed.set(issueUrl, comment), comment: async () => {} } }),
  });
  const verdictRows = () => readLedgerUnionRecordsSync(stateDir, { step: ISSUE_REVALIDATION_VERDICT_STEP }).rows;
  const failLegacyListing = () => { legacyUnavailable = true; };
  return { page, closed, reads, appendStart, ports, verdictRows, failLegacyListing };
}

test("W1-T17659 criterion 1: a no-start page closes once its own instance starts a task", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir, { routed: true, defaultCloser: true });
    f.appendStart(target, "target-resumed", before(60));
    f.appendStart("remudero", "other-repo-resumed", before(20));
    await withGhShim([], async shim => {
      const summary = await runIssueRevalidationGarden(f.ports);
      assert.deepEqual(summary.rows.filter(row => row.acted).map(row => row.issueUrl).sort(), [url(target, 4354), url(pool, 4354)].sort());
      const closes = shim.calls().filter(call => call.startsWith("issue close "));
      assert.equal(closes.length, 2);
      for (const repo of [target, pool]) {
        assert.ok(f.reads.includes(`repos/${owner}/${repo}/issues/4354/comments?per_page=100`));
        assert.ok(closes.some(call => call.startsWith(`issue close ${url(repo, 4354)} --repo ${owner}/${repo} --comment `)));
      }
      for (const row of summary.rows) assert.match(row.citation ?? "", /queue-dispatch run\.start target-resumed/);
    });
  });
});

test("W1-T17659 criterion 2: a kept no-start page records why", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir);
    await runIssueRevalidationGarden(f.ports);
    assert.deepEqual(f.verdictRows().map(({ issue_url, action, reason }) => ({ issue_url, action, reason })), [{
      issue_url: url(target, 4354), action: "keep", reason: `no queue-dispatch start after ${newest} for ${owner}/${target}`,
    }]);
  });
});

test("W1-T17659 invariant: a page with no later start stays open", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir);
    f.appendStart(target, "at-the-boundary", before(240));
    f.appendStart(target, "claim-refused", before(90), false);
    f.appendStart("remudero", "other-repo-resumed", before(60));
    f.ports.judge = async () => ({ verdict: "resolved", reason: "the model guessed it recovered", citation: "a later start in the fleet" });
    const summary = await runIssueRevalidationGarden(f.ports);
    assert.deepEqual([...f.closed], []);
    assert.equal(summary.rows[0]?.action, "keep");
    assert.equal(summary.rows[0]?.verdict, "unknown");
  });
});

test("the page producer's newest-start ISO parses with or without fractional seconds", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const { page } = await fixture(t, stateDir);
    assert.equal(noStartPageNewestStart(page), newest);
    const withoutFraction = newest.replace(/\.\d+Z$/, "Z");
    assert.equal(noStartPageNewestStart({ ...page, body: page.body.replace(newest, withoutFraction) }), withoutFraction);
  });
});

test("the stall closer records unread ledger evidence and keeps the page", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir);
    const rotatedAt = fixedClock(before(30)).iso().replace(/[:.]/g, "-");
    writeFileSync(join(stateDir, `ledger.${rotatedAt}.ndjson.gz`), "unreadable gzip");
    const summary = await runIssueRevalidationGarden(f.ports);
    assert.equal(summary.rows[0]?.action, "keep");
    assert.match(summary.rows[0]?.reason ?? "", /no-start ledger could not be read/);
  });
});

test("the routed listing sees both locations and leaves pages from another instance to that instance", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir, { routed: true });
    const issues = await f.ports.listOpenIssues();
    assert.deepEqual(issues.map(issue => issue.url).sort(), [url(target, 4354), url(pool, 4354)].sort());
  });
});

test("an unreadable legacy listing leaves the pool visible and records the failed read", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir, { routed: true });
    f.failLegacyListing();
    const issues = await f.ports.listOpenIssues();
    assert.deepEqual(issues.map(issue => issue.url), [url(pool, 4354)]);
    const failures = readLedgerUnionRecordsSync(stateDir, { step: ISSUE_REVALIDATION_FAILED_STEP }).rows;
    assert.ok(failures.some(row => row.stage === "list-legacy-no-start" &&
      row.error === "legacy issue read unavailable" && row.repository === `${owner}/${target}`));
  });
});

test("an unreadable daemon target record keeps the recovery in shadow", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir);
    writeFileSync(join(stateDir, "daemon-target.json"), "{");
    f.appendStart(target, "target-resumed", before(60));
    const summary = await runIssueRevalidationGarden(f.ports);
    assert.deepEqual([...f.closed], []);
    assert.deepEqual(summary.rows.map(row => [row.verdict, row.action, row.acted]), [["resolved", "close", false]]);
    const failures = readLedgerUnionRecordsSync(stateDir, { step: ISSUE_REVALIDATION_FAILED_STEP }).rows;
    assert.ok(failures.some(row => row.stage === "daemon-target" && row.repository === `${owner}/${target}` &&
      typeof row.error === "string" && row.error.length > 0));
  });
});

test("a shadow close recommendation leaves the managed daemon's close allowance available for recovery", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir);
    f.appendStart(target, "target-resumed", before(60));
    const [stall] = await f.ports.listOpenIssues();
    assert.ok(stall);
    const shadowUrl = url(target, 123);
    f.ports.listOpenIssues = async () => [{ ...stall, number: 123, url: shadowUrl, title: "an obsolete hand-filed report", body: "" }, stall];
    f.ports.judge = async () => ({ verdict: "resolved", reason: "the report was addressed", citation: "merged change abcdef1" });
    const policy = f.ports.policy();
    f.ports.policy = () => ({ ...policy, maxClosesPerPass: 1 });
    const summary = await runIssueRevalidationGarden(f.ports);
    assert.deepEqual(summary.rows.map(row => [row.issueUrl, row.action, row.acted]), [
      [shadowUrl, "close", false], [stall.url, "close", true],
    ]);
  });
});

test("a later fleet observation keeps the page and records the guard", async (t) => {
  await withTempDir("stall-closer", async stateDir => {
    const f = await fixture(t, stateDir);
    f.appendStart(target, "target-resumed", before(60));
    const recoveredAt = fixedClock(before(60)).iso();
    let observedBody = f.page.body.replace(newest, recoveredAt);
    f.ports.listComments = async () => [{
      authorLogin: "remudero-fleet[bot]", authorType: "Bot", authorAssociation: "NONE",
      createdAt: fixedClock(before(90)).iso(), updatedAt: fixedClock(before(30)).iso(),
      body: `Another escalation observed the same condition\n\n${observedBody}`,
    }];
    await runIssueRevalidationGarden(f.ports);
    assert.deepEqual([...f.closed], []);
    const [row] = f.verdictRows();
    assert.equal(row?.action, "keep");
    assert.equal(row?.guard, "condition-reobserved");

    observedBody = f.page.body;
    await runIssueRevalidationGarden(f.ports);
    assert.deepEqual([...f.closed.keys()], [url(target, 4354)], "editing an older observation does not undo recovery");
  });
});
