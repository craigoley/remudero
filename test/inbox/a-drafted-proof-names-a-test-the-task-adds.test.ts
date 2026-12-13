/**
 * W1-T16813: in ten days 137 inbox approvals were refused for proof discrimination. A drafted `unit test:` proof named
 * a test origin/main already holds, so it passed at the base too and the plan-PR preflight refused the shard after an
 * id was reserved. The draft lint now refuses such a title, and the draft prompt and its worked example title every
 * proof `NEW-<n> criterion <k>: ...`, which no base test carries.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  assertRatificationDraftFileable, checkoutRepoFacts, inboxDraftExampleFragmentYaml, inboxDraftPrompt, lintDraftedFragment,
  lintDraftedFragmentWithRepair, type DraftLintViolation, type DraftRepoFacts, type Proposal,
} from "#src/lib/inbox.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const CHECK = "draft-proof-already-resolves";
const EXISTING_TITLE = "an inline ops catalog changes only its queued status scalars";
const PINNING_SUITE_PATH = "test/plan/merge-credit-and-status-reconcile-cover-both-catalogs.test.ts";
const WHOLE_FILE_SUITE_PATH = "test/a-batched-pr-carries-its-merge-time.test.ts";

// A draft the inbox-draft lane wrote on the core host (2026-12-02) and the plan-PR preflight refused: its third
// criterion cites a pinning test that origin/main already holds, under an invariant claim.
const PROPOSAL = "followup:W1-T14622-1796208481909:2026-12-02T11:57:13.148Z:0";
const STAMP = `- ${PROPOSAL} (Drops a flipped ops record's needs_input question from the ops merged candidate and its landed bytes, so the lint gate s) — RATIFIED 2026-12-02 -> NEW-1.`;
const REFUSED_DRAFT = [
  "- id: NEW-1",
  "  title: The ops-catalog merged candidate keeps a flipped record's needs_input question, so the lint gate holds the status flip",
  "  repo: remudero",
  "  depends_on: []",
  "  type: implement",
  "  verify: auto",
  "  risk: high",
  "  band_meaning: span",
  "  status: queued",
  "  attempts: 0",
  "  files:",
  "    - src/run-task.ts",
  `    - ${PINNING_SUITE_PATH}`,
  "  design: |-",
  "    INVARIANT ops-flip-touches-only-the-status-scalar: a queued ops record with no needs_input block flips by its status scalar alone, and every other byte of its catalog stays the same.",
  "    INVARIANT ops-flip-never-touches-a-retired-record: an operator-retired ops record is never flipped, and the ops candidate still moves a task only from queued to merged.",
  "    CHANGE in src/run-task.ts buildCatalogPlanReconcileInput: the 'after' lint candidate built from the selected flips (the changed task list) drops the flipped task's needs_input key, so the needs-input check cannot gain a block violation and hold the flip. mergedCatalogStatusBytes deletes the whole needs_input pair of each flipped record (its key line through the last line of its value, with the line break) and changes nothing else. The public path, reconcileShardStatus in src/lib/plan-reconcile.ts, is the reference behavior and is not changed.",
  "  acceptance:",
  "    - claim: a flipped ops record holding an open needs_input question is not held by the lint gate, because the lint candidate that judges the flip drops its question as the public path does",
  '      proof: "unit test: an ops shard holding an open question lands its status flip with no needs-input hold"',
  '    - claim: "the bytes the ops landing writes for a flipped record lose the whole needs_input block, keep status: merged, and leave every other byte the same"',
  '      proof: "unit test: an inline ops catalog flip removes a needs_input block and keeps every other byte"',
  "    - claim: invariant:ops-flip-touches-only-the-status-scalar — a queued ops record with no question flips by its status scalar alone and every other byte stays the same",
  `      proof: "unit test: ${EXISTING_TITLE}"`,
  "    - claim: invariant:ops-flip-never-touches-a-retired-record — an operator-retired ops record stays untouched and the ops candidate only moves a task from queued to merged",
  '      proof: "unit test: an operator-retired ops task remains untouched despite public merge credit"',
  "  origin: follow-up-harvest:W1-T14622",
].join("\n");

// The pinning suite as origin/main holds it: criterion-titled tests beside the plain title the draft cited.
const PINNING_SUITE = [
  'import { test } from "node:test";',
  "",
  'test("W1-T12210 criterion 1: real cadence composition gives an ops task credit from its merged public implementation", async t => {});',
  'test("a synchronous public landing failure still attempts the independent ops group and preserves its cause", async t => {});',
  `test("${EXISTING_TITLE}", async t => {`,
  '  const catalog = "- id: W1-T1\\n  status: queued\\n";',
  "});",
  'test("a mixed-status inline catalog passes the real ops landing preflight", async t => {});',
  "",
].join("\n");

// A whole-file suite whose only test is titled by its own path, as several suites on origin/main are.
const WHOLE_FILE_SUITE = `import { test } from "node:test";\n\ntest("${WHOLE_FILE_SUITE_PATH}", () => {});\n`;

function tree(t: { after: (fn: () => void) => void }, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16813-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

function baseTree(t: { after: (fn: () => void) => void }, extra: Record<string, string> = {}): string {
  return tree(t, {
    "src/run-task.ts": "export const runTask = 1;\n",
    [PINNING_SUITE_PATH]: PINNING_SUITE,
    [WHOLE_FILE_SUITE_PATH]: WHOLE_FILE_SUITE,
    ...extra,
  });
}

const resolves = (violations: readonly DraftLintViolation[]): DraftLintViolation[] => violations.filter((v) => v.check === CHECK);

/** The production lint as the draft lane's evaluate step calls it, on facts read off a checkout. */
function laneLint(fragmentYaml: string, facts: DraftRepoFacts): DraftLintViolation[] {
  return lintDraftedFragmentWithRepair(fragmentYaml, PROPOSAL, STAMP, facts, false).violations;
}

