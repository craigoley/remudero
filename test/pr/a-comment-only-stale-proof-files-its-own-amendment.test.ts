// W1-T17680. On 2026-12-21, 9 of 14 open "a filed proof already passes at the merge base" pages on remudero-ops were
// `grep:` proofs whose every match was a comment line (core's pointer comments after the move to ops). The opener had
// derived a replacement only for unit tests (W1-T10355), so each one paged the operator. These cases drive the REAL
// opener correction against a real git history with the REAL `rmd check-proof --base` runner, the REAL refusal record,
// and the REAL refusal-amendment candidate reader and writer.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { COMMENT_ONLY_DISCRIMINATION_LINE } from "#src/lib/check-proof.js";
import type { EscalateDeps } from "#src/lib/escalate.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import * as prOpen from "#src/lib/pr-open.js";
import {
  commentOnlyStaleProofCandidates,
  draftRefusalAmendment,
  REFUSAL_AMENDMENT_STEP,
  replaceRecordProof,
  type RefusalAmendmentIo,
} from "#src/lib/refusal-amendment.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { buildFixturePlanPrBody } from "#test/helpers/plan-pr-body-fixture.js";
import { buildSweepEffects } from "#test/helpers/sweep-test.js";

const TASK_ID = "W1-T9917680";
const STALE_PROOF = `grep: ${TASK_ID} in plan/tasks.yaml`;
const NEW_PROOF = `grep: ${TASK_ID} in src/feature.ts`;
const DECLARED = ["src/feature.ts", "plan/tasks.yaml"];
const COMMENT_ONLY_OUTPUT = `hits:       1\nverdict:    pass\n${COMMENT_ONLY_DISCRIMINATION_LINE}`;

type Row = Record<string, unknown>;

/** A checkout whose origin/main holds `base`, and whose HEAD adds `head` on top. */
function history(t: TestContext, head: Record<string, string>, basePlan = `# ${TASK_ID} moved to the ops catalog\n`): { dir: string; mergeBase: string } {
  const repo = gitRepo({ kind: "comment-only-stale-proof", scope: t });
  const write = (files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(repo.dir, rel, ".."), { recursive: true });
      writeFileSync(join(repo.dir, rel), content);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "fixture");
  };
  // The base's only match is core's pointer comment, as for the 12-21 pages.
  write({ "plan/tasks.yaml": basePlan, "src/feature.ts": "export const READY = false;\n" });
  const mergeBase = repo.git("rev-parse", "HEAD").trim();
  repo.git("update-ref", "refs/remotes/origin/main", mergeBase);
  write(head);
  return { dir: repo.dir, mergeBase };
}

const refusal = (detail = COMMENT_ONLY_OUTPUT, proof = STALE_PROOF) =>
  new prOpen.PrOpenRefusedError("stale-proof", `${TASK_ID} proof did not pass against merge base (${proof}): executed_stale`,
    undefined, undefined, undefined, { proof, status: 5, detail });

const AT = { taskId: TASK_ID, branch: `run-${TASK_ID}-1`, headSha: "d".repeat(40), declaredFiles: DECLARED, changedFiles: DECLARED };

/** The real `rmd check-proof --base` runner, recording every proof it was asked for. */
function realRunner(): { run: prOpen.AsyncOpenPullRequestProofRunner; asked: string[] } {
  const asked: string[] = [];
  return { asked, run: (proof, base, root, target) => (asked.push(proof), prOpen.defaultProofRunnerAsync(proof, base, root, target)) };
}

/** Escalation deps whose issue gateway records every raise. */
function escalation(raised: Array<{ title: string; body: string }>): EscalateDeps {
  return {
    issues: { create: (title: string, body: string) => (raised.push({ title, body }), "https://example.invalid/issues/1"), listOpen: () => [], ensureLabel: () => true },
    ledgerPath: join(tmpdir(), "unused-ledger.ndjson"),
    runId: `${TASK_ID}-1`,
  } as unknown as EscalateDeps;
}

/** The refusal's log lines as rows: stamped with the run and the time, as the ledger appends them. */
const stampedRows = (rows: Array<{ step: string; extra?: Row }>, ts: string): Row[] =>
  rows.map(({ step, extra }) => ({ ts, run_id: `${TASK_ID}-1`, step, ...extra }));

