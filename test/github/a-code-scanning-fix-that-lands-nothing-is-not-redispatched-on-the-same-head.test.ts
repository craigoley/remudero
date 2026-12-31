import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fixCommand } from "#src/cli/commands/fix.js";
import { ciFailureLedgerEntry } from "#src/lib/ci-friction-gardener.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME, ledgerPathFor } from "#src/lib/ledger-path.js";
import { classifyCodeqlHeadAlerts } from "#src/lib/open-prs-rest.js";
import { loadDefaultPolicy } from "#src/lib/policy.js";
import { codeqlAlertsReadDue } from "#src/lib/pr-blocker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";
import {
  CODE_SCANNING_FIX_DISPATCH_STEP, codeScanningHeadSettled, handedOffHeadJudgmentPool, installDetachedWorkHost, resetChildWork, runSweep,
  type CiFailure, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const PR = 13317;
const TASK = "W1-T10086";
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR}`;
const HEAD = "a".repeat(40);
const RUN = "scanner-sweep";
const NOW = Date.parse("2026-10-22T01:13:00Z");
const BOUND_MS = loadDefaultPolicy().values.fixSpawnWallClockBoundMs;

function harness(path?: string) {
  const rows: Record<string, unknown>[] = [];
  const judged: string[] = [];
  const fixes: string[] = [];
  const fixFailures: CiFailure[][] = [];
  const escalations: string[] = [];
  let now = NOW;
  const record: NonNullable<SweepDeps["appendLine"]> = (ledgerPath, row) => {
    const stamped = { ts: new Date(now).toISOString(), ...row };
    rows.push(stamped);
    if (path !== undefined) appendLedger(ledgerPath, stamped);
  };
  const deps: SweepDeps = {
    ledgerPath: path ?? "/nonexistent/rmd-w1-t10386/ledger.ndjson", runId: RUN, now: () => now,
    readLedger: path === undefined ? () => rows : undefined, appendLine: record,
    arm: () => assert.fail("a source alert still holds the arm"), close: () => {}, postReview: () => {},
    dispatchFix: (pr, evidence) => {
      fixes.push(pr.headSha);
      fixFailures.push(evidence.ciFailures ?? []);
    },
    escalate: (_pr, reason) => { escalations.push(reason); },
    handedOffHeadJudgments: handedOffHeadJudgmentPool({ schedule: () => () => {} }),
    judgeCodeScanningAlerts: async pr => {
      judged.push(pr.headSha);
      return { ruling: "fix", reason: "the alerts need a source repair" };
    },
  };
  const read = (head = HEAD, numbers = [909, 910]): OpenPrView => {
    if (!rows.some(row => row.step === "review.posted" && row.head_sha === head)) {
      record(deps.ledgerPath, { step: "review.posted", run_id: "review", task_id: TASK, pr_url: PR_URL,
        head_sha: head, state: "success", capped: false, plan_only: false });
      record(deps.ledgerPath, { step: "automerge.arm_failed", run_id: RUN, task_id: TASK, pr_number: PR,
        pr_url: PR_URL, head_sha: head, error: "security merge blocked: new-high-or-critical-security-alert" });
    }
    const live = path === undefined ? rows : readLedgerLines(path); // ledger-read-intent: live
    const readDue = codeqlAlertsReadDue(live, PR, head, false) && !codeScanningHeadSettled(live, PR, head, now);
    return {
      prNumber: PR, prUrl: PR_URL, taskId: TASK, headRefName: `run-${TASK}-1792600000000`, headSha: head,
      reviewState: "success", checksState: "green", autoMergeArmed: false, unmetCriteria: [], priorStrikes: 0,
      lastActivityAt: new Date(NOW).toISOString(),
      codeqlHeadAlerts: readDue ? classifyCodeqlHeadAlerts(head, numbers.map(number => ({
        number, rule: { id: "js/file-system-race", security_severity_level: "high" }, tool: { name: "CodeQL" },
        most_recent_instance: { commit_sha: head, location: { path: "src/repair.ts", start_line: number } },
      }))) : undefined,
    };
  };
  const rung = (step: string, extra: Record<string, unknown> = {}) => record(deps.ledgerPath, {
    step, run_id: RUN, task_id: TASK, head_sha: HEAD, pr_number: PR, ...extra,
  });
  return { rows, judged, fixes, fixFailures, escalations, rung, read,
    pass: (pr = read(), overrides?: Partial<SweepDeps>) => runSweep([pr], { ...deps, ...overrides }),
    at: (time: number) => { now = time; } };
}

test("W1-T10386: an empty code-scanning round escalates once instead of re-dispatching", async () => {
  const h = harness();
  await h.pass();
  h.rung("fix.dispatch", { mode: "ci-log", round_id: "round" });
  h.rung("fix.commit_refused", { reason: "commit preflight refused", round_id: "round" });
  await h.pass(h.read(HEAD, [910, 909]));
  await h.pass();

  assert.deepEqual(h.fixes, [HEAD]);
  assert.deepEqual(h.judged, [HEAD]);
  assert.equal(h.escalations.length, 1);
  assert.match(h.escalations[0]!, /fix\.commit_refused.*commit preflight refused/);
  assert.ok(h.escalations[0]!.includes(HEAD));
  for (const number of [909, 910]) {
    assert.ok(h.escalations[0]!.includes(`#${number} js/file-system-race at src/repair.ts:${number}`));
  }
  assert.equal(h.rows.filter(row => row.step === CODE_SCANNING_FIX_DISPATCH_STEP && row.phase === "preparing").length, 1);
});

