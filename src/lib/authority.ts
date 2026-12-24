/**
 * lib/authority.ts — W1-T2695: what the fleet may do without the operator, in one place.
 *
 * THE QUESTION THIS ANSWERS. "What can this thing do to my repo overnight?" The answer was true
 * and scattered: `armAutoMergeAtOpen` arms at PR-open with no verdict gate (W1-T489's documented
 * asymmetry); `armAutoMerge` arms after CI is green behind two ledger gates; `openPlanPr` opens
 * ratification PRs only when an operator names a proposal to `rmd approve`; `postReviewStatus`
 * writes commit statuses; auto-triage and the dispatch/reservation lanes push internal
 * coordination refs; the fleet-control pause ref is the one write in this table an operator
 * issues directly. Every one of these is gated somewhere; no single surface listed the gates
 * together. This module is that surface, derived from source rather than hand-maintained prose
 * (W1-T2266 measured every prose inventory in this repo going stale within weeks).
 */

/**
 * WHAT "THE GATEWAY MODULES" TURNED OUT TO BE (read before trusting this task's own filing
 * rationale — CLAUDE.md's standing rule to verify the installed code over an inherited claim).
 * The filing rationale names `src/lib/open-prs-rest.ts` and `src/lib/github-app.ts` as "the
 * closed set of write methods on the GitHub gateway". Measured at this module's own HEAD:
 * `open-prs-rest.ts` is REST-read-only by its own module header ("The sweep's open-PR
 * enumeration, over REST only") and contains zero `method:`/`-X` write verbs; `github-app.ts`
 * contains exactly one (`refreshInstallationToken`'s token-exchange POST, an internal auth call,
 * not a repo-content write). Neither file is where `armAutoMerge`, `openPlanPr`,
 * `postReviewStatus`, the escalation issue-filer, or any push actually live. The real, closed,
 * already-coded enumeration of outward GitHub/git effects is `src/lib/live-write-guard.ts`'s
 * `LiveWriteBoundary` union plus its `assertLiveWriteAllowed` call sites — built by recon-AQ for
 * exactly this purpose ("the four outward effects reaching the live repo") — WIDENED here to the
 * gh REST write-verb argv shapes (`-X POST/PATCH/PUT/DELETE`, `pr create|merge|comment|close`,
 * `issue create|close`) and raw `git push` argv literals that the guard does not (yet) wrap.
 * `test/authority-ratchet.test.ts` enumerates from source, not from this paragraph's claim.
 */

/**
 * WHAT THE FLEET MAY DO TO THE GOVERNANCE RECORD ITSELF (W1-T3212, operator ruling 2026-09-08).
 * The rows below enumerate outward GITHUB/GIT writes. They are not the whole answer to this
 * module's own question, because one authority an agent has is not a write to GitHub at all: as
 * of W1-T3212 an agent may RECORD A RULING into `plan/decisions.d/`, where the operator's own
 * decisions live. `fb-1785882211812-bafd8f`'s "an agent may recommend a ruling and may never
 * record a ruling" is SUPERSEDED, by the operator, in that ruling.
 *
 * WHAT GATES IT, since no row here does. `routeRuling` (src/run-task.ts) puts every authored
 * ruling through `judgeRulingRisk` (src/lib/ruling-judge.ts) first, and that judge FAILS CLOSED:
 * an unreadable, throwing or unparseable verdict escalates, and a ruling that declares it
 * supersedes a standing record reaches the operator without the judge being asked at all. A
 * refused ruling lands NOTHING and becomes an ordinary inbox proposal, so the operator's bit
 * still travels the `rmd approve` path `open-ratification-pr-single` below already describes.
 * The landing itself reaches GitHub through `src/lib/feedback-landing.ts`, whose rows
 * (`open-landing-pr`, `arm-landing-pr-automerge`, `force-push-landing-branch`) are already in
 * this table and are unchanged — no new external write site exists, which is exactly why the
 * source-derived enumeration below does not and should not grow a row for this.
 *
 * CAVEAT WITH EQUAL WEIGHT: this widens what an agent may do to the repo's own governance
 * record. No measurement establishes that the judge assesses ruling risk WELL — the
 * `ruling.judged` rows it writes on both arms are what will settle that, and the first weeks of
 * them should be READ rather than assumed.
 */

/**
 * WHAT DOES NOT CHANGE (design note v). No gate moves, no action gains or loses authority. Two
 * rows below (`post-review-status`/`post-review-pr-comment`, `triage-claim-ref-push`) name real
 * gaps — a write with no `assertLiveWriteAllowed` guard at all — because the report's job is to
 * describe what exists, including a gap, never to quietly close one.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { Policy } from "./policy.js";
import type { LedgerUnionResult } from "./ledger-grep.js";
import { classifyContribution, feedbackSubjectBinding, type FeedbackAdmissionContext, type FeedbackAdmissionSubject } from "./contributor-admission.js";
import { systemClock } from "./clock.js";

/**
 * What decides whether a row's write fires. Closed vocabulary — design note (i). W1-T13773 added
 * `host-switch`: a flag in a host state file, read on each daemon tick (no policy row, no verb).
 */
export const AUTHORITY_GATE_KINDS = ["policy", "ledger-verdict", "operator-verb", "sweep-rung", "always", "host-switch"] as const;
export type AuthorityGateKind = (typeof AUTHORITY_GATE_KINDS)[number];

/**
 * W1-T13773: another process path that reaches a row's write from another module through a child
 * `rmd` CLI, so the row's own module, gate and verb describe only the verb itself. The row keeps
 * the verb's gate, verb and ledger steps; each caller names its own.
 */
export interface AuthorityCaller {
  /** Repo-relative path of the module that spawns the child CLI (git-ls-files spelling). */
  module: string;
  /** The symbol that spawns it, as a reader would look it up. */
  symbol: string;
  /** The process entry point that runs this caller. */
  verb: string;
  gate: AuthorityGateKind;
  /** For a `host-switch` gate: the host state file and the flag in it that must be on. */
  hostSwitch?: string;
  /** Ledger step name(s) this caller writes around the child run; empty when none exists (an honest gap). */
  ledgerSteps: string[];
}

/**
 * The kind of external write a row performs. A superset of {@link
 * import("./live-write-guard.js").LiveWriteBoundary} — that union covers only the five effects
 * `assertLiveWriteAllowed` already wraps; several real writes below (status posts, PR comments,
 * job reruns, internal coordination-ref pushes) are not wrapped by it today, and this table names
 * them rather than omitting them because they fall outside that narrower vocabulary.
 */