const SHARD = [
  `- id: ${TASK_ID}`,
  "  title: a fixture task",
  "  status: queued",
  "  acceptance:",
  "    - claim: the feature names its task",
  `      proof: "${STALE_PROOF}"`,
  "",
].join("\n");

function recordingIo(): { io: RefusalAmendmentIo; opened: Array<Parameters<RefusalAmendmentIo["openAmendmentPr"]>[0]> } {
  const opened: Array<Parameters<RefusalAmendmentIo["openAmendmentPr"]>[0]> = [];
  return {
    opened,
    io: {
      readShard: () => ({ relPath: `plan/tasks.d/${TASK_ID}-a-fixture-task.yaml`, text: SHARD }),
      probeExisting: () => undefined,
      openAmendmentPr: (input) => (opened.push(input), { prUrl: "https://example.invalid/pull/2" }),
      nowIso: () => "2026-12-21T20:00:00.000Z",
    },
  };
}

test("W1-T17680 criterion 1: a comment-only stale proof files its own amendment", async (t) => {
  const { dir } = history(t, { "src/feature.ts": `export const READY = true;\nexport const TASK = "${TASK_ID}";\n` });
  const proofCorrection = await prOpen.proposeStaleProofReplacement(refusal(), AT, dir, realRunner().run);
  assert.equal(proofCorrection?.commentOnly, true);
  assert.equal(proofCorrection?.outcome, "proposed");
  assert.equal(proofCorrection?.proposedProof, NEW_PROOF, "the same pattern, scoped to the declared file whose head line is code");

  const rows: Array<{ step: string; extra?: Row }> = [];
  const raised: Array<{ title: string; body: string }> = [];
  const url = prOpen.recordRefusedPrOpen(refusal(), { ...AT, proofCorrection }, (step, extra) => rows.push({ step, extra }), escalation(raised));
  assert.equal(url, null);
  assert.deepEqual(raised, [], "no BLOCKED escalation is raised");
  assert.ok(!rows.some((r) => r.step === "pr.open_refused.escalated"));
  const amendment = rows.find((r) => r.step === prOpen.PR_OPEN_STALE_PROOF_AMENDMENT_STEP);
  assert.equal(amendment?.extra?.comment_only, true);
  assert.equal(amendment?.extra?.proposed_proof, NEW_PROOF);

  // The refusal-amendment pass reads that row and writes the plan-only amendment.
  const ledger = stampedRows(rows, "2026-12-21T19:59:00.000Z");
  const [candidate, ...more] = commentOnlyStaleProofCandidates(ledger, Date.parse("2026-12-21T20:00:00.000Z"));
  assert.deepEqual(more, []);
  assert.equal(candidate?.taskId, TASK_ID);
  const { io, opened } = recordingIo();
  const result = await draftRefusalAmendment(candidate!, io);
  assert.equal(result.outcome, "drafted");
  assert.equal(opened.length, 1);
  assert.ok(opened[0]!.amendedText.includes(`      proof: ${JSON.stringify(NEW_PROOF)}`), "the record's proof is replaced");
  assert.ok(!opened[0]!.amendedText.includes(`proof: "${STALE_PROOF}"`), "the stale proof is gone from the record");
  assert.equal(opened[0]!.amendedText.split("\n").filter((l) => /^\s*proof:/.test(l)).length, 1, "no other criterion changes");
  assert.match(opened[0]!.title, /^chore\(plan\): /);

  // Once a refusal-amendment row settles that source run, the pass does not draft it again.
  const settled = [...ledger, { ts: "2026-12-21T20:01:00.000Z", task_id: TASK_ID, step: REFUSAL_AMENDMENT_STEP, source_run_id: `${TASK_ID}-1`, outcome: "drafted" }];
  assert.deepEqual(commentOnlyStaleProofCandidates(settled, Date.parse("2026-12-21T20:02:00.000Z")), []);
});

