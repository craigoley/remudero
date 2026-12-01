/**
 * W1-T13351 — A REPAIR PROOF THAT PASSES AT THE BASE IS REPLACED BEFORE THE PR OPENS.
 *
 * 2026-11-17: ubuntu-latest moved to ubuntu-26.04, which ships bwrap, and test/proof-spawner-env-isolation.test.ts went
 * red in CI. The red-main lane opened #19011 with `unit test:` of that suite, but inside the proof sandbox the suite
 * passes at the base too, so the required proof-discrimination gate graded both proofs executed_stale and refused the
 * correct repair. These cases replay that body against the grading step and its real check-proof executor.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { type BaseProofGrade, mainRepairAcceptanceFor, mainRepairRevertCriteria, withoutStaleRepairProofs } from "#src/lib/main-repair-acceptance.js";
import { CHECK_PROOF_EXIT } from "#src/lib/check-proof.js";
import { renderAcceptanceBlock } from "#src/lib/plan-pr-emitter.js";
import { checkProofBaseGrader, gradeFromCheckProofExit, runCheckProofChild } from "#src/lib/repair-proof-grader.js";
import { execWhitelistedProof, execWhitelistedProofAsync, judgeCriterion, memoizeAsyncProofExecutor, parseAcceptanceBlock, parseWhitelistedProof, resolveProofTestPath } from "#src/lib/review.js";
import { executeFileStateCheckCli, fileLineCount, fileStateProofText, readRevertProofText, readRevertTreeChecks } from "#src/lib/file-state-proof.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { makeRuntimeFixture } from "#test/helpers/native-runtime-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SUITE = "test/proof-spawner-env-isolation.test.ts";
const CONTAINMENT = "test/containment.test.ts";
const COMMENT = "// bwrap sets PWD to its --chdir target.";
const CODE = 'const SANDBOX_CHDIR_ENV = "PWD";';

const diffOf = (path: string, added: string[]): string =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,0 +1,${added.length} @@`, ...added.map((l) => `+${l}`), ""].join("\n");

/** #19011's body as the dispatcher opened it. */
const BODY_19011 = [
  "Repairs `main`, red since `9be1ffbcb82a`.",
  "",
  "Acceptance:",
  `- ${SUITE} passes again on the repaired head | unit test: ${SUITE}`,
  `- ${CONTAINMENT} passes again on the repaired head | unit test: ${CONTAINMENT}`,
  "",
  "Remudero-Task: main-repair-9be1ffbcb82a",
  "",
].join("\n");

const grades = (byProof: Record<string, BaseProofGrade>) => async (proof: string): Promise<BaseProofGrade> => byProof[proof] ?? "unknown";

