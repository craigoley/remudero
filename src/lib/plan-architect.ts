import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Document, isMap, isSeq, parseDocument, type Node, type YAMLMap } from "yaml";
import { runStepsSync, runStepsAsync, step, type Steps } from "./git-push.js";
import { checkCommitMessage, shapeCommitMessage } from "./commit-message.js";
import { writeAtomic } from "./fs-race-safe.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { ACCEPTANCE_PROOF_GRAMMAR, EXISTING_TEST_SCOPE_RULES, GUARD_CRITERION_RULES } from "./proof-grammar.js";
import { TASK_TYPES } from "./plan.js";
import type { Escalation, EscalationOption } from "./escalate.js";
import { grillChoiceError, parseGrillFalsifier, parseGrillOptions, parseGrillRecommendation } from "./grill-choices.js";

/**
 * `rmd plan --mode=create|clarify|expand` — the unified Architect PLAN skill (MASTER-PLAN
 * §5B, W1-T45).
 *
 * §5B's unification: "Setup, Plan, Refine, Expand, Feedback/triage, Refactor, Design Review,
 * Retro, and the Reviewer are ALL THE SAME PRIMITIVE — a higher-tier (G-17) worker that
 * GROUNDS -> RESEARCHES -> GRILLS-or-PRODUCES." The operator flagged "Refine is maybe a
 * duplicate of Plan" as correct: Refine=clarify and Expand=expand are MODES of `plan`, not
 * three skills that would triplicate ground/research/grill logic and drift apart from each
 * other over time. This module is the ONE code path all three modes run through — exactly
 * one {@link planArchitectPrompt}, one {@link parsePlanVerdict}, one
 * {@link decidePlanArchitect} — never a per-mode copy of any of the three. The mode only
 * selects which STEP-3 instructions the shared prompt embeds and which extra provenance
 * guard the harness checks on a PROPOSED diff (see lib/run-task.ts's `planCommand`).
 *
 * THE THREE MODES, over `plan/tasks.yaml` + `MASTER-PLAN.md` (this repo's own plan — no
 * `--repo` targeting; that is a materially different, cross-repo capability the task's own
 * spec never asks for — `.remudero/skills/plan.yaml`'s `grounding_sources` are all
 * self-referential):
 *   - create  — scaffold NEW plan content for an initiative described by a REQUIRED brief.
 *   - clarify — grill (or, if grounding/research resolves it, silently fix) ambiguous or
 *               underspecified EXISTING tasks; an optional brief narrows the focus, e.g. a
 *               task id or subsystem name; omitted, the worker considers the whole plan.
 *   - expand  — propose gap-filling tasks the plan is missing, each one CITING a research
 *               source (`diffCitesResearchSource` is expand's own extra guard, mirroring
 *               triage's `diffCitesFeedback`).
 *
 * THE THREE-WAY VERDICT (mirrors lib/triage.ts's `decideTriage` — the judge is CODE, the LLM
 * layer is advisory only, Standing rule 2), generalized from triage's feedback-entry shape to
 * the plan-as-a-whole shape (there is no discrete per-id status file to update here, so a
 * CLEAR or GRILL verdict touches NOTHING and needs no commit/PR at all — only PROPOSED does):
 *   - CLEAR    — grounding (+ research) shows the ask is already covered / not ambiguous.
 *                Touch NO files, open NO PR — nothing to do.
 *   - GRILL    — the ask needs a human call this pass cannot safely make alone. Touch NO
 *                files, open NO PR — print the question(s). (The actual interactive
 *                AskUserQuestion / async needs-human delivery is W1-T42's job, same deferral
 *                triage.ts already documents — LEARNINGS "no live operator in a headless
 *                worker".)
 *   - PROPOSED — edit ONLY plan-scope files (`plan/**` — the `plan/tasks.yaml` monolith or a
 *                `plan/tasks.d/*.yaml` shard) and/or `MASTER-PLAN.md`, and end with a summary.
 *                A NEW task goes in its OWN shard, never appended to the monolith (impl-FS: CI's
 *                `monolith-filing` rule blocks the latter). The harness (never the LLM)
 *                commits/pushes/opens the PR.
 *
 * THE WORKER NEVER RUNS GIT — it only grounds/researches/edits plan-scope files via
 * Read/Grep/Glob/WebSearch/WebFetch/Write/Edit; the commit/push/PR-open/gate sequence is
 * HARNESS-OWNED (run-task.ts's `planCommand`), identical in shape to `triageCommand`'s split.
 */

/** The three `rmd plan --mode=` values (MASTER-PLAN §5B). */
export type PlanMode = "create" | "clarify" | "expand";

const PLAN_MODES: readonly PlanMode[] = ["create", "clarify", "expand"];

// ── Arg parsing (pure — the `rmd plan --mode=<mode> [<brief>...]` CLI arg shape) ────────────

export interface ParsedPlanArgs {
  mode: PlanMode;
  /** Free-text focus/initiative brief; "" when omitted (clarify/expand default to the whole plan). */
  brief: string;
}

/**
 * Parse `rmd plan --mode=create|clarify|expand [<brief>...]`. Pure (no I/O), so it is
 * unit-testable without a filesystem. FAILS LOUD (returns `{ error }`, never a silent
 * best-guess) on a missing/duplicate/unrecognized `--mode=`, any other `--` flag, or a missing
 * brief on `--mode=create` (create has nothing to scaffold without one) — the same
 * control-surface discipline every `rmd` subcommand follows (validate flags BEFORE any
 * spawn/write).
 */
export function parsePlanArgs(rest: string[]): ParsedPlanArgs | { error: string } {
  const modeTokens = rest.filter((t) => t.startsWith("--mode="));
  if (modeTokens.length === 0) {
    return { error: "rmd plan: no --mode given — usage: rmd plan --mode=create|clarify|expand [<brief>...]" };
  }
  if (modeTokens.length > 1) {
    return { error: `rmd plan: --mode given more than once — got ${JSON.stringify(modeTokens)}` };
  }
  const modeValue = modeTokens[0].slice("--mode=".length);
  if (!PLAN_MODES.includes(modeValue as PlanMode)) {
    return {
      error: `rmd plan: unrecognized --mode '${modeValue}' — must be one of ${PLAN_MODES.join("|")}`,
    };
  }
  const others = rest.filter((t) => t !== modeTokens[0]);
  for (const tok of others) {
    if (tok.startsWith("--")) {
      return { error: `rmd plan: unrecognized flag '${tok}' — see \`rmd --help\`` };
    }
  }
  const mode = modeValue as PlanMode;
  const brief = others.join(" ").trim();
  if (mode === "create" && brief.length === 0) {
    return {
      error: "rmd plan --mode=create: no brief given — usage: rmd plan --mode=create <brief...> describing what to scaffold",
    };
  }
  return { mode, brief };
}

