import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { stringify } from "yaml";

import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { machineShardFilingRefusal } from "#src/lib/machine-filing.js";
import { PARKED_PR_REMEDY_STEP, takeParkedPrRemedy, type ParkedPrContext, type ParkedPrDecision, type ParkedPrHost,
  type ParkedPrSubject } from "#src/lib/parked-pr-remedy.js";
import { parseTasksFromYaml, type Task } from "#src/lib/plan.js";
import { machineAuthorVerifyViolation, taskRulingPin } from "#src/lib/task-linter.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PARENT = "W1-T10792";
const HELD = "W1-T14205";
const DEPENDENCY = "W1-T10000";
const REL = `plan/tasks.d/${PARENT}-fixture.yaml`;
const CLOCK = "2026-12-17T11:00:00.000Z";
const PR_URL = "https://github.com/craigoley/remudero/pull/12345";
const FILE = "src/lib/fix-lane-gardener.ts";
const ACCEPTANCE = [
  { claim: "The prior verdict is reported", proof: `grep: prior verdict in ${FILE}` },
  { claim: "The finding names the cause", proof: `grep: names the cause in ${FILE}` },
];
const PR: ParkedPrSubject = { prNumber: 12345, prUrl: PR_URL, headSha: "a".repeat(40), taskId: PARENT,
  unmetCriteria: [{ ...ACCEPTANCE[0]!, reason: "needs a design answer" }] };
const CLOSE: ParkedPrDecision = { remedy: "close-and-rebuild", reason: "the stall remedies were tried",
  inputCriteria: [{ ...ACCEPTANCE[0]!, needsInput: true, ladderSpent: true }] };
const SPLIT: ParkedPrDecision = { ...CLOSE, remedy: "split-follow-up" };
const TARGET = { owner: "craigoley", repo: "remudero", checkoutDir: REPO_ROOT };

function taskFile(overrides: Partial<Task> = {}): string {
  return stringify([{ id: PARENT, title: "Report the prior verdict", repo: "remudero", type: "implement", verify: "auto",
    risk: "low", status: "queued", attempts: 0, depends_on: [], files: [FILE], origin: "fix-lane:same-red-set",
    acceptance: ACCEPTANCE, rationale: "Keep the prior verdict.\n", ...overrides }], { lineWidth: 0 });
}

function judgedParent(overrides: Partial<Task> = {}): string {
  const fields = { author_class: "machine" as const, ...overrides };
  const [parent] = parseTasksFromYaml(taskFile(fields), REL);
  return taskFile({ ...fields, risk_ruling: { action: "proceed", verdict: "low", confidence: 0.8,
    reasons: ["The change has narrow scope"], judged_at: CLOCK, pin: taskRulingPin(parent!) } });
}

function fixture(parent: string | undefined, dependency?: string) {
  const rows: Record<string, unknown>[] = [];
  const reserved: string[] = [];
  const landed: TaskFileInput[][] = [];
  const host: ParkedPrHost = {
    planFilingTarget: TARGET,
    readTaskShard: async (id) => {
      const text = id === PARENT ? parent : id === DEPENDENCY ? dependency : undefined;
      return text === undefined ? { outcome: "refused", reason: "task-absent" }
        : { outcome: "read", target: TARGET, shard: { relPath: id === PARENT ? REL : `plan/tasks.d/${id}-dependency.yaml`, text } };
    },
    reserveTaskId: () => { reserved.push(HELD); return HELD; },
    landTaskFiles: async (files) => { landed.push([...files]); return {}; },
    closePr: async () => {},
  };
  const ctx: ParkedPrContext = { runId: "t14204", ledgerTaskId: PARENT, nowIso: CLOCK, cause: "needs-design",
    text: "Which store should own the outcome?", append: row => { rows.push(row); } };
  return { host, ctx, rows, reserved, landed };
}

test("W1-T14204 criterion 1: the rebuild and follow-up drop the parent ruling before landing", async () => {
  // An explicitly held follow-up can pass admission once its parent is merged. The parent is a recognized machine proposal.
  const cleanup = "deploy/rmd-host-cleanup.sh";
  const text = judgedParent({ origin: "host-resource:cleanup", status: "merged", files: [cleanup], dispatch_hold: true,
    acceptance: ACCEPTANCE.map(c => ({ ...c, proof: c.proof.replace(FILE, cleanup) })) });
  const [original] = parseTasksFromYaml(text, REL);
  assert.equal(original!.risk_ruling!.pin, taskRulingPin(original!));
  assert.equal(machineAuthorVerifyViolation(original!), undefined);
  assert.equal(machineShardFilingRefusal(text, REL, { pathExists: path => path === cleanup }), undefined);
  for (const decision of [CLOSE, SPLIT]) {
    const w = fixture(text);
    const result = await takeParkedPrRemedy(PR, decision, [], w.host, w.ctx);
    assert.equal(result.heldTaskId, HELD, result.reason);
    const heldFile = w.landed[0]!.find(file => file.newFile === true)!;
    const [held] = parseTasksFromYaml(heldFile.content, heldFile.relPath);
    assert.equal(held!.author_class, "machine");
    assert.equal(held!.risk_ruling, undefined);
    assert.equal(held!.verify, "human");
    assert.equal(machineAuthorVerifyViolation(held!), undefined);
    if (decision === SPLIT) {
      const [parent] = parseTasksFromYaml(w.landed[0]!.find(file => file.relPath === REL)!.content, REL);
      assert.equal(parent!.id, original!.id);
      assert.equal(parent!.title, original!.title);
      assert.equal(parent!.risk_ruling, undefined, "moving a criterion also changes the parent's pin");
      assert.equal(parent!.verify, "human");
    }
  }
});