test("tracked-file proofs compare exact committed lines and literal paths", async (t) => {
  const repo = gitRepo({ scope: t });
  const line = "  const a = 'x | y';";
  writeFileSync(join(repo.dir, "code.txt"), `${line}\n${line}\n${line.trim()}\n`);
  writeFileSync(join(repo.dir, "removed.txt"), "");
  writeFileSync(join(repo.dir, "binary.txt"), Buffer.from([0, 192]));
  repo.git("add", ".");
  repo.git("commit", "-qm", "before revert");
  const base = repo.addWorktree(join(repo.dir, "proof-base"), "proof-base", "HEAD");
  repo.git("rm", "removed.txt");
  writeFileSync(join(repo.dir, "code.txt"), `${line}\n${line.trim()}\n`);
  repo.git("commit", "-qam", "after revert");
  // A worktree-local file does not count as a tracked path or affect the committed line count.
  writeFileSync(join(repo.dir, "removed.txt"), "untracked");
  writeFileSync(join(repo.dir, "code.txt"), "uncommitted");

  for (const text of [
    "file state: absent in removed.txt",
    fileStateProofText({ kind: "line-count", path: "code.txt", expected: 1, line })!,
  ]) {
    const proof = parseWhitelistedProof(text);
    assert.ok(proof?.fileState);
    const headOutcome = await execWhitelistedProofAsync(proof, repo.dir);
    const baseOutcome = await execWhitelistedProofAsync(proof, base.dir);
    assert.equal(headOutcome, "pass");
    assert.equal(baseOutcome, "fail");
    const criterion = { claim: "the tracked file state changed", proof: text };
    const context = { cwd: repo.dir, baseCwd: base.dir, exec: (_: unknown, cwd: string) => cwd === repo.dir ? headOutcome : baseOutcome };
    assert.equal(judgeCriterion(criterion, new Set(), undefined, { ...context, baseIsCheckout: true }).proof_exec, "executed_pass");
    assert.equal(judgeCriterion(criterion, new Set(), undefined, { ...context, baseIsCheckout: false }).proof_exec, "base_unreadable");
    assert.equal(judgeCriterion(criterion, new Set(), undefined, { ...context, baseCwd: repo.dir, baseIsCheckout: true }).proof_exec, "executed_stale");
  }

  const binary = parseWhitelistedProof(fileStateProofText({ kind: "line-count", path: "binary.txt", expected: 0, line })!)!;
  await assert.rejects(execWhitelistedProofAsync(binary, repo.dir), /requires UTF-8/);
  assert.equal(await readRevertProofText(repo.dir, "removed.txt"), undefined);
  assert.equal(await readRevertProofText(repo.dir, "../outside.txt"), undefined);
  const traversal = "../outside.txt";
  for (const invalid of [
    "file state: absent in ../outside.txt",
    "file state: absent in .git/config",
    "file state: line-count 9007199254740992 bYQ in code.txt",
    "file state: line-count -1 bYQ in code.txt",
    "file state: line-count 0 bCg in code.txt",
    "file state: line-count 0 bYR in code.txt",
    "file state: line-count 0 b in code.txt and grep: marker in other.txt",
    "file state: absent in code.txt and grep: marker in code.txt",
    "file state: absent in encoded:YR",
    `file state: absent in encoded:${Buffer.from(traversal).toString("base64url")}`,
    `file state: absent in encoded:${Buffer.from("/outside.txt").toString("base64url")}`,
  ]) {
    assert.equal(parseWhitelistedProof(invalid), null, invalid);
  }
  const ordinaryGrep = parseWhitelistedProof("grep: @line-count 2 in code.txt");
  assert.equal(ordinaryGrep?.command, "grep");
  assert.equal(ordinaryGrep?.args[2], "@line-count 2");
  const countProof = (expected: number) => parseWhitelistedProof(fileStateProofText({ kind: "line-count", path: "code.txt", expected, line })!)!;
  const execute = memoizeAsyncProofExecutor(execWhitelistedProofAsync);
  assert.equal(await execute(countProof(1), repo.dir), "pass");
  assert.equal(await execute(countProof(2), repo.dir), "fail");
  const countCheck = fileStateProofText({ kind: "line-count", path: "code.txt", expected: 1, line });
  const committedGrep = parseWhitelistedProof(`${countCheck} and grep: const a in code.txt`)!;
  const liveGrep = parseWhitelistedProof(`${countCheck} and grep: uncommitted in code.txt`)!;
  const missingGrep = parseWhitelistedProof(`${countCheck} and grep: missing marker in code.txt`)!;
  assert.equal(await execute(committedGrep, repo.dir), "pass");
  assert.equal(await execute(liveGrep, repo.dir), "fail");
  assert.equal(await execute(missingGrep, repo.dir), "fail");
  const longCheck = fileStateProofText({ kind: "line-count", path: "code.txt", expected: 0, line: "x".repeat(4097) })!;
  const parsedLong = parseWhitelistedProof(longCheck);
  assert.ok(parsedLong?.fileState);
  assert.equal(fileStateProofText(parsedLong.fileState), longCheck);
  assert.deepEqual(await readRevertTreeChecks(repo.dir), [], "a checkout with no origin/main has no tree comparison");
});

test("a symlink compound checks the recorded target and never reads the destination", { skip: process.platform === "win32" }, async (t) => {
  const repo = gitRepo({ scope: t });
  const path = "config-link.txt";
  const target = "actual-config.txt";
  const other = "destination only";
  writeFileSync(join(repo.dir, target), other);
  symlinkSync(target, join(repo.dir, path));
  repo.git("add", ".");
  repo.git("commit", "-qm", "record a symlink");
  const entry = fileStateProofText({ kind: "entry", path, mode: "120000", oid: repo.git("rev-parse", `HEAD:${path}`) });
  for (const [pattern, expected] of [[target, "pass"], [other, "fail"]]) {
    const byteGrep = fileStateProofText({ kind: "byte-grep", path, literal: pattern });
    const proof = parseWhitelistedProof(`${entry} and ${byteGrep}`);
    assert.ok(proof?.requiredGrep);
    assert.equal(await execWhitelistedProofAsync(proof, repo.dir), expected);
  }
  const proof = parseWhitelistedProof(`${entry} and grep: destination only in ${path}`);
  assert.ok(proof?.requiredGrep);
  assert.equal(await execWhitelistedProofAsync(proof, repo.dir), "fail");
  const regular = parseWhitelistedProof(`byte grep: ${Buffer.from(other).toString("base64url")} in ${path}`);
  assert.ok(regular?.fileState);
  assert.equal(executeFileStateCheckCli(regular.fileState, repo.dir), "fail");
  assert.equal(await execWhitelistedProofAsync(regular, repo.dir), "fail");
});

