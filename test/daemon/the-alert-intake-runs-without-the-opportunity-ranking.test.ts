import assert from "node:assert/strict";
import { test } from "node:test";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

test("W1-T19766 criterion 2: a due codeqlQuality rung still runs the alert intake", async () => {
  const due = { rung: "codeqlQuality", fire: true, reason: "due" } as const;
  const decisions: unknown[] = [];
  const ran: unknown[] = [];
  let ticks = 0;
  let legacyReads = 0;
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async () => assert.fail("an empty plan cannot dispatch"),
    sleep: async () => {},
    checkStop: () => ++ticks > 1 ? "fixture complete" : undefined,
    checkIntakeRungs: () => [due],
    runIntakeRung: async (decision) => {
      decisions.push(decision);
      return { rung: decision.rung, status: "ok" };
    },
    log: (step, fields) => {
      if (step === "intake_cadence.ran") ran.push(fields);
    },
  };
  Object.defineProperty(deps, "opportunityIntake", {
    get() { legacyReads++; return undefined; },
  });

  await runDaemon(loadPlanFromYaml("[]", "fixture.yaml"), deps);

  assert.deepEqual(decisions, [due]);
  assert.deepEqual(ran, [{ rung: "codeqlQuality", status: "ok" }]);
  assert.equal(legacyReads, 0, "the due rung reaches alert intake without consulting opportunity ranking");
});