export type AuthorityBoundary =
  | "gh-repository-create"
  | "gh-pr-create"
  | "gh-pr-merge"
  | "gh-pr-update-branch"
  | "gh-pr-comment"
  | "gh-pr-review"
  | "gh-pr-close"
  | "gh-pr-ready"
  | "gh-pr-body-patch"
  | "gh-issue-create"
  | "gh-issue-close"
  | "gh-issue-comment"
  | "gh-status-post"
  | "gh-job-rerun"
  | "gh-workflow-dispatch"
  | "git-push";

/** One row: one named external write, the module+symbol that performs it, and its gate. */
export interface AuthorityRow {
  /** Stable, unique, kebab-case — the ratification-pin key and the report's join key. */
  id: string;
  /** One sentence: what this write does. */
  action: string;
  /** Repo-relative path of the module performing the write (git-ls-files spelling). */
  module: string;
  /** The symbol (function/closure) that performs it, as a reader would look it up. */
  symbol: string;
  boundary: AuthorityBoundary;
  gate: AuthorityGateKind;
  /**
   * Dotted path into `Policy.values` this gate reads, when the gate itself is (or partially
   * narrows on) a policy row. Absent when nothing in plan/policy.yaml governs this write.
   */
  policyField?: string;
  /**
   * Ledger step name(s) that record this action firing, enumerated from a literal grep of this
   * write's own call path — never guessed (a guessed step name is indistinguishable from an
   * absent event, and reads false zeros). Empty when no dedicated step exists yet: an honest
   * gap, reported as `"unmapped"`, never silently treated as `"never"`.
   */
  ledgerSteps: string[];
  /** The `rmd <verb>` (or process entry point) that reaches this write. */
  verb: string;
  /** Caveats, the W1-T that shaped this row's gate, or why it is classified as it is. */
  note: string;
  /**
   * W1-T13773: every other module that reaches this write by spawning `verb` as a child process.
   * Absent when the verb is the only way in; `test/authority-ratchet.test.ts`'s fifth shape names a
   * missing one.
   */
  callers?: AuthorityCaller[];
}

/** W1-T13773: the daemon's move janitor runs `rmd move-task --apply` as a child, one step per tick. */
const PLAN_TASK_MOVE_JANITOR_CALLER: AuthorityCaller = {
  module: "src/lib/plan-task-move-janitor.ts",
  symbol: "runPlanTaskMoveTick (planTaskMovePorts(...).move)",
  verb: "daemon plan-task-move action",
  gate: "host-switch",
  hostSwitch: "state/plan-destination.json move_public_tasks (dispatch_ops_tasks must also be on)",
  ledgerSteps: ["plan.move.janitor_step", "plan.move.stand_down"],
};

/**
 * THE TABLE. One row per external write named in `test/authority-ratchet.test.ts`'s source
 * enumeration — every tracked `src/**\/*.ts` file (excluding this module and the guard itself)
 * carrying an `assertLiveWriteAllowed(` call, a `gh api -X POST/PATCH/PUT/DELETE` argv, a
 * `gh pr|issue create/merge/comment/close` argv, or a raw `["push"` argv, must appear here by
 * `module`. The baseline is empty: every write measured at this task's own HEAD is entered below.
 * W1-T13773's fifth shape finds child callers by the verb and flag literals of
 * `rmd <verb> --<flag>` in tracked src files outside the row's module and CLI registration.
 */