test("byte grep distinguishes the original Git bytes from decoded replacement characters", async (t) => {
  const repo = gitRepo({ scope: t });
  const path = "text.txt";
  const miss = "const marker = 'caf�';\n";
  const literal = Buffer.from("const marker = 'café';", "latin1");
  const grep = fileStateProofText({ kind: "byte-grep", path, literal: literal.toString("latin1") })!;
  const parsed = parseWhitelistedProof(grep)!;
  assert.equal(parsed.fileState?.kind, "byte-grep");
  assert.equal(parseWhitelistedProof("byte grep: syntax-only"), null);
  assert.equal(parseWhitelistedProof("byte grep: YR in text.txt"), null);
  assert.equal(executeFileStateCheckCli(parsed.fileState!, repo.dir), "fail");
  assert.equal(await execWhitelistedProofAsync(parsed, repo.dir), "fail");
  writeFileSync(join(repo.dir, path), miss);
  repo.git("add", path);
  repo.git("commit", "-qm", "unrelated valid UTF-8 sequence");
  assert.equal(await execWhitelistedProofAsync(parsed, repo.dir), "fail");
  writeFileSync(join(repo.dir, path), Buffer.concat([Buffer.from(miss), literal, Buffer.from("\r\n")]));
  repo.git("commit", "-qam", "restore the literal bytes");
  assert.equal(await execWhitelistedProofAsync(parsed, repo.dir), "pass");
  assert.equal(fileStateProofText({ kind: "byte-grep", path, literal: "two\nlines" }), undefined);
  const object = repo.git("rev-parse", `HEAD:${path}`);
  const objectPath = repo.git("rev-parse", "--git-path", `objects/${object.slice(0, 2)}/${object.slice(2)}`);
  unlinkSync(join(repo.dir, objectPath));
  assert.throws(() => executeFileStateCheckCli(parsed.fileState!, repo.dir), /unable to read|could not read|bad object/i);
  await assert.rejects(execWhitelistedProofAsync(parsed, repo.dir), /unable to read|could not read|bad object/i);
});

test("W1-T13351 criterion 1: #19011's stale unit test proofs are replaced by a grep of the line the repair adds", async () => {
  const verdict = await withoutStaleRepairProofs({
    body: BODY_19011,
    diffText: diffOf(SUITE, [COMMENT, CODE]),
    grade: grades({ [`unit test: ${SUITE}`]: "stale", [`unit test: ${CONTAINMENT}`]: "stale" }),
  });
  assert.equal(verdict.resolution, "rewritten");
  assert.deepEqual(verdict.stale, [`unit test: ${SUITE}`, `unit test: ${CONTAINMENT}`]);
  const proofs = parseAcceptanceBlock(verdict.body).map((c) => c.proof);
  assert.deepEqual(proofs, [`grep: ${CODE} in ${SUITE}`], "the comment line is skipped, the code line anchors");
  assert.match(verdict.body, /^Remudero-Task: main-repair-9be1ffbcb82a$/m, "the rest of the body is kept");
});

test("W1-T13351 criterion 2: proofs that discriminate are kept as written", async () => {
  const verdict = await withoutStaleRepairProofs({ body: BODY_19011, diffText: diffOf(SUITE, [CODE]), grade: grades({
    [`unit test: ${SUITE}`]: "discriminates", [`unit test: ${CONTAINMENT}`]: "unknown" }) });
  assert.deepEqual(verdict, { body: BODY_19011, stale: [], resolution: "kept" });
});

test("W1-T13351 criterion 3: a stale proof beside a discriminating one is dropped and the anchor joins the survivor", async () => {
  const verdict = await withoutStaleRepairProofs({ body: BODY_19011, diffText: diffOf(SUITE, [CODE]), grade: grades({
    [`unit test: ${SUITE}`]: "discriminates", [`unit test: ${CONTAINMENT}`]: "stale" }) });
  assert.deepEqual(parseAcceptanceBlock(verdict.body).map((c) => c.proof), [`unit test: ${SUITE}`, `grep: ${CODE} in ${SUITE}`]);
});

test("W1-T13351 criterion 4: with no safe line to anchor, a body of only stale proofs is returned unchanged with the reason", async () => {
  const verdict = await withoutStaleRepairProofs({ body: BODY_19011, diffText: diffOf(SUITE, [COMMENT]), grade: async () => "stale" });
  assert.equal(verdict.resolution, "anchor-unavailable");
  assert.equal(verdict.body, BODY_19011);
  assert.ok("reason" in verdict && verdict.reason === "no-safe-candidate");
});

test("W1-T13351: with no safe anchor, a discriminating survivor still sheds the stale proof", async () => {
  const verdict = await withoutStaleRepairProofs({ body: BODY_19011, diffText: undefined, grade: grades({
    [`unit test: ${SUITE}`]: "discriminates", [`unit test: ${CONTAINMENT}`]: "stale" }) });
  assert.equal(verdict.resolution, "rewritten");
  assert.deepEqual(parseAcceptanceBlock(verdict.body).map((c) => c.proof), [`unit test: ${SUITE}`]);
});

test("W1-T13351: an anchor already among the kept proofs is not added twice", async () => {
  const anchor = `grep: ${CODE} in ${SUITE}`;
  const body = `Acceptance:\n- it is stale | unit test: ${SUITE}\n- the line is there | ${anchor}\n`;
  const verdict = await withoutStaleRepairProofs({ body, diffText: diffOf(SUITE, [CODE]), grade: grades({ [`unit test: ${SUITE}`]: "stale" }) });
  assert.deepEqual(parseAcceptanceBlock(verdict.body).map((c) => c.proof), [anchor]);
});