test("W1-T17680 criterion 2: no replacement found still escalates and says why", async (t) => {
  // The branch's only new match is another comment, so no non-comment line exists to scope the proof to.
  const { dir } = history(t, { "src/feature.ts": `export const READY = true;\n// ${TASK_ID}: the feature ships\n` });
  const runner = realRunner();
  const proofCorrection = await prOpen.proposeStaleProofReplacement(refusal(), AT, dir, runner.run);
  assert.equal(proofCorrection?.commentOnly, true);
  assert.equal(proofCorrection?.outcome, "no-candidate");
  assert.equal(proofCorrection?.proposedProof, undefined);
  assert.deepEqual(runner.asked, [NEW_PROOF], "the candidate ran and check-proof graded its comment-only match stale");

  const rows: Array<{ step: string; extra?: Row }> = [];
  const raised: Array<{ title: string; body: string }> = [];
  prOpen.recordRefusedPrOpen(refusal(), { ...AT, proofCorrection }, (step, extra) => rows.push({ step, extra }), escalation(raised));
  assert.equal(raised.length, 1, "the refusal still pages");
  assert.match(raised[0]!.body, /no non-comment line was found/);
  assert.ok(!rows.some((r) => r.step === prOpen.PR_OPEN_STALE_PROOF_AMENDMENT_STEP && r.extra?.comment_only === true));
  assert.deepEqual(commentOnlyStaleProofCandidates(stampedRows(rows, "2026-12-21T19:59:00.000Z"), Date.parse("2026-12-21T20:00:00.000Z")), []);
});

