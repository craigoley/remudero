/**
 * W1-T19172 — the pre-open self-check hands the builder each filed proof the pull request's opener would refuse.
 *
 * The opener refused 33 finished builds from 2026-12-22 to 26. On 15 of the 21 with a self-check, that had read "clear": it
 * ran no proof at the merge base, and a recorded refusal lost to a reviewer's PASS. Criteria 1 to 3 run the real
 * check-proof child in a linked worktree with a fake reviewer that passes everything. No model or network is reached.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { maybeRunImplementSelfCheck } from "#src/cli/commands/run-task-verb.js";
import type { Config } from "#src/lib/config.js";
import { decideFixSelfCheck, recordSelfCheckProofs, selfCheckProofBase, withRefusedProofs, type SelfCheckProofRunner } from "#src/lib/fix-self-check.js";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** Only a repository with a registered test suite runs a `unit test:` proof. */
const TARGET = { owner: "craigoley", repo: "remudero" };
const MAIN = {
  "package.json": '{"type":"module","imports":{"#src/*":"./src/*"}}\n', "test/setup/tmp-hygiene.ts": "export {};\n",
  "src/parse.ts": "export const parse = (row: string): string => row;\n",
};
const suite = (title: string, body: string) =>
  `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { parse } from "#src/parse.js";\ntest(${title}, () => { ${body} });\n`;
const put = (dir: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
const commit = (repo: GitRepo, files: Record<string, string>) => {
  put(repo.dir, files);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "feat: fixture");
};

/** A build's linked worktree: `built` is committed on its branch, above an `origin/main` that holds {@link MAIN}. */
function build(t: TestContext, built: Record<string, string>): GitRepo {
  const main = gitRepo({ scope: t, kind: "w1t19172" });
  // The packages link is committed, so the base checkout has it too: on Linux a proof's sandbox mounts only its own checkout's link.
  symlinkSync(join(REPO_ROOT, "node_modules"), join(main.dir, "node_modules"));
  commit(main, MAIN);
  main.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const tree = main.addWorktree(join(ownedFixtureDir(t, "w1t19172-tree").dir, "wt"), "run-W1-T9-1");
  commit(tree, built);
  return tree;
}

/** The self-check as a build runs it, with a reviewer that passes every criterion. `repair` is the builder's next turn. */
async function selfCheck(tree: GitRepo, acceptance: AcceptanceCriterion[], repair: () => void, runProof?: SelfCheckProofRunner) {
  const handedBack: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const outcome = await maybeRunImplementSelfCheck({
    runner: async () => ({ transcript: acceptance.map((_, i) => `REVIEW_VERDICT ${i + 1}: PASS`).join("\n") }),
    gateRan: true, workerOpenedPr: false, task: { id: "W1-T9", acceptance }, ...TARGET, worktreePath: tree.dir,
    reviewerMount: { model: "opus", effort: "high", maxTurns: 40, provider: "claude" }, settingsFile: "/s.json",
    config: { root: "/r" } as Config, runId: "R", taskId: "W1-T9", headSha: () => tree.git("rev-parse", "HEAD"), runProof,
    continueWorker: async (lines) => { handedBack.push(lines.join("\n")); repair(); return true; },
    log: (step, row) => { rows.push({ step, ...row }); },
  });
  return { outcome, handedBack, rows };
}

test("W1-T19172 criterion 1: a proof that also passes on main goes back to the builder although the reviewer passed it", async (t) => {
  const title = '"a torn row is refused"';
  const tree = build(t, { "src/parse.ts": 'export const parse = (row: string): string => { if (row === "") throw new Error("torn"); return row; };\n',
    "test/parse/parse.test.ts": suite(title, 'assert.equal(parse("a"), "a");') });
  const { outcome, handedBack, rows } = await selfCheck(tree, [{ claim: "a torn row is refused", proof: "unit test: a torn row is refused" }],
    () => commit(tree, { "test/parse/parse.test.ts": suite(title, 'assert.throws(() => parse(""), /torn/);') }));
  assert.equal(handedBack.length, 1, JSON.stringify(rows));
  assert.match(handedBack[0]!, /criterion 1: a torn row is refused\n {2}reviewer: The pull request cannot open: its filed proof `unit test: a torn row is refused` also passes on main/);
  assert.deepEqual(outcome, { state: "clear", checks: 2, continuations: 1 });
  assert.deepEqual(rows.map((r) => [r.state, r.uncleared_indices, r.proof_refused_indices]), [["uncleared", [1], [1]], ["clear", [], undefined]]);
});

