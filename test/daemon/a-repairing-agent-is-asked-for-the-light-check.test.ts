import assert from "node:assert/strict";
import { test } from "node:test";
import { LIGHT_GATE_SKIPPED_JOBS } from "#src/lib/ci-parity.js";
import { renderPreopenGatePrompt } from "#src/lib/preopen-gate.js";
import { renderContinuationPrompt } from "#src/lib/unfinished-checkpoint.js";

/** Every `rmd preflight …` command a prompt tells the agent to run. */
const asked = (prompt: string) => [...prompt.matchAll(/run\s+`(rmd preflight [^`]*)`/g)].map((m) => m[1]);

test("W1-T18884 criterion 1: an agent that repairs a failed check is asked for the light check, not the full one", () => {
  for (const harnessOwnsGit of [true, false]) {
    const prompt = renderPreopenGatePrompt(["jscpd"], harnessOwnsGit);
    assert.deepEqual(asked(prompt), ["rmd preflight --fast --light"]);
    assert.match(prompt, /Do not run it\s+without `--light`/);
    assert.doesNotMatch(prompt, /leaves out/, "no failed step is missing from the light check, so none is named");
  }
});

test("W1-T18884 criterion 2: a failed step the light check leaves out is named to be re-run by itself", () => {
  for (const step of LIGHT_GATE_SKIPPED_JOBS) {
    const line = renderPreopenGatePrompt(["jscpd", step], true).split("\n").find((l) => l.includes("leaves out"));
    assert.ok(line?.includes(`leaves out ${step}, which failed above: re-run`), String(line));
    assert.ok(!line?.includes("jscpd"), "a step the light check does run is not repeated");
  }
});

test("W1-T18884 criterion 3: an agent that stopped on a checkpoint is asked for the light check", () => {
  for (const harnessOwnsGit of [true, false]) {
    assert.deepEqual(asked(renderContinuationPrompt("chore(wip): x", undefined, harnessOwnsGit)), ["rmd preflight --fast --light"]);
  }
});
