/**
 * W1-T18828: a drafted task whose proof ops-gate cannot read is sent back before its plan PR opens. ops #7489 filed three approved
 * proposals together; one proof was prose that named a test file, which core's linter runs and ops-gate refuses, so all three waited.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import * as inbox from "#src/lib/inbox.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { opsGateShapeProblems } from "#src/lib/plan-task-migration.js";
import { lintFiledTasks } from "#src/lib/relint.js";
import { parseWhitelistedProof } from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** The proof ops #7489 went red on, shortened. */
const BARE = "manual-free check: the report quotes the title of the test at test/serve-orphan-teardown.test.ts";
const REFUSED = /does not start with `unit test:` or `grep:`, so the plan PR's gate refuses it/;

const record = (id: string, proof: string, title = "Say whether the teardown test names the server"): string => [
  `- id: ${id}`,
  `  title: ${JSON.stringify(title)}`,
  "  repo: remudero",
  "  origin: \"operator-session#w1-t18828-fixture\"",
  "  depends_on: []",
  "  type: recon",
  "  verify: auto",
  "  risk: low",
  "  status: queued",
  "  attempts: 0",
  "  files: [test/serve-orphan-teardown.test.ts]",
  "  design: |",
  "    NO-INVARIANTS: a fixture record with no standing guarantee.",
  "  acceptance:",
  `    - claim: "The report says what the test names (${id})"`,
  `      proof: ${JSON.stringify(proof)}`,
  "",
].join("\n");

const context: inbox.ReadinessContext = { plan: loadPlanFromYaml("[]", "fixture"), isMerged: () => true, grepAnchorTrue: () => true,
  openProposalIds: new Set(), isRatified: () => false };

/** One approved proposal's classification, with its draft's only proof. */
function classified(id: string, taskId: string, title: string, proof: string): inbox.InboxClassification {
  const proposal: inbox.Proposal = { id, summary: "teardown wording", evidenceAnchors: [] };
  return inbox.classifyProposal(proposal, { proposalId: id, fragmentYaml: record(taskId, proof, title),
    stampLine: inbox.composeStampLine(id, "teardown wording", [taskId]), anchorFingerprint: inbox.anchorFingerprint([]) }, context);
}

const filedRefusals = (t: Parameters<typeof ownedFixtureDir>[0], proof: string): string[] => {
  const root = ownedFixtureDir(t, "t18828-filed").dir;
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(root, "plan", "tasks.d", "W1-T910-filed.yaml"), record("W1-T910", proof));
  return lintFiledTasks(root, ["W1-T910"]).filter((v) => v.check === "proof-dialect" && v.severity === "block").map((v) => v.message);
};

test("plan gate grep-absent criterion 1: a removal proof that names its file is accepted by every pre-PR check", (t) => {
  const proof = "grep-absent: obsolete counter in test/serve-orphan-teardown.test.ts";
  assert.deepEqual(inbox.lintDraftedFragment(record("NEW-1", proof), "P1").filter((v) => v.check === "proof-dialect"), []);
  assert.deepEqual(filedRefusals(t, proof), []);
  const [task] = parseYaml(record("W1-T910", proof), { version: "1.1" }) as Record<string, unknown>[];
  assert.deepEqual(opsGateShapeProblems(task!), []);
});

/** The parser's own reason, which every refusal has quoted since W1-T19143. */
const NO_FILE = /no `in <path>` clause — a `grep:` proof needs an explicit file target/;

test("plan gate grep-absent criterion 2: a removal proof that names no file is refused by every pre-PR check", (t) => {
  for (const proof of ["grep-absent: obsolete counter", "grep-absent: obsolete counter in", "grep-absent: obsolete counter in src/hud.ts extra", "grep-absent: in src/hud.ts"]) {
    const drafted = inbox.lintDraftedFragment(record("NEW-1", proof), "P1").filter((v) => v.check === "proof-dialect");
    assert.equal(drafted.length, 1, `draft: ${proof}`);
    assert.equal(drafted[0]!.severity, "block");
    assert.match(drafted[0]!.message, NO_FILE, proof);
    const filed = filedRefusals(t, proof);
    assert.equal(filed.length, 1, `filed: ${proof}`);
    assert.match(filed[0]!, NO_FILE, proof);
    const [task] = parseYaml(record("W1-T910", proof), { version: "1.1" }) as Record<string, unknown>[];
    assert.deepEqual(opsGateShapeProblems(task!), ["acceptance item 1 has a 'grep-absent:' proof that names no file"], proof);
  }
});

test("W1-T18828 criterion 1: a proof without a prefix is refused before its plan PR opens", (t) => {
  assert.ok(parseWhitelistedProof(BARE), "setup: core's own linter can run this proof, so nothing else refuses it");
  const drafted = inbox.lintDraftedFragment(record("NEW-1", BARE), "P1").filter((v) => v.check === "proof-dialect");
  assert.equal(drafted.length, 1);
  assert.match(drafted[0]!.message, REFUSED);
  const approved = inbox.relintRatificationFragment(record("NEW-1", BARE), "P1");
  assert.equal(approved.ok, false);
  assert.match(approved.ok ? "" : approved.reason, REFUSED);
  const filed = filedRefusals(t, BARE);
  assert.equal(filed.length, 1, "a triage or plan run's own record as well");
  assert.match(filed[0]!, REFUSED);
});

test("W1-T18828 criterion 2: one refused draft leaves the good ones in its batch", () => {
  const good = "grep: ALREADY-LANDED in test/serve-orphan-teardown.test.ts";
  const batch = inbox.planRatificationBatch([
    classified("P1", "NEW-1", "Measure how long nightly backups take", good),
    classified("P2", "NEW-2", "Say whether the teardown test names the server", BARE),
    classified("P3", "NEW-3", "List unused Console feature flags", good),
  ], "");
  assert.ok(batch.ok);
  assert.deepEqual(batch.accepted.map((p) => p.proposalId), ["P1", "P3"]);
  assert.deepEqual(batch.skipped.map((s) => s.proposalId), ["P2"]);
  assert.match(batch.skipped[0]!.reason, REFUSED);
});

test("W1-T18828 criterion 3: the drafts, the filed records and the port of ops-gate agree", (t) => {
  const gate = (proof: string): boolean => opsGateShapeProblems({ id: "W1-T910", title: "t", repo: "remudero", type: "recon", verify: "auto",
    risk: "low", status: "queued", attempts: 0, acceptance: [{ claim: "c", proof }] }).some((p) => p.includes("does not start with"));
  for (const [proof, refused] of [
    [BARE, true], ["test/serve-orphan-teardown.test.ts", true],
    ["unit test: test/serve-orphan-teardown.test.ts", false], ["grep: ALREADY-LANDED in test/serve-orphan-teardown.test.ts", false],
  ] as const) {
    assert.equal(gate(proof), refused, `ops-gate: ${proof}`);
    assert.equal(inbox.lintDraftedFragment(record("NEW-1", proof), "P1").some((v) => REFUSED.test(v.message)), refused, `draft: ${proof}`);
    assert.equal(filedRefusals(t, proof).some((m) => REFUSED.test(m)), refused, `filed: ${proof}`);
  }
});

test("W1-T18828 criterion 4: invariant:main-is-not-judged-again - a record already on main keeps its proof", () => {
  const onMain = loadPlanFromYaml(record("W1-T910", BARE), "main");
  const messages = inbox.blockingLintMessages(onMain, loadPlanFromYaml(record("W1-T910", BARE), "draft"));
  assert.deepEqual(messages.filter((m) => m.includes("[proof-dialect]")), []);
});