test("W1-T19172 criterion 2: a filed title no test holds goes back to the builder although the reviewer passed it", async (t) => {
  const proof = "unit test: the parser's torn row is refused";
  const source = 'export const parse = (row: string): string => { if (row === "") throw new Error("torn"); return row; };\n';
  const body = 'assert.throws(() => parse(""), /torn/);';
  const tree = build(t, { "src/parse.ts": source, "test/parse/parse.test.ts": suite("'the parser\\'s torn row is refused'", body) });
  const { outcome, handedBack } = await selfCheck(tree, [{ claim: "a torn row is refused", proof }],
    () => commit(tree, { "test/parse/parse.test.ts": suite('"the parser\'s torn row is refused"', body) }));
  assert.equal(handedBack.length, 1);
  assert.match(handedBack[0]!, /names a test title that no test file holds\. Write that title in one test, character for character/);
  assert.deepEqual(outcome, { state: "clear", checks: 2, continuations: 1 });
});

test("W1-T19172 criterion 3: a grep proof that matches only comments goes back to the builder although the reviewer passed it", async (t) => {
  const tree = build(t, { "src/parse.ts": "// tornRow is refused here\nexport const parse = (row: string): string => row.trim();\n" });
  const { outcome, handedBack } = await selfCheck(tree, [{ claim: "a torn row is named", proof: "grep: tornRow in src/parse.ts" }],
    () => commit(tree, { "src/parse.ts": "export const tornRow = '';\nexport const parse = (row: string): string => row.trim();\n" }));
  assert.equal(handedBack.length, 1);
  assert.match(handedBack[0]!, /matches only comments\. The code your change adds must hold that text/);
  assert.deepEqual(outcome, { state: "clear", checks: 2, continuations: 1 });
});

test("W1-T19172 criterion 4: a build whose proofs the opener accepts gets no extra turn, and a guard proof runs at the head only", async (t) => {
  const tree = build(t, { "src/new.ts": "export const added = 1;\n" });
  const mergeBase = tree.git("rev-parse", "refs/remotes/origin/main");
  const bases: unknown[] = [];
  const { outcome, handedBack } = await selfCheck(tree, [{ claim: "it is added", proof: "grep: added in src/new.ts" },
    { claim: "invariant:parse-stays", proof: "grep: parse in src/parse.ts", kind: "guard" } as AcceptanceCriterion], () => {},
  async (_proof, _tree, _target, _timeoutMs, base) => { bases.push(base); return { status: 0, stdout: "verdict:    pass\n" }; });
  assert.deepEqual(outcome, { state: "clear", checks: 1, continuations: 0 });
  assert.deepEqual([handedBack, bases], [[], [mergeBase, undefined]]);
});

test("W1-T19172 criterion 5: a build that changes only tests is not asked to make its test fail on main", async (t) => {
  const tree = build(t, { "test/parse/parse.test.ts": suite('"a row is kept"', 'assert.equal(parse("a"), "a");') });
  assert.equal(await selfCheckProofBase(tree.dir), undefined);
  const { outcome, handedBack } = await selfCheck(tree, [{ claim: "a row is kept", proof: "unit test: a row is kept" }], () => {});
  assert.deepEqual([outcome, handedBack], [{ state: "clear", checks: 1, continuations: 0 }, []]);
  // An edit the build has not committed counts as part of it, and an unreadable base leaves the proofs at the head.
  put(tree.dir, { "src/untracked.ts": "export {};\n" });
  assert.equal(await selfCheckProofBase(tree.dir), tree.git("rev-parse", "refs/remotes/origin/main"));
  assert.equal(await selfCheckProofBase(tree.dir, "origin/gone"), undefined);
});

test("a test-only build hears that its grep proof matches only comments", async (t) => {
  // W1-T18231's finished build wrote its filed marker as a comment. The check recorded that, said nothing, and the open was refused.
  const file = "test/parse/parse.test.ts";
  const tree = build(t, { [file]: `// PARSE_KEEPS_ROWS\n${suite('"a row is kept"', 'assert.equal(parse("a"), "a");')}` });
  assert.equal(await selfCheckProofBase(tree.dir), undefined, "the control: this build's proofs run at the head only");
  const { outcome, handedBack, rows } = await selfCheck(tree, [{ claim: "the marker is there", proof: `grep: PARSE_KEEPS_ROWS in ${file}` }],
    () => commit(tree, { [file]: suite('"PARSE_KEEPS_ROWS: a row is kept"', 'assert.equal(parse("a"), "a");') }));
  assert.equal(handedBack.length, 1, JSON.stringify(rows));
  assert.match(handedBack[0]!, /matches only comments\. The code your change adds must hold that text/);
  assert.deepEqual(outcome, { state: "clear", checks: 2, continuations: 1 });
});

