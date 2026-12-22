import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { renderMachineShard } from "#src/lib/machine-filing.js";
import {
  readOperatorReleaseRecords, readScopeVoidedApprovals, recordOperatorRelease, recordScopeVoidedApproval, runMachineFilingJudge, SCOPE_VOIDED_APPROVALS_FILE,
} from "#src/lib/machine-filing-judge.js";
import { runnableCandidates } from "#src/lib/drain.js";
import { loadPlan, type Task } from "#src/lib/plan.js";
import { requestOpsScopeAmendment } from "#src/lib/proof-amendment.js";
import type { RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const ID = "W1-T9918";
const CLOCK = fixedClock(Date.parse("2026-12-22T10:00:00Z"));
const LOW: RiskJudgeVerdict = { verdict: "low", confidence: 1, reasons: ["low"] };
const HIGH: RiskJudgeVerdict = { verdict: "high", confidence: 1, reasons: ["it deletes data"] };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}voided-approval-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan/tasks.d"), { recursive: true });
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  const rel = `plan/tasks.d/${ID}.yaml`;
  const path = join(root, rel);
  const rendered = renderMachineShard({ taskId: ID, title: "record the bounded remedy", origin: "flow-blocker:fixture",
    files: ["docs/remedy.md"], acceptance: [{ claim: "remedy recorded", proof: "grep: remedy in docs/remedy.md" }],
    invariants: { none: "the fixture records one remedy in a docs file and changes no existing behaviour" } });
  assert.equal(rendered.refused, undefined);
  writeFileSync(path, rendered.text!);
  const plan = () => loadPlan(join(root, "plan/tasks.yaml"));
  const task = () => plan().byId.get(ID)!;
  const rows: Array<Record<string, unknown>> = [];
  let calls = 0;
  const judge = (verdict = LOW) => runMachineFilingJudge({ stateDir, plan, writeRoot: root,
    operatorReleases: () => readOperatorReleaseRecords(stateDir), releaseLedgerLines: () => [],
    riskJudge: async () => { calls++; return verdict; }, isMerged: () => false, stageProposal: () => {}, clock: CLOCK,
    log: (step, extra = {}) => rows.push({ step, ...extra }) });
  const approve = async () => {
    recordOperatorRelease(stateDir, task(), CLOCK.iso());
    assert.deepEqual((await judge()).proceeded, [ID]);
    assert.equal(task().risk_ruling?.verdict, "operator");
    assert.equal(calls, 0, "an approval needs no model");
  };
  /** The fleet's own writer widens the record's files, as a fix round does. */
  const amend = async (file: string, recorded: (before: Task, after: Task, url: string) => void =
    (before, after, url) => { recordScopeVoidedApproval(stateDir, before, after, url); }) => {
    const outcome = await requestOpsScopeAmendment({ taskId: ID, prNumber: 42, prUrl: "https://github.com/acme/core/pull/42", headSha: "a".repeat(40),
      paths: [file], changedPaths: [file], trailerTaskId: ID, headRef: `run-${ID}-1` }, `tasks.d/${ID}.yaml`, {
      lookupIdentity: () => undefined, recordIdentity: () => {},
      destination: () => ({ outcome: "named", kinds: ["task"], owner: "acme", repo: "ops", checkoutDir: root }),
      readRecord: async () => ({ path: rel, text: readFileSync(path, "utf8"), pin: "b".repeat(40) }),
      land: async (_at, input) => {
        writeFileSync(path, input.content);
        return { landed: [rel], prUrl: "https://github.com/acme/ops/pull/17", waiting: [], refused: [], setAside: [], pushed: true };
      },
      amended: recorded,
    });
    assert.equal(outcome.kind, "created", JSON.stringify(outcome));
    assert.equal(task().verify, "human");
    assert.equal(task().risk_ruling, undefined);
  };
  const voided = () => rows.filter((row) => row.step === "machine_judge.approval_voided");
  const edit = (change: (text: string) => string) => writeFileSync(path, change(readFileSync(path, "utf8")));
  return { stateDir, plan, task, judge, approve, amend, edit, voided, calls: () => calls };
}