export const AUTHORITY_TABLE: readonly AuthorityRow[] = [
  {
    id: "create-product-repository",
    action: "create the exact operator-requested GitHub repository after journaling its durable intent",
    module: "src/lib/product-repository.ts",
    symbol: "ghProductRepositoryProvider.create (ProductRepositoryService.execute)",
    boundary: "gh-repository-create",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "POST /v1/products/repository (action=create)",
    note: "W1-T10613: the production route requires a verified operator identity and the existing high-tier action-bound nonce. " +
      "The command binds product/objective revisions and exact owner/name/visibility; provider capability must permit creation. " +
      "A durable intent precedes POST, uncertain outcomes reconcile without another POST, and success requires provider read-back plus canonical product evidence. " +
      "Adoption performs no create call. No dedicated ledger step is emitted; private durable operation receipts are not ledger events. " +
      "This inventory grants no provider or execution authority.",
  },
  {
    id: "propose-product-runner-config",
    action: "open one add-only pull request that proposes the previewed runner configuration on its own branch of the product repository",
    module: "src/lib/product-target-config.ts",
    symbol: "proposeRunnerConfigBootstrap (RunnerConfigProposalRun.write)",
    boundary: "gh-pr-create",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "POST /v1/products/runner-config-proposal",
    note: "W1-T11197: the production route requires a verified operator identity and the existing high-tier action-bound nonce. " +
      "The command binds product/objective revisions, the exact previewed head and the accepted config digest; the preview is recomputed before any write. " +
      "A private journal record precedes the branch-ref POST, the contents PUT (no blob sha, so an existing path is refused by GitHub) and the pull POST; " +
      "a lost response reconciles by reading the exact branch, its one-file diff and the open pull, never by a second create. " +
      "It never writes the default branch, merges, approves, deletes or changes protection. No dedicated ledger step is emitted.",
  },
  {
    id: "restore-checkpoint-branch",
    action: "recreate an absent source branch at its persisted checkpoint head",
    module: "src/cli/commands/run-task-verb.ts",
    symbol: "restoreBoundaryCheckpoint",
    boundary: "git-push",
    gate: "always",
    ledgerSteps: ["implement.checkpoint_branch_recreated"],
    verb: "rmd run-task (restart-boundary recovery)",
    note: "No assertLiveWriteAllowed guard wraps this existing write. It requires remote absence and an exact fetched checkpoint head; an empty-ref force-with-lease prevents overwriting a concurrent branch recreation.",
  },
  // ── src/lib/arm-auto-merge.ts (W1-T2887: moved from src/run-task.ts, which still imports and
  // re-exports every symbol below so every verb/call site is unchanged) ───────────────────────
  {
    id: "arm-auto-merge-at-open",
    action: "arm `gh pr merge --auto --squash` on a freshly opened task PR, before any review verdict",
    module: "src/lib/arm-auto-merge.ts",
    symbol: "armAutoMergeAtOpen",
    boundary: "gh-pr-merge",
    gate: "always",
    ledgerSteps: ["automerge.armed", "automerge.arm_failed", "automerge.arm_skipped", "automerge.hold_refused"],
    verb: "rmd run-task / rmd drain",
    note:
      "W1-T489's documented asymmetry: fires ~16s after PR-open consulting NO review verdict. Refuses only on an " +
      "irreversible diff (W1-T919/W1-T947) or a standing operator merge hold (automergeHoldFromLedger, W1-T1000002).",
  },
  {
    id: "arm-auto-merge-ledger-gated",
    action: "arm `gh pr merge --auto --squash` after CI is green and a ledgered review verdict permits it",
    module: "src/lib/arm-auto-merge.ts",
    symbol: "armAutoMerge / armAutoMergeDetailed",
    boundary: "gh-pr-merge",
    gate: "ledger-verdict",
    policyField: "armCalibrationBands",
    ledgerSteps: ["automerge.armed", "automerge.arm_failed"],
    verb: "rmd review <pr> (armIfVerdictPermits)",
    note:
      "decideArmFromLedgerVerdict (lib/review.ts) refuses without a ledgered review.posted verdict for the CURRENT " +
      "head sha (a push invalidates a prior verdict); decideAutoMergeArm then bands the verdict class against " +
      "plan/policy.yaml's armCalibrationBands.",
  },
  {
    id: "disarm-auto-merge",
    action: "withdraw a standing `--auto` arm with `gh pr merge --disable-auto`",
    module: "src/lib/arm-auto-merge.ts",
    symbol: "realArmDeps().disableAuto",
    boundary: "gh-pr-merge",
    gate: "always",
    ledgerSteps: ["automerge.disarmed", "automerge.disarm_skipped"],
    verb: "rmd run-task / rmd drain (attemptArm's own capped-refusal branch)",
    note: "W1-T125: withdraws an arm that failed for a capped reason. Never independently operator-invoked.",
  },
  {
    id: "arm-direct-merge-fallback",
    action: "merge a PR directly (`gh pr merge --squash`, no `--auto`) when GitHub already reports it clean-mergeable",
    module: "src/lib/arm-auto-merge.ts",
    symbol: "realArmDeps().mergeDirect (attemptArm's clean-status fallback)",
    boundary: "gh-pr-merge",
    gate: "always",
    ledgerSteps: ["automerge.clean_status_direct_merge"],
    verb: "rmd run-task / rmd drain",
    note:
      "W1-T1050: reached only from inside attemptArm, whose caller (armAutoMergeAtOpen or the ledger-gated " +
      "armAutoMerge) already decided to attempt the arm; this fallback adds no gate of its own. No --delete-branch.",
  },
  {
    id: "light-pass-merge-at-list-head",
    action: "merge a PR directly over REST from a light pass deciding on its last good open-PR list, naming the list's head as expectedHead",
    module: "src/lib/light-pass-open-pr-list.ts",
    symbol: "mergeAtListHead",
    boundary: "gh-pr-merge",
    gate: "sweep-rung",
    ledgerSteps: ["sweep_light.views_fallback"],
    verb: "rmd sweep (light pass on a fallback open-PR list)",
    note:
      "W1-T12755: reached only through the arm path's direct-merge fallback, after assertLiveWriteAllowed and the operator merge-hold check. " +
      "A PR absent from the list is refused, and GitHub refuses the merge when the head moved past the list's head.",
  },
  {
    id: "update-branch-on-arm",
    action: "REST PUT a PR's `update-branch` endpoint to bring a mergeable-but-behind head current before merging",
    module: "src/lib/arm-auto-merge.ts",
    symbol: "ArmDeps.updateBranch -> (private) ghUpdateBranch",
    boundary: "gh-pr-update-branch",
    gate: "always",
    ledgerSteps: ["automerge.direct_merge_updated", "automerge.direct_merge_update_failed", "automerge.direct_merge_preflight_refused"],
    verb: "rmd run-task / rmd drain",
    note:
      "W1-T2855: directMergePreflight requires a definitely-MERGEABLE head that compare evidence shows behind base. " +
      "W1-T2887: this is now a PRIVATE mirror of run-task.ts's own (still public) ghUpdateBranch, not a shared " +
      "function — a lib module may not import run-task.ts (dependency-cruiser lib-no-spike-or-cli).",
  },
  // ── src/run-task.ts ──────────────────────────────────────────────────────────────────────
  {
    id: "open-task-pr",
    action: "open the PR for a completed task run (plan/triage/retro/implement)",
    module: "src/run-task.ts",
    symbol: "ghPrCreateFillCommand",
    boundary: "gh-pr-create",
    gate: "always",
    ledgerSteps: ["pr.opened"],
    verb: "rmd run-task / rmd drain / rmd plan",
    note: "The one shared argv builder every task-completion PR-open call reaches, so the guard covers all four callers at once.",
  },
  {
    id: "open-ratification-pr-single",
    action: "open the PR that ratifies one plan proposal into a filed task",
    module: "src/run-task.ts",
    symbol: "openPlanPr (approveCommand)",
    boundary: "gh-pr-create",
    gate: "operator-verb",
    ledgerSteps: ["pr.opened"],
    verb: "rmd approve <P##>",
    note: "Fires only when an operator names a proposal id; never autonomous.",
  },
  {
    id: "open-ratification-pr-batch",
    action: "open one PR that ratifies several named plan proposals together",
    module: "src/run-task.ts",
    symbol: "openPlanPr (approveBatchCommand)",
    boundary: "gh-pr-create",
    gate: "operator-verb",
    ledgerSteps: ["pr.opened"],
    verb: "rmd approve <P1> <P2> ...",
    note: "approveCommand refuses an unnamed batch — the operator must name every id, never an implicit \"approve everything ready\".",
  },
  {
    id: "pr-body-patch",
    action: "REST PATCH a PR's body (acceptance repair, trailer stamp, retro repair)",
    module: "src/run-task.ts",
    symbol: "prBodyRestArgs / writePrBodyRest",
    boundary: "gh-pr-body-patch",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd run-task / rmd drain / rmd review",
    note: "W1-T2948: the one shared transport the three production PR-body writers use. No dedicated ledger step found; reported as unmapped, not guessed.",
  },
  {
    id: "sweep-close-superseded-pr",
    action: "close an unmerged PR the sweep judged superseded",
    module: "src/lib/sweep.ts",
    symbol: "buildSweepEffects(...).close",
    boundary: "gh-pr-close",
    gate: "policy",
    policyField: "sweep.supersessionDisposal",
    ledgerSteps: [],
    verb: "rmd drain (sweep supersession disposition)",
    note: "Gated on sweep.supersessionDisposal (default off in policy.ts's type doc). W1-T921: never carries --delete-branch, unlike the merge paths beside it.",
  },
  {
    id: "wipe-test-close-arm-pr",
    action: "close the sandbox PR a wipe-test arm opened, with a comment naming the pair, keeping its branch",
    module: "src/lib/wipe-test.ts",
    symbol: "closeWipeTestArmPrs (runWipeTestPair)",
    boundary: "gh-pr-close",
    gate: "always",
    ledgerSteps: ["wipetest.arm_pr_closed"],
    verb: "rmd wipe-test / daemon wipe-test cadence rung",
    note: "Fires once per arm PR after both arms ran, on the wipe-test target only (remudero-sandbox unless --allow-non-sandbox). " +
      "W1-T1256 forbids an arm from merging its own PR, and no instance manages the sandbox, so an unclosed arm PR stays open. " +
      "A merged arm is skipped; never carries --delete-branch.",
  },
  {
    id: "sweep-ready-draft-pr",
    action: "mark an open draft PR ready for review",
    module: "src/lib/sweep.ts",
    symbol: "buildSweepEffects(...).readyDraft",
    boundary: "gh-pr-ready",
    gate: "always",
    ledgerSteps: ["sweep.draft_readied", "sweep.draft_ready_failed"],
    verb: "rmd drain (sweep draft rung)",
    note: "W1-T4415: operator ruling 2026-09-24, no drafts. Every open draft is readied whatever its checks; it never merges or closes.",
  },
  {
    id: "sweep-ci-job-rerun",
    action: "REST POST one failed CI job's rerun endpoint",
    module: "src/lib/sweep.ts",
    symbol: "buildSweepEffects(...).requeueCheck",
    boundary: "gh-job-rerun",
    gate: "always",
    ledgerSteps: ["sweep.check_requeue.dispatched", "sweep.check_requeue.no_job_id", "sweep.check_requeue.error"],
    verb: "rmd drain (sweep check-requeue rung)",
    note: "W1-T1223: the JOB endpoint, deliberately never the RUN endpoint — re-running the run would re-spend every green sibling job.",
  },
  // ── src/lib/worker.ts ────────────────────────────────────────────────────────────────────
  {
    id: "worker-direct-merge-squash",
    action: "merge a PR directly (`gh pr merge --squash`)",
    module: "src/lib/worker.ts",
    symbol: "ghPrMergeSquash",
    boundary: "gh-pr-merge",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "node src/spike.ts (the WS-0 sandbox spike)",
    note: "The only caller today is the one-shot sandbox spike tool (craigoley/remudero-sandbox), never the live repo, and a human runs it deliberately.",
  },
  // ── src/lib/plan-task-move.ts ────────────────────────────────────────────────────────────
  {
    id: "push-plan-move-branch",
    action: "push one plan-move branch (plan-move-<id>-<epochMs> for one task, plan-move-batch-<epochMs> for a batch) holding one step's plan-record changes (copy, removal, rollback or restore) to the public or ops repository",
    module: "src/lib/plan-task-move.ts",
    symbol: "movePlanTask",
    boundary: "git-push",
    gate: "operator-verb",
    ledgerSteps: ["plan.move.step"],
    verb: "rmd move-task --apply",
    note: "W1-T13680: at most one push per run, after the plan-PR emitter's preflight allows the exact commit; never a run- branch and never a refs/rmd-id reservation. Without --apply nothing is written. W1-T13773: the daemon's move janitor runs the same verb, at most one step per tick and only after the mover's dry run.",
    callers: [PLAN_TASK_MOVE_JANITOR_CALLER],
  },
  {
    id: "open-plan-move-pr",
    action: "open the one plan pull request a move step needs, over GitHub's REST create",
    module: "src/lib/plan-task-move.ts",
    symbol: "movePlanTask (defaultCreatePull)",
    boundary: "gh-pr-create",
    gate: "operator-verb",
    ledgerSteps: ["plan.move.step"],
    verb: "rmd move-task --apply",
    note: "W1-T13680: no Remudero-Task line, so a merge credits no task as built; WAIT while any plan-move- pull request is open in either repository. W1-T13773: the daemon's move janitor runs the same verb, at most one step per tick and only after the mover's dry run.",
    callers: [PLAN_TASK_MOVE_JANITOR_CALLER],
  },
  // ── src/spike.ts ─────────────────────────────────────────────────────────────────────────
  {
    id: "open-sandbox-spike-pr",
    action: "open a PR against the WS-0 sandbox repo when the spawned worker's own REPORT carried no PR url",
    module: "src/spike.ts",
    symbol: "spike's PR-open fallback",
    boundary: "gh-pr-create",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "node src/spike.ts",
    note: "Targets craigoley/remudero-sandbox by a literal in this file, never the live repo. A human runs the spike, not the drain loop.",
  },
  // ── src/lib/feedback-landing.ts ──────────────────────────────────────────────────────────
  {
    id: "open-landing-pr",
    action: "open the PR that lands one plan/feedback/**.yaml file",
    module: "src/lib/feedback-landing.ts",
    symbol: "ensurePrOpen",
    boundary: "gh-pr-create",
    gate: "always",
    ledgerSteps: ["pr.opened"],
    verb: "rmd drain (feedback-landing sweep rung)",
    note: "Fires once per unlanded feedback id whose landing branch has diverged from main.",
  },
  {
    id: "arm-landing-pr-automerge",
    action: "arm `gh pr merge --auto --squash` on a just-opened feedback-landing PR",
    module: "src/lib/feedback-landing.ts",
    symbol: "landing PR auto-merge arm",
    boundary: "gh-pr-merge",
    gate: "ledger-verdict",
    ledgerSteps: ["automerge.armed"],
    verb: "rmd drain (feedback-landing sweep rung)",
    note: "Consults automergeHoldFromLedger before arming, and only in the call that creates the PR — never re-armed on a later poll.",
  },
  {
    id: "force-push-landing-branch",
    action: "force-push a bot-owned feedback-landing branch to a fresh commit",
    module: "src/lib/feedback-landing.ts",
    symbol: "finishLanding's force-push",
    boundary: "git-push",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd drain (feedback-landing sweep rung)",
    note: "Scoped to a branch the fleet alone owns (comment: force-push is safe here); no ledger step name confirmed by grep, reported as unmapped. W1-T17987: the task-files landing also returns its own branch to main, under a lease on the tip, when that tip is the head of a pull request closed unmerged, none is open on it, and it names an id a refusal gives back.",
  },
  // ── src/lib/hand-worktree.ts ─────────────────────────────────────────────────────────────
  {
    id: "hand-worktree-run-branch-push",
    action: "push a filed hand build's new run-<id>-<epochMs> branch to origin at its base sha, and delete it again when that claim is refused",
    module: "src/lib/hand-worktree.ts",
    symbol: "claimHandWorktree / undoHandWorktree",
    boundary: "git-push",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "rmd hand-worktree",
    note: "W1-T14307: an operator's hand build publishes its run branch the moment the worktree is cut, so the drain reads the task as in flight; --no-claim skips it. Both pushes run through the hardened leaf (hostWorktreeGit). The dispatch claim it also takes is dispatch-claim-ref-push's row. No dedicated ledger step.",
  },
  {
    id: "hand-ship-push",
    action: "publish the tested hand-ship commit with a fast-forward-only lease",
    module: "src/lib/git-push.ts",
    symbol: "pushHandShipCommit",
    boundary: "git-push",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "rmd hand-worktree ship",
    note: "The author receipt is judged before the branch tip is leased. The run records its evidence in the hand-ship state directory.",
  },
  {
    id: "hand-ship-open-pr",
    action: "open the hand-ship branch's pull request",
    module: "src/lib/github-transport.ts",
    symbol: "writeHandShipPullRequest",
    boundary: "gh-pr-create",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "rmd hand-worktree ship",
    note: "Opens after successful publication and reads the stored pull request back.",
  },
  {
    id: "hand-ship-amend-pr",
    action: "update the open pull request for the hand-ship branch",
    module: "src/lib/github-transport.ts",
    symbol: "writeHandShipPullRequest",
    boundary: "gh-pr-create",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "rmd hand-worktree ship",
    note: "Checks the Acceptance block before the mutation and again in the stored body.",
  },
  // ── src/lib/git-push.ts ──────────────────────────────────────────────────────────────────
  {
    id: "push-run-branch",
    action: "push one task run's own branch to origin",
    module: "src/lib/git-push.ts",
    symbol: "gitPushRunBranch",
    boundary: "git-push",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd run-task / rmd drain / rmd plan / rmd approve",
    note: "The single push helper that replaced nine longhand `git push` call sites; every task run's branch goes out through this.",
  },
  {
    id: "push-empty-commit-rebase",
    action: "force-with-lease push an empty commit to mint a fresh head sha without a real rebase",
    module: "src/lib/git-push.ts",
    symbol: "gitPushEmptyCommit",
    boundary: "git-push",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd run-task / rmd drain (fix-rung)",
    note: "Used where a rebase is unnecessary but a fresh head sha is required to invalidate a stale verdict.",
  },
  // ── src/lib/escalate.ts ──────────────────────────────────────────────────────────────────
  {
    id: "file-needs-human-issue",
    action: "file a `needs-human` GitHub issue",
    module: "src/lib/escalate.ts",
    symbol: "ghIssueGateway(...).create",
    boundary: "gh-issue-create",
    gate: "always",
    ledgerSteps: ["escalation.issue_opened"],
    verb: "rmd run-task / rmd drain (escalate())",
    note: "escalate()'s own dedup search (keyed on task/PR/class/cause) must find no matching OPEN issue first — see escalation.deduped.",
  },
  {
    id: "escalate-issue-close-comment",
    action: "close or comment on a `needs-human` issue once its cause resolves",
    module: "src/lib/escalate.ts",
    symbol: "ghIssueGateway(...).close / .comment (the reconciler)",
    boundary: "gh-issue-close",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd drain (escalation reconciler rung)",
    note: "Not wrapped by assertLiveWriteAllowed today, unlike the create half beside it — a real gap this row names rather than hides (design note v).",
  },
  // ── src/lib/review.ts ────────────────────────────────────────────────────────────────────
  {
    id: "post-review-status",
    action: "POST a commit status (`repos/.../statuses/<sha>`) recording a review verdict",
    module: "src/lib/review.ts",
    symbol: "postReviewStatusGuarded -> postReviewStatus",
    boundary: "gh-status-post",
    gate: "always",
    ledgerSteps: ["review.posted", "review.post_failed", "review.post_refused"],
    verb: "rmd review <pr>",
    note:
      "NOT wrapped by live-write-guard.ts's assertLiveWriteAllowed — the table names this gap rather than closing it " +
      "(design note v: no gate moves in this task). postReviewStatusGuarded is the only call path run-task.ts uses (its own doc).",
  },
  // ── src/lib/ci-escalation-judge.ts ───────────────────────────────────────────────────────
  {
    id: "post-ci-judge-status",
    action: "POST the always-success `remudero/ci-judge` commit status carrying suites a judge ADDS to a PR's CI selection",
    module: "src/lib/ci-escalation-judge.ts",
    symbol: "judgeCiEscalation -> productionCiJudgePorts(...).post",
    boundary: "gh-status-post",
    gate: "sweep-rung",
    ledgerSteps: ["ci_judge.judged"],
    verb: "rmd daemon (after each sweep)",
    note:
      "W1-T4407: off while state/CI_JUDGE_OFF exists; one post per PR head. Its state is always success, so it never " +
      "gates a merge, and its content can only widen what CI runs. NOT wrapped by assertLiveWriteAllowed.",
  },
  {
    id: "post-review-pr-comment",
    action: "submit a PR review with review evidence",
    module: "src/lib/review.ts",
    symbol: "execGhPrReview -> POST pulls/{number}/reviews (event=COMMENT)",
    boundary: "gh-pr-review",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd review <pr>",
    note: "Same live-write-guard gap as post-review-status. Refuses to submit when the body is byte-identical to the newest formal review.",
  },
  // ── src/lib/specialist-panel.ts ──────────────────────────────────────────────────────────
  {
    id: "specialist-panel-comment",
    action: "submit the specialist panel's review on a PR",
    module: "src/lib/specialist-panel.ts",
    symbol: "buildSpecialistCommentArgs -> gh pr review --comment",
    boundary: "gh-pr-review",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd run-task / rmd drain (specialist panel rung)",
    note: "Same live-write-guard gap as the review-comment rows above.",
  },
  // ── src/lib/auto-triage.ts ───────────────────────────────────────────────────────────────
  {
    id: "triage-claim-ref-push",
    action: "push/release a `refs/...` claim ref that locks one feedback id to this worker",
    module: "src/lib/auto-triage.ts",
    symbol: "triage claim/release ref push",
    boundary: "git-push",
    gate: "always",
    ledgerSteps: ["triage.claim", "triage.claim_released"],
    verb: "rmd triage / rmd drain",
    note: "An internal coordination ref, not repo content — also not wrapped by assertLiveWriteAllowed; a gap this row names.",
  },
  // ── src/lib/dispatch-claim.ts ────────────────────────────────────────────────────────────
  {
    id: "dispatch-claim-ref-push",
    action: "push/release/repair a `refs/...` claim ref that locks one task id (or PR repair) to this worker",
    module: "src/lib/dispatch-claim.ts",
    symbol: "dispatch claim/release/repair ref push",
    boundary: "git-push",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd run-task / rmd drain",
    note: "Same shape and same live-write-guard gap as the triage claim ref above.",
  },
  // ── src/lib/fleet-control.ts ─────────────────────────────────────────────────────────────
  {
    id: "fleet-pause-ref-push",
    action: "push/release the shared `refs/...` pause ref that halts (or resumes) the whole fleet",
    module: "src/lib/fleet-control.ts",
    symbol: "sharedPauseRef push/release",
    boundary: "git-push",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "rmd pause / rmd resume",
    note: "The one write in this table an operator issues directly, not the drain loop — a durable, explicit halt.",
  },
  // ── src/lib/recovery-refs.ts ─────────────────────────────────────────────────────────────
  {
    id: "recovery-ref-push",
    action: "publish a host's preserved `refs/rmd-recovery/*` commits to origin create-only, and delete one whose record was escalated, restored and landed on main",
    module: "src/lib/recovery-refs.ts",
    symbol: "publishRecoveryRefs / applyRecoveryRetention",
    boundary: "git-push",
    gate: "sweep-rung",
    ledgerSteps: ["recovery_refs.published", "recovery_refs.conflict", "recovery_refs.publish_failed", "recovery_refs.pruned"],
    verb: "rmd daemon (the live-edit ladder pass beside the freshness read)",
    note: "Create-only (an empty --force-with-lease): a ref origin already holds at another commit is never moved. Each push passes assertClaimRefPushAllowedAsync.",
  },
  // ── src/lib/task-id-reservation.ts ───────────────────────────────────────────────────────
  {
    id: "task-id-reservation-ref-push",
    action: "atomically claim a W1-T<n> id by pushing `refs/rmd-id/<id>`",
    module: "src/lib/task-id-reservation.ts",
    symbol: "reservation ref push",
    boundary: "git-push",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd next-task-id --reserve / rmd run-task / rmd drain",
    note: "W1-T1055: the push IS the claim, so two concurrent minters cannot leave holding the same number.",
  },
  // ── src/lib/task-id-release.ts ───────────────────────────────────────────────────────────
  {
    id: "task-id-reservation-ref-release",
    action: "delete a `refs/rmd-id/<id>` reservation this run pushed and never filed",
    module: "src/lib/task-id-release.ts",
    symbol: "releaseTaskIdReservation",
    boundary: "git-push",
    gate: "always",
    ledgerSteps: ["task_id.reservation_releasing", "task_id.reservation_released", "task_id.reservation_release_skipped"],
    verb: "garden filings, rmd triage, rmd plan, rmd approve",
    note: "Leased on the sha the run pushed (--force-with-lease=<ref>:<sha>), so another writer's claim is never deleted. W1-T17987: an id a task file names keeps its ref, and the releasing row is written before the push. Each push passes assertClaimRefPushAllowed.",
  },
  // ── src/lib/branch-reaper.ts ─────────────────────────────────────────────────────────────
  {
    id: "prune-deletable-branches",
    action: "delete every branch in an already-classified manifest via `git push origin --delete`",
    module: "src/lib/branch-reaper.ts",
    symbol: "the prune's `git push origin --delete` chunk loop (the reap-branches executing half)",
    boundary: "git-push",
    gate: "sweep-rung",
    ledgerSteps: ["branch_reap.pruned"],
    verb: "rmd sweep / daemon full-sweep rung / rmd reap-branches --prune",
    note:
      "W1-T3020 plus the automatic branch-sweep follow-up: the CLI and daemon use the same manifest " +
      "classifier, active-head reread and SHA-preserving chunk pruner. The full-sweep cadence is " +
      "throttled by a branch-set fingerprint and six-hour bound; the light in-flight pass cannot reach it.",
  },
  {
    id: "archive-stale-held-branches",
    action: "archive a stale held run branch's tip under refs/rmd-recovery/reaped/ and delete the branch, in one atomic leased push",
    module: "src/lib/branch-reaper.ts",
    symbol: "archiveStaleHoldsSteps",
    boundary: "git-push",
    gate: "policy",
    policyField: "sweep.armStaleBranchArchive",
    ledgerSteps: ["branch_reap.hygiene_archived"],
    verb: "daemon full-sweep rung (prune pass) / rmd reap-branches --archive-stale",
    note:
      "Operator ruling 2026-11-01 (\"Build act mode, flag off\"): default off, so the lane ledgers only " +
      "branch_reap.hygiene_shadow. Armed, at most 25 per pass; --force-with-lease on the planned sha refuses a " +
      "moved branch, --atomic lands archive and delete together, and the archive ref restores it.",
  },
  // ── src/lib/gardener.ts ──────────────────────────────────────────────────────────────────
  {
    id: "garden-close-released-decision-pr",
    action: "close a garden's own decision PR once the pass releases it unjudged past its backstop",
    module: "src/lib/gardener.ts",
    symbol: "gardenClosePr (decision-backstop release)",
    boundary: "gh-pr-close",
    gate: "always",
    ledgerSteps: [],
    verb: "rmd daemon (every registered garden, `rmd garden run <name>`)",
    note:
      "Fires only on the pending PR a garden itself opened and holds, only when it is still open and bot-authored, " +
      "and never while a non-bot review or review comment exists. Closing preserves the branch, so it is reversible.",
  },
  // ── src/lib/machine-filing-judge.ts ──────────────────────────────────────────────────────
  {
    id: "machine-judge-withdraw-stale-pr",
    action: "close the machine-filing judge's own open plan PR once origin/main has invalidated a ruling pin it lands",
    module: "src/lib/machine-filing-judge.ts",
    symbol: "runMachineFilingJudge (pending-PR stale-pin withdrawal)",
    boundary: "gh-pr-close",
    gate: "always",
    ledgerSteps: ["machine_judge.withdrawn"],
    verb: "rmd daemon (machine-judge garden, `rmd garden run machine-judge`)",
    note:
      "W1-T5317: fires only on a judge PR the judge itself opened and still holds as pending, and only when a record's " +
      "pin on origin/main no longer matches the ruled or source pin; the records are judged again, never declined.",
  },
  // ── src/lib/onboard/synthesize.ts ────────────────────────────────────────────────────────
  {
    id: "onboard-pr",
    action: "open exactly one PR (never a draft) proposing onboarding output against a target repo",
    module: "src/lib/onboard/synthesize.ts",
    symbol: "onboarding drafter (branch + push + `gh pr create`)",
    boundary: "gh-pr-create",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "rmd onboard",
    note: "Standing rule 15: exactly one branch, one commit, one unarmed PR — a human runs `rmd onboard` deliberately.",
  },
  // ── src/lib/sre-runbooks.ts ──────────────────────────────────────────────────────────────
  {
    id: "sre-rerun-failed-ci-job",
    action: "re-run one failed CI job (never the whole run) on a PR whose red passes on main",
    module: "src/lib/sre-runbooks.ts",
    symbol: "daemonSreRunbookHost(...).rerunJob (the rerun-failed-ci-once runbook)",
    boundary: "gh-job-rerun",
    gate: "ledger-verdict",
    ledgerSteps: ["sre.runbook"],
    verb: "rmd daemon (the SRE lane, RMD_SRE_LANE=1)",
    note:
      "W1-T4386: fires only after its precheck holds, at most once per PR head sha, and only on a live governor " +
      "verdict — the daemon holds every runbook in shadow until W1-T4390's governor lands.",
  },
  // ── src/lib/play-reports.ts ──────────────────────────────────────────────────────────────
  {
    id: "play-report-start-play",
    action: "start the product repository's own play workflow on its default branch",
    module: "src/lib/play-reports.ts",
    symbol: "playReportIntake (PlayReportsOptions.startPlay)",
    boundary: "gh-workflow-dispatch",
    gate: "always",
    ledgerSteps: ["play_report.play_started"],
    verb: "rmd daemon (the play report tick)",
    note:
      "W1-T18667: fires only when a look is due and the newest play was already looked at. The workflow file is a constant " +
      "and the ref is always main; it changes no code, pull request or status.",
  },
  // ── src/lib/head-rehome.ts ───────────────────────────────────────────────────────────────
  {
    id: "head-identity-trailer-commit",
    action: "push one empty commit carrying a Remudero-Task trailer onto a head-identity-red PR's own branch",
    module: "src/lib/head-rehome.ts",
    symbol: "createHeadRehomePorts(...).appendIdentityCommit",
    boundary: "git-push",
    gate: "sweep-rung",
    ledgerSteps: ["pr.identity_trailer.started", "pr.identity_trailered", "pr.identity_trailer.refused"],
    verb: "rmd drain (sweep head-identity trailer rung)",
    note:
      "W1-T9055: fires only when head-identity-gate is the PR's sole red with checks finished, on a quiet, same-repository " +
      "head; the commit reuses the observed tree with that head as its parent and fast-forwards the ref (force=false) only " +
      "while it still equals the observed sha. Replaces W1-T7448's replacement-PR and close-original rows.",
  },
  // ── src/lib/panel-actions.ts ─────────────────────────────────────────────────────────────
  {
    id: "issue-close-panel-action",
    action: "close a GitHub issue from a console panel action",
    module: "src/lib/panel-actions.ts",
    symbol: "ghIssueCloser().close",
    boundary: "gh-issue-close",
    gate: "operator-verb",
    ledgerSteps: [],
    verb: "console panel action route (an operator click, MASTER-PLAN §12)",
    note: "Mirrors escalate.ts's ghIssueGateway shape; fired only by an authenticated console action, never the drain loop.",
  },
] as const;

