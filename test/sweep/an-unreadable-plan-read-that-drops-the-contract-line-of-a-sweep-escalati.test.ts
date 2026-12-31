import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { buildSweepEffects, type OpenPrView } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TASK_ID = "W1-T900001";
const UNREADABLE_STEP = "sweep.progress_contract_unreadable";
const pr: OpenPrView = {
  taskId: TASK_ID,
  prNumber: 1,
  prUrl: "https://github.com/fixture/fixture/pull/1",
  reviewState: "none",
  checksState: "red",
  unmetCriteria: [],
  priorStrikes: 0,
  lastActivityAt: "2026-12-01T00:00:00.000Z",
  headSha: "fixture-head",
  autoMergeArmed: false,
};

function fixture(t: TestContext, diagnosticError?: Error) {
  const { dir: root } = ownedFixtureDir(t, "sweep-escalation-contract");
  const planDir = join(root, "plan");
  const planPath = join(planDir, "tasks.yaml");
  const diagnostics: Record<string, unknown>[] = [];
  const bodies: string[] = [];
  const effects = buildSweepEffects({
    owner: "fixture", repo: "fixture", repoRoot: root, config: { root } as Config,
    ledgerPath: join(root, "ledger.ndjson"), runId: "fixture-sweep",
    plan: { tasks: [], byId: new Map() },
    log: (step, extra) => {
      if (step !== UNREADABLE_STEP) return;
      if (diagnosticError !== undefined) throw diagnosticError;
      diagnostics.push({ ...extra });
    },
    issuesImpl: {
      create: (_title, body) => {
        bodies.push(body);
        return "https://github.com/fixture/fixture/issues/2";
      },
    },
    ciGateRequired: [],
    readJsonImpl: async (args) => assert.fail(`unexpected GitHub read: ${args.join(" ")}`),
  });
  return {
    bodies, diagnostics, planDir, planPath,
    readRevision: () => effects.readTaskContractRevision!(TASK_ID),
    escalate: () => effects.escalateRearmExhausted!(pr, 3, 3, undefined),
  };
}

test("W1-T19712 criterion 1: an unreadable plan read logs sweep.progress_contract_unreadable with the task id", async t => {
  const f = fixture(t);
  assert.equal(f.readRevision(), undefined);
  assert.equal(f.diagnostics.length, 0);

  await f.escalate();

  assert.equal(f.diagnostics.length, 1);
  const [row] = f.diagnostics;
  assert.ok(row);
  assert.equal(row.site, "escalation_contract_line");
  assert.equal(row.task_id, TASK_ID);
  assert.match(String(row.error), /cannot read plan file .*ENOENT/);
  assert.ok(String(row.error).includes(f.planPath));
});

test("W1-T19712 criterion 2: the escalation is still filed without a Contract line when the read throws", async t => {
  const f = fixture(t);

  await f.escalate();

  assert.equal(f.bodies.length, 1);
  assert.match(f.bodies[0]!, /^\*\*Task:\*\* W1-T900001$/m);
  assert.doesNotMatch(f.bodies[0]!, /^\*\*Contract:\*\*/m);
});

test("an escalation still files when writing the unreadable-plan diagnostic throws", async t => {
  const f = fixture(t, new Error("diagnostic write failed"));
  const stderr = t.mock.method(console, "error", () => {});

  await f.escalate();

  assert.equal(f.bodies.length, 1);
  assert.match(String(stderr.mock.calls[0]?.arguments[0]), /unreadable escalation contract .*ENOENT.*diagnostic write failed/);
});

test("a readable plan without the task produces no unreadable escalation diagnostic", async t => {
  const f = fixture(t);
  mkdirSync(f.planDir);
  writeFileSync(f.planPath, "[]\n");

  await f.escalate();

  assert.equal(f.bodies.length, 1);
  assert.deepEqual(f.diagnostics, []);
});