test("W1-T18677 whoever corrects a refused proof reads that a changed claim voids the finished build", async (t) => {
  const voids = /finished build is kept .*a changed title or claim voids it/;
  const { dir } = history(t, { "src/feature.ts": `export const READY = true;\nexport const TASK = "${TASK_ID}";\n` });
  const proofCorrection = await prOpen.proposeStaleProofReplacement(refusal(), AT, dir, realRunner().run);
  const rows: Array<{ step: string; extra?: Row }> = [];
  const raised: Array<{ title: string; body: string }> = [];
  const log = (step: string, extra?: Row) => rows.push({ step, extra });
  prOpen.recordRefusedPrOpen(refusal(), { ...AT, proofCorrection }, log, escalation(raised));
  const [candidate] = commentOnlyStaleProofCandidates(stampedRows(rows, "2026-12-21T19:59:00.000Z"), Date.parse("2026-12-21T20:00:00.000Z"));
  const { io, opened } = recordingIo();
  await draftRefusalAmendment(candidate!, io);
  assert.match(opened[0]!.amendedText.split("\n").filter((line) => /^\s*#/.test(line)).join("\n"), voids, "the record says so beside the task");
  assert.equal(raised.length, 0, "that refusal pages nobody");

  // With no replacement to write, the page itself asks for the correction, so it says the same.
  prOpen.recordRefusedPrOpen(refusal(), AT, log, escalation(raised));
  assert.equal(raised.length, 1);
  assert.match(raised[0]!.body, voids);
});

test("W1-T17680 invariant: a non-comment stale proof still escalates", async (t) => {
  const { dir } = history(t, { "src/feature.ts": `export const READY = true;\nexport const TASK = "${TASK_ID}";\n` });
  // check-proof's output for a proof that matches a non-comment line at base: no comment-only line.
  const plainStale = refusal("discrimination: executed_stale — this proof matches BOTH head and base");
  assert.equal(prOpen.commentOnlyStaleGrep(plainStale), undefined);
  const asked: string[] = [];
  const proofCorrection = await prOpen.proposeStaleProofReplacement(plainStale, AT, dir, async (proof) => (asked.push(proof), { status: 0 }));
  assert.notEqual(proofCorrection?.commentOnly, true);
  assert.ok(asked.every((proof) => proof.startsWith("unit test: ")), "only W1-T10355's unit-test titles are tried");

  const rows: Array<{ step: string; extra?: Row }> = [];
  const raised: Array<{ title: string; body: string }> = [];
  const url = prOpen.recordRefusedPrOpen(plainStale, { ...AT, proofCorrection }, (step, extra) => rows.push({ step, extra }), escalation(raised));
  assert.equal(url, "https://example.invalid/issues/1");
  assert.equal(raised.length, 1);
  assert.doesNotMatch(raised[0]!.body, /no non-comment line was found/);
  assert.ok(rows.some((r) => r.step === "pr.open_refused.escalated"));
  assert.ok(!rows.some((r) => r.extra?.comment_only === true));

  // The build moved the code and left a pointer comment. check-proof grades the head match comment-only before it reads
  // base, but base holds the pattern on a code line, so this is not a comment-only proof and it still pages.
  const moved = history(t, {
    "plan/tasks.yaml": `# ${TASK_ID} moved to src/feature.ts\n`,
    "src/feature.ts": `export const READY = true;\nexport const TASK = "${TASK_ID}";\n`,
  }, `- id: ${TASK_ID}\n`);
  const graded = await prOpen.defaultProofRunnerAsync(STALE_PROOF, moved.mergeBase, moved.dir);
  assert.ok(graded.stdout?.includes(COMMENT_ONLY_DISCRIMINATION_LINE), "check-proof reports the moved code as comment-only");
  const movedRefusal = refusal(graded.stdout!);
  const movedCorrection = await prOpen.proposeStaleProofReplacement(movedRefusal, AT, moved.dir, realRunner().run);
  assert.equal(movedCorrection?.commentOnly, undefined);
  assert.equal(movedCorrection?.proposedProof, undefined);
  const movedRows: Array<{ step: string; extra?: Row }> = [];
  const movedRaised: Array<{ title: string; body: string }> = [];
  prOpen.recordRefusedPrOpen(movedRefusal, { ...AT, proofCorrection: movedCorrection }, (step, extra) => movedRows.push({ step, extra }), escalation(movedRaised));
  assert.equal(movedRaised.length, 1, "a non-comment match at the merge base still pages");
  assert.doesNotMatch(movedRaised[0]!.body, /no non-comment line was found/);
  assert.ok(!movedRows.some((r) => r.extra?.comment_only === true));

  // A comment-only refusal whose correction was not derived as comment-only (an older caller) escalates too.
  const legacy: Array<{ title: string; body: string }> = [];
  prOpen.recordRefusedPrOpen(refusal(), { ...AT, proofCorrection: { outcome: "proposed", proposedProof: "unit test: x", candidates: ["x"] } },
    () => undefined, escalation(legacy));
  assert.equal(legacy.length, 1);
});

test("W1-T17680 invariant: the amended proof fails at base and passes at head", async (t) => {
  const { dir, mergeBase } = history(t, { "src/feature.ts": `export const READY = true;\nexport const TASK = "${TASK_ID}";\n` });
  const correction = await prOpen.proposeStaleProofReplacement(refusal(), AT, dir, realRunner().run);
  assert.equal(correction?.proposedProof, NEW_PROOF);
  // The real check: passes at head (exit 0 with --base) only when it fails at the merge base.
  const atBase = await prOpen.defaultProofRunnerAsync(NEW_PROOF, mergeBase, dir);
  assert.equal(atBase.status, 0, atBase.stdout);
  assert.match(atBase.stdout ?? "", /base/);
  const headOnly = await prOpen.defaultProofRunnerAsync(NEW_PROOF, undefined, dir);
  assert.equal(headOnly.status, 0, "the replacement passes at head");

  // The verification is load-bearing: a candidate the base/head check refuses is never proposed.
  const refused = await prOpen.proposeStaleProofReplacement(refusal(), AT, dir, async () => ({ status: 5, stdout: "executed_stale" }));
  assert.equal(refused?.outcome, "no-candidate");
  assert.equal(refused?.proposedProof, undefined);

  // The writer refuses to guess: a record whose proof drifted is left alone.
  assert.equal(replaceRecordProof(SHARD, TASK_ID, "grep: something else in x", NEW_PROOF), undefined);
  assert.equal(replaceRecordProof(SHARD.replace(TASK_ID, "W1-T1"), TASK_ID, STALE_PROOF, NEW_PROOF), undefined);
});

/** The real refusal-amendment effect over fake git, gh and preflight: the issues it raised for one ledgered replacement. */
async function sweepRaises(shard: string, preflight: PlanPrPreflightResult, kind: Record<string, true> = { comment_only: true }): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t17680-"));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.d", `${TASK_ID}-fixture.yaml`), shard);
  const task = { id: TASK_ID, repo: "remudero", status: "queued", attempts: 0, title: "fixture" } as unknown as Task;
  const now = Date.parse("2026-12-21T20:00:00.000Z");
  const raised: string[] = [];
  const prs: string[] = [];
  const sha = (args: readonly string[]) => args.at(-1) === "origin/main" ? "a".repeat(40) : args.at(-1)!.includes(":") ? "b".repeat(40) : "c".repeat(40);
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath: join(root, "state", "ledger.ndjson"), runId: "SWEEP",
    plan: { tasks: [task], byId: new Map([[TASK_ID, task]]) } as unknown as Plan,
    log: () => undefined, nowMsImpl: () => now,
    issuesImpl: { create: (_title: string, body: string) => (raised.push(body), "https://example.invalid/issues/3"), listOpen: () => [], ensureLabel: () => true },
    planRepairGitImpl: (_file, args) => args.includes("rev-parse") ? `${sha(args)}\n`
      : args.includes("hash-object") ? `${"d".repeat(40)}\n` : args.includes("write-tree") ? `tree-of-${root}\n`
        : args.includes("commit-tree") ? `${"c".repeat(40)}\n` : "",
    worktreeAddImpl: (_repo, path) => { mkdirSync(join(path, "plan", "tasks.d"), { recursive: true }); },
    gitPushRunBranchImpl: () => {}, worktreeRemoveImpl: () => {},
    ghJsonImpl: (args) => {
      if (args[0] === "pr" && args[1] === "list") return prs.map((url) => ({ url }));
      if (args[0] === "pr" && args[1] === "create") return (prs.push("https://github.com/acme/remudero/pull/9"), prs[0]);
      return [];
    },
    buildPlanPrBodyImpl: buildFixturePlanPrBody, reloadPlanForFixImpl: () => undefined,
    planPrPreflightImpl: (_dir: string, at: string) => at === "c".repeat(40) ? preflight : { ok: true, failures: [], unreadable: [] },
  });
  const row = { ts: "2026-12-21T19:59:00.000Z", run_id: `${TASK_ID}-1`, step: prOpen.PR_OPEN_STALE_PROOF_AMENDMENT_STEP, task_id: TASK_ID,
    branch: AT.branch, head_sha: AT.headSha, proof: STALE_PROOF, proposed_proof: NEW_PROOF, ...kind };
  await withLiveWritesAllowed(() => effects.draftRefusalAmendments!(commentOnlyStaleProofCandidates([row], now)));
  return raised;
}