test("a code-scanning dispatch without a fix row counts as empty after the fix lane's bound", async () => {
  const h = harness();
  await h.pass();
  h.at(NOW + BOUND_MS - 1);
  await h.pass();
  assert.deepEqual(h.escalations, []);

  h.at(NOW + BOUND_MS + 1);
  await h.pass();
  await h.pass();
  assert.deepEqual(h.fixes, [HEAD]);
  assert.equal(h.escalations.length, 1);
  assert.match(h.escalations[0]!, /no fix row.*bound/);
});

test("W1-T10386: a new head re-arms the code-scanning fix path", async () => {
  const h = harness();
  const newHead = "b".repeat(40);
  await h.pass();
  h.rung("fix.dispatch", { mode: "ci-log" });
  h.rung("fix.done", { subtype: "success", pushed_head_sha: HEAD });
  h.rung("fix.resolved", { head_sha: undefined, reason: "review passed" });
  await h.pass();
  await h.pass(h.read(newHead));

  assert.deepEqual(h.fixes, [HEAD, newHead]);
  assert.deepEqual(h.judged, [HEAD, newHead]);
  assert.equal(h.escalations.length, 1);
});

test("a changed CodeQL alert-number set re-arms repair at the same head", async () => {
  const h = harness();
  await h.pass();
  h.rung("fix.dispatch", { mode: "ci-log" });
  h.rung("fix.commit_refused");
  await h.pass();
  await h.pass(h.read(HEAD, [910, 911]));

  assert.deepEqual(h.fixes, [HEAD, HEAD]);
  assert.deepEqual(h.judged, [HEAD, HEAD]);
  assert.equal(h.escalations.length, 1);
  assert.deepEqual(h.rows.findLast(row => row.step === CODE_SCANNING_FIX_DISPATCH_STEP)?.alert_numbers, [910, 911]);
});

test("the scanner reads the fix child's result even when only its carried dispatch remains", async () => {
  const h = harness();
  await h.pass();
  const child = { run_id: "fix-child", round_id: "child-round" };
  h.rung(CODE_SCANNING_FIX_DISPATCH_STEP, { phase: "child_started", child_run_id: child.run_id });
  h.rung("fix.dispatch", { ...child, mode: "ci-log", ci_failures: h.fixFailures[0]!.map(ciFailureLedgerEntry) });
  await h.pass();
  assert.deepEqual(h.escalations, []);

  h.rung("fix.commit_refused", { ...child, reason: "commit preflight refused" });
  h.rung("fix.done", { ...child, subtype: "commit_refused" });
  await h.pass();
  assert.deepEqual(h.fixes, [HEAD]);
  assert.equal(h.escalations.length, 1);
  assert.match(h.escalations[0]!, /fix\.commit_refused.*commit preflight refused/);
});

