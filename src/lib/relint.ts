import { hostWorktreeGit } from "./worktree-git.js";
import { withGuardrailAttempt } from "./benchmark-run.js";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { parseTasksFromYaml, reloadPlanKeepingUnseenDependencies } from "./plan.js";
import { lintTask, planGateProofViolations, promoteIntroducedPlanOnlyDiagnostics, type LintOpts } from "./task-linter.js";
import { resolveOwnerRepoAt } from "./owner-repo.js";

/**
 * THE RELINT LOOP, shared by every lane that files plan tasks with a paid worker.
 *
 * THE CLASS THIS EXISTS TO KILL (recon-FT). A worker prompt is written against the rules of its
 * day; a blocking gate is added later; nothing connects them. Two instances have cost money —
 * triage's prompt never stated the acceptance-proof grammar, so a $1.48 run filed W1-T286 and
 * `lint-plan` rejected it with six violations a human then hand-edited away; plan's prompt directed
 * new tasks into the monolith that `monolith-filing` blocks.
 *
 * WHY A REACTIVE LOOP AND NOT A PROMPT RULE. A prompt rule is a RESTATEMENT of a gate, and it goes
 * stale the moment the gate changes — measurably: recon-FT found BOTH known instances had their
 * prompt edited AFTER the gate landed, for unrelated reasons, and still missed it. This asks the
 * REAL {@link lintTask} and hands back its REAL message, so it cannot drift out of sync. The
 * inbox draft rung (lib/inbox.ts) has had exactly this since cc71f2; this module is that mechanism
 * extracted so triage and plan share ONE copy of it rather than growing a second.
 */
export const MAX_RELINT_ATTEMPTS = 3;

/** A relint finding: the linter's own violations (whose `check` is a strict LintCheck) PLUS a
 *  lane's own parse/load findings, structurally typed so both flow through one path without
 *  widening the linter's closed check union. Identical in shape to inbox's `DraftLintViolation`,
 *  which is now an alias of this. */
export type RelintViolation = { check: string; severity: "block" | "warn"; message: string };

/**
 * Checks a REDRAFT CANNOT RESOLVE, so a loop that keeps re-prompting on them only burns money.
 *
 * `post-merge-amendment` is the only such class today, and it is here for completeness rather than
 * reach: it returns `[]` unless the caller supplies `opts.postMergeAmendment`
 * (lib/task-linter.ts), which no relint call site does — so it cannot fire here at all. Every other
 * BLOCKING check is a property of the task text the worker just wrote (`proof-dialect`,
 * `proof-resolvability`, `proof-grep-safety`, `proof-shape`, `provenance`, `headless-fitness`,
 * `monolith-filing`) or of its decomposition (`sizing`), and a redraft can change all of those.
 *
 * A lane's own non-linter findings (a fragment that will not parse, a plan that will not load) are
 * fixable BY DEFINITION — they are the worker's own malformed output.
 */
export const WORKER_UNFIXABLE_CHECKS: ReadonlySet<string> = new Set(["post-merge-amendment"]);

/** True when EVERY violation is one a redraft cannot resolve — the early-stop condition. Empty is
 *  false: nothing to fix is not the same as nothing fixable. */
export function allWorkerUnfixable(violations: ReadonlyArray<RelintViolation>): boolean {
  return violations.length > 0 && violations.every((v) => WORKER_UNFIXABLE_CHECKS.has(v.check));
}

/**
 * The doctrine block a redraft prompt carries — ONE copy, shared by every lane.
 *
 * Extracted VERBATIM from `inboxDraftRelintPrompt`, which is now composed from it. The paragraphs
 * below are the only guidance that is genuinely per-CHECK rather than per-lane: `[call-site]` and
 * its open paren, `[proof-grep-already-true]` (W1-T9039), and a `[sizing]` (Rule 19) violation's
 * #588 merits test. A second copy of any is the exact duplication this repo has paid for twice.
 */