const retitled = (yaml: string): string => {
  let k = 0;
  return yaml.replace(/proof: "unit test: /g, () => `proof: "unit test: NEW-1 criterion ${++k}: `);
};

test("W1-T16813 criterion 1: a drafted unit-test title that already resolves in test/ at the base is a block violation", (t) => {
  const root = baseTree(t);
  const hits = resolves(laneLint(REFUSED_DRAFT, checkoutRepoFacts(root)));
  assert.equal(hits.length, 1, `only the criterion citing an existing test is refused: ${JSON.stringify(hits)}`);
  assert.equal(hits[0]!.severity, "block");
  assert.match(hits[0]!.message, /^NEW-1: criterion 3 /);
  assert.ok(hits[0]!.message.includes(JSON.stringify(EXISTING_TITLE)), hits[0]!.message);
  assert.ok(hits[0]!.message.includes("NEW-1 criterion 3: "), "the refusal names the title form a new test takes");

  // The approve floor reads the same checkout and refuses the same draft, naming the check.
  assert.throws(() => assertRatificationDraftFileable(REFUSED_DRAFT, PROPOSAL, STAMP, undefined, root),
    (e: Error) => e.message.includes(`[${CHECK}]`) && e.message.includes(EXISTING_TITLE));
});

test("W1-T16813 criterion 1: a title that is a literal substring of a base test title resolves, as the reviewer's escaped name filter runs it", (t) => {
  const facts = checkoutRepoFacts(baseTree(t));
  const cited = REFUSED_DRAFT.replace(`unit test: ${EXISTING_TITLE}`, "unit test: changes only its queued status");
  assert.equal(resolves(laneLint(cited, facts)).length, 1, "a substring of the base title runs that test at the base");
  const regexShaped = REFUSED_DRAFT.replace(`unit test: ${EXISTING_TITLE}`, "unit test: an inline ops catalog changes only its queued status scalar.");
  assert.deepEqual(resolves(laneLint(regexShaped, facts)), [], "the reviewer escapes the title, so `.` is a literal, not any character");
  const recased = REFUSED_DRAFT.replace(`unit test: ${EXISTING_TITLE}`, "unit test: An Inline Ops Catalog Changes Only Its Queued Status Scalars");
  assert.deepEqual(resolves(laneLint(recased, facts)), [], "the name filter is case-sensitive");
});

test("W1-T16813 criterion 2: the refusal fires on a kind: guard criterion and on an invariant claim", (t) => {
  const facts = checkoutRepoFacts(baseTree(t));
  const guardedInvariant = REFUSED_DRAFT.replace(`      proof: "unit test: ${EXISTING_TITLE}"`,
    `      proof: "unit test: ${EXISTING_TITLE}"\n      kind: guard`);
  assert.notEqual(guardedInvariant, REFUSED_DRAFT, "positive control: the guard line was added");
  const hits = resolves(laneLint(guardedInvariant, facts));
  assert.equal(hits.length, 1, "an invariant claim that also declares kind: guard");
  assert.match(hits[0]!.message, /^NEW-1: criterion 3 /);

  const plainGuard = REFUSED_DRAFT
    .replace("    - claim: invariant:ops-flip-touches-only-the-status-scalar — a queued", "    - claim: a queued")
    .replace(`      proof: "unit test: ${EXISTING_TITLE}"`, `      proof: "unit test: ${EXISTING_TITLE}"\n      kind: guard`);
  assert.equal(resolves(laneLint(plainGuard, facts)).length, 1, "a guard criterion that claims no invariant");
});

test("W1-T16813 criterion 3: the prompt and its example title every unit-test proof NEW-<n> criterion <k>, and such a draft passes", (t) => {
  const proposal: Proposal = { id: "P42", summary: "do the thing", evidenceAnchors: [] };
  const prompt = inboxDraftPrompt(proposal, "- id: W1-T1\n", "run-1");
  const rule = prompt.split("\n").find((line) => line.includes("`NEW-<n> criterion <k>: "));
  assert.ok(rule, "the prompt names the NEW-<n> criterion <k> title form");
  assert.match(rule!, /invariant/i);
  assert.match(rule!, /guard/i);

  const example = inboxDraftExampleFragmentYaml();
  const proofs = [...example.matchAll(/proof: "unit test: ([^"]*)"/g)].map((m) => m[1]!);
  assert.ok(proofs.length >= 2, "the example proves its criteria, an invariant among them, with unit tests");
  proofs.forEach((title, i) => assert.ok(title.startsWith(`NEW-1 criterion ${i + 1}: `), `example proof ${i + 1}: ${title}`));

  // A base that holds the plain titles the example used to cite: the old form resolves there, the new form does not.
  const exampleTitles = proofs.map((title) => title.replace(/^NEW-1 criterion \d+: /, ""));
  const root = baseTree(t, { "test/plan.test.ts": exampleTitles.map((title) => `test(${JSON.stringify(title)}, () => {});\n`).join("") });
  const facts = checkoutRepoFacts(root);
  const oldForm = example.replace(/unit test: NEW-1 criterion \d+: /g, "unit test: ");
  assert.equal(resolves(lintDraftedFragment(oldForm, "P-EXAMPLE", undefined, undefined, facts.moduleExists, facts.readGrepProofFile,
    facts.pathIsDirectory, facts.pathExistsAtBase, facts.baseTestTitles)).length, proofs.length, "positive control: the old form is refused");
  assert.deepEqual(resolves(lintDraftedFragment(example, "P-EXAMPLE", undefined, undefined, facts.moduleExists, facts.readGrepProofFile,
    facts.pathIsDirectory, facts.pathExistsAtBase, facts.baseTestTitles)), []);

  // The refused production draft, retitled as the prompt now asks, passes the check on the same base.
  const fixed = retitled(REFUSED_DRAFT);
  assert.ok(fixed.includes(`unit test: NEW-1 criterion 3: ${EXISTING_TITLE}`));
  assert.deepEqual(resolves(laneLint(fixed, checkoutRepoFacts(baseTree(t)))), []);
});

