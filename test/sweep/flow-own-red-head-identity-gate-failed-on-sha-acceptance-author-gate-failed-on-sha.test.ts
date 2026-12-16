import assert from "node:assert/strict";
import { test } from "node:test";
import { repairMissingAcceptance } from "#src/lib/body-repair.js";
import { createHeadRehomePorts } from "#src/lib/head-rehome.js";
import { ensureJudgeableBody } from "#src/lib/plan-pr-emitter.js";
import { acceptanceAuthorTimeCheck } from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const HEAD_REF = "codex/repair";
const TEST_PATH = "test/sweep/flow-own-red-head-identity-gate-failed-on-sha-acceptance-author-gate-failed-on-sha.test.ts";
const IDENTITY = "head-identity-gate";
const ACCEPTANCE = "acceptance-author-gate";
const authorGateModule: string = "#scripts/acceptance-author-gate.mjs";
const identityGateModule: string = "#scripts/head-identity-gate.mjs";
const { evaluateGate } = await import(authorGateModule) as {
  evaluateGate: (input: { body: string; headRefName: string; root: string; trailerResolves: () => boolean }) => { ok: boolean };
};
const { evaluateHeadIdentityGate } = await import(identityGateModule) as {
  evaluateHeadIdentityGate: (input: { headCommitMessage: string; headRef: string; changedPaths: string[] }) => { ok: boolean };
};

let nextPrNumber = 50;

function fixture(otherReds: readonly string[] = [], liveOnlyReds: readonly string[] = [], addedTests = [TEST_PATH]) {
  const now = Date.now();
  const prNumber = nextPrNumber++;
  const prUrl = `https://github.com/acme/repo/pull/${prNumber}`;
  const pull = `/pulls/${prNumber}`;
  let body = "Repairs the sweep.";
  let head = HEAD;
  let message = "fix(sweep): repair routing";
  let createdMessage: string | undefined;
  let acceptanceRun: "old-red" | "queued" | "completed" = "old-red";
  const effects: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const identityVerdict = () => evaluateHeadIdentityGate({ headCommitMessage: message, headRef: HEAD_REF, changedPaths: [TEST_PATH] });
  const acceptanceVerdict = () => evaluateGate({ body, headRefName: HEAD_REF, root: REPO_ROOT, trailerResolves: () => false });
  const redNames = () => [
    ...(identityVerdict().ok ? [] : [IDENTITY]),
    ...(acceptanceRun === "completed" && acceptanceVerdict().ok ? [] : [ACCEPTANCE]),
    ...otherReds,
  ];
  const deps: SweepDeps = {
    runId: "t16493", ledgerPath: "/dev/null/t16493.ndjson", now: () => now,
    readLedger: () => [...rows], appendLine: (_path, row) => { rows.push(row); },
    arm: () => { effects.push("arm"); }, close: () => { effects.push("close"); },
    escalate: () => { effects.push("escalate"); }, dispatchFix: () => { effects.push("fix"); },
    // The no-header cure repairPrMetadata selects, called from its leaf: test/ may gain no new importer of run-task.
    // a-metadata-only-body-red-gets-its-proof-repaired-not-a-question.test.ts covers repairPrMetadata itself.
    repairMetadata: async (_pr, checks) => {
      assert.deepEqual(checks, [ACCEPTANCE]);
      const cure = repairMissingAcceptance(body, { kind: "read", files: addedTests }, undefined, acceptanceAuthorTimeCheck, ensureJudgeableBody);
      assert.ok(cure, "the fixture body has no Acceptance header");
      if (cure.kind === "no-cure") return { repaired: false, noCure: true, reason: cure.reason };
      body = cure.repairedBody;
      effects.push("edit body");
      return { repaired: true, reason: "edited body through the PR REST endpoint" };
    },
    headRehome: createHeadRehomePorts({
      owner: "acme", repo: "repo", requiredChecks: [ACCEPTANCE, ...otherReds, ...liveOnlyReds],
      judgeQuiet: async () => ({ quiet: true, reason: "author handed off" }),
      readJson: args => {
        const path = args.find(arg => arg.startsWith("repos/acme/repo/"));
        if (args[0] === "pr") {
          const red = [...redNames(), ...liveOnlyReds];
          return { headRefOid: head, statusCheckRollup: [IDENTITY, ACCEPTANCE, "ci-gate", ...otherReds, ...liveOnlyReds].map(name => ({
            name, conclusion: acceptanceRun === "queued" && (name === ACCEPTANCE || name === "ci-gate")
              ? "QUEUED" : red.includes(name) || (name === "ci-gate" && red.length > 0) ? "FAILURE" : "SUCCESS",
          })) };
        }
        if (path?.endsWith(pull)) return { state: "open", draft: false, title: "fix(sweep): repair routing",
          body, changed_files: 1, commits: head === HEAD ? 1 : 2, mergeable_state: "blocked",
          head: { sha: head, ref: HEAD_REF, repo: { full_name: "acme/repo" } }, base: { ref: "main" } };
        if (path?.includes(`${pull}/commits?`)) return [(head === HEAD ? [message] : ["fix(sweep): repair routing", message])
          .map(message => ({ commit: { message, committer: { date: new Date(now).toISOString() } }, author: null }))];
        if (path?.includes(`${pull}/files?`)) return [[{ filename: TEST_PATH }]];
        if (path?.endsWith("/protection/required_status_checks")) return { contexts: ["ci-gate"] };
        if (path?.endsWith(`/git/commits/${HEAD}`)) return { sha: HEAD, tree: { sha: "tree" } };
        if (path?.endsWith("/git/commits") && args.includes("POST")) {
          assert.ok(args.includes("parents[]=" + HEAD));
          assert.ok(args.includes("tree=tree"));
          createdMessage = args.find(arg => arg.startsWith("message="))?.slice("message=".length);
          return { sha: NEW_HEAD };
        }
        if (path?.includes("/git/ref/heads/")) return { object: { sha: head } };
        if (path?.includes("/git/refs/heads/") && args.includes("PATCH")) {
          assert.ok(args.includes("force=false"));
          assert.ok(createdMessage);
          message = createdMessage;
          head = NEW_HEAD;
          effects.push("append trailer");
          return { object: { sha: head } };
        }
        throw new Error(`Unexpected GitHub read or write: ${args.join(" ")}`);
      },
    }),
  };
  return {
    effects, rows, identityVerdict, acceptanceVerdict,
    queueAcceptanceRun: () => { acceptanceRun = "queued"; },
    finishAcceptanceRun: () => { acceptanceRun = "completed"; },
    sweep: async () => {
      const reds = redNames();
      const pr: OpenPrView = {
        prNumber, prUrl, headSha: head, headRefName: HEAD_REF, body,
        checksState: reds.length > 0 ? "red" : "green", reviewState: "none",
        unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now).toISOString(),
        redRequiredChecks: reds,
        ciFailures: reds.map((name, index) => ({ name, jobId: String(index + 10), logTail: name })),
      };
      return runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
    },
  };
}

