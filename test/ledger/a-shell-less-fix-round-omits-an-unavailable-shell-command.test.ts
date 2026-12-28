import assert from "node:assert/strict";
import { test } from "node:test";

import { ratchetContractLines } from "#src/lib/compaction.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";

const prompt = (harnessCommits: boolean | undefined): string => renderFixPrompt({
  task: { id: "W1-T19509", title: "shell-less fix prompt fixture" }, round: 1, branch: "run-W1-T19509-1",
  evidence: { ciFailures: [{ name: "unit", logTail: "failure" }] }, harnessCommits,
});

test("W1-T19509 criterion 1: a shell-less fix round omits the unavailable shell command", () => {
  assert.match(prompt(false), /rmd census-membership/, "positive control: a round with a shell is told to run it");
  assert.doesNotMatch(prompt(true), /rmd census-membership/);
});

test("W1-T19509 criterion 2: a shell-less fix round names the harness census precheck", () => {
  const text = prompt(true).replace(/\s+/g, " ");
  assert.match(text, /harness runs its census precheck on your saved edits before it commits them/);
  assert.match(text, /could not run is NOT MEASURED, which is not a pass/);
  assert.doesNotMatch(prompt(false), /YOU HAVE NO SHELL THIS ROUND/);
});

test("W1-T19509 criterion 4: a fix round with a shell keeps the census-membership route", () => {
  const contract = ratchetContractLines();
  assert.deepEqual(contract, ratchetContractLines({ shellless: false }));
  for (const harnessCommits of [false, undefined]) {
    const text = prompt(harnessCommits);
    assert.ok(text.includes(contract.join("\n")), "the round carries the whole no-argument contract");
    assert.match(text, /rmd census-membership/);
    assert.match(text, /WALKS a population/);
  }
});

test("W1-T19509 criterion 5: a shell-less fix round keeps the ratchet recording rule", () => {
  const shellless = ratchetContractLines({ shellless: true }), withShell = ratchetContractLines();
  assert.ok(prompt(true).includes(shellless.join("\n")), "the prompt carries the shell-less contract");
  const census = (line: string) => line.startsWith("- THEN ASK WHICH CENSUS SUITES"), plan = (line: string) => line.startsWith("- IF YOUR DIFF TOUCHES `plan/`");
  const before = withShell.slice(0, withShell.findIndex(census)), after = withShell.slice(withShell.findIndex(plan));
  assert.ok(before.some((line) => line.includes("comment-load-signal")) && before.some((line) => line.includes("source-size-ratchet")));
  assert.deepEqual(shellless.slice(0, before.length), before, "both ratchets and the lines no baseline can record");
  assert.deepEqual(shellless.slice(-after.length), after, "everything after the census block");
});