test("W1-T13351 criterion 5: only check-proof's executed_stale exit grades stale, and only a clean pass discriminates", () => {
  assert.equal(gradeFromCheckProofExit(CHECK_PROOF_EXIT.executedStale), "stale");
  assert.equal(gradeFromCheckProofExit(CHECK_PROOF_EXIT.pass), "discriminates");
  assert.equal(gradeFromCheckProofExit(CHECK_PROOF_EXIT.fail), "head-failed");
  for (const code of [CHECK_PROOF_EXIT.refused, CHECK_PROOF_EXIT.noMatch, CHECK_PROOF_EXIT.execError, null]) {
    assert.equal(gradeFromCheckProofExit(code), "unknown", String(code));
  }
});

test("W1-T13351: the grader runs the worktree's own check-proof against the merge base, inside the worktree", async () => {
  const calls: Array<{ argv: string[]; cwd: string; timeoutMs: number }> = [];
  const grade = checkProofBaseGrader("/wt/repair", "abc123", async (argv, opts) => {
    calls.push({ argv, ...opts });
    return CHECK_PROOF_EXIT.executedStale;
  }, 1234);
  assert.equal(await grade(`unit test: ${SUITE}`), "stale");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv.slice(-3), [`unit test: ${SUITE}`, "--base", "abc123"]);
  assert.ok(calls[0]!.argv.some((a) => a.startsWith("/wt/repair/") && a.endsWith("check-proof-main.ts")), calls[0]!.argv.join(" "));
  assert.equal(calls[0]!.cwd, "/wt/repair");
  assert.equal(calls[0]!.timeoutMs, 1234);
});

test("W1-T13351: the real check-proof child grades a proof that matches at head and base as stale", async () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const grade = checkProofBaseGrader(REPO_ROOT, head);
  assert.equal(await grade("grep: export function diffAnchor in src/lib/main-repair-acceptance.ts"), "stale");
});

test("W1-T13351: a check-proof child that cannot start grades unknown, never stale", async () => {
  assert.equal(await runCheckProofChild(["-e", "0"], { cwd: "/rmd-no-such-dir-for-w1-t13351", timeoutMs: 10_000 }), null);
});

test("W1-T13351: a check-proof child killed at its loop-time budget grades unknown, and a non-zero exit keeps its code", async () => {
  assert.equal(await runCheckProofChild(["-e", "setTimeout(() => {}, 30000)"], { cwd: process.cwd(), timeoutMs: 300 }), null);
  assert.equal(await runCheckProofChild(["-e", "process.exit(5)"], { cwd: process.cwd(), timeoutMs: 10_000 }), 5);
  assert.equal(await runCheckProofChild(["-e", "0"], { cwd: process.cwd(), timeoutMs: 10_000 }), 0);
});

