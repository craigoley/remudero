// A task that adds only tests proves behaviour main already has, so a `unit test:` proof naming its new test passes at the
// merge base too and the opener refuses the finished build. These cases drive the REAL opener correction against a real git
// history with the REAL `rmd check-proof --base` runner, the REAL refusal record, and the REAL candidate reader and writer.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { COMMENT_ONLY_DISCRIMINATION_LINE } from "#src/lib/check-proof.js";
import type { EscalateDeps } from "#src/lib/escalate.js";
import * as prOpen from "#src/lib/pr-open.js";
import { commentOnlyStaleProofCandidates, draftRefusalAmendment, verifiedProofProposal } from "#src/lib/refusal-amendment.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK_ID = "W1-T9917724";
const TITLE = "every thread name fits [15 bytes] and is unique";
const STALE_PROOF = `unit test: ${TITLE}`;
const SUITE = "test/infra/a-thread-is-named.test.ts";
const NEW_PROOF = `grep: every thread name fits \\[15 bytes\\] and is unique in ${SUITE}`;
const SUITE_TEXT = ['import { test } from "node:test";', "", `test("${TITLE}", () => {});`, ""].join("\n");
const NOW = Date.parse("2026-12-27T07:05:00.000Z");

/** A checkout whose HEAD adds `files` on top of origin/main. */
function commitBuild(t: TestContext, files: Record<string, string>, trackMain = true): ReturnType<typeof gitRepo> {
  const repo = gitRepo({ kind: "guard-stale-proof", scope: t });
  if (trackMain) repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD").trim());
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, rel)), { recursive: true });
    writeFileSync(join(repo.dir, rel), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "test: add the guard");
  return repo;
}

const build = (...args: Parameters<typeof commitBuild>): string => commitBuild(...args).dir;

const AT = { taskId: TASK_ID, branch: `run-${TASK_ID}-1`, headSha: "d".repeat(40), declaredFiles: [SUITE], changedFiles: [SUITE] };

const refusal = (proof = STALE_PROOF) =>
  new prOpen.PrOpenRefusedError("stale-proof", `${TASK_ID} proof did not pass against merge base (${proof}): executed_stale`,
    undefined, undefined, undefined, { proof, status: 5, detail: "discrimination: executed_stale — this proof matches BOTH head and base" });

const propose = (dir: string, proof = STALE_PROOF, at: Partial<typeof AT> = {}, run: typeof prOpen.defaultProofRunnerAsync = prOpen.defaultProofRunnerAsync) =>
  prOpen.proposeStaleProofReplacement(refusal(proof), { ...AT, ...at }, dir, (p, base, root, target) => run(p, base, root, target));

/** The refusal as the run records it: its ledger rows and every page it raised. */
function record(proofCorrection: prOpen.StaleProofCorrection | undefined, refused = refusal()) {
  const rows: Record<string, unknown>[] = [];
  const pages: string[] = [];
  const deps = {
    issues: { create: (_title: string, body: string) => (pages.push(body), "https://example.invalid/issues/1"), listOpen: () => [], ensureLabel: () => true },
    ledgerPath: join(tmpdir(), "guard-proof-ledger.ndjson"), runId: `${TASK_ID}-1`,
  } as unknown as EscalateDeps;
  prOpen.recordRefusedPrOpen(refused, { ...AT, proofCorrection },
    (step, extra) => rows.push({ ts: "2026-12-27T07:00:00.000Z", run_id: `${TASK_ID}-1`, step, ...extra }), deps);
  return { rows, pages, steps: rows.map((row) => row.step) };
}

test("a test-only task's stale proof is replaced by a grep for its new test, checked against the merge base", async (t) => {
  const dir = build(t, { [SUITE]: SUITE_TEXT });
  const found = await propose(dir);
  assert.deepEqual(found, { outcome: "proposed", proposedProof: NEW_PROOF, candidates: [NEW_PROOF], guardTest: SUITE });
});

test("the sweep writes a test-only task's corrected proof into its record and pages nobody", async (t) => {
  const { rows, pages, steps } = record(await propose(build(t, { [SUITE]: SUITE_TEXT })));
  assert.deepEqual(pages, []);
  assert.deepEqual(steps, ["pr.open_refused", prOpen.PR_OPEN_STALE_PROOF_AMENDMENT_STEP], "the task is neither retired nor paged");
  assert.equal(verifiedProofProposal(rows, TASK_ID), undefined, "the page triage does not write it a second time");
  const [candidate, ...more] = commentOnlyStaleProofCandidates(rows, NOW);
  assert.deepEqual(more, []);

  const opened: Array<{ amendedText: string; prIntro: string }> = [];
  const shard = [`- id: ${TASK_ID}`, "  title: a fixture task", "  status: queued", "  acceptance:", "    - claim: every name is unique",
    `      proof: "${STALE_PROOF}"`, "    - claim: another", '      proof: "unit test: another"', ""].join("\n");
  const result = await draftRefusalAmendment(candidate!, {
    readShard: () => ({ relPath: `plan/tasks.d/${TASK_ID}-a-fixture-task.yaml`, text: shard }),
    probeExisting: () => undefined,
    openAmendmentPr: (input) => (opened.push(input), { prUrl: "https://example.invalid/pull/2" }),
    nowIso: () => "2026-12-27T07:01:00.000Z",
  });
  assert.equal(result.outcome, "drafted");
  assert.ok(opened[0]!.amendedText.includes(`      proof: ${JSON.stringify(NEW_PROOF)}`), opened[0]!.amendedText);
  assert.ok(opened[0]!.amendedText.includes('proof: "unit test: another"'), "no other criterion changes");
  assert.match(opened[0]!.prIntro, /named a new test that passes on main too, because this task adds only tests/);
});