test("W1-T16813 criterion 4: drafts with no resolving title, a grep proof and a test-file path proof lint exactly as before", (t) => {
  const facts = checkoutRepoFacts(baseTree(t));
  const before: DraftRepoFacts = { ...facts, baseTestTitles: () => [] };
  const draft = retitled(REFUSED_DRAFT)
    .replace(`      proof: "unit test: NEW-1 criterion 2: an inline ops catalog flip removes a needs_input block and keeps every other byte"`,
      `      proof: "grep: ${EXISTING_TITLE} in ${PINNING_SUITE_PATH}"`)
    .replace(`      proof: "unit test: NEW-1 criterion 4: an operator-retired ops task remains untouched despite public merge credit"`,
      `      proof: "unit test: ${WHOLE_FILE_SUITE_PATH}"`);
  assert.ok(draft.includes("grep: ") && draft.includes(`unit test: ${WHOLE_FILE_SUITE_PATH}`), "positive control: both proof forms are present");
  assert.ok(facts.baseTestTitles!().includes(WHOLE_FILE_SUITE_PATH), "positive control: a base title equals the path proof's text");
  const now = laneLint(draft, facts);
  assert.deepEqual(resolves(now), []);
  assert.deepEqual(now, laneLint(draft, before));
  assert.deepEqual(lintDraftedFragment(draft, PROPOSAL, STAMP, undefined, facts.moduleExists, facts.readGrepProofFile, facts.pathIsDirectory,
    facts.pathExistsAtBase, facts.baseTestTitles), lintDraftedFragment(draft, PROPOSAL, STAMP, undefined, facts.moduleExists,
    facts.readGrepProofFile, facts.pathIsDirectory, facts.pathExistsAtBase));

  // A task aimed at another repository runs its proofs against that repository's tests, not this checkout's.
  const elsewhere = REFUSED_DRAFT.replace("  repo: remudero\n", "  repo: synthwatch\n");
  assert.deepEqual(resolves(laneLint(elsewhere, facts)), []);
});

test("W1-T16813 criterion 4: the default base reader reads the test titles of test/ files under the checkout root", (t) => {
  const root = baseTree(t, {
    "test/nested/deeper/a-suite.test.ts": 'import { it } from "node:test";\nit(\'a nested \\\'quoted\\\' title\', () => {});\n',
    "test/fixtures/notes.md": 'test("a title in a markdown file", () => {});\n',
    "src/lib/colocated.test.ts": 'test("a title outside test/", () => {});\n',
    "test/a-directory.test.ts/inner.txt": "a directory named like a suite is skipped\n",
  });
  const titles = checkoutRepoFacts(root).baseTestTitles!();
  assert.ok(titles.includes(EXISTING_TITLE), "a title from the pinning suite");
  assert.ok(titles.includes("a nested 'quoted' title"), "a nested suite's it() title, unescaped");
  assert.ok(titles.includes(WHOLE_FILE_SUITE_PATH));
  assert.ok(!titles.includes("a title in a markdown file"), "only *.test.ts files are read");
  assert.ok(!titles.includes("a title outside test/"), "only test/ is read");

  const bare = tree(t, { "src/run-task.ts": "export const runTask = 1;\n" });
  assert.deepEqual(checkoutRepoFacts(bare).baseTestTitles!(), [], "a checkout with no test/ holds no title");
});