/** Every `AUTHORITY_TABLE.id` — asserted unique by `test/authority-table.test.ts`. */
export function authorityTableIds(): string[] {
  return AUTHORITY_TABLE.map((r) => r.id);
}

/** Every distinct `module` value the table documents — the ratchet's join key. */
export function authorityTableModules(): Set<string> {
  return new Set(AUTHORITY_TABLE.map((r) => r.module));
}

// ── W1-T7754: what a feedback entry's lineage may authorize ─────────────────────────────────

/**
 * The rows above are outward writes. Turning a feedback entry into a task or ruling with no
 * operator present (the auto-triage rung) is an authority too, and a machine risk judgment of
 * the TEXT does not prove the INPUT was admitted. So the entry's recorded lineage is read first.
 * Unknown or external lineage is evidence for owner attention: the entry stays in the inbox and
 * the operator's hand route (`rmd triage <id>`) still serves it. It never supplies autonomous
 * authority. A trusted summarizer that relayed the item is not its contributor; only the
 * `contribution` the capture recorded counts.
 *
 * Legacy entries reconcile one at a time. Only an origin naming an outside contribution surface
 * (`issue`, `issue#<n>`, `comment#...`) with no recorded contribution is unresolved. Operator
 * capture (`cli`/`ui`) and the fleet's own sensors (`alert#`, `repair#`, `incident#`, ...) stay
 * usable exactly as before, so historical trusted feedback is never quarantined wholesale.
 */