test("W1-T15040 criterion 1: an add-only merge yields a surviving test proof that fails at base and passes after revert", async (t) => {
  const repo = gitRepo({ scope: t });
  const path = "test/api..v2.test.mjs";
  const pass = 'import { test } from "node:test";\ntest("passing test", () => {});\n';
  mkdirSync(join(repo.dir, "test"));
  writeFileSync(join(repo.dir, path), pass);
  repo.git("add", path);
  repo.git("commit", "-qm", "green");
  writeFileSync(join(repo.dir, path), pass + 'test("regression", () => { throw new Error("regression"); });\n');
  repo.git("commit", "-qam", "add a regression");
  const base = repo.git("rev-parse", "HEAD");
  const atBase = repo.addWorktree(join(repo.dir, "proof-base"), "proof-base", base);
  repo.git("revert", "--no-edit", base);
  const revertDiff = repo.git("diff", "-U0", base, "HEAD");
  const { criteria } = await mainRepairRevertCriteria({ offendingSha: base }, { revertDiff }, async (text) => {
    const parsed = parseWhitelistedProof(text);
    assert.equal(parsed?.kind, "test");
    const run = (cwd: string) => execFileSync(process.execPath, ["--test", "--test-reporter=tap", parsed.args.at(-1)!], {
      cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    assert.throws(() => run(atBase.dir), { status: 1, stdout: /not ok \d+ - regression/ });
    assert.match(run(repo.dir), /ok \d+ - passing test/);
    return "discriminates";
  });
  assert.deepEqual(criteria.map(({ proof }) => proof), [`unit test file: encoded:${Buffer.from(path).toString("base64url")}`]);
});

test("W1-T15040 criterion 1: reverting a blank line yields a count that fails at base and passes at head", async (t) => {
  const repo = gitRepo({ scope: t });
  const path = "build.sh";
  const command = "printf '%s\\n' \\";
  writeFileSync(join(repo.dir, path), `${command}\n  ready\n`);
  repo.git("add", path);
  repo.git("commit", "-qm", "green shell step");
  writeFileSync(join(repo.dir, path), `${command}\n\n  ready\n`);
  repo.git("commit", "-qam", "insert one blank line after the continuation");
  const base = repo.git("rev-parse", "HEAD");
  const atBase = repo.addWorktree(join(repo.dir, "proof-base"), "proof-base", base);
  repo.git("revert", "--no-edit", base);
  const revertDiff = repo.git("diff", "-U0", base, "HEAD");
  const text = await readRevertProofText(repo.dir, path);
  const { criteria } = await mainRepairRevertCriteria({ offendingSha: base }, { revertDiff, readFile: () => text }, async (proofText) => {
    const proof = parseWhitelistedProof(proofText);
    assert.ok(proof?.fileState);
    assert.equal(await execWhitelistedProofAsync(proof, atBase.dir), "fail");
    assert.equal(await execWhitelistedProofAsync(proof, repo.dir), "pass");
    return "discriminates";
  });
  assert.deepEqual(criteria.map(({ proof }) => proof), [`file state: line-count 0 b in ${path}`]);
  assert.equal(fileLineCount("", ""), 0);
  assert.equal(fileLineCount("\n", ""), 1);
});

test("W1-T15040 criterion 1: an absence proof compares original non-UTF-8 Git path bytes", async (t) => {
  const repo = gitRepo({ scope: t });
  const bytes = Buffer.concat([Buffer.from("script-"), Buffer.from([0xff]), Buffer.from(".sh")]);
  const replacementName = "script-\uFFFD.sh";
  const git = (args: string[], input: string | Buffer) => execFileSync("git", args, { cwd: repo.dir, input, encoding: "utf8" }).trim();
  const blob = git(["hash-object", "-w", "--stdin"], "exit 1\n");
  const prefix = Buffer.from(`100644 blob ${blob}\t`);
  const valid = Buffer.concat([prefix, Buffer.from(`${replacementName}\0`)]);
  const invalid = Buffer.concat([prefix, bytes, Buffer.from([0])]);
  const baseTree = git(["mktree", "-z"], Buffer.concat([valid, invalid]));
  const headTree = git(["mktree", "-z"], valid);
  const base = repo.git("commit-tree", baseTree, "-p", "HEAD", "-m", "add the non-UTF-8 path");
  const head = repo.git("commit-tree", headTree, "-p", base, "-m", "revert the non-UTF-8 path");
  const baseDir = join(repo.dir, "proof-base");
  repo.git("worktree", "add", "--no-checkout", "--detach", baseDir, base);
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("update-ref", "HEAD", head);
  const treeChecks = await readRevertTreeChecks(repo.dir);
  const { criteria } = await mainRepairRevertCriteria({ offendingSha: base }, { treeChecks }, async (text) => {
    const proof = parseWhitelistedProof(text);
    assert.ok(proof?.fileState);
    assert.equal(await execWhitelistedProofAsync(proof, baseDir), "fail");
    assert.equal(await execWhitelistedProofAsync(proof, repo.dir), "pass");
    return "discriminates";
  });
  assert.deepEqual(criteria.map(({ proof }) => proof), [`file state: absent in encoded:${bytes.toString("base64url")}`]);
});

test("W1-T15040 criterion 1: a failing inferred suite cannot displace a working line-removal proof", async (t) => {
  const repo = makeRuntimeFixture(true);
  t.after(() => repo.cleanup());
  const suite = "test/b.test.ts";
  const script = "build.sh";
  repo.git("add", "-f", "node_modules");
  writeFileSync(join(repo.dir, script), "exit 0\n");
  repo.git("add", script);
  repo.git("commit", "-qm", "baseline shell step and intentionally failing fixture");
  writeFileSync(join(repo.dir, script), "syntax error )\nexit 0\n");
  writeFileSync(join(repo.dir, suite), `${readFileSync(join(repo.dir, suite), "utf8")}// incidental comment\n`);
  repo.git("commit", "-qam", "break the shell step and add a comment to the failing fixture");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("revert", "--no-edit", base);
  const revertDiff = repo.git("diff", "-U0", base, "HEAD");
  const text = await readRevertProofText(repo.dir, script);
  const grade = checkProofBaseGrader(REPO_ROOT, base, (argv, options) => runCheckProofChild(argv, { ...options, cwd: repo.dir }));
  const observed = new Map<string, BaseProofGrade>();
  const verdict = await mainRepairRevertCriteria({ offendingSha: base }, { revertDiff, readFile: (path) => path === script ? text : undefined }, async (proof) => {
    const result = await grade(proof);
    observed.set(proof, result);
    return result;
  });
  assert.equal(observed.get(`unit test: ${suite}`), "head-failed");
  assert.equal(verdict.criteria.length, 1);
  const [criterion] = verdict.criteria;
  assert.match(criterion!.proof, /^file state: line-count 0 b[A-Za-z0-9_-]+ in build\.sh$/);
  assert.equal(observed.get(criterion!.proof), "discriminates");
});

test("W1-T15040 criterion 2: a non-revert claim beginning with file state keeps its proof continuation", () => {
  const claim = "file state: startup config is valid again";
  const proof = "grep: startup is valid in config.txt";
  const body = `Acceptance:\n- ${claim}\n  proof: ${proof}\n`;
  assert.deepEqual(parseAcceptanceBlock(body), [{ claim, proof }]);
  assert.deepEqual(mainRepairAcceptanceFor({ body, diffText: undefined }), { body });
  const claimWithPipe = `Recovery | ${claim}`;
  assert.deepEqual(parseAcceptanceBlock(`Acceptance:\n- ${claimWithPipe} | ${proof}`), [{ claim: claimWithPipe, proof }]);
});

test("W1-T15040 criterion 2: new proof labels inside existing Acceptance claims keep the original proof separator", () => {
  const fragments = [
    "file state: startup config is valid again",
    "byte grep: startup bytes are available",
    "unit test file: startup suite is available",
  ];
  const proof = "unit test: test/proof-grammar.test.ts";
  for (const fragment of fragments) {
    const claim = `Recovery | ${fragment}`;
    const body = `Acceptance:\n- ${claim} | ${proof}\n`;
    assert.deepEqual(parseAcceptanceBlock(body), [{ claim, proof }]);
    assert.deepEqual(mainRepairAcceptanceFor({ body, diffText: diffOf("src/helper.ts", [CODE]) }), { body });
  }

  const criteria = [
    { claim: "changed bytes", proof: "byte grep: YWJj in marker.txt" },
    { claim: "verified suite", proof: `unit test file: encoded:${Buffer.from(SUITE).toString("base64url")}` },
    { claim: "restored exact count", proof: "file state: line-count 2 bYWJj in marker.txt and grep: marker | unit test: literal in marker.txt" },
  ];
  assert.deepEqual(parseAcceptanceBlock(renderAcceptanceBlock(criteria)), criteria);
});

test("W1-T15040 criterion 2: worker-authored repairs still replace proofs introduced for reverts", () => {
  const proofs = [
    "file state: absent in src/lib/review.ts",
    "byte grep: YWJj in marker.txt",
    `unit test file: encoded:${Buffer.from(SUITE).toString("base64url")}`,
  ];
  const path = "src/helper.ts";
  for (const proof of proofs) {
    assert.ok(parseWhitelistedProof(proof), proof);
    const body = `Acceptance:\n- verify the repair | ${proof}\n`;
    const verdict = mainRepairAcceptanceFor({ body, diffText: diffOf(path, [CODE]) });
    assert.ok("defect" in verdict && verdict.resolution === "rewritten", proof);
    assert.deepEqual(verdict.inert, [proof]);
    assert.deepEqual(parseAcceptanceBlock(verdict.body).map(({ proof }) => proof), [`grep: ${CODE} in ${path}`]);
  }
});

test("W1-T15040 criterion 2: stale proof candidates with no fallback anchor leave a revert without a proof", async () => {
  const revertDiff = ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1 +0,0 @@", "-an add-only merge"].join("\n");
  const request = { offendingSha: "abc123" };
  const testFiles = [SUITE, CONTAINMENT];
  const evidence = { testFiles, revertDiff };
  const { criteria: initial } = await mainRepairRevertCriteria(request, evidence, undefined);
  const staleProofs = [`unit test: ${SUITE}`, `unit test: ${CONTAINMENT}`];
  assert.deepEqual(await mainRepairRevertCriteria(request, evidence, async () => "stale"), { criteria: [], stale: staleProofs });
  assert.deepEqual(await mainRepairRevertCriteria(request, evidence, grades({ [staleProofs[0]!]: "stale" })), {
    criteria: [initial[1]], stale: staleProofs.slice(0, 1),
  });
  assert.deepEqual(await mainRepairRevertCriteria(request, evidence, async () => "unknown"), { criteria: initial, stale: [] });
});

test("W1-T15040 criterion 2: a stale reported suite keeps its surviving peer and gains a replacement anchor", async () => {
  const request = { offendingSha: "abc123" };
  const staleLine = 'const ALREADY_PRESENT = "stable";';
  const evidence = { testFiles: [SUITE, CONTAINMENT], revertDiff: diffOf("src/helper.ts", [staleLine, CODE]) };
  const staleSuite = `unit test: ${SUITE}`;
  const liveSuite = `unit test: ${CONTAINMENT}`;
  const staleAnchor = `grep: ${staleLine} in src/helper.ts`;
  const liveAnchor = `grep: ${CODE} in src/helper.ts`;
  const verdict = await mainRepairRevertCriteria(request, evidence, grades({
    [staleSuite]: "stale", [liveSuite]: "discriminates", [staleAnchor]: "stale", [liveAnchor]: "discriminates",
  }));
  assert.deepEqual(verdict.criteria.map(({ proof }) => proof), [liveSuite, liveAnchor]);
  assert.deepEqual(verdict.stale, [staleSuite, staleAnchor]);
});

test("W1-T15040 criterion 2: a discriminating reported suite keeps its still-failing reported peer", async () => {
  const request = { offendingSha: "abc123" };
  const evidence = { testFiles: [SUITE, CONTAINMENT] };
  const failed = `unit test: ${SUITE}`;
  const live = `unit test: ${CONTAINMENT}`;
  const mixed = await mainRepairRevertCriteria(request, evidence, grades({ [failed]: "head-failed", [live]: "discriminates" }));
  assert.deepEqual(mixed.criteria.map(({ proof }) => proof), [failed, live]);
  assert.deepEqual(mixed.stale, []);
  const allFailed = await mainRepairRevertCriteria(request, evidence, async () => "head-failed");
  assert.deepEqual(allFailed, { criteria: [], stale: [] });
});

test("W1-T15040 criterion 2: adjacent dots work in reported suite filenames without changing ordinary repair", async (t) => {
  const suite = "test/api..v2.test.ts";
  const ordinary = `unit test: ${suite}`;
  assert.equal(parseWhitelistedProof(ordinary), null);
  assert.equal(parseWhitelistedProof(`run \`${suite}\``), null);

  const body = `Acceptance:\n- verify the fix | ${ordinary}\n`;
  const fix = mainRepairAcceptanceFor({ body, diffText: diffOf("src/helper.ts", [CODE]) });
  assert.ok("defect" in fix && fix.resolution === "rewritten");
  assert.deepEqual(parseAcceptanceBlock(fix.body).map(({ proof }) => proof), [`grep: ${CODE} in src/helper.ts`]);

  const repo = makeRuntimeFixture();
  t.after(() => repo.cleanup());
  writeFileSync(join(repo.dir, suite), 'import {test} from "node:test"; test("literal adjacent dots", () => {});\n');
  const literal = `unit test file: encoded:${Buffer.from(suite).toString("base64url")}`;
  const { criteria } = await mainRepairRevertCriteria({ offendingSha: "abc123" }, { testFiles: [suite, SUITE] }, async (text) => {
    if (text === literal) assert.equal(await execWhitelistedProofAsync(parseWhitelistedProof(text)!, repo.dir), "pass");
    return "discriminates";
  });
  assert.deepEqual(criteria.map(({ proof }) => proof), [literal, `unit test: ${SUITE}`]);
  assert.equal(parseWhitelistedProof("unit test: test/../api.test.ts"), null);
});

test("W1-T15040 criterion 2: an ordinary repair keeps a unit-test title that starts with file encoded", async (t) => {
  const title = "file encoded: restores the startup configuration";
  const proof = `unit test: ${title}`;
  const body = `Acceptance:\n\n- the startup configuration is restored | ${proof}\n`;
  assert.deepEqual(mainRepairAcceptanceFor({ body, diffText: diffOf("src/helper.ts", [CODE]) }), { body });
  const parsed = parseWhitelistedProof(proof);
  assert.equal(parsed?.label, title);
  assert.equal(parsed?.nameFiltered, true);
  assert.equal(parseWhitelistedProof("unit test file: test/api.test.ts"), null);

  const repo = makeRuntimeFixture();
  t.after(() => repo.cleanup());
  const file = join(repo.dir, "test", "literal-title.test.ts");
  writeFileSync(file, `import {test} from "node:test"; test(${JSON.stringify(title)}, () => {});\n`);
  assert.equal(await execWhitelistedProofAsync(parsed!, repo.dir), "pass");
});

test("W1-T15040 criterion 2: a reported suite containing a path-title separator still runs as a file", async (t) => {
  const repo = makeRuntimeFixture();
  t.after(() => repo.cleanup());
  const suite = "test/rules/a.test.ts::b.test.ts";
  mkdirSync(join(repo.dir, "test", "rules"));
  writeFileSync(join(repo.dir, suite), 'import {test} from "node:test"; test("literal suite filename", () => {});\n');
  const attempted: string[] = [];
  const { criteria } = await mainRepairRevertCriteria({ offendingSha: "abc123" }, { testFiles: [suite, SUITE] }, async (text) => {
    attempted.push(text);
    const proof = parseWhitelistedProof(text);
    assert.ok(proof);
    if (proof.label !== suite) return "discriminates";
    assert.equal(proof.args.at(-1), suite);
    assert.equal(await execWhitelistedProofAsync(proof, repo.dir), "pass");
    return "unknown";
  });
  assert.deepEqual(criteria.map(({ proof }) => proof), [
    `unit test file: encoded:${Buffer.from(suite).toString("base64url")}`,
    `unit test: ${SUITE}`,
  ]);
  assert.deepEqual(criteria.map(({ proof }) => proof), attempted);
  assert.equal(parseWhitelistedProof(`unit test: ${suite}`), null, "the ordinary path/title syntax remains ambiguous");
  const unsafe = "test/../outside.test.ts";
  assert.equal(parseWhitelistedProof(`unit test file: encoded:${Buffer.from(unsafe).toString("base64url")}`), null);
  const moved = "test/a.test.ts::b.test.ts";
  repo.git("add", "--", suite);
  repo.git("mv", "--", suite, moved);
  repo.git("commit", "-qm", "move the literal suite filename");
  const resolved = resolveProofTestPath(criteria[0]!.proof, repo.dir);
  assert.equal(parseWhitelistedProof(resolved.proof)?.label, moved);
});

test("W1-T15040 criterion 2: a reported suite with brackets runs exactly that file", async (t) => {
  const repo = makeRuntimeFixture();
  t.after(() => repo.cleanup());
  const suite = "test/rules/case[1].test.ts";
  const lookalike = "test/rules/case1.test.ts";
  mkdirSync(join(repo.dir, "test", "rules"));
  const cleanTest = 'import {test} from "node:test"; test("literal suite filename", () => {});\n';
  writeFileSync(join(repo.dir, suite), cleanTest);
  writeFileSync(join(repo.dir, lookalike), 'throw new Error("this other suite must not run");\n');
  const expected = `unit test file: encoded:${Buffer.from(suite).toString("base64url")}`;
  const { criteria } = await mainRepairRevertCriteria({ offendingSha: "abc123" }, { testFiles: [suite, SUITE] }, async (text) => {
    const proof = parseWhitelistedProof(text);
    assert.ok(proof);
    if (proof.label !== suite) return "discriminates";
    assert.equal(text, expected);
    assert.equal(execWhitelistedProof(proof, repo.dir), "pass");
    assert.equal(await execWhitelistedProofAsync(proof, repo.dir), "pass");
    return "unknown";
  });
  assert.deepEqual(criteria.map(({ proof }) => proof), [expected, `unit test: ${SUITE}`]);

  unlinkSync(join(repo.dir, suite));
  writeFileSync(join(repo.dir, lookalike), cleanTest);
  assert.equal(await execWhitelistedProofAsync(parseWhitelistedProof(expected)!, repo.dir), "fail", "a missing literal cannot be certified by a glob match");
  const vitest = "tests/case[1].test.ts";
  const target = { owner: "craigoley", repo: "remudero-console" };
  assert.equal(parseWhitelistedProof(`unit test file: encoded:${Buffer.from(vitest).toString("base64url")}`, target), null);
});

test("W1-T15040 criterion 2: reported braces and other literal suite punctuation survive grading", async (t) => {
  const repo = makeRuntimeFixture();
  t.after(() => repo.cleanup());
  mkdirSync(join(repo.dir, "test", "rules"));
  const names = ["case{1}.test.ts", "case{1,2}.test.ts", "stars*.test.ts", "hash#.test.ts"];
  const suites = names.map((name) => `test/rules/${name}`);
  const cleanTest = 'import {test} from "node:test"; test("literal suite filename", () => {});\n';
  for (const suite of suites) writeFileSync(join(repo.dir, suite), cleanTest);
  writeFileSync(join(repo.dir, "test/rules/case1.test.ts"), 'throw new Error("brace expansion ran the wrong suite");\n');

  const { criteria } = await mainRepairRevertCriteria({ offendingSha: "abc123" }, { testFiles: [...suites, SUITE] }, async (text) => {
    const proof = parseWhitelistedProof(text);
    assert.ok(proof);
    if (proof.label === SUITE) return "discriminates";
    assert.equal(await execWhitelistedProofAsync(proof, repo.dir), "pass", proof.label);
    return "unknown";
  });
  assert.deepEqual(criteria.map(({ proof }) => parseWhitelistedProof(proof)?.label), [...suites, SUITE]);

  const cli = execFileSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src/check-proof-main.ts"), criteria[1]!.proof], {
    cwd: repo.dir, encoding: "utf8",
  });
  assert.match(cli, /parse:\s+OK — kind=test/);
  const failing = suites[1]!;
  writeFileSync(join(repo.dir, failing), 'import {test} from "node:test"; test("literal suite fails", () => { throw new Error("fixture failure"); });\n');
  assert.equal(await execWhitelistedProofAsync(parseWhitelistedProof(criteria[1]!.proof)!, repo.dir), "fail");
});

test("W1-T15040 criterion 2: a discriminating restored-line anchor keeps even a sole failed reported suite", async () => {
  const request = { offendingSha: "abc123" };
  const path = "src/helper.ts";
  const uncertainLine = "const UNCERTAIN = process.arch;";
  const evidence = { testFiles: [SUITE], revertDiff: diffOf(path, [uncertainLine, CODE]) };
  const failed = `unit test: ${SUITE}`;
  const uncertain = `grep: ${uncertainLine.replace(".", "\\.")} in ${path}`;
  const anchor = `grep: ${CODE} in ${path}`;
  const verdict = await mainRepairRevertCriteria(request, evidence, grades({
    [failed]: "head-failed", [uncertain]: "unknown", [anchor]: "discriminates",
  }));
  assert.deepEqual(verdict.criteria.map(({ proof }) => proof), [failed, anchor]);
  assert.deepEqual(verdict.stale, []);
  const onlyUnknown = await mainRepairRevertCriteria(request, evidence, grades({ [failed]: "head-failed" }));
  assert.deepEqual(onlyUnknown.criteria.map(({ proof }) => proof), [uncertain]);
});
