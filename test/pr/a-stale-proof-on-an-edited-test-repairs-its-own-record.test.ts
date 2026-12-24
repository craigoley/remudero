// W1-T18389. CONSOLE-T321 was built four times in 22 hours and refused each time, because its third proof named a test
// that was already on main and that its design told the worker to edit. These cases drive the REAL opener correction
// against a real git history with the REAL `rmd check-proof --base` runner, the REAL refusal record, and the REAL
// refusal-amendment candidate reader and writer.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { EscalateDeps } from "#src/lib/escalate.js";
import * as prOpen from "#src/lib/pr-open.js";
import { commentOnlyStaleProofCandidates, draftRefusalAmendment, verifiedProofProposal } from "#src/lib/refusal-amendment.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type Row = Record<string, unknown>;

const TASK_ID = "CONSOLE-T9918389";
const TITLE = "the repository page paints its chrome before any read lands";
const STALE_PROOF = `unit test: ${TITLE}`;
const BRANCH = `run-${TASK_ID}-1`;
const SUITE = "tests/unit/page-streams.test.tsx";

const suite = (label: string, extra = ""): string => [
  'test("another page is not touched", () => {',
  '  expect(html).toContain("reading /v1/status");',
  "});",
  "",
  `test("${TITLE}", async () => {`,
  "  const html = await render();",
  `  expect(html).toContain("${label}");`,
  ...(extra ? [extra] : []),
  "});",
  "",
  'test("a later test", () => {',
  "  expect(later()).toBe(true);",
  "});",
  "",
].join("\n");

/** A checkout whose origin/main holds `base`, and whose HEAD adds `head` on top. */
function history(t: TestContext, base: Record<string, string>, head: Record<string, string>): string {
  const repo = gitRepo({ kind: "edited-test-stale-proof", scope: t });
  const commit = (files: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, rel)), { recursive: true });
      writeFileSync(join(repo.dir, rel), content);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "fixture");
  };
  commit({ "app/page.tsx": "export const label = 1;\n", ...base });
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD").trim());
  commit({ "app/page.tsx": "export const label = 2;\n", ...head });
  return repo.dir;
}

const refusal = (proof = STALE_PROOF): prOpen.PrOpenRefusedError =>
  new prOpen.PrOpenRefusedError("stale-proof", `${TASK_ID} proof did not pass against merge base (${proof}): executed_stale`,
    undefined, undefined, undefined, { proof, status: 5, detail: "discrimination: executed_stale — this proof matches BOTH head and base" });

const at = (file = SUITE, changed = ["app/page.tsx", file]) =>
  ({ taskId: TASK_ID, branch: BRANCH, headSha: "d".repeat(40), declaredFiles: ["app/page.tsx", file], changedFiles: changed });

const propose = (dir: string, where = at(), proof = STALE_PROOF) =>
  prOpen.proposeStaleProofReplacement(refusal(proof), where, dir,
    (p, base, root, target) => prOpen.defaultProofRunnerAsync(p, base, root, target));

/** The refusal as the run records it: its ledger rows and every page it raised. */
function record(where: ReturnType<typeof at>, proofCorrection: prOpen.StaleProofCorrection | undefined, proof = STALE_PROOF) {
  const rows: Row[] = [];
  const pages: string[] = [];
  const deps = {
    issues: { create: (_title: string, body: string) => (pages.push(body), "https://example.invalid/issues/1"), listOpen: () => [], ensureLabel: () => true },
    ledgerPath: join(tmpdir(), "edited-test-ledger.ndjson"), runId: `${TASK_ID}-1`,
  } as unknown as EscalateDeps;
  prOpen.recordRefusedPrOpen(refusal(proof), { ...where, proofCorrection },
    (step, extra) => rows.push({ ts: "2026-12-23T14:00:00.000Z", run_id: `${TASK_ID}-1`, step, ...extra }), deps);
  return { rows, pages };
}

const NOW = Date.parse("2026-12-23T14:01:00.000Z");
const ADDED = 'grep: expect(html)\\.toContain("reading /v1/views/repositories"); in ';

test("W1-T18389 criterion 1: an edited test's added line replaces its stale title", async (t) => {
  const dir = history(t, { [SUITE]: suite("reading /v1/repos") }, {
    [SUITE]: suite("reading /v1/views/repositories", "  // reading /v1/views/repositories, as the page says"),
  });
  const found = await propose(dir);
  assert.equal(found?.outcome, "proposed");
  assert.equal(found?.editedTest, SUITE);
  assert.equal(found?.proposedProof, ADDED + SUITE);

  const lines = prOpen.linesAddedInsideTest(TITLE,
    ['test("first", () => {', `  // unlike ${TITLE}`, "  expect(outside).toBe(1);", "});", "test(", `  "${TITLE}",`, "  () => {", "    const setup = prepare();", "    // a note about the setup",
      "    expect(old).toBe(2);", "    expect(fresh).toBe(3);", "  },", ");", 'test("last", () => {', "  expect(after).toBe(4);", "});"].join("\n"),
    "expect(old).toBe(2);", "@@ -0,0 +1,16 @@");
  assert.deepEqual(lines, ["expect(fresh).toBe(3);", "const setup = prepare();"],
    "only this test's own new lines count, assertions first");
  assert.deepEqual(prOpen.linesAddedInsideTest("no such title", "test(", "", ""), []);
});

