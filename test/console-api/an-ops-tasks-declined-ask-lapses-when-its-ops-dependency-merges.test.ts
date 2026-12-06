import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { updateProposalRegistry } from "#src/lib/inbox.js";
import { writeVerdictReceipts } from "#src/lib/inbox-verdict-receipts.js";
import { MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { planTaskLanded } from "#src/lib/measurement-cadence.js";
import { buildInboxVerbActions, classifyAllProposalsMemo, classifyAllProposalsSliced, projectInboxPlan,
  type PanelGraphDeps } from "#src/lib/panel-graph.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { readMergeCreditedTaskIds } from "#src/lib/status.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { currentDeclineState, proposalFromJudgedShard } from "#src/lib/verify-human-judge.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const PUBLIC = "W1-T1", ASK = "W1-T9", DEP = "W1-T8", OTHER_DEP = "W1-T7";
const task = (id: string, depends_on: string[] = []): Task => ({ id, title: `Task ${id}`, repo: "remudero",
  depends_on, type: "implement", risk: "medium", verify: "human", status: "queued", attempts: 0 });
const plan = (...tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map(t => [t.id, t])) });
const recorded = (id: string, deps: boolean) => `${id}:deps=${deps ? 1 : 0}:cited=0`;
const proposal = (id: string, depsAllMerged: boolean) => proposalFromJudgedShard({ id, title: id, rationale: "",
  acceptance: [], ageDays: 1, depsAllMerged, citedInSrc: false }, { decision: "needs_operator", reason: "operator decision" });

function fixture(t: TestContext, { publicTask = false, dependencies = [DEP], wired = true, ok = true } = {}) {
  const root = makeTempDir("rmd-ops-decline-lapse");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const own = task(ASK, dependencies);
  const publicPlan = publicTask ? plan(task(PUBLIC), own, task(DEP)) : plan(task(PUBLIC));
  const combined = plan(...publicPlan.tasks, ...(!publicTask ? [own, task(DEP), task(OTHER_DEP)] : []));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  updateProposalRegistry(join(root, "state", "inbox-proposals.json"), () => [proposal(ASK, false)]);
  fs.writeFileSync(ledgerPath, "");
  const reads = { catalog: 0 };
  const deps: PanelGraphDeps = { root, inboxRoot: root, ledgerPath, planPath: join(root, "plan", "tasks.yaml"),
    statusGithub: fakeGitHub(), github: { prView: () => null },
    ratify: { approve: () => undefined, reframe: () => undefined }, inboxMainSha: () => "a".repeat(40),
    readPlanSnapshot: () => publicPlan,
    ...(wired ? { inboxReferentPlan: () => { reads.catalog++; return ok ? combined : undefined; } } : {}),
    readInboxCatalog: async () => { reads.catalog++; throw new Error("verdict verbs must not read the catalog"); },
  };
  const row = (entry: Record<string, unknown>) => fs.appendFileSync(ledgerPath, JSON.stringify(entry) + "\n");
  const credit = (id: string) => row({ ts: new Date().toISOString(), run_id: `MERGE-${id}`, step: "verdict", verdict: "merged", task_id: id });
  const decline = (depsMerged: boolean) => {
    updateProposalRegistry(join(root, "state", "inbox-proposals.json"), () => [proposal(ASK, depsMerged)]);
    const receipt = { ts: new Date(Date.now() - 1000).toISOString(), run_id: "PANEL-decline", task_id: `verify-human:${ASK}`,
      step: "panel.proposal_declined", reason: "not now", observed_state: recorded(ASK, depsMerged) };
    row(receipt);
    // The slow lane retains the decline independently of which ledger file holds it.
    writeVerdictReceipts(join(root, "state"), [receipt], [receipt.task_id]);
  };
  const rotate = () => {
    for (let i = 0; i < MAX_RETAINED_LINES_PER_STEP; i++) credit(`W1-T${1000 + i}`);
    const result = rotateLedger(ledgerPath, { ceilingBytes: 1, smoothingWindowMs: 0 });
    assert.equal(result.rotated, true);
    assert.ok(result.archivePath);
    const live = fs.readFileSync(ledgerPath, "utf8");
    assert.ok(!live.includes(`"task_id":"${DEP}"`), "rotateLedger evicted the dependency's only credit");
    assert.ok(gunzipSync(fs.readFileSync(result.archivePath)).toString().includes(`"task_id":"${DEP}"`), "the archive holds the credit");
    return result.archivePath;
  };
  return { root, deps, publicPlan, combined, own, reads, ledgerPath, row, credit, decline, rotate };
}

