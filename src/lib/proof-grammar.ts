import {
  isDemonstrationProof, isLegacyDialectPrefixed, parseAcceptanceBlock, parseWhitelistedProof, registeredSuiteTarget,
  type SuiteRegistryTarget,
} from "./review.js";

// W1-T8625: the `grep:` rules, true of the executor whoever writes the proof, worded ONCE and spread into both
// grammars below.
const GREP_PROOF_DIALECT_RULES: readonly string[] = [
  "  A `grep:` with no ` in <path>` clause is REFUSED, and the path may not contain `*` or `..`. The",
  "  pattern is a BASIC regex — `[ * ^ $` are refused; `(` and `)` are safe, so `someSymbol(` is the",
  "  idiomatic way to prove a call site.",
  "  A `grep:` that must MISS after your change reads executed_fail and fails the very PR that",
  "  satisfies it — restate it positively: grep the text your change ADDS, never what it removes.",
  "  A `grep:` PATTERN must never contain ` in ` — the parser splits on the LAST ` in ` before a",
  "  path-like token, so a pattern carrying those words mis-splits into a different pattern and path.",
];

const TRACKED_PROOF_DIALECT_RULES: readonly string[] = [
  "  Tracked-file checks use `file state: absent in <path>` or `file state: line-count <N> b<base64url UTF-8 line> in <path>`.",
  "  The latter counts exact physical lines in a tracked text file. Use `b` for a blank line and count zero to prove absence.",
  "  A long line can use `h<SHA-256 of the original line bytes>` instead of its literal encoding. `file state: entry <Git mode> <object ID> in <path>` checks both fields of a tracked Git entry.",
  "  `file state: line-count <N> b<base64url UTF-8 line> in <path> and grep: <pattern> in <same-path>` requires both checks in one criterion.",
  "  An `entry` check may be joined the same way, and ` and byte grep: <base64url bytes> in <same-path>` may be the second check.",
  "  Nothing else joins. A `grep:` proof holds ONE pattern: ` and grep: ` after it is searched for as text, so write one criterion per pattern.",
  "  `byte grep: <base64url bytes> in <path>` finds a literal byte sequence in the committed file.",
  "  For a path with spaces or other punctuation, use `encoded:<base64url of the original Git path bytes>` as the path token.",
  "  `unit test file: encoded:<base64url UTF-8 path>` runs a literal suite filename that would be ambiguous as plain text.",
];

/**
 * The acceptance-proof dialect, as prompt text — the ONE copy both task-filing lanes (`rmd triage`, `rmd plan`) read.
 * A task's `proof:` values are EXECUTED at review (`parseWhitelistedProof`) and lint-gated by CI's changed-tasks
 * `rmd lint-plan` before that, so a newly filed task whose proofs do not parse cannot merge. Neither prompt stated the
 * grammar: auto-triage spent $1.48 on PR #1102 (W1-T286) and lint-plan failed it with SIX blocking violations on proofs
 * the worker wrote — two free prose, two `grep:` with no `in <path>`. One shared const, because two copies drift.
 * test/proof-grammar.test.ts lifts every example proof FROM THIS TEXT through the real parser and metacharacter linter.
 * KEEP IT SHORT: only BLOCKING lint rules earned a line (`lintTask`'s `ok` ignores `warn`), so the call-site rule and
 * the unescaped-`.` case are omitted on purpose.
 */
export const ACCEPTANCE_PROOF_GRAMMAR: readonly string[] = [
  "  ACCEPTANCE PROOFS are EXECUTED by the reviewer, and CI's `rmd lint-plan` REFUSES free prose on",
  "  any task you touch — an unparseable proof means your own proposal cannot merge. Common forms:",
  '    proof: "unit test: test/<name>.test.ts"   — runs that whole test file',
  '    proof: "grep: <pattern> in <path>"        — greps <pattern> in ONE real file or directory',
  '    proof: "grep: GREP_PROOF_DIALECT_RULES in src/lib/proof-grammar.ts >= 2"  — a minimum match count: passes only at 2 or more matched lines',
  "  Use the whole-file `unit test:` form only for a NEW test file the task creates; the path need not exist yet.",
  "  When the test goes into a file main already has, use `unit test: <task id> criterion <n>` and give the new test that title.",
  "  For a task that changes only tests, use `grep: <task id> criterion <n> in <test path>` for the new title instead:",
  "  the base run copies test files, so a unit-test proof would pass on both trees.",
  ...GREP_PROOF_DIALECT_RULES,
  ...TRACKED_PROOF_DIALECT_RULES,
];

/**
 * W1-T18627 — when a criterion is a guard, worded ONCE for every prompt that files a task (`rmd plan`, `rmd triage`, the
 * inbox drafter). PORTAL-T145 and WORDISLES-T22 marked each `invariant:` claim and missed a plain "still" claim, so two
 * finished builds got no pull request. Those two claims are the examples. WORDISLES-T41 and CONSOLE-T347 then missed
 * a claim that their new thing stays absent in some case, which the old code also passes.
 */
