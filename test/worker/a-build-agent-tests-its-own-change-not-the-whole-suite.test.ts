import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "#src/lib/plan.js";
import { ONE_TEST_SUITE_AT_A_TIME_LINE, renderFixPrompt, renderImplementPrompt } from "#src/lib/prompt-render.js";

const TASK: Task = {
  id: "W1-T18885X", title: "t", repo: "remudero", depends_on: [], type: "implement", risk: "high",
  verify: "auto", status: "queued", attempts: 0, context: [], prompt: "p", files: ["src/lib/x.ts"],
};
/** The prompt as one line, so a sentence is found wherever its lines break. */
const flat = (text: string) => text.replace(/\s+/g, " ");
const builds = [false, true].map((harnessCommits) => flat(renderImplementPrompt(TASK, "", "RUN-1", "", "", "", "", harnessCommits)));

test("W1-T18885 criterion 1: a build agent is told to run the tests that cover its change, not the whole suite or the full fast check", () => {
  for (const prompt of builds) {
    assert.match(prompt, /Run the test files that cover your change, by name\./);
    assert.match(prompt, /Do not run the whole test suite or `rmd preflight --fast`: the harness runs the fast checks/);
    assert.doesNotMatch(prompt, /Run ONE full test suite/, "no line reads as leave to run them all");
  }
});

test("W1-T18885 criterion 2: a build agent is told that a command may be stopped after ten minutes, beside the ban on background runs", () => {
  for (const prompt of builds) {
    assert.match(prompt, /may stop a command after 10 minutes, so split a long list of files over several commands, one after another: never background or parallelize `node --test` runs/);
  }
});

test("W1-T18885 criterion 3: a fix round keeps its own line, since no harness check runs before its pull request opens", () => {
  const fix = renderFixPrompt({ task: TASK, round: 1, branch: "run-W1-T18885X-1", evidence: { review: { unmetCriteria: [], summary: "s" } } });
  assert.ok(fix.includes(ONE_TEST_SUITE_AT_A_TIME_LINE));
  assert.doesNotMatch(flat(fix), /Run the test files that cover your change, by name/);
});