// ── The Architect prompt — ONE definition, all three modes ──────────────────────────────────

/** Mode-specific STEP-3 instructions, keyed once — {@link planArchitectPrompt} is the single
 *  call site that reads this table; there is no per-mode copy of the function itself. */
function step3Instructions(mode: PlanMode, brief: string): string[] {
  const focus = brief.length > 0 ? brief : "(none given — consider the whole plan)";
  if (mode === "create") {
    return [
      "You are in CREATE mode: scaffold NEW plan content for the initiative below.",
      `INITIATIVE: ${brief}`,
      "",
      "Decide exactly ONE of:",
      "",
      "  CLEAR — the plan ALREADY covers this initiative (grep found an existing task/§section",
      "  that does it). Touch NO files. End with a line starting exactly `CLEAR:` naming the",
      "  existing task id/§section, e.g. `CLEAR: already covered by W1-T27 / §5A`.",
      "",
      "  GRILL — the initiative is too underspecified to scaffold safely (e.g. it could mean two",
      "  very different things). Touch NO files. End as the GRILL CONTRACT below requires, e.g.",
      "  `GRILL: onboard which repo — this one or a new one?`.",
      "",
      "  PROPOSED — scaffold it: add one or more NEW task(s) covering the initiative (see NEW TASK",
      "  PLACEMENT below for where a new task goes), and, if the initiative is big enough to need",
      "  one, a new `MASTER-PLAN.md` §section. When the plan already has tasks and the initiative",
      "  CHANGES direction (W1-T14675, an operator steering note), you may also rewrite an existing",
      "  task the new direction changes, in place in its own file. Never delete a task, and never",
      "  write `retirement:` (it is operator-only): name a task the direction makes obsolete in the",
      "  PROPOSED line so the operator can retire it.",
      "  End with a line starting exactly `PROPOSED:` with a one-line summary, e.g.",
      "  `PROPOSED: add W1-T300 scaffolding the <initiative> initiative`.",
    ];
  }
  if (mode === "clarify") {
    return [
      "You are in CLARIFY mode (Refine): grill ambiguous or underspecified EXISTING tasks.",
      `FOCUS: ${focus}`,
      "",
      "Decide exactly ONE of:",
      "",
      "  CLEAR — nothing in scope is actually ambiguous (or grounding/research resolves the",
      "  apparent ambiguity outright). Touch NO files. End with a line starting exactly `CLEAR:`",
      "  naming what you checked, e.g. `CLEAR: W1-T27's profile flag is fully specified`.",
      "",
      "  GRILL — a real ambiguity needs a human call this pass cannot safely make alone. Touch",
      "  NO files. End as the GRILL CONTRACT below requires, e.g.",
      "  `GRILL: does W1-T90's 'the daemon' mean rmd daemon or rmd drain?`.",
      "",
      // CLARIFY REWRITES, it does not file: its ids already exist, so `monolithFilingViolations`
      // (which fires only on an id NEW to the monolith) cannot trip here. The correction this line
      // needs is therefore NOT the shard rule but triage's REWIRING clause — a task named here may
      // live in a shard, and naming `plan/tasks.yaml` sends the worker to the wrong file for 45 of
      // the 314 tasks currently in the plan.
      "  PROPOSED — the ambiguity has a clear resolution: rewrite the affected task(s) wherever they",
      "  already live — the `plan/tasks.yaml` monolith or that task's own `plan/tasks.d/*.yaml`",
      "  shard — (and/or `MASTER-PLAN.md`) to remove it. End with a line starting exactly",
      "  `PROPOSED:` with a one-line summary, e.g. `PROPOSED: disambiguate W1-T90's 'the daemon'`.",
    ];
  }
  // expand
  return [
    "You are in EXPAND mode: find a GAP the plan is missing and propose a task that fills it,",
    "GROUNDED in a cited research source (a URL) — a gap-filling task with no citation is a",
    "guess, not a proposal.",
    `FOCUS: ${focus}`,
    "",
    "Decide exactly ONE of:",
    "",
    "  CLEAR — you looked for a gap in scope and found none worth proposing. Touch NO files.",
    "  End with a line starting exactly `CLEAR:` naming what you checked, e.g.",
    "  `CLEAR: §5C's linter already covers every rule scanned for gaps`.",
    "",
    "  GRILL — you found a candidate gap but closing it safely needs a human call (e.g. which",
    "  of two directions to take). Touch NO files. End as the GRILL CONTRACT below requires.",
    "",
    "  PROPOSED — add one or more NEW task(s) filling the gap (see NEW TASK PLACEMENT below for",
    "  where a new task goes). Every new task's",
    "  `rationale:` MUST cite the research source (a URL) that grounds it. End with a line",
    "  starting exactly `PROPOSED:` with a one-line summary, e.g.",
    "  `PROPOSED: add W1-T301 for <gap>, citing <url>`.",
  ];
}

/**
 * SETTLE BY LOOKUP, THEN GRILL — shared by all three modes, so one copy cannot drift. A headless
 * Architect cannot ask, so every question grounding or research can answer is answered and
 * recorded; only the remainder reaches the operator, and it arrives as a decision (options, a
 * recommendation, and what would prove that recommendation wrong), never a bare question.
 * {@link decidePlanArchitect} refuses a GRILL whose OPTION/RECOMMENDATION lines are not actionable.
 */
const GRILL_CONTRACT = [
  "SETTLE BY LOOKUP FIRST — before choosing any verdict, list the open questions it turns on,",
  "always including \"is this already filed or already decided?\". Answer every one that STEP 1 or",
  "STEP 2 can settle: a question you could look up is never a grill. When you add or rewire a",
  "task, record each settled answer in its `rationale:` as",
  "`Settled by lookup: <question> -> <answer> (<file, task id or URL>)`.",
  "GRILL CONTRACT — GRILL only on what lookups could not settle, and end with:",
  "  OPTION: <short label>|<what choosing it means>   (at least TWO)",
  "  RECOMMENDATION: <the exact label of the option you would pick>",
  "  FALSIFIER: <the observation that would prove that recommendation wrong>",
  "  GRILL: <the one open question>",
];