const MARKER = "THREAD_NAME_GUARD";
const MARKER_PROOF = `grep: ${MARKER} in ${SUITE}`;
const commentOnly = () => new prOpen.PrOpenRefusedError("stale-proof", `${TASK_ID} proof did not pass against merge base (${MARKER_PROOF}): executed_stale`,
  undefined, undefined, undefined, { proof: MARKER_PROOF, status: 5, detail: `verdict:    pass\n${COMMENT_ONLY_DISCRIMINATION_LINE}` });

test("a test-only task's marker proof that matches only a comment is replaced by a test title in the same file", async (t) => {
  const dir = build(t, { [SUITE]: `// ${MARKER}\n${SUITE_TEXT}` });
  const real = await prOpen.defaultProofRunnerAsync(MARKER_PROOF, "origin/main", dir);
  assert.match(`${real.stdout}`, new RegExp(COMMENT_ONLY_DISCRIMINATION_LINE), "the real opener check refuses this proof");
  const found = await prOpen.proposeStaleProofReplacement(commentOnly(), AT, dir);
  assert.deepEqual(found, { outcome: "proposed", proposedProof: NEW_PROOF, candidates: [NEW_PROOF], commentOnly: true });

  const { pages, rows } = record(found, commentOnly());
  assert.deepEqual(pages, [], "nobody is paged for it");
  assert.equal(commentOnlyStaleProofCandidates(rows, NOW).length, 1, "the amendment pass writes it");
});

test("a test-only task's marker proof still pages when no title in its file can be checked", async (t) => {
  const dir = build(t, { [SUITE]: `// ${MARKER}\n${SUITE_TEXT}` });
  const propose = (at: Partial<typeof AT>, root = dir, run = prOpen.defaultProofRunnerAsync) =>
    prOpen.proposeStaleProofReplacement(commentOnly(), { ...AT, ...at }, root, run);
  assert.equal(await propose({ changedFiles: ["test/infra/another.test.ts"] }), undefined, "the branch did not change the file");
  assert.equal(await propose({ declaredFiles: ["test/infra/another.test.ts"] }), undefined, "the task does not declare the file");
  assert.equal(await propose({}, dir, async () => ({ status: 5, stdout: "executed_stale", stderr: "" })), undefined, "check-proof refuses it");

  const moved = commitBuild(t, { [SUITE]: `const ${MARKER} = 1;\n${SUITE_TEXT}` });
  moved.git("update-ref", "refs/remotes/origin/main", moved.git("rev-parse", "HEAD").trim());
  writeFileSync(join(moved.dir, SUITE), `// ${MARKER}\n${SUITE_TEXT}`);
  moved.git("commit", "-q", "-a", "-m", "test: leave only a comment");
  assert.equal(await propose({}, moved.dir), undefined, "main holds the marker in code, so the proof is stale for a real reason");
});

test("a test-only task whose stale proof has no checked replacement still pages with the guard advice", async (t) => {
  const dir = build(t, { [SUITE]: SUITE_TEXT });
  assert.equal(await propose(dir, "unit test: a title no file holds"), undefined);
  assert.equal(await propose(dir, "grep: thread in test/infra/a-thread-is-named.test.ts"), undefined, "a grep proof is no test title");
  assert.equal(await propose(dir, STALE_PROOF, { changedFiles: ["test/infra/another.test.ts"] }), undefined, "the branch did not add the file");
  assert.equal(await propose(dir, STALE_PROOF, {}, async () => ({ status: 5, stdout: "executed_stale", stderr: "" })), undefined,
    "a replacement that check-proof refuses is never proposed");
  assert.equal(await propose(build(t, { [SUITE]: SUITE_TEXT }, false)), undefined, "no merge base, nothing checked");

  const { pages, steps } = record(undefined);
  assert.equal(pages.length, 1);
  assert.match(pages[0]!, /GUARD task/);
  assert.deepEqual(steps, ["pr.open_refused", "pr.open_guard_proof_amendment", "pr.open_refused.escalated"]);
});
