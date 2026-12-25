import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyNeedsDesign } from "#src/cli/commands/fix.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";

const round = {
  task: { id: "W1-T9", title: "fixture task", files: ["src/lib/fixture.ts"] },
  round: 2,
  branch: "run-W1-T9-1795000000000",
  evidence: { ciFailures: [{ name: "unit", logTail: "not ok 1 - boom" }] },
};

// Captured from the shell prompt before changing the ownership footer.
const SHELL_PR_LINES = [
  "Then COMMIT your edits on run-W1-T9-1795000000000 and do NOT push — never run `git push`. The harness",
  "pushes your commit after its own pre-push checks. Your PR body",
  "- You may create or update the PR, but NEVER merge it or arm auto-merge. The orchestrator owns",
  "  that decision after CI and semantic review; stop after reporting the PR URL.",
  "must substantiate EVERY task acceptance",
  "criterion, not only the ones fixed here — the review floor judges the body against the",
  "FULL criteria set.",
  '- If `gh pr edit` fails with "Projects (classic) is being deprecated" /',
  "  `repository.pullRequest.projectCards`, that is a TRANSPORT failure of gh's GraphQL query, never",
  "  evidence the edit was rejected or already applied. Use the REST substitute instead:",
  "  `gh api -X PATCH repos/{owner}/{repo}/pulls/{number} -f body=<text>` (or `-f title=<text>`),",
  "  with the real owner, repo and PR number. Use `-f`, NEVER `-F`: `-F` reads a value starting",
  "  with `@` as a FILENAME and substitutes `{owner}`/`{repo}`/`{branch}` placeholders.",
  "- YOUR PR BODY IS CHECKED AGAINST YOUR OWN DIFF: a body that contradicts its changeset FAILS",
  "  remudero-review outright, with no proof or keyword floor to fall back on. The rule is about a",
  "  SENTENCE'S SUBJECT, never a word blacklist — if the subject is YOUR CHANGESET it must be true",
  "  of it, and the identical words about anything else are deliberately ignored. Three shapes:",
  "  (1) `exactly N file(s)` — read only when tied to the changeset by a `:` list after it or a",
  "  changeset word ('changed'/'touches'/'diff'/'this PR') earlier in the SAME sentence; N must",
  "  equal your real file count and every file you name must be in the diff. (2) `no <path>` —",
  "  read when the next word on that line is a changeset word, OR when nothing follows it on that",
  "  line; that path must really be absent ('no bugs' is ignored — not a path). (3) the hyphenated",
  "  shorthands `plan-only`/`data-only` — read as a claim when they are the SUBJECT of the line:",
  "  used as a label (`Plan-only: …`), predicated with a linking verb (`this is plan-only`), or",
  "  beside a changeset word in the same sentence. Naming one inside a path, or describing another",
  "  PR with it, is ignored — but if you predicate it of YOUR diff it must be literally true.",
  "  RE-CHECK AFTER EVERY PUSH — a body written against an earlier diff goes stale silently.",
];