/**
 * The `rmd plan` Architect prompt — the SINGLE definition invoked by all three modes (W1-T45
 * acceptance: "the ground/research/grill functions have a SINGLE definition invoked by all
 * three modes; no per-mode copy"). Fed the mode + an optional free-text brief, told to GROUND
 * -> RESEARCH -> CLEAR-OR-GRILL-OR-PROPOSE, and required to end with exactly one of the three
 * verdict markers {@link parsePlanVerdict} anchors on. The worker has NO Bash — it only edits
 * files; the caller (run-task.ts) owns commit/push/PR.
 */
/**
 * The reserved-id contract handed to the plan worker (impl-DV).
 *
 * The harness mints and RESERVES the ids before spawning — the same ordering `rmd triage` uses — so
 * the worker never chooses one by reading the plan files. That eyeball path is what produced the
 * duplicate-id collisions the reservation mechanism (PR #1075) exists to stop: two lanes reading the
 * same plan blob at the same moment both compute the same "next" number.
 *
 * Empty list ⇒ emit nothing, so a caller that reserves nothing keeps the pre-impl-DV prompt exactly.
 */
function reservedIdsInstructions(reservedIds: string[]): string[] {
  if (reservedIds.length === 0) return [];
  return [
    "=== RESERVED TASK IDS ===",
    `The harness has RESERVED these ids for this run: ${reservedIds.join(", ")}.`,
    "If you file tasks, use them IN THIS ORDER, starting at the first. Do NOT invent an id, do not",
    "renumber, and do not read the plan to pick one — an id you choose yourself is unreserved and",
    "another lane may be filing it at this very moment. Filing fewer than the reserved count is",
    `normal and costs nothing. You may file AT MOST ${reservedIds.length} new task(s) in this run;`,
    "if the work genuinely needs more, file the first ones and say so in your PROPOSED line.",
    "",
  ];
}

/**
 * W1-T15902 — THE FILING RULES THIS LANE'S OWN LINT ENFORCES, stated before the first attempt. On 12-03 four expand runs
 * on product repos refused after three attempts each, every attempt repeating the same blocking finding: a `type:` of
 * `code`, an acceptance item with no `claim:`, a Rule 19 span at risk below high, a design with no INVARIANT line, and
 * `unit test:` proofs naming `tests/...` paths. The relint loop returned each finding verbatim; the prompt never said
 * the rule. The plan lane lints filed tasks with no target owner, so `unit test:` paths resolve only under core's own
 * `test/` root: a product repo's `tests/` path is refused there, and a test TITLE is the form that parses everywhere.
 * The linter is unchanged; this only states its rules up front.
 */
export const PLAN_FILING_RULES: readonly string[] = [
  "=== FILING RULES — the plan lint REFUSES a filed task that breaks any of these ===",
  `TASK TYPES: \`type:\` is a closed set: ${TASK_TYPES.join(" | ")}. Anything else (\`code\`, \`feature\`, \`test\`) fails the plan load.`,
  "TASK RECORD SCHEMA: every new task carries id, title, repo, type, verify, files and acceptance (plus origin, status and",
  "attempts as above). `acceptance:` is a LIST of mappings; each item is {claim: \"<non-empty string>\", proof: \"<dialect>: ...\"}",
  "with an optional `kind: guard`. An item with no `claim:`, or a bare string in place of a mapping, fails the plan load.",
  "RULE 19 SIZING: one concern per task. A task whose files: span two or more subsystems must be split into one task per",
  "concern, or carry `risk: high` with `band_meaning: span`. A span at risk below high is refused.",
  "DESIGN INVARIANTS: every `type: implement` task's `design:` holds one line `INVARIANT <slug>: <statement>` (slug: a-z, 0-9, -)",
  "per prior behavior it keeps, or else the single line `NO-INVARIANTS: <reason>`. Each invariant claim needs its own distinct",
  "executable proof: map each slug with exactly ONE acceptance claim containing `invariant:<slug>`, and never share one proof",
  "between two invariants. A `unit test:` criterion for behaviour main ALREADY has carries `kind: guard`; behaviour the task",
  "creates is never a guard, and a task that changes source needs at least one criterion that is not one.",
  ...GUARD_CRITERION_RULES,
  "PROOF DIALECT BY REPOSITORY: in remudero (core), whose suite root is `test/` (node), the whole-file form",
  "`unit test: test/<folder>/<name>.test.ts` works. In ANY OTHER repository (the product repos, whose suites live under",
  "`tests/` and run on Vitest) a `unit test:` proof is a test TITLE, never a file path: write `unit test: <the exact title",
  "of the test the build adds>`. This lane's lint resolves a test-file path only under core's `test/` root, so a",
  "`tests/...` path is refused. `grep: <pattern> in <path>` works in every repository.",
  "",
];

/** W1-T12039: the task title row of docs/plain-language.md. The lint only warns, so it is not a {@link PLAN_FILING_RULES} line. */
const TASK_TITLE_RULES: readonly string[] = [
  "TASK TITLE: write each new `title:` as one sentence of 15 words or fewer that states what will be true when the task is done.",
  "Put the evidence in `rationale:`: what was observed, where, when, and the numbers. Do not write a word in capitals for stress.",
  "  Good title: The fleet retries a plan merge that GitHub refuses",
  "  Bad title: MERGE REFUSED: 45 failures on 39 heads since 2026-11-07, the arm step gives up and NOTHING retries, so plans wait",
  "The writing standard is docs/plain-language.md in remudero. The plan lint warns about a title that breaks this rule.",
  "",
];

