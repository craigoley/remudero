import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";

import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { planRoundExhaustedRemedy, proofLineOf, type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { addedLinesFromPullFiles, buildSweepEffects } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// W1-T14506. W1-T14454 proved a plan file whose path names no task id by `grep: . in <path>`, which also holds on main. The
// rebuild now proves it by a line the pull request adds to that file, read through the optional host read.

const PR = 427;
const PR_URL = `https://github.com/o/remudero-ops/pull/${PR}`;
const HEAD = "4".repeat(40);
const NOW_ISO = "2026-11-23T11:35:00.000Z";
const REFUSAL = "scripts/lint-plan-precheck.mjs is absent from the tree";
const WITH_ID = "plan/tasks.d/W1-T13900-a-filed-task.yaml";
const RECORD = "plan/tasks.d/w1-t13049-flake-incident.yaml";
const INDEX = "plan/MASTER-INDEX.md";
const PLAN_FILES = [WITH_ID, RECORD, INDEX];
const HELD_ID = "W1-T99427";

const scratch = (t: TestContext, name: string): string => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

/** `grep: <pattern> in <path>`, run the way the review executor runs it: `grep -arn -- <pattern> <path>`. */
function grepProofHolds(root: string, proof: string): boolean {
  const body = /^grep: (.+) in (\S+)$/.exec(proof.trim());
  assert.ok(body, `a dialect grep proof: ${proof}`);
  return spawnSync("grep", ["-arn", "--", body[1]!, body[2]!], { cwd: root, stdio: "ignore" }).status === 0;
}

/** The production sweep's parkedPr effect files the held rebuild; only its GitHub and git writes are spied. */
async function rebuild(t: TestContext, hostPatch: Partial<ParkedPrHost>, readJson?: (args: string[]) => Promise<unknown>):
Promise<{ held: Record<string, unknown>; landed: TaskFileInput }> {
  const landed: TaskFileInput[][] = [];
  const root = scratch(t, "held-plan-rebuild-added");
  const effects = buildSweepEffects({ owner: "o", repo: "remudero-ops", repoRoot: root,
    config: { claudeBin: "claude", root } as never, ledgerPath: join(root, "ledger.ndjson"), runId: "w1-t14506",
    plan: { tasks: [], byId: new Map() } as never, log: () => {}, reloadPlanForFixImpl: () => undefined,
    readJsonImpl: readJson ?? (async () => assert.fail("no GitHub read")) });
  assert.ok(effects.parkedPr, "the production sweep effects wire the remedy");
  const host: ParkedPrHost = { ...effects.parkedPr,
    reserveTaskId: () => HELD_ID,
    landTaskFiles: async files => { landed.push([...files]); return { prUrl: "https://github.com/o/remudero-ops/pull/429" }; },
    closePr: async () => {},
    readPrFiles: async () => PLAN_FILES,
    ...hostPatch };
  const out = await planRoundExhaustedRemedy({ prNumber: PR, prUrl: PR_URL, headSha: HEAD, isPlanFiling: true, unmetCriteria: [] },
    { redChecks: ["ops-gate"], violations: [], refusal: REFUSAL }, [], host,
    { runId: "w1-t14506", ledgerTaskId: `PR-${PR}`, nowIso: NOW_ISO, append: () => {} });
  assert.equal(out.error, undefined, out.reason);
  assert.equal(landed.length, 1, "one landing files the held rebuild");
  const file = landed[0]![0]!;
  const seq = parse(file.content) as Record<string, unknown>[];
  return { held: seq[0]!, landed: file };
}

const proofsOf = (held: Record<string, unknown>): string[] => (held.acceptance as { proof: string }[]).map(c => c.proof);
const proofFor = (held: Record<string, unknown>, path: string): string => {
  const found = proofsOf(held).filter(p => p.endsWith(` in ${path}`));
  assert.equal(found.length, 1, `exactly one proof names ${path}`);
  return found[0]!;
};

test("W1-T14506 criterion 1: a plan file with no task id is proven by a grep of a line the pull request adds, escaped as a basic regex", async (t: TestContext) => {
  const recordLine = "title: the flake [W1-T13049] ran 3.5x* faster ^ $5";
  const { held } = await rebuild(t, { readPrAddedLines: async () => ({
    [RECORD]: ["", "---", "  ", recordLine, "id: W1-T13049"],
    [INDEX]: ["#", "# Master index of the plan"],
    [WITH_ID]: ["id: W1-T13900"],
  }) });
  const escaped = "title: the flake \\[W1-T13049\\] ran 3\\.5x\\* faster \\^ \\$5";
  assert.equal(proofFor(held, RECORD), `grep: ${escaped} in ${RECORD}`, "blank and lone-punctuation lines are skipped, the rest escaped");
  assert.equal(proofFor(held, INDEX), `grep: # Master index of the plan in ${INDEX}`);
  assert.ok(proofsOf(held).includes(`grep: id: W1-T13900 in ${WITH_ID}`), "a path with a task id keeps its id proof");

  // The proof is load-bearing as a basic regex: it fails on an absent file and on a file without the line, and holds on main's copy of the line.
  const root = scratch(t, "held-plan-rebuild-added-grep");
  const proof = proofFor(held, RECORD);
  assert.equal(grepProofHolds(root, proof), false, "absent file");
  mkdirSync(join(root, dirname(RECORD)), { recursive: true });
  writeFileSync(join(root, RECORD), "id: W1-T13049\ntitle: something else\n");
  assert.equal(grepProofHolds(root, proof), false, "a file that carries other text does not hold the proof");
  writeFileSync(join(root, RECORD), `id: W1-T13049\n${recordLine}\n`);
  assert.equal(grepProofHolds(root, proof), true, "the file that carries the added line holds it");

  // The proof names no " in " of its own: a candidate line with one is skipped for the next.
  assert.equal(proofLineOf(["name: a bug in the sweep", "name: a bug"]), "name: a bug");
  assert.equal(proofLineOf(["a \\ b"]), "a \\\\ b");
  for (const proofText of proofsOf(held)) assert.equal(proofText.split(" in ").length, 2, `${proofText} reads as one pattern and one path`);
});

test("W1-T14506 criterion 1: the production host reads the added lines from the pull files endpoint's patches", async (t: TestContext) => {
  const reads: string[][] = [];
  const { held } = await rebuild(t, {}, async args => {
    reads.push(args);
    return [[{ filename: RECORD, patch: "@@ -0,0 +1,3 @@\n+\n+id: W1-T13049\n+title: the flake record\n context\n-removed" },
      { filename: INDEX, patch: "@@ -1 +1,2 @@\n # Index\n+- [flake](plan/flake.md)" }, { filename: WITH_ID }]];
  });
  assert.deepEqual(reads, [["api", "--paginate", "--slurp", "repos/o/remudero-ops/pulls/427/files?per_page=100"]]);
  assert.equal(proofFor(held, RECORD), `grep: id: W1-T13049 in ${RECORD}`);
  assert.equal(proofFor(held, INDEX), `grep: - \\[flake\\](plan/flake\\.md) in ${INDEX}`);
  assert.deepEqual(addedLinesFromPullFiles([[{ filename: "a", patch: "@@ -1 +1 @@\n-x\n+y\n+++z\n\\ No newline at end of file" },
    { filename: "b" }, null, { patch: "+x" }]]), { a: ["y", "++z"], b: [] });
  assert.throws(() => addedLinesFromPullFiles({}), /did not return an array/);
});

test("W1-T14506 criterion 2: an unreadable patch or a file that adds no line falls back to grep: . and every proof stays grep: or unit test:", async (t: TestContext) => {
  const cases: [string, Partial<ParkedPrHost>, (args: string[]) => Promise<unknown>][] = [
    ["a host with no reader", {}, async () => assert.fail("no GitHub read")],
    ["a reader that throws", { readPrAddedLines: async () => { throw new Error("rate limited"); } }, async () => assert.fail("unused")],
    ["a read of the endpoint that fails", {}, async () => { throw new Error("502"); }],
    ["a payload that is no array", {}, async () => ({ message: "Not Found" })],
    ["files that add nothing usable", { readPrAddedLines: async () => ({ [RECORD]: [], [INDEX]: ["", "---", " in "] }) },
      async () => assert.fail("unused")],
  ];
  for (const [name, patch, readJson] of cases) {
    const hostPatch = name === "a host with no reader" ? { readPrAddedLines: undefined } : patch;
    const { held, landed } = await rebuild(t, hostPatch, readJson);
    assert.equal(proofFor(held, RECORD), `grep: . in ${RECORD}`, name);
    assert.equal(proofFor(held, INDEX), `grep: . in ${INDEX}`, name);
    for (const proof of [...proofsOf(held), landed.proof]) assert.match(proof, /^(grep|unit test): /, `${name}: ${proof}`);
    assert.doesNotMatch(landed.content, /manual-check/, name);
  }
});

test("W1-T14506 criterion 3: invariant:a-rebuild-still-asks-the-operator, the question, source_pr, files, title, verify and risk are as on origin/main", async (t: TestContext) => {
  const withLines = await rebuild(t, { readPrAddedLines: async () => ({ [RECORD]: ["id: W1-T13049"], [INDEX]: ["# Index"] }) });
  const without = await rebuild(t, { readPrAddedLines: undefined });
  for (const { held } of [withLines, without]) {
    assert.equal(held.title, `Rebuild the plan filing of pull request ${PR} (held rebuild)`);
    assert.deepEqual(held.files, [...PLAN_FILES].sort());
    assert.deepEqual(held.needs_input, {
      question: `Pull request ${PR_URL} is a plan filing that cannot merge without your input: the plan-scoped round is exhausted, ` +
        "so the plan filing is closed and rebuilt as a held task. What it needs: the plan-scoped round on this plan filing is " +
        `exhausted. Red gates: ops-gate. Refusal: ${REFUSAL}`,
      source_pr: PR_URL, asked_at: NOW_ISO,
    });
    assert.equal(held.verify, "auto");
    assert.equal(held.risk, "medium");
    assert.deepEqual(Object.keys(held), ["id", "title", "repo", "type", "verify", "risk", "files", "status", "attempts", "acceptance",
      "needs_input", "rationale"]);
    assert.deepEqual((held.acceptance as { claim: string }[]).map(c => c.claim),
      [...PLAN_FILES].sort().map(path => `${path} carries the plan change of ${PR_URL}, and the plan gates pass on it`));
  }
  assert.deepEqual(withLines.held.needs_input, without.held.needs_input);
  assert.equal(withLines.landed.proof, `grep: id: ${HELD_ID} in ${withLines.landed.relPath}`);
});