export function relintGuidanceLines(violations: ReadonlyArray<RelintViolation>): string[] {
  return [
    "BLOCKING VIOLATIONS:",
    ...violations.map((v) => `  - [${v.check}] ${v.message}`),
    "",
    "For a [call-site] violation (impl-DO): the task CREATES a src/ module or ADDS an export to one and no criterion proves anything CALLS it. Eleven modules have merged green and unreached — console-freshness.ts shipped 111 lines with 83 lines of tests that serve.ts never imported, and the bug it fixed is still on screen. Add a criterion whose proof is 'grep: <symbol>( in <the src file that calls it>', where that file ALREADY EXISTS in the tree (you cannot see the tree: use only a path listed for you below, never invent one, and never add a new caller file to files:). If no existing file calls it and the task adds no src module (a recon or docs task), remove the src path from files: and drop the claim. THE OPEN PAREN IS THE WHOLE POINT: 'grep: foo in x.ts' passes on a COMMENT mentioning foo, which is how a proof once exited 0 against entirely unbuilt work; 'grep: foo( in x.ts' can only be satisfied by something shaped like a call. A React component is reached by rendering it: 'grep: <Component in <the .tsx file that renders it>' counts too. The path must be a DIFFERENT src file from the new module or export — a module calling itself, or a test calling it, proves nothing about whether the program reaches it.",
    "",
    "For a [proof-grep-already-true] violation: the grep already matches on the base tree, so it proves nothing the task changes and can never fail at base. Make it grep for text the change ADDS — a new symbol, call or message — or prove the behaviour with a unit test. Declare kind: guard only when keeping existing text unchanged is the point.",
    "",
    "For a [sizing] (Rule 19) violation apply the #588 MERITS TEST: does that task's acceptance assert ONE cross-file invariant that is unsatisfiable piecewise (a single test needing all its files together)? If YES — raise that task to risk:high AND declare band_meaning: span on the line after it (W1-T8714: approve refuses a risk:high task that declares no band), and record the one-line rationale in the task. Declare band_meaning: blast-radius instead only for a change dangerous regardless of span (a boot script, an auth path, a merge arm). If NO — DECOMPOSE it into one task per subsystem with an explicit depends_on spine preserving order, budgets resized per piece, every resulting task keeping the same origin: provenance. Keep every proof executable ('unit test: <path or exact test-title substring>' or 'grep: <pattern> in <path>').",
  ];
}

/** Existing src callers in `root`, or held declared paths for a new module; exclude the module itself. */
export function callSiteCandidates(
  root: string,
  symbol: string | undefined,
  opts: { exclude?: string; declared?: ReadonlyArray<string>; limit?: number } = {},
): string[] {
  const limit = opts.limit ?? 5;
  const srcFile = (f: string): boolean => /^src\/.*\.ts$/.test(f) && !f.includes("*");
  if (symbol === undefined) {
    return (opts.declared ?? []).filter((f) => srcFile(f) && f !== opts.exclude && existsSync(join(root, f))).slice(0, limit);
  }
  try {
    const output = hostWorktreeGit(root, ["grep", "-I", "-l", "-F", "-e", `${symbol}(`, "--", "src/*.ts"], {
      maxBuffer: 1 << 24,
    });
    return output.split("\n").filter((f) => f && srcFile(f) && f !== opts.exclude).sort().slice(0, limit);
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return [];
    throw error;
  }
}

/**
 * The ids NEW to the monolith on this worktree versus `baseRef` — the context `monolith-filing`
 * needs to fire at all (`lib/task-linter.ts` returns `[]` without it).
 *
 * Mirrors what `rmd lint-plan --base` computes in run-task.ts: a per-FILE comparison against the
 * MONOLITH ALONE, never the merged plan, so a task filed correctly as a shard leaves the set and a
 * task appended to the monolith enters it. Best-effort: an unreadable base ref yields an empty set
 * (the check then simply does not fire) rather than throwing inside a lane's paid run.
 */
export function newMonolithIdsAgainstBase(worktreeRoot: string, baseRef = "origin/main"): ReadonlySet<string> {
  const relPath = "plan/tasks.yaml";
  try {
    const baseRaw = hostWorktreeGit(worktreeRoot, ["show", `${baseRef}:${relPath}`], { maxBuffer: 1 << 26 });
    const headRaw = hostWorktreeGit(worktreeRoot, ["show", `:${relPath}`], { maxBuffer: 1 << 26 });
    const base = new Set(parseTasksFromYaml(baseRaw, `${baseRef}:${relPath}`).map((t) => t.id));
    return new Set(parseTasksFromYaml(headRaw, relPath).map((t) => t.id).filter((id) => !base.has(id)));
  } catch {
    return new Set();
  }
}

/** W1-T17655: the plan-only checks a filed shard's self-lint blocks, as the plan PR's gate does. */
export const FILED_SHARD_PROMOTED_CHECKS: ReadonlySet<string> = new Set(["shared-proof", "call-site", "proof-scope",
  "invariant-unguarded", "guards-only"]); // W1-T14817

