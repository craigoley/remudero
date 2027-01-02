import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCEPTANCE_PROOF_GRAMMAR } from "#src/lib/proof-grammar.js";
import { triagePrompt } from "#src/lib/triage.js";
import { planArchitectPrompt, type PlanMode } from "#src/lib/plan-architect.js";
import { parseWhitelistedProof } from "#src/lib/review.js";
import { breMetacharsIn, lintTask, proofGrepSafetyViolations, proofScopeViolations } from "#src/lib/task-linter.js";
import type { FeedbackEntry } from "#src/lib/feedback.js";
import type { Task } from "#src/lib/plan.js";

// ── WHAT THIS SUITE DOES AND DOES NOT PROVE. Read this before adding to it.
//
// A PROMPT'S EFFECTIVENESS IS NOT UNIT-TESTABLE. Whether a worker actually complies with these
// lines can only be measured by spawning one ($1.48 a fire, up to four a day), and nothing here
// simulates a worker. What IS mechanically checkable is the thing that failed on PR #1102: not
// that the prompt says something, but that WHAT IT SAYS IS TRUE OF THE REAL GATE.
//
// So this suite deliberately does NOT assert that a given sentence appears. A wording assertion
// pins the phrasing, breaks on the next legitimate reword, and proves nothing about the gate — the
// prompt could tell workers something confidently wrong and still pass. Instead:
//
//   (1) INSTANTIATE the grammar's own two forms the way a worker would, and require the REAL
//       parser to accept them — the same function review.ts runs at review time.
//   (2) Feed those instantiated proofs to the REAL linter as a task, and require ZERO BLOCKING
//       violations — i.e. "a worker who follows this text files something CI will not refuse."
//       This is the assertion that would have caught the W1-T286 incident.
//   (3) Require both filing prompts to actually CARRY the text, which is what makes (1) and (2)
//       relevant to a live fire rather than to a string nobody reads.
//
// (3) is the only part that a revert of the wiring trips; (1) and (2) are properties of the
// grammar itself and survive any rewording that stays true.

/** The placeholders the grammar's two forms use, filled the way a worker filling them would. */
const PLACEHOLDERS: ReadonlyArray<[string, string]> = [
  ["<name>", "fs-safe"],
  ["<pattern>", "readFileIfExists("],
  ["<path>", "src/lib/fs-safe.ts"],
];

/** The FeedbackEntry shape `triagePrompt` reads — mirrors test/triage.test.ts's own fixture. */
const ENTRY: FeedbackEntry = {
  id: "fb-1700000000000-abc123",
  ts: "2026-07-19T00:00:00.000Z",
  raw: "can we get a --dry-run flag on rmd triage",
  attachments: [],
  origin: "cli",
  status: "new",
  proposal_pr: null,
};

function instantiate(template: string): string {
  return PLACEHOLDERS.reduce((acc, [from, to]) => acc.split(from).join(to), template);
}

/**
 * Every proof form the grammar shows, lifted OUT OF THE PROMPT TEXT ITSELF rather than
 * re-declared here — so a rewrite of the text is checked, and a stale copy cannot pass while the
 * real text drifts.
 */
function proofFormsInGrammar(): string[] {
  const forms: string[] = [];
  for (const line of ACCEPTANCE_PROOF_GRAMMAR) {
    const m = /proof:\s*"((?:unit test|grep):[^"]+)"/.exec(line);
    if (m) forms.push(m[1]);
  }
  return forms;
}

test("every proof form the grammar shows parses under the real parseWhitelistedProof", () => {
  const forms = proofFormsInGrammar();
  // Guard against a vacuous pass: if a reword drops the quoted forms, this suite must fail rather
  // than silently verify an empty list.
  assert.equal(forms.length, 3, `expected the grammar to show all three proof forms, found ${forms.length}`);

  for (const form of forms) {
    const filled = instantiate(form);
    const parsed = parseWhitelistedProof(filled);
    assert.ok(parsed, `the grammar teaches a proof the real parser REFUSES: "${filled}"`);
    if (parsed.kind === "grep") {
      const pattern = parsed.label.slice(0, parsed.label.lastIndexOf(" in "));
      const { blocking } = breMetacharsIn(pattern);
      assert.deepEqual(blocking, [], `the grammar's grep pattern carries blocking BRE metacharacters: "${pattern}"`);
    }
  }
});

// 2026-12-28: the text said only "Append ` and grep: …`", so NEONDRIFT-T33 was filed with `grep: a in p and grep: b in p`.
// The gate searches for that whole phrase, so the finished build could not open its pull request.
test("each joined proof the grammar shows keeps both checks, and two joined greps are one pattern", () => {
  const joined = ACCEPTANCE_PROOF_GRAMMAR.flatMap((line) => [...line.matchAll(/`([^`]+ and (?:byte )?grep: [^`]+)`/g)].map((m) => m[1]!));
  assert.ok(joined.length > 0, "the grammar shows the joined form whole, with the check it is joined to");
  for (const form of joined) {
    const filled = instantiate(form).replace("<N>", "1").replace("<base64url UTF-8 line>", "YWJj").replace("<same-path>", "src/lib/fs-safe.ts");
    const parsed = parseWhitelistedProof(filled);
    assert.equal(parsed?.command, "file state", `the grammar teaches a joined proof that is not two checks: "${filled}"`);
    assert.equal(parsed?.fileState?.kind, "line-count", `the first check is lost: "${filled}"`);
  }
  const twoGreps = parseWhitelistedProof("grep: first( in src/lib/fs-safe.ts and grep: second( in src/lib/fs-safe.ts");
  assert.deepEqual(twoGreps?.args, ["-arn", "--", "first( in src/lib/fs-safe.ts and grep: second(", "src/lib/fs-safe.ts"]);
});