export function planArchitectPrompt(
  mode: PlanMode,
  brief: string,
  runId: string,
  reservedIds: string[] = [],
): string {
  return [
    "You are the REMUDERO ARCHITECT running the unified PLAN skill (MASTER-PLAN §5B) in",
    `--mode=${mode}. You ride a HIGHER tier than implement workers (G-17). You do NOT have a`,
    "Bash tool — you cannot run git or gh. Your job ends when you have edited the right files",
    "(or none) and printed your verdict; the harness commits/pushes/opens the PR after you finish.",
    "",
    "=== STEP 1 — GROUND ===",
    // The shard glob is NOT optional here (impl-FS defect 2): new tasks have been filed as their
    // own `plan/tasks.d/<id>-<slug>.yaml` since PR #1060, so the shards hold the MOST RECENTLY
    // filed tasks — 45 of 314 at authoring time. A worker told not to duplicate an existing task,
    // while reading only the monolith, is blind to exactly the set a fresh proposal is likeliest to
    // duplicate. Matches triage's own grounding line (lib/triage.ts), which already lists both.
    "Grep/Read MASTER-PLAN.md, plan/tasks.yaml, plan/tasks.d/*.yaml, LEARNINGS.md, and DECISIONS.md",
    "(all in this working directory) for what is already decided. Re-deciding a settled question, or",
    "proposing a task that duplicates an existing one, is a failure mode, not a feature.",
    "",
    "=== STEP 2 — RESEARCH ===",
    "If (and only if) grounding leaves a genuine platform-facts gap this mode's ask turns on,",
    "use WebSearch/WebFetch to close it. Skip this step when grounding already answers the",
    "question — research exists to make a proposal GROUNDED, not to pad the transcript.",
    "",
    "=== STEP 3 — CLEAR, GRILL, OR PROPOSE ===",
    ...step3Instructions(mode, brief),
    "",
    ...GRILL_CONTRACT,
    "",
    ...reservedIdsInstructions(reservedIds),
    // Same gap, one lane over (impl-ES trap 3): this prompt stated the proof dialect no more than
    // triage's did, and BOTH lanes file tasks into the SAME changed-tasks-only `lint-plan` gate.
    // Spliced here, in the shared body, rather than into step3Instructions: `create` and `expand`
    // both add tasks, so a per-mode copy would be two copies that can drift. Verbatim from
    // proof-grammar.ts — see that module for why there is exactly one copy across both lanes.
    ...ACCEPTANCE_PROOF_GRAMMAR,
    ...PLAN_FILING_RULES,
    ...TASK_TITLE_RULES,
    // NEW TASK PLACEMENT (impl-FS defect 1). Spliced HERE, in the shared body, for the same reason
    // ACCEPTANCE_PROOF_GRAMMAR is directly above: `create` and `expand` both file new tasks, so a
    // per-mode copy would be two copies that can drift. `clarify` rewrites existing tasks and is
    // unaffected — its own branch says so.
    //
    // WHY THIS IS NOT COSMETIC: this prompt used to direct new tasks into `plan/tasks.yaml`, which
    // `monolithFilingViolations` (lib/task-linter.ts) fails at severity `block`, and CI runs that
    // rule in its activating mode (`lint-plan --base <sha>`, an unconditional required check). The
    // lane has never run, so its FIRST create/expand run would have spent an Architect budget,
    // opened a PR, and then sat red on `lint-plan` — reported to the operator only as "ci failure".
    // Wording matched to lib/triage.ts's shard rule rather than reworded: two phrasings of one rule
    // is how this repo ends up with two implementations of one rule.
    "NEW TASK PLACEMENT — a NEW task MUST be created as its OWN SHARD at",
    "plan/tasks.d/<id>-<kebab-slug>.yaml — one task per file, a single-element YAML list.",
    "Any shard already in plan/tasks.d/ is the model for that STRUCTURE (file shape",
    "and fields) only; for `proof:` values follow the ACCEPTANCE PROOFS rules above, which are what",
    "CI actually enforces.",
    "NEVER append a new task to plan/tasks.yaml: 69 filings appending to one 12.5k-line file all",
    "collide at EOF, which is the conflict storm W1-T122 sharded the plan to prevent — and CI's",
    "`lint-plan` FAILS a new task found in the monolith, so a PR filed that way cannot merge.",
    "REWIRING an EXISTING task edits wherever that task already lives (the monolith or its shard).",
    "EVERY new or rewired task MUST declare `files:` — the repo-relative paths it will touch.",
    "An absent or EMPTY list is fail-closed at dispatch: overlappingPaths reports it as overlapping",
    "every co-dispatched candidate, so the task can never batch and serialises the lane behind it.",
    "You have Read/Grep/Glob here — derive the paths, never omit the field and never leave it empty.",
    ...EXISTING_TEST_SCOPE_RULES,
    // impl-FS defect 3 (surfaced by this PR's own aggregate-lint assertion, not by the recon): this
    // prompt named `origin:` NOWHERE, while `provenanceViolation` (lib/task-linter.ts) BLOCKS a task
    // that lacks one. Fixing only the placement rule would have moved the first run's failure from
    // `monolith-filing` to `provenance` and left the observable symptom identical — "ci failure".
    // `architect` is the value 272 of the plan's 314 tasks already carry, and is what this lane is.
    "Every NEW task MUST carry `origin: architect` so its provenance is traceable — CI's `lint-plan`",
    "FAILS a task with no `origin:`.",
    "",
    "Exactly one of CLEAR / GRILL / PROPOSED must be the LAST line of your output. Whenever you",
    "add or rewire a task, only touch `plan/**` (the monolith, a shard) and/or",
    "`MASTER-PLAN.md` — NEVER `src/` or `test/`. Do NOT touch docs/ORIENTATION.md.",
    "",
    `(mode: ${mode})`,
    `(run: ${runId})`,
  ].join("\n");
}

// ── Verdict parsing (pure) ───────────────────────────────────────────────────

export type PlanVerdict =
  | { kind: "clear"; note: string }
  | { kind: "grill"; question: string; options: EscalationOption[]; recommendation: string; falsifier: string }
  | { kind: "proposed"; summary: string };

/**
 * Extract the worker's terminal verdict off its concatenated output text — same line-anchored,
 * last-marker-wins shape as {@link "./triage.js".parseTriageVerdict}, generalized to the
 * CLEAR/GRILL/PROPOSED vocabulary.
 */
export function parsePlanVerdict(text: string): PlanVerdict | null {
  const clear = [...text.matchAll(/^[ \t]*CLEAR[ \t]*:[ \t]*(.+)$/gim)];
  const grill = [...text.matchAll(/^[ \t]*GRILL[ \t]*:[ \t]*(.+)$/gim)];
  const proposed = [...text.matchAll(/^[ \t]*PROPOSED[ \t]*:[ \t]*(.+)$/gim)];
  type Hit = { at: number; verdict: PlanVerdict };
  const hits: Hit[] = [];
  if (clear.length) {
    const m = clear[clear.length - 1];
    hits.push({ at: m.index ?? 0, verdict: { kind: "clear", note: m[1].trim() } });
  }
  if (grill.length) {
    const m = grill[grill.length - 1];
    hits.push({
      at: m.index ?? 0,
      verdict: {
        kind: "grill",
        question: m[1].trim(),
        options: parseGrillOptions(text),
        recommendation: parseGrillRecommendation(text),
        falsifier: parseGrillFalsifier(text),
      },
    });
  }
  if (proposed.length) {
    const m = proposed[proposed.length - 1];
    hits.push({ at: m.index ?? 0, verdict: { kind: "proposed", summary: m[1].trim() } });
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => a.at - b.at);
  return hits[hits.length - 1].verdict;
}