/**
 * Lint the tasks THIS RUN filed, exactly as `rmd lint-plan` would, and return every BLOCKING
 * violation.
 *
 * SCOPED TO `filedIds` ON PURPOSE, and this is the load-bearing decision. The plan carries 193
 * tasks that fail the linter today; linting the whole plan would hand a worker other people's
 * violations, and every run would relint to exhaustion on findings it did not cause and cannot
 * own. Only the ids this run reserved are its responsibility.
 *
 * A plan that will not LOAD is itself one blocking violation, so a malformed filing drives a
 * redraft rather than falling through to a PR that every plan-loading check rejects — the same
 * treatment inbox gives an unparseable fragment.
 *
 * W1-T14556: an EXISTING record keeps a depends_on edge to a task only the other catalog holds
 * ("preserve-external", as the other cross-catalog readers load), so one such edge does not fail
 * every triage. A record THIS RUN filed stays strict: its own unknown edge is still a plan-load block.
 *
 * Each file is read and hashed, and only one whose content this process has not parsed is parsed: a round lints after
 * every redraft, on the daemon's own loop, and a whole parse of the plan holds that loop for seconds.
 */
export function lintFiledTasks(
  worktreeRoot: string,
  filedIds: ReadonlyArray<string>,
  opts: LintOpts = {},
): RelintViolation[] {
  const wanted = new Set(filedIds);
  let plan;
  try {
    plan = reloadPlanKeepingUnseenDependencies(join(worktreeRoot, "plan", "tasks.yaml"), (task) => !wanted.has(task.id));
  } catch (e) {
    return [
      {
        check: "plan-load",
        severity: "block",
        message: `the filed plan does not load — fix before re-emitting: ${String((e as Error)?.message ?? e)}`,
      },
    ];
  }
  const out: RelintViolation[] = [];
  let localRepoName = opts.localRepoName;
  if (!localRepoName) {
    try { localRepoName = resolveOwnerRepoAt(worktreeRoot).repo; } catch { /* no origin identity: preserve existing lint behavior */ }
  }
  // W1-T14737 INVARIANT self-lint-matches-review: a filed id is always new, and review's changed-task lint demands an
  // INVARIANT/NO-INVARIANTS declaration of every new task, so this pass does too; the plan PR then never opens to a refusal.
  const taskLintOpts: LintOpts = { requireDesignInvariantDeclaration: true, ...opts, localRepoName };
  const admissionOpts: LintOpts = opts.machineFilingAdmission
    ? opts
    : {
        ...opts,
        machineFilingAdmission: {
          plan,
          releasedIds: new Set<string>(),
          pathExists: (repoRelPath: string) => existsSync(join(worktreeRoot, repoRelPath)),
        },
      };
  // W1-T17655: a filed id is a new plan-only shard, and its plan PR's gate promotes shared-proof, call-site and
  // proof-scope warnings to blocks. Promote those here too, so a redraft fixes the record before the PR opens
  // rather than after it reds (ops #5585, 2026-12-21). The other promoted checks stay as they were.
  for (const task of plan.tasks) {
    if (!wanted.has(task.id)) continue;
    const raw = lintTask(task, { ...taskLintOpts, ...admissionOpts, localRepoName }).violations;
    const promoted = promoteIntroducedPlanOnlyDiagnostics(raw, undefined, true);
    raw.forEach((v, i) => {
      const filed = FILED_SHARD_PROMOTED_CHECKS.has(v.check) ? promoted[i]! : v;
      if (filed.severity === "block") out.push(filed);
    });
    out.push(...planGateProofViolations(task)); // W1-T18828
  }
  return out;
}

/**
 * The redraft prompt for a lane whose worker EDITS FILES IN A WORKTREE (triage, plan) rather than
 * emitting a fragment between markers (inbox). The framing differs — "the files you edited" vs
 * "re-emit the fragment" — but the doctrine is {@link relintGuidanceLines}, shared.
 */
/** Why a relint loop stopped — carried on the ledger and, on `exhausted`, shown to the operator. */
export type RelintStop = "clean" | "not-filed" | "unfixable" | "exhausted";

/**
 * THE LOOP ITSELF, shared by triage and plan — spawn, lint what was filed, hand the real violations
 * back, bounded.
 *
 * Deliberately generic over the lane's own decision type: each lane parses its worker's output into
 * its own verdict (`decideTriage` / `decidePlanArchitect`) and this must not know or change that.
 * It owns exactly four things — the attempt bound, when to stop early, what to ledger, and which
 * prompt the next attempt gets.
 *
 * FOUR EXITS, and the last two are the ones that matter:
 *   `clean`     — the filed tasks lint clean; proceed exactly as before this existed.
 *   `not-filed` — CLEAR/GRILL touched nothing, so there is nothing to lint. Never spends an extra turn.
 *   `unfixable` — every violation is one a redraft cannot resolve; stop NOW rather than buying
 *                 attempts that cannot change the answer (~$1/attempt on the triage lane).
 *   `exhausted` — the bound ran out with violations outstanding. The caller must refuse, and say why.
 */