export interface FeedbackLineageAuthority {
  autonomous: boolean;
  basis: "admitted-contribution" | "legacy-internal" | "external-contribution" | "unresolved-origin";
  reason: string;
}

const OUTSIDE_FEEDBACK_ORIGIN = /^(issue|comment)(#|$)/;

/** PURE. Reads a parsed `plan/feedback/<id>.yaml` record; never trusts a shape it did not check. */
export function feedbackLineageAuthority(entry: unknown, context: FeedbackAdmissionContext = {}): FeedbackLineageAuthority {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return { autonomous: false, basis: "unresolved-origin", reason: "unreadable-entry" };
  }
  const record = entry as Record<string, unknown>;
  const contribution = record.contribution;
  if (contribution !== undefined && contribution !== null) {
    const unresolved = (reason: string): FeedbackLineageAuthority => ({ autonomous: false, basis: "unresolved-origin", reason });
    if (context.mode !== "shadow" || !context.policy) return unresolved("no-admission-policy");
    const subject = typeof contribution === "object" && !Array.isArray(contribution)
      ? (contribution as Record<string, unknown>).subject as FeedbackAdmissionSubject | undefined : undefined;
    if (!subject || typeof subject !== "object" || !context.currentSubject) return unresolved("origin-recheck-unavailable");
    try {
      if (feedbackSubjectBinding(subject) !== feedbackSubjectBinding(context.currentSubject)) return unresolved("source-revision-changed");
    } catch { return { autonomous: false, basis: "unresolved-origin", reason: "lineage-unreadable" }; }
    const decided = classifyContribution(context.currentSubject, "feedback", context.policy, context.memberships ?? [], context.nowMs ?? systemClock.now());
    return { autonomous: decided.outcome === "trusted", reason: decided.reason,
      basis: decided.outcome === "trusted" ? "admitted-contribution" : decided.outcome === "confirmed-external" ? "external-contribution" : "unresolved-origin" };
  }
  const origin = typeof record.origin === "string" ? record.origin : "";
  if (OUTSIDE_FEEDBACK_ORIGIN.test(origin)) return { autonomous: false, basis: "unresolved-origin", reason: "legacy-origin-unresolved" };
  return { autonomous: true, basis: "legacy-internal", reason: origin ? `legacy-${origin.split("#")[0]}` : "legacy-unlabelled" };
}