test("W1-T16493: flow-own-red-head-identity-gate-failed-on-sha-acceptance-author-gate-failed-on-sha clears without a person", async () => {
  const target = fixture();
  assert.equal(target.identityVerdict().ok, false);
  assert.equal(target.acceptanceVerdict().ok, false);
  await target.sweep();
  assert.deepEqual(target.effects, ["edit body"]);
  assert.equal(target.acceptanceVerdict().ok, true);
  await target.sweep();
  assert.deepEqual(target.effects, ["edit body"], "the failed attempt is still visible");
  target.queueAcceptanceRun();
  await target.sweep();
  assert.equal(target.rows.findLast(row => row.step === "sweep.disposed")?.disposition, "wait");
  assert.deepEqual(target.effects, ["edit body"]);
  target.finishAcceptanceRun();
  await target.sweep();
  assert.deepEqual(target.effects, ["edit body", "append trailer"]);
  assert.equal(target.identityVerdict().ok, true);
  assert.equal(target.acceptanceVerdict().ok, true);
});

test("W1-T16493: flow-own-red-head-identity-gate-failed-on-sha-acceptance-author-gate-failed-on-sha leaves other blockers held", async () => {
  const target = fixture();
  await target.sweep();
  for (const held of [fixture(["ci"]), fixture([], ["ci"])]) {
    await held.sweep();
    const disposed = held.rows.findLast(row => row.step === "sweep.disposed");
    assert.deepEqual(held.effects, [], JSON.stringify(disposed));
    assert.equal(disposed?.disposition, "blocked-fixable");
    assert.equal(held.identityVerdict().ok, false);
    assert.equal(held.acceptanceVerdict().ok, false);
  }
  const lackingProof = fixture([], [], []);
  await lackingProof.sweep();
  assert.deepEqual(lackingProof.effects, []);
  assert.match(String(lackingProof.rows.findLast(row => row.step === "pr.identity_trailer.refused")?.reason),
    /no proof that misses at base is derivable/);
  assert.deepEqual(target.effects, ["edit body"]);
});