export async function runRelintLoop<D>(opts: {
  lane: string;
  filedIds: ReadonlyArray<string>;
  initialPrompt: string;
  maxAttempts?: number;
  /** Reduce the worker output, with the preceding decision available to validate a repair. */
  run: (prompt: string, attempt: number, previous: D | undefined) => Promise<D>;
  /** Did this decision actually file tasks? A CLEAR/GRILL has nothing to lint. */
  filed: (decision: D) => boolean;
  lint: () => RelintViolation[];
  log: (step: string, extra?: Record<string, unknown>) => void;
}): Promise<{ decision: D; violations: RelintViolation[]; attempts: number; stop: RelintStop }> {
  const maxAttempts = opts.maxAttempts ?? MAX_RELINT_ATTEMPTS;
  const initialPrompt = opts.initialPrompt;
  let prompt = initialPrompt;
  let decision!: D;
  let violations: RelintViolation[] = [];
  let attempt = 0;
  let stop: RelintStop = "exhausted";

  while (attempt < maxAttempts) {
    attempt++;
    decision = await withGuardrailAttempt("relint-used", attempt, () =>
      opts.run(prompt, attempt, attempt === 1 ? undefined : decision));
    if (!opts.filed(decision)) {
      violations = [];
      stop = "not-filed";
      break;
    }
    violations = opts.lint();
    if (violations.length === 0) {
      stop = "clean";
      break;
    }
    if (allWorkerUnfixable(violations)) {
      // Buying more attempts cannot change the answer — name it and stop.
      opts.log(`${opts.lane}.relint_unfixable`, { attempt, violations: violations.map((v) => v.message) });
      stop = "unfixable";
      break;
    }
    if (attempt < maxAttempts) {
      opts.log(`${opts.lane}.relint`, { attempt, filed: [...opts.filedIds], violations: violations.map((v) => v.message) });
      // Each attempt may be a fresh worker; retain its original scope, feedback and verdict protocol.
      // Rebuild from that contract, so superseded findings do not accumulate across attempts.
      prompt = [initialPrompt, filedTaskRelintPrompt(opts.lane, opts.filedIds, violations)].join("\n\n");
    }
  }
  return { decision, violations, attempts: attempt, stop };
}

/**
 * The operator-facing reason a lane refuses after a relint failed. THE POINT of this string: today
 * a violating filing becomes a PR that spends money, opens, and stalls at "ci failure" — a symptom
 * indistinguishable from a flaky test, a lint error elsewhere, or an infrastructure blip. This says
 * which checks failed, on which ids, and after how many attempts, BEFORE any PR exists.
 */
export function relintRefusalMessage(
  lane: string,
  filedIds: ReadonlyArray<string>,
  violations: ReadonlyArray<RelintViolation>,
  attempts: number,
  stop: RelintStop,
): string {
  const checks = [...new Set(violations.map((v) => v.check))].sort().join(", ");
  const why =
    stop === "unfixable"
      ? "the violation(s) cannot be fixed by rewriting the task"
      : `${attempts} attempt(s) did not clear them`;
  return (
    `${lane}: the filed task(s) ${filedIds.join(", ")} FAIL the plan linter [${checks}] and ${why} — ` +
    `no PR opened (CI would have rejected it). Violations:\n` +
    violations.map((v) => `  - [${v.check}] ${v.message}`).join("\n")
  );
}

export function filedTaskRelintPrompt(lane: string, filedIds: ReadonlyArray<string>, violations: ReadonlyArray<RelintViolation>): string {
  return [
    `The task(s) you just filed (${filedIds.join(", ")}) FAILED the plan's own linter (rmd lint-plan) and CANNOT be proposed as-is. CI runs this same linter as a REQUIRED check, so a PR filed this way could not merge. Fix EVERY blocking violation below by editing the plan files in this working directory, then print your verdict line again.`,
    `Do NOT re-file under different ids and do NOT touch any task other than ${filedIds.join(", ")} — every other violation in this plan belongs to someone else.`,
    "If a violation names a missing or empty `files:`, declare the repo-relative paths that task will touch — an undeclared scope is fail-closed at dispatch and serialises the lane. Never omit it and never leave it empty.",
    "",
    ...relintGuidanceLines(violations),
    "",
    `(relint for ${lane})`,
  ].join("\n");
}
