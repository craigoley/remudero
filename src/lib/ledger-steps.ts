/**
 * lib/ledger-steps.ts — THE DECODER for `LedgerLine.step` (W1-T2764).
 *
 * THE ASYMMETRY THIS CLOSES. Every other closed vocabulary in this repo is refused by code:
 * `validateEscalationOptionKind`, `parseOrigin`, `resolveWipeTestFactor`, `resolveProducerIdentity`
 * (whose `PRODUCER_IDENTITIES` even carries its own `displayName`). `LedgerLine.step` (ledger.ts) is
 * none of these — a free string, written ad hoc across ~180 files, with no registry and no meaning
 * beside it. `DECISION_RELEVANT_LEDGER_STEPS`/`RENDER_RELEVANT_LEDGER_STEPS` (ledger.ts) SELECT from
 * that open universe for retention or rendering; neither DEFINES a step's meaning.
 *
 * WHY THIS MATTERS (learnings#ledger-step-name-is-a-claim-not-evidence). `armAutoMerge` returns one
 * of many outcomes and never throws; several arm nothing at all, yet `runTask` logged
 * `"automerge.armed"` UNCONDITIONALLY on every one of them — 176 ledger rows, 135 of them blind
 * (no `head_sha`), because a step's NAME was read as a claim about what happened rather than as one
 * string among several a writer can log. A step name with its writer's real outcome set beside it —
 * this module's whole job — makes that row legible as what it actually is.
 *
 * A DECODER, NEVER A RENAME. DECISIONS.md (2026-08-15): "Ledger step names, function names and
 * file paths are [[not free to change]]. Those are query keys: renaming one breaks every historical
 * question anyone can ask of the record." Every step below keeps its literal exactly as logged;
 * this registry only adds the plain-language meaning, its writer(s) and their real outcome set
 * beside it. Nothing here renames, relocates or removes a single logged literal.
 */

/**
 * SEEDED, NOT EXHAUSTIVE. `scripts/ledger-steps-check.mjs` (the ratchet) finds roughly five hundred
 * distinct step literals under `src/`; this registry seeds the ones read closely enough to state a
 * writer and an honest outcome set for, starting with the `automerge.*` family the learning above
 * names. Every literal this registry does not yet cover is exempted by
 * `scripts/ledger-steps-baseline.json` with a written, shrink-only reason (the
 * `task-id-existence-check.mjs` shape) — moving a literal OUT of that baseline and INTO
 * {@link LEDGER_STEPS} is the intended way this registry grows; nothing here regresses that.
 *
 * THE ONE SEAM. {@link meaningOfStep} is read by `rmd ledger-grep` (run-task.ts's
 * `ledgerGrepCommand`) to print a registered row's meaning beside a matched line; a step this
 * registry does not (yet) cover prints unchanged, exactly as before this task.
 */

/** One row of the registry. Every field is DESCRIPTIVE of an existing step; none of it is read
 *  back into a write path, so adding, correcting or removing a row changes no runtime behaviour. */
export interface LedgerStepRow {
  /** The exact literal `LedgerLine.step` carries — never renamed (DECISIONS.md, 2026-08-15). */
  readonly step: string;
  /** What this row means, in the operator-message register: what a reader should understand
   *  actually happened, not a restatement of the literal itself. Where a step is logged under
   *  more than one condition (or by more than one writer) that disagree, this says so plainly —
   *  see the `automerge.armed` row for the case the learning above names. */
  readonly meaning: string;
  /** The exported (or otherwise named) symbol(s) that actually perform the `log(...)`/
   *  `ctx.log(...)` call for this exact step literal, verified to exist by
   *  `test/every-ledger-step-has-a-meaning.test.ts` via a live grep of `src/` — a renamed writer
   *  cannot leave a stale claim standing here undetected. More than one entry means more than one
   *  call site genuinely logs this literal; see `meaning` for whether they agree. */
  readonly writer: readonly string[];
  /** Every distinct value (or condition) under which `writer` logs THIS step — so a step logged
   *  unconditionally, across every outcome its writer can produce, reads as unconditional rather
   *  than as a claim about one specific outcome. Never a restatement of a TypeScript union it
   *  happens to share a name with; derived by reading the writer's own branching. */
  readonly outcomes: readonly string[];
  /** The dotted prefix before the step's last segment — how the generated page
   *  (docs/ledger-steps.md) groups rows. Derived from `step`, never hand-maintained; see
   *  {@link stepFamily}. */
  readonly family: string;
}

/** The dotted prefix before a step's last segment (`"automerge.armed"` -> `"automerge"`), or the
 *  whole step when it carries no dot (never happens for a real step, but this must still return
 *  something rather than throw on a malformed one). Exported so the generator and this module's
 *  own test derive `family` the SAME way {@link LEDGER_STEPS} does, rather than a second copy. */
export function stepFamily(step: string): string {
  const idx = step.lastIndexOf(".");
  return idx === -1 ? step : step.slice(0, idx);
}

/** A registry row before `family` is derived — {@link LEDGER_STEPS}' own input, so `family` can
 *  never drift from `step` by hand-edit (there is nowhere to hand-edit it). */
type SeedRow = Omit<LedgerStepRow, "family">;

