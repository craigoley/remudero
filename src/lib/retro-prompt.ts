// The Architect retro prompt and its acceptance-block grammar, extracted from run-task.ts (W1-T15436).
import { join, relative } from "node:path";
import { resolveRepoLayout } from "./repo-layout.js";

// The house names, resolved through the layout rather than restated (the house-layout census): the prompt addresses
// this checkout's own plan, so the pure house defaults (no override file read) are the right layout.
const HOUSE_LAYOUT = resolveRepoLayout("/", () => undefined);
const MASTER_PLAN_FILE = relative(HOUSE_LAYOUT.root, HOUSE_LAYOUT.masterPlan);
const TASK_SHARD_DIR = relative(HOUSE_LAYOUT.root, join(HOUSE_LAYOUT.planDir, "tasks.d"));

/**
 * The retro's OWN Acceptance-block authoring rules (the truncated-claim guard). `renderAcceptanceBlock` (lib/plan-pr-emitter.ts) enforces "one bullet per
 * line" BY CONSTRUCTION and never checks a proof's dialect — but that guarantee is unreachable here: `retro.ts` builds no PR body at all (see that module's
 * own doc — it does not even import plan-pr-emitter), so a retro's body is entirely HAND-AUTHORED by the spawned Architect worker below, and
 * `parseAcceptanceBlock` / `judgeReview` (lib/review.ts) are what actually grades it. TWO SEPARATE FAILURES, taught as two separate rules on purpose. A
 * claim WRAPPED onto a continuation line silently truncates the whole block — `acceptanceAuthorTimeCheck` refuses this as `unparseable`, BEFORE
 * remudero-review even runs. Independently, a proof with no recognised dialect prefix caps the review (`no-dialect`) even on a block that parsed perfectly.
 * Fixing the wrap never fixes the dialect and vice versa — measured live on #3191, which failed BOTH, one after the other, on two separate pushes. Reuses
 * the SAME dialect prefixes review.ts already recognises (`grep:` / `demonstration:`, W1-T277) — never a new one invented here.
 * test/retro-acceptance-block-shape.test.ts extracts these forms straight from this array and runs them through the real parser, the same discipline
 * test/proof-grammar.test.ts already applies to the filing lanes' own grammar ({@link "./lib/proof-grammar.js".ACCEPTANCE_PROOF_GRAMMAR}). NOT that same
 * constant reused verbatim: that one is FRAMED for a task-filing worker proving its own not-yet-built acceptance criteria ("you are FILING work, so its
 * test does not exist yet") — the wrong framing for a retro, whose claims are about the master plan prose it is editing in the SAME turn, never a test file
 * it is deferring.
 */
export const RETRO_ACCEPTANCE_BLOCK_GRAMMAR: readonly string[] = [
  "  ACCEPTANCE BLOCK SHAPE: `- <claim> | <proof>` bullets, CONTIGUOUS, ONE CRITERION PER PHYSICAL",
  "  LINE. Do not wrap a claim or a proof onto a second line — the reviewer's parser ends the block",
  "  at the first line it does not recognise as a NEW bullet, silently discarding every bullet",
  "  written after the wrap. If a claim needs more room, SHORTEN it; never wrap it.",
  "  Every <proof> must OPEN with a recognised dialect, or the reviewer CAPS the PR even though the",
  "  block itself parsed fine — a wrap and a missing dialect are two SEPARATE failures; fixing one",
  "  never fixes the other. Two forms:",
  "    grep: <pattern> in <path>                         — greps LITERAL text THIS diff adds to",
  `      ${MASTER_PLAN_FILE} (a SHIPPED entry's PR link, the calibration table's own header row, NET`,
  "      STATE's refreshed line)",
  "    demonstration: <what a human can check>           — for a claim with nothing stable to grep,",
  "      e.g. naming the section a COMPRESSION pass deleted (a negative diff has nothing new to match)",
  "  Write that form directly after the bullet's `|`. Do not add a `proof:` label and do not wrap",
  "  the pattern or proof in quotes/backticks — those delimiters become literal grep characters.",
];

