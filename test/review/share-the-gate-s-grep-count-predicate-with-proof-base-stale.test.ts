import assert from "node:assert/strict";
import { test } from "node:test";
import * as staleProofs from "#src/lib/proof-base-stale.js";
// @ts-expect-error The executable gate has no declaration file.
import { evaluateProofDiscrimination } from "#scripts/proof-discrimination-gate.mjs";

const proof = "grep: marker in src/example.ts";

test("W1-T19549 criterion 1: a grep with more head hits than base hits is discriminating", () => {
  assert.equal(typeof staleProofs.grepGrowsAtHead, "function");
  assert.equal(staleProofs.grepGrowsAtHead("3", "1"), true);
  assert.equal(staleProofs.grepGrowsAtHead("10", "9"), true);
  assert.equal(staleProofs.grepGrowsAtHead("01", "0"), true);
  for (const [head, base] of [
    ["1", "1"], ["1", "2"], ["0", "0"],
    ["", "0"], ["2", ""], ["not reported", "0"], ["2", "not reported"],
    ["-1", "0"], ["2", "-1"], ["1.5", "1"], ["2", "1.5"],
    [" 2", "1"], ["2", " 1"], ["2e1", "1"], ["2", "0x1"],
  ]) {
    assert.equal(staleProofs.grepGrowsAtHead(head!, base!), false, `${head} over ${base}`);
  }
  const result = evaluateProofDiscrimination([{ proof }], "base", () => ({
    status: 5, stdout: "hits: 3\nbase hits: 1\n",
  }));
  assert.deepEqual(result.stale, []);
  assert.deepEqual(result.countDiscriminated, [{ proof, head: "3", base: "1" }]);
});

test("W1-T19549 criterion 3: the gate still counts a grep that grows at head as discriminating", () => {
  for (const options of [{}, { classifyGreps: () => [{ proof }] }]) {
    const result = evaluateProofDiscrimination([{ proof }], "base", () => ({
      status: 5, stdout: "hits:       10\nverdict: pass\nbase hits:  9\nbase: pass\n",
    }), options);
    assert.equal(result.executed, 1);
    assert.deepEqual(result.stale, []);
    assert.deepEqual(result.countDiscriminated, [{ proof, head: "10", base: "9" }]);
  }
});

test("the gate keeps equal, decreasing and unreported counts stale", () => {
  for (const stdout of ["hits: 2\nbase hits: 2\n", "hits: 1\nbase hits: 2\n", "hits: 2\n", "base hits: 1\n"]) {
    const result = evaluateProofDiscrimination([{ proof }], "base", () => ({ status: 5, stdout }));
    assert.equal(result.stale.length, 1);
    assert.deepEqual(result.countDiscriminated, []);
  }
});