// ── W1-T2764: seeded from the automerge.* family learnings#ledger-step-name-is-a-claim-not-
// evidence names directly, plus one contrasting exhibit (panel.risk_override_recorded) where the
// step genuinely IS unconditional and single-meaning — read from `src/run-task.ts`,
// `src/lib/review.ts`, `src/lib/sweep.ts` and `src/lib/panel-actions.ts` at 2026-09-07.
const SEED_ROWS: readonly SeedRow[] = [
  {
    step: "efficiency.sample",
    meaning: "One source's measured waste minutes for the closed hour and the ledger steps used to price it.",
    writer: ["measurePass"],
    outcomes: ["recorded"],
  },
  {
    step: "efficiency.filed",
    meaning: "The machine filing accepted a plan shard for a source whose waste stayed above its fitted history.",
    writer: ["measurePass"],
    outcomes: ["filed"],
  },
  {
    step: "efficiency.declined",
    meaning: "The efficiency pass observed its off switch, could not obtain reliable inputs or land its proposal, or found a task carrying the source origin.",
    writer: ["measurePass", "runEfficiencyGardener"],
    outcomes: ["off", "unavailable", "duplicate"],
  },
  {
    step: "memory_waste.day",
    meaning: "One ended day's median memory per process kind and part, its load, and the day's low points of free host memory.",
    writer: ["pass"],
    outcomes: ["recorded"],
  },
  {
    step: "memory_waste.found",
    meaning: "What the loop files for the newest ended day (or would file, while it only records), what it holds back and why, whose earlier days no longer compare, and the parts that cost the host most.",
    writer: ["pass"],
    outcomes: ["recorded"],
  },
  {
    step: "memory_waste.filed",
    meaning: "The machine filing accepted a task for the part that grew, or for the part that costs the host most.",
    writer: ["pass"],
    outcomes: ["filed"],
  },
  {
    step: "memory_waste.checked",
    meaning: "What became of a filed task's part on the first comparable day of new code: saved, accepted, withdrawn, not landed, no saving or unmeasured.",
    writer: ["pass"],
    outcomes: ["settled"],
  },
  {
    step: "memory_waste.raised",
    meaning: "Two tasks brought no saving on one part, so it went to the operator and is not filed a third time.",
    writer: ["pass"],
    outcomes: ["escalated"],
  },
  {
    step: "memory_waste.declined",
    meaning: "The memory pass found the off switch, could not read the whole ledger, or could not land its filing.",
    writer: ["pass", "runMemoryWaste"],
    outcomes: ["off", "unavailable"],
  },
  {
    step: "script_waste.day",
    meaning: "One ended day's builds: how many started and merged, their tool calls, and the fixed commands that the most of them ran.",
    writer: ["readAndRule"],
    outcomes: ["recorded"],
  },
  {
    step: "script_waste.found",
    meaning: "The commands that enough of the week's merged builds ran together, with their calls and tokens, or why none is offered.",
    writer: ["readAndRule"],
    outcomes: ["recorded"],
  },
  {
    step: "script_waste.filed",
    meaning: "The machine filing accepted a task to replace the commands that builds repeat.",
    writer: ["readAndRule"],
    outcomes: ["filed"],
  },
  {
    step: "script_waste.checked",
    meaning: "What became of a filed task: saved, no saving, withdrawn, not landed or unmeasured, with the calls and tokens a build in the week before and after.",
    writer: ["readAndRule"],
    outcomes: ["settled"],
  },
  {
    step: "script_waste.raised",
    meaning: "Two tasks saved nothing on the same commands, so they went to the operator and are not filed a third time.",
    writer: ["readAndRule"],
    outcomes: ["escalated"],
  },
  {
    step: "script_waste.declined",
    meaning: "The script pass found the off switch, could not read the whole ledger, or could not land its filing.",
    writer: ["readAndRule", "runScriptWaste"],
    outcomes: ["off", "unavailable"],
  },
  {
    step: "cpu_waste.day",
    meaning: "One ended day's CPU per run, pass or hour of each kind of work, by source file or program, and how many run children started.",
    writer: ["pass"],
    outcomes: ["recorded"],
  },
  {
    step: "cpu_waste.found",
    meaning: "What the CPU loop would file for the newest ended day: a part that got dearer, work that runs more often, or the costliest part; what is under way already, what rose and is no finding, and whose earlier days no longer compare.",
    writer: ["pass"],
    outcomes: ["recorded"],
  },
  {
    step: "cpu_waste.declined",
    meaning: "The CPU pass could not read the whole ledger or a history, or another pass was running.",
    writer: ["pass", "runCpuWaste"],
    outcomes: ["unavailable"],
  },
  {
    step: "inbox.draft_cache_missing",
    meaning: "The daemon skipped a proposal because its current input already has a lint-clean draft receipt, and the cache has no draft for that input. Recorded once per proposal and input.",
    writer: ["buildInboxDraftHook"],
    outcomes: ["clean input skipped with no matching cached draft"],
  },
  {
    step: "inbox.draft_history_partial",
    meaning: "Some of the inbox draft history could not be read or the receipt index could not be updated. Readable receipts stay usable and completion publication continues.",
    writer: ["buildInboxDraftHook", "retainDraftReceipts"],
    outcomes: ["ledger path unreadable", "receipt index unavailable"],
  },
  {
    step: "judge_shadow.compared",
    meaning: "After the risk judge or the decision summary answered, the same prompt went once to a cash model in shadow and a reply came back. The row holds the role, both models and the cost of each call. A risk judge row also holds both answers and whether they agree; a decision summary row holds whether the reply parses and no agreement. W1-T12417: every fixed-option judge (risk, ci, fix-progress, verify-human, refresh-value, quiet-worker watchdog, head-rehome, typed judgment) writes it under its own role when its shadow is named; a decision-model shadow adds the distribution, the latency and model_surface decisions. Nothing acts on the row except the summary the config gardener reads.",
    writer: ["shadowJudgeCall"],
    outcomes: ["agreement true", "agreement false", "parses true", "parses false"],
  },
  {
    step: "judge_shadow.skipped",
    meaning: "The cash shadow of a risk judge or decision summary answer gave nothing to compare: the daily cash cap or a capacity limit refused it before any request (the row has a refusal), or the call failed, timed out or gave no usable answer. W1-T12417: a decision-model shadow also writes it for an unavailable candidate, a 429, a rejected answer and an abstention (the row has abstained, including below-threshold). The row holds the reason. The role's own answer is unchanged.",
    writer: ["shadowJudgeCall"],
    outcomes: ["refusal budget", "refusal capacity", "failed", "unparseable", "unavailable", "rate limited", "rejected", "abstained"],
  },
  {
    step: "git.dangling_ref_repaired",
    meaning: "A fetch through the git leaf or the fetch retry failed because a tracking ref named an object the clone lacks. The fetch refetched that one branch, or removed the tracking ref of a branch the remote no longer has (only while it still held the missing id), and then ran the fetch once more. One row per ref, with the clone, the ref, how and the milliseconds the repair took.",
    writer: ["danglingRefRepairPlan"],
    outcomes: ["refetched", "removed"],
  },
  {
    step: "git.dangling_ref_unrepaired",
    meaning: "A fetch failed on a ref that names a missing object, and this ref was not repaired, so the fetch was not run again. A local branch, a tag or any ref outside refs/remotes is only reported. Other reasons: the refetch, the removal or the listing failed or passed its time limit, more than 16 tracking refs dangled (the row carries the count), or no ref with a missing object was found.",
    writer: ["danglingRefRepairPlan"],
    outcomes: ["not_a_tracking_ref", "repair_failed", "over_the_bound", "no_dangling_ref"],
  },
  {
    step: "sweep_light.views_fallback",
    meaning: "A light pass could not use a fresh open-PR list: the read failed, was rate-limited or had not settled after 60 s. With a last good list younger than its age limit, the pass decides from that list, reads each head again at act time and stands a moved or unreadable head down. With no such list, the pass decides nothing, as before.",
    writer: ["createLightPassOpenPrList"],
    outcomes: ["rate_limited", "read_failed", "slow_read", "no_snapshot", "snapshot_too_old"],
  },
  {
    step: "routing.experiment.result",
    meaning: "A daily intention-to-treat routing experiment result, with separate pipeline metrics, task-cluster bootstrap intervals, the decision rule and sample requirement. Missing outcomes remain counted. Terminal measurements are preserved; the result changes no routing. noise_floor quotes the newest routing.aa.result difference of each measure and the row it came from; a winner whose deciding difference is inside that floor is withheld and named there.",
    writer: ["recordRoutingExperimentResults"],
    outcomes: ["running", "concluded", "underpowered"],
  },
  {
    step: "routing.aa.result",
    meaning: "The weekly noise floor: the tasks of the model and effort with the most tasks, split into two labels by a hash of the week and the task, and compared on the measures of the experiment results. Each measure has the difference between the labels, its task-bootstrap interval and its number of tasks. Both labels are the same model, so the difference is what chance and the pipeline produce. Read from the ledger alone; a week with nothing to compare writes no row.",
    writer: ["recordAaNoiseFloor"],
    outcomes: ["recorded"],
  },
  {
    step: "model_trial.result",
    meaning: "The daily result of a registered trial of one Claude model against another: per arm the assigned, settled, successful and pending tasks, refusals, served-model mismatches and cost, and the difference in success rate with bounds that hold at every daily check. stage is safety (an even split) or holdout (the candidate is the default and the baseline keeps a random share); default_arm is the model the capability should lead with. A decided result (concluded, stopped-harm or underpowered) is written again unchanged on later days, and a winner takes every later build and fix spawn the trial covers.",
    writer: ["recordModelTrialResults"],
    outcomes: ["running", "concluded", "stopped-harm", "underpowered"],
  },
  {
    step: "model_trial.review_pair",
    meaning: "paired: after a live review posted at a head, both models of a registered trial reviewed that head as shadows that published nothing; the row names the trial, the live verdict and its criteria, the order, and each model's verdict, criteria, cost and attempt id (a null verdict carries its reason), and waited_ms, how long the pair waited in all. waiting: the pair waits because a green pull request waits for its review; written once, when its first wait starts, so one without a later row was lost to a restart. skipped: Claude's measured subscription headroom did not admit the reviews. unread: the registration or the ledger could not be read. The trial's daily result scores the paired rows once the pull request's later history is known.",
    writer: ["pairTrialReviews", "reviewTrialHook"],
    outcomes: ["paired", "waiting", "skipped", "unread"],
  },
  {
    step: "model_trial.build_pair",
    meaning: "Both models of a registered trial built one newly dispatched task in sealed copies that are never pushed, reviewed or merged. The row names the trial, the task, the order, and per model the grade by the task's own proofs (pass, fail or unmeasurable, with its reason), the served model, cost and minutes. The trial's daily result scores the pairs; the task's normal build reads nothing from them. skipped: no copy was scored; kind says why (repeat: the task already has its pair; seal: the copies could not see what it needs; quota or memory: no room, with the measured figures; fault: an error) and reason says it in words.",
    writer: ["runTrialBuildPair"],
    outcomes: ["paired", "skipped"],
  },
  {
    step: "model_holdout.pass",
    meaning: "One automated retro's pass that found a trial candidate with no result on the fixed list of past tasks. progressed: one pair was stored or the result was written. not-run: reason says why (for example list-unreadable, ledger-unreadable, too-few-eligible-tasks, codex-attempt-not-sealed, quota, memory, restart or fault). done is the stored pairs and starts the pair starts used. A record only.",
    writer: ["runModelHoldout"],
    outcomes: ["progressed", "not-run"],
  },
  {
    step: "model_holdout.result",
    meaning: "The one result of a trial candidate on the fixed list of past tasks, beside the model it would replace: per arm passed, failed, ungraded with reasons, cost and minutes; the pairs, discordant counts, exact p-value, the list's hash and its oldest and newest merge dates. measured needs at least 15 graded pairs; too-few-graded says nothing about the model. A record only.",
    writer: ["runModelHoldout"],
    outcomes: ["measured", "too-few-graded"],
  },
  {
    step: "routing.policy.estimate",
    meaning: "A daily estimate for one routed cell (capability, effort and task class) of how always-Claude, always-Codex and the logged policy would have done in each pipeline, from the probabilities the headroom auction and the fix learner logged. Hajek weights, a 0.05 trim, task-cluster bootstrap intervals and effective sample sizes; excluded rows are counted by reason. It reads concluded only past the experiments' decision rule and floor. One row per cell per day; nothing routes on it.",
    writer: ["recordRoutingPolicyEstimates"],
    outcomes: ["running", "concluded", "underpowered"],
  },
  {
    step: "recycle.inflight_reclaimed",
    meaning: "The recycle script moved an inflight lock to inflight/reclaimed/ because a process on this same host wrote it and that process is gone: its pid is dead, or the pid now belongs to a process that started after the lock. A lock whose process is alive with the lock's start time is never moved, whatever its age.",
    writer: ["reclaim_dead_inflight_locks"],
    outcomes: ["pid-dead", "pid-reused"],
  },
  {
    step: "host_cleanup.inflight_reclaimed",
    meaning: "The host janitor (deploy/rmd-host-cleanup.sh), in its six-hour or hourly pass, moved an inflight lock to inflight/reclaimed/ on the same test as recycle.inflight_reclaimed: written on this host, and its pid is dead or was used again. Locks of other hosts and of live processes stay.",
    writer: ["reclaim_host_inflight_locks"],
    outcomes: ["pid-dead", "pid-reused"],
  },
  {
    step: "host_cleanup.disk_relief",
    meaning: "A watched host disk was at least 76% used, or a cleanup had left it at 75% or more, so scripts/disk-relief.mjs ran each store's own cleanup on it until the disk was below 75% or the steps ended. The row gives what each step freed, for the Codex databases also the room left inside the files, any step that failed or folder it could not read, and whether every short disk was relieved.",
    writer: ["scripts/disk-relief.mjs main"],
    outcomes: ["relieved", "still-short"],
  },
  {
    step: "daemon.inflight_host_lock_silent",
    meaning: "The daemon found an inflight lock that a host process wrote, whose run wrote no ledger row for longer than the longest closed quiet gap in the ledger window. The daemon cannot test a host pid from its container, so it only reports: the lock stays in place. One row per bound of silence, not per poll.",
    writer: ["reportSilentHostLocks"],
    outcomes: ["reported"],
  },
  {
    step: "issue_revalidation.attempt_spend",
    meaning: "One already-executed issue-revalidation judge attempt's own monetary evidence before verdict parsing, deduplicated by reported attempt identity. Unknown and unstarted prices stay unknown; API zero is reported evidence, subscription notional is separate, and no figure is an invoice or task outcome.",
    writer: ["issueRevalidationJudgeText"],
    outcomes: ["result", "failed", "not-started"],
  },
  {
    step: "machine_judge.attempt_spend",
    meaning: "One machine-filing judge attempt's own reported monetary evidence, before parsing. Unknown prices and unstarted calls stay unknown; subscription notional is separate and no figure is an invoice. Assignment and attempt receipts do not produce additional spend.",
    writer: ["productionFilingRiskJudge"],
    outcomes: ["result", "failed", "not-started"],
  },
  {
    step: "machine_judge.ops_composition_refused",
    meaning: "The machine-filing judge could not compose the public plan with the ops catalog, so it read the public plan alone this pass: the ops snapshot was absent, not ok (stale, unreadable and the like), or its composition was not ok. The row carries only the outcome code; ops-only records are never ruled on either way.",
    writer: ["productionMachineFilingJudgePorts"],
    outcomes: ["absent", "destination-unreadable", "unreadable", "auth_missing", "source_absent", "stale", "ref_moved", "malformed", "duplicate_task_id", "compose-malformed"],
  },
  {
    step: "sweep.update_branch.pending_guard",
    meaning: "The actual sweep selector declined the pending input head that would win with only its pending-CI guard removed. This is snapshot decision evidence; no saved run, CPU time or cash is established.",
    writer: ["runSweep"],
    outcomes: ["guarded"],
  },
  {
    step: "automerge.armed",
    meaning:
      "Auto-merge status was recorded for a PR. DISAGREEING WRITERS (the learning's own defect, " +
      "still live): `runTask` logs this literal UNCONDITIONALLY right after calling " +
      "`armAutoMergeAtOpen`, before anything is known about whether the arm stuck — the real " +
      "result rides only on the row's own `outcome` field, which may be any ArmOutcome or " +
      "`no-merge-boundary-refused`. `logArmAttribution` logs the SAME literal only when " +
      "`armOutcomeArmed(outcome)` is true (outcome `armed`, `direct-merged`, or a legacy `void` " +
      "return treated as armed) — a genuine success signal. Never read this step name alone as " +
      "\"arming succeeded\"; always read the row's `outcome` field first.",
    writer: ["runTask", "logArmAttribution"],
    outcomes: [
      "no-task-id",
      "head-unavailable",
      "ledger-refused",
      "armed",
      "direct-merged",
      "direct-merge-failed",
      "direct-merge-updated",
      "direct-merge-preflight-refused",
      "direct-merge-update-failed",
      "arm-error-ignored",
      "irreversible-refused",
      "hold-refused",
      "risk-refused",
      "no-merge-boundary-refused",
    ],
  },
  {
    step: "automerge.arm_skipped",
    meaning:
      "Auto-merge was NOT attempted for this PR. `logArmAttribution` files every ArmOutcome that " +
      "is neither armed/direct-merged (see `automerge.armed`) nor one of the three genuinely-" +
      "attempted-and-failed outcomes (see `automerge.arm_failed`, named here but NOT independently " +
      "registered — it is produced only via `armSkipStepName`'s indirect return, never a literal " +
      "this registry's static census can see) under this name. `armIfVerdictPermits` also logs it " +
      "directly, before any arm is even attempted, for a dependabot PR (the dep-review lane owns " +
      "arming those) or when `decideAutoMergeArm` itself refuses.",
    writer: ["logArmAttribution", "armIfVerdictPermits"],
    outcomes: [
      "no-task-id",
      "head-unavailable",
      "ledger-refused",
      "direct-merge-updated",
      "direct-merge-preflight-refused",
      "irreversible-refused",
      "hold-refused",
      "risk-refused",
      "plan-pr-held",
      "skipped",
    ],
  },
  {
    step: "automerge.clean_status_direct_merge",
    meaning:
      "GitHub refused `gh pr merge --auto` because the PR was ALREADY in clean/mergeable status " +
      "(every required check green), so `attemptArm`'s fallback merged it directly over REST " +
      "instead, and `logArmAttribution` filed this row once that fallback's outcome resolved to " +
      "`direct-merged`.",
    writer: ["logArmAttribution"],
    outcomes: ["direct-merged"],
  },
  {
    step: "automerge.rate_limit_refused",
    meaning:
      "`gh pr merge --auto` failed on an exhausted GitHub rate-limit bucket (W1-T1235). Filed " +
      "ALONGSIDE whatever step `automerge.armed`/`automerge.arm_skipped`/`automerge.arm_failed` " +
      "already recorded for this same attempt — the row exists so the spent budget is " +
      "discoverable by this ONE step name even when `attemptArm`'s REST fallback goes on to " +
      "rescue the merge (W1-T1255), which would otherwise leave no trace the quota was hit.",
    writer: ["logArmAttribution"],
    outcomes: [
      "no-task-id",
      "head-unavailable",
      "ledger-refused",
      "armed",
      "direct-merged",
      "direct-merge-failed",
      "direct-merge-updated",
      "direct-merge-preflight-refused",
      "direct-merge-update-failed",
      "arm-error-ignored",
      "irreversible-refused",
      "hold-refused",
      "risk-refused",
    ],
  },
  {
    step: "automerge.disarmed",
    meaning:
      "A standing auto-merge arm was WITHDRAWN because a verdict computed after PR-open time " +
      "refused to arm (W1-T1215/impl-BF) — `disarmAutoMerge` reported the withdrawal actually " +
      "took effect on GitHub. Follows the OUTCOME, never the attempt: a withdrawal GitHub refused " +
      "files `automerge.disarm_skipped` instead (not independently registered here — like " +
      "`automerge.arm_failed`, it is produced only via a ternary, never a literal this registry's " +
      "static census can see).",
    writer: ["runTask", "withdrawArmIfVerdictRefuses"],
    outcomes: ["withdrawn"],
  },
  {
    step: "automerge.capped_override_used",
    meaning:
      "A CAPPED verdict (zero proofs executed) was armed anyway because a ledgered operator " +
      "override was present for this exact head — `resolveAutoMergeArm` files this row naming " +
      "who granted it, EXCLUDING a plan-only PR (which never consults an override at all, since " +
      "its capped status is structural, not a gate an override needs to lift).",
    writer: ["resolveAutoMergeArm"],
    outcomes: ["capped-override-used"],
  },
  {
    step: "automerge.capped_override_granted",
    meaning:
      "An operator ran `rmd review --override-capped-by <name> --override-capped-reason <reason>` " +
      "against a resolvable task, granting a ledgered escape hatch for one specific head that a " +
      "later `resolveAutoMergeArm` read (see `automerge.capped_override_used`) may honour.",
    writer: ["reviewCommand"],
    outcomes: ["capped-override-granted"],
  },
  {
    step: "panel.risk_override_recorded",
    meaning:
      "An operator acted on a risk-judge escalation instead of merging by hand in silence, " +
      "recording their disposition (`merged_by_hand` | `redispatched` | `abandoned`, " +
      "ledger.ts's RISK_OVERRIDE_DISPOSITIONS) and whether the judge itself was wrong or the risk " +
      "was knowingly accepted (ledger.ts's RISK_OVERRIDE_REASON_CLASSES). RECORDING ONLY — " +
      "nothing about this row decides dispatch or merge. A CONTRASTING EXHIBIT to the " +
      "`automerge.*` rows above: `recordRiskOverride` logs this literal (via the " +
      "`RISK_OVERRIDE_RECORDED_STEP` constant, not a bare quoted literal at the call site, which " +
      "is why the ratchet's static census cannot find it) on exactly ONE path — validation " +
      "succeeded — so this step name genuinely IS unconditional and single-meaning; not every " +
      "step in this repo is the `automerge.armed` defect.",
    writer: ["recordRiskOverride"],
    outcomes: ["recorded"],
  },
  {
    // W1-T4460 — filed as part of "give the synthetic task the PR's own surface and reload the
    // plan first": 8 of 65 measured fix rounds discarded real, valid edits as "the task declares
    // no files" because this row's own `task_id` never carried a commit surface. Registered here
    // per design note (iv) so the next diagnosis of that shape can decode it without re-reading
    // `dispatchFix`'s source.
    step: "sweep.fix.synthetic_task",
    meaning:
      "The fix rung is about to repair a PR whose task id was not found in the plan `dispatchFix` " +
      "holds — an agent-authored PR with no `Remudero-Task:` trailer, a RETRO/TRIAGE/PLAN/APPROVE " +
      "orchestrator lane, or (before W1-T4460) a genuinely filed task the sweep's own plan " +
      "snapshot merely predates. `task_id` carries the identity minted for it — the PR's own " +
      "trailer/lane id when one resolves, else the `PR-<n>` fallback `escalationTaskIdFor` mints. " +
      "Unconditional whenever `fixRungTaskFor`/`fixRungTaskWithPlanReload` resolves `synthetic: " +
      "true`, logged exactly once per dispatch, before the creditable-head guard is even checked.",
    writer: ["buildSweepEffects"],
    outcomes: ["synthetic"],
  },
  {
    // W1-T12545: a fix round re-enters merge-conflict mode instead of standing down on its own conflict.
    step: "fix.merge_mode_reentered",
    meaning:
      "A fix round outside merge-conflict mode read the PR's merge facts as CONFLICTING. A trial merge " +
      "of main at the round's head stopped with unmerged paths, and the merge was aborted. The next " +
      "round runs in merge-conflict mode with those paths (`conflicted_files`). Without unmerged paths " +
      "the round stands down for the sweep as before.",
    writer: ["runFixRung"],
    outcomes: ["reentered"],
  },
  {
    // W1-T12545: a fix child whose decision was a merge-conflict repair takes the moved head.
    step: "sweep.fix.child_head_adopted",
    meaning:
      "A fix child's recheck found that the PR head moved from `from_head` to `to_head` after the " +
      "sweep decided. The decision carried merge-conflict evidence, and the merge facts still read " +
      "CONFLICTING at the new head, so the child dispatches at `to_head` in merge-conflict mode. " +
      "Every other recheck and every write-time fence runs at `to_head`.",
    writer: ["runFixDispatchChild"],
    outcomes: ["adopted"],
  },
  {
    // W1-T4460 design note (iv) — the SAME literal `runDaemon`'s own top-of-tick `reloadPlanBinding`
    // already logs (src/lib/daemon.ts), reused rather than reinvented for `fixRungTaskWithPlanReload`
    // (src/lib/sweep.ts)'s narrower, dispatch-scoped re-read: ONE meaning ("a fresh plan was read
    // and adopted for what follows"), TWO writers at two different cadences.
    step: "daemon.plan_reloaded",
    meaning:
      "A fresh plan was read off disk and adopted. `runDaemon`'s `reloadPlanBinding` logs this " +
      "unconditionally at the top of every tick (and on a lane refill) whenever `deps.reloadPlan` " +
      "is wired and returns a plan; legitimately 0 rows in a deployment whose supervisor restarts " +
      "the process on every plan change instead (test/daemon-plan-freshness.test.ts's own note). " +
      "`fixRungTaskWithPlanReload` logs the identical literal, with the SAME `tasks` count field, " +
      "the ONE time a fix dispatch's task id is missing from the sweep's own plan snapshot in a " +
      "shape that is not already a known synthetic (lane/`PR-<n>`) id — closing the #6916/W1-T4413 " +
      "stale-snapshot gap without a second, disagreeing step name for the same fact.",
    writer: ["runDaemon", "fixRungTaskWithPlanReload"],
    outcomes: ["reloaded"],
  },
  {
    // W1-T10271, W1-T13182: observe only; nothing pauses dispatch on this row.
    step: "daemon.quota",
    meaning:
      "One GitHub rate-limit bucket (`bucket` core or graphql) as the daemon read it on one poll: " +
      "`remaining` and `resets_at`. The first row of a poll, core when core reads, also carries this " +
      "process's read cadence since the previous poll: `reads_stamped` by floor mode, `slots_yielded`, " +
      "`gated_admitted`, and `reads_by_call_site`, the same stamped reads by the code that made them " +
      "(`file:line` from the repository root, the shape of `github.pace.loop_wait` rows). It names the " +
      "15 largest call sites and sums the rest as `other`; its values sum to the sum of `reads_stamped`. " +
      "The site is sampled on one read in 8, and the reads after a sample count under that sample's site.",
    writer: ["runDaemon"],
    outcomes: ["read"],
  },
  {
    // W1-T12416: shadow only; no gate, route or judge reads this row.
    step: "decision.answered",
    meaning:
      "One decision-model request about one input: the role, the input digest, the candidate, its " +
      "deployment and request shape, the served model, the latency, the reserved, settled and held " +
      "dollars, the usage, the question count and each question's distribution, abstention or " +
      "rejection. A request refused before sending, a candidate that is unavailable and a request " +
      "that failed write the same row with their reason, so every request has exactly one row. " +
      "W1-T12417: a judge's shadow request adds the judged head as head_sha and, with it, the pull request as pr_url.",
    writer: ["askDecisionModel"],
    outcomes: ["answered", "refused", "unavailable", "failed"],
  },
  {
    // W1-T16022: shadow only; no gate, route, review step or judge reads this row.
    step: "ci_risk.scored",
    meaning:
      "One advisory estimate, written as a review starts on a head, that the head's CI run fails: the pull " +
      "request, the head, the fixed history model's version, the score from 0 to 1, the diff and branch features it " +
      "read, the head branch's history key (null when no branch was given) and the path keys and branch word its " +
      "public history table did not hold. The diff is the reviewed head's own (origin/main...head in the review's " +
      "checkout); a head whose diff cannot be read is a diff_unreadable row with the reason. A shadow review writes none.",
    writer: ["runReview"],
    outcomes: ["scored", "diff_unreadable"],
  },
  {
    // W1-T12418: offline only; no live judge, gate or route reads this row.
    step: "judge_replay.batch",
    meaning:
      "One replay of a judge corpus through one named model in one Anthropic Message Batch: the corpus, " +
      "the model, the batch id, the case count and the cases the scrub refused, the count of each result " +
      "type, the reserved, settled and held dollars at the batch price, the usage, and the retention " +
      "notice (batch prompts are kept 29 days). A refused, failed or unsettled replay writes the same row " +
      "with its reason, so every replay has exactly one row.",
    writer: ["replayJudgeCorpus"],
    outcomes: ["ended", "refused", "failed", "unsettled"],
  },
  {
    // W1-T12418: read by the judge calibration body through W1-T12414's scorer.
    step: "judge_replay.answered",
    meaning:
      "One result of a judge corpus replay batch: the corpus, the case, the model, the expected answer, " +
      "the result type and usage, and the recorded typed answer keyed by the model id. A request that " +
      "errored, was canceled or expired has no typed answer. W1-T12421: a direct replay writes one per " +
      "sent case, with lane direct, the model surface and the latency; its typed answer has the case's " +
      "expected answer as its outcome, and a failed request has no typed answer.",
    writer: ["replayJudgeCorpus"],
    outcomes: ["succeeded", "errored", "canceled", "expired", "failed"],
  },
  {
    // W1-T12421: offline only; no live judge, gate or route reads this row.
    step: "judge_replay.finished",
    meaning:
      "One direct replay of a judge corpus through one decision model or cash deployment, one request " +
      "per case: the candidate, its deployment and model surface, the role, the corpus name and digest, " +
      "the cost estimate and the replay ceiling, the cases sent, answered, abstained, rejected, too large " +
      "and failed, the reserved, settled and held dollars and the median latency. A refused replay (an " +
      "unknown corpus or candidate, or an estimate above the ceiling) and a stopped replay (a 429 that " +
      "stays after one retry, a budget refusal, an unavailable candidate) write the same row with their " +
      "reason, so every direct replay has exactly one row.",
    writer: ["replayJudgeCorpus"],
    outcomes: ["finished", "refused", "stopped"],
  },
  {
    // W1-T12425: a record only; the judge calibration reader joins it to typed answers by head.
    step: "verdict_calibration.outcome",
    meaning:
      "One merged head's outcome after its merge, from the same git read as the verdict calibration " +
      "report: the task id, the head, the merge commit and the window in days. reverted is a revert " +
      "inside the window, followup_fixed is a follow-up fix inside the window, and clean is a merge " +
      "older than the window with neither. A followup_fixed row says in fix_cites_task whether the fix names " +
      "the task. A head and kind already recorded gets no second row unless a naming fix lands later, and a " +
      "head with a reverted or followup_fixed row never gets clean. No gate, route or judge reads it.",
    writer: ["runMeasurementCadenceReport"],
    outcomes: ["reverted", "followup_fixed", "clean"],
  },
  {
    // W1-T12145: the store of a calibration case across passes; the measurement cadence reads it back.
    step: "review.calibration.case",
    meaning:
      "One known-answer case reviewed by one reviewer model under test, in shadow mode at the case's " +
      "recorded head with the model pinned: the epoch, the case (an escaped defect whose right verdict is " +
      "FAIL, or a control whose right verdict is PASS), the provider and model, the verdict it gave (null " +
      "when it gave none, with the reason), its cost, duration and start, and whether the model was the " +
      "head's live incumbent. The next pass reads these rows to score the epoch and pick the next cases.",
    writer: ["scoreReviewersAgainstKnownAnswers"],
    outcomes: ["PASS", "FAIL", "unmeasured"],
  },
  {
    // W1-T12145: one model's score per pass, or a refusal; the next pass reads the decided pairs back.
    step: "review.calibration.result",
    meaning:
      "scored: one reviewer model's score over its epoch's cases after a calibration pass: the false-FAIL rate " +
      "on controls and the detection rate on escaped defects, each with a 95% Wilson interval and its case " +
      "count; runs that gave no verdict; cost and duration per case; the incumbent's re-run agreement as the " +
      "noise floor; and every model pair the always-valid sequential test read decided, with the metric, " +
      "decision, p-value and cases spent. A decided pair gets no more cases of that metric this epoch, and the " +
      "next pass reads these pairs back. no-cases: the same fields, written when the pass started no case " +
      "(W1-T15450), so it is never read as a score. refused: a case refused before any request, with the reason: the " +
      "fleet was not idle or a measured usage window was at or above 80% (subscription), the $25 per 7 days " +
      "evaluator cap would be exceeded (cash), no epoch had 20 escaped defects, or the frozen epoch could not " +
      "be read. W1-T14043 reads the scored rows to choose the live reviewer.",
    writer: ["scoreReviewersAgainstKnownAnswers"],
    outcomes: ["scored", "no-cases", "refused"],
  },
  {
    // W1-T15448: one live review paired with a shadow review on the other provider.
    step: "review.shadow_pair",
    meaning:
      "paired: after a live review posted at a head, one shadow review of that head ran on the other provider with " +
      "its model pinned and published nothing; the row names the pull request and head, both providers, models, " +
      "verdicts and per-criterion verdicts, the shadow's attempt id and cost, the shadow provider's measured " +
      "headroom, and every criterion the two reviews read differently (null when the shadow gave no verdict, with " +
      "its reason). skipped: no shadow ran because the shadow provider's measured headroom did not admit one, its " +
      "capacity could not be read, no live review names a model to pin, or no pairing covers the live provider; " +
      "the row names that short resource. On a shadow that would run on codex, review_budget names the fleet budget's " +
      "mode, the head's stratum (task risk and live reviewer model), its share and draw, and the decision with the " +
      "places used in the last 24 hours. Under mode enforce a head it does not admit is skipped, and short_resource says " +
      "budget-sample, budget-spent, budget-duplicate or budget-unread; under mode observe the shadow runs all the same. " +
      "unread: the pairing could not read the whole ledger union. " +
      "On a paired or skipped row, pr_url and head_sha are the join key, and " +
      "its envelope run_id names the sweep run that wrote the row, not a run branch.",
    writer: ["pairLiveReview", "buildSweepEffects"],
    outcomes: ["paired", "skipped", "unread"],
  },
  {
    // W1-T15448: a pair the pull request's later history decided.
    step: "review.shadow_pair.scored",
    meaning:
      "One live-and-shadow pair whose pull request's later history decided which verdict was right: FAIL when the " +
      "paired head merged and was reverted or follow-up fixed, or when a later head was reviewed with a criterion " +
      "met that a side had failed at the paired head; PASS when the paired head merged and stayed clean. The row " +
      "names the basis, the fixed criterion when there is one, and each side's provider, model, verdict and " +
      "whether it was right. pairScores folds these rows into per-model false-FAIL and detection rates with counts. " +
      "The row is keyed by pr_url and head_sha, and no run branch is carried: its envelope run_id names the run " +
      "that wrote it (a sweep or a measurement-cadence fire). A pair's branch is " +
      "reached only through pr_url, never through run_id.",
    writer: ["pairLiveReview"],
    outcomes: ["PASS", "FAIL"],
  },
  {
    // W1-T15449: the reviewer a risk level's measured accuracy names; the router reads each level's newest row.
    step: "review.reviewer.learned_preference",
    meaning:
      "The reviewer provider learned for one risk level changed. from and to are the provider before and after " +
      "(null: the reviewer preference the mounts table declares). The row gives each provider's false-FAIL rate on " +
      "controls and detection rate on escaped defects over the cases both judged, with their counts, and the " +
      "sequential test's p-value per metric and for the decision. The router reads each level's newest row.",
    writer: ["refreshLearnedReviewers"],
    outcomes: ["claude", "codex", "null"],
  },
  {
    // W1-T12546: a fix dispatch whose head moved before the checkout claim.
    step: "sweep.fix.head_adopted",
    meaning:
      "The fresh head read in a fix dispatch found a head other than the one the sweep judged. The PR " +
      "is open at that head, has no merge conflict, and its checks are red with readable failures, so " +
      "the dispatch continues at the new head with those failures. Every write-time fence (the live-state " +
      "preflight, the creditable-head check and the branch claim) runs again at the new head.",
    writer: ["buildSweepEffects"],
    outcomes: ["adopted"],
  },
  {
    // W1-T12546: the moved head was not fixable yet, so the dispatch took no claim.
    step: "sweep.fix.head_moved_deferred",
    meaning:
      "The fresh head read in a fix dispatch found a head other than the one the sweep judged, and the " +
      "new head is not fixable yet. `reason` says why: the evidence is not CI failure evidence, the PR " +
      "is not open, it moved again, it has a merge conflict, its checks are pending or green, or they " +
      "cannot be read. No claim is taken and no claim decline is written; the next pass judges the new head.",
    writer: ["buildSweepEffects"],
    outcomes: ["evidence_not_ci", "not_open", "head_moved_again", "merge_conflict", "checks_pending", "checks_green", "checks_none", "checks_unreadable", "failures_unreadable", "pr_unreadable"],
  },
  {
    // W1-T12546: the rung adopts a published head instead of standing down at rung.evidence_head.
    step: "fix.evidence_head_adopted",
    meaning:
      "A CI fix round found that the published branch advanced to the head its worktree holds before " +
      "the worker started. The checks at that head are red with readable failures, so the round takes " +
      "that head and those failures and builds the prompt again. Once per rung; otherwise it stands down " +
      "at rung.evidence_head as before.",
    writer: ["runFixRung"],
    outcomes: ["adopted"],
  },
  {
    // W1-T13046: the hold names the criteria and checks it covers.
    step: "fix.needs_design",
    meaning:
      "A fix round answered NEEDS_DESIGN and the fix lane holds the head: later passes at this head, task contract " +
      "and PR body stand down with no worker. `reason` is the worker's question. `covers_criteria` lists the unmet " +
      "claims the round was given, and `covers_checks` the red check names it was given. The sweep splits the covered " +
      "criteria into a held follow-up task, or closes and rebuilds the pull request when the hold covers every " +
      "criterion or only red checks. `needs_design_kind` and `needs_design_remedy` name W1-T12714's route. " +
      "`kept_head_sha` names a landed repair and `kept_paths` lists its changed paths up to the refusal path cap. " +
      "`kept_diff_outcome` and `kept_diff_reason` describe a refused commit or a push that did not land.",
    writer: ["runFixRung"],
    outcomes: ["amendment-proposed", "escalate"],
  },
  {
    // W1-T12714: no needs-design report ends a pass with only a hold.
    step: "fix.needs_design_routed",
    meaning:
      "A fix round answered NEEDS_DESIGN and the fix lane sorted its report into one kind and took that " +
      "kind's remedy in the same round. environment: the round runs again on a fresh worker, and the first " +
      "such round in a rung is refunded. capability: the action the round could not take runs through its " +
      "owner (a body repair, the harness commit, a remote id reservation, or an amendment for a plan edit). contract: an " +
      "acceptance amendment is proposed and the head waits on it. design: the head is held and a person is " +
      "asked once. `kind`, `capability` and `remedy` name what happened. `reserved_task_id` records the id " +
      "passed to the next worker's prompt; a reservation failure records `outcome: refused` and its reason.",
    writer: ["runFixRung"],
    outcomes: ["redispatch-fresh-worker", "redispatch", "body-repair", "harness-commit", "id-reservation", "amendment-proposed", "escalate"],
  },
  {
    // W1-T12553: the daemon instances and hand runs share one GitHub App installation.
    step: "github.budget.throttled",
    meaning:
      "This daemon instance held back its GitHub reads, at most once per consumer and reset window. " +
      "\"share\": it spent its allowance, the remaining count less the write reserve divided by the " +
      "consumers on the installation. \"reserve\": the remaining count is in the write reserve. " +
      "\"refused\": GitHub refused a read for its rate limit. Writes never wait on this budget.",
    writer: ["daemonCommand"],
    outcomes: ["share", "reserve", "refused"],
  },
  {
    step: "github.delivery",
    meaning:
      "One webhook delivery GitHub sent to serve, read from GitHub's own delivery log for the App's webhook (W1-T14881, " +
      "W1-T14967; hook_id \"app\"): " +
      "hook_id, delivery_id, guid, event, action, repository_id, status_code (500 with duration_ms near 10000 is " +
      "GitHub's own timeout), duration_ms, delivered_at and redelivery. No payload and no headers. W1-T19728: the deliveries of a " +
      "pass that serve answered in time are one row with their count, every duration by kind, and the first and newest id. It is the record of " +
      "how serve answered GitHub; W1-T14979: its own pass reads the failed rows back to redeliver each one once.",
    writer: ["runGithubDeliveryLogPass"],
    outcomes: ["one row per delivery not answered 2xx in time", "one row per pass for the answered ones"],
  },
  {
    step: "github.delivery.read_failed",
    meaning:
      "A pass over the App's webhook delivery log ended without ledgering what it read: hook_id \"app\" and " +
      "status_class (auth, 4xx, 5xx or transport). shape: a 2xx deliveries page that is not an array, with GitHub's " +
      "message when it sent one. no_hook: the App has no active webhook, or its url does not point at serve's webhook " +
      "route. cursor: the deliveries were read but the cursor could not be saved (code names the errno), so none was " +
      "ledgered. The pass keeps the cursor, so the next one reads the same deliveries. W1-T14979: ledger: the ledger " +
      "could not be read whole (unread counts the files), so no delivery was redelivered. A refused redelivery POST " +
      "writes its own class with delivery_id and status, and ends that pass's redeliveries.",
    writer: ["runGithubDeliveryLogPass"],
    outcomes: ["auth", "4xx", "5xx", "transport", "shape", "no_hook", "cursor", "ledger"],
  },
  {
    step: "github.delivery.redelivered",
    meaning:
      "W1-T14979: serve asked GitHub to redeliver one App-webhook delivery it had failed (a timeout or a 5xx), once a " +
      "newer delivery answered 2xx: hook_id \"app\", delivery_id and guid. Written BEFORE the POST " +
      "/app/hook/deliveries/{id}/attempts, so it is the record that the delivery is never redelivered again, across " +
      "passes and restarts (invariant:redelivered-at-most-once); a refused POST adds a read_failed row with its delivery_id. " +
      "The attempt appears later as a github.delivery row with redelivery true and the same guid.",
    writer: ["runGithubDeliveryLogPass"],
    outcomes: ["one row per delivery redelivered"],
  },
  {
    step: "github.budget.configured",
    meaning:
      "At start, a process that reads with the GitHub App installation token set its share of the installation " +
      "from the instance registry. role names the process: daemon, run_child or serve. The row gives " +
      "the consumer count and the registry it read (the host copy, else the checkout's copy when the host file is missing). " +
      "A run child also gives share_divisor, the host worker budget that splits the run-child share; " +
      "with no divisor it is 1 and divisor_reason is divisor_missing. " +
      "\"unconfigured\" names why there is no share (no installation id, an unreadable registry, no instance on the " +
      "installation); its reads are then paced as before. An instance found by neither RMD_INSTANCE_NAME nor the target " +
      "repo is \"unknown\", with instance_reason. Rotation keeps the row of each surviving boot.",
    writer: ["startProcessInstallationBudget"],
    outcomes: ["configured", "unconfigured"],
  },
  {
    step: "actions_minutes.report",
    meaning: "The self flow pass counted what the private repositories spend on GitHub Actions, in standard Linux minutes: the month " +
      "so far, the last 24 hours, the projected month and the largest jobs. It is a count from workflow runs, not the bill. " +
      "`unread_slots` above zero means the month so far is a floor. `over` also makes machine notes gather longer.",
    writer: ["runActionsMinutesPass"],
    outcomes: ["over", "within"],
  },
  {
    step: "actions_minutes.job_grew",
    meaning: "One or more jobs of a private repository cost at least twice their usual share, and at least 100 standard minutes a day " +
      "more. The jobs go to triage as one incident, unless one is open or was handed over within seven days.",
    writer: ["handOffGrowth"],
    outcomes: ["handed-off", "already-open"],
  },
  {
    step: "actions_minutes.notice",
    meaning: "The one notice that the included GitHub Actions minutes run out was raised, with the run-out day, or closed because the " +
      "month recovered or a new one began. `undelivered`: the open notices could not be read, so the next pass raises it.",
    writer: ["settleNotice"],
    outcomes: ["raised", "closed", "undelivered"],
  },
  {
    step: "actions_minutes.unread",
    meaning: "A private repository's workflow runs could not be read in full. It files nothing this pass and is tried again within the hour.",
    writer: ["runActionsMinutesPass"],
    outcomes: ["unread"],
  },
  {
    step: "actions_minutes.failed",
    meaning: "The count itself failed: `state` is a damaged count file, which is counted anew, and `pass` is a pass that threw. " +
      "The flow report was written before it.",
    writer: ["runActionsMinutesPass", "flowGardenPass"],
    outcomes: ["state", "pass"],
  },
  {
    step: "fleet_standard.report",
    meaning: "The self flow pass compared every live registered repository with docs/fleet-standard.md. It names each repository's " +
      "gaps, what GitHub did not show (`unknown`, never a gap) and the points it excepts on purpose.",
    writer: ["runFleetStandardPass"],
    outcomes: ["met", "gaps"],
  },
  {
    step: "fleet_standard.unread",
    meaning: "A registered repository could not be read. Its earlier gaps stand, and it is tried again within the hour.",
    writer: ["runFleetStandardPass"],
    outcomes: ["unread"],
  },
  {
    step: "fleet_standard.notice",
    meaning: "The one notice that lists every gap was raised, or closed because no gap is left or a newer list replaces it. " +
      "`undelivered`: the open notices could not be read, so it is raised again within the hour.",
    writer: ["runFleetStandardPass"],
    outcomes: ["raised", "closed", "undelivered"],
  },
  {
    step: "fleet_standard.failed",
    meaning: "The check itself failed: `state` is a damaged state file, which is started anew, and `pass` is a pass that threw, " +
      "for example on a registry it could not parse.",
    writer: ["runFleetStandardPass", "flowGardenPass"],
    outcomes: ["state", "pass"],
  },
  {
    step: "flow.open_repair_ages",
    meaning:
      "The daily flow pass read the open pull requests whose checks are red or whose branch conflicts. " +
      "For each one, oldest first, it gives the kind (red, conflict or both), its open age, the delay " +
      "from opening to its first fix round, the time since its latest fix round and how long it has " +
      "waited. A figure the ledger read cannot see reads unread, never zero. An unread, incomplete or " +
      "stale census or an incomplete ledger read writes UNKNOWN with its reason. A wait past 60 " +
      "minutes files one remedy task with origin flow-regression:open-repair-wait.",
    writer: ["runFlowGardener"],
    outcomes: ["OBSERVED", "UNKNOWN"],
  },
  {
    // W1-T14549: the Luna build canary.
    step: "implement.luna_canary",
    meaning: "An implement run of a risk:low src task drew its Luna build canary arm: `luna` (the first attempt asks the " +
      "Codex economy tier, with `start_reason` economy-first, no-codex-capacity or operator-preference), `control` (as on " +
      "main) or `held` (the arm's evidence stopped it, or the policy is off or invalid, named in `reason`).",
    writer: ["runTaskBody"],
    outcomes: ["luna", "control", "held"],
  },
  {
    step: "implement.luna_canary_escalated",
    meaning: "The first attempt of a Luna-arm build failed, so its next attempt runs on the mount route. The row names " +
      "the failed assignment and the model it ran on.",
    writer: ["runTaskBody"],
    outcomes: ["escalated"],
  },
  {
    step: "implement.kimi_canary",
    meaning: "An implement run of a risk:low src task drew its Kimi build canary arm: `kimi` or `control`, or was " +
      "`held` by the arm's evidence or policy, named in `reason`.",
    writer: ["runTaskBody"],
    outcomes: ["kimi", "control", "held"],
  },
  {
    step: "implement.kimi_canary_escalated",
    meaning: "The first attempt of a Kimi-arm build failed, so its next attempt runs on the mount route. The row names " +
      "the failed assignment and the model it ran on.",
    writer: ["runTaskBody"],
    outcomes: ["escalated"],
  },
  {
    step: "fix.learnings_shadow",
    meaning: "At first fix prompt assembly, the round recorded its task's arm and the learning IDs selected by symbol or error evidence. The prompt carries neither arm's learning text.",
    writer: ["runFixRung"],
    outcomes: ["observed", "unavailable"],
  },
  {
    step: "fix.learnings_outcome",
    meaning: "The round observed a terminal CI result for its own pushed head or ended without publishing a head. A green result includes the task's completed round count.",
    writer: ["runFixRung"],
    outcomes: ["green", "red", "no_push"],
  },
  {
    step: "fix.economy_escalated",
    meaning: "A fix round moved from the Codex economy tier to the mount tier after a failed round. " +
      "The row joins the failed round, names the failure and records the served model when available.",
    writer: ["runFixRung"],
    outcomes: ["not-landed", "unmet"],
  },
  {
    // W1-T12710: fix rounds that did not move one criterion get a different remedy.
    step: "fix.stall_remedy",
    meaning:
      "Before a fix round, the sweep found that `rounds` completed rounds left `criterion` unmet with the same " +
      "failure, or did not land, at or past fix.stallRounds. It took the first remedy not tried for this pull " +
      "request and criterion: `stronger-worker` (a round on the next mount in fix.modelOrder, named in `mount`, " +
      "with the earlier approaches listed), `amend-criterion` (an acceptance amendment proposal, `amendment_url`), or " +
      "`operator-input` (one escalation; with the parked-PR remedy wired, a held task instead, named in " +
      "`parked_pr_remedy` and `held_task_id`). \"skipped\" means the remedy could not apply; `reason` says why.",
    writer: ["takeStallRemedy"],
    outcomes: ["taken", "skipped"],
  },
  {
    // The one-week trial that lets a repair replace an older test's outdated expected value (fix-pin-request.ts).
    step: "fix.pin_request",
    meaning:
      "A fix round changed expected values of older tests that its pull request broke, and `replaces_pinned` holds each " +
      "assertion the filing judge was asked about. \"approved\" amends the task record; \"refused\" (the judge said no), " +
      "\"unavailable\" (it could not answer), \"ineligible\" (the judge was not asked) and \"failed\" leave the refusal of the " +
      "round's change as it was. `reason` says why.",
    writer: ["requestReplacedPins"],
    outcomes: ["approved", "refused", "unavailable", "ineligible", "failed"],
  },
  {
    // W1-T12709: an open pull request is never parked on a needs-human escalation.
    step: "parked_pr.remedy",
    meaning:
      "Where the sweep would stand down an open pull request on a needs-human escalation, a stage stall or " +
      "a clarification question, it took one remedy instead. `remedy` is fix-on-pr (a fix round, the stalled " +
      "stage or the review runs again on the pull request, and the fix lane's open-escalation stand-down is " +
      "released for this pull request and head), split-follow-up (the criteria that need operator input " +
      "move to the held task `held_task_id` by an acceptance amendment, and the pull request merges on the " +
      "rest) or close-and-rebuild (the pull request is closed and `held_task_id` rebuilds it). `cause` keys " +
      "one held task per pull request; `text` is the escalation text it replaces. `reused: true` means a held " +
      "follow-up for this task and each criterion was already on the plan of origin/main or in the task-files landing " +
      "queue, so none was filed (W1-T13944); a split files a held task only for the criteria none carries, and `criteria` " +
      "names them. `partial_refusal` on a taken split means the held task file staged and the landing refused another " +
      "file, such as the edit of the parent task file during staging or batch preflight; it holds that refusal first, then any landing error. A landing " +
      "error with no such refusal stays \"refused\". \"refused\" means the " +
      "remedy could not act; `reason` says why, and the next pass tries again.",
    writer: ["takeParkedPrRemedy"],
    outcomes: ["taken", "refused"],
  },
  {
    // W1-T12711: a harness answer the code refused twice in one pass.
    step: "fix.progress_rerun",
    meaning:
      "The fix progress judge answered harness twice in one pass, and no off-host proof result supports it. " +
      "The sweep asked GitHub once to rerun the failed checks at this head. `red` is the red the judge saw. " +
      "When the rerun ends with the same red, the next judgment carries harnessRefuted and is not offered " +
      "harness at this head. \"unavailable\" means no failed run could be rerun, and the round runs.",
    writer: ["rerunChecksForHarness"],
    outcomes: ["rerun", "head-moved", "unavailable"],
  },
  {
    step: "serve.checkout_advanced",
    meaning:
      "Serve moved its own clean checkout forward to origin/main in place, with no write in flight, " +
      "instead of asking for a handoff. Every changed path was one serve reads per request (plan/feedback/) " +
      "or never loads, so the running generation and its warm read model stay. The row names the old " +
      "and new sha and the changed paths.",
    writer: ["gateStaleCodeExit"],
    outcomes: ["advanced"],
  },
  {
    step: "serve.checkout_advance_refused",
    meaning:
      "Serve tried to move its checkout forward in place and could not: the checkout moved, became " +
      "dirty, or git refused the checkout. The row names the reason. The next check of the same clean " +
      "advance asks for a handoff instead, as a code change does.",
    writer: ["gateStaleCodeExit"],
    outcomes: ["moved", "dirty", "git_refused"],
  },
  {
    // W1-T12712: a green pull request waiting for review starts before a new fix or build worker.
    step: "sweep.budget_yield",
    meaning:
      "A new fix round (lane \"fix\") or build lane (lane \"build\") did not start, because the review width " +
      "was held by a shortage of host workers, CPU or memory (`width_reason`) and a green head had waited for review longer than one sweep cadence. " +
      "One row starts each held spell, and a spell that lasts writes another every ten minutes with `held_ms`: `waiting_heads` names the heads that waited and `oldest_wait_ms` the longest wait. " +
      "No running worker is stopped and the budget is unchanged; the held work starts once no such head waits. " +
      "`hold: \"review-room\"` marks a build that would have taken a worker the waiting reviews want: `reviews_wanted` and " +
      "`other_workers` of `host_worker_budget` are the counts it was held on, and `reviews_starting` the reviews with a lane that had not begun.",
    writer: ["decideReviewPrecedence", "reviewRoomHold"],
    outcomes: ["fix", "build"],
  },
  {
    // W1-T13181: a refused request names the credential it carried and why each provider refused it.
    step: "service.unauthorized",
    meaning:
      "Serve answered 401: no identity provider granted the request. `method` and `path` name the request. " +
      "`presented` names the kinds of credential the request carried (bearer, operator_session, access, " +
      "tailnet_identity), or none. `refusals` holds one { provider, reason } for each provider, in the order " +
      "serve asked them. The row never holds a token, a session, a header value or a digest of one.",
    writer: ["createRoutedServer"],
    outcomes: [
      "no_credential",
      "unknown_token",
      "malformed_header",
      "expired_session",
      "unknown_session",
      "unverified_access",
      "untrusted_identity",
      "other_route",
      "not_granted",
    ],
  },
  {
    // W1-T13410: the gardener raises refs of the install clone that name an object the clone lacks.
    step: "host_resource.clone_refs_unresolvable",
    meaning:
      "A host's beat counted refs of its install clone that name an object the clone lacks, so a fetch there " +
      "fails. One escalation was raised for this episode. `count`, `first` and `install_dir` are from the beat; " +
      "`issue_url` is the escalation.",
    writer: ["observeCloneHealth"],
    outcomes: ["raised"],
  },
  {
    step: "host_resource.clone_refs_recovered",
    meaning: "A beat counted 0 refs that name a missing object after an escalation was raised. The episode ends.",
    writer: ["observeCloneHealth"],
    outcomes: ["recovered"],
  },
  {
    step: "host_resource.clone_gc_disabled",
    meaning:
      "A gc_tree_ row reported a persistent .git/gc.log with the same reason for 30 minutes. One escalation was raised for `tree`. " +
      "Beats without gc_tree_ rows use gc_verdict and report `install_dir`. `since` is the beat that started the timer for this reason.",
    writer: ["observeCloneHealth"],
    outcomes: ["raised"],
  },
  {
    step: "host_resource.clone_gc_recovered",
    meaning:
      "A known gc_tree_ row showed no persistent gc.log, ending the episode for `tree`. On beats without gc_tree_ rows, " +
      "gc_verdict=ok ends an escalated install-clone episode and reports `install_dir`.",
    writer: ["observeCloneHealth"],
    outcomes: ["recovered"],
  },
  {
    step: "skills.lifecycle_judged",
    meaning:
      "A knowledge-gardener skill-lifecycle pass judged one offered, approved skill before updating the proposal " +
      "registry. `status` and `basis` are its effectiveness verdict. The row carries the settle window and " +
      "each arm's terminal runs, merged runs and cost per merged PR.",
    writer: ["stageSkillLifecycleForAction"],
    outcomes: ["RETIRE-CANDIDATE", "REVIEW-CANDIDATE", "INSUFFICIENT EVIDENCE"],
  },
  {
    step: "inbox.draft_cash_skipped",
    meaning:
      "A cash inbox draft was not started, because its estimated whole run was larger than the model's window " +
      "(reason window) or the cash allowance left today (reason allowance). The refused cash run sent no request. " +
      "The proposal stays due without an attempt key. A retry resumes any earlier paid work separately.",
    writer: ["runDraftRung"],
    outcomes: ["window", "allowance"],
  },
  {
    // W1-T13904: the measurement cadence's daily paid spend per merged PR.
    step: "spend.per_merged_daily",
    meaning:
      "The paid model spend of one finished UTC day divided by the PRs merged that day. Fields: `day`, `paid_usd` " +
      "(produced api or cash rows, plus worker.attempt api rows whose selection_assignment_id has no produced row), " +
      "`merged_prs` (pr.terminal merged rows), `paid_usd_per_merged_pr` (null when no PR merged), `lanes` (the paid " +
      "sum by lane), `unpriced_rows` (cash rows with partial or unavailable token usage, never priced) and " +
      "`attempt_only_usd`. One row per day; a day that already has a row gets no second one.",
    writer: ["writeSpendPerMergedDays"],
    outcomes: ["recorded"],
  },
  {
    step: "skill_eval.auto_waiting",
    meaning:
      "The fleet's own held-out eval of a staged skill draft did not start, because a gate was closed: the fleet was " +
      "not quiet, today's ledgered cost plus the eval's spend limit was above the daily cost ceiling, today had " +
      "unpriced rows, or a cash stack had too little allowance left. Nothing was spent and nothing was claimed. " +
      "`reason` says which gate; the same reason on a later pass writes no second row.",
    writer: ["autoEvaluateSkillDrafts"],
    outcomes: ["spend-not-measured", "fleet-not-idle", "daily-cost-unpriced", "daily-cost-ceiling", "cash-allowance-unreadable", "cash-allowance"],
  },
  {
    step: "skill_eval.auto_claimed",
    meaning:
      "The fleet claimed one staged skill draft's text (`draft_sha256`) for its held-out eval, with every gate open, " +
      "and the eval run `run_id` starts next. The claim is released only when the eval refused before any attempt; " +
      "otherwise that text is never evaluated by the fleet again.",
    writer: ["autoEvaluateSkillDrafts"],
    outcomes: ["claimed"],
  },
  {
    // W1-T14302: the one merged-to-queued write of the plan reconcile.
    step: "plan.reconcile.reverted_requeue",
    meaning:
      "The plan reconcile handed the landing a shard that goes from status merged back to queued, because the task's " +
      "only standing credit is gone. Fields: `task`, `pr` (the pairing that lost its credit), `file`, and `cause`: " +
      "`revert` (a later commit on main reverted that pull request's squash merge; the row also has `revert_sha`) " +
      "or `override` (a plan/credit-overrides.yaml remove-credit row; no `revert_sha`). One row per re-queue handed " +
      "to the landing.",
    writer: ["buildPlanReconcileCadenceInput"],
    outcomes: ["revert", "override"],
  },
  {
    // W1-T14654: operator ruling 2026-11-24, "Expedite lane".
    step: "dispatch.expedited",
    meaning:
      "A task the expedite lane put ahead of the stride order started in a lane. Fields: `task`; `reason` (its trimmed " +
      "`expedite` text, or `operator ruling` for an operator-ruling origin); `lanes`, the lane total of the pass that " +
      "picked it; `share`, max(1, lanes - 1), the most expedited tasks allowed in flight; and `expedited_in_flight`, " +
      "how many already were. One row per expedited start; a console kick or an ordinary pick writes none.",
    writer: ["runDaemon"],
    outcomes: ["started"],
  },
  {
    // W1-T14036: one row per proof execution of a review, so the proof phase's time is measurable.
    step: "review.proof_execution",
    meaning:
      "One proof execution of a review's proof phase, on a checkout the reviewer cut, under that review's run id. " +
      "Fields: `pr_url`, `phase` (shared with " +
      "the phase's review.proof_phase row), `fold`, `side` (head or base), `kind` (test or grep), `proof`, `checkout`, " +
      "`run_ms` (the run without the install wait), `install_ms` (the wait on a dependency install, 0 when the checkout " +
      "was already primed), `start_load` (the host load at its start), `slots` (how many executions of the fold could " +
      "run at once) and `outcome` (the executor's outcome, or error). Nothing decides on it.",
    writer: ["proofPhaseRecorder"],
    outcomes: ["head", "base"],
  },
  {
    // W1-T14036: one row per proof phase of a review.
    step: "review.proof_phase",
    meaning:
      "The end of one review's proof phase, on a checkout the reviewer cut, under that review's run id. Fields: " +
      "`pr_url`, `phase`, `outcome` (converged, " +
      "or not_converged when the folds ran out), `folds`, `executions`, `max_slots` and `total_ms`, the phase's " +
      "whole time. Nothing decides on it.",
    writer: ["proofPhaseRecorder"],
    outcomes: ["converged", "not_converged"],
  },
  {
    // W1-T18472: the base run of a new test that never reached the merge-base checkout says nothing about the change.
    step: "review.base_tests_not_copied",
    meaning:
      "A review's merge-base checkout lacks a new test that a proof names, so that proof's base run cannot find it. " +
      "Fields: `head_sha`, `pr_number` and `tests`, one `file`, `title` and `why` each (the file is under no test folder " +
      "registered in contracts/target-profiles.json, or its copy failed). Nothing decides on it.",
    writer: ["reviewCommand"],
    outcomes: ["not_copied"],
  },
  {
    // W1-T14987: a serve handoff the spacing would have held ran at once, because a merge changed only serve's own code.
    step: "serve.handoff_spacing_waived",
    meaning:
      "The serve supervisor handed serve over inside its handoff spacing window, because the active generation's verdict " +
      "on its ask (`serveOnly`, classified in the generation, never in the baked supervisor) says the advance from the active " +
      "build to the ask's target holds a first-parent merge whose code paths all lie in serve's own code (the modules " +
      "src/run-task.ts reaches only through src/lib/serve.ts, serve-own-code.ts) and none in a module the daemon loads. " +
      "Fields: `fromSha`, `toSha`, `merge` (the oldest such merge), `paths` (that merge's changed paths) and `waitMs` " +
      "(the spacing wait it skipped). It is written once per real hand-over, when the waived handoff passes memory " +
      "admission on `toSha`; a memory deferral writes none and its retry keeps the waived ask and judges it again. " +
      "A prepare that lands on a newer main, which may hold merges that landed after the ask, is spaced instead, naming " +
      "both shas in the `waiver` field. The waived handoff runs memory admission and readiness as any other and " +
      "counts toward the spacing of the next. An unreadable advance writes none and spaces the handoff, naming why in " +
      "the `waiver` field of its serve.handoff_deferred or serve.handoff_spacing_absorbed row.",
    writer: ["createServeSupervisor"],
    outcomes: ["waived"],
  },
  {
    step: "review.reviewer.economy_enabled",
    meaning: "Luna passed the low-risk shadow replay and the latest known-answer calibration margins. " +
      "Records both evaluators' disagreement, withholding and duration measurements, the calibration bounds and case counts.",
    writer: ["readReviewerStartRows"],
    outcomes: ["enabled"],
  },
  {
    step: "review.reviewer.economy_disabled",
    meaning: "The reviewer returns to its mount tier after a newer calibration misses a margin or Luna is named in a divergence incident.",
    writer: ["readReviewerStartRows"],
    outcomes: ["calibration-outside-margin", "evaluator-divergence"],
  },
  {
    step: "review.reviewer.economy_escalated",
    meaning: "The mount-tier reviewer took over after a same-head economy attempt was withheld, incomplete or contradicted by the floor. " +
      "Names the prior attempt and the models on both sides.",
    writer: ["runReview"],
    outcomes: ["withheld", "incomplete", "floor-contradicted"],
  },
  {
    step: "review.reviewer.tail_stopped",
    meaning:
      "The routed reviewer's duration passed its model's observed bound and triggered a spawn abort. " +
      "`provider` and `routed_model` identify the evaluator, `bound_ms` is the learned limit, and " +
      "`observed_duration_ms` is elapsed time at the abort.",
    writer: ["runReview"],
    outcomes: ["reviewer-duration-tail"],
  },
  {
    // W1-T15413: a failing semantic judgment sampled again on the same input before remudero-review posts.
    step: "review.verdict_settled",
    meaning:
      "A review whose first semantic sample failed a criterion asked the reviewer again on the same head, review " +
      "input and reviewer code before posting (owner ruling 2026-11-30, \"Third review on a flip, majority wins\"). " +
      "Fields: `samples` (2 when both agreed, 3 on a flip), `flip`, `votes` (per criterion, each sample's pass, fail, " +
      "unable or none), `settled` (the majority vote that judged the criterion), `session_ids` and `sample_errors`. " +
      "A row with `flip: true` is one same-input flip that never reached the fix lane. Nothing decides on the row.",
    writer: ["runReview"],
    outcomes: ["agreed", "flip"],
  },
  {
    // W1-T18047: whether the failure a merged record names became rarer.
    step: "after_check.verdict",
    meaning:
      "The one verdict on a merged record's `after_check`, written when the second window is complete, about 7.5 days after the " +
      "merge. `checked_task` and `checked_step` say what was measured; `before` and `after` are that step's rows in the 7 days " +
      "before the merge and in 7 days from 12 hours after it. `compared` steps had a similar size, and `fell_as_far` of them " +
      "fell at least as much. `shared_with` names other merged records aimed at the same step, and then none is credited alone. " +
      "`why` says what evidence was missing, and `left_out_for` names the records whose `outside_cause` hours were not counted. A check with `appears_when` is read from 2 days after the merge instead: `after` " +
      "counts the rows the new behaviour wrote, `chances` the rows that show it could have run, and `never_ran` was handed to " +
      "triage as one incident. A scout filing needs no `after_check`: its origin names the step, and its class record learns " +
      "from the verdict through the overseer.",
    writer: ["afterCheckPass"],
    outcomes: ["fell", "did_not_fall", "appeared", "never_ran", "not_measured"],
  },
  {
    step: "after_check.shared",
    meaning:
      "A merged record that already had its `after_check.verdict` now shares it: `shared_with` names every record aimed at the " +
      "same step whose windows overlap, with those merged after the verdict. None of them is credited alone. Nothing decides on the row.",
    writer: ["afterCheckPass"],
    outcomes: ["fell", "did_not_fall", "not_measured"],
  },
  {
    step: "after_check.scorecard",
    meaning:
      "The plan garden's daily count of records merged in the last `window_days` days: how many `named` a step to reduce, how " +
      "many did not, how many verdicts are `waiting` for their window, and each verdict. `not_measured_why` counts each reason; " +
      "a record that named no step counts there as `no-step-named`. `error` stands in for the counts " +
      "when the day's pass failed. `handoff_failed` names records that never ran and could not be handed to triage; they are " +
      "judged again the next day. Nothing decides on the row.",
    writer: ["afterCheckPass"],
    outcomes: ["counted", "error"],
  },
  {
    step: "worker.untracked_memory_over_bound",
    meaning:
      "A process in the daemon's container that no tracked tree holds passed `bound_mib` of resident memory. The row names its " +
      "`program`, redacted `args`, `parent_name` and `rss_mib`, once per pid and start time. It was NOT signalled: it may be a " +
      "person's own command, so stopping it is the operator's call.",
    writer: ["untrackedMemoryNamer"],
    outcomes: ["named"],
  },
  {
    step: "daemon.container_cpu",
    meaning:
      "What the processes of the daemon's container used the CPU for during the last `window_ms`. Each of `lines` names the " +
      "`work` a process belongs to, the `program` and `cpu_ms`; `omitted_ms` is what the row leaves out. `container_ms` is the " +
      "kernel's total for the container, and `unattributed_ms` the part no process was seen to use. A program with " +
      "\"(ended children)\" is the time of children too short to be listed. Read it with the log request form `container_cpu`.",
    writer: ["createContainerCpuCensus"],
    outcomes: ["counted"],
  },
  {
    step: "run_child.main_thread_cpu",
    meaning:
      "What one run child of `kind` spent its CPU on from start to end; one child in eight writes it, and one garden pass or " +
      "measurement child in three. `cpu_ms` is its own CPU, " +
      "`children_cpu_ms` that of the programs it waited for, and `wall_ms` how long it ran. The rankings are those of " +
      "`daemon.main_thread_cpu`. `profile_failed` says why a row has none, or why it names no modules. Read it with the log " +
      "request form `run_child_cpu`.",
    writer: ["runChildMain", "sampleChildCpu"],
    outcomes: ["counted"],
  },
];

/** THE REGISTRY — every step this task has decoded so far, `family` derived from `step` (never
 *  hand-maintained; see {@link stepFamily}). Read by {@link meaningOfStep}, by
 *  `scripts/ledger-steps-check.mjs` (subtracted from the found-literal census) and by
 *  `scripts/generate-ledger-steps.mjs` (rendered into docs/ledger-steps.md). */
export const LEDGER_STEPS: readonly LedgerStepRow[] = SEED_ROWS.map((row) => ({ ...row, family: stepFamily(row.step) }));

/** The one decoder seam (W1-T2764 design note iv). Returns the registered row for `step`, or
 *  `undefined` when this registry does not (yet) cover it — the caller (`rmd ledger-grep`) prints
 *  the matched row unchanged in that case, exactly as it did before this registry existed. */
export function meaningOfStep(step: string): LedgerStepRow | undefined {
  return LEDGER_STEPS.find((row) => row.step === step);
}