test("W1-T17680: a verified replacement the pass cannot write pages instead of stranding the held task", async () => {
  const green: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
  assert.deepEqual(await sweepRaises(SHARD, green), [], "a written replacement pages no one");

  const drifted = await sweepRaises(SHARD.replace(STALE_PROOF, "grep: something else in x"), green);
  assert.equal(drifted.length, 1);
  assert.match(drifted[0]!, /no longer holds that proof on exactly one line/);

  const red = await sweepRaises(SHARD, { ok: false, failures: [{ check: "lint-plan", firstLine: "lint-plan: refused" }], unreadable: [] });
  assert.equal(red.length, 1);
  assert.match(red[0]!, /lint-plan: refused/);
});

test("a replacement for an edited test or a test-only task that the pass cannot write pages too", async () => {
  const green: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
  const drifted = SHARD.replace(STALE_PROOF, "grep: something else in x");
  for (const kind of ["edited_test", "guard_test"]) {
    assert.deepEqual(await sweepRaises(SHARD, green, { [kind]: true }), [], `${kind}: a written replacement pages no one`);
    assert.equal((await sweepRaises(drifted, green, { [kind]: true })).length, 1, `${kind}: the opener paged nobody, so this pass does`);
  }
});

test("W1-T17680: a refused path missing at the merge base is still a comment-only proof", async (t) => {
  const { dir } = history(t, {
    "docs/note.yaml": `# ${TASK_ID}\n`,
    "src/feature.ts": `export const READY = true;\nexport const TASK = "${TASK_ID}";\n`,
  });
  const correction = await prOpen.proposeStaleProofReplacement(
    refusal(COMMENT_ONLY_OUTPUT, `grep: ${TASK_ID} in docs/note.yaml`), AT, dir, realRunner().run);
  assert.equal(correction?.commentOnly, true);
  assert.equal(correction?.proposedProof, NEW_PROOF);
});