const readers = {
  memo: (deps: PanelGraphDeps, p: Plan) => classifyAllProposalsMemo(deps, () => p),
  sliced: (deps: PanelGraphDeps, p: Plan) => classifyAllProposalsSliced(deps, () => p),
};
const answer = (result: Awaited<ReturnType<typeof classifyAllProposalsSliced>>) => {
  const found = result.classifications.find(c => c.proposalId === `verify-human:${ASK}`);
  assert.ok(found);
  return found as typeof found & { reopenedBecause?: string };
};

test("W1-T15232 criterion 1: both Inbox passes reopen only after every unnamed ops dependency lands", async t => {
  for (const [name, read] of Object.entries(readers)) await t.test(name, async t => {
    const w = fixture(t, { dependencies: [DEP, OTHER_DEP] });
    w.decline(false);
    const held = await read(w.deps, w.publicPlan);
    assert.equal(answer(held).state, "declined");
    w.credit(DEP);
    assert.equal(answer(await read(w.deps, w.publicPlan)).state, "declined", "one dependency remains unmerged");
    w.credit(OTHER_DEP);
    const reopened = await read(w.deps, w.publicPlan);
    assert.notEqual(answer(reopened).state, "declined");
    assert.match(answer(reopened).reopenedBecause!, new RegExp(`${DEP} and ${OTHER_DEP} have merged since you declined`));
    assert.notStrictEqual(reopened, held, "an unnamed dependency's credit invalidates the memo");
    const projected = projectInboxPlan(w.deps, w.publicPlan, undefined, () => reopened.proposals);
    assert.deepEqual(projected.askPlan.tasks.map(t => t.id), [PUBLIC, ASK]);
    assert.deepEqual([...projected.askProjection.keys()], [PUBLIC, ASK]);
    assert.deepEqual([...reopened.projection.keys()], [PUBLIC]);
  });
});

test("W1-T15232 criterion 1: an ops dependency credited only in a real rotated archive reopens both Inbox passes", async t => {
  for (const [name, read] of Object.entries(readers)) await t.test(name, async t => {
    const w = fixture(t);
    w.decline(false);
    const held = await read(w.deps, w.publicPlan);
    w.credit(DEP);
    w.rotate();
    const reopened = answer(await read(w.deps, w.publicPlan));
    assert.equal(answer(held).state, "declined");
    assert.notEqual(reopened.state, "declined");
    assert.match(reopened.reopenedBecause!, new RegExp(`${DEP} have merged since you declined`));
  });
});

test("W1-T15232 criterion 2: unchanged judge dependency flags hold across rotation, unknown dependencies and unavailable catalogs", async t => {
  for (const [name, read] of Object.entries(readers)) for (const variant of ["rotated", "unknown", "unwired", "unreadable", "unmerged"]) {
    await t.test(`${name}: ${variant}`, async t => {
      const w = fixture(t, { dependencies: variant === "unknown" ? ["W1-T404"] : [DEP],
        wired: variant !== "unwired", ok: variant !== "unreadable" });
      const wasMerged = ["rotated", "unwired", "unreadable"].includes(variant);
      if (wasMerged) w.credit(DEP);
      w.decline(wasMerged);
      const before = await read(w.deps, w.publicPlan);
      if (wasMerged) w.rotate();
      const credited = readMergeCreditedTaskIds(w.ledgerPath, { candidates: w.own.depends_on }).credited;
      const judgeFlag = w.own.depends_on.every(id => planTaskLanded(w.combined.byId.get(id), credited));
      assert.equal(judgeFlag, wasMerged, "the verify-human judge reads the same flag as the decline recorded");
      assert.equal(currentDeclineState(recorded(ASK, wasMerged), judgeFlag), recorded(ASK, wasMerged));
      for (const result of [before, await read(w.deps, w.publicPlan)]) {
        assert.equal(answer(result).state, "declined");
        assert.equal(answer(result).reopenedBecause, undefined);
      }
    });
  }
});

