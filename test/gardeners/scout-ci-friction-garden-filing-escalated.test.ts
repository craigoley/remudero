import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ciFrictionGardenSpec } from "#src/lib/ci-friction-gardener.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  GARDEN_FILING_ESCALATE_AT,
  GARDEN_FILING_RETRY_BASE_MS,
  runGarden,
  type GardenerDeps,
} from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const STEP = "ci-friction.garden_filing_escalated";
const ISSUE_URL = "https://github.com/example/remudero/issues/1";
const FAILURE = "push refused";

function filingFailureFixture(t: TestContext) {
  const { dir } = gitRepo({ scope: t, kind: "scout-ci-friction-filing-escalated" });
  const stateDir = join(dir, "state");
  mkdirSync(stateDir);
  const ledgerPath = join(dir, "fixture-ledger.ndjson");
  const writerStacks: Array<string | undefined> = [];
  let now = Date.UTC(2026, 8, 25, 15, 27);
  const clock = clockFromMillisFn(() => now);
  let minted = 0;
  let landAttempts = 0;
  const deps: GardenerDeps = {
    repoRoot: dir,
    stateDir,
    clock,
    seed: 1,
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({
      root: dir,
      branch: "ci-friction-garden-1",
      land: () => {
        landAttempts++;
        throw new Error(FAILURE);
      },
      dispose: () => {},
    }),
    escalate: () => ISSUE_URL,
    log: (step, fields) => {
      if (step === STEP) writerStacks.push(new Error().stack);
      appendLedger(ledgerPath, { run_id: "DAEMON", task_id: "DAEMON", ...fields, step }, { clock });
    },
  };
  const spec = ciFrictionGardenSpec(deps, {
    ledgerRecords: () => [],
    gateFireRates: () => ({
      status: "measured",
      prsScanned: 19,
      gates: [{
        gate: "reviewer-unmet", prs: 19, runs: 26, redRuns: 26, refusals: 26,
        repaired: 26, overridden: 0, minutes: 465.7, redMinutes: 465.7, redPrs: 19,
      }],
      neverFired: [],
      alwaysFired: [],
    }),
    planState: () => ({ tasks: [] }),
    ownerSearch: {
      filesContaining: () => [{ file: "src/lib/owner.ts", hits: 1 }],
      fileExists: () => true,
    },
    mintTaskId: () => `W1-T95${String(++minted).padStart(2, "0")}`,
  });
  return {
    writerStacks,
    rows: () => readLedgerLines(ledgerPath),
    failFiling: (attempt: number) => {
      const result = runGarden(spec, deps);
      assert.equal(result.ran, true, `filing attempt ${attempt} ran`);
      assert.equal(result.prUrl, undefined);
      assert.equal(landAttempts, attempt, `filing attempt ${attempt} reached the landing port`);
      now += GARDEN_FILING_RETRY_BASE_MS * 2 ** (attempt - 1);
    },
  };
}

test("W1-T18422: the writer of ci-friction.garden_filing_escalated is located and named", (t) => {
  const fixture = filingFailureFixture(t);
  for (let attempt = 1; attempt <= GARDEN_FILING_ESCALATE_AT; attempt++) fixture.failFiling(attempt);

  assert.equal(fixture.writerStacks.length, 1);
  assert.match(fixture.writerStacks[0]!, /\bat gardenPassBody \([^\n]*\/src\/lib\/gardener\.ts:\d+:\d+\)/);
});

test("W1-T18422: the symptom is still recorded when its failure occurs", (t) => {
  const fixture = filingFailureFixture(t);
  const escalationRows = () => fixture.rows().filter((row) => row.step === STEP);
  for (let attempt = 1; attempt < GARDEN_FILING_ESCALATE_AT; attempt++) {
    fixture.failFiling(attempt);
    assert.deepEqual(escalationRows(), []);
  }

  fixture.failFiling(GARDEN_FILING_ESCALATE_AT);
  fixture.failFiling(GARDEN_FILING_ESCALATE_AT + 1);
  const failures = fixture.rows().filter((row) => row.step === "ci-friction.garden_filing_failed");
  assert.deepEqual(failures.map(({ attempt, reason }) => [attempt, reason]),
    Array.from({ length: GARDEN_FILING_ESCALATE_AT + 1 }, (_, index) => [index + 1, FAILURE]));
  assert.deepEqual(escalationRows().map(({ attempt, issue_url }) => ({ attempt, issue_url })), [
    { attempt: GARDEN_FILING_ESCALATE_AT, issue_url: ISSUE_URL },
  ]);
});