/** The Architect retro prompt — fed ONLY the deterministic gather + current plan. */
export function retroPrompt(gatherReport: string, calTable: string, runId: string, shellLessFallback = false): string {
  const commitInstructions = shellLessFallback
    ? [
        `- If your surface includes Bash, git add ${MASTER_PLAN_FILE} (plus any plan/proposals.d/ record or`,
        `  ${TASK_SHARD_DIR}/ shard you wrote) && commit with a concise message;`,
        "  if your surface is shell-less, do NOT run git commands: include one anchored",
        "  `COMMIT_MESSAGE: <type>(<scope>): <subject>` line in your REPORT and the harness commits,",
        "  regenerates its artifacts, pushes and opens the PR.",
      ]
    : [`- git add ${MASTER_PLAN_FILE} (plus any plan/proposals.d/ record or ${TASK_SHARD_DIR}/ shard you wrote) && commit with a concise message;`];
  return [
    "You are the REMUDERO ARCHITECT running a RETRO (MASTER-PLAN §Self-improvement). You ride a HIGHER",
    "tier than implement workers. You are fed ONLY the deterministic GATHER below and the current",
    `${MASTER_PLAN_FILE} in this working directory. Produce a PLAN-ONLY sync PR — edit ONLY ${MASTER_PLAN_FILE}`,
    `and the proposal records under plan/proposals.d/ or task shards under ${TASK_SHARD_DIR}/.`,
    "NEVER touch src/ or test/ (this is plan-only; a code change fails the retro).",
    "NEVER touch docs/ORIENTATION.md — it is HARNESS-OWNED: the harness deterministically regenerates",
    "it from this same gather right after you finish and commits it separately. Any edit you make to it",
    "is overwritten.",
    "W1-T908: do NOT describe the PR's changed-file set in the body — not as a list and above all",
    "not as a COUNT. The harness commits docs/ORIENTATION.md onto this",
    "same PR after you finish, so any such sentence is written before that generated file exists",
    "and is wrong every time. Never write 'exactly N files'; the harness names the paths for you.",
    "",
    "=== DETERMINISTIC GATHER (no LLM produced this) ===",
    gatherReport,
    "",
    `Editing ${MASTER_PLAN_FILE} in the current directory, do ALL of:`,
    "1. Append SHIPPED-log entries for what landed (from 'Merged since marker'), each with its PR link.",
    "2. Refresh the NET STATE section so it reflects reality (it currently predates WS-0).",
    "3. Add the observed CALIBRATION TABLE below (the numbers mounts.yaml/W1-T5 needs).",
    "4. Mine FAILURES (blocked_* verdicts) into proposal RECORDS — one file per proposal,",
    "   plan/proposals.d/P<N>-<slug>.yaml (W1-T3102 ruling; DECISIONS.md 2026-09-22), each a YAML",
    "   mapping with: id (P<N>), title, status (open|adopted|refuted|superseded), falsifier, and",
    "   optionally rank and source. The falsifier must be EXECUTABLE, on ONE physical line, in the",
    "   proof dialect: `unit test: <title substring>` or `grep: <pattern> in <path>` — prose is",
    "   refused by `rmd lint-plan`. A record may be filed as a task: MASTER-PLAN rule 27 PERMITS",
    "   automatic filing, so there is no 'proposals only' restriction on this lane. A task may be",
    `   filed as a new ${TASK_SHARD_DIR}/<id>-<slug>.yaml shard through the usual task-filing route; do not`,
    "   hand-edit plan/tasks.yaml. Task shards remain within this plan-only edit scope.",
    "   BEFORE MINTING ANY NEW PROPOSAL ID: take the NEXT UNUSED number across BOTH stores — the",
    "   highest P<N> among the plan/proposals.d/ records AND the '- **[★ ]P<N>' bullets in this",
    "   file's '## Retro proposals' section (between that heading and the 'Closed proposals' block,",
    "   which has not migrated yet) — never reuse or guess one (the",
    "   #125/#118 P21 collision: two active proposals shared one id for ~2 hours because a synthesis",
    "   assigned an id without deriving next-unused). This is the SAME id-collision discipline",
    "   `rmd next-task-id` already applies to W1-T### task ids — proposal ids get no exception.",
    "   REPORT the mapping ('minted P<N+1>, highest prior was P<N>', or 'no new proposal minted",
    "   this cycle') in the PR body.",
    "   ONE-TIME MIGRATION: if this file still has a '## Retro proposals' section AND plan/proposals.d/",
    "   does not exist, migrate the LIVE '- **[★ ]P<N>' bullets (not the 'Closed proposals' block) into",
    `   one record each — keeping each id, never renumbering — then reduce the ${MASTER_PLAN_FILE} section`,
    "   to a short pointer at plan/proposals.d/. RE-DERIVE the bullet count yourself from the file in",
    "   front of you (it was 21 at 855dcb0b6, not the 31 W1-T3102 measured); never copy a count.",
    "5. ★ COMPRESSION (REQUIRED — a retro that only ADDS is a failed retro): find what is STALE,",
    "   REDUNDANT, or SUPERSEDED and DELETE or fold it. The diff MUST be net-negative somewhere.",
    "",
    "CALIBRATION TABLE:",
    calTable,
    "",
    "Then, from the working directory:",
    ...commitInstructions,
    "- STOP after the local commit. Do NOT push, open or edit a PR, or change branches.",
    "  The harness owns publication: it regenerates its artifacts, runs the exact plan-reading CI",
    "  suite set, and only after that passes pushes this branch and opens or updates its one PR.",
    "- In your REPORT, include an `Acceptance:` block covering: SHIPPED log added, NET STATE refreshed,",
    "  calibration table present, and COMPRESSION done (name the deletion).",
    ...RETRO_ACCEPTANCE_BLOCK_GRAMMAR,
    "  Include as the LAST body line:",
    `  Remudero-Task: RETRO-${runId.replace(/^RETRO-/, "")}`,
    "- End your REPORT with exactly: READY_FOR_HARNESS",
  ].join("\n");
}
