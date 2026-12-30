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

test("W1-T20187 criterion 1: shell-less rounds omit both unavailable local ratchet commands", () => {
  const text = prompt(true);
  assert.doesNotMatch(text, /comment-load-signal/);
  assert.doesNotMatch(text, /source-size-ratchet/);
  assert.ok(text.includes(ratchetContractLines({ shellless: true }).join("\n")));
});

test("W1-T20187 criterion 2: shell-enabled rounds keep both local ratchet commands", () => {
  for (const harnessCommits of [false, undefined]) {
    const text = prompt(harnessCommits);
    assert.match(text, /npm run --silent comment-load-signal/);
    assert.match(text, /npm run --silent source-size-ratchet/);
    assert.match(text, /until both print OK/);
  }
});

test("a shell-less fix round keeps the no-allowlist rules and the contract after the census block", () => {
  const shellless = ratchetContractLines({ shellless: true }), withShell = ratchetContractLines();
  const noAllowlist = withShell.findIndex((line) => line.startsWith("- THREE OTHER RATCHETS"));
  assert.ok(noAllowlist >= 0);
  const census = withShell.findIndex((line) => line.startsWith("- THEN ASK WHICH CENSUS SUITES"));
  assert.deepEqual(shellless.slice(0, census - noAllowlist), withShell.slice(noAllowlist, census));
  const after = withShell.slice(withShell.findIndex((line) => line.startsWith("- IF YOUR DIFF TOUCHES `plan/`")));
  assert.deepEqual(shellless.slice(-after.length), after);
});
