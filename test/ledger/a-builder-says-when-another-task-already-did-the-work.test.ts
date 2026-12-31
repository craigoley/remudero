import assert from "node:assert/strict";
import { test } from "node:test";
import { outputContractLines } from "#src/lib/compaction.js";

const contracts = [false, true].map(harness => outputContractLines("W1-T19954", harness).join("\n"));

test("W1-T19954: both contracts say what to do when another task already did the work", () => {
  for (const contract of contracts) {
    assert.match(contract, /another task's merged pull request already holds every claim in the code on origin\/main/);
    assert.match(contract, /change nothing: refuse each criterion as `premise-rotted` in the REFUSED report block/);
    assert.match(contract, /naming\n  that pull request and the file and line that hold the behaviour/);
  }
});

test("W1-T19954: a missing test is not missing work, and one missing claim is still built", () => {
  for (const contract of contracts) {
    assert.match(contract, /A missing named test alone\n  does not mean the work is missing/);
    assert.match(contract, /If even one claim is missing or only partly there, build it/);
  }
});

test("W1-T19954: the already-satisfied exit still asks for this task's own trailer", () => {
  for (const contract of contracts) {
    assert.match(contract, /That PR must actually be MERGED and its body must carry `Remudero-Task: W1-T19954` for\n  THIS task/);
  }
});
