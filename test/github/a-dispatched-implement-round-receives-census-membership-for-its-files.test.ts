// W1-T15885: the harness's census-membership answer reaches the prompt the REAL runTask dispatches, for a round with a
// shell and for one without. Each case drives runTask against a local origin and reads the prompt the worker was spawned with.
//
// @not-a-rule-suite: drives one run of runTask against a throwaway repository; it walks no population of this one.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { spawnWorker } from "#src/lib/worker.js";
import { buildRun, cleanIsolationExec, FIXTURE_OWNER, holdingContainmentExec, OFFLINE_GITHUB, readLedger, runTask, TASK_ID, workerResult } from "#test/helpers/pr-open-run.js";

async function dispatched(shellLess: boolean) {
  const extraSuite = "test/unmodelled-walk.test.ts";
  const fx = buildRun("grep: NEVER_WRITTEN_MARK in README.md", {
    baseTool: extraSuite,
    files: ["src/lib/policy.ts", "test/x.test.ts"],
  });
  const config = shellLess ? { ...fx.config, workerProviders: { harnessCommitsImplement: true } } : fx.config;
  let calls = 0;
  const prompts: string[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    if (calls++ === 0) {
      if (shellLess) writeFileSync(join(args.cwd, extraSuite), 'const files = globSync("src/**/*.ts");\n');
      return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
    }
    prompts.push(args.prompt);
    return workerResult({ text: "REPORT: implementation blocked" });
  };
  try {
    await withLiveWritesAllowed(() => runTask(TASK_ID, {
      skipGitSync: true, owner: FIXTURE_OWNER, planPath: fx.planPath, config, github: OFFLINE_GITHUB, spawn,
      containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, otherOpenPrReader: async () => [],
      prCreateExec: () => assert.fail("a blocked worker cannot open a PR"),
    }));
    return { prompt: prompts[0] ?? "", anchor: String(readLedger(fx.root).find((row) => row.step === "anchor.built")?.anchor) };
  } finally {
    fx.cleanup();
  }
}

test("W1-T15885 criterion 1: shell-less rounds receive census membership without a census-membership command", async () => {
  const { prompt, anchor } = await dispatched(true);
  for (const text of [prompt, anchor]) {
    const start = text.indexOf("THE HARNESS COMPUTED WHICH CENSUS SUITES");
    assert.ok(start >= 0, "the harness report reaches both dispatch and compaction");
    const block = text.slice(start);
    assert.match(block, /policy-surface-census/, "the answer for the declared files is in the dispatched prompt");
    assert.match(block, /source-text-census/);
    assert.match(block, /test\/unmodelled-walk\.test\.ts/);
    assert.match(block, /INCOMPLETE/);
    assert.match(block, /no census command for you to run/);
  }
  assert.doesNotMatch(prompt, /rmd census-membership/, "nowhere in a shell-less prompt");
});

test("W1-T15885 criterion 2: census membership invocation uses the supplied changed-path snapshot", async () => {
  const { prompt, anchor } = await dispatched(false);
  for (const text of [prompt, anchor]) {
    assert.match(text, /policy-surface-census/, "a shell round gets the answer too");
    assert.ok(text.includes("rmd census-membership --paths src/lib/policy.ts,test/x.test.ts"), "and the invocation that takes the snapshot");
  }
});

test("W1-T20706 criterion 1: shell-less rounds receive membership for an edited unlisted path", async () => {
  const { prompt, anchor } = await dispatched(true);
  for (const text of [prompt, anchor]) {
    const paths = text.split("\n").find((line) => line.startsWith("    paths: "))?.slice("    paths: ".length).split(" ");
    assert.ok(paths?.includes("test/unmodelled-walk.test.ts"), "the worker worktree's edited unlisted path reaches the snapshot");
    assert.match(text, /\n      test\/unmodelled-walk\.test\.ts\n(?:      \S[^\n]*\n)*(?:        -> [^\n]+\n)*        -> source-text-census\n/,
      "membership for the edited unlisted path reaches both dispatch and compaction");
  }
});

test("W1-T20706 criterion 2: declared paths remain in the census membership snapshot", async () => {
  const { prompt, anchor } = await dispatched(true);
  for (const text of [prompt, anchor]) {
    const paths = text.split("\n").find((line) => line.startsWith("    paths: "))?.slice("    paths: ".length).split(" ");
    assert.ok(paths?.includes("test/unmodelled-walk.test.ts"), "the snapshot includes the unlisted edit alongside the declaration");
    assert.ok(paths?.includes("src/lib/policy.ts"));
    assert.ok(paths?.includes("test/x.test.ts"));
    assert.match(text, /\n      src\/lib\/policy\.ts\n(?:        -> [^\n]+\n)*        -> policy-surface-census\n/);
    assert.match(text, /\n      test\/x\.test\.ts\n(?:      \S[^\n]*\n)*(?:        -> [^\n]+\n)*        -> source-text-census\n/);
  }
});