// ── Plan-scope guard (pure) ───────────────────────────────────────────────────
//
// W1-T2895: `isInPlanScope`/`outOfPlanScopeFiles`/`ORIENTATION_DOC` moved to the leaf module
// `plan-scope.ts` — this was the `review.ts` -> `plan-architect.ts` -> `plan-pr-emitter.ts` ->
// `review.ts` cycle's edge. Re-exported here unchanged for every consumer that isn't `review.ts`.
export { ORIENTATION_DOC, isInPlanScope, outOfPlanScopeFiles } from "./plan-scope.js";
import { outOfPlanScopeFiles } from "./plan-scope.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";

/** Out-of-scope paths touched by a unified diff (mirrors {@link "./triage.js".nonPlanFilesInDiff}). */
export function outOfPlanScopeFilesInDiff(diff: string): string[] {
  return outOfPlanScopeFiles([...diff.matchAll(/^\+\+\+ b\/(\S+)/gm)].map((m) => m[1]));
}

/** Whether a diff cites a research source (a URL) — the EXPAND-mode-only extra guard mirroring
 *  triage's `diffCitesFeedback`; a gap-filling task with no citation is a guess, not a proposal. */
export function diffCitesResearchSource(diff: string): boolean {
  return /https?:\/\/\S+/.test(diff);
}

/**
 * Task ids the worker's diff ADDS which the harness did not reserve for this run (impl-DV).
 *
 * This is the output-validation half of the mint-and-reserve contract: reserving ids is worthless if
 * nobody checks the worker used them. It reads ADDED `- id: <PREFIX>-T<n>` lines out of the unified diff
 * and returns those outside `reservedIds`, order-preserving and de-duplicated.
 *
 * REPORT-ONLY BY CONSTRUCTION. It is deliberately NOT wired into {@link decidePlanArchitect}: an
 * unreserved id is not necessarily a collision (it may simply be free), and a genuine duplicate is
 * already refused downstream by `lint-plan`'s duplicate-id check on the PR. Escalating it here would
 * change what `rmd plan` DECIDES, which impl-DV is explicitly scoped out of. The caller ledgers it,
 * so the eyeball path leaves a trace instead of being invisible.
 */
