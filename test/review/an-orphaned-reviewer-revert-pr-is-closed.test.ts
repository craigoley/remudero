import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewerRegressionRevertText } from "#src/lib/main-health-rung.js";
import {
  emptyReviewerHealthState, evaluateReviewerHealthNow, gitIn, loadReviewerHealthState, saveReviewerHealthState,
  settleReviewerModelJudgment, type GitText, type ReviewerHealthState,
} from "#src/lib/reviewer-health.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const repo = "acme/remudero";
const at = "2026-11-30T00:00:00.000Z";
const offendingSha = "a".repeat(40);
const regressedSha = "b".repeat(40);
const incidentId = `reviewer-regression-${regressedSha.slice(0, 12)}`;
const taskId = `main-repair-revert-${offendingSha.slice(0, 12)}`;
const pullUrl = (number: number) => `https://github.com/${repo}/pull/${number}`;
const pullsEndpoint = `repos/${repo}/pulls?state=open&per_page=100`;
const remote = `https://github.com/${repo}.git`;

function revert(number: number, trailer = taskId, login = "remudero-fleet[bot]") {
  const text = reviewerRegressionRevertText({
    branch: "main", headSha: regressedSha, offendingSha, offendingPr: 42, failingChecks: [], whyFixInsufficient: "",
    reason: { kind: "reviewer-regression", incidentId, evidence: "review outcomes departed from baseline" },
  })!;
  return { number, html_url: pullUrl(number), body: [...text.lead, "", `Remudero-Task: ${trailer}`].join("\n"), user: { login } };
}

function incident(revertPrUrl: string) {
  return {
    id: incidentId, openedAt: at, regressedSha, regressedSeq: 3, bootHeadSha: null, lastHealthySha: null,
    offending: { sha: offendingSha, subject: "fix(review): example (#42)", pr: 42, reason: "touches src/lib/review.ts" },
    signature: [], revertPrUrl,
    evidence: { sha: regressedSha, state: "regressed" as const, reason: null, k: 8, n: 8, baseline: { k: 0, n: 64 },
      interval: null, baselineInterval: null, z: null },
  };
}

function harness(t: TestContext, options: {
  list?: () => unknown;
  close?: (url: string) => void;
  git?: GitText;
  defaultTransport?: true;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reviewer-revert-`));
  const statePath = join(dir, "reviewer-health.json");
  t.after(async () => {
    await settleReviewerModelJudgment(statePath);
    rmSync(dir, { recursive: true, force: true });
  });
  const closes: { url: string; comment: string }[] = [];
  const logs: { step: string; fields: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const save = (state: ReviewerHealthState) => saveReviewerHealthState(statePath, state);
  const load = () => loadReviewerHealthState(statePath);
  const openedUrl = pullUrl(900);
  const unexpectedGit: GitText = async (args) => {
    throw new Error(`unexpected git read ${args.join(" ")}`);
  };
  const git = options.git?.readOrigin ? options.git : Object.assign(options.git ?? unexpectedGit, { readOrigin: async () => remote });
  const evaluate = (rows: Record<string, unknown>[] = [], originMainSha: string | null = null) => evaluateReviewerHealthNow({
    originMainSha,
    readEvidenceJson: options.defaultTransport ? undefined : async (args, readOptions) => {
      assert.deepEqual(args, ["api", pullsEndpoint, "--paginate", "--slurp"]);
      assert.deepEqual(readOptions, { fresh: true });
      assert.ok(load().cursor, "the evaluator saved its checkpoint before listing PRs");
      return options.list?.() ?? [[]];
    },
  }, statePath, async () => ({ rows, cursor: { liveOffset: 1 } }), git, {
    issues: { create: async () => `https://github.com/${repo}/issues/800`, listOpen: async () => [], ensureLabel: async () => true },
    ledgerPath: join(dir, "ledger.ndjson"), runId: "reviewer-revert-test",
  }, {
    openFixPr: async () => assert.fail("unexpected fix PR"),
    openRevertPr: async (request) => {
      assert.equal(request.reason?.kind, "reviewer-regression");
      opened.push(request.reason.incidentId);
      return { prUrl: openedUrl };
    },
    closePr: async (url, comment) => {
      options.close?.(url);
      closes.push({ url, comment });
    },
  }, (step, fields = {}) => { logs.push({ step, fields }); }, { iso: () => at });
  return { evaluate, load, save, closes, opened, openedUrl, rows: (step: string) => logs.filter((log) => log.step === step).map((log) => log.fields) };
}

test("W1-T15041 criterion 1: an orphaned reviewer revert closes once with a reason and a ledger row", async (t) => {
  const orphan = revert(101);
  const open = new Set([orphan]);
  const h = harness(t, { list: () => [[], [...open]], close: () => { open.delete(orphan); } });
  await h.evaluate();
  assert.deepEqual(h.closes.map(({ url }) => url), [orphan.html_url]);
  const { comment } = h.closes[0]!;
  assert.ok(comment.includes(incidentId));
  assert.match(comment, /no saved reviewer-health incident names this revert PR/i);
  assert.deepEqual(h.rows("reviewer.regression_revert_orphan_closed"), [
    { pr_url: orphan.html_url, incident_id: incidentId, offending_sha: offendingSha, reason: comment },
  ]);
  await h.evaluate();
  assert.equal(h.closes.length, 1);
});

