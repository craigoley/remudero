// A `unit test:` proof whose title starts with a dash runs, and a run node refuses is not read as a timeout.
//
// OBSERVED 2026-12-19 on core #22837: four proofs titled "unit test: --check ..." were run as
// `node --test ... --test-name-pattern --check... <files>`. MEASURED on node 24.24.0: node prints
// "node: --test-name-pattern requires an argument", exits 9 and runs nothing, while the one-value form
// `--test-name-pattern=--check...` runs and passes the same test. The reviewer read the empty stdout as a
// name-filtered run cut short before its summary, "inconclusive under host load", on an idle host.
//
// Every run below is the real node, spawned by the production spawner (unsandboxed: the fixtures are owned).
// The fixture files need neither the checkout's TypeScript loader nor its temp hygiene import, so only those
// `--import` pairs are dropped from the argv the reviewer built; the name filter reaches node untouched.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  defaultAsyncProofSpawner,
  defaultProofSpawner,
  execWhitelistedProof,
  execWhitelistedProofAsync,
  judgeReview,
  nameFilteredOutcome,
  parseWhitelistedProof,
  setProofSandboxForTests,
  type AsyncProofSpawner,
  type ProofSpawner,
  type ReviewEvidence,
  type WhitelistedProof,
} from "#src/lib/review.js";

const checkout = mkdtempSync(join(tmpdir(), "rmd-dash-title-"));
mkdirSync(join(checkout, "test"));
setProofSandboxForTests({ mode: "unsandboxed", reason: "owned node:test fixtures" });
after(() => {
  setProofSandboxForTests();
  rmSync(checkout, { recursive: true, force: true });
});

// Core #22837's proof title shape, a sibling dash title that fails, and two plain titles.
const DASH_TITLE = "--check exits zero on a match";
const PLAIN_TITLE = "a plain title exits zero on a match";
const PLAIN_FAILING = "a plain title that fails";
const FILE = "test/check.test.ts";
writeFileSync(join(checkout, FILE), [
  'import { test } from "node:test";',
  `test(${JSON.stringify(DASH_TITLE)}, () => {});`,
  'test("--check refuses a miss", () => { throw new Error("the name filter let a sibling test run"); });',
  `test(${JSON.stringify(PLAIN_TITLE)}, () => {});`,
  `test(${JSON.stringify(PLAIN_FAILING)}, () => { throw new Error("a real failure"); });`,
  "",
].join("\n"));

function fixtureArgs(args: readonly string[]): string[] {
  return args.filter((arg, i) => arg !== "--import" && args[i - 1] !== "--import");
}

interface SeenRun { args: string[]; stdout?: string; stderr?: string }
const seen: SeenRun[] = [];
const realNode: ProofSpawner = (command, args, cwd, timeoutMs) => {
  const run: SeenRun = { args: fixtureArgs(args) };
  seen.push(run);
  try {
    run.stdout = defaultProofSpawner(command, run.args, cwd, timeoutMs);
    return run.stdout;
  } catch (error) {
    run.stderr = String((error as { stderr?: unknown }).stderr ?? "");
    throw error;
  }
};
const realNodeAsync: AsyncProofSpawner = (command, args, cwd, timeoutMs, timedChild, signal) =>
  defaultAsyncProofSpawner(command, fixtureArgs(args), cwd, timeoutMs, timedChild, signal);

/** origin/main's argv for a bare title: the title as its own value after `--test-name-pattern`. */
function twoValueProof(title: string): WhitelistedProof {
  return {
    kind: "test",
    command: "node",
    args: ["--test", "--test-reporter=tap", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
      "--test-name-pattern", title, "test/**/*.test.ts"],
    label: title,
    nameFiltered: true,
  };
}

function judged(proof: string, exec: NonNullable<ReviewEvidence["execProof"]>) {
  const evidence: ReviewEvidence = {
    diff: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n",
    report: "the check exits zero on a match",
    headCheckoutDir: checkout,
    sampleLoad: () => ({ load1: 0.1 }),
    execProof: exec,
  };
  const result = judgeReview([{ claim: "the check exits zero on a match", proof }], evidence);
  return { state: result.state, criterion: result.criteria[0]! };
}