test("W1-T15231 criterion 1: the shell-less footer gives the harness ownership of the PR and its body", () => {
  const prompt = renderFixPrompt({ ...round, harnessCommits: true });
  assert.match(prompt, /you have no shell on this round/);
  assert.match(prompt, /`COMMIT_MESSAGE: <type>\(<scope>\): <subject>`/);
  assert.match(prompt, /at most 100 CHARACTERS total/);
  assert.match(prompt, /the harness derives a subject/);
  for (const line of [
    "You may create or update the PR",
    "gh api -X PATCH",
    "must substantiate EVERY task acceptance",
    "YOUR PR BODY IS CHECKED AGAINST YOUR OWN DIFF",
    "RE-CHECK AFTER EVERY PUSH",
  ]) {
    assert.ok(!prompt.includes(line), line);
  }
  assert.match(prompt, /The harness owns this pull request and its body/);
  assert.match(prompt, /Do not edit either or use gh, the REST API, or a GitHub connector/);
  assert.match(prompt, /keeps the body in step with the pushed diff\. Review judges the task's acceptance criteria/);
  assert.match(prompt, /A body that no longer matches the change is never a reason for NEEDS_DESIGN/);
  assert.match(prompt, /Report the outcome\s+your saved edits earn/);
  assert.match(prompt, /Flag any body wording you think is wrong with an `action:` line under '## Follow-ups'/);
});

test("W1-T15231 criterion 2: the shell PR footer and both rounds' outcome lines keep their exact wording", () => {
  const outcomes = (prompt: string) => prompt.split("\n").filter((line) => line.startsWith("FIX_OUTCOME: "));
  const harnessOutcomes = outcomes(renderFixPrompt({ ...round, harnessCommits: true }));
  assert.equal(harnessOutcomes.length, 5);
  for (const prompt of [renderFixPrompt(round), renderFixPrompt({ ...round, harnessCommits: false })]) {
    const lines = prompt.split("\n");
    const start = lines.findIndex((line) => line.startsWith("Then COMMIT your edits on "));
    const end = lines.findIndex((line) => line.startsWith("Anything you discover here"));
    assert.ok(start >= 0 && end > start, "the shell footer contains the PR-authoring section");
    assert.deepEqual(lines.slice(start, end), SHELL_PR_LINES);
    assert.deepEqual(outcomes(prompt), harnessOutcomes);
  }
});

test("W1-T15231 criterion 3: the blocked PR-body reasons sort as body-edit without report context", () => {
  const reasons = [
    "The scoped edits document and test the expiring-budget exception, but the stored acceptance claim remains broader because the PR-body update was blocked.",
    "The test and config now express the budget-aware boundary, but the stored PR claim remains universal. Updating it was blocked because the GitHub connector requires approval, and approval is unavailable.",
    "The stored PR claim remains universal.",
    "Updating it was blocked because the GitHub connector requires approval, and approval is unavailable.",
  ];
  for (const reason of reasons) {
    assert.deepEqual(classifyNeedsDesign(reason), { kind: "capability", capability: "body-edit" }, reason);
  }
});

const bodyCoverageRound = {
  task: { id: "W1-T9", title: "fixture task", files: ["src/lib/fixture.ts"] },
  round: 2,
  branch: "run-W1-T9-1795000000000",
  evidence: {
    review: {
      summary: "proof keywords missing",
      unmetCriteria: [{ criterionIndex: 1, claim: "claim one", proof: "unit test: proof one", reason: "matched 0/3 proof keywords" }],
      metCriteria: [],
    },
  },
};

test("W1-T15944 criterion 1: shell-less body-coverage prompt leaves PR-body ownership with the harness after automatic repair", () => {
  const prompt = renderFixPrompt({ ...bodyCoverageRound, harnessCommits: true } as never);
  assert.match(prompt, /PROOF-KEYWORD COVERAGE gap/);
  assert.match(prompt, /The harness owns the PR body and repairs its Acceptance block\s+automatically before this round is dispatched; do NOT edit the PR body/);
  assert.match(prompt, /`action:` line under '## Follow-ups'/);
  assert.ok(!prompt.includes("add the"), "no instruction to add body substantiation");
  assert.ok(!prompt.includes("Paste-ready PR body Acceptance block"));
});

test("W1-T15944 criterion 2: shell-bearing body-coverage prompt still directs the worker to repair the PR body first", () => {
  for (const extra of [{}, { harnessCommits: false }]) {
    const prompt = renderFixPrompt({ ...bodyCoverageRound, ...extra } as never);
    assert.match(prompt, /The likely fix is the PR BODY's Acceptance block: add the\s+missing substantiation there FIRST/);
    assert.match(prompt, /Paste-ready PR body Acceptance block/);
    assert.match(prompt, /- Criterion 1: claim one — proven by unit test: proof one/);
  }
});

test("W1-T15944 criterion 3: body-coverage prompt preserves the code-only-if-the-body-claim-is-false rule", () => {
  for (const harnessCommits of [true, false]) {
    const prompt = renderFixPrompt({ ...bodyCoverageRound, harnessCommits } as never);
    assert.match(prompt, /Change code ONLY if the\s+body's claim would actually\s+be FALSE|Change code ONLY if the body's claim would actually be FALSE/);
    assert.match(prompt, /never patch code just to satisfy keywords/);
  }
});
