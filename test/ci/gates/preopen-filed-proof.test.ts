/**
 * W1-T19391: a task's `grep:` proofs are asked at the build's head before its pull request opens. The match is exact, and the
 * worker was never shown the command, so it learned of a miss only when the build came back to it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { filedTextProofLines, type PreopenGateOptions } from "#src/lib/preopen-gate.js";
import { renderImplementPromptWithParts } from "#src/lib/prompt-render.js";
import type { Task } from "#src/lib/plan.js";
import { parseWhitelistedProof } from "#src/lib/review.js";
import type { spawnWorker, WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runUntilPush, STOP_AT_PUSH } from "#test/helpers/run-until-push.js";

/** PR 24348's proof: a scout's record asks for its title in double quotes. Its build was sent back because no line held that
 *  text; the first form is one that misses it. */
const FILE = "test/triage/scout-machine-judge-refused.test.ts";
const PROOF = `grep: test("D: machine_judge.refused no longer recurs" in ${FILE}`;
const REFUSED = "test('D: machine_judge.refused no longer recurs', () => {});\n";
const REPAIRED = 'test("D: machine_judge.refused no longer recurs", () => {});\n';

const worker = (text: string): WorkerResult => ({
  sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "test", effort: "test", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
  modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

/** One build up to its push, with every check but the filed proofs passing. */
async function build(t: TestContext, shell: boolean, repairs: boolean) {
  const { dir: root } = ownedFixtureDir(t, "filed-proof-build");
  const origin = gitRepo({ bare: true, scope: t }), seed = gitRepo({ scope: t });
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const checkout = gitRepo({ cloneFrom: origin.dir, scope: t });
  checkout.git("config", "user.name", "fixture");
  checkout.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root, "repos"));
  renameSync(checkout.dir, join(root, "repos", "remudero"));
  writeFileSync(join(root, "tasks.yaml"), `- id: D\n  title: the judge stops refusing\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n` +
    `  origin: test\n  status: queued\n  files: [${FILE}]\n  acceptance:\n    - claim: the refusal stops recurring\n      proof: ${JSON.stringify(PROOF)}\n`);
  const prompts: string[] = [];
  const spawn = async ({ cwd, prompt }: Parameters<typeof spawnWorker>[0]) => {
    prompts.push(prompt);
    const save = (text: string) => { mkdirSync(dirname(join(cwd, FILE)), { recursive: true }); writeFileSync(join(cwd, FILE), text); };
    if (prompts.length === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    if (prompts.length === 2) save(REFUSED);
    // The worker runs the commands its prompt lists, with the tools it has, and repairs what one of them misses.
    const asked = shell ? prompt.split("\n").filter((line) => line.startsWith("    grep ")) : [];
    const missed = asked.some((command) => spawnSync("bash", ["-c", command], { cwd }).status !== 0) || prompts.length > 2;
    if (missed && repairs) save(REPAIRED);
    return worker("REPORT\nCOMMIT_MESSAGE: fix(triage): the judge stops refusing\n");
  };
  const runPushGate: PreopenGateOptions["runPushGate"] = async () => ({ kind: "skipped", reason: "fixture" });
  let end: unknown;
  await withLiveWritesAllowed(() => runUntilPush("D", {
    spawn,
    prOpenProofRunner: async (proof: string, _head: unknown, cwd: string) => {
      const parsed = parseWhitelistedProof(proof)!;
      return { status: spawnSync(parsed.command, parsed.args, { cwd }).status, stdout: "", stderr: "" };
    },
  }, { root, installRoot: REPO_ROOT, claudeBin: "/bin/true", runPushGate })).catch((error: unknown) => { end = error; });
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    prompts, end: String(end), repairs: rows.filter((r) => r.step === "implement.preopen_continued").length,
    gates: rows.filter((r) => r.step === "implement.preopen_gate").map((r) => [r.result, (r.failed as string[]).map((step) => step.split(":")[0])]),
  };
}

test("W1-T19391: preopen:filed-proof is prevented, not retried", async (t) => {
  const ran = await build(t, true, true);
  assert.deepEqual(ran.gates, [["pass", []]], ran.end);
  assert.equal(ran.repairs, 0, "no second model round is spent");
  assert.match(ran.end, new RegExp(STOP_AT_PUSH), "the build goes on to its push");
});

test("W1-T19391: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const ran = await build(t, false, true);
  assert.deepEqual(ran.gates, [["fail", ["filed-proof"]], ["pass", []]], ran.end);
  assert.equal(ran.repairs, 1);
  assert.ok(ran.prompts.at(-1)!.includes(PROOF), "the worker is told which proof");

  const left = await build(t, true, false);
  assert.deepEqual(left.gates.map(([result]) => result), ["fail", "fail"], "a proof the worker leaves is refused each time, never hidden");
});

test("each text proof a worker may see is listed as the exact command the check runs", () => {
  const proofs = [`grep: it's "here" $(id) in docs/a.md`, "grep: twice in docs/a.md >= 2", "grep-absent: gone in docs/b.md", "unit test: a title", "prose"];
  const lines = filedTextProofLines(proofs.map((proof) => ({ claim: "c", proof })));
  assert.deepEqual(lines.filter((line) => line.startsWith("    ")), [
    `    grep -arn -- 'it'\\''s "here" $(id)' docs/a.md`,
    "    grep -arn -- 'twice' docs/a.md  # at least 2 lines",
    "    grep -arn -- 'gone' docs/b.md  # must print nothing",
  ]);
  assert.deepEqual(filedTextProofLines([{ claim: "c", proof: "unit test: a title" }, { claim: "c", proof: PROOF, satisfied_by: "https://github.com/o/r/pull/1" }]), []);

  const task = { id: "D", title: "t", acceptance: [{ claim: "c", proof: PROOF }, { claim: "hidden", proof: "grep: a held-out text in docs/c.md", holdout: true }] } as unknown as Task;
  const prompt = renderImplementPromptWithParts(task, "", "R", "", "", "", "", true).prompt;
  assert.ok(prompt.split("\n").includes(`    grep -arn -- 'test("D: machine_judge.refused no longer recurs"' ${FILE}`));
  assert.ok(!prompt.includes("a held-out text"), "a held-out criterion stays unseen");
  assert.ok(!renderImplementPromptWithParts(task, "", "R").prompt.includes("TEXT PROOFS"), "a worker that opens its own pull request is told as before");
});
