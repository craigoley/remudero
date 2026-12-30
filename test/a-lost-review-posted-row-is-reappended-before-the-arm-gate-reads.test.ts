import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { armAutoMergeDetailed, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import type { Config } from "#src/lib/config.js";
import { reappendLostReviewPosted, tailSafeAppend } from "#src/cli/commands/review.js";
import { appendLedger, appendLedgerWhole } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { WorkerResult } from "#src/lib/worker.js";
// A namespace import, so this file still LOADS at the merge base (where the helper does not exist)
// and its tests fail there as tests, which is what lets the reviewer see them discriminate.
import * as runTask from "#src/run-task.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T5516. PR #8887's `review.posted` row was lost to a ledger rotation race on 2026-10-03
// (fixed at the source by W1-T5514). The arm gate (W1-T230) reads ONLY the ledger, so a lost row
// failed it closed and a correct review paid for a second review. `runReview` now re-reads the
// ledger for its own row before the gate reads, and re-appends it when it is gone. The gate keeps
// refusing GitHub's commit status as evidence: that surface is mutable (W1-T230, #449).

const HEAD_SHA = "5516aaaabbbbccccddddeeeeffff000011112222";
const PR_URL = "https://github.com/acme/remudero/pull/8887";
const TASK_ID = "W1-T5516";
// A plan-only diff: W1-T205's carve-out arms a structurally capped filing PR, so the run reaches
// the arm gate without executing a proof.
const DIFF = [
  "diff --git a/plan/tasks.d/W1-T5516.yaml b/plan/tasks.d/W1-T5516.yaml",
  "--- a/plan/tasks.d/W1-T5516.yaml",
  "+++ b/plan/tasks.d/W1-T5516.yaml",
  "@@ -1 +1 @@",
  "-status: queued",
  "+status: queued # noted",
].join("\n");

const CRITERION = { claim: "the shard carries its note", proof: "grep: noted plan/tasks.d/W1-T5516.yaml" };
// One line: the shim `echo`es its stdout, and dash's echo would expand a `\n` inside the JSON.
const BODY = `Acceptance: ${CRITERION.claim} — ${CRITERION.proof} matched`;

interface Run {
  ledger: Array<Record<string, unknown>>;
  gateOutcomes: string[];
  armedPrs: string[];
  ghCallsDuringGate: string[];
  said: string[];
}

/** Drives the real `runReview` against a real ledger file. `dropFirstPosted` loses the first
 *  `review.posted` write the way the rotation race did; the injected arm is the REAL W1-T230 gate
 *  (`armAutoMergeDetailed`), reading that same ledger file, with only the GitHub effectors faked. */
async function driveReview(opts: { dropFirstPosted: boolean; runId: string }): Promise<Run> {
  const root = mkdtempSync(join(tmpdir(), "rmd-t5516-"));
  mkdirSync(join(root, "state"), { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const gh = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "headRefOid", stdout: JSON.stringify({ headRefOid: HEAD_SHA }) },
    { when: "pr diff", stdout: DIFF },
    {
      when: "pulls/",
      stdout: JSON.stringify({ number: 8887, html_url: PR_URL, updated_at: "t", body: BODY, state: "open", head: { ref: `run-${TASK_ID}-1`, sha: HEAD_SHA } }),
    },
    // GitHub's status says SUCCESS throughout. The gate must never consult it.
    { when: "/status", stdout: JSON.stringify({ state: "success", statuses: [{ context: "remudero-review", state: "success" }] }) },
  ]);
  const oldPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${oldPath ?? ""}`;
  let dropped = !opts.dropFirstPosted;
  const gateOutcomes: string[] = [];
  const armedPrs: string[] = [];
  const ghCallsDuringGate: string[] = [];
  const said: string[] = [];
  const gate: ArmDeps = {
    headSha: () => HEAD_SHA,
    ledgerLines: () => readLedgerLines(ledgerPath),
    armAuto: (prUrl) => void armedPrs.push(prUrl),
    mergeDirect: () => {
      throw new Error("the fixture never merges directly");
    },
    disableAuto: () => {},
    say: (msg) => void said.push(msg),
  };
  try {
    await runTask.runReview({
      owner: "acme",
      repo: "remudero",
      prUrl: PR_URL,
      task: { id: TASK_ID, acceptance: [CRITERION] },
      report: BODY,
      settingsFile: join(root, "settings.json"),
      config: { claudeBin: "/bin/true", root } as Config,
      log: (step, extra = {}) => {
        if (step === "review.posted" && !dropped) {
          dropped = true;
          return;
        }
        appendLedger(ledgerPath, { run_id: opts.runId, task_id: TASK_ID, step, lane: "review", ...extra });
      },
      say: (msg) => void said.push(msg),
      account: (r: WorkerResult) => r,
      spawnReviewer: false,
      lintPlanForReviewFn: async () => ({ ran: true as const, label: "fixture", checked: 1, violations: [] }),
      disarm: () => "not-armed" as const,
      arm: (prUrl, taskId) => {
        const before = gh.calls().length;
        const result = armAutoMergeDetailed(prUrl, taskId, gate);
        ghCallsDuringGate.push(...gh.calls().slice(before));
        gateOutcomes.push(result.outcome);
        return result.outcome;
      },
      ledgerPath,
      runId: opts.runId,
    });
    return { ledger: readLedgerLines(ledgerPath), gateOutcomes, armedPrs, ghCallsDuringGate, said };
  } finally {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
    rmSync(gh.dir, { recursive: true, force: true });
  }
}

test("a review.posted row lost after the status posts is re-appended before the arm gate reads", async () => {
  const run = await driveReview({ dropFirstPosted: true, runId: "RUN-T5516-LOST" });

  const posted = run.ledger.filter((l) => l.step === "review.posted");
  assert.equal(posted.length, 1, `exactly the re-appended row reached the ledger; ledger: ${JSON.stringify(run.ledger)}`);
  assert.equal(posted[0]?.run_id, "RUN-T5516-LOST");
  assert.equal(posted[0]?.head_sha, HEAD_SHA);
  assert.equal(typeof posted[0]?.review_decision_digest, "string");

  const reappended = run.ledger.filter((l) => l.step === "review.posted_reappended");
  assert.equal(reappended.length, 1, "the re-append is ledgered as review.posted_reappended");
  assert.equal(reappended[0]?.run_id, "RUN-T5516-LOST", "it names the run");
  assert.equal(reappended[0]?.head_sha, HEAD_SHA, "it names the head");
  assert.equal(reappended[0]?.pr_url, PR_URL, "it names the PR");
  assert.equal(reappended[0]?.review_decision_digest, posted[0]?.review_decision_digest);

  // ORDER: both rows precede the gate's own outcome row, so the gate read a ledger that held them.
  const steps = run.ledger.map((l) => l.step);
  assert.ok(steps.indexOf("review.posted_reappended") > 0, "the re-append row is present");
  assert.ok(steps.indexOf("automerge.armed") > steps.indexOf("review.posted_reappended"), `the re-append precedes the arm; steps: ${steps.join(",")}`);

  assert.deepEqual(run.gateOutcomes, ["armed"], "the ledger-only gate found the re-appended row and armed");
  assert.deepEqual(run.armedPrs, [PR_URL]);
});

test("the arm gate never reads GitHub's status — it reads the ledger and nothing else", async () => {
  const run = await driveReview({ dropFirstPosted: true, runId: "RUN-T5516-NOSTATUS" });
  assert.deepEqual(run.ghCallsDuringGate, [], "the gate made no gh call at all, so it cannot have read a commit status");

  // And GitHub's SUCCESS status is no substitute for the ledger row: the same gate over a ledger
  // with no `review.posted` refuses, though the shim would answer `success` to any status read.
  const said: string[] = [];
  const refused = armAutoMergeDetailed(PR_URL, TASK_ID, {
    headSha: () => HEAD_SHA,
    ledgerLines: () => run.ledger.filter((l) => l.step !== "review.posted"),
    armAuto: () => assert.fail("a gate without its ledger row must not arm"),
    mergeDirect: () => assert.fail("a gate without its ledger row must not merge"),
    disableAuto: () => {},
    say: (msg) => void said.push(msg),
  });
  assert.equal(refused.outcome, "ledger-refused");
  assert.match(said.join("\n"), /no ledgered review\.posted verdict found/);
});

test("a review.posted row that is present is not re-appended", async () => {
  const run = await driveReview({ dropFirstPosted: false, runId: "RUN-T5516-PRESENT" });
  assert.equal(run.ledger.filter((l) => l.step === "review.posted").length, 1, "no duplicate row");
  assert.equal(run.ledger.filter((l) => l.step === "review.posted_reappended").length, 0);
  assert.deepEqual(run.gateOutcomes, ["armed"]);
});

const ROW = { state: "success", head_sha: HEAD_SHA, review_decision_digest: "sha256:mine" };

function recheck(lines: Array<Record<string, unknown>> | Error) {
  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const said: string[] = [];
  const outcome = runTask.reappendLostReviewPosted(
    {
      ledgerPath: "/nonexistent/ledger.ndjson",
      runId: "RUN-A",
      headSha: HEAD_SHA,
      decisionDigest: "sha256:mine",
      prUrl: PR_URL,
      row: ROW,
      log: (step, extra) => void logged.push({ step, extra }),
      say: (msg) => void said.push(msg),
    },
    () => {
      if (lines instanceof Error) throw lines;
      return lines;
    },
  );
  return { outcome, logged, said };
}

test("only THIS run's row at THIS head and decision counts as present", () => {
  const other = [
    { step: "review.posted", run_id: "RUN-B", head_sha: HEAD_SHA, review_decision_digest: "sha256:mine" },
    { step: "review.posted", run_id: "RUN-A", head_sha: "0".repeat(40), review_decision_digest: "sha256:mine" },
    { step: "review.posted", run_id: "RUN-A", head_sha: HEAD_SHA, review_decision_digest: "sha256:other" },
    { step: "review.post_refused", run_id: "RUN-A", head_sha: HEAD_SHA, review_decision_digest: "sha256:mine" },
  ];
  const missing = recheck(other);
  assert.equal(missing.outcome, "reappended");
  assert.deepEqual(missing.logged.map((l) => l.step), ["review.posted", "review.posted_reappended"]);
  assert.deepEqual(missing.logged[0]?.extra, ROW, "the SAME row is appended again");

  const present = recheck([...other, { step: "review.posted", run_id: "RUN-A", head_sha: HEAD_SHA, review_decision_digest: "sha256:mine" }]);
  assert.equal(present.outcome, "present");
  assert.deepEqual(present.logged, []);
});

test("a re-read that fails appends nothing and names its cause — the gate decides as before", () => {
  const failed = recheck(new Error("EISDIR: illegal operation on a directory"));
  assert.equal(failed.outcome, "unreadable", "a failed re-read is its own outcome, never 'present'");
  assert.deepEqual(failed.logged, [], "nothing is appended on a re-read failure");
  assert.match(failed.said.join("\n"), /EISDIR/, "the cause is carried, not erased");
});

/** A private ledger holding one complete row, and a `log` whose writes go through the real appendLedger with a writer
 *  that lands HALF of the first row and then fails with ENOSPC. */
function enospcFixture() {
  const root = mkdtempSync(join(tmpdir(), "rmd-t15940-"));
  const ledgerPath = join(root, "ledger.ndjson");
  writeFileSync(ledgerPath, `${JSON.stringify({ step: "earlier", run_id: "RUN-A" })}\n`);
  const log = (step: string, extra: Record<string, unknown> = {}) =>
    appendLedger(ledgerPath, { run_id: "RUN-A", task_id: TASK_ID, step, ...extra }, {
      writeSync: (fd, buffer, offset, length) => {
        writeSync(fd, buffer, offset, Math.floor(length / 2));
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      },
    });
  return { root, ledgerPath, log };
}

test("W1-T15940 criterion 1: a partial ENOSPC during review re-append restores the ledger tail and reports failure", () => {
  const { root, ledgerPath, log } = enospcFixture();
  try {
    const original = readFileSync(ledgerPath);
    const said: string[] = [];
    const outcome = reappendLostReviewPosted(
      { ledgerPath, runId: "RUN-A", headSha: HEAD_SHA, decisionDigest: "sha256:mine", prUrl: PR_URL, row: ROW, log, say: (m) => void said.push(m) },
      () => [],
    );
    assert.equal(outcome, "append_failed", "a failed write is not reported as a re-append");
    assert.ok(readFileSync(ledgerPath).equals(original), "the exact original ledger bytes are back, no torn tail");
    assert.match(said.join("\n"), /ENOSPC.*restored.*fails closed/s);
    // A real partial write really happened: without the restore the tail is torn.
    const torn = enospcFixture();
    try {
      assert.throws(() => torn.log("review.posted", ROW), /ENOSPC/);
      assert.ok(readFileSync(torn.ledgerPath).length > readFileSync(ledgerPath).length, "the fixture leaves partial bytes behind");
    } finally {
      rmSync(torn.root, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T19580 criterion 1: a short review verdict append is reported as failed and restores the ledger tail", async (t) => {
  for (const shortStep of ["review.posted", "review.posted_reappended"]) {
    await t.test(shortStep, (scope) => {
      const { dir } = ownedFixtureDir(scope, "short-review-append");
      const ledgerPath = join(dir, "ledger.ndjson");
      appendLedger(ledgerPath, { run_id: "RUN-A", task_id: TASK_ID, step: "earlier" });
      const original = readFileSync(ledgerPath);
      const steps: string[] = [];
      const said: string[] = [];
      const outcome = reappendLostReviewPosted({
        ledgerPath, runId: "RUN-A", headSha: HEAD_SHA, decisionDigest: "sha256:mine", prUrl: PR_URL, row: ROW,
        log: (step, extra = {}) => {
          steps.push(step);
          return appendLedgerWhole(ledgerPath, { run_id: "RUN-A", task_id: TASK_ID, step, ...extra }, {
            writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, step === shortStep ? Math.floor(length / 2) : length),
          });
        },
        say: (msg) => void said.push(msg),
      });

      assert.equal(outcome, "append_failed");
      assert.deepEqual(readFileSync(ledgerPath), original);
      assert.deepEqual(steps, shortStep === "review.posted" ? [shortStep] : ["review.posted", shortStep]);
      assert.match(said.join("\n"), /short write.*tail was restored/);
    });
  }
});

test("W1-T15940 criterion 1: the restore reports a replaced ledger, a failing truncate and a first-ever ledger", () => {
  const { root, ledgerPath } = enospcFixture();
  try {
    const shrunk = tailSafeAppend(ledgerPath, () => {
      writeFileSync(ledgerPath, "x");
      throw new Error("boom");
    });
    assert.deepEqual(shrunk, { ok: false, error: "boom; the ledger was replaced, so the tail was not restored", restored: false });

    writeFileSync(ledgerPath, "head\n");
    const stuck = tailSafeAppend(ledgerPath, () => {
      writeFileSync(ledgerPath, "head\npartial");
      throw new Error("boom");
    }, () => {
      throw new Error("EROFS");
    });
    assert.equal(stuck.ok, false);
    assert.equal(stuck.ok === false && stuck.restored, false);
    assert.match(stuck.ok === false ? stuck.error : "", /boom; restoring the ledger tail failed: EROFS/);

    const fresh = join(root, "fresh.ndjson");
    const first = tailSafeAppend(fresh, () => {
      writeFileSync(fresh, "partial");
      throw new Error("boom");
    });
    assert.deepEqual(first, { ok: false, error: "boom", restored: true });
    assert.throws(() => readFileSync(fresh), /ENOENT/, "a ledger that did not exist is not left behind");

    assert.deepEqual(tailSafeAppend(fresh, () => writeFileSync(fresh, "ok\n")), { ok: true });
    const unstatable = tailSafeAppend(join(fresh, "nested"), () => assert.fail("never written"));
    assert.equal(unstatable.ok, false);
    assert.match(unstatable.ok === false ? unstatable.error : "", /could not stat the ledger/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15940 criterion 2: a present review.posted row is not duplicated by the tail-safe re-append", () => {
  const { root, ledgerPath, log } = enospcFixture();
  try {
    const outcome = reappendLostReviewPosted(
      { ledgerPath, runId: "RUN-A", headSha: HEAD_SHA, decisionDigest: "sha256:mine", prUrl: PR_URL, row: ROW, log, say: () => {} },
      () => [{ step: "review.posted", run_id: "RUN-A", head_sha: HEAD_SHA, review_decision_digest: "sha256:mine" }],
      () => assert.fail("a present row is never re-appended"),
    );
    assert.equal(outcome, "present");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15940 criterion 3: an unreadable ledger never invokes the tail-safe re-append writer", () => {
  const outcome = reappendLostReviewPosted(
    { ledgerPath: "/nonexistent/ledger.ndjson", runId: "RUN-A", headSha: HEAD_SHA, decisionDigest: "sha256:mine", prUrl: PR_URL,
      row: ROW, log: () => assert.fail("nothing is logged"), say: () => {} },
    () => {
      throw new Error("EISDIR");
    },
    () => assert.fail("an unreadable ledger never reaches the writer"),
  );
  assert.equal(outcome, "unreadable");
});