test("W1-T15041 criterion 2: named reverts, other task trailers and non-fleet PRs stay open", async (t) => {
  const live = revert(102);
  const closed = revert(103);
  const orphan = revert(104);
  const otherTask = revert(105);
  otherTask.body += "\nRemudero-Task: W1-T42";
  const otherAuthor = revert(106, taskId, "operator");
  const redMain = { ...revert(107), body: `Reverts a red merge.\n\nRemudero-Task: ${taskId}` };
  const lateReference = revert(110);
  const h = harness(t, {
    list: () => [[live, closed, orphan, otherTask, otherAuthor, redMain, lateReference]],
    close: () => {
      const latest = h.load();
      latest.closed.push({ ...incident(lateReference.html_url), closedAt: at });
      h.save(latest);
    },
  });
  const state = emptyReviewerHealthState();
  state.cursor = { liveOffset: 0 };
  state.incident = incident(live.html_url);
  state.closed.push({ ...incident(closed.html_url), id: "reviewer-regression-cccccccccccc", closedAt: at });
  h.save(state);
  await h.evaluate();
  assert.deepEqual(h.closes.map(({ url }) => url), [orphan.html_url]);
});

test("W1-T15041 criterion 3: live and seeded revert opens both record the incident and PR URL", async (t) => {
  const baselineSha = "1".repeat(40);
  const healthySha = "2".repeat(40);
  const reason = "head-task-metadata-unavailable";
  const classifierPath = "src/lib/review-outcome-class.ts";
  const posted = (sha: string, start: number) => Array.from({ length: 32 }, (_, i) => ({
    ts: at, step: "review.posted", reviewer_code_sha: sha, pr_url: pullUrl(start + i), head_sha: sha,
  }));
  const failures = Array.from({ length: 12 }, (_, i) => ({
    ts: at, step: "review.semantic_setup_refused", reason,
    reviewer_code_sha: regressedSha, pr_url: pullUrl(200 + i), head_sha: regressedSha,
  }));
  const history = [...posted(baselineSha, 1), ...posted(healthySha, 40)];
  const git: GitText = async ([command, revision]) => {
    switch (command) {
      case "merge-base": return "";
      case "show": return revision === `${regressedSha}:${classifierPath}` || revision === `${offendingSha}:${classifierPath}`
        ? `export const classifyReviewOutcome = () => ({ reason: "${reason}" });`
        : "";
      case "rev-list": return offendingSha;
      case "diff": return revision === "-U0" ? "@@ -0,0 +1 @@" : classifierPath;
      case "log": return "fix(review): example (#42)";
      default: throw new Error(`unexpected git read ${command}`);
    }
  };
  for (const seeded of [false, true]) {
    let listed = false;
    const h = harness(t, { list: () => [listed ? [revert(900)] : []], git });
    if (!seeded) await h.evaluate(history, healthySha);
    listed = true;
    await h.evaluate(seeded ? [...history, ...failures] : failures, regressedSha);
    assert.deepEqual(h.opened, [incidentId]);
    assert.equal(h.load().incident?.revertPrUrl, h.openedUrl);
    assert.deepEqual(h.rows("main-repair.revert_opened"), [{ incident_id: incidentId, offending_sha: offendingSha, pr_url: h.openedUrl }]);
    assert.deepEqual(h.closes, []);
  }
});

test("the default transport lists the repository's open pull requests", async (t) => {
  const orphan = revert(108);
  const checkout = gitRepo({ scope: t, seedCommit: false });
  checkout.addRemote("origin", remote);
  const h = harness(t, { defaultTransport: true, git: gitIn(checkout.dir) });
  await withGhShim([{ when: pullsEndpoint, stdout: JSON.stringify([[orphan]]) }], async (shim) => {
    await h.evaluate();
    assert.equal(shim.calls().filter((line) => line.includes(pullsEndpoint)).length, 1);
  });
  assert.equal(h.closes[0]?.url, orphan.html_url);
});

test("a failed list or close never records a successful orphan close and the next pass retries", async (t) => {
  const orphan = revert(109);
  let pass = 0;
  const h = harness(t, {
    list: () => {
      if (++pass === 1) throw new Error("list unavailable");
      return [[orphan]];
    },
    close: () => { if (pass === 2) throw new Error("close unavailable"); },
  });
  await h.evaluate();
  await h.evaluate();
  assert.equal(h.closes.length, 0);
  assert.deepEqual(h.rows("reviewer.regression_revert_orphan_closed"), []);
  assert.equal(h.rows("reviewer.health_unavailable")[0]?.error, "list unavailable");
  assert.equal(h.rows("reviewer.regression_revert_close_failed")[0]?.error, "close unavailable");
  await h.evaluate();
  assert.equal(h.closes[0]?.url, orphan.html_url);
  assert.equal(h.rows("reviewer.regression_revert_orphan_closed").length, 1);
});

test("an open PR is left alone when the saved checkpoint disappears during the listing", async (t) => {
  const orphan = revert(111);
  const h = harness(t, { list: () => {
    h.save(emptyReviewerHealthState());
    return [[orphan]];
  } });
  await h.evaluate();
  assert.deepEqual(h.closes, []);
  assert.equal(h.rows("reviewer.health_unavailable")[0]?.error, "no saved reviewer-health checkpoint");
});
