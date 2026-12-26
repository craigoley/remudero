/**
 * W1-T18439: `rmd approve verify-human:<id>` on an ask that held a draft filed the draft as a new task and left the approved
 * task parked (remudero-ops#5635 filed W1-T17675 where the operator had approved W1-T15861). These cases drive the real
 * approveCommand over a real registry, draft cache, plan and ledger, with a gateway that records every filing call.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { RatifyGateway } from "#src/lib/inbox.js";
import type { Task } from "#src/lib/plan.js";
import { rulingVerifyViolation } from "#src/lib/task-linter.js";
import { approveCommand } from "#test/helpers/run-task-test.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PARKED = "W1-T9950";
const FAMILIES = ["verify-human", "machine-judge"];
/** A draft of new work, as the Architect leaves one on an ask. */
const DRAFT = { stampLine: "", anchorFingerprint: "", fragmentYaml: [
  "- id: NEW-1", '  title: "A substitute for the parked task"', "  repo: remudero", "  depends_on: []", "  type: implement",
  "  verify: auto", "  risk: low", "  status: queued", "  attempts: 0", '  origin: "a draft"', "  files:", "    - src/x.ts",
  '  design: "NO-INVARIANTS: new"', "  acceptance:", '    - claim: "x holds"', '      proof: "unit test: x holds"', "",
].join("\n") };

interface Setup { fields?: string[]; verify?: string; ask?: string; draft?: boolean; reframed?: boolean; ledger?: Array<Record<string, unknown>> }

function fixture(t: TestContext, { fields = [], verify = "human", ask = `verify-human:${PARKED}`, draft = true, reframed = false, ledger = [] }: Setup = {}) {
  const { dir: root } = ownedFixtureDir(t, "approve-parked-ask");
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "plan"));
  const planPath = join(root, "plan", "tasks.yaml");
  writeFileSync(planPath, [`- id: ${PARKED}`, '  title: "A parked record that needs a person"', "  repo: remudero", "  depends_on: []",
    "  type: implement", `  verify: ${verify}`, "  status: queued", "  attempts: 0", ...fields, ""].join("\n"));
  writeFileSync(join(root, "state", "inbox-proposals.json"), JSON.stringify({ proposals: [{ id: ask, summary: "s", evidenceAnchors: [],
    ...(reframed ? { reframeHistory: [{ feedback: "split it", at: "2026-12-20T00:00:00.000Z" }] } : {}) }] }));
  if (draft) writeFileSync(join(root, "state", "inbox-drafts.json"), JSON.stringify({ [ask]: DRAFT }));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, ledger.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const filings: string[] = [];
  const gateway: RatifyGateway = {
    createRatificationBranch: () => (filings.push("createRatificationBranch"), "b"),
    openPlanPr: () => (filings.push("openPlanPr"), "https://github.com/acme/remudero/pull/1"),
    writeSkillFile: () => (filings.push("writeSkillFile"), "b"),
  };
  const approve = async (...ids: string[]): Promise<{ code: number; said: string }> => {
    const said: string[] = [];
    for (const name of ["log", "error"] as const) t.mock.method(console, name, (line: unknown) => void said.push(String(line)));
    try {
      // The task-merge lookups read no merge and no open pull request.
      const unmerged = [{ when: "search/issues", stdout: '{"total_count":0,"items":[]}' }, { when: "pulls?state=open", stdout: "[]" }];
      const code = await withGhShim(unmerged, () => approveCommand(ids, { config: { claudeBin: "/usr/bin/true", root } as never, gateway, planPath,
        github: fakeGitHub(), draftBatch: async () => [] }));
      return { code, said: said.join("\n") };
    } finally {
      t.mock.restoreAll();
    }
  };
  const approved = (): Array<Record<string, unknown>> => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "ratify.approved");
  return { approve, approved, filings };
}
const released = (rows: Array<Record<string, unknown>>) => rows.filter((row) => row.released === "verify-human");

test("W1-T18439 criterion 1: approving a parked task's drafted ask releases that task and files nothing", async (t) => {
  const bare = fixture(t);
  assert.equal((await bare.approve(PARKED)).code, 0);
  const [byId] = released(bare.approved());
  for (const family of FAMILIES) {
    const ask = `${family}:${PARKED}`;
    const f = fixture(t, { ask });
    const { code, said } = await f.approve(ask);
    assert.equal(code, 0, said);
    assert.deepEqual(f.filings, [], `${ask}: no branch and no pull request`);
    const rows = f.approved();
    const { ts: _a, ...row } = released(rows)[0]!;
    const { ts: _b, ...expected } = byId!;
    assert.deepEqual(row, expected, `${ask}: the row rmd approve ${PARKED} writes`);
    assert.deepEqual(rows.filter((r) => r.task_id === ask).map((r) => r.release_task_id), [PARKED], `${ask}: the ask closes`);
    assert.equal(rows.length, 2);
  }

  const held = fixture(t, { fields: ["  dispatch_hold: true"] });
  const { code, said } = await held.approve(`verify-human:${PARKED}`);
  assert.equal(code, 2);
  assert.match(said, /has an explicit dispatch hold/);
  assert.deepEqual([held.approved(), held.filings], [[], []], "a refused release writes neither row and files no draft");
});

test("W1-T18439 criterion 2: a task that lists DECISIONS.md is refused and sent to a pull request", async (t) => {
  const files = ["docs/x.md", "DECISIONS.md"];
  assert.equal(rulingVerifyViolation({ id: PARKED, verify: "auto", files } as Task)?.check, "ruling-verify", "the linter's own test for a ruling");
  for (const id of [PARKED, ...FAMILIES.map((family) => `${family}:${PARKED}`)]) {
    const f = fixture(t, { fields: ["  files:", ...files.map((file) => `    - ${file}`)], ask: id === PARKED ? undefined : id });
    const { code, said } = await f.approve(id);
    assert.notEqual(code, 0, id);
    assert.match(said, /the ruling must reach DECISIONS\.md by pull request/, id);
    assert.deepEqual([f.approved(), f.filings], [[], []], id);
  }
});

test("W1-T18439 criterion 3: invariant:other-proposals-unchanged", async (t) => {
  const automate = `verify-human-automate:${PARKED}`;
  for (const [ask, setup] of [[automate, {}], ["proof-debt:W1-T9950", {}], ["P7", {}], [`verify-human:${PARKED}`, { verify: "auto" }],
    [`verify-human:${PARKED}`, { reframed: true }]] as const) {
    const f = fixture(t, { ask, ...setup });
    await f.approve(ask);
    assert.deepEqual(released(f.approved()), [], `${ask}: nothing is released`);
  }
  const declined = fixture(t, { ledger: [{ run_id: "PANEL-1", task_id: `verify-human:${PARKED}`, step: "panel.proposal_declined", origin: "t", reason: "no" }] });
  const answer = await declined.approve(`verify-human:${PARKED}`);
  assert.notEqual(answer.code, 0);
  assert.match(answer.said, /DECLINED/);
  assert.deepEqual([declined.approved(), declined.filings], [[], []], "a declined ask still releases nothing");

  const batch = fixture(t);
  await batch.approve(`verify-human:${PARKED}`, "P7");
  assert.deepEqual(released(batch.approved()), [], "a batch is decided as before");
});