test("W1-T15232 criterion 3: public-task-decline-lapse-unchanged uses the public projection alone", async t => {
  for (const [name, read] of Object.entries(readers)) for (const wasMerged of [false, true]) for (const projectedMerged of [false, true]) {
    await t.test(`${name}: deps=${+wasMerged}, projection=${+projectedMerged}`, async t => {
      const w = fixture(t, { publicTask: true });
      w.decline(wasMerged);
      w.credit(DEP);
      if (projectedMerged) w.row({ ts: new Date().toISOString(), task_id: DEP, step: "manual.completed", actor: "operator" });
      const pass = await read(w.deps, w.publicPlan);
      assert.equal(pass.projection.get(DEP)?.merged, projectedMerged, "positive and negative projection controls");
      const result = answer(pass);
      assert.equal(result.state === "declined", wasMerged === projectedMerged);
      assert.equal(typeof result.reopenedBecause === "string", wasMerged !== projectedMerged);
      assert.equal(w.reads.catalog, 0);
    });
  }
  const w = fixture(t, { publicTask: true });
  w.decline(false);
  w.credit(DEP);
  w.rotate();
  const result = answer(classifyAllProposalsMemo(w.deps, () => w.publicPlan));
  assert.equal(result.state, "declined", "public lapse keeps using its projection, even when archives credit the dependency");
});

test("W1-T15232 criterion 3: decline and restore record the summary state without catalog or ledger archive reads", async t => {
  const w = fixture(t, { wired: false });
  w.credit(DEP);
  const archive = w.rotate();
  updateProposalRegistry(join(w.root, "state", "inbox-proposals.json"), () => [proposal(ASK, true)]);
  const readFile = fs.readFileSync;
  let archiveReads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === archive) archiveReads++;
    return readFile(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const kind of ["decline", "restore"] as const) {
    let status = 0;
    await buildInboxVerbActions(w.deps)[kind]({ proposalId: `verify-human:${ASK}`, reason: "operator decision" },
      { origin: "fixture" }, code => { status = code; });
    assert.equal(status, 200);
  }
  const rows = fs.readFileSync(w.ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.find(row => row.step === "panel.proposal_declined")?.observed_state, recorded(ASK, true));
  assert.equal(rows.at(-1)?.step, "panel.proposal_restored");
  assert.equal(w.reads.catalog, 0);
  assert.equal(archiveReads, 0);
});

test("W1-T15232 criterion 1: ops lapse reuses the pass ledger and parses an unchanged rotation once", async t => {
  const w = fixture(t);
  w.decline(false);
  w.credit(DEP);
  const archive = w.rotate();
  const readFile = fs.readFileSync;
  let liveReads = 0, archiveReads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === w.ledgerPath) liveReads++;
    if (String(args[0]) === archive) archiveReads++;
    return readFile(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const first = classifyAllProposalsMemo(w.deps, () => w.publicPlan);
  assert.match(answer(first).reopenedBecause!, /W1-T8 have merged/);
  assert.equal(w.reads.catalog, 1, "the ask plan and the lapse flags share one catalog read");
  assert.equal(liveReads, 1, "the merge-credit read receives the pass's live rows");
  assert.equal(archiveReads, 1, "the new rotation is parsed");
  assert.strictEqual(classifyAllProposalsMemo(w.deps, () => w.publicPlan), first);
  assert.equal(liveReads, 1);
  assert.equal(archiveReads, 1, "syncCreditScanMemo reuses the parsed rotation");
});

test("W1-T15232 criterion 1: ops lapse honors the judge's done, merged and explicit pr credits", async t => {
  for (const credit of [{ status: "done" as const }, { status: "merged" as const }, { pr: 123 }]) {
    const w = fixture(t);
    Object.assign(w.combined.byId.get(DEP)!, credit);
    w.decline(false);
    for (const read of Object.values(readers)) {
      const result = answer(await read(w.deps, w.publicPlan));
      assert.notEqual(result.state, "declined");
      assert.match(result.reopenedBecause!, /W1-T8 have merged/);
    }
  }
  const w = fixture(t);
  w.decline(false);
  assert.equal(answer(classifyAllProposalsMemo(w.deps, () => w.publicPlan)).state, "declined");
  w.own.depends_on = [];
  for (const read of Object.values(readers)) {
    assert.match(answer(await read(w.deps, w.publicPlan)).reopenedBecause!, /its dependencies have merged/,
      "a catalog edit removing the last unmet dependency reads as the judge's empty every()");
  }
});