/** Observation only. An absent policy or failed observer cannot change existing effects. */
export function observeFeedbackAdmission(entry: unknown, context: FeedbackAdmissionContext | undefined, action: string): void {
  if (context?.mode !== "shadow" || !context.policy) return;
  const authority = feedbackLineageAuthority(entry, context);
  try {
    context.record?.("feedback_admission.shadow", { mode: "shadow", action, would_deny: !authority.autonomous,
      basis: authority.basis, reason: authority.reason, policy_version: context.policy.version });
  } catch { /* Diagnostic failure is not effect authority or a global trusted-flow hold. */ }
}

function getPolicyValue(policy: Policy | undefined, path: string): unknown {
  if (!policy) return undefined;
  let cur: unknown = policy.values;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export type AuthorityLastFired = { status: "measured"; ts: string } | { status: "never" } | { status: "unmapped" };

export interface AuthorityReportRow extends AuthorityRow {
  policyValue: unknown;
  pin: string | undefined;
  lastFired: AuthorityLastFired;
}

export type AuthorityReport =
  | { status: "measured"; rows: AuthorityReportRow[] }
  | { status: "refused"; reason: string; rows: AuthorityReportRow[] };

/**
 * One regex covering every `ledgerSteps` entry the table declares — the pattern
 * `authorityCommand` hands `resolveLedgerUnion` so the union read stays scoped to lines this
 * report can actually use, rather than pulling the whole corpus into memory unfiltered.
 */
export function authorityLedgerPattern(): RegExp {
  const steps = new Set<string>();
  for (const row of AUTHORITY_TABLE) for (const step of row.ledgerSteps) steps.add(step);
  const escaped = [...steps].sort().map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // No declared steps (every row unmapped) would build `"step":"(?:)"`, which matches every
  // line's empty alternative — refuse the empty-alternation shape explicitly instead.
  return escaped.length === 0 ? /"step":"(?!)"/ : new RegExp(`"step":"(?:${escaped.join("|")})"`);
}

function lastFiredFor(row: AuthorityRow, lines: readonly string[]): AuthorityLastFired {
  if (row.ledgerSteps.length === 0) return { status: "unmapped" };
  const steps = new Set(row.ledgerSteps);
  let latest: string | undefined;
  for (const raw of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue; // a corrupt/partial line is neither evidence of firing nor of not firing
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const step = (parsed as Record<string, unknown>).step;
    const ts = (parsed as Record<string, unknown>).ts;
    if (typeof step !== "string" || !steps.has(step)) continue;
    if (typeof ts !== "string") continue;
    if (latest === undefined || ts > latest) latest = ts;
  }
  return latest === undefined ? { status: "never" } : { status: "measured", ts: latest };
}

export interface BuildAuthorityReportOpts {
  /** Absent when policy.yaml could not be loaded — every policy-gated row's `policyValue` reads `undefined`. */
  policy?: Policy;
  /** `AUTHORITY_TABLE.id` -> ratification pin text (W1-T2694's file, if it carries one for this id). */
  pins?: Record<string, string>;
  /** Already-resolved ledger union (see {@link authorityLedgerPattern}); this function does no I/O of its own. */
  ledger: LedgerUnionResult;
}

/**
 * Join `AUTHORITY_TABLE` to `policy`'s values, `pins`, and the ledger union's last-fired line per
 * row. REFUSES (design note i) rather than blanking every row's `lastFired` when the ledger union
 * itself could not be read — `ledger.ok === false` means an archive went unread or none exist,
 * and a per-row "never fired" printed from that state would be indistinguishable from a row that
 * genuinely never fired, which is exactly the false-confidence shape this task exists to remove
 * (same posture as lib/autonomy.ts's `"unmeasured"` and lib/ledger-grep.ts's own `ok` field).
 */
export function buildAuthorityReport(opts: BuildAuthorityReportOpts): AuthorityReport {
  const { policy, pins = {}, ledger } = opts;
  if (!ledger.ok) {
    return {
      status: "refused",
      reason:
        `ledger union unreadable under ${ledger.stateDir} ` +
        `(archiveCount=${ledger.archiveCount}, unread=${JSON.stringify(ledger.unread)})`,
      rows: [],
    };
  }
  const rows: AuthorityReportRow[] = AUTHORITY_TABLE.map((row) => ({
    ...row,
    policyValue: row.policyField === undefined ? undefined : getPolicyValue(policy, row.policyField),
    pin: pins[row.id],
    lastFired: lastFiredFor(row, ledger.matches),
  }));
  return { status: "measured", rows };
}

/** Repo root, resolved from this module's own location — mirrors policy.ts's `installPolicyPath`. */
function installRepoRoot(): string {
  return join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
}

/**
 * `plan/ratifications.yaml` (W1-T2694), read as a flat `id -> pin text` map. That file does not
 * exist yet at this task's own HEAD (W1-T2694 is still queued) — absence, unreadable YAML, or a
 * non-object top level all degrade to `{}`, never a throw, so this report works today and picks
 * up pins the moment that file ships, with no further change here (design note i: "if any").
 */
export function loadRatificationPins(root: string = installRepoRoot()): Record<string, string> {
  const path = join(root, "plan", "ratifications.yaml");
  try {
    if (!existsSync(path)) return {};
    const raw: unknown = parseYaml(readFileSync(path, "utf8"));
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [id, pin] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof pin === "string") out[id] = pin;
    }
    return out;
  } catch {
    // Unreadable path, invalid YAML, or a read racing a concurrent write all degrade to "no pins
    // known yet" — the same posture as an absent file (W1-T2694's file may not exist at all).
    return {};
  }
}