test("a machine task whose approval only the fleet's scope amendment voided is judged afresh", async (t) => {
  const f = fixture(t);
  await f.approve();
  await f.amend("docs/second.md");
  assert.deepEqual((await f.judge()).proceeded, [ID]);
  assert.equal(f.calls(), 1, "the judge itself ruled");
  assert.equal(f.task().verify, "auto");
  assert.equal(f.task().risk_ruling?.verdict, "low");
  assert.equal(f.task().risk_ruling?.operator_release_pin, undefined, "the old approval is never carried into the new ruling");
  assert.doesNotMatch(JSON.stringify(f.task().risk_ruling), /operator|approve/);
  const [row] = f.voided();
  const entry = readScopeVoidedApprovals(f.stateDir).get(ID)!;
  assert.deepEqual([row!.task_id, row!.voided_pin, row!.amendment_url], [ID, entry.voided_pin, "https://github.com/acme/ops/pull/17"]);
  assert.notEqual(entry.voided_pin, entry.amended_pin);
  await f.judge();
  assert.deepEqual(runnableCandidates(f.plan(), () => false, 1).map((task) => task.id), [ID], "the released task can start");
  assert.equal(f.voided().length, 1, "one row per re-judged task");
});

test("a second fleet amendment before the judge rules still returns the task to the judge", async (t) => {
  const f = fixture(t);
  await f.approve();
  await f.amend("docs/second.md");
  const first = readScopeVoidedApprovals(f.stateDir).get(ID)!;
  await f.amend("docs/third.md");
  assert.equal(readScopeVoidedApprovals(f.stateDir).get(ID)!.voided_pin, first.voided_pin);
  assert.deepEqual((await f.judge()).proceeded, [ID]);
});

test("the judge's own limits still park a re-judged task for the operator", async (t) => {
  const f = fixture(t);
  await f.approve();
  await f.amend("docs/second.md");
  assert.deepEqual((await f.judge(HIGH)).proceeded, []);
  assert.equal(f.task().verify, "human");
  assert.equal(f.task().risk_ruling?.action, "escalate");
});

test("the approval hold stays when anything but the fleet's own amendment changed the task", async (t) => {
  // A person edits the amended record.
  const edited = fixture(t);
  await edited.approve();
  await edited.amend("docs/second.md");
  edited.edit((text) => text.replace("record the bounded remedy", "record a wider remedy"));
  // A person edits the approved record, and the fleet amends that.
  const before = fixture(t);
  await before.approve();
  before.edit((text) => text.replace("record the bounded remedy", "record a wider remedy"));
  await before.amend("docs/second.md");
  // The amendment left no record of itself: every hold older than this change.
  const unrecorded = fixture(t);
  await unrecorded.approve();
  await unrecorded.amend("docs/second.md", () => {});
  for (const f of [edited, before, unrecorded]) {
    assert.deepEqual((await f.judge()).proceeded, []);
    assert.equal(f.calls(), 0);
    assert.equal(f.task().verify, "human");
    assert.deepEqual(f.voided(), []);
  }
});

test("only a machine record with a live approval is recorded, and damaged state is refused", async (t) => {
  const f = fixture(t);
  await f.approve();
  const before = f.task();
  const after: Task = { ...before, verify: "human", risk_ruling: undefined, files: [...before.files!, "docs/second.md"] };
  const url = "https://github.com/acme/ops/pull/17";
  assert.equal(recordScopeVoidedApproval(f.stateDir, before, { ...after, author_class: undefined }, url), false);
  assert.equal(recordScopeVoidedApproval(f.stateDir, before, { ...after, files: ["DECISIONS.md"] }, url), false, "a ruling-shaped record stays the operator's");
  assert.equal(recordScopeVoidedApproval(f.stateDir, { ...before, risk_ruling: undefined }, after, url), false);
  assert.equal(readScopeVoidedApprovals(f.stateDir).size, 0);
  assert.equal(recordScopeVoidedApproval(f.stateDir, before, after, url), true);
  for (const text of ['{"approvals":[]}', '{"approvals":{"W1-T1":{"voided_pin":1}}}', "null", "{"]) {
    writeFileSync(join(f.stateDir, SCOPE_VOIDED_APPROVALS_FILE), text);
    assert.throws(() => readScopeVoidedApprovals(f.stateDir));
  }
});