test("a guard's grep proof that matches only comments goes back to the builder", async (t) => {
  const tree = build(t, { "src/new.ts": "// addedGuard\nexport const added = 1;\n" });
  const { handedBack } = await selfCheck(tree, [{ claim: "it is added", proof: "grep: added = in src/new.ts" },
    { claim: "invariant:the-guard-stays", proof: "grep: addedGuard in src/new.ts", kind: "guard" } as AcceptanceCriterion],
  () => commit(tree, { "src/new.ts": "export const addedGuard = 1;\nexport const added = 1;\n" }));
  assert.equal(handedBack.length, 1);
  assert.match(handedBack[0]!, /criterion 2: invariant:the-guard-stays\n {2}reviewer: .*matches only comments/);
});

test("W1-T19172 criterion 6: a proof run that reached no verdict sends nothing back to the builder", async (t) => {
  const tree = build(t, { "src/new.ts": "export const added = 1;\n" });
  const criteria = [{ claim: "a", proof: "grep: added in src/new.ts" }, { claim: "b", proof: "grep: other in src/new.ts" }];
  const refusals = async (second: Awaited<ReturnType<SelfCheckProofRunner>>) => {
    const evidence = await recordSelfCheckProofs({ criteria, worktreePath: tree.dir, headSha: tree.git("rev-parse", "HEAD"), target: TARGET,
      mergeBase: "base", runProof: async (proof) => proof.includes("added") ? { status: 0, stdout: "verdict:    pass\n" } : second });
    assert.equal(evidence.state, "recorded");
    return evidence.state === "recorded" ? evidence.refusals.map((r) => r.criterionIndex) : [];
  };
  for (const run of [{ status: 4 }, { status: null, signal: "SIGKILL" as const }, { status: 3, error: "timed out" }, { status: 1, stderr: "Error: crash" },
    { status: 3, stdout: "verdict:    no-match\ncause:      collected-nothing\n" }]) {
    assert.deepEqual(await refusals(run), [], JSON.stringify(run));
  }
  assert.deepEqual(await refusals({ status: 3, stdout: "verdict:    no-match\n" }), [2], "the control: a missing title is a refusal");
});

test("W1-T19172: the builder reads both the reviewer's reason and the refused proof's", () => {
  const criteria = [{ claim: "a", proof: "grep: a in a.ts" }, { claim: "b", proof: "grep: b in b.ts" }];
  const judged = decideFixSelfCheck("REVIEW_VERDICT 1: PASS\nREVIEW_VERDICT 2: FAIL (a) b is missing", criteria);
  assert.equal(withRefusedProofs(judged, []), judged);
  const both = withRefusedProofs(judged, [{ criterionIndex: 2, claim: "b", clause: "refused b" }, { criterionIndex: 1, claim: "a", clause: "refused a" }]);
  assert.deepEqual([both.state, both.clearedCount, both.unclearedIndices], ["uncleared", 0, [1, 2]]);
  assert.deepEqual(both.workerItems.map((i) => i.clause), ["refused a", "(a) b is missing\n  refused b"]);
});

test("W1-T19172: the evidence names the base only on a criterion that also ran there", async (t) => {
  const tree = build(t, { "src/new.ts": "export const added = 1;\n" });
  const evidence = await recordSelfCheckProofs({ worktreePath: tree.dir, headSha: tree.git("rev-parse", "HEAD"), target: TARGET, mergeBase: "abc",
    criteria: [{ claim: "a", proof: "grep: added in src/new.ts" }, { claim: "g", proof: "grep: added in src/new.ts", kind: "guard" } as AcceptanceCriterion],
    runProof: async () => ({ status: 0, stdout: "verdict:    pass\n" }) });
  assert.ok(evidence.state === "recorded");
  const written = JSON.parse(readFileSync(evidence.path, "utf8")) as { baseProvided: boolean; criteria: { base?: string }[] };
  assert.deepEqual([written.baseProvided, written.criteria.map((c) => c.base)], [true, ["abc", undefined]]);
});