export function unreservedFiledIds(diff: string, reservedIds: string[]): string[] {
  const reserved = new Set(reservedIds);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of diff.matchAll(/^\+\s*-\s*id:\s*([A-Z][A-Z0-9]*-T\d\S*)/gm)) {
    const id = m[1];
    if (reserved.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// ── Deterministic decision ──────────────────────────────────────────────────

export interface DecidePlanInput {
  verdict: PlanVerdict | null;
  /** Repo-relative paths the worker itself touched (`git diff --name-only` before any harness
   * side effect), e.g. from `git -C <worktree> diff --name-only origin/main`. */
  changedFiles: string[];
}

export type PlanDecision =
  | { action: "no_action"; detail: string }
  | { action: "grill"; detail: string; options: EscalationOption[]; recommendation: string; falsifier: string }
  | { action: "propose"; detail: string; files: string[] }
  | { action: "error"; reason: string };

// planCommand persists this reason in plan.error. Its run_id joins the evidence
// already recorded before the decision and the release outcomes recorded during cleanup.
const noVerdictHandoff = [
  "no CLEAR:/GRILL:/PROPOSED: verdict line found in the worker's output.",
  "Owner: requesting operator.",
  `Look up this run ID in the instance's state/${LEDGER_FILENAME}. Use rmd ledger-grep for archived rows.`,
  "Find the brief in plan.start, the worker session in plan.synthesized,",
  "the reserved IDs in plan.id_minted, and their outcomes in task_id.reservation_released or task_id.reservation_release_skipped.",
  "Fallback: review that evidence and file a plan-only PR manually from the authorized operator checkout with fresh reservations (0 automatic retries).",
].join(" ");

/**
 * The three-way verdict is the single definition invoked for all three
 * modes (mirrors {@link "./triage.js".decideTriage}): ground truth is what FILES the worker
 * actually touched, cross-checked against its declared verdict AND against plan scope — an
 * inconsistency (e.g. claiming CLEAR while also editing plan/tasks.yaml, or touching src/)
 * fails loud rather than silently trusting either signal alone.
 */
export function decidePlanArchitect(input: DecidePlanInput): PlanDecision {
  const outOfScope = outOfPlanScopeFiles(input.changedFiles);
  if (outOfScope.length > 0 || !input.verdict) {
    const reasons: string[] = [];
    if (outOfScope.length > 0) {
      reasons.push(`plan worker touched file(s) outside plan scope (plan/** or MASTER-PLAN.md): ${outOfScope.join(", ")}`);
    }
    if (!input.verdict) reasons.push(noVerdictHandoff);
    return { action: "error", reason: reasons.join(". ") };
  }
  if (input.verdict.kind === "clear") {
    if (input.changedFiles.length > 0) {
      return { action: "error", reason: `CLEAR but files were changed: ${input.changedFiles.join(", ")}` };
    }
    return { action: "no_action", detail: input.verdict.note + noAdmissibleProductTask() };
  }
  if (input.verdict.kind === "grill") {
    if (input.changedFiles.length > 0) {
      return { action: "error", reason: `GRILL but files were changed: ${input.changedFiles.join(", ")}` };
    }
    const { question, options, recommendation, falsifier } = input.verdict;
    const choiceError = grillChoiceError("GRILL", options, recommendation);
    if (choiceError) return { action: "error", reason: choiceError.reason };
    return { action: "grill", detail: question, options, recommendation, falsifier };
  }
  // proposed
  if (input.changedFiles.length === 0) {
    return { action: "error", reason: "PROPOSED but no plan files were changed" + noAdmissibleProductTask() };
  }
  const note = input.changedFiles.some(isProductTaskShard) ? "" : noAdmissibleProductTask();
  return { action: "propose", detail: input.verdict.summary + note, files: input.changedFiles };
}

/**
 * The one-line, human-readable summary the CLI prints for a terminal decision — the SINGLE
 * definition `run-task.ts`'s `planCommand` calls for its `say(...)` output AND the
 * acceptance-proof tests paste into the PR body ("one run of each" mode). Sharing this function
 * (rather than each side hand-writing its own copy of the same template) guarantees the pasted
 * transcript can never drift from what a real `rmd plan` invocation actually prints — the exact
 * gap a "the proof looks hand-written, not a real run" review objection turns on.
 */
export function formatPlanVerdictLine(mode: PlanMode, decision: PlanDecision): string {
  if (decision.action === "no_action") return `--mode=${mode}: CLEAR — ${decision.detail}`;
  if (decision.action === "grill") {
    return `--mode=${mode}: GRILL — ${decision.detail} (interactive/async delivery is W1-T42's job)${noAdmissibleProductTask()}`;
  }
  if (decision.action === "propose") return `--mode=${mode}: PROPOSED — ${decision.detail}`;
  return `--mode=${mode}: ERROR — ${decision.reason}`;
}

const productShardDirectory = "plan/tasks.d";
const isProductTaskShard = (path: string) => posix.dirname(path) === productShardDirectory && /\.ya?ml$/.test(path);

/** The gateway launches a fresh plan CLI with the frozen brief as a single argument. */
function productPlanInvocationStamp() {
  const [command, modeFlag, brief, repoFlag, root, ...extra] = process.argv.slice(2);
  if (extra.length || command !== "plan" || repoFlag !== "--repo-root" || !root || !isAbsolute(root) ||
    (modeFlag !== "--mode=create" && modeFlag !== "--mode=clarify") || brief === undefined) return undefined;
  const approved = /(?:^|\n)(Approved product brief:\n\{\n(?: {2}[^\n]*\n)+\})(?=\n|$)/.exec(brief)?.[1];
  const origin = /(?:^|\n)(Task origin: product-plan#prd_[a-f0-9]{32}\/pplan-([a-f0-9]{24}))\n\nOperation: \2[a-f0-9]{40}(?=\n|$)/.exec(brief)?.[1];
  if (approved === undefined || origin === undefined) return undefined;
  return { mode: modeFlag === "--mode=clarify" ? "clarify" : "create", approved, origin } as const;
}

function noAdmissibleProductTask(): string {
  return productPlanInvocationStamp()?.mode === "clarify" ? " — no task is admissible" : "";
}

// ── THE GRILL: the needs-human escalation payload (W1-T42, wired by W1-T354) ────────────────

/**
 * Build the `Escalation` (lib/escalate.ts) for a plan-architect GRILL verdict — the SAME async
 * needs-human GitHub issue triage's {@link "./triage.js".buildGrillEscalation} already opens for
 * an ambiguous feedback item (★ VERIFIED the only viable mechanism: AskUserQuestion auto-resolves
 * empty with no TTY, and every Architect worker runs headless via spawnWorker — LEARNINGS.md
 * "AskUserQuestion neither works headlessly nor stalls").
 *
 * NOT a reuse of `buildGrillEscalation` itself: that builder is feedback-shaped (it requires a
 * `FeedbackEntry` for `entry.id`/`entry.raw`, which this lane has no equivalent of — it has a
 * `mode`/`brief` instead). The options and recommendation are the Architect's own, already
 * checked by {@link decidePlanArchitect} through the same `grillChoiceError` triage uses.
 *
 * Pure — mirrors how `buildGrillEscalation`/`planCommitMessage` stay pure while `run-task.ts`'s
 * `planCommand` owns the real `escalate()`/`ghIssueGateway()` I/O.
 */
export function buildPlanGrillEscalation(opts: {
  decision: Extract<PlanDecision, { action: "grill" }>;
  mode: PlanMode;
  brief: string;
  taskId: string;
  runId: string;
}): Escalation {
  const { decision, mode, brief, taskId, runId } = opts;
  const focus = brief ? ` (focus: ${brief})` : "";
  const rerun = `rmd plan --mode=${mode}${brief ? ` ${brief}` : ""}`;
  return {
    class: "GRILL",
    taskId,
    runId,
    summary: `rmd plan --mode=${mode}${focus} needs a human call: ${decision.detail}`,
    detail: [
      `Mode: ${mode}`,
      `Brief: ${brief || "(none given — the Architect considered the whole plan)"}`,
      "",
      `Open question: ${decision.detail}`,
      `Recommended: ${decision.recommendation}`,
      ...(decision.falsifier ? [`That recommendation is wrong if: ${decision.falsifier}`] : []),
      "",
      `After choosing, rerun \`${rerun}\` so the Architect can proceed with it settled.`,
    ].join("\n"),
    options: decision.options,
    recommendation: decision.recommendation,
  };
}

// ── Commit message authorship (harness-owned, deterministic) ────────────────

/**
 * The commit message the HARNESS authors for a PROPOSED `rmd plan` outcome — never the LLM, mirroring
 * {@link "./triage.js".triageCommitMessage}'s discipline. Only PROPOSED needs one: CLEAR and
 * GRILL touch no files and open no PR (there is no per-item status file to update, unlike
 * triage's feedback entry).
 */
export function planCommitMessage(opts: {
  decision: Extract<PlanDecision, { action: "propose" }>;
  mode: PlanMode;
  brief: string;
}): string {
  const { decision, mode, brief } = opts;
  const label = "Operator brief (summary) — ";
  const firstSentence = brief.trim().split(/(?<=[.!?])\s+/)[0].replace(/\s+/g, " ");
  const summary = shapeCommitMessage(
    "chore(plan)",
    firstSentence || "(none — whole-plan scope)",
    "",
    { headerMaxLength: 100 - label.length + "chore(plan): ".length, bodyMaxLineLength: 100 },
  ).header.slice("chore(plan): ".length);
  const body = label + summary;
  const shaped = shapeCommitMessage(
    `chore(plan)`,
    `--mode=${mode} — ${decision.detail}`,
    body,
  );
  // W1-T5122: an unbreakable proposal token must not cost the already-produced plan.
  return (checkCommitMessage(shaped.message).length === 0
    ? shaped.message
    : `${shaped.header}\n\n${body}`).trimEnd();
}

// ── Propose-outcome commit (harness-owned, REAL git — no dry-run) ───────────

/** Core's own master plan; a product repository's plan has none (W1-T14413). */
const MASTER_PLAN = "MASTER-PLAN.md";

/**
 * Stage + commit a PROPOSED outcome's plan-scope edits — the two `git` calls
 * `run-task.ts`'s `planCommand` runs for every mode's propose branch
 * (`git add -A -- plan/ MASTER-PLAN.md` then `git commit -m <message>`), factored out
 * here so it is the SAME function both the harness and the W1-T45 acceptance-proof
 * tests invoke. This exists specifically so "paste one run of each" proof can paste a
 * REAL `git diff`/`git log` read back off a commit this function actually made — never a
 * hand-typed string standing in for one (the round-1 review's "semantic downgrade": a
 * fabricated `diff --git ...` block is not a run, it is prose shaped like a run).
 */
export function applyPlanProposalCommit(
  cwd: string,
  commitMessage: string,
  log: (step: string, extra?: Record<string, unknown>) => void = () => {},
  git?: PlanCommitGit,
): void {
  gitAddAndCommitWithRollback(cwd, ["-A", "--", "plan/", MASTER_PLAN], commitMessage, {
    stdio: "inherit",
    log,
    stepPrefix: "plan_commit",
    optionalPath: MASTER_PLAN,
    productStamp: productPlanInvocationStamp(),
    ...(git ? { git } : {}),
  });
}

// ── Add-then-commit with index rollback (W1-T3243) ───────────────────────────

/** One git call in the commit's tree; returns stdout (empty when streamed). */
export type PlanCommitGit = (cwd: string, args: string[], stdio: "inherit" | "pipe") => string;

/** W1-T6136: both production callers (run-task.ts's triage and `rmd plan` propose branches) commit in
 *  the worktree a planner worker just ran in, so every call goes through the hardened leaf: the tree's
 *  `.git` pointer is checked, never followed, and none of its tracked hooks run. */
export const leafPlanCommitGit: PlanCommitGit = (cwd, args, stdio) =>
  hostWorktreeGit(cwd, args, { stdio: stdio === "inherit" ? "inherit-stdout" : "pipe" });

/**
 * W1-T3243: `git add <addArgs>` then `git commit -m <commitMessage>`, restoring the index to
 * exactly what it held ON ENTRY when the commit is refused (e.g. by `hooks/pre-commit`) — the
 * shared shape behind THIS module's {@link applyPlanProposalCommit} and `run-task.ts`'s
 * `commitGeneratorOutputViaGit` (design (iv): "the pair is the unit of repair").
 *
 * (i)/(ii) LEAVE THE TREE AS THE CALLER FOUND IT, PRECISELY. `git write-tree` captures a tree
 * object for the CURRENT index before this function stages anything — it touches neither the
 * index nor the working tree, so taking the snapshot is always safe. On a refused commit,
 * `git read-tree <preTree>` rewrites ONLY the index back to that snapshot: content the CALLER
 * had already staged before this call survives untouched, content this call staged is undone,
 * and the working tree — files this function never owned — is never touched. `git reset --hard`
 * / `git checkout -- .` are deliberately never used here: both would also blow away
 * working-tree content this function has no business touching (design's own falsifier).
 *
 * (iii) THE COMMIT'S OWN REFUSAL ALWAYS REACHES THE CALLER — the rollback runs, then the
 * original `commit` error is rethrown unchanged; nothing here swallows it.
 *
 * (v) A ROLLBACK THAT ITSELF FAILS SAYS SO, via `log`, rather than failing silently and
 * reproducing the exact invisibility this task exists to close — it still rethrows the
 * ORIGINAL commit error, never the rollback's own, so the actionable message is not lost.
 */
export function gitAddAndCommitWithRollback(
  cwd: string,
  addArgs: string[],
  commitMessage: string,
  opts: {
    stdio: "inherit" | "pipe";
    log: (step: string, extra?: Record<string, unknown>) => void;
    stepPrefix: string;
    /** W1-T14413: an `addArgs` path the commit stages only when it is present or tracked. */
    optionalPath?: string;
    productStamp?: ReturnType<typeof productPlanInvocationStamp>;
    /** Test seam; production is {@link leafPlanCommitGit}. */
    git?: PlanCommitGit;
  },
): void {
  runStepsSync(planCommitSteps(cwd, addArgs, commitMessage, opts));
}

function* planCommitSteps(
  cwd: string,
  addArgs: string[],
  commitMessage: string,
  opts: {
    stdio: "inherit" | "pipe";
    log: (step: string, extra?: Record<string, unknown>) => void;
    stepPrefix: string;
    optionalPath?: string;
    productStamp?: ReturnType<typeof productPlanInvocationStamp>;
    /** Test seam; production is {@link leafPlanCommitGit}. */
    git?: (cwd: string, args: string[], stdio: "inherit" | "pipe") => string | Promise<string>;
  },
): Steps<void> {
  const { stdio, log, stepPrefix } = opts;
  const git = opts.git ?? leafPlanCommitGit;
  let preTree: string | null = null;
  try {
    preTree = (yield* step(() => git(cwd, ["write-tree"], "pipe"))).trim();
  } catch (e) {
    // No pre-add snapshot to roll back to (e.g. an unmerged index) — record it; the add/commit
    // below still runs, but a refused commit can only log-and-skip its rollback, not restore.
    log(`${stepPrefix}.snapshot.error`, { error: String((e as Error)?.message ?? e) });
  }
  try {
    (yield* step(() => git(cwd, ["add", ...addArgs], stdio)));
  } catch (addError) {
    // W1-T14413: git refuses the whole add when one pathspec matches nothing, and stages nothing. A product
    // repository planned in place (W1-T14320) has no MASTER-PLAN.md; a tracked deletion still matches, so only a
    // path that is neither present nor tracked is dropped, and any other refusal is rethrown unchanged.
    const optional = opts.optionalPath;
    const message = addError instanceof Error ? addError.message : String(addError);
    const absent = optional !== undefined && message.includes(`pathspec '${optional}' did not match any files`);
    if (absent === false) throw addError;
    log(`${stepPrefix}.optional_path_absent`, { path: optional });
    (yield* step(() => git(cwd, ["add", ...addArgs.filter((arg) => arg !== optional)], stdio)));
  }
  try {
    const stamp = opts.productStamp;
    if (stamp) {
      const status = (yield* step(() => git(cwd, ["diff", "--cached", "--name-status", "--no-renames",
        "--diff-filter=AMT", "-z", "HEAD", "--", productShardDirectory], "pipe"))).split("\0");
      const shards: ProductShard[] = [];
      for (let index = 0; index + 1 < status.length; index += 2) {
        const path = status[index + 1];
        if (!isProductTaskShard(path)) continue;
        // A shard HEAD already holds is compared record by record with that pre-run version.
        const prior = status[index] === "A" ? undefined
          : (yield* step(() => git(cwd, ["cat-file", "blob", `HEAD:${path}`], "pipe")));
        shards.push({ path, prior });
      }
      const { paths, tasks } = stampProductTaskShards(cwd, shards, stamp);
      log(`${stepPrefix}.product_stamp`, tasks.length > 0 ? { tasks }
        : { tasks, detail: "no task was created or changed, so no task is admissible" });
      if (paths.length > 0) yield* step(() => git(cwd, ["--literal-pathspecs", "add", "--", ...paths], stdio));
    }
    (yield* step(() => git(cwd, ["commit", "-m", commitMessage], stdio)));
  } catch (commitError) {
    if (preTree !== null) {
      try {
        (yield* step(() => git(cwd, ["read-tree", preTree!], stdio)));
      } catch (rollbackError) {
        // (v): the rollback itself failed — this is the exact condition the task exists to
        // surface, so it is recorded rather than left silent. The ORIGINAL commit error is
        // still what gets rethrown below, never this one.
        log(`${stepPrefix}.rollback.error`, {
          error: String((rollbackError as Error)?.message ?? rollbackError),
        });
      }
    } else {
      log(`${stepPrefix}.rollback.skipped`, { reason: "no pre-add index snapshot available" });
    }
    // (iii): rethrow the commit's OWN refusal, unmodified — never swallowed to look clean.
    throw commitError;
  }
}

type ProductShard = { path: string; prior: string | undefined };

/** Stamps only the records the run created or changed, compared by task id with the shard's pre-run version. Each
 *  stamped record is spliced in at its own source range, so every other record keeps its bytes exactly. */
function stampProductTaskShards(cwd: string, shards: ProductShard[], stamp: NonNullable<ReturnType<typeof productPlanInvocationStamp>>):
  { paths: string[]; tasks: string[] } {
  if (shards.length === 0) return { paths: [], tasks: [] };
  const directory = join(realpathSync(cwd), productShardDirectory);
  if (realpathSync(directory) !== directory) throw new Error("product task shard directory must be inside the plan worktree");
  const tasks: string[] = [];
  const updated = shards.flatMap(({ path, prior }) => {
    const file = join(cwd, path);
    const { text: source, mode } = readProductTaskShard(file, path);
    const doc = parseDocument<Node>(source);
    const list = doc.contents;
    if (doc.errors.length > 0 || !isSeq(list)) throw new Error(`cannot stamp product task shard: ${path}`);
    const records = doc.toJS() as Array<{ id?: string; design?: unknown }>;
    const before = priorProductTasks(prior);
    const stamped: string[] = [];
    let text = source;
    // From the last record back, so each splice leaves the offsets of the records before it valid.
    for (const [index, task] of [...list.items.entries()].reverse()) {
      const record = records[index];
      if (!isMap(task) || !task.range || typeof record?.id !== "string") throw new Error(`cannot stamp product task in ${path}`);
      if (before.has(record.id) && isDeepStrictEqual(before.get(record.id), record)) continue;
      const design = typeof record.design === "string" ? record.design : "";
      const missing = [
        ...(design.includes(stamp.approved) ? [] : [stamp.approved]),
        ...(design.split("\n").includes(stamp.origin) ? [] : [stamp.origin]),
      ];
      if (missing.length === 0) continue;
      const [start, end] = task.range;
      text = text.slice(0, start) + stampedRecordText(task, [design, ...missing].filter(Boolean).join("\n\n"), source) +
        text.slice(end);
      stamped.unshift(record.id);
    }
    tasks.push(...stamped);
    return stamped.length === 0 ? [] : [{ path, file, text, mode }];
  });
  for (const { file, text, mode } of updated) writeAtomic(file, text, { mode });
  return { paths: updated.map(({ path }) => path), tasks };
}

/** The shard's records before the run, by task id; a shard HEAD lacks, or cannot read as a list, has none. */
function priorProductTasks(prior: string | undefined): Map<string, unknown> {
  const doc = prior === undefined ? undefined : parseDocument(prior);
  const records: unknown = doc && doc.errors.length === 0 ? doc.toJS() : [];
  const before = new Map<string, unknown>();
  for (const record of Array.isArray(records) ? records : []) {
    const id = (record as { id?: unknown } | null)?.id;
    if (typeof id === "string") before.set(id, record);
  }
  return before;
}

/** One record rendered on its own at the column it sits at; only that record's own text is replaced. */
function stampedRecordText(task: YAMLMap, design: string, source: string): string {
  const [start, end] = task.range!;
  const record = task.clone() as YAMLMap;
  // Comments around the record lie outside its value range and stay where they are.
  record.commentBefore = undefined;
  record.comment = undefined;
  record.set("design", design);
  const alone = new Document();
  alone.contents = record;
  const rendered = alone.toString({ lineWidth: 0 });
  const indent = " ".repeat(start - source.lastIndexOf("\n", start - 1) - 1);
  const lines = (source.slice(start, end).endsWith("\n") ? rendered : rendered.replace(/\n$/, "")).split("\n");
  return lines.map((line, index) => index === 0 || line === "" ? line : indent + line).join("\n");
}

/** One descriptor answers both "is this a regular file" and "what does it hold": a path-based
 *  stat followed by a path-based read is a check-then-use race (js/file-system-race). */
function readProductTaskShard(file: string, path: string): { text: string; mode: number } {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ELOOP") throw new Error(`product task shard is not a regular file: ${path}`, { cause: error });
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`product task shard is not a regular file: ${path}`);
    return { text: readFileSync(fd, "utf8"), mode: stat.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

export const leafPlanCommitGitAsync = (cwd: string, args: string[], stdio: "inherit" | "pipe"): Promise<string> =>
  hostWorktreeGitAsync(cwd, args, { stdio: stdio === "inherit" ? "inherit-stdout" : "pipe" });

export function applyPlanProposalCommitAsync(
  cwd: string, commitMessage: string,
  log: (step: string, extra?: Record<string, unknown>) => void = () => {},
  git: (cwd: string, args: string[], stdio: "inherit" | "pipe") => string | Promise<string> = leafPlanCommitGitAsync,
): Promise<void> {
  return runStepsAsync(planCommitSteps(cwd, ["-A", "--", "plan/", MASTER_PLAN], commitMessage, {
    stdio: "inherit", log, stepPrefix: "plan_commit", optionalPath: MASTER_PLAN, git,
    productStamp: productPlanInvocationStamp(),
  }));
}