test("a counted grammar example parses to a minimum match count", () => {
  const counted = proofFormsInGrammar().filter((form) => / >= \d+$/.test(form));
  assert.equal(counted.length, 1, "the grammar must teach exactly one counted grep example");
  const parsed = parseWhitelistedProof(instantiate(counted[0]));
  assert.ok(parsed, `the real parser REFUSES the counted example: "${counted[0]}"`);
  assert.equal(parsed.kind, "grep");
  assert.equal(parsed.minMatches, 2);
});

test("a task whose proofs follow the grammar lints with ZERO blocking violations", () => {
  // The shape W1-T286 was filed in — verify:auto, a real acceptance list — but with proofs written
  // the way this prompt teaches. W1-T286's own version produced SIX blocking violations here.
  const task = {
    id: "W1-T999",
    title: "a task filed by a worker that followed the acceptance-proof grammar",
    repo: "remudero",
    verify: "auto",
    risk: "medium",
    // One subsystem, and an `origin:` — otherwise `sizing`/`provenance` fire on the FIXTURE and
    // mask the thing under test. Everything else about the task is deliberately ordinary.
    files: ["src/lib/fs-safe.ts", "test/fs-safe.test.ts"],
    origin: "feedback#fb-1700000000000-abc123",
    // The counted form is excluded: lintTask's payload shapes (no `grepProofTargetKind` opt here) require the path to end
    // the proof, so a trailing ` >= N` is judged only where a checkout reader is supplied. Its parse is proven above.
    acceptance: proofFormsInGrammar().filter((form) => !/ >= \d+$/.test(form)).map((form, i) => ({
      claim: `criterion ${i + 1} written the way the grammar teaches`,
      proof: instantiate(form),
    })),
  } as unknown as Task;

  const result = lintTask(task);
  const blocking = result.violations.filter((v) => v.severity === "block");
  assert.deepEqual(
    blocking.map((v) => `${v.check}: ${v.message.slice(0, 90)}`),
    [],
    "a worker following this prompt must produce a task CI will not refuse",
  );
  assert.equal(result.ok, true);
});

test("both filing prompts carry the acceptance-proof grammar verbatim", () => {
  const prompts: Array<[string, string]> = [
    ["triagePrompt", triagePrompt(ENTRY, "run-1", "W1-T999")],
    ...(["create", "clarify", "expand"] as PlanMode[]).map(
      (mode) => [`planArchitectPrompt --mode=${mode}`, planArchitectPrompt(mode, "a brief", "run-1")] as [string, string],
    ),
  ];

  for (const [label, prompt] of prompts) {
    for (const line of ACCEPTANCE_PROOF_GRAMMAR) {
      assert.ok(
        prompt.includes(line),
        `${label} does not carry the acceptance-proof grammar — missing line: ${line.trim().slice(0, 70)}`,
      );
    }
  }
});

test("W1-T20698 criterion 2: the guidance asks for a title when the file exists", () => {
  const guidance = ACCEPTANCE_PROOF_GRAMMAR.join("\n");
  assert.match(guidance, /whole-file `unit test:` form only for a NEW test file the task creates/);
  assert.match(guidance, /file main already has, use `unit test: <task id> criterion <n>` and give the new test that title/);
  assert.match(guidance, /changes only tests, use `grep: <task id> criterion <n> in <test path>` for the new title/);
  assert.match(guidance, /base run copies test files/);
  const titleForm = guidance.match(/`(unit test: <task id> criterion <n>)`/)![1]!;
  const parsed = parseWhitelistedProof(titleForm.replace("<task id>", "W1-T20698").replace("<n>", "2"));
  assert.equal(parsed?.nameFiltered, true);
});

test("tracked-file proofs do not inherit the regular-expression target rules", () => {
  const task = {
    files: ["src/example.ts"],
    acceptance: [
      { claim: "drop the old script", proof: "file state: absent in bin/old-script" },
      { claim: "drop the old import", proof: "file state: line-count 0 bYWJj in src/example.ts" },
    ],
  } as unknown as Task;
  assert.deepEqual(proofGrepSafetyViolations(task), []);
  assert.match(proofScopeViolations(task)[0]?.message ?? "", /bin\/old-script/);
});

test("the triage prompt points at an existing shard for structure, never for proofs", () => {
  // An existing shard is a legitimate model for STRUCTURE. What broke was the AXIS: "matching
  // <file>" was read as covering shape only, so proofs were written in natural prose. The prompt
  // must therefore name the model AND still state the grammar, not lean on the model alone.
  const prompt = triagePrompt(ENTRY, "run-1", "W1-T999");
  assert.ok(prompt.includes("Any shard already in plan/tasks.d/"), "the structural model should still be named");
  assert.ok(
    /unit test:/.test(prompt) && /grep:/.test(prompt),
    "the prompt must state the dialect outright, not delegate it to the exemplar",
  );
});