test("an unrelated same-head fix run cannot release the scanner dispatch owner hold", async () => {
  const h = harness();
  await h.pass();
  h.rung(CODE_SCANNING_FIX_DISPATCH_STEP, { phase: "child_started", child_run_id: "owned-child" });
  h.rung("fix.dispatch", { run_id: "unrelated-run", mode: "ci-log",
    ci_failures: h.fixFailures[0]!.map(ciFailureLedgerEntry) });
  h.rung("fix.commit_refused", { run_id: "unrelated-run", reason: "unrelated repair refused" });

  await h.pass();
  await h.pass();
  assert.deepEqual(h.fixes, [HEAD]);
  assert.deepEqual(h.judged, [HEAD]);
  assert.deepEqual(h.escalations, []);
});

test("the scanner counts a hosted child's refusal before its fix dispatch receipt even after rotation", async t => {
  const path = join(ownedFixtureDir(t, "hosted-scanner-refusal").dir, LEDGER_FILENAME);
  const h = harness(path);
  let launches = 0;
  t.after(() => { installDetachedWorkHost(undefined); resetChildWork(); });
  installDetachedWorkHost({
    hosts: new Set(["fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
    spawnFix: async () => {
      launches++;
      const runId = "fix-child";
      h.rung("fix.commit_refused", { run_id: runId, reason: "the scope amendment was refused" });
      return { runId, settled: Promise.resolve() };
    },
  });
  const hosted = { detachFixWait: true };
  await h.pass(h.read(), hosted);
  assert.equal(launches, 1);
  h.rung("ci.polling", { padding: "x".repeat(100_000) });
  assert.equal(rotateLedger(path, { ceilingBytes: 50_000, smoothingWindowMs: 0 }).rotated, true);
  const live = readLedgerLines(path); // ledger-read-intent: live
  assert.equal(live.find(row => row.step === CODE_SCANNING_FIX_DISPATCH_STEP && row.phase === "child_started")?.child_run_id, "fix-child");
  assert.ok(live.some(row => row.step === "fix.commit_refused"));
  assert.ok(!live.some(row => row.step === "fix.dispatch"));

  await h.pass(h.read(), hosted);
  await h.pass(h.read(), hosted);
  assert.equal(launches, 1);
  assert.deepEqual(h.fixes, []);
  assert.equal(h.escalations.length, 1);
  assert.match(h.escalations[0]!, /fix\.commit_refused.*scope amendment was refused/);
});

test("a legacy acknowledged scanner dispatch followed by a refusal counts as an empty round", async () => {
  const h = harness();
  h.rung(CODE_SCANNING_FIX_DISPATCH_STEP, { dispatched: true, alert_numbers: [909, 910] });
  h.rung("fix.refused", { head_sha: undefined, reason: "repair refused" });
  await h.pass();
  assert.deepEqual(h.fixes, []);
  assert.deepEqual(h.judged, []);
  assert.equal(h.escalations.length, 1);
  assert.match(h.escalations[0]!, /fix\.refused.*repair refused/);
});

test("an archived refusal explains an otherwise silent scanner dispatch", async t => {
  const path = join(ownedFixtureDir(t, "scanner-empty-round").dir, LEDGER_FILENAME);
  const h = harness(path);
  await h.pass();
  h.rung("fix.refused", { reason: "repair refused before worker start" });
  h.rung("ci.polling", { padding: "x".repeat(100_000) });
  assert.equal(rotateLedger(path, { ceilingBytes: 50_000, smoothingWindowMs: 0 }).rotated, true);
  const live = readLedgerLines(path); // ledger-read-intent: live
  assert.ok(live.some(row => row.step === CODE_SCANNING_FIX_DISPATCH_STEP));
  assert.ok(!live.some(row => row.step === "fix.refused"));

  h.at(NOW + BOUND_MS + 1);
  await h.pass();
  await h.pass();
  assert.deepEqual(h.fixes, [HEAD]);
  assert.equal(h.escalations.length, 1);
  assert.match(h.escalations[0]!, /fix\.refused.*repair refused before worker start/);
});

test("a scanner round that pushed a new head still holds a stale observation of the old one", async () => {
  const h = harness();
  await h.pass();
  h.rung("fix.dispatch", { mode: "ci-log" });
  h.rung("fix.done", { subtype: "success", pushed_head_sha: "b".repeat(40) });
  await h.pass();
  assert.deepEqual(h.fixes, [HEAD]);
  assert.deepEqual(h.escalations, []);
});

test("W1-T10386: the single-pr rung dispatches on a security alert hold", async t => {
  for (const [label, refusalHead, laterArm, expected] of [
    ["blocked head", HEAD, false, true],
    ["earlier head", "b".repeat(40), false, false],
    ["newer arm at the same head", HEAD, true, false],
  ] as const) {
    await t.test(label, async t => {
      const { dir: root } = ownedFixtureDir(t, "operator-scanner-hold");
      const ledgerPath = ledgerPathFor({ root });
      appendLedger(ledgerPath, { step: "automerge.arm_failed", run_id: RUN, task_id: TASK, pr_number: PR,
        pr_url: PR_URL, head_sha: refusalHead, error: "security merge blocked: new-high-or-critical-security-alert" });
      if (laterArm) appendLedger(ledgerPath, { step: "automerge.armed", run_id: RUN, task_id: TASK,
        pr_number: PR, pr_url: PR_URL, head_sha: HEAD });

      const stamp = new Date(NOW).toISOString();
      let alertReads = 0;
      const dispatched: CiFailure[][] = [];
      const dispatchFix: SweepDeps["dispatchFix"] = (pr, evidence) => {
        assert.equal(pr.headSha, HEAD);
        assert.equal(pr.checksState, "green");
        assert.deepEqual(evidence.unmetCriteria, []);
        dispatched.push(evidence.ciFailures ?? []);
        return true;
      };
      const code = await fixCommand([String(PR)], {
        config: { root, claudeBin: "/bin/true" } as Config,
        now: NOW,
        self: { owner: "craigoley", repo: "remudero" },
        readRequiredContexts: () => ["ci-gate", "remudero-review"],
        fetch: ([, endpoint]) => {
          if (endpoint === `repos/craigoley/remudero/pulls/${PR}`) return {
            number: PR, html_url: PR_URL, state: "open", title: "preserve backup links",
            body: `Remudero-Task: ${TASK}`, updated_at: stamp,
            head: { ref: `run-${TASK}-1792600000000`, sha: HEAD, repo: { full_name: "craigoley/remudero" } },
          };
          if (endpoint.includes("/check-runs?")) return { check_runs: ["ci-gate", "CodeQL"].map((name, id) => ({
            id: id + 1, name, status: "completed", conclusion: "success", started_at: stamp,
          })) };
          if (endpoint.endsWith(`/commits/${HEAD}/status`)) return {
            statuses: [{ id: 3, context: "remudero-review", state: "success", created_at: stamp }],
          };
          assert.ok(endpoint.includes(`/code-scanning/alerts?ref=refs/pull/${PR}/merge&state=open`), endpoint);
          alertReads++;
          return [{ number: 909, state: "open", tool: { name: "CodeQL" },
            rule: { id: "js/file-system-race", security_severity_level: "high" },
            most_recent_instance: { commit_sha: HEAD, location: { path: "src/repair.ts", start_line: 56 } } }];
        },
      }, { ...fixCommandHost(), buildSweepEffects: () => ({ dispatchFix, escalate: () => assert.fail("unexpected escalation") }) });

      assert.equal(code, expected ? 0 : 1);
      assert.equal(alertReads, expected ? 1 : 0);
      assert.equal(dispatched.length, expected ? 1 : 0);
      if (expected) {
        assert.deepEqual(dispatched[0]!.map(failure => failure.name), ["CodeQL alert #909 (js/file-system-race)"]);
        assert.match(dispatched[0]![0]!.logTail!, /UNTRUSTED SCANNER EVIDENCE: the security-merge-policy.*new-high-or-critical-security-alert/);
        assert.match(dispatched[0]![0]!.logTail!, /src\/repair\.ts:56/);
      }
    });
  }
});
