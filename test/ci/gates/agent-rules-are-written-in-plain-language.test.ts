import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parseRuleHeadlines } from "#src/lib/learnings.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { evaluateRatchet, measureBytes } from "#scripts/claude-md-budget-ratchet.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { renderAgentsMd } from "#scripts/generate-agents-md.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T12042: each rule headline in CLAUDE.md is one plain command with the same meaning as before.
// The writing standard is docs/plain-language.md. A headline is the whole rule, so it must read on
// its own: a command, the condition first, normal capitals, at most two sentences of 25 words.
// A machine-read token keeps its exact form, so a code span counts as one word and its capitals
// are not checked.

const CLAUDE_MD = join(REPO_ROOT, "CLAUDE.md");
const AGENTS_MD = join(REPO_ROOT, "AGENTS.md");
const BUDGET = join(REPO_ROOT, "scripts", "claude-md-budget-baseline.json");

const MAX_SENTENCES = 2;
const MAX_WORDS = 25;

/** Words of four or more capitals that are names the code uses, not stress. Each one is written
 *  this way in src/: an error code, an environment variable, a file name or a standard. */
const CODE_NAMES = new Set(["ENOENT", "MASTER-PLAN", "POSIX", "TMPDIR", "YAML"]);

/** The sentences of one headline, with each code span replaced by one plain word. */
function sentencesOf(headline: string): string[] {
  const prose = headline.replace(/\s+/g, " ").replace(/`[^`]*`/g, "code").trim();
  return prose.split(/[.!?](?:\s+|$)/).map((s) => s.trim()).filter((s) => /[A-Za-z0-9]/.test(s));
}

/** Every reason one headline breaks the shape; empty means it is plain. */
function shapeProblems(headline: string): string[] {
  const problems: string[] = [];
  const sentences = sentencesOf(headline);
  if (sentences.length > MAX_SENTENCES) problems.push(`${sentences.length} sentences`);
  for (const sentence of sentences) {
    const words = sentence.split(" ").filter((w) => /[A-Za-z0-9]/.test(w)).length;
    if (words > MAX_WORDS) problems.push(`a sentence of ${words} words`);
  }
  const prose = headline.replace(/`[^`]*`/g, "code");
  const shouted = (prose.match(/[A-Za-z][A-Za-z'-]*/g) ?? [])
    .filter((w) => /[A-Z]{4,}/.test(w) && w === w.toUpperCase() && !CODE_NAMES.has(w));
  if (shouted.length > 0) problems.push(`capitals: ${shouted.join(", ")}`);
  return problems;
}

/** Every headline in `markdown` that breaks the shape, with its reasons. */
function unplainHeadlines(markdown: string): string[] {
  return parseRuleHeadlines(markdown)
    .map((rule) => ({ rule, problems: shapeProblems(rule.headline) }))
    .filter(({ problems }) => problems.length > 0)
    .map(({ rule, problems }) => `${rule.headline.replace(/\s+/g, " ").slice(0, 70)}: ${problems.join("; ")}`);
}

// The pointers, commands, paths and ids CLAUDE.md held before W1-T12042 rewrote its headlines,
// recorded from main at 5649d06e22. A rewrite changes words, never a machine-read part.
const KEPT_CODE_SPANS: readonly string[] = [
  "learnings/*.yaml", "plan/", "MASTER-PLAN.md", "DECISIONS.md", "LEARNINGS.md", "→ doctrine/...",
  "settingSources: []", "npm run agents-md", "doctrine/merged-rules.json",
  "node --import tsx scripts/preflight-author.mjs", "# tests", "node --test", "ls", "rmd check-acceptance",
  "unit test:", "grep:", "grep -rlF -- '<substring>' test/", "grep -arn -- '<pattern>' <path>", "grep -F", ".ts",
  "DA:<line>,0", "interface", "catch", "diff-coverage: OK", "grep -c '^SF:<path>$' <lcov>", "diff-coverage",
  "# fail N", "# fail 0", "DA:", "SF:", "OK", "npm ci", "ln -s", "Remudero-Task:", "run-<taskId>-*", "status:",
  "git ls-remote origin 'refs/rmd-dispatch/<id>' 'refs/heads/run-<id>-*'", "^Remudero-Task: <id>$",
  "git log origin/main --since=<filing> -- <its files:>", "PR-<n>", "git ls-remote --heads origin", "origin/main",
  "run-<taskId>-<epochMs>", "test/<folder>/", "rmd test-place", "test/", "#src/*", "#scripts/*", "#test/*",
  "REPO_ROOT", "repoRoot()", "#test/helpers/repo-root.js", "runnableCandidates(plan, isMerged, n)", "rule15-filing",
  "files:", "verify: auto", "rule15-*", "rmd gh -- <gh args>", "gh pr create", "total: 0", "mergeable_state: dirty",
  "});", "Unexpected end of file", "GITHUB_TOKEN", "ci-gate", "deploy/Dockerfile", "deploy/entrypoint.sh",
  "docker inspect", "rmd ledger-grep <pat>", "zgrep", "state/ledger.*.ndjson.gz state/ledger.*.ndjson state/ledger.ndjson",
  "node --test --test-name-pattern", "ok 1 - <RELATIVE test path>",
  "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null", "assertLintClean", "rmd drain --dry-run", "\\s", "\\b",
  "grep", "-I", "git grep -l <symbol>", "rmd census-membership", "process.env", "env",
];

const KEPT_POINTERS: readonly string[] = [
  "before-you-push/preflight-before-first-push", "before-you-push/no-summary-no-result",
  "writing-proofs-and-acceptance-criteria/check-the-stored-body", "writing-proofs-and-acceptance-criteria/dialect-prefix",
  "writing-proofs-and-acceptance-criteria/title-is-literal", "writing-proofs-and-acceptance-criteria/require-a-verbatim-hit",
  "writing-proofs-and-acceptance-criteria/executor-invocation", "writing-proofs-and-acceptance-criteria/one-physical-line",
  "coverage-traps/type-only-lines-exempt", "coverage-traps/cover-the-real-default", "coverage-traps/lcov-instruments-the-diff",
  "coverage-traps/same-tree-name-the-sha", "coverage-traps/added-lines-inherit-debt", "coverage-traps/partial-fakes-fire-defaults",
  "coverage-traps/delete-the-fix", "coverage-traps/zero-inside-own-sf-block",
  "plan-and-task-hygiene/host-worktrees-arrive-linked", "plan-and-task-hygiene/finish-owned-work",
  "plan-and-task-hygiene/derive-merged-tasks", "plan-and-task-hygiene/run-both-scope-checks",
  "plan-and-task-hygiene/sweep-open-pr-heads", "plan-and-task-hygiene/name-the-session-branch",
  "plan-and-task-hygiene/new-tests-go-in-their-computed-folder", "plan-and-task-hygiene/new-test-imports-use-package-aliases",
  "plan-and-task-hygiene/new-tests-use-the-shared-root-helper", "plan-and-task-hygiene/confirm-the-frontier",
  "plan-and-task-hygiene/loser-renumbers", "plan-and-task-hygiene/file-from-the-operator-checkout",
  "plan-and-task-hygiene/rule15-plan-record", "plan-and-task-hygiene/decode-rule-citations",
  "plan-and-task-hygiene/take-the-cheap-candidate", "plan-and-task-hygiene/never-fan-out-update-branch",
  "plan-and-task-hygiene/leave-red-prs-to-the-fix-lane", "ci-and-merging/gh-read-cadence",
  "ci-and-merging/conflicting-pr-zero-checks", "ci-and-merging/close-the-ours-side-block", "ci-and-merging/title-needs-a-re-run",
  "ci-and-merging/no-unapproved-waivers", "ci-and-merging/a-baked-path-merge-ships-itself", "ci-and-merging/ratchet-collision",
  "ci-and-merging/base-red-full-census", "ledger-and-evidence-discipline/read-the-ledger-union",
  "ledger-and-evidence-discipline/reason-from-the-decision", "ledger-and-evidence-discipline/exclude-the-relative-path",
  "ledger-and-evidence-discipline/git-fixture-identity", "investigation-discipline/check-the-write-order",
  "investigation-discipline/drain-dry-run-writes", "investigation-discipline/healthy-condition-bound",
  "investigation-discipline/a-zero-needs-a-positive-control", "investigation-discipline/posix-drops-escapes",
  "investigation-discipline/ugrep-skips-binary", "investigation-discipline/control-on-coverage",
  "investigation-discipline/count-the-same-units", "investigation-discipline/prove-the-replacement-first",
  "investigation-discipline/gate-against-origin-main", "investigation-discipline/run-the-census-suites",
  "investigation-discipline/catch-is-a-claim", "investigation-discipline/clock-shift-enoent",
  "investigation-discipline/main-genuine-evidence", "investigation-discipline/recurrence-is-a-class-signal",
  "investigation-discipline/replay-then-audit", "code-traps/reentrancy-from-process-env", "code-traps/fixed-date-time-bomb",
].map((slug) => `→ doctrine/${slug}.md`);

/** Task ids, the one pull request number and the plan section marks the file cites. */
const KEPT_IDS: readonly string[] = ["W1-T3323", "#10724", "§8A", "§12", "§14"];

/** Every recorded token `markdown` no longer carries, compared with whitespace folded. */
function lostTokens(markdown: string): string[] {
  const text = markdown.replace(/\s+/g, " ");
  return [
    ...KEPT_CODE_SPANS.map((span) => `\`${span}\``),
    ...KEPT_POINTERS,
    ...KEPT_IDS,
  ].filter((token) => !text.includes(token));
}

const readClaudeMd = (): string => readFileSync(CLAUDE_MD, "utf8");

test("W1-T12042 criterion 1: every rule headline is at most two sentences of 25 words, with no word in capitals", () => {
  const markdown = readClaudeMd();
  const rules = parseRuleHeadlines(markdown);
  assert.ok(rules.length >= 63, `positive control: the real index must be measured; got ${rules.length} rules`);
  assert.deepEqual(unplainHeadlines(markdown), [], "rewrite each listed headline by docs/plain-language.md");

  // Falsifier: a headline in capitals, one over the length and one of three sentences are each caught.
  const shouted = "## S\n\n- **THE BLOCK MUST PARSE before a proof runs.** → doctrine/s/a.md\n";
  assert.match(unplainHeadlines(shouted).join("\n"), /capitals: BLOCK, MUST, PARSE/);
  const long = `## S\n\n- **Run ${"the check ".repeat(12)}now.** → doctrine/s/b.md\n`;
  assert.match(unplainHeadlines(long).join("\n"), /a sentence of 26 words/);
  const three = "## S\n\n- **Run it. Read it. Fix it.** → doctrine/s/c.md\n";
  assert.match(unplainHeadlines(three).join("\n"), /3 sentences/);
  // Control: a code span is one machine-read word, and a name the code uses is not stress.
  const plain = "## S\n\n- **Use a private TMPDIR, not `OK 1 - <RELATIVE test path>`.** → doctrine/s/d.md\n";
  assert.deepEqual(unplainHeadlines(plain), []);
});

test("W1-T12042 criterion 2: every pointer, command, path and id is kept, and AGENTS.md matches a fresh generation", () => {
  const markdown = readClaudeMd();
  assert.equal(KEPT_POINTERS.length, 63, "positive control: one recorded pointer per rule");
  assert.deepEqual(lostTokens(markdown), [], "a rewrite must keep every machine-read part of the file");
  assert.equal(readFileSync(AGENTS_MD, "utf8"), renderAgentsMd(markdown), "run `npm run agents-md`");

  // Falsifier: a dropped pointer and a dropped command are each caught.
  const noPointer = markdown.replace(" → doctrine/code-traps/fixed-date-time-bomb.md", "");
  assert.deepEqual(lostTokens(noPointer), ["→ doctrine/code-traps/fixed-date-time-bomb.md"]);
  const noCommand = markdown.replaceAll("`rmd check-acceptance`", "the checker");
  assert.deepEqual(lostTokens(noCommand), ["`rmd check-acceptance`"]);
});

test("W1-T12042 criterion 3: CLAUDE.md is not larger than the cap its own size ratchet sets", () => {
  const baseline = JSON.parse(readFileSync(BUDGET, "utf8")) as { capBytes: number };
  const actual = measureBytes(CLAUDE_MD);
  assert.ok(actual > 0, "positive control: the file was measured");
  assert.deepEqual(evaluateRatchet(actual, baseline), [], `CLAUDE.md is ${actual} bytes, cap ${baseline.capBytes}`);

  // Falsifier: one byte past the cap is refused by the same evaluation.
  assert.equal(evaluateRatchet(baseline.capBytes + 1, baseline).length, 1);
});
