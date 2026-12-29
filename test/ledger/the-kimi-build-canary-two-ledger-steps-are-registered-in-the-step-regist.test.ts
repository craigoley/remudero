import assert from "node:assert/strict";
import { test } from "node:test";
import { meaningOfStep } from "#src/lib/ledger-steps.js";

test("W1-T19473 criterion 1: implement.kimi_canary has a registry row naming runTaskBody and the kimi, control and held outcomes", () => {
  const row = meaningOfStep("implement.kimi_canary");
  assert.ok(row);
  assert.equal(row.step, "implement.kimi_canary");
  assert.deepEqual(row.writer, ["runTaskBody"]);
  assert.deepEqual(row.outcomes, ["kimi", "control", "held"]);
  assert.match(row.meaning, /risk:low src task/);
  assert.match(row.meaning, /`reason`/);
});

test("W1-T19473 criterion 2: implement.kimi_canary_escalated has a registry row naming runTaskBody and the escalated outcome", () => {
  const row = meaningOfStep("implement.kimi_canary_escalated");
  assert.ok(row);
  assert.equal(row.step, "implement.kimi_canary_escalated");
  assert.deepEqual(row.writer, ["runTaskBody"]);
  assert.deepEqual(row.outcomes, ["escalated"]);
  assert.match(row.meaning, /first attempt.*failed/);
  assert.match(row.meaning, /mount route/);
  assert.match(row.meaning, /failed assignment and the model/);
});

test("W1-T19473 criterion 3: the two Luna canary registry rows still name their writer and outcomes", () => {
  const canary = meaningOfStep("implement.luna_canary");
  assert.ok(canary);
  assert.equal(canary.step, "implement.luna_canary");
  assert.deepEqual(canary.writer, ["runTaskBody"]);
  assert.deepEqual(canary.outcomes, ["luna", "control", "held"]);

  const escalated = meaningOfStep("implement.luna_canary_escalated");
  assert.ok(escalated);
  assert.equal(escalated.step, "implement.luna_canary_escalated");
  assert.deepEqual(escalated.writer, ["runTaskBody"]);
  assert.deepEqual(escalated.outcomes, ["escalated"]);
});