function renderLastFired(lf: AuthorityLastFired): string {
  if (lf.status === "measured") return lf.ts;
  if (lf.status === "never") return "never";
  return "unmapped";
}

/** The human-readable render `rmd authority` prints without `--json`. */
export function renderAuthorityReport(report: AuthorityReport): string {
  if (report.status === "refused") {
    return `rmd authority: REFUSED — ${report.reason}`;
  }
  const lines = [
    "action                                    gate            boundary              policy-value  pin      last-fired",
  ];
  for (const row of report.rows) {
    const policyValue = row.policyValue === undefined ? "-" : JSON.stringify(row.policyValue);
    lines.push(
      [
        row.id.padEnd(42),
        row.gate.padEnd(15),
        row.boundary.padEnd(21),
        policyValue.padEnd(13),
        (row.pin ?? "-").padEnd(8),
        renderLastFired(row.lastFired),
      ].join(" "),
    );
    // W1-T13773: one indented line per child-process caller, with its own gate and switch.
    for (const caller of row.callers ?? []) {
      const sw = caller.hostSwitch === undefined ? "" : ` switch ${caller.hostSwitch};`;
      lines.push(`  + caller ${caller.verb}: gate ${caller.gate};${sw} ${caller.module} ${caller.symbol}`);
    }
  }
  return lines.join("\n");
}