test("W1-T17454 criterion 1: a unit test proof titled --check runs under that title as node's name filter and passes", () => {
  const proof = parseWhitelistedProof(`unit test: ${DASH_TITLE}`);
  assert.ok(proof?.nameFiltered, "a dash title is still a name-filtered proof");
  seen.length = 0;
  assert.equal(execWhitelistedProof(proof, checkout, undefined, realNode), "pass");
  assert.equal(seen.length, 1, "node ran once");
  assert.equal(seen[0]!.stderr, undefined, "node accepted the argv");
  assert.ok(seen[0]!.args.includes(`--test-name-pattern=${DASH_TITLE}`), seen[0]!.args.join(" "));
  // The filter selected the title alone: the failing "--check refuses a miss" in the same file never ran.
  assert.match(seen[0]!.stdout ?? "", /^# pass 1$/m);
  assert.match(seen[0]!.stdout ?? "", /^# fail 0$/m);

  const { criterion } = judged(`unit test: ${DASH_TITLE}`, (w, cwd) => execWhitelistedProof(w, cwd, undefined, realNode));
  assert.equal(criterion.proof_exec, "executed_pass", criterion.reason);
});

test("W1-T17454 criterion 2: a name-filtered run node refuses before any test runs names node's message, not a timeout or load", async () => {
  // origin/main's two-value argv, run by the real node: node's own refusal is the input, never a typed copy.
  seen.length = 0;
  let thrown: unknown;
  try {
    execWhitelistedProof(twoValueProof(DASH_TITLE), checkout, undefined, realNode);
  } catch (error) {
    thrown = error;
  }
  assert.equal(seen.length, 1, "node ran once");
  const refusal = seen[0]!.stderr?.split("\n").find((line) => line.startsWith("node: "));
  assert.ok(refusal, `node refused the two-value argv on stderr: ${seen[0]!.stderr}`);
  assert.equal(seen[0]!.stdout, undefined, "and wrote no TAP output");
  assert.ok(thrown instanceof Error, "the refused run is not a verdict");
  assert.ok(thrown.message.includes(refusal), thrown.message);
  assert.doesNotMatch(thrown.message, /timeout|truncated|load/i);

  // The review lane's asynchronous executor replays the same child result through the same classifier.
  await assert.rejects(execWhitelistedProofAsync(twoValueProof(DASH_TITLE), checkout, undefined, realNodeAsync),
    (error: Error) => error.message.includes(refusal) && !/timeout|truncated|load/i.test(error.message));

  const { state, criterion } = judged(`unit test: ${DASH_TITLE}`,
    (_w, cwd) => execWhitelistedProof(twoValueProof(DASH_TITLE), cwd, undefined, realNode));
  assert.notEqual(criterion.proof_exec, "inconclusive_load", criterion.reason);
  assert.equal(criterion.proof_exec, "exec_error", criterion.reason);
  assert.equal(criterion.proof_skip, "node-refused");
  assert.ok(criterion.reason.includes(refusal), criterion.reason);
  assert.doesNotMatch(criterion.reason, /proof timeout|truncated|inconclusive under host load/);
  assert.notEqual(state, "pending", "a refused run never holds the review for lower load");
});

test("W1-T17454 criterion 3: a title without a leading dash keeps origin/main's argv and outcomes, and a cut-short run stays inconclusive", () => {
  for (const title of [PLAIN_TITLE, PLAIN_FAILING, "a title with (parens) and a . dot"]) {
    const proof = parseWhitelistedProof(`unit test: ${title}`);
    assert.ok(proof);
    const expected = twoValueProof(title).args;
    expected[expected.indexOf("--test-name-pattern") + 1] = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.deepEqual(proof.args, expected, `origin/main's argv for "${title}"`);
  }
  seen.length = 0;
  assert.equal(execWhitelistedProof(parseWhitelistedProof(`unit test: ${PLAIN_TITLE}`)!, checkout, undefined, realNode), "pass");
  assert.equal(execWhitelistedProof(parseWhitelistedProof(`unit test: ${PLAIN_FAILING}`)!, checkout, undefined, realNode), "fail");
  assert.equal(execWhitelistedProof(parseWhitelistedProof("unit test: a title no test carries")!, checkout, undefined, realNode),
    "no-match");

  // A real run's TAP, cut before its trailing summary, with no stderr or with a stderr that is not a node refusal.
  const full = seen[0]!.stdout ?? "";
  const cut = full.slice(0, full.indexOf("\n# tests"));
  assert.ok(cut.length > 0 && !/^# duration_ms/m.test(cut), "the cut run has output and no summary");
  const unmatched = cut.split("\n").filter((line) => !line.includes(PLAIN_TITLE)).join("\n");
  assert.notEqual(unmatched.trim(), "", "the cut run still carries TAP output");
  for (const [stdout, stderr] of [["", ""], [unmatched, ""], [unmatched, "(node:4242) Warning: a process warning\n"],
    [unmatched, "node: a line after TAP output started\n"]] as const) {
    assert.throws(() => nameFilteredOutcome(stdout, stderr), /proof timeout/, `stdout ${JSON.stringify(stdout.slice(0, 40))}`);
  }
  const truncated: ProofSpawner = (command, args, cwd, timeoutMs) => {
    realNode(command, args, cwd, timeoutMs);
    return unmatched;
  };
  const { state, criterion } = judged(`unit test: ${PLAIN_TITLE}`, (w, cwd) => execWhitelistedProof(w, cwd, undefined, truncated));
  assert.equal(criterion.proof_exec, "inconclusive_load", criterion.reason);
  assert.equal(criterion.proof_skip, "incomplete-run");
  assert.equal(state, "pending");
});
