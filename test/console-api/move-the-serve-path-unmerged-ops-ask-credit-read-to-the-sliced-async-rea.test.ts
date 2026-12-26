import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { updateProposalRegistry } from "#src/lib/inbox.js";
import { writeVerdictReceipts } from "#src/lib/inbox-verdict-receipts.js";
import { MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { classifyAllProposalsSliced, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { createCreditScanMemo, readMergeCreditedTaskIds, readMergeCreditedTaskIdsAsync } from "#src/lib/status.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { proposalFromJudgedShard } from "#src/lib/verify-human-judge.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const PUBLIC = "W1-T1", ASK = "W1-T9", DEP = "W1-T8";
const task = (id: string, depends_on: string[] = []): Task => ({ id, title: `Task ${id}`, repo: "remudero",
  depends_on, type: "implement", risk: "medium", verify: "human", status: "queued", attempts: 0 });
const plan = (...tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map(t => [t.id, t])) });
const proposal = (depsAllMerged: boolean) => proposalFromJudgedShard({ id: ASK, title: ASK, rationale: "",
  acceptance: [], ageDays: 1, depsAllMerged, citedInSrc: false }, { decision: "needs_operator", reason: "operator decision" });

/** A declined ops ask whose one dependency lives only in the ops catalog, over a real ledger file. */
function fixture(t: TestContext) {
  const root = makeTempDir("rmd-ops-ask-credit-async");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const publicPlan = plan(task(PUBLIC));
  const combined = plan(task(PUBLIC), task(ASK, [DEP]), task(DEP));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  updateProposalRegistry(join(root, "state", "inbox-proposals.json"), () => [proposal(false)]);
  fs.writeFileSync(ledgerPath, "");
  const deps: PanelGraphDeps = { root, inboxRoot: root, ledgerPath, planPath: join(root, "plan", "tasks.yaml"),
    statusGithub: fakeGitHub(), github: { prView: () => null },
    ratify: { approve: () => undefined, reframe: () => undefined }, inboxMainSha: () => "a".repeat(40),
    readPlanSnapshot: () => publicPlan, inboxReferentPlan: () => combined,
    readInboxCatalog: async () => { throw new Error("verdict verbs must not read the catalog"); } };
  const row = (entry: Record<string, unknown>) => fs.appendFileSync(ledgerPath, JSON.stringify(entry) + "\n");
  const credit = (id: string) => row({ ts: new Date().toISOString(), run_id: `MERGE-${id}`, step: "verdict", verdict: "merged", task_id: id });
  const decline = () => {
    const receipt = { ts: new Date(Date.now() - 1000).toISOString(), run_id: "PANEL-decline", task_id: `verify-human:${ASK}`,
      step: "panel.proposal_declined", reason: "not now", observed_state: `${ASK}:deps=0:cited=0` };
    row(receipt);
    writeVerdictReceipts(join(root, "state"), [receipt], [receipt.task_id]);
  };
  const rotate = () => {
    for (let i = 0; i < MAX_RETAINED_LINES_PER_STEP; i++) credit(`W1-T${1000 + i}`);
    const result = rotateLedger(ledgerPath, { ceilingBytes: 1, smoothingWindowMs: 0 });
    assert.equal(result.rotated, true);
    assert.ok(result.archivePath);
    return result.archivePath;
  };
  return { deps, publicPlan, ledgerPath, credit, decline, rotate };
}

const asked = (result: Awaited<ReturnType<typeof classifyAllProposalsSliced>>) => {
  const found = result.classifications.find(c => c.proposalId === `verify-human:${ASK}`);
  assert.ok(found);
  return found as typeof found & { reopenedBecause?: string };
};

test("W1-T15738 criterion 1: an unmerged ops-ask dependency reads merge credit off the loop", async t => {
  const w = fixture(t);
  w.decline();
  w.credit(DEP);
  const archive = w.rotate();
  const readFile = fs.readFileSync;
  let archiveReads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === archive) archiveReads++;
    return readFile(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = asked(await classifyAllProposalsSliced(w.deps, () => w.publicPlan));
  assert.notEqual(result.state, "declined", "the rotated credit still reaches the verdict");
  assert.match(result.reopenedBecause!, new RegExp(`${DEP} have merged since you declined`));
  assert.equal(archiveReads, 0, "the archive holding the credit is not read by the synchronous whole-archive walk");
});

test("W1-T15738 criterion 2: the sliced merge-credit reader agrees with the synchronous reader on one ledger", async t => {
  const w = fixture(t);
  w.credit("W1-T40");
  w.rotate();
  w.credit(DEP);
  w.credit("W1-T41");
  w.rotate();
  w.credit("W1-T42");
  fs.appendFileSync(w.ledgerPath, JSON.stringify({ ts: new Date().toISOString(), step: "verdict", verdict: "rejected", task_id: "W1-T43" }) + "\n");
  for (const candidates of [undefined, ["W1-T40", DEP, "W1-T42", "W1-T43", "NEVER-CREDITED"], ["W1-T1000", "NEVER-CREDITED"], ["NEVER-CREDITED"]]) {
    const sync = readMergeCreditedTaskIds(w.ledgerPath, { candidates });
    const sliced = await readMergeCreditedTaskIdsAsync(w.ledgerPath, { candidates, memo: createCreditScanMemo() });
    assert.deepEqual([...sliced.credited].sort(), [...sync.credited].sort(), `candidates ${JSON.stringify(candidates)}`);
    assert.equal(sliced.complete, sync.complete);
  }
  assert.ok(readMergeCreditedTaskIds(w.ledgerPath).credited.has("W1-T40"), "positive control: rotated credit is seen");
  assert.ok(!readMergeCreditedTaskIds(w.ledgerPath).credited.has("W1-T43"), "negative control: a rejected verdict is no credit");
});

test("W1-T15738 criterion 3: an unmerged ops-ask dependency is still refused as unmet", async t => {
  const w = fixture(t);
  w.decline();
  w.rotate();
  const credited = (await readMergeCreditedTaskIdsAsync(w.ledgerPath, { candidates: [DEP], memo: createCreditScanMemo() })).credited;
  assert.ok(!credited.has(DEP), "the dependency was never credited, in the live file or any archive");
  const result = asked(await classifyAllProposalsSliced(w.deps, () => w.publicPlan));
  assert.equal(result.state, "declined", "the decline holds while the dependency is unmerged");
  assert.equal(result.reopenedBecause, undefined);
});