test("W1-T14204 criterion 2: a refused draft records every blocking check before reserving or landing", async () => {
  // W1-T16843 raises a held draft that spans several concerns to risk:high, so sizing no longer refuses the rebuild
  // itself. The rebuild still blocks on a declared path that exists nowhere; the split rewrites a parent still queued
  // at risk:low across two concerns, which blocks on sizing as well as admission. W1-T17792: the parent's new dependency
  // on its child no longer blocks it, so the split names the missing path too.
  const missing = "src/lib/fix-lane-gardener-outcome-store.ts";
  for (const [decision, text, checks, cause] of [
    [CLOSE, judgedParent({ status: "merged", files: [FILE, missing] }), ["machine-filing-admission"],
      /exist in neither the checkout nor the base tree: src\/lib\/fix-lane-gardener-outcome-store\.ts/],
    [SPLIT, judgedParent({ files: [FILE, missing] }),
      ["machine-filing-admission", "sizing"], /spans 2 distinct subsystems/],
  ] as const) {
    const w = fixture(text);
    const result = await takeParkedPrRemedy(PR, decision, [], w.host, w.ctx);
    assert.equal(result.unchanged, true, result.reason);
    assert.deepEqual(w.reserved, []);
    assert.deepEqual(w.landed, []);
    assert.equal(w.rows.length, 1);
    const [row] = w.rows;
    assert.equal(row!.step, PARKED_PR_REMEDY_STEP);
    assert.equal(row!.outcome, "refused");
    assert.deepEqual(row!.refusal_checks, checks);
    assert.match(String(row!.reason), cause);
    assert.match(String(row!.input_digest), /^[\da-f]{64}$/);

    assert.equal((await takeParkedPrRemedy(PR, decision, w.rows, w.host, w.ctx)).unchanged, true);
    assert.equal(w.rows.length, 1, "the matching digest spends this remedy on the next pass");
  }
});

test("W1-T14204 criterion 3: admitted clean drafts reserve once and land the original bytes", async () => {
  const legacy = taskFile();
  const unruled = taskFile({ author_class: "machine", verify: "human", dispatch_hold: true, depends_on: [DEPENDENCY] });
  const merged = taskFile({ id: DEPENDENCY, status: "merged" });
  const planPr = { ...PR, taskId: undefined, isPlanFiling: true, planFiles: [REL] };
  // SHA-256 of each complete landing payload captured at 8fe8c22b99 with the same fixtures and clock.
  const cases = [
    [CLOSE, PR, legacy, undefined, "3e153f111b9607378f341e7b6ad0c0ec0c7fddbfc1e2a27a6715fd13535a08b0"],
    [SPLIT, PR, legacy, undefined, "c670bcd6639bc30aa2eb74eedf01b747c1d5fefb52a3cb3da95aa5389e8a0bcb"],
    [CLOSE, PR, unruled, merged, "da2720226dda781351efea50a387b2b2bd4a3edf9e14ede58df1af5bedb178da"],
    [CLOSE, planPr, undefined, undefined, "d117394ed75a1ad8f3124f7ab46fe72d63e6471c36482012b93e4776dffcb977"],
  ] as const;
  for (const [decision, pr, parent, dependency, expected] of cases) {
    const w = fixture(parent, dependency);
    const result = await takeParkedPrRemedy(pr, decision, [], w.host, w.ctx);
    assert.equal(result.heldTaskId, HELD, result.reason);
    assert.deepEqual(w.reserved, [HELD]);
    assert.equal(w.landed.length, 1);
    const digest = createHash("sha256").update(JSON.stringify(w.landed[0])).digest("hex");
    assert.equal(digest, expected);
  }
});

test("an unreadable dependency leaves the same draft eligible to retry", async () => {
  const parent = taskFile({ author_class: "machine", verify: "human", dispatch_hold: true, depends_on: [DEPENDENCY] });
  const w = fixture(parent, taskFile({ id: DEPENDENCY, status: "merged" }));
  const read = w.host.readTaskShard;
  const unavailable = "the dependency's catalog is unreadable";
  w.host.readTaskShard = async id => id === DEPENDENCY ? { outcome: "refused", reason: unavailable } : read(id);
  const stalled = await takeParkedPrRemedy(PR, CLOSE, w.rows, w.host, w.ctx);
  assert.equal(stalled.error, unavailable);
  assert.equal(w.rows[0]!.refusal_checks, undefined);
  assert.deepEqual(w.reserved, []);

  w.host.readTaskShard = read;
  const retried = await takeParkedPrRemedy(PR, CLOSE, w.rows, w.host, w.ctx);
  assert.equal(retried.heldTaskId, HELD, retried.reason);
  assert.deepEqual(w.reserved, [HELD]);
  assert.equal(w.landed.length, 1);
});