export const GUARD_CRITERION_RULES: readonly string[] = [
  "A criterion that says something main ALREADY does still holds after the change MUST carry `kind: guard`: every such `invariant:` claim, and any",
  "other claim of that sort (\"still refuses X\", \"never writes Y\", \"parses as before\"). Behaviour the task creates is never a guard, whatever its label,",
  "and at least one criterion of a task that changes source must not be a guard.",
  "Example of a guard with no `invariant:` label: \"a score from the current hour's puzzle is still sent\", when main sends it today.",
  "A claim that the new thing stays ABSENT in some case is a guard too, because main shows nothing there already: \"a word through no marked",
  "island shows no mark\", \"a row with no repository adds no link\". The claim that it appears where it should is the one that proves the work.",
  "Never join new and kept behaviour in one claim (\"records the new revision and still copies nine files\"): write two criteria, the kept one a guard.",
];

/**
 * Which existing tests belong in `files:`, worded ONCE for every prompt that files a task. A build may change only the
 * paths its task lists. WRECK-T72 recompiled two cities with railways and had to keep a test passing that compiled the
 * same cities without them. That test was not listed, so no build could finish.
 */
export const EXISTING_TEST_SCOPE_RULES: readonly string[] = [
  "EXISTING TESTS IN `files:`: a build may change only the paths in `files:`, so a test it has to update must be listed there.",
  "Before you file, search the repository's tests for each function, data file and visible text that the task changes.",
  "List each existing test whose input or expected value the change makes different. That includes a test that a `proof:` names.",
  "Leave out a test that only imports the module and still passes unchanged.",
  "Example: a task recompiled city data with railways, and a test it had to keep passing compiled the same city without them.",
];

/**
 * W1-T8625 — the PR-BODY sibling, for a worker writing the body of the PR that carries its own change (alert-fix;
 * W1-T8572 main repair next). Not the filing grammar as it stands: that one teaches YAML `proof:` lines and the
 * whole-file `unit test:` form, and a test file already passing on main passes at base too, so proof-discrimination
 * fails (#11096). W1-T8625's test lifts each `- <claim> | ...` example bullet from the prompt and parses it; keep one
 * per line, with nothing after its proof.
 */
export const PR_BODY_ACCEPTANCE_GRAMMAR: readonly string[] = [
  "  ACCEPTANCE PROOFS are EXECUTED by the reviewer. A proof with no dialect is prose, and prose caps",
  "  the verdict, so the PR cannot merge without an operator. Under the `Acceptance:` header write",
  "  `- <claim> | <proof>` bullets, CONTIGUOUS, ONE PER PHYSICAL LINE — never wrap a claim or a proof",
  "  onto a second line. Write the bare proof right after the `|`: no `proof:` label, no quotes, no",
  "  backticks. Common forms:",
  "    - <claim> | unit test: <exact title of a test this change adds>",
  "    - <claim> | grep: <pattern> in <path>",
  "  Each proof must FAIL on the PR's base and PASS on its head. A test file that already passes on",
  "  main proves nothing, so name the exact title of a test you ADD, never a whole test file, and",
  "  never prose that names a path: `test/x.test.ts passes` is prose, not a proof.",
  ...GREP_PROOF_DIALECT_RULES,
];

/**
 * W1-T8625 — a worker-authored repair body's inert proofs in block order (`[]` when all execute or there is no block).
 * This check uses the repair prompt's original dialect. The revert opener builds and grades its own proof block.
 * This is the helper for repair lanes checking worker-written bodies, with
 * plan-proposals.ts's falsifier test: `parseWhitelistedProof(...) === null` alone misses dialect-less prose naming a
 * test path, which its W1-T65 legacy bare-path match accepts. It parses the body itself, because
 * `acceptanceAuthorTimeCheck`'s trailer arm returns before it reads the block.
 */
export function inertAcceptanceProofs(body: string): string[] {
  return parseAcceptanceBlock(body)
    .map((c) => c.proof ?? "")
    .filter((p) => !isLegacyDialectPrefixed(p) || isDemonstrationProof(p) || parseWhitelistedProof(p) === null);
}

/**
 * W1-T7800 — the suite a task's `unit test:` proofs are judged against, from `targetRepo`, the repository the plan is
 * for. Its roots and runners are that repository's reviewed row in `contracts/target-profiles.json`. A caller that
 * resolved `owner` gets that exact target, and an unregistered one is refused downstream. Without an owner the name
 * must match one row. `undefined` is the core suite, for remudero and for a name with no row: never a wildcard.
 */
export function proofTargetFor(targetRepo: string, owner?: string): SuiteRegistryTarget | undefined {
  if (owner !== undefined) return { owner, repo: targetRepo };
  // Core keeps the parser's own default, so its refusal messages do not change.
  return targetRepo === "remudero" ? undefined : registeredSuiteTarget(targetRepo);
}