test("W1-T18389 criterion 2: the sweep writes the replacement into the record and pages nobody", async (t) => {
  const dir = history(t, { [SUITE]: suite("reading /v1/repos") }, { [SUITE]: suite("reading /v1/views/repositories") });
  const { rows, pages } = record(at(), await propose(dir));
  assert.deepEqual(pages, []);
  assert.equal(verifiedProofProposal(rows, TASK_ID), undefined, "the page triage does not write it a second time");
  const [candidate, ...more] = commentOnlyStaleProofCandidates(rows, NOW);
  assert.deepEqual(more, []);

  const opened: Array<{ amendedText: string; prIntro: string }> = [];
  const shard = [`- id: ${TASK_ID}`, "  title: a fixture task", "  status: queued", "  acceptance:", "    - claim: the label names the view",
    `      proof: "${STALE_PROOF}"`, "    - claim: another", '      proof: "unit test: another"', ""].join("\n");
  const result = await draftRefusalAmendment(candidate!, {
    readShard: () => ({ relPath: `plan/tasks.d/${TASK_ID}-a-fixture-task.yaml`, text: shard }),
    probeExisting: () => undefined,
    openAmendmentPr: (input) => (opened.push(input), { prUrl: "https://example.invalid/pull/2" }),
    nowIso: () => "2026-12-23T14:01:00.000Z",
  });
  assert.equal(result.outcome, "drafted");
  assert.ok(opened[0]!.amendedText.includes(`      proof: ${JSON.stringify(ADDED + SUITE)}`), opened[0]!.amendedText);
  assert.ok(!opened[0]!.amendedText.includes(`proof: "${STALE_PROOF}"`));
  assert.ok(opened[0]!.amendedText.includes('proof: "unit test: another"'), "no other criterion changes");
  assert.match(opened[0]!.prIntro, /W1-T18389.*named a test main already held, which the build edited/);
});

test("W1-T18389 criterion 3: a test in any folder is repaired the same way", async (t) => {
  for (const file of ["test/page-streams.test.ts", "__tests__/page-streams.test.tsx", "e2e/page-streams.spec.ts"]) {
    const dir = history(t, { [file]: suite("reading /v1/repos") }, { [file]: suite("reading /v1/views/repositories") });
    assert.equal((await propose(dir, at(file)))?.proposedProof, ADDED + file);
  }
});

test("W1-T18389 criterion 4: with no usable line the page names the proof and the test file", async (t) => {
  const dir = history(t, { [SUITE]: suite("reading /v1/repos") }, { [SUITE]: suite("reading /v1/repos", "  // only a comment was added here") });
  const found = await propose(dir);
  assert.notEqual(found?.outcome, "proposed");
  assert.equal(found?.editedTest, SUITE);
  const { rows, pages } = record(at(), found);
  assert.equal(pages.length, 1);
  assert.ok(pages[0]!.includes(`The proof \`${STALE_PROOF}\` names a test that main already holds in \`${SUITE}\``), pages[0]);
  assert.deepEqual(commentOnlyStaleProofCandidates(rows, NOW), []);
});

test("W1-T18389 criterion 5: other stale proofs are handled as before", async (t) => {
  const edited = { [SUITE]: suite("reading /v1/views/repositories") };
  const dir = history(t, { [SUITE]: suite("reading /v1/repos") }, edited);
  const untouched = await propose(dir, at(SUITE, ["app/page.tsx"]));
  assert.equal(untouched?.editedTest, undefined, "a test the branch did not change is no edited test");
  assert.equal(record(at(), untouched).pages.length, 1);
  assert.equal((await propose(dir, at(), "unit test: a title no file holds"))?.editedTest, undefined);
  assert.equal((await propose(dir, at(), "grep: label in app/page.tsx"))?.editedTest, undefined);

  // A title proposed by W1-T10355 still pages, also when the refused title sits in an edited test.
  const titled = record(at(), { outcome: "proposed", proposedProof: "unit test: a new title", candidates: [], editedTest: SUITE });
  assert.equal(titled.pages.length, 1);
  assert.equal(verifiedProofProposal(titled.rows, TASK_ID)?.newProof, "unit test: a new title");

  const guard = { ...at("test/a-guard.test.ts"), declaredFiles: ["test/a-guard.test.ts"] };
  assert.equal(await prOpen.proposeStaleProofReplacement(refusal(), guard, dir), undefined);
});
