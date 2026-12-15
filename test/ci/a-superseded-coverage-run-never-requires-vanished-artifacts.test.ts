import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse as parseYaml } from "yaml";

import { makeTempDir } from "#src/lib/tmp.js";
import { ghStubPath, pathWith } from "#test/helpers/gh-stub.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T17008: on core PR 22327, run 49626108944 measured e18f0707 while the PR head was already ced998a1. Its
// coverage-gate step printed SUPERSEDED and exited 0 (W1-T3345), then "Require downloaded coverage shard artifacts"
// demanded the 16 shard artifacts the cancelled matrix never uploaded, and the job ended red. These drive the
// SHIPPED steps out of ci.yml, in job order, with a `node` that exits 97 if a coverage step reaches it.

type Step = { name?: string; id?: string; run?: string; env?: Record<string, string> };
const CI_YML = join(REPO_ROOT, ".github/workflows/ci.yml");
const RUN_HEAD = "e18f0707cb5d512021db55fc4515c969a205dc44";
const LIVE_HEAD = "ced998a15882fe78be28c05a0a94bd85c04e5fa0";
const CLASS_EXPR = "${{ steps.coverage-artifact.outputs.class }}";

function steps(): Step[] {
  const doc = parseYaml(readFileSync(CI_YML, "utf8")) as { jobs: Record<string, { steps?: Step[] }> };
  const job = doc.jobs["coverage-ratchet-required"];
  assert.ok(job?.steps, "the coverage-ratchet-required job exists");
  return job.steps!;
}
const byId = (id: string) => steps().find((s) => s.id === id)!;

function run(script: string, env: Record<string, string>, ghBody: string, cwd: string): { code: number; out: string; output: string } {
  const dir = makeTempDir("w1-t17008-");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), "#!/usr/bin/env bash\necho \"node reached: $*\" >&2\nexit 97\n");
  chmodSync(join(bin, "node"), 0o755);
  const outputPath = join(dir, "github-output");
  writeFileSync(outputPath, "");
  writeFileSync(join(dir, "step.sh"), script);
  try {
    const out = execFileSync("bash", ["-e", join(dir, "step.sh")], {
      cwd, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${pathWith(ghStubPath(ghBody))}`, GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: join(dir, "summary"), GITHUB_EVENT_NAME: "pull_request", ...env },
    });
    return { code: 0, out, output: readFileSync(outputPath, "utf8") };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}`, output: readFileSync(outputPath, "utf8") };
  }
}

const CANCELLED = { SHARD_RESULT: "cancelled", RUN_HEAD_SHA: RUN_HEAD, PR_NUMBER: "22327", GH_REPO_SLUG: "o/r", GITHUB_RUN_ID: "" };
const ghSays = (sha: string) => `#!/bin/sh\necho ${sha}\n`;
const emptyShards = () => { const cwd = makeTempDir("w1-t17008-cwd-"); mkdirSync(join(cwd, "coverage-shards")); return cwd; };

test("a proven superseded coverage run never requires vanished shard artifacts", () => {
  // The live PR head differs from the head this run measured: the gate proves supersession and records it.
  const gate = run(byId("coverage-gate").run!, CANCELLED, ghSays(LIVE_HEAD), makeTempDir("w1-t17008-cwd-"));
  assert.equal(gate.code, 0, gate.out);
  assert.match(gate.out, /SUPERSEDED/);
  assert.match(gate.output, /^superseded=true$/m);

  // The artifact step reads that proof from the step's own env wiring and ends with no shard present.
  const artifact = byId("coverage-artifact");
  assert.equal(artifact.env?.SUPERSEDED, "${{ steps.coverage-gate.outputs.superseded }}");
  const r = run(artifact.run!, { SUPERSEDED: "true" }, ghSays(LIVE_HEAD), emptyShards());
  assert.equal(r.code, 0, r.out);
  assert.match(r.output, /^class=SUPERSEDED$/m);
  assert.match(r.output, /^event=pull_request$/m);

  // Every downstream step that reads that class ends without merging, diffing or judging coverage for the obsolete head.
  const readers = steps().filter((s) => s.run?.includes(CLASS_EXPR));
  assert.ok(readers.length >= 4, `the merge, diff, diff-coverage and ratchet steps read the class (${readers.length})`);
  for (const s of readers) {
    const out = run(s.run!.replaceAll(CLASS_EXPR, "SUPERSEDED"), {}, ghSays(LIVE_HEAD), emptyShards());
    assert.equal(out.code, 0, `${s.name}: ${out.out}`);
    assert.doesNotMatch(out.out, /node reached/, `${s.name} must report no coverage for a superseded run`);
  }
});

test("an unproved supersession preserves the required coverage failure", () => {
  // Unchanged head, unreadable head, empty head and a head never asked for: no superseded output, and red.
  const noPr: Record<string, string> = { ...CANCELLED };
  delete noPr.PR_NUMBER;
  for (const [label, env, gh] of [
    ["unchanged head", CANCELLED, ghSays(RUN_HEAD)],
    ["unreadable head", CANCELLED, "#!/bin/sh\nexit 1\n"],
    ["empty head", CANCELLED, "#!/bin/sh\necho\n"],
    ["no PR number", noPr, ghSays(LIVE_HEAD)],
  ] as const) {
    const r = run(byId("coverage-gate").run!, env, gh, makeTempDir("w1-t17008-cwd-"));
    assert.equal(r.code, 1, `${label} must stay red:\n${r.out}`);
    assert.doesNotMatch(r.output, /superseded=/, `${label} must never mark the run superseded`);
  }
  for (const result of ["success", "failure", "skipped"]) {
    const r = run(byId("coverage-gate").run!, { ...CANCELLED, SHARD_RESULT: result }, ghSays(LIVE_HEAD), makeTempDir("w1-t17008-cwd-"));
    assert.doesNotMatch(r.output, /superseded=/, `${result} never marks the run superseded`);
  }

  // Without the proof, a missing shard artifact is still a refusal.
  for (const superseded of ["", "false", "TRUE"]) {
    const r = run(byId("coverage-artifact").run!, { SUPERSEDED: superseded }, ghSays(RUN_HEAD), emptyShards());
    assert.equal(r.code, 1, `SUPERSEDED=${JSON.stringify(superseded)}: ${r.out}`);
    assert.match(r.out, /expected coverage-shard-1 artifact metadata/);
    assert.doesNotMatch(r.output, /class=/);
  }
});
