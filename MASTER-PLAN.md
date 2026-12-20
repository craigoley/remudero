# REMUDERO — Master Plan (v3.15 · synced 2026-12-19)
**FOCUS — TASK RECORDS THAT REACH THEIR WORKERS (P68); COMPLETE-SCOPE REPAIRS (P63/P77); RECONCILED CLOSURE AND FAILURE POPULATIONS (P73/P76); MEASUREMENT BEFORE GOAL REMEDIES (P90).**

**Header discipline (v2.17).** Sync date + current focus, nothing else; the sections are the source of
truth. A retro that re-inflates this header has failed the HARNESS-COMPRESSION bar.

**Retro ledger — R1–R127 folded by R113–R128.** The SHIPPED log retains cycle ids, dates and PR evidence;
git retains the per-cycle arguments. R1–R18 seeded calibration and proposal governance. R19–R43
established the mount freeze, corpus/ownership checks and post-merge reality checks. R44–R58 exposed
failure/merge joins, credit idempotency and unreachable remedies; the live ranking was retired.
R59–R112 carried those debts and added the later canonical proposals through P93. Current evidence
belongs in NET STATE and each proposal's record under `plan/proposals.d/`, rather than this historical index.
The durable DR1–DR30 rules remain in NET STATE and §12; closed proposal tombstones retain closure
artifacts. P65's changed-files classifier remains the mount freeze's release condition. A quiet
window never substitutes for a shipped repair, and proposal retirement never proves implementation.

> **Remudero** — the wrangler in charge of the remuda: the hand who manages the worker herd and
> decides which mounts ride today. The orchestrator's own job title. CLI alias `rmd`.
> Domains purchased 2026-07-14. Naming saga + method: D-1.
> **Built in the open from day 1** (G-1) — instance specifics live in a gitignored `local/` overlay.
> **Fleet lives under one root** (§4A): workers are OS-sandboxed to their worktrees; the control
> panel (§7) is one daemon API with desktop + mobile as stateless projections.

## Mission

A plan-stewarding orchestration harness on top of Claude Code. A durable main agent runs the
plan → recon → prompt → implement → review → merge → plan-sync loop against headless Claude Code
workers in git worktrees, escalating to the human like a senior engineer would: rarely, batched,
with options and a recommendation. Open source; runs on a Claude Code subscription; GitHub-native.

**Differentiators vs. the field** (session managers like Claude Squad/Nimbalyst (Crystal's successor — Crystal deprecated 2026-02)/Vibe Kanban/Emdash [research: field-survey-2026-07-16, crystal-deprecated-2026-02];
autonomous-PR tools like Composio AO; control-plane tools like MartinLoop (budget stops, verifier gates, inspectable run receipts) and ivy-tendril (plan lifecycle + verification gates) [research: field-survey-2026-07-16]; native Agent Teams):

1. **Plan stewardship** — MASTER-PLAN.md + tasks.yaml in git is the product; the harness keeps it true.
2. **Provenance gate** — no claim enters a worker prompt without a cited source. Mechanized, not disciplined.
3. **Principles engine** — TDD/DRY/SOLID enforced as deterministic gates + reviewer rubric, not prompt vibes.
4. **Deterministic control plane** — scheduling, trust, budgets, and strikes are code; LLMs never own the loop.
5. **Escalation as GitHub issues** — decisions get provenance, threading, and an audit trail for free.
6. **Durable by design** — native Agent Teams is interactive/ephemeral with documented coordination gaps
   (leads stopping early, task-status lag); Remudero is a daemon that survives restarts and works for days.

COMMODITY BOUNDARY (2026-07-16): parallel-worktree session management is now table stakes — dozens of OSS tools plus Claude Code's NATIVE managed worktrees, workflow primitives, and agent teams [research: cc-native-worktrees-2026, cc-workflows-2026]. The moat is items 1–6 plus the receipts thesis (WS-12), never the concurrency mechanism.

## Operator product direction — delegation, not chat

Muse is useful inspiration for the interaction grammar, not a product specification for Remudero.
The Remudero version is: **Plan → Work → Evidence → Needs me**. A workstream is derived from the
existing git plan, dispatcher frontier, ledger, trace, and receipts; it is not a second goal
database. Background work may continue while the operator is away, but the console reports only
durable state changes, blocked decisions, and authoritative artifacts — never implied activity or
an optimistic success.

The operator-facing contract should make five questions cheap to answer: what changed, what is
running, what is next, what is waiting on me, and which evidence supports this card. `Now`,
`Needs me`, `Plan`, `Activity`, and `Evidence` are projections of the same source-labeled data,
not separate truths. Every projection preserves verified/stale/unavailable/unknown/not-collected,
and every mutation names scope and consequence, revalidates at click time, and ends in a durable
receipt. See W1-T3852 for the bounded public contract that lets a private console compose these
surfaces without copying raw prompts, transcripts, credentials, or account identifiers.

Borrow the trust affordances — explicit permissions, inspectable activity, meaningful-change
thresholds, editable scoped settings, and approval cards — while refusing the consumer-agent
assumptions: no hidden memory, no personal-account identity layer, no chat transcript as system
of record, no silent proactive action, and no browser-held host credential. Research source:
`research:muse-ux-2026-09-20`.

## Self-improvement direction — experiments, not vibes

The harness should improve itself through guarded experiments, not through a model's confidence or
an accepted recommendation being mistaken for success. Every proposed change needs a falsifiable
hypothesis, bounded intervention, source-backed baseline, denominator, observation window, and
rollback path. Acceptance is a human decision; success is a later measured outcome. Missing,
stale, mixed, or below-floor evidence is `unmeasurable`, never a favorable zero.

The operator also needs one conservative incident identity across activity, inbox, evidence, and
regression views. Grouping reduces duplicate cards but never deletes ledger evidence. Resolution is
tied to a shipped artifact, regression requires newer evidence, and snooze ends on a named
condition or new activity. W1-T3853 and W1-T3854 make these rules durable and source-labeled.

## Release bake rule status (W1-T9662)

As researched on 2026-10-21, the operator's **30‑minute bake** has a historical ruling,
but whether it remains a current requirement is **unresolved**. W1-T4529's `origin` records
the 2026-09-24 ruling: a healthy primary bakes a release for 30 minutes before fleet promotion.
Its design requires no crash-loop flag and an unchanged restart count during that window;
an unhealthy bake revokes the release instead.

The implementation is retired, not delivered: W1-T4529 depends on retired W1-T4528's release
tags, which depend on withdrawn W1-T4527's primary identity. See the corresponding shards in
`plan/tasks.d/`. At the inspected checkout, `src/lib/release-tags.ts` and the proposed
`test/the-primary-bakes-a-release-before-the-fleet.test.ts` are absent; `src/lib/deployer.ts`
contains `runDeployCycle` but no `checkReleaseBake`. This is repository evidence, not a live
deployment measurement.

The [October 5 operator-authorized audit](https://github.com/craigoley/remudero/issues/8597#issuecomment-5998083081)
explicitly preserves retirement/deferred-roadmap status and says revival requires a separate
operator decision. Retirement of the implementation does not establish rescission of the
policy. [Merged PR #12048](https://github.com/craigoley/remudero/pull/12048) ratified the research
and conditional planning tasks on October 15; its body explicitly says W1-T9662 is not yet
implemented. It supplies no reaffirmation or rescission of the original requirement.

Disposition: keep the old chain retired. A current operator ruling affirming or rescinding
the requirement remains necessary; the inspected records and GitHub discussion do not settle
it. If reaffirmed, W1-T9663 calls for a fresh task with its own release-tag and primary-identity
prerequisites, rather than revival of W1-T4529. No fleet promotion or runtime enforcement is
claimed by this research.

## NET STATE

### CAPABILITY SNAPSHOT

Derived present-tense capability facts (lane count, cost ceiling, recon cap, ci-gate roster),
machine-owned below — regenerate with `npm run capability-snapshot` after touching a source;
`capability-snapshot:check` (REQUIRED CI check) gates staleness, the generate-cli-reference.mjs
mold (W1-T48) applied here (W1-T383). Intent, rationale and history stay hand-written outside
this block — a generator has no authority over WHY.

<!-- CAPABILITY SNAPSHOT:BEGIN -->
- **Daemon dispatch lanes**: 3 — source: `sweep.dispatchLanes` via `loadPolicy(policyPath(root))` (src/lib/policy.ts, plan/policy.yaml)
- **Daily cost ceiling**: $500 (committed default, no state/ override) — source: `resolveDailyCostCeiling(root, policy)` (src/lib/policy.ts)
- **Recon turn cap**: 40 — source: `RECON_MAX_TURNS` (src/run-task.ts)
- **ci-gate REQUIRED checks**: 29 — ci, lint-plan, depcruise, containment-probe, coverage-ratchet, mutation-ratchet, jscpd-gate, claims, learnings-budget-ratchet, commitlint, rule-checks, api-client-drift, no-hand-rolled-fetch, prompt-surface-gate, License Review, leak-grep, assertion-discrimination, task-id-existence, acceptance-author-gate, head-identity-gate, proof-discrimination, unwired-gate, comment-load-ratchet, source-size, coverage-session-blanking, baseline-monotonic, test-slow, flake-screen, workflow-guard-mutation — source: `REQUIRED` (.github/workflows/ci-gate.yml, job `ci-gate`)
<!-- CAPABILITY SNAPSHOT:END -->

**Restart drain and direct-merge overlap (2026-12-20, W1-T12462)**

- **Open pull requests.** GitHub REST listed 15 open PRs at 22:26 UTC. Their changed-file lists
  and source patches showed no edit to `restartDrainInventory`. Head `8210db2fac` overlaps the
  direct-merge path by changing how `runSweepLightPassCore` records why an eligible plan PR
  did not get a direct-merge attempt. [PR #22969 files](https://github.com/craigoley/remudero/pull/22969/files)
- **Published branches.** `git ls-remote --heads origin` listed 116 heads besides main
  (`3cee9cb6bb`). Local merge-base diffs covered 113 heads, and GitHub REST compare covered
  the updated #22976 head (`01a5d07da5`), which changed author preflight and its test.
  The 114 comparable heads showed no edit to the inventory. Direct-merge overlap included
  #22969's branch, `claude/project-thread-86dd6b` (`8f2d5c88d8`), which adds a task-hold check
  at the merge write, and `run-W1-T17015-1797374202862` (`3e23f01d65`), which changes how
  direct-merge refresh receipts are retained for plan merge safety.
- **Unknown.** Overlap for `heartbeat` and `heartbeat-azure` remains unknown. GitHub REST
  compare found no common ancestor with main for either published tip.

★ **CURRENT R128 (RETRO-1797656264383, 2026-12-19): 40 OBSERVED RUNS, 26 OWNERSHIP-ASSERTED SHIPS, ALL NEW; THE GATHER READS ONE DAY OF A 5.4-DAY WINDOW, AND R127'S PLAN-SYNC IS FOUND ONLY IN GIT.** Verdicts read `handed_off`×14, `incomplete`×12, `merged`×7, `failed`×4, `no_pr`×2 and `blocked_git_fetch`×1. Seven ships are ledger-credit rescues observed `handed_off` and nineteen are GitHub-derived gate-side merges (sixteen observed `handed_off`, three `incomplete`); the census's `merged`×7 are the seven rescues, not seven runs that recorded their own merge (**P47/P73**). None of the 26 repeats R127's entry, so the idempotency key is untested this cycle, not repaired (**P70**, DR-18(i)). The marker is 2026-12-13T17:51Z but the readable corpus starts 2026-12-18T07:53Z: git carries 472 task-subjected merges since the marker, 415 of them before the corpus starts, and the union credits 26 of the 57 after it, so no fleet ship count is published (**P54/P65**, DR-25). R127's plan-sync [#22211](https://github.com/craigoley/remudero/pull/22211) merged under the orientation-regeneration subject and is in neither list, the tenth in a row (**P69/P86**).

★ **CURRENT NET STATE: WS-0 and WS-1 remain shipped; R128 reports a clean open-queue plan-health sweep, and `plan/proposals.d/` holds 59 records (53 open); R128 minted none, and no open record's falsifier artifact has landed.** Coherence reads 190 disagreements over 5,350 shards and 269 monolith records, identical a sixth cycle; no writer PR is named (**P83/P85**). SHIPS-UNWIRED finds no unreached named capability, but it only reaches symbols the plan names. Plan-state truth is **UNEXAMINED** a fifteenth time on 4 phrase-bearing lines (**P87**). No replay ran. Containment and isolation read 0 fires over fifteen markers and the gather again calls both retirement candidates, but read out of band (DR-4) W1-T17414's run ended `failed` at `preflight.containment` at 2026-12-19T01:16Z because `git init -q` failed, the non-execution R127 found twice; the probe did not run, so the zero is not a retirement reading (**P52/P48**, DR-19). `blocked_git_fetch`×1 (wt-sbx-28) is the dispatch claim refusing after `git push` to the sandbox origin timed out at 300 s on an SSL timeout: a correct fail-closed refusal that the gather prints as an unmapped verdict class while its infrastructure section reads "None" (**P42/P52**). The four `failed` runs are pre-open proof refusals (`base-proof-refused`): W1-T14439 and W1-T16675 pass on both head and base (`executed_stale`, each a non-regression claim) and W1-T17161's `unit test:` title resolves to no test (**P78**), while W1-T16596's test fails on its own head and W1-T15830's file lacks the 31-row count its criterion names, both correct refusals. MAST maps `verification`×2 (±0) and `inter-agent`×0 (−1), while `blocked_git_fetch`×1, `failed`×4, `handed_off`×5 and `incomplete`×9 stay unmapped (**P42/P76**). Failed-review mining finds one recurring category, `wiring`, over 2 tasks: W1-T14479's proof supplies the `taskLookup`/`stateDir` production never has (**P93**'s second cycle), and W1-T14519 exceeded its canonical scope while its remaining forwarding through `src/run-task.ts` lies outside it (**P63**). Three goals (G-ci-redesign, G-model-evidence, G-pr-flow) read `null` after-values with cost incomplete: a measurement gap, not a failed remedy (**P90/P48**). No infrastructure event or degraded-success signal was supplied, and no skill draft cleared the floor. LEARNINGS reads 86 with 6 added. Ratification reads 20 approved / 0 reframed over 148,038 rows since 2026-12-11T17:51Z, with 3,003,069 older rows dropped by the read budget (**P48/P54**). D-10's lifetime count reads 5 runs (1,520 killed / 195 survived) after R127's 26, with no FAILURE conclusion; a lifetime total that moves with the read budget is a window reading (**P54/P73**). Recon harvests again ask for task records the checkout lacks (W1-T16731, W1-T14477, W1-T16916, W1-T15353; **P68**) and for write-enabled sessions to save read-only findings (W1-T17429, W1-T17420; **P77**).

G-17's **historical** Architect share is 25 rows / $1.11 notional API-equivalent: 2.1% of 128 rows / $53.91, over 2026-12-18T07:53Z → 12-19T04:47Z, a window that starts more than four days after R127's ended (**P54**). Retro and plan price 0 rows; `inbox_draft` carries 20 / $0.61 (`gpt-6-luna`×12, `gpt-oss-120b`×3, `haiku`×3, `gpt-5-nano`×2) and triage 5 / $0.51 (`gpt-6.2-sol`×5), while calibration prints triage at $0.000 (**P72**). Implement prices 46 verdict rows at $42.86 (`gpt-6.2-sol`×21, `gpt-6.1-sol`×19, `sonnet`×2, one each `gpt-6-luna`, `haiku` and `opus`, one unattributed) against calibration's 21 implement runs at $27.971 (**P73**). Reviewer rows are 57 / $9.94 (`sonnet`×52, `gpt-6.1-sol`×5). The share measures neither authoring quality nor ratification authority, and `assertArchitectAboveWorker` and the mount tiers keep their contract.

★ **CURRENT CALIBRATION:** implement has 21 runs / 3 merged at $1.332 and 1.238 turns per run ($27.971 total); recon reads 10 / 4 ($0.307, 1.4 turns) and diagnose 2 / 0 ($0.794, 2 turns). Implement's own-verdict merges fell from R127's 8 of 17 to 3 of 21 while the union credits nineteen gate-side merges the type table cannot see, so the column measures the run's verdict, not shipping (**P47/P73**). Class `docs` reads 13 / 5 (39%) at $0.401 and for the first time holds an implement run ($0.547, 1 merge) beside recon plus diagnose (12 runs, $4.661, 4 merges); a population of one leaves the routing discount unmeasured (**P72**, DR-21). `src` holds 18 / 2 (11%) at $1.524 ($27.424; 472,628 output tokens, 2.875 turns / 59,079 tokens per merge). Class runs (31) are two fewer than the 33 priced type runs, both at $0 (**P72**). Closure prints docs 16 of 23 (0.696) at $0.498 and src 10 of 25 (0.4) at $3.587 over an open stock of 859; its 26 merges equal the union while the class table credits 7 (**P73**). Design and plan-lint are REFUSED below floor 5, and triage reads 0 of 10. Weekly burn is opus 14 runs / 69 turns / 55.6%, sonnet 32 / 49 / 39.5% and haiku 2 / 6 / 4.8%, with 10 runs unresolved at zero turns (**P72**). Dollars are notional, never weekly-limit burn or billed spend; no routing change follows.

★ **WS-1 COMPLETE + L2 LIVE (2026-07-15).** `rmd daemon` drained SBX-T1/T2/T3 unattended
(#6/#7/#8); the bounded kill-9/restart drill had no duplicate run (W1-T12d, operator-attested).
The Tier-1 security stack runs on remudero (§5A), and the daemon drains its own tasks and retro
(W1-T160/#853). The SHIPPED log carries the PR evidence.
**mounts.yaml (W1-T5) is SHIPPED** — #42, on disk at `.remudero/mounts.yaml`, re-based to a flat-400
tripwire by #90, and routing model + effort by task RISK and CLASS since W1-T167/#606. The calibration
table below is the row that re-bases it — **and the mount table stays FROZEN.**
**★ THE FREEZE (folded by R120; git holds the R32–R57 cut history).** Its release condition is unchanged and
unmet: **P65's CHANGED-FILES CLASSIFIER**, which has not shipped. A release condition is released only by
the thing it names (DR-26), never by a window that read well; a freeze forbids re-BASING, never publishing.
**Deferred commitments:** P33's quarantine list was last carried at 79 `(pr, task)` pairs and is not re-counted by this gather; W2-T2's dry-run, P49's safety-field contradictions and P77's authority remedies remain governed work. **Historical DARK roster folded by R104:** the long per-symbol roster, including frozen R44–R103 readings, is retained in git history rather than asserted as current production state. No wiring repair is claimed by this compression; canonical proposal entries keep their bars and artifacts. The replay runner exists (W1-T2689), but paid `rmd replay-goldens` is opt-in and recorded no run this cycle. The unresolved follow-up chain and R19's P0 request-body/nonce concern remain held; neither is measured by this gather.
**Every proposal's current evidence belongs in its record under `plan/proposals.d/`; the CURRENT paragraphs summarize this gather.**

**R45–R58 each deleted a claim this document had made about ITSELF** (**DR-30**). The lesson kept: *a rung that writes its own exit conditions faster than it scores them accumulates exits that cannot be taken.*
The binding constraint is: **"the harness cannot tell itself whether what it BUILT is running"**.
**★ TURNS 1–22 (R17–R37), FOLDED TO THIS STATEMENT BY R76. Each turn was argued in full in the cycle that
minted it, and git holds the argument.** The harness could not verify what it MEASURED, what it LOOKED
AT, how many runs it made or which clock cut its window. It could print a merge it failed to credit and
build something it did not build. Its own simplifications were uninstrumented, and its own PROSE entered
the corpus its instruments read.
**★ TURNS 23–27 (R38–R42), FOLDED TO THEIR STATEMENTS BY R47 — each was argued in full in the cycle
that minted it, and git holds the argument:** **(23, R38)** *the harness cannot tell that it is doing
the same work twice* — nine of twenty-seven runs were copies and every per-run instrument counted each
as a fresh observation. **(24, R39)** *the harness can construct a state its own rules make impossible
to finish and report it as an ordinary failure* — the defect lives in the CONJUNCTION of two correct
rules, which no per-run column can see. **(25, R40)** *the harness identifies its own work by a NAMING
CONVENTION rather than a key, so anything that can spell a branch name enters its blind spot.*
**(26, R41)** *the ABSENCE of a run-shaped branch is no longer evidence that no work shipped — the
harness measures a LANE and reports it as a FLEET.* **(27, R42)** *a task board with no claim primitive
cannot distinguish collaboration from collision, and will spend a full run to find out after the fact.*
**★ TURNS 28–30 (R43, R46, R47), FOLDED TO THEIR STATEMENTS BY R78. This is the same disposition R47 applied
to turns 23–27 and R71 to turns 31–40. Each was argued in full in the cycle that minted it, and git holds
the argument.** **(28, R43)** *the harness reads its own work exactly once, at the instant it lands, and
never looks again.* W1-T2608/#3611 was correct at merge and wrong sixty seconds later, so a harness that
scores at merge time cannot tell a ship from a regression (**P67**, rule 27). **(29, R46)** *the
harness's most expensive lane has no primary key.* Every retro run was keyed `RETRO`, so one foreign
trailer (#5183) poisoned the whole lane, and the instrument that should catch this is the lane it hit
(**P69**, rule 29). **(30, R47)** *the harness cannot tell that it has already written down what it is
writing down.* 128 of 129 credited pairs re-emitted the previous SHIPPED entry, because a ledger-credit
row carries the reconciler's clock and not the merge's. Diff each credit list against the last one before
appending it (**P70**, rule 30).
**★ TURNS 31–40 (R49–R58), FOLDED TO THEIR STATEMENTS BY R71 — the same disposition R47 applied to turns
23–27; each was argued in full in the cycle that minted it, and git holds the argument.** **(31, R49)**
*a caveat that is per-column and not per-population certifies by omission every sibling it did not mark*
— print, for every derived column, how many rows carried its input (**P72**). **(32, R50)** *the harness
has no INVARIANTS, only outputs* — assert `total ≥ max(member)` beside every aggregate (**P73**).
**(33, R51)** *a quiet channel cannot be told from a dead one, because a re-emission looks exactly like a
report* (**P70/P74**). **(34, R52)** *acquiring the missing evidence changes nothing where no rule
requires two readings to be compared* (P75's tombstone). **(35, R53)** *a JOIN is only information where
something CONSUMES it* — name the rung that acts when a cross-check fails, or print it as DECORATIVE.
**(36, R54)** *a finding whose only exit is retirement measures the drafting of its own bar* — every kill
trigger names an ARTIFACT, never a reading (**P71**). **(37–38, R55–R56)** *a gate a correct
implementation cannot pass is a queue, and a check whose population is AUTHORED rather than DERIVED is an
opinion* — write down one diff that passes each check (**P78/P79**). **(39, R57)** *a throttle whose clock
advances on REFUSAL is a lockout wearing a rate limit's name* — stamp the ALLOWED call only and count the
refusals (**P80**). **(40, R58)** *where a record's clauses go to different readers, the clause no reader
consumes is not a weaker rule, it is not a rule* — wire every task-record field to a consumer or delete
it (**P81**).
**★ EFFECT PRE-REGISTRATIONS (P43(i); folded by R120 — git holds R57's and R78's deletion notices).** The
newest retro scores its predecessor's table, deletes it and registers its own. Every row is a BAND or an
INVARIANT (rule 10), sized on the maximum when the series is volatile (rule 11) and built from a column the
gather already prints (rule 12); each comparative row states its TIE-BREAK, one row's HIT requires movement
(rule 14), and rules 15, 17, 18, 20's corollary, DR-18(i) and DR-21–DR-30 stand. Every table from R43 to R58
was scored or expired, then deleted; R58's seven expired rows count as UNRESOLVABLE ×7, and each row's bar
lives in its canonical entry (P44, P71, P73, P78/P79, P80, P81).

Running calibration: **n=217 · hit 118 · miss 63 · unresolvable 35 · falsified 1** (R70 adds R58's seven expired rows as unresolvable). ★ **`falsified` stays
at exactly one member** — R55-5, the only row this rung has ever retired on its own arm; a column opened
for one outcome and honestly left at one is not a column that has stopped working (P48).
**★ THE DR RULES, FOLDED TO THEIR STATEMENTS BY R40 — every argument was made once, in the cycle that
minted it, and git holds it. Only the current reading travels.**
**(1–3, R16–R18)** *a pre-registration conditioned on undispatched work is a request, not a prediction*
(18/18 such rows UNRESOLVABLE, eighteen cycles, no exceptions) · *name the COVERAGE precondition of your
metric* · *name the INSTRUMENT that will emit the number.*
**(4)** *a retro that reads only its own gather cannot find a hole in its own gather* — R100 found its
window's 7-of-10 overlap with R99 only by diffing against R99's entry. **(5)** *when the instrument
prints a fact in one section and omits it from another, the defect is the JOIN.* **(6)** *verify the
DENOMINATOR out-of-band.* **(7)** *sweep the straddlers.* **(8)** *count the event once and the labels
never.* **(9)** *a correction written inside the section the scanner reads is not a correction — delete
the id, do not annotate it.* **(10)** *register the BAND or the INVARIANT, never last cycle's point* —
15-of-17 lifetime, **and R55 WIDENS it to FALSIFIERS: R53-1's arm named 25–40 runs, the fleet dispatched
15, and the arm could not score in either direction — a falsifier sized on the current point is as
fragile as the prediction it guards.** **(11)** *a scope sized by a volatile measurement is sized on the maximum ever
observed* — vindicated a third time: TASK L, held through a zero window, now reads 6. **(12)** *a
pre-registration scores iff its evidence is already printed.* **(13)** *a shipped FIELD is not a printed
COLUMN.* **(14)** *register at least one row whose HIT requires something to have MOVED* — R32-5 through
R39-5 MISS, eight cycles, and the repeat IS the reading. **(15)** *a row scoring a proposal's bar must
QUOTE that proposal's definition verbatim* — paid a seventh time. **(16)** *PROVE THE ARTIFACT, NOT THE
ATTRIBUTION.* **(17)** *a verbatim bar is not yet a correct bar — also NAME the task classes whose own
deliverable already satisfies it.* **(18)** *a class that empties has not been solved until you check
where its members went.* **(19)** *before retiring a class on its zero, check whether a class still held
would claim the same members* — NECESSARY, never sufficient.
**★ Rules 20–23, FOLDED TO THEIR STATEMENTS BY R40 — each was argued at length once, in the cycle that
minted it, and git holds that argument:**
**(20, R36's)** *CLASS IDENTITY IS REFUTED BY ONE DISJOINT MEMBER AND NEVER CONFIRMED BY AN OVERLAP —
register the test on the member the other class cannot claim.* A full overlap is never evidence of
identity; it is only an absence of counter-evidence. Its corollary forbids banking any identity —
arithmetic or class-membership — whose two sides both read zero.
**(21, R37's)** *AN EXCLUSION CLAUSE IS A SCORING CONVENIENCE, NEVER A FINDING — before excluding a lane
from a row, state what that lane WRITES into the population the row reads.* An exclusion answers *may
this lane be JUDGED by this bar?*, never *does this lane CONTRIBUTE to the population the bar is
computed over?* Its corollary: a row about a producer must INCLUDE the producer, and must declare the
author-confound out loud when the author IS the producer.
**(22, R38's)** *COUNT THE RUNS PER TASK BEFORE AVERAGING OVER RUNS — a duplicate is a fresh denominator
to every per-run instrument and a numerator to none.*
**(23, R39's)** *A GATE'S REMEDY IS PART OF THE GATE — count a block as a defect only after checking
whether its remedy was reachable.* A refusal is only a gate when the reader can ACT on it, and
followability (#3377) is not reachability.

**(24, R40's — FOLDED TO ITS STATEMENT BY R43; the argument was made once, in the cycle that minted it,
and git holds it)** *BEFORE COUNTING A MERGE AS UNCREDITED, PROVE THERE IS A RUN TO CREDIT — A BRANCH
NAME IS A STRING, NOT A KEY.* An uncredited merge and an unrun merge are different objects with
different remedies, and until they are separated every fix aimed at the first is measured on a
population containing the second. Its corollary travels with DR-25: any row counting uncredited work
must state how many of its members have a run at all.

**★ DR-18(i) AND RULE 30, FOLDED TO THEIR STATEMENTS BY R79. This is the same disposition R40 applied to
rules 20–23 and R47 to rules 25–27. Each was argued in full in the cycle that minted it, and git holds the
argument.**
**(DR-18(i), R49's widening of rule 18 — not a new id, because every DR integer must also name a §12
Standing rule and §12 is contiguous 1..30)** *an instrument is not repaired by a run of clean readings.
Before you type "repaired", name the merged PR that changed the writer.* If there is none, write "this
window was covered". The reverse also holds: a stamp that returns is not a regression.
**(30, R47's)** *an append-only record without an idempotency key re-credits the same work in every window
whose marker precedes the reconciler's batch. Diff the list before you append it.* Set-difference this
cycle's PR numbers against the last entry and publish the overlap. Any count over an un-deduplicated
credit list describes batch scheduling, not work.

**★ Rules 28–29, FOLDED TO THEIR STATEMENTS BY R51 — the same disposition R40 applied to rules 20–23 and
R47 to rules 25–27; each was argued at length once, in the cycle that minted it, and git holds that
argument. Only the current reading travels.**
**(28, R44’s)** *A VERDICT CLASS IS NOT A FAILURE CLASS — CHECK WHICH OF ITS MEMBERS MERGED BEFORE YOU
PUBLISH IT AS A TAXONOMY.* Its corollary generalises: an instrument whose only input is another
instrument’s output must publish its input’s error rate beside its own result, or it is laundering.
**(29, R46’s)** *A RUN IDENTIFIER THAT IS CONSTANT ACROSS RUNS IS NOT AN IDENTIFIER — IT IS A COLLISION
THE CREDIT RESOLVER WILL CHARGE YOU FOR, ONE RUN AT A TIME.* Before reading any lane’s credit rate,
check whether its runs share an identifier. **R51 WIDENS THE TEST RATHER THAN THE RULE (P74): also check
whether the lane’s runs are RE-DISPATCHED, because a unique id that is re-issued over time collides with
itself just as thoroughly.** Its corollary stands: the instrument built to catch this is the retro, and
the retro is a lane it happens to.

**★ Rules 25–27, FOLDED TO THEIR STATEMENTS BY R47 — the same disposition R40 applied to rules 20–23;
each was argued at length once, in the cycle that minted it, and git holds that argument:**
**(25, R41’s)** *A PRICE IS ONLY AS WIDE AS THE LANE ITS DENOMINATOR CAN SEE — NAME THE LANE BESIDE
EVERY PER-MERGE FIGURE.* Classify merges by CHANGED FILES, never by branch prefix. Its corollary: a
retro that cannot enumerate the authoring paths may not publish a fleet number at all.
**(26, R42’s)** *A PRE-COMMITTED CONSEQUENCE SURVIVES ITS OWN HIT — RE-REGISTER THE CLAUSE, NEVER
RETIRE IT ON THE READING THAT SPARED YOU.* A clause fires against the author’s convenience and persists
against the author’s relief; after every scored cycle, name each consequence and say whether it fired,
did not fire, or was re-registered.
**(27, R43’s)** *A MERGE RATE MEASURES THE GATE AT ONE INSTANT, NEVER THE WORK — RE-READ THE TRUNK
AFTER THE MERGE.* Every credit instrument here fires at merge time and never again, so a merge is
scored on the world one instant before its own consequences exist. Its corollary is where the cost
hides: the repair is filed by whoever is blocked, not by whoever broke it.

## SHIPPED log

Shipped arcs, keyed by Remudero-Task (Standing rule 13: the proof is a MERGED PR, not prose).
Newest first. Cost/turns from the run ledger.

### RETRO-1797656264383 (2026-12-19, R128) — twenty-six new task ships, seven ledger-credit rescues and nineteen gate-side merges, all on 12-18 → 12-19; R127's plan-sync found only in git, and 415 earlier task merges sit before the readable corpus

The SHIPPED union lists 26 ships and Merged-since-marker 7, PRs #22748–#22823. None repeats R127's entry (#22137–#22181), so all 26 are new; no repeat is no test of the idempotency key (**P70**). Twenty-five print 1–2 turns at $0.057–$3.536, and W1-T16959 prints 50 turns at $2.150, so the turn column is not a cost measure (**P72**).

- **Ledger-credit rescues (7, observed `handed_off`):** **W1-T17386** [#22794](https://github.com/craigoley/remudero/pull/22794) · **W1-T17388** [#22793](https://github.com/craigoley/remudero/pull/22793) · **W1-T17389** [#22795](https://github.com/craigoley/remudero/pull/22795) · **W1-T17378** [#22797](https://github.com/craigoley/remudero/pull/22797) · **W1-T14465** [#22798](https://github.com/craigoley/remudero/pull/22798) · **W1-T14480** [#22800](https://github.com/craigoley/remudero/pull/22800) · **W1-T17409** [#22803](https://github.com/craigoley/remudero/pull/22803). The costliest is W1-T14480 at $3.536; git holds the rest of the prices.
- **GitHub-derived gate-side merges (19; W1-T15613, W1-T16445 and W1-T14469 observed `incomplete`, the rest `handed_off`):** **W1-T17318** [#22748](https://github.com/craigoley/remudero/pull/22748) · **W1-T17314** [#22752](https://github.com/craigoley/remudero/pull/22752) · **W1-T17323** [#22753](https://github.com/craigoley/remudero/pull/22753) · **W1-T15613** [#22758](https://github.com/craigoley/remudero/pull/22758) · **W1-T16445** [#22759](https://github.com/craigoley/remudero/pull/22759) · **W1-T14469** [#22760](https://github.com/craigoley/remudero/pull/22760) · **W1-T17413** [#22804](https://github.com/craigoley/remudero/pull/22804) · **W1-T17408** [#22805](https://github.com/craigoley/remudero/pull/22805) · **W1-T14509** [#22809](https://github.com/craigoley/remudero/pull/22809) · **W1-T17122** [#22810](https://github.com/craigoley/remudero/pull/22810) · **W1-T17410** [#22811](https://github.com/craigoley/remudero/pull/22811) · **W1-T17113** [#22812](https://github.com/craigoley/remudero/pull/22812) · **W1-T14120** [#22813](https://github.com/craigoley/remudero/pull/22813) · **W1-T17414** [#22815](https://github.com/craigoley/remudero/pull/22815) · **W1-T17419** [#22816](https://github.com/craigoley/remudero/pull/22816) · **W1-T16959** [#22817](https://github.com/craigoley/remudero/pull/22817) · **W1-T17424** [#22820](https://github.com/craigoley/remudero/pull/22820) · **W1-T17429** [#22821](https://github.com/craigoley/remudero/pull/22821) · **W1-T17422** [#22823](https://github.com/craigoley/remudero/pull/22823).
- **Found out of band (DR-4; not in the gather):** R127's plan-sync **RETRO-1797198219870** [#22211](https://github.com/craigoley/remudero/pull/22211) merged 2026-12-13T23:36Z under `chore(plan): regenerate docs/ORIENTATION.md`, the tenth in a row (**P69/P86**). Git carries 472 task-subjected merges since the 2026-12-13T17:51Z marker: 415 land before the gather's readable corpus starts (2026-12-18T07:53Z), and the union credits 26 of the 57 after it (**P54/P65**, DR-25).
- **Credit limits:** W1-T17414's `failed` run (-1797642888168, `git init -q` at `preflight.containment`) is refused for #22815, which its sibling run -1797648346542 is credited for (**P74/P62**).

### RETRO-1797198219870 … RETRO-1790196348012 (2026-09-23 → 12-13, R127 … R70) — every task ship, plan-sync, triage close and run-less trailered merge each cycle listed — ★ FIFTY-EIGHT ENTRIES FOLDED INTO ONE BY R73–R128

R127 (folded by R128 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R127** logged nineteen new task ships after one repeat of R126 (**P70**), all observed `handed_off`, and found R126's plan-sync **RETRO-1797141362511** [#22157](https://github.com/craigoley/remudero/pull/22157) only in git (**P69/P86**). Ledger-credit rescues: **W1-T12890** [#22137](https://github.com/craigoley/remudero/pull/22137) · **W1-T15264** [#22138](https://github.com/craigoley/remudero/pull/22138) · **W1-T13405** [#22139](https://github.com/craigoley/remudero/pull/22139) · **W1-T13398** [#22140](https://github.com/craigoley/remudero/pull/22140) · **W1-T13465** [#22141](https://github.com/craigoley/remudero/pull/22141) · **W1-T13525** [#22145](https://github.com/craigoley/remudero/pull/22145) · **W1-T16777** [#22151](https://github.com/craigoley/remudero/pull/22151) · **W1-T15144** [#22160](https://github.com/craigoley/remudero/pull/22160) · **W1-T13819** [#22161](https://github.com/craigoley/remudero/pull/22161) · **W1-T15249** [#22162](https://github.com/craigoley/remudero/pull/22162) · **W1-T13847** [#22163](https://github.com/craigoley/remudero/pull/22163) · **W1-T13800** [#22164](https://github.com/craigoley/remudero/pull/22164) · **W1-T15684** [#22165](https://github.com/craigoley/remudero/pull/22165) · **W1-T14275** [#22168](https://github.com/craigoley/remudero/pull/22168) · **W1-T14257** [#22169](https://github.com/craigoley/remudero/pull/22169) · **W1-T15143** [#22170](https://github.com/craigoley/remudero/pull/22170) · **W1-T14379** [#22172](https://github.com/craigoley/remudero/pull/22172) · **W1-T14560** [#22174](https://github.com/craigoley/remudero/pull/22174) · **W1-T14792** [#22181](https://github.com/craigoley/remudero/pull/22181). Repeat of R126: **W1-T16764** [#22147](https://github.com/craigoley/remudero/pull/22147). Task merges in neither list (**P65**): W1-T14053 #22135 · W1-T16797 #22150 · W1-T16813 #22154 · W1-T16788 #22155 · W1-T16812 #22156 · W1-T16815 #22175 · W1-T16849 #22184 · W1-T16853 #22186 · W1-T16852 #22188.

R126 (folded by R127 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R126** logged three new task ships after five repeats of R125 (**P70**), all observed `handed_off`, and found R125's plan-sync **RETRO-1797107066061** [#22126](https://github.com/craigoley/remudero/pull/22126) only in git (**P69/P86**). Ledger-credit rescues: **W1-T13382** [#22113](https://github.com/craigoley/remudero/pull/22113) · **W1-T16744** [#22134](https://github.com/craigoley/remudero/pull/22134). GitHub-derived gate-side merge: **W1-T16764** [#22147](https://github.com/craigoley/remudero/pull/22147). Task merges in neither list (**P65**): W1-T15703 #22074 · W1-T11164 #22075 · W1-T16666 #22100 · W1-T16732 #22101 · W1-T16733 #22103 · W1-T16758 #22116 · W1-T13946 #22118 · W1-T16784 #22119 · W1-T15152 #22120 · W1-T16785 #22121 · W1-T16786 #22122 · W1-T16787 #22123 · W1-T16747 #22131 · W1-T16791 #22132.

R125 (folded by R126 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R125** logged twenty-two new task ships after seven repeats of R124 (**P70**), all observed `handed_off`, and found R124's plan-sync **RETRO-1797024437732** [#22055](https://github.com/craigoley/remudero/pull/22055) only in git (**P69/P86**). Ledger-credit rescues: **W1-T13375** [#22104](https://github.com/craigoley/remudero/pull/22104) · **W1-T14357** [#22084](https://github.com/craigoley/remudero/pull/22084) · **W1-T14446** [#22062](https://github.com/craigoley/remudero/pull/22062) · **W1-T15149** [#22064](https://github.com/craigoley/remudero/pull/22064) · **W1-T15341** [#22018](https://github.com/craigoley/remudero/pull/22018) · **W1-T15525** [#22080](https://github.com/craigoley/remudero/pull/22080) · **W1-T15656** [#22083](https://github.com/craigoley/remudero/pull/22083) · **W1-T15804** [#22048](https://github.com/craigoley/remudero/pull/22048) · **W1-T15909** [#22110](https://github.com/craigoley/remudero/pull/22110) · **W1-T15973** [#22087](https://github.com/craigoley/remudero/pull/22087) · **W1-T16050** [#22107](https://github.com/craigoley/remudero/pull/22107) · **W1-T16377** [#22085](https://github.com/craigoley/remudero/pull/22085) · **W1-T16378** [#22090](https://github.com/craigoley/remudero/pull/22090) · **W1-T16626** [#22068](https://github.com/craigoley/remudero/pull/22068) · **W1-T16627** [#22081](https://github.com/craigoley/remudero/pull/22081) · **W1-T16628** [#22065](https://github.com/craigoley/remudero/pull/22065) · **W1-T16629** [#22088](https://github.com/craigoley/remudero/pull/22088) · **W1-T16657** [#22067](https://github.com/craigoley/remudero/pull/22067) · **W1-T16714** [#22091](https://github.com/craigoley/remudero/pull/22091). GitHub-derived gate-side merges: **W1-T13558** [#22115](https://github.com/craigoley/remudero/pull/22115) · **W1-T15795** [#22093](https://github.com/craigoley/remudero/pull/22093) · **W1-T16367** [#22106](https://github.com/craigoley/remudero/pull/22106).

R124 (folded by R125 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R124** logged eighteen new task ships with 0 repeats of R123 (**P70**), all observed `handed_off`, and found R123's plan-sync **RETRO-1796905701692** [#21988](https://github.com/craigoley/remudero/pull/21988) only in git (**P69/P86**). Ledger-credit rescues: **W1-T15089** [#22002](https://github.com/craigoley/remudero/pull/22002) · **W1-T14395** [#22003](https://github.com/craigoley/remudero/pull/22003) · **W1-T15246** [#22005](https://github.com/craigoley/remudero/pull/22005) · **W1-T15350** [#22006](https://github.com/craigoley/remudero/pull/22006) · **W1-T15539** [#22009](https://github.com/craigoley/remudero/pull/22009) · **W1-T15338** [#22012](https://github.com/craigoley/remudero/pull/22012) · **W1-T15588** [#22015](https://github.com/craigoley/remudero/pull/22015) · **W1-T15604** [#22017](https://github.com/craigoley/remudero/pull/22017) · **W1-T15687** [#22026](https://github.com/craigoley/remudero/pull/22026) · **W1-T15113** [#22029](https://github.com/craigoley/remudero/pull/22029) · **W1-T15824** [#22031](https://github.com/craigoley/remudero/pull/22031) · **W1-T15610** [#22036](https://github.com/craigoley/remudero/pull/22036) · **W1-T15787** [#22038](https://github.com/craigoley/remudero/pull/22038) · **W1-T15829** [#22039](https://github.com/craigoley/remudero/pull/22039) · **W1-T15224** [#22046](https://github.com/craigoley/remudero/pull/22046). GitHub-derived gate-side merges: **W1-T15536** [#22010](https://github.com/craigoley/remudero/pull/22010) · **W1-T15571** [#22013](https://github.com/craigoley/remudero/pull/22013) · **W1-T16625** [#22049](https://github.com/craigoley/remudero/pull/22049).

R123 (folded by R124 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R123** logged twenty-nine new task ships with 0 repeats of R122 (**P70**), 27 ledger-credit rescues and 2 gate-side merges, and found R122's plan-sync only in git: **W1-T13396** [#21923](https://github.com/craigoley/remudero/pull/21923) · **W1-T14397** [#21951](https://github.com/craigoley/remudero/pull/21951) · **W1-T14398** [#21962](https://github.com/craigoley/remudero/pull/21962) · **W1-T14632** [#21937](https://github.com/craigoley/remudero/pull/21937) · **W1-T14671** [#21930](https://github.com/craigoley/remudero/pull/21930) · **W1-T14672** [#21933](https://github.com/craigoley/remudero/pull/21933) · **W1-T14833** [#21952](https://github.com/craigoley/remudero/pull/21952) · **W1-T15017** [#21936](https://github.com/craigoley/remudero/pull/21936) · **W1-T15064** [#21931](https://github.com/craigoley/remudero/pull/21931) · **W1-T15158** [#21946](https://github.com/craigoley/remudero/pull/21946) · **W1-T15466** [#21924](https://github.com/craigoley/remudero/pull/21924) · **W1-T15484** [#21949](https://github.com/craigoley/remudero/pull/21949) · **W1-T15816** [#21948](https://github.com/craigoley/remudero/pull/21948) · **W1-T15817** [#21921](https://github.com/craigoley/remudero/pull/21921) · **W1-T15819** [#21947](https://github.com/craigoley/remudero/pull/21947) · **W1-T15897** [#21928](https://github.com/craigoley/remudero/pull/21928) · **W1-T15900** [#21922](https://github.com/craigoley/remudero/pull/21922) · **W1-T15903** [#21929](https://github.com/craigoley/remudero/pull/21929) · **W1-T16237** [#21960](https://github.com/craigoley/remudero/pull/21960) · **W1-T16242** [#21955](https://github.com/craigoley/remudero/pull/21955) · **W1-T16243** [#21957](https://github.com/craigoley/remudero/pull/21957) · **W1-T16276** [#21963](https://github.com/craigoley/remudero/pull/21963) · **W1-T16295** [#21959](https://github.com/craigoley/remudero/pull/21959) · **W1-T16298** [#21920](https://github.com/craigoley/remudero/pull/21920) · **W1-T16311** [#21970](https://github.com/craigoley/remudero/pull/21970) · **W1-T16312** [#21956](https://github.com/craigoley/remudero/pull/21956) · **W1-T16313** [#21958](https://github.com/craigoley/remudero/pull/21958) · **W1-T16238** [#21974](https://github.com/craigoley/remudero/pull/21974) · **W1-T16299** [#21973](https://github.com/craigoley/remudero/pull/21973) · R122's plan-sync **RETRO-1795506791165** [#20644](https://github.com/craigoley/remudero/pull/20644).

R122 (folded by R123 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R122** logged two new task ships after 12 union repeats of R121 (**P70**), and found R121's plan-sync only in git: **W1-T12173** [#20625](https://github.com/craigoley/remudero/pull/20625) · **W1-T14600** [#20623](https://github.com/craigoley/remudero/pull/20623) · R121's plan-sync **RETRO-1795500330507** [#20636](https://github.com/craigoley/remudero/pull/20636).

R121 (folded by R122 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R121** logged twenty-four new ledger-credit rescues of runs observed `handed_off`, with 0 repeats (**P70**), and found R120's plan-sync and a refused task ship only in git: **W1-T13414** [#20458](https://github.com/craigoley/remudero/pull/20458) · **W1-T13049** [#20457](https://github.com/craigoley/remudero/pull/20457) · **W1-T13057** [#20459](https://github.com/craigoley/remudero/pull/20459) · **W1-T12169** [#20463](https://github.com/craigoley/remudero/pull/20463) · **W1-T12151** [#20464](https://github.com/craigoley/remudero/pull/20464) · **W1-T13160** [#20471](https://github.com/craigoley/remudero/pull/20471) · **W1-T13096** [#20479](https://github.com/craigoley/remudero/pull/20479) · **W1-T12260** [#20493](https://github.com/craigoley/remudero/pull/20493) · **W1-T13098** [#20504](https://github.com/craigoley/remudero/pull/20504) · **W1-T13988** [#20505](https://github.com/craigoley/remudero/pull/20505) · **W1-T12152** [#20508](https://github.com/craigoley/remudero/pull/20508) · **W1-T13462** [#20516](https://github.com/craigoley/remudero/pull/20516) · **W1-T13099** [#20521](https://github.com/craigoley/remudero/pull/20521) · **W1-T13128** [#20522](https://github.com/craigoley/remudero/pull/20522) · **W1-T13100** [#20523](https://github.com/craigoley/remudero/pull/20523) · **W1-T13101** [#20535](https://github.com/craigoley/remudero/pull/20535) · **W1-T13989** [#20547](https://github.com/craigoley/remudero/pull/20547) · **W1-T12232** [#20552](https://github.com/craigoley/remudero/pull/20552) · **W1-T13102** [#20558](https://github.com/craigoley/remudero/pull/20558) · **W1-T13104** [#20564](https://github.com/craigoley/remudero/pull/20564) · **W1-T10832** [#20566](https://github.com/craigoley/remudero/pull/20566) · **W1-T10842** [#20572](https://github.com/craigoley/remudero/pull/20572) · **W1-T12261** [#20574](https://github.com/craigoley/remudero/pull/20574) · **W1-T13105** [#20611](https://github.com/craigoley/remudero/pull/20611) · R120's plan-sync **RETRO-1795425163960** [#20462](https://github.com/craigoley/remudero/pull/20462) · **W1-T12227** [#20524](https://github.com/craigoley/remudero/pull/20524) (trailer refused to a sibling run, **P74**).

R120 (folded by R121 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R120** logged eight new task ships after 45 repeats of R119 (**P70**), five of them GitHub-derived gate-side merges, and found R119's plan-sync only in git: **W1-T13397** [#20426](https://github.com/craigoley/remudero/pull/20426) · **W1-T12439** [#20429](https://github.com/craigoley/remudero/pull/20429) · **W1-T12443** [#20434](https://github.com/craigoley/remudero/pull/20434) · **W1-T12441** [#20433](https://github.com/craigoley/remudero/pull/20433) · **W1-T13967** [#20439](https://github.com/craigoley/remudero/pull/20439) · **W1-T11976** [#20440](https://github.com/craigoley/remudero/pull/20440) · **W1-T12445** [#20443](https://github.com/craigoley/remudero/pull/20443) · **W1-T12468** [#20446](https://github.com/craigoley/remudero/pull/20446) · R119's plan-sync **RETRO-1795415201530** [#20445](https://github.com/craigoley/remudero/pull/20445).

R119 (folded by R120 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R119** logged forty-eight new ledger-credit rescues with 0 repeats (**P70**), and found R118's plan-sync only in git: **W1-T11112** [#20049](https://github.com/craigoley/remudero/pull/20049) · **W1-T13757** [#20063](https://github.com/craigoley/remudero/pull/20063) · **W1-T11113** [#20077](https://github.com/craigoley/remudero/pull/20077) · **W1-T11159** [#20127](https://github.com/craigoley/remudero/pull/20127) · **W1-T14147** [#20129](https://github.com/craigoley/remudero/pull/20129) · **W1-T13763** [#20131](https://github.com/craigoley/remudero/pull/20131) · **W1-T11160** [#20162](https://github.com/craigoley/remudero/pull/20162) · **W1-T13131** [#20179](https://github.com/craigoley/remudero/pull/20179) · **W1-T13204** [#20173](https://github.com/craigoley/remudero/pull/20173) · **W1-T11334** [#20174](https://github.com/craigoley/remudero/pull/20174) · **W1-T13698** [#20187](https://github.com/craigoley/remudero/pull/20187) · **W1-T11394** [#20192](https://github.com/craigoley/remudero/pull/20192) · **W1-T13551** [#20191](https://github.com/craigoley/remudero/pull/20191) · **W1-T11395** [#20199](https://github.com/craigoley/remudero/pull/20199) · **W1-T11396** [#20218](https://github.com/craigoley/remudero/pull/20218) · **W1-T13527** [#20231](https://github.com/craigoley/remudero/pull/20231) · **W1-T13156** [#20247](https://github.com/craigoley/remudero/pull/20247) · **W1-T13211** [#20256](https://github.com/craigoley/remudero/pull/20256) · **W1-T13208** [#20266](https://github.com/craigoley/remudero/pull/20266) · **W1-T12032** [#20281](https://github.com/craigoley/remudero/pull/20281) · **W1-T10408** [#20287](https://github.com/craigoley/remudero/pull/20287) · **W1-T12883** [#20303](https://github.com/craigoley/remudero/pull/20303) · **W1-T13216** [#20293](https://github.com/craigoley/remudero/pull/20293) · **W1-T12281** [#20294](https://github.com/craigoley/remudero/pull/20294) · **W1-T13239** [#20301](https://github.com/craigoley/remudero/pull/20301) · **W1-T13377** [#20305](https://github.com/craigoley/remudero/pull/20305) · **W1-T13286** [#20314](https://github.com/craigoley/remudero/pull/20314) · **W1-T13448** [#20312](https://github.com/craigoley/remudero/pull/20312) · **W1-T13379** [#20318](https://github.com/craigoley/remudero/pull/20318) · **W1-T13449** [#20317](https://github.com/craigoley/remudero/pull/20317) · **W1-T12296** [#20324](https://github.com/craigoley/remudero/pull/20324) · **W1-T13148** [#20326](https://github.com/craigoley/remudero/pull/20326) · **W1-T12427** [#20330](https://github.com/craigoley/remudero/pull/20330) · **W1-T12428** [#20332](https://github.com/craigoley/remudero/pull/20332) · **W1-T13356** [#20335](https://github.com/craigoley/remudero/pull/20335) · **W1-T14143** [#20341](https://github.com/craigoley/remudero/pull/20341) · **W1-T13287** [#20339](https://github.com/craigoley/remudero/pull/20339) · **W1-T13461** [#20345](https://github.com/craigoley/remudero/pull/20345) · **W1-T13095** [#20359](https://github.com/craigoley/remudero/pull/20359) · **W1-T14174** [#20366](https://github.com/craigoley/remudero/pull/20366) · **W1-T12429** [#20378](https://github.com/craigoley/remudero/pull/20378) · **W1-T12431** [#20385](https://github.com/craigoley/remudero/pull/20385) · **W1-T14154** [#20392](https://github.com/craigoley/remudero/pull/20392) · **W1-T13413** [#20407](https://github.com/craigoley/remudero/pull/20407) · **W1-T13463** [#20413](https://github.com/craigoley/remudero/pull/20413) · **W1-T12433** [#20415](https://github.com/craigoley/remudero/pull/20415) · **W1-T12436** [#20420](https://github.com/craigoley/remudero/pull/20420) · **W1-T12446** [#20423](https://github.com/craigoley/remudero/pull/20423) · plan-sync **RETRO-1794994975294** [#19361](https://github.com/craigoley/remudero/pull/19361); RETRO-1795107916886's [#19732](https://github.com/craigoley/remudero/pull/19732) landed with no plan edit.

R118 (folded by R119 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R118** logged three new task ships after 32 rescue and 20 union repeats of R116–R117 (**P70**), and found R117's plan-sync only in git: **W1-T12891** [#19339](https://github.com/craigoley/remudero/pull/19339) · **W1-T12838** [#19347](https://github.com/craigoley/remudero/pull/19347) · **W1-T13158** [#19304](https://github.com/craigoley/remudero/pull/19304) · plan-sync **RETRO-1794984931294** [#19349](https://github.com/craigoley/remudero/pull/19349).

R117 (folded by R118 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R117** logged sixteen new task ships after 27 task and 13 union repeats of R116 (**P70**), and found R116's plan-sync only in git: **W1-T12114** [#19014](https://github.com/craigoley/remudero/pull/19014) · **W1-T13276** [#19043](https://github.com/craigoley/remudero/pull/19043) · **W1-T12939** [#19062](https://github.com/craigoley/remudero/pull/19062) · **W1-T12837** [#19084](https://github.com/craigoley/remudero/pull/19084) · **W1-T9521** [#19101](https://github.com/craigoley/remudero/pull/19101) · **W1-T9614** [#19109](https://github.com/craigoley/remudero/pull/19109) · **W1-T9629** [#19116](https://github.com/craigoley/remudero/pull/19116) · **W1-T9630** [#19129](https://github.com/craigoley/remudero/pull/19129) · **W1-T12115** [#19134](https://github.com/craigoley/remudero/pull/19134) · **W1-T9666** [#19146](https://github.com/craigoley/remudero/pull/19146) · **W1-T9938** [#19166](https://github.com/craigoley/remudero/pull/19166) · **W1-T10900** [#19222](https://github.com/craigoley/remudero/pull/19222) · **W1-T10111** [#19247](https://github.com/craigoley/remudero/pull/19247) · **W1-T13518** [#19289](https://github.com/craigoley/remudero/pull/19289) · **W1-T12884** [#19053](https://github.com/craigoley/remudero/pull/19053) · **W1-T12825** [#19145](https://github.com/craigoley/remudero/pull/19145) · **RETRO-1794910536332** [#19077](https://github.com/craigoley/remudero/pull/19077).

R116 (folded by R117 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R116** logged thirty-nine new task ships and two gate-side merges after 14 task and 2 triage repeats of R115 (**P70**): **W1-T12528** [#18674](https://github.com/craigoley/remudero/pull/18674) · **W1-T12146** [#18684](https://github.com/craigoley/remudero/pull/18684) · **W1-T12527** [#18689](https://github.com/craigoley/remudero/pull/18689) · **W1-T12231** [#18701](https://github.com/craigoley/remudero/pull/18701) · **W1-T12257** [#18705](https://github.com/craigoley/remudero/pull/18705) · **W1-T12269** [#18712](https://github.com/craigoley/remudero/pull/18712) · **W1-T12215** [#18711](https://github.com/craigoley/remudero/pull/18711) · **W1-T11790** [#18734](https://github.com/craigoley/remudero/pull/18734) · **W1-T4952** [#18760](https://github.com/craigoley/remudero/pull/18760) · **W1-T12707** [#18775](https://github.com/craigoley/remudero/pull/18775) · **W1-T12188** [#18785](https://github.com/craigoley/remudero/pull/18785) · **W1-T13036** [#18806](https://github.com/craigoley/remudero/pull/18806) · **W1-T12943** [#18808](https://github.com/craigoley/remudero/pull/18808) · **W1-T12835** [#18820](https://github.com/craigoley/remudero/pull/18820) · **W1-T12836** [#18821](https://github.com/craigoley/remudero/pull/18821) · **W1-T12834** [#18824](https://github.com/craigoley/remudero/pull/18824) · **W1-T12531** [#18825](https://github.com/craigoley/remudero/pull/18825) · **W1-T12072** [#18822](https://github.com/craigoley/remudero/pull/18822) · **W1-T7766** [#18833](https://github.com/craigoley/remudero/pull/18833) · **W1-T8471** [#18835](https://github.com/craigoley/remudero/pull/18835) · **W1-T9108** [#18837](https://github.com/craigoley/remudero/pull/18837) · **W1-T9271** [#18838](https://github.com/craigoley/remudero/pull/18838) · **W1-T9275** [#18843](https://github.com/craigoley/remudero/pull/18843) · **W1-T9408** [#18847](https://github.com/craigoley/remudero/pull/18847) · **W1-T9511** [#18851](https://github.com/craigoley/remudero/pull/18851) · **W1-T12839** [#18864](https://github.com/craigoley/remudero/pull/18864) · **W1-T9562** [#18866](https://github.com/craigoley/remudero/pull/18866) · **W1-T9870** [#18934](https://github.com/craigoley/remudero/pull/18934) · **W1-T10756** [#18985](https://github.com/craigoley/remudero/pull/18985) · **W1-T9520** [#18972](https://github.com/craigoley/remudero/pull/18972) · **W1-T13224** [#18977](https://github.com/craigoley/remudero/pull/18977) · **W1-T9588** [#19024](https://github.com/craigoley/remudero/pull/19024) · **W1-T10423** [#19029](https://github.com/craigoley/remudero/pull/19029) · **W1-T13215** [#19047](https://github.com/craigoley/remudero/pull/19047) · **W1-T11975** [#18539](https://github.com/craigoley/remudero/pull/18539) · **W1-T10661** [#18679](https://github.com/craigoley/remudero/pull/18679) · **W1-T12075** [#18729](https://github.com/craigoley/remudero/pull/18729) · **W1-T11816** [#18740](https://github.com/craigoley/remudero/pull/18740) · **W1-T7703** [#18779](https://github.com/craigoley/remudero/pull/18779) · **RETRO-1794737755052** [#18670](https://github.com/craigoley/remudero/pull/18670) · **TRIAGE-automation-incident-template-signature-20261029** [#18801](https://github.com/craigoley/remudero/pull/18801).

R115 (folded by R116 to ids and links; git holds the prices, turns, observed verdicts and credit notes). **R115** logged forty-eight ledger-credit rescues after a ~40-day marker gap with 0 repeats (**P70**): **W1-T11814** [#18225](https://github.com/craigoley/remudero/pull/18225) · **W1-T11014** [#18227](https://github.com/craigoley/remudero/pull/18227) · **W1-T12229** [#18250](https://github.com/craigoley/remudero/pull/18250) · **W1-T11864** [#18244](https://github.com/craigoley/remudero/pull/18244) · **W1-T12253** [#18264](https://github.com/craigoley/remudero/pull/18264) · **W1-T12161** [#18278](https://github.com/craigoley/remudero/pull/18278) · **W1-T11168** [#18281](https://github.com/craigoley/remudero/pull/18281) · **W1-T12073** [#18279](https://github.com/craigoley/remudero/pull/18279) · **W1-T12254** [#18293](https://github.com/craigoley/remudero/pull/18293) · **W1-T12144** [#18292](https://github.com/craigoley/remudero/pull/18292) · **W1-T12142** [#18296](https://github.com/craigoley/remudero/pull/18296) · **W1-T12147** [#18303](https://github.com/craigoley/remudero/pull/18303) · **W1-T12175** [#18315](https://github.com/craigoley/remudero/pull/18315) · **W1-T12177** [#18305](https://github.com/craigoley/remudero/pull/18305) · **W1-T12149** [#18339](https://github.com/craigoley/remudero/pull/18339) · **W1-T12125** [#18342](https://github.com/craigoley/remudero/pull/18342) · **W1-T12164** [#18401](https://github.com/craigoley/remudero/pull/18401) · **W1-T12456** [#18398](https://github.com/craigoley/remudero/pull/18398) · **W1-T12280** [#18448](https://github.com/craigoley/remudero/pull/18448) · **W1-T12291** [#18465](https://github.com/craigoley/remudero/pull/18465) · **W1-T12312** [#18467](https://github.com/craigoley/remudero/pull/18467) · **W1-T12298** [#18474](https://github.com/craigoley/remudero/pull/18474) · **W1-T12339** [#18484](https://github.com/craigoley/remudero/pull/18484) · **W1-T12300** [#18487](https://github.com/craigoley/remudero/pull/18487) · **W1-T12387** [#18507](https://github.com/craigoley/remudero/pull/18507) · **W1-T12504** [#18554](https://github.com/craigoley/remudero/pull/18554) · **W1-T12060** [#18263](https://github.com/craigoley/remudero/pull/18263) · **W1-T12217** [#18378](https://github.com/craigoley/remudero/pull/18378) · **W1-T12138** [#18390](https://github.com/craigoley/remudero/pull/18390) · **W1-T12285** [#18446](https://github.com/craigoley/remudero/pull/18446) · **W1-T12174** [#18455](https://github.com/craigoley/remudero/pull/18455) · **W1-T12324** [#18488](https://github.com/craigoley/remudero/pull/18488) · **W1-T12358** [#18504](https://github.com/craigoley/remudero/pull/18504) · **W1-T12355** [#18502](https://github.com/craigoley/remudero/pull/18502) · **W1-T12374** [#18503](https://github.com/craigoley/remudero/pull/18503) · **W1-T12411** [#18509](https://github.com/craigoley/remudero/pull/18509) · **W1-T12426** [#18508](https://github.com/craigoley/remudero/pull/18508) · **W1-T12405** [#18513](https://github.com/craigoley/remudero/pull/18513) · **W1-T12406** [#18514](https://github.com/craigoley/remudero/pull/18514) · **W1-T12461** [#18512](https://github.com/craigoley/remudero/pull/18512) · **W1-T12452** [#18522](https://github.com/craigoley/remudero/pull/18522) · **W1-T11938** [#18536](https://github.com/craigoley/remudero/pull/18536) · **W1-T12258** [#18545](https://github.com/craigoley/remudero/pull/18545) · **W1-T12158** [#18547](https://github.com/craigoley/remudero/pull/18547) · **W1-T12116** [#18410](https://github.com/craigoley/remudero/pull/18410) · **W1-T12263** [#18416](https://github.com/craigoley/remudero/pull/18416) · **W1-T12117** [#18422](https://github.com/craigoley/remudero/pull/18422) · **W1-T12346** [#18493](https://github.com/craigoley/remudero/pull/18493). Its three gate-side triage merges were **TRIAGE-automation-external-payload-contracts-20261029** [#18643](https://github.com/craigoley/remudero/pull/18643) · **TRIAGE-fb-dep-review-2c0184950469bc3f** [#18627](https://github.com/craigoley/remudero/pull/18627) · **TRIAGE-fb-dep-review-4907ce44ff3c0c16** [#18282](https://github.com/craigoley/remudero/pull/18282). Five sibling-run trailers were refused (**P74**).

R112–R114 (folded by R115 to ids and links; git holds the prices, turns and per-ship credit notes). **R114** logged fifteen Merged-since-marker ships after 3 union repeats of R113 (#9471/#9499/#9500, **P70**): **W1-T5658** [#9517](https://github.com/craigoley/remudero/pull/9517) · **W1-T5731** [#9515](https://github.com/craigoley/remudero/pull/9515) · **W1-T5733** [#9514](https://github.com/craigoley/remudero/pull/9514) · **W1-T5659** [#9521](https://github.com/craigoley/remudero/pull/9521) · **W1-T5741** [#9522](https://github.com/craigoley/remudero/pull/9522) · **W1-T5744** [#9520](https://github.com/craigoley/remudero/pull/9520) · **W1-T5661** [#9524](https://github.com/craigoley/remudero/pull/9524) · **W1-T5721** [#9525](https://github.com/craigoley/remudero/pull/9525) · **W1-T5747** [#9529](https://github.com/craigoley/remudero/pull/9529) · **W1-T5764** [#9526](https://github.com/craigoley/remudero/pull/9526) · **W1-T5766** [#9531](https://github.com/craigoley/remudero/pull/9531) · **W1-T5696** [#9534](https://github.com/craigoley/remudero/pull/9534) · **W1-T5780** [#9533](https://github.com/craigoley/remudero/pull/9533) · **W1-T5807** [#9536](https://github.com/craigoley/remudero/pull/9536) · **W1-T5827** [#9538](https://github.com/craigoley/remudero/pull/9538), plus five union additions: **W1-T5653** [#9497](https://github.com/craigoley/remudero/pull/9497) · **W1-T5657** [#9508](https://github.com/craigoley/remudero/pull/9508) · **W1-T5710** [#9509](https://github.com/craigoley/remudero/pull/9509) · **W1-T5730** [#9510](https://github.com/craigoley/remudero/pull/9510) · **W1-T5843** [#9541](https://github.com/craigoley/remudero/pull/9541) (#9541 GitHub-confirmed gate-side; #9543 excluded for an unknown merge time; earlier runs refused on #9509 and #9534, **P74**). **R113** logged six: **W1-T5633** [#9471](https://github.com/craigoley/remudero/pull/9471) · **W1-T5652** [#9486](https://github.com/craigoley/remudero/pull/9486) · **W1-T5708** [#9483](https://github.com/craigoley/remudero/pull/9483) · **W1-T5707** [#9496](https://github.com/craigoley/remudero/pull/9496) · **W1-T5974** [#9500](https://github.com/craigoley/remudero/pull/9500) · **W1-T5722** [#9499](https://github.com/craigoley/remudero/pull/9499) (six earlier W1-T5707 runs refused), plus the union addition **W1-T5538** [#9450](https://github.com/craigoley/remudero/pull/9450). **R112** logged one new ship, **W1-T5535** [#9436](https://github.com/craigoley/remudero/pull/9436); its other entries were R111 repeats (**P70**).

R103–R111 (folded by R108 and R110–R113 to ids and links; git holds the prices, turns, verdicts and per-ship notes). **R111** logged twenty-six new ships after 3 repeats of R110 (#9273/#9276/#9286, **P70**), every one a ledger-credit rescue: **W1-T5374** [#9301](https://github.com/craigoley/remudero/pull/9301) (**P74**) · **W1-T5688** [#9311](https://github.com/craigoley/remudero/pull/9311) · **W1-T5801** [#9310](https://github.com/craigoley/remudero/pull/9310) · **W1-T5660** [#9313](https://github.com/craigoley/remudero/pull/9313) · **W1-T5140** [#9319](https://github.com/craigoley/remudero/pull/9319) · **W1-T5785** [#9326](https://github.com/craigoley/remudero/pull/9326) · **W1-T5662** [#9327](https://github.com/craigoley/remudero/pull/9327) · **W1-T5859** [#9331](https://github.com/craigoley/remudero/pull/9331) · **W1-T5863** [#9332](https://github.com/craigoley/remudero/pull/9332) · **W1-T5681** [#9335](https://github.com/craigoley/remudero/pull/9335) · **W1-T5838** [#9334](https://github.com/craigoley/remudero/pull/9334) · **W1-T5227** [#9336](https://github.com/craigoley/remudero/pull/9336) · **W1-T5693** [#9337](https://github.com/craigoley/remudero/pull/9337) · **W1-T5285** [#9362](https://github.com/craigoley/remudero/pull/9362) · **W1-T5701** [#9353](https://github.com/craigoley/remudero/pull/9353) · **W1-T5520** [#9382](https://github.com/craigoley/remudero/pull/9382) · **W1-T5698** [#9380](https://github.com/craigoley/remudero/pull/9380) · **W1-T5900** [#9386](https://github.com/craigoley/remudero/pull/9386) · **W1-T5534** [#9391](https://github.com/craigoley/remudero/pull/9391) · **W1-T5901** [#9396](https://github.com/craigoley/remudero/pull/9396) · **W1-T5903** [#9426](https://github.com/craigoley/remudero/pull/9426) · **W1-T5706** [#9431](https://github.com/craigoley/remudero/pull/9431) · **W1-T5370** [#9289](https://github.com/craigoley/remudero/pull/9289) (**P74**) · **W1-T5541** [#9230](https://github.com/craigoley/remudero/pull/9230) · **W1-T5687** [#9255](https://github.com/craigoley/remudero/pull/9255) · **W1-T5691** [#9267](https://github.com/craigoley/remudero/pull/9267). **R110** logged nine new ships after 7 repeats of R109 (#9217/#9227/#9226/#9237/#9241/#9233/#9232, **P70**): **W1-T5690** [#9256](https://github.com/craigoley/remudero/pull/9256) · **W1-T5718** [#9263](https://github.com/craigoley/remudero/pull/9263) · **W1-T5694** [#9274](https://github.com/craigoley/remudero/pull/9274) · **W1-T5719** [#9273](https://github.com/craigoley/remudero/pull/9273) · **W1-T5692** [#9276](https://github.com/craigoley/remudero/pull/9276) · **W1-T5726** [#9286](https://github.com/craigoley/remudero/pull/9286) · **W1-T5122** [#9243](https://github.com/craigoley/remudero/pull/9243) · **W1-T5771** [#9238](https://github.com/craigoley/remudero/pull/9238) · **W1-T5772** [#9242](https://github.com/craigoley/remudero/pull/9242). **R109** logged seventeen new ships after 3 repeats of R108 (#9166/#9184/#9183, **P70**): **W1-T5022** [#9197](https://github.com/craigoley/remudero/pull/9197) · **W1-T5099** [#9202](https://github.com/craigoley/remudero/pull/9202) · **W1-T5373** [#9203](https://github.com/craigoley/remudero/pull/9203) · **W1-T5651** [#9207](https://github.com/craigoley/remudero/pull/9207) · **W1-T5649** [#9213](https://github.com/craigoley/remudero/pull/9213) (**P74**) · **W1-T5650** [#9219](https://github.com/craigoley/remudero/pull/9219) · **W1-T5019** [#9177](https://github.com/craigoley/remudero/pull/9177) · **W1-T5371** [#9178](https://github.com/craigoley/remudero/pull/9178) · **W1-T5372** [#9186](https://github.com/craigoley/remudero/pull/9186) · **W1-T5380** [#9171](https://github.com/craigoley/remudero/pull/9171) (**P74**) · **W1-T5540** [#9217](https://github.com/craigoley/remudero/pull/9217) · **W1-T5100** [#9227](https://github.com/craigoley/remudero/pull/9227) · **W1-T5654** [#9226](https://github.com/craigoley/remudero/pull/9226) · **W1-T5655** [#9237](https://github.com/craigoley/remudero/pull/9237) · **W1-T5656** [#9241](https://github.com/craigoley/remudero/pull/9241) · **W1-T5761** [#9233](https://github.com/craigoley/remudero/pull/9233) · **W1-T5763** [#9232](https://github.com/craigoley/remudero/pull/9232). **R108** logged eight new ships, 0 repeats: **W1-T5340** [#9139](https://github.com/craigoley/remudero/pull/9139) · **W1-T5360** [#9137](https://github.com/craigoley/remudero/pull/9137) · **W1-T4774** [#9148](https://github.com/craigoley/remudero/pull/9148) (**P74**) · **W1-T5376** [#9150](https://github.com/craigoley/remudero/pull/9150) · **W1-T4956** [#9166](https://github.com/craigoley/remudero/pull/9166) · **W1-T5020** [#9184](https://github.com/craigoley/remudero/pull/9184) · **W1-T5381** [#9183](https://github.com/craigoley/remudero/pull/9183) and R107's plan-sync **RETRO-1791135751741** [#9132](https://github.com/craigoley/remudero/pull/9132). **R107** logged sixteen new ships, after 2 repeats of R106 (#9078/#9080, **P70**): **W1-T4067** [#9083](https://github.com/craigoley/remudero/pull/9083) · **W1-T4935** [#9085](https://github.com/craigoley/remudero/pull/9085) · **W1-T4068** [#9092](https://github.com/craigoley/remudero/pull/9092) · **W1-T4926** [#9095](https://github.com/craigoley/remudero/pull/9095) · **W1-T5113** [#9091](https://github.com/craigoley/remudero/pull/9091) · **W1-T4072** [#9108](https://github.com/craigoley/remudero/pull/9108) · **W1-T5317** [#9107](https://github.com/craigoley/remudero/pull/9107) · **W1-T4064** [#9079](https://github.com/craigoley/remudero/pull/9079) · **W1-T4270** [#8954](https://github.com/craigoley/remudero/pull/8954) · **W1-T4840** [#9071](https://github.com/craigoley/remudero/pull/9071) · **W1-T4917** [#9061](https://github.com/craigoley/remudero/pull/9061) · **W1-T4950** [#9070](https://github.com/craigoley/remudero/pull/9070) · **W1-T4969** [#9076](https://github.com/craigoley/remudero/pull/9076) · **W1-T5532** [#9066](https://github.com/craigoley/remudero/pull/9066) · **W1-T5537** [#9077](https://github.com/craigoley/remudero/pull/9077) and R106's plan-sync **RETRO-1791108327560** [#9082](https://github.com/craigoley/remudero/pull/9082). **R106** logged nine, 0 repeats: **W1-T5544** [#9057](https://github.com/craigoley/remudero/pull/9057) ($16.678·134t, the costliest) · **W1-T4863** [#9054](https://github.com/craigoley/remudero/pull/9054) · **W1-T4924** [#9062](https://github.com/craigoley/remudero/pull/9062) · **W1-T5492** [#9067](https://github.com/craigoley/remudero/pull/9067) · **W1-T4925** [#9065](https://github.com/craigoley/remudero/pull/9065) · **W1-T5565** [#9068](https://github.com/craigoley/remudero/pull/9068) · **W1-T5024** [#9078](https://github.com/craigoley/remudero/pull/9078) · **W1-T4841** [#9080](https://github.com/craigoley/remudero/pull/9080) and R105's plan-sync **RETRO-1791090167096** [#9052](https://github.com/craigoley/remudero/pull/9052). **R105** logged four: **W1-T5536** [#9036](https://github.com/craigoley/remudero/pull/9036) · **W1-T4862** [#9035](https://github.com/craigoley/remudero/pull/9035) · **W1-T5539** [#9034](https://github.com/craigoley/remudero/pull/9034) and R104's plan-sync **RETRO-1791068003044** [#8984](https://github.com/craigoley/remudero/pull/8984). **R104** logged five: **W1-T5377** [#8953](https://github.com/craigoley/remudero/pull/8953) · **W1-T4341** [#8960](https://github.com/craigoley/remudero/pull/8960) · **W1-T4861** [#8966](https://github.com/craigoley/remudero/pull/8966), R103's plan-sync **RETRO** [#8921](https://github.com/craigoley/remudero/pull/8921) and the no-task close **TRIAGE-fb-1789364933997-4618f5** [#8935](https://github.com/craigoley/remudero/pull/8935). **R103** logged seven of twenty-three runs: **W1-T5341** [#8852](https://github.com/craigoley/remudero/pull/8852) · **W1-T4065** [#8848](https://github.com/craigoley/remudero/pull/8848) · **W1-T5386** [#8859](https://github.com/craigoley/remudero/pull/8859) · **W1-T100002** [#8860](https://github.com/craigoley/remudero/pull/8860) (**P74**), R102's plan-sync **RETRO-1791005754534** [#8849](https://github.com/craigoley/remudero/pull/8849) and the no-task closes **TRIAGE-fb-1789364676982-6244cf** [#8870](https://github.com/craigoley/remudero/pull/8870) (**P74**) · **TRIAGE-fb-1789364933898-4bb9f4** [#8889](https://github.com/craigoley/remudero/pull/8889); outside the union, the operator squashes **W1-T5349** [#8822](https://github.com/craigoley/remudero/pull/8822) · **W1-T5367** [#8885](https://github.com/craigoley/remudero/pull/8885) (**P65**) and the untrailered fleet-bot plan repairs [#8877](https://github.com/craigoley/remudero/pull/8877) · [#8878](https://github.com/craigoley/remudero/pull/8878) (**P91**).

R102 logged four new ships out of twelve runs, with 0 repeats (**P70**; folded by R103 to ids and links, and git holds the prose). All four runs were observed `incomplete` and merged gate-side: R101's retro run **RETRO-1790985475867** [#8808](https://github.com/craigoley/remudero/pull/8808) (its squash changed only `docs/ORIENTATION.md`) and the no-task closes **TRIAGE-fb-1789304800826-670f46** [#8810](https://github.com/craigoley/remudero/pull/8810) (the resolver refused the task's earlier run, **P74**) · **TRIAGE-fb-1789304804534-e29e68** [#8816](https://github.com/craigoley/remudero/pull/8816) · **TRIAGE-fb-1789328786213-ba9741** [#8834](https://github.com/craigoley/remudero/pull/8834). R101's plan-sync **RETRO-1790965918696** [#8721](https://github.com/craigoley/remudero/pull/8721) merged before the marker. The 25 trailered source merges with no in-window run (**P65**, TASK G) were the fleet bot's **W1-T4015** [#8779](https://github.com/craigoley/remudero/pull/8779) and 24 operator squashes: **W1-T5361** [#8833](https://github.com/craigoley/remudero/pull/8833) · **W1-T5350** [#8823](https://github.com/craigoley/remudero/pull/8823) · **W1-T5363** [#8832](https://github.com/craigoley/remudero/pull/8832) · **W1-T5366** [#8829](https://github.com/craigoley/remudero/pull/8829) · **W1-T5352** [#8828](https://github.com/craigoley/remudero/pull/8828) · **W1-T5354** [#8830](https://github.com/craigoley/remudero/pull/8830) · **W1-T5348** [#8795](https://github.com/craigoley/remudero/pull/8795) · **W1-T5351** [#8826](https://github.com/craigoley/remudero/pull/8826) · **W1-T5346** [#8820](https://github.com/craigoley/remudero/pull/8820) · **W1-T5362** [#8794](https://github.com/craigoley/remudero/pull/8794) · **W1-T5176** [#8772](https://github.com/craigoley/remudero/pull/8772) · **W1-T5345** [#8787](https://github.com/craigoley/remudero/pull/8787) · **W1-T5359** [#8789](https://github.com/craigoley/remudero/pull/8789) · **W1-T5364** [#8799](https://github.com/craigoley/remudero/pull/8799) · **W1-T4684** [#8776](https://github.com/craigoley/remudero/pull/8776) · **W1-T5347** [#8786](https://github.com/craigoley/remudero/pull/8786) · **W1-T5344** [#8785](https://github.com/craigoley/remudero/pull/8785) · **W1-T4687** [#8756](https://github.com/craigoley/remudero/pull/8756) · **W1-T5343** [#8782](https://github.com/craigoley/remudero/pull/8782) · **W1-T5353** [#8783](https://github.com/craigoley/remudero/pull/8783) · **PR-8790** [#8790](https://github.com/craigoley/remudero/pull/8790) · **W1-T4679** [#8770](https://github.com/craigoley/remudero/pull/8770) · **W1-T5018** [#8748](https://github.com/craigoley/remudero/pull/8748) · **W1-T5025** [#8771](https://github.com/craigoley/remudero/pull/8771).

R101 logged four new ships out of eleven runs, with 0 repeats (**P70**; folded by R102 to ids and links, and git holds the prices and descriptions). **W1-T4928** [#8664](https://github.com/craigoley/remudero/pull/8664) · **W1-T4949** [#8665](https://github.com/craigoley/remudero/pull/8665) · **W1-T5049** [#8693](https://github.com/craigoley/remudero/pull/8693) were all ledger-credit rescues of runs observed `handed_off`, and R100's plan-sync **RETRO-1790949002492** [#8663](https://github.com/craigoley/remudero/pull/8663) merged gate-side. The straddlers (TASK G) were **W1-T4014** [#8613](https://github.com/craigoley/remudero/pull/8613) · **W1-T5073** [#8655](https://github.com/craigoley/remudero/pull/8655). The run-less operator merges (P65) were **W1-T5278** [#8676](https://github.com/craigoley/remudero/pull/8676) · **W1-T5279** [#8677](https://github.com/craigoley/remudero/pull/8677) · **W1-T5280** [#8682](https://github.com/craigoley/remudero/pull/8682) · **W1-T5016** [#8683](https://github.com/craigoley/remudero/pull/8683) · **W1-T5175** [#8686](https://github.com/craigoley/remudero/pull/8686) · **W1-T5281** [#8692](https://github.com/craigoley/remudero/pull/8692).

R100 logged three new ships out of twenty-two runs, after 7 repeats of R99's (**P70**; folded by R101 to ids and links, and git holds the prices, verdicts and descriptions): **W1-T5048** [#8617](https://github.com/craigoley/remudero/pull/8617) (a ledger-credit rescue whose trailer the resolver refused to the task's earlier run, **P74**) · **W1-T4047** [#8635](https://github.com/craigoley/remudero/pull/8635) · R99's plan-sync **RETRO-1790937540109** [#8637](https://github.com/craigoley/remudero/pull/8637).

R99 logged twenty-nine new ships out of forty runs (0 repeats, **P70**; folded by R100 to ids and links, and git holds the prices, verdicts and descriptions). Sixteen were `docs/ci-friction-remedies.md` entries: **W1-T5072** [#8476](https://github.com/craigoley/remudero/pull/8476) · **W1-T5076** [#8507](https://github.com/craigoley/remudero/pull/8507) · **W1-T5085** [#8510](https://github.com/craigoley/remudero/pull/8510) · **W1-T5089** [#8514](https://github.com/craigoley/remudero/pull/8514) · **W1-T5090** [#8517](https://github.com/craigoley/remudero/pull/8517) · **W1-T5091** [#8519](https://github.com/craigoley/remudero/pull/8519) · **W1-T5095** [#8522](https://github.com/craigoley/remudero/pull/8522) · **W1-T5096** [#8531](https://github.com/craigoley/remudero/pull/8531) · **W1-T5097** [#8534](https://github.com/craigoley/remudero/pull/8534) · **W1-T5098** [#8539](https://github.com/craigoley/remudero/pull/8539) · **W1-T5103** [#8544](https://github.com/craigoley/remudero/pull/8544) · **W1-T4796** [#8546](https://github.com/craigoley/remudero/pull/8546) · **W1-T5110** [#8547](https://github.com/craigoley/remudero/pull/8547) · **W1-T5111** [#8548](https://github.com/craigoley/remudero/pull/8548) · **W1-T5116** [#8561](https://github.com/craigoley/remudero/pull/8561) · **W1-T5121** [#8571](https://github.com/craigoley/remudero/pull/8571). Twelve were task ships: **W1-T5017** [#8455](https://github.com/craigoley/remudero/pull/8455) · **W1-T5074** [#8459](https://github.com/craigoley/remudero/pull/8459) · **W1-T5109** [#8474](https://github.com/craigoley/remudero/pull/8474) · **W1-T5115** [#8495](https://github.com/craigoley/remudero/pull/8495) · **W1-T3625** [#8508](https://github.com/craigoley/remudero/pull/8508) · **W1-T5021** [#8512](https://github.com/craigoley/remudero/pull/8512) · **W1-T4527** [#8516](https://github.com/craigoley/remudero/pull/8516) · **W1-T3896** [#8521](https://github.com/craigoley/remudero/pull/8521) · **W1-T3958** [#8533](https://github.com/craigoley/remudero/pull/8533) · **W1-T4348** [#8549](https://github.com/craigoley/remudero/pull/8549) · **W1-T3897** [#8576](https://github.com/craigoley/remudero/pull/8576) · **W1-T4006** [#8584](https://github.com/craigoley/remudero/pull/8584). W1-T5115 was the costliest at $10.078·171t, and #8576 squashed under a `wip` subject (**P86**). R98's plan-sync **RETRO-1790874601621** [#8448](https://github.com/craigoley/remudero/pull/8448) merged gate-side [`incomplete`].

R97–R98 (folded by R100 to ids and links; git holds their prose). **R98** logged two of eight runs, 0 repeats: **W1-T4947** [#8420](https://github.com/craigoley/remudero/pull/8420) (a ledger-credit rescue of a run observed `handed_off`) and R97's plan-sync **RETRO-1790863131841** [#8413](https://github.com/craigoley/remudero/pull/8413). **R97** logged three of ten, 0 repeats: **W1-T5004** [#8339](https://github.com/craigoley/remudero/pull/8339) and **W1-T5005** [#8334](https://github.com/craigoley/remudero/pull/8334) (both rescues of runs observed `blocked`, **P73**) and R96's plan-sync **RETRO-1790845412109** [#8327](https://github.com/craigoley/remudero/pull/8327).

R92–R96 (folded by R99 to ids and links; git holds each cycle's prose, prices and verdicts). **R96** logged two of nine runs: **W1-T4810** [#8302](https://github.com/craigoley/remudero/pull/8302) and R95's plan-sync **RETRO-1790821899053** [#8270](https://github.com/craigoley/remudero/pull/8270). **R95** logged three of nine: **W1-T4705** [#8180](https://github.com/craigoley/remudero/pull/8180) (a ledger-credit rescue after a `write-never-attempted` block, **P52**), **W1-T4797** [#8194](https://github.com/craigoley/remudero/pull/8194) (merged as `chore(wip): …`, **P86**) and R94's plan-sync **RETRO-1790805023478** [#8169](https://github.com/craigoley/remudero/pull/8169) (**P69**). **R94** logged three of six: **W1-T4916** [#8153](https://github.com/craigoley/remudero/pull/8153) (after R93's `write-never-attempted` block, **P52**), R93's plan-sync **RETRO-1790788017159** [#8118](https://github.com/craigoley/remudero/pull/8118) and **TRIAGE-fb-1789301944158-5ef7b8** [#8151](https://github.com/craigoley/remudero/pull/8151) (**P74**). **R93** logged three of eleven: **W1-T4818** [#8057](https://github.com/craigoley/remudero/pull/8057), **W1-T4819** [#8070](https://github.com/craigoley/remudero/pull/8070) and R92's plan-sync **RETRO-1790772068795** [#8049](https://github.com/craigoley/remudero/pull/8049). **R92** logged five of fourteen: **W1-T4688** [#7987](https://github.com/craigoley/remudero/pull/7987), **W1-T4770** [#7994](https://github.com/craigoley/remudero/pull/7994), **W1-T4804** [#7999](https://github.com/craigoley/remudero/pull/7999), **W1-T4811** [#8003](https://github.com/craigoley/remudero/pull/8003) and R91's plan-sync **RETRO-1790752462015** [#7992](https://github.com/craigoley/remudero/pull/7992). Every cycle read 0 repeats (**P70**).

R91 logged thirteen new ships out of forty runs (0 repeats, **P70**); all twelve task ships were ledger-credit rescues (**P73**; per-ship verdicts, prices and descriptions folded by R99, git holds them). #7945 and #7982 merged under `wip` subjects (**P84**), and #7978 is P83's dedupe half: **W1-T4809** [#7943](https://github.com/craigoley/remudero/pull/7943) · **W1-T4817** [#7945](https://github.com/craigoley/remudero/pull/7945) · **W1-T4559** [#7949](https://github.com/craigoley/remudero/pull/7949) · **W1-T4769** [#7960](https://github.com/craigoley/remudero/pull/7960) · **W1-T4837** [#7962](https://github.com/craigoley/remudero/pull/7962) · **W1-T4802** [#7964](https://github.com/craigoley/remudero/pull/7964) · **W1-T4803** [#7972](https://github.com/craigoley/remudero/pull/7972) · **W1-T4838** [#7975](https://github.com/craigoley/remudero/pull/7975) · **W1-T4839** [#7978](https://github.com/craigoley/remudero/pull/7978) · **W1-T4860** [#7979](https://github.com/craigoley/remudero/pull/7979) · **W1-T4864** [#7981](https://github.com/craigoley/remudero/pull/7981) · **W1-T4481** [#7982](https://github.com/craigoley/remudero/pull/7982). R90's plan-sync **RETRO-1790729726803** [#7944](https://github.com/craigoley/remudero/pull/7944) merged gate-side.

R84–R90 except R86 (folded by R99 to ids and links; git holds each cycle's prose, prices and verdicts). **R90** logged three new ships out of seven runs: **W1-T4785** [#7925](https://github.com/craigoley/remudero/pull/7925) (ledger-credit; `failed`), R89's plan-sync **RETRO-1790709888903** [#7913](https://github.com/craigoley/remudero/pull/7913) and the no-task close **TRIAGE-fb-1789282068794-2f0b7d** [#7919](https://github.com/craigoley/remudero/pull/7919) (**P74**). **R89** logged three of four: **W1-T4550** [#7882](https://github.com/craigoley/remudero/pull/7882) (ledger-credit), R88's plan-sync **RETRO-1790696756582** [#7879](https://github.com/craigoley/remudero/pull/7879) and the no-task close **TRIAGE-fb-1789261381180-c02132** [#7899](https://github.com/craigoley/remudero/pull/7899). **R88** logged one of seven (6 repeats): R87's plan-sync **RETRO-1790694205979** [#7872](https://github.com/craigoley/remudero/pull/7872), with three retro runs refused on it (**P69**). **R87** logged three of 20 (17 repeats): **W1-T4691** [#7827](https://github.com/craigoley/remudero/pull/7827), R86's plan-sync **RETRO-1790688912142** [#7852](https://github.com/craigoley/remudero/pull/7852) (six retro runs refused, **P69**) and **TRIAGE-fb-1789237820690-d3ce67** [#7843](https://github.com/craigoley/remudero/pull/7843); outside the union, **W1-T4756** [#7757](https://github.com/craigoley/remudero/pull/7757) merged from an on-the-hour head (**P64**). **R85** logged two of 18: **W1-T4669** [#7677](https://github.com/craigoley/remudero/pull/7677) and R84's plan-sync **RETRO** [#7683](https://github.com/craigoley/remudero/pull/7683) (27 retro runs refused, **P69**). **R84** logged four of 21: **W1-T4664** [#7648](https://github.com/craigoley/remudero/pull/7648) ($22.365·189t, the lever on **P69**), **W1-T4665** [#7642](https://github.com/craigoley/remudero/pull/7642), **W1-T4668** [#7661](https://github.com/craigoley/remudero/pull/7661) and R83's plan-sync **RETRO** [#7658](https://github.com/craigoley/remudero/pull/7658) (35 retro runs refused, **P69**).

R86 logged 18 new ships out of 29 (11 repeats, **P70**), none credited by its own run's verdict; sixteen were ledger-credit rescues at $60.739 / 1,554t notional (per-ship detail folded by R99, git holds it): **W1-T4662** [#7672](https://github.com/craigoley/remudero/pull/7672) · **W1-T4666** [#7705](https://github.com/craigoley/remudero/pull/7705) · **W1-T4667** [#7707](https://github.com/craigoley/remudero/pull/7707) · **W1-T4670** [#7713](https://github.com/craigoley/remudero/pull/7713) · **W1-T4671** [#7716](https://github.com/craigoley/remudero/pull/7716) · **W1-T4672** [#7722](https://github.com/craigoley/remudero/pull/7722) · **W1-T4673** [#7735](https://github.com/craigoley/remudero/pull/7735) · **W1-T4674** [#7740](https://github.com/craigoley/remudero/pull/7740) · **W1-T4675** [#7753](https://github.com/craigoley/remudero/pull/7753) · **W1-T4676** [#7747](https://github.com/craigoley/remudero/pull/7747) · **W1-T4677** [#7686](https://github.com/craigoley/remudero/pull/7686) · **W1-T4680** [#7770](https://github.com/craigoley/remudero/pull/7770) · **W1-T4682** [#7771](https://github.com/craigoley/remudero/pull/7771) · **W1-T4683** [#7762](https://github.com/craigoley/remudero/pull/7762) · **W1-T4685** [#7766](https://github.com/craigoley/remudero/pull/7766) · **W1-T4689** [#7734](https://github.com/craigoley/remudero/pull/7734). Gate-side: **W1-T4678** [#7692](https://github.com/craigoley/remudero/pull/7692) · **TRIAGE-fb-1789237820690-d3ce67** [#7799](https://github.com/craigoley/remudero/pull/7799) (35 earlier runs refused, **P74**). R85's plan-sync **RETRO** [#7693](https://github.com/craigoley/remudero/pull/7693) merged outside the union, and 22 retro runs were refused on [#7787](https://github.com/craigoley/remudero/pull/7787) (**P69**).

R83 logged twenty new ships (**P70**, 0 repeats), none credited by its own verdict; fifteen were ledger-credit rescues at $23.689 / 752t notional (per-ship detail folded by R99, git holds it; #7434 landed as `chore: wip`): **W1-T4477** [#7325](https://github.com/craigoley/remudero/pull/7325) · **W1-T4479** [#7335](https://github.com/craigoley/remudero/pull/7335) · **W1-T4455** [#7404](https://github.com/craigoley/remudero/pull/7404) · **W1-T4438** [#7407](https://github.com/craigoley/remudero/pull/7407) · **W1-T3574** [#7412](https://github.com/craigoley/remudero/pull/7412) · **W1-T3673** [#7419](https://github.com/craigoley/remudero/pull/7419) · **W1-T3675** [#7434](https://github.com/craigoley/remudero/pull/7434) · **W1-T3718** [#7451](https://github.com/craigoley/remudero/pull/7451) · **W1-T4633** [#7479](https://github.com/craigoley/remudero/pull/7479) · **W1-T4620** [#7492](https://github.com/craigoley/remudero/pull/7492) · **W1-T4631** [#7496](https://github.com/craigoley/remudero/pull/7496) · **W1-T3721** [#7561](https://github.com/craigoley/remudero/pull/7561) · **W1-T3760** [#7615](https://github.com/craigoley/remudero/pull/7615) · **W1-T4659** [#7628](https://github.com/craigoley/remudero/pull/7628) · **W1-T4660** [#7627](https://github.com/craigoley/remudero/pull/7627). Five gate-side merges of `incomplete` runs: **RETRO** [#7332](https://github.com/craigoley/remudero/pull/7332) (34 later retro runs refused, **P69**) · **W1-T3056** [#7514](https://github.com/craigoley/remudero/pull/7514) · **W1-T3677** [#7437](https://github.com/craigoley/remudero/pull/7437) · **W1-T3748** [#7567](https://github.com/craigoley/remudero/pull/7567) · **W1-T3749** [#7569](https://github.com/craigoley/remudero/pull/7569).

R70–R82 (folded by R101 to ids and links; git holds each cycle's prices, descriptions and per-ship verdicts, and the P63/P67/P69/P73/P74/P77/P78/P82 notes they carried). **R82**: the plan-sync **RETRO** [#7309](https://github.com/craigoley/remudero/pull/7309). **R81**: **W1-T4446** [#7253](https://github.com/craigoley/remudero/pull/7253) and the plan-sync **RETRO** [#7247](https://github.com/craigoley/remudero/pull/7247). **R80**: **W1-T4435** [#7187](https://github.com/craigoley/remudero/pull/7187) · **W1-T4442** [#7184](https://github.com/craigoley/remudero/pull/7184) · **W1-T4462** [#7189](https://github.com/craigoley/remudero/pull/7189) · **W1-T4420** [#7208](https://github.com/craigoley/remudero/pull/7208) · **W1-T4478** [#7212](https://github.com/craigoley/remudero/pull/7212) · **W1-T4440** [#7233](https://github.com/craigoley/remudero/pull/7233) · **W1-T4390** [#7209](https://github.com/craigoley/remudero/pull/7209) · **W1-T4422** [#7219](https://github.com/craigoley/remudero/pull/7219) · **W1-T4437** [#7217](https://github.com/craigoley/remudero/pull/7217) · **W1-T4444** [#7240](https://github.com/craigoley/remudero/pull/7240) · **W1-T4472** [#7194](https://github.com/craigoley/remudero/pull/7194) and the plan-sync **RETRO** [#7188](https://github.com/craigoley/remudero/pull/7188). W1-T4432 [#7238](https://github.com/craigoley/remudero/pull/7238) reached `main` credited to no in-window run (**P74**). **R79**: **W1-T4406** [#7109](https://github.com/craigoley/remudero/pull/7109) · **W1-T4391** [#7113](https://github.com/craigoley/remudero/pull/7113) · **W1-T4114** [#7117](https://github.com/craigoley/remudero/pull/7117) · **W1-T4417** [#7120](https://github.com/craigoley/remudero/pull/7120) · **W1-T4113** [#7112](https://github.com/craigoley/remudero/pull/7112) · **W1-T4117** [#7119](https://github.com/craigoley/remudero/pull/7119) and the plan-sync **RETRO** [#7104](https://github.com/craigoley/remudero/pull/7104). **R78**: **W1-T4466** [#7063](https://github.com/craigoley/remudero/pull/7063) · **W1-T4467** [#7065](https://github.com/craigoley/remudero/pull/7065) · **W1-T4470** [#7066](https://github.com/craigoley/remudero/pull/7066) · **W1-T4264** [#7070](https://github.com/craigoley/remudero/pull/7070) · **W1-T4352** [#7084](https://github.com/craigoley/remudero/pull/7084) · **W1-T4465** [#7058](https://github.com/craigoley/remudero/pull/7058) · **W1-T4471** [#7069](https://github.com/craigoley/remudero/pull/7069) and the plan-sync **RETRO** [#7056](https://github.com/craigoley/remudero/pull/7056). **R77**: **W1-T4436** [#7029](https://github.com/craigoley/remudero/pull/7029) · **W1-T4460** [#7034](https://github.com/craigoley/remudero/pull/7034) and the plan-sync **RETRO** [#7028](https://github.com/craigoley/remudero/pull/7028). **R76**: **W1-T4429** [#6972](https://github.com/craigoley/remudero/pull/6972) · **W1-T4430** [#6975](https://github.com/craigoley/remudero/pull/6975) · **W1-T4431** [#6974](https://github.com/craigoley/remudero/pull/6974) · **W1-T4022** [#6979](https://github.com/craigoley/remudero/pull/6979) · **W1-T4093** [#6997](https://github.com/craigoley/remudero/pull/6997) · **W1-T4425** [#6971](https://github.com/craigoley/remudero/pull/6971) and the plan-sync **RETRO** [#6970](https://github.com/craigoley/remudero/pull/6970). **R75**: no new task ship (3 of 3 repeats, **P70**), and the plan-sync **RETRO** [#6963](https://github.com/craigoley/remudero/pull/6963). **R74**: **W1-T4399** [#6921](https://github.com/craigoley/remudero/pull/6921) · **W1-T4401** [#6909](https://github.com/craigoley/remudero/pull/6909) · **W1-T4052** [#6929](https://github.com/craigoley/remudero/pull/6929) · **W1-T4384** [#6931](https://github.com/craigoley/remudero/pull/6931). **R71–R73**: **W1-T4350** [#6853](https://github.com/craigoley/remudero/pull/6853) · **W1-T4351** [#6854](https://github.com/craigoley/remudero/pull/6854) · **W1-T4267** [#6864](https://github.com/craigoley/remudero/pull/6864) · **W1-T4100** [#6873](https://github.com/craigoley/remudero/pull/6873) · **W1-T4356** [#6888](https://github.com/craigoley/remudero/pull/6888) · **W1-T4383** [#6894](https://github.com/craigoley/remudero/pull/6894) · **W1-T4389** [#6896](https://github.com/craigoley/remudero/pull/6896), and the plan-syncs **RETRO** [#6865](https://github.com/craigoley/remudero/pull/6865), [#6884](https://github.com/craigoley/remudero/pull/6884), [#6895](https://github.com/craigoley/remudero/pull/6895), [#6902](https://github.com/craigoley/remudero/pull/6902), [#6930](https://github.com/craigoley/remudero/pull/6930), each of which a later retro run was refused on (**P69**). R70 logged no new task ship (13 of 13 repeats). W1-T4226 [#6775](https://github.com/craigoley/remudero/pull/6775) is logged in R69's entry below.

### RETRO-1790191412119 (2026-09-23, R69) — twenty-six task ships, every one a ledger-credit rescue, plus fourteen gate-side merges — ★ FOLDED BY R73, THEN TO IDS AND LINKS BY R102 (every PR link kept; git holds the prices and notes)

All 26 task ships were new, and none was credited by its own run's terminal verdict (**P47**, **P70**). They summed to $81.632 / 2,153 turns. **Ledger-credit rescues:** **W1-T3925** [#6352](https://github.com/craigoley/remudero/pull/6352) · **W1-T3879** [#6353](https://github.com/craigoley/remudero/pull/6353) · **W1-T3880** [#6358](https://github.com/craigoley/remudero/pull/6358) · **W1-T3881** [#6363](https://github.com/craigoley/remudero/pull/6363) · **W1-T3894** [#6372](https://github.com/craigoley/remudero/pull/6372) · **W1-T3899** [#6378](https://github.com/craigoley/remudero/pull/6378) · **W1-T3951** [#6383](https://github.com/craigoley/remudero/pull/6383) · **W1-T3900** [#6385](https://github.com/craigoley/remudero/pull/6385) · **W1-T3708** [#6390](https://github.com/craigoley/remudero/pull/6390) · **W1-T3615** [#6396](https://github.com/craigoley/remudero/pull/6396) · **W1-T3884** [#6402](https://github.com/craigoley/remudero/pull/6402) · **W1-T3882** [#6406](https://github.com/craigoley/remudero/pull/6406) · **W1-T3893** [#6414](https://github.com/craigoley/remudero/pull/6414) · **W1-T3362** [#6442](https://github.com/craigoley/remudero/pull/6442) · **W1-T3979** [#6498](https://github.com/craigoley/remudero/pull/6498) · **W1-T3996** [#6510](https://github.com/craigoley/remudero/pull/6510) · **W1-T4002** [#6513](https://github.com/craigoley/remudero/pull/6513) · **W1-T3363** [#6516](https://github.com/craigoley/remudero/pull/6516) · **W1-T4003** [#6518](https://github.com/craigoley/remudero/pull/6518) · **W1-T3365** [#6519](https://github.com/craigoley/remudero/pull/6519) · **W1-T3366** [#6521](https://github.com/craigoley/remudero/pull/6521) · **W1-T3679** [#6522](https://github.com/craigoley/remudero/pull/6522) · **W1-T4050** [#6638](https://github.com/craigoley/remudero/pull/6638) · **W1-T4076** [#6683](https://github.com/craigoley/remudero/pull/6683) · **W1-T4084** [#6696](https://github.com/craigoley/remudero/pull/6696) · **W1-T4226** [#6775](https://github.com/craigoley/remudero/pull/6775).
**Gate-side merges added by the ownership-asserted union ($15.546):** **RETRO** [#6346](https://github.com/craigoley/remudero/pull/6346) · **W1-T3883** [#6365](https://github.com/craigoley/remudero/pull/6365) · **TRIAGE-fb-1789960088703-d1ca77** [#6375](https://github.com/craigoley/remudero/pull/6375) · **TRIAGE-fb-1789961451233-8554de** [#6379](https://github.com/craigoley/remudero/pull/6379) · **W1-T3978** [#6457](https://github.com/craigoley/remudero/pull/6457) · **TRIAGE-fb-1790079968421-abaf88** [#6557](https://github.com/craigoley/remudero/pull/6557) · **TRIAGE-fb-1790086853999-c6a250** [#6575](https://github.com/craigoley/remudero/pull/6575) · **W1-T974** [#6579](https://github.com/craigoley/remudero/pull/6579) · **W1-T1014** [#6596](https://github.com/craigoley/remudero/pull/6596) · **W1-T1070** [#6650](https://github.com/craigoley/remudero/pull/6650) · **W1-T1081** [#6662](https://github.com/craigoley/remudero/pull/6662) · **W1-T1097** [#6666](https://github.com/craigoley/remudero/pull/6666) · **W1-T4061** [#6680](https://github.com/craigoley/remudero/pull/6680) · **W1-T4085** [#6702](https://github.com/craigoley/remudero/pull/6702). Eight later retro runs were refused on R68's plan-sync #6346 (**P69**).

### RETRO-1789962649999 + RETRO-1789933766608 (2026-09-20 → 09-21, R68 + R67) — thirteen task ships, every one a ledger-credit rescue, plus eight gate-side merges — ★ TWO ENTRIES FOLDED INTO ONE BY R84 (36 lines → 6; every PR link kept)

Both feeds were **all NEW and none credited by its own run's terminal verdict** (**P47**; **P70** at 6 of 6, then 7 of 7).
**R68 rescues:** W1-T3849 [#6262](https://github.com/craigoley/remudero/pull/6262) $2.640 · W1-T3742 [#6264](https://github.com/craigoley/remudero/pull/6264) $5.398 (most expensive) · W1-T3868 [#6269](https://github.com/craigoley/remudero/pull/6269) · W1-T3888 [#6270](https://github.com/craigoley/remudero/pull/6270) $0.969·124t (turn outlier) · W1-T3743 [#6281](https://github.com/craigoley/remudero/pull/6281) · W1-T3869 [#6282](https://github.com/craigoley/remudero/pull/6282) $4.709. **R68 gate-side:** W1-T3856 [#6295](https://github.com/craigoley/remudero/pull/6295) $11.916 (the window's only `blocked_*` verdict, reconciled to a merge; rule 28) · RETRO [#6265](https://github.com/craigoley/remudero/pull/6265) (a sibling retro run refused, **P60**) · TRIAGE-fb [#6260](https://github.com/craigoley/remudero/pull/6260), [#6324](https://github.com/craigoley/remudero/pull/6324), [#6326](https://github.com/craigoley/remudero/pull/6326), [#6338](https://github.com/craigoley/remudero/pull/6338).
**R67 rescues:** W1-T3821 [#6188](https://github.com/craigoley/remudero/pull/6188) · W1-T3820 [#6191](https://github.com/craigoley/remudero/pull/6191) · W1-T3823 [#6192](https://github.com/craigoley/remudero/pull/6192) · W1-T3835 [#6199](https://github.com/craigoley/remudero/pull/6199) (proof repointed to a discriminating form first) · W1-T3809 [#6201](https://github.com/craigoley/remudero/pull/6201) · W1-T3838 [#6221](https://github.com/craigoley/remudero/pull/6221) (the expiring-fixture census) · W1-T3839 [#6222](https://github.com/craigoley/remudero/pull/6222). **R67 gate-side:** RETRO [#6189](https://github.com/craigoley/remudero/pull/6189) · TRIAGE-fb [#6231](https://github.com/craigoley/remudero/pull/6231) (two sibling runs refused, **P60**/**P69**).

### RETRO-1789840962313 … RETRO-1789871155474 (2026-09-19 → 09-20, R60–R66) — ten ship identities across seven near-identical entries — ★ SEVEN ENTRIES FOLDED INTO ONE BY R70 (82 lines → 14), THEN 15 LINES → 5 BY R86 (every PR link kept)

Seven windows re-listed the same few ledger-credit rows, so only each first appearance carried information (**P70**). The first logger and observed verdict are in brackets. Ledger-credit rescues: **W1-T3674** [#6005](https://github.com/craigoley/remudero/pull/6005) $0.019·8t [R59, `blocked_ci`] · **W1-T3722** [#6096](https://github.com/craigoley/remudero/pull/6096) · **W1-T3784** [#6094](https://github.com/craigoley/remudero/pull/6094) · **W1-T3787** [#6099](https://github.com/craigoley/remudero/pull/6099) $0.001·49t [R60, `incomplete`] · **W1-T3791** [#6129](https://github.com/craigoley/remudero/pull/6129) [R63] · **W1-T3736** [#6141](https://github.com/craigoley/remudero/pull/6141) $0.000·8t [R64, `incomplete`] · **W1-T3807** [#6154](https://github.com/craigoley/remudero/pull/6154) $0.006·11t [R66, `blocked_ci`].
Gate-side: R60's plan-sync **RETRO** [#6100](https://github.com/craigoley/remudero/pull/6100) [`incomplete`] · **W1-T3735** [#6119](https://github.com/craigoley/remudero/pull/6119) $0.005·19t [R62, `incomplete`] · **TRIAGE-fb-1789845848265-8919ba** [#6148](https://github.com/craigoley/remudero/pull/6148) [R63].

### RETRO-1789832470069 + RETRO-1789620579356 (2026-09-17 → 09-19, R59 + R58) — twenty-one then eight new credits, every one belonging to a run the discrepancy list calls `incomplete` — ★ TWO ENTRIES FOLDED INTO ONE BY R85 (69 lines → 12; every PR link kept)

**R59** (40 runs: `merged`×19, `incomplete`×20, `blocked_budget`×1) logged 20 task pairs, all new. Nineteen were ledger-credit rescues of `incomplete` runs at $0.63–$1.04 and 54–117 turns:
W1-T3703 [#5860](https://github.com/craigoley/remudero/pull/5860) · W1-T3695 [#5864](https://github.com/craigoley/remudero/pull/5864) · W1-T3645 [#5865](https://github.com/craigoley/remudero/pull/5865) · W1-T3241 [#5866](https://github.com/craigoley/remudero/pull/5866) · W1-T3243 [#5867](https://github.com/craigoley/remudero/pull/5867) · W1-T3646 [#5870](https://github.com/craigoley/remudero/pull/5870) · W1-T3648 [#5871](https://github.com/craigoley/remudero/pull/5871) · W1-T3647 [#5873](https://github.com/craigoley/remudero/pull/5873) · W1-T3651 [#5874](https://github.com/craigoley/remudero/pull/5874) · W1-T3652 [#5876](https://github.com/craigoley/remudero/pull/5876) ·
W1-T3653 [#5877](https://github.com/craigoley/remudero/pull/5877) · W1-T3654 [#5879](https://github.com/craigoley/remudero/pull/5879) · W1-T3655 [#5880](https://github.com/craigoley/remudero/pull/5880) · W1-T3658 [#5885](https://github.com/craigoley/remudero/pull/5885) · W1-T3657 [#5887](https://github.com/craigoley/remudero/pull/5887) · W1-T3659 [#5895](https://github.com/craigoley/remudero/pull/5895) · W1-T3666 [#5898](https://github.com/craigoley/remudero/pull/5898) · W1-T3667 [#5913](https://github.com/craigoley/remudero/pull/5913) · W1-T3668 [#5915](https://github.com/craigoley/remudero/pull/5915).
The twentieth was W1-T3674 [#6005](https://github.com/craigoley/remudero/pull/6005) $0.019·8t, credited after a `blocked_ci` observation. R58's plan-sync **RETRO-1789620579356** [#5862](https://github.com/craigoley/remudero/pull/5862) $17.646 merged gate-side.
**R58** (24 runs: `incomplete`×16, `merged`×7, `no_pr`×1; 8 credited, 8 NEW, 1 union-only) credited seven ledger rescues of `incomplete` runs:
W1-T3704 [#5831](https://github.com/craigoley/remudero/pull/5831) $0.651·142t · W1-T3683 [#5836](https://github.com/craigoley/remudero/pull/5836) · W1-T3684 [#5840](https://github.com/craigoley/remudero/pull/5840) (the PATH `rmd` points at the live tree) · W1-T3686 [#5841](https://github.com/craigoley/remudero/pull/5841) ·
W1-T3687 [#5844](https://github.com/craigoley/remudero/pull/5844) (`check-acceptance --base` names a proof the reviewer refuses) · W1-T3699 [#5854](https://github.com/craigoley/remudero/pull/5854) (unmeasured files weighed at the median) · W1-T3701 [#5856](https://github.com/craigoley/remudero/pull/5856) (house-layout literals judged against the merge base).
It also logged R57's plan-sync **RETRO** [#5829](https://github.com/craigoley/remudero/pull/5829) $12.917 as union-only. That PR was **credited and refused in the same gather**, because a second retro run carried its trailer from a foreign head (**P60** seen as **P69**).
R58 minted **P81** (the reviewer's input carries the criteria but never the falsifier) and held **P73** on a zero gap: `implement` and `src` both read 7 of 14.

### RETRO-1789595616760 … RETRO-1789371541053 (2026-09-14 → 09-16, R58 … R52) — twenty-six credits across five windows, every task ship a ledger-credit rescue, plus the retro lane's union-only plan-syncs — ★ FOUR ENTRIES FOLDED INTO ONE BY R121 (77 lines → 7; every PR link kept, and git holds the prices, verdict censuses and per-cycle notes)

**R58:** **W1-T3669** [#5770](https://github.com/craigoley/remudero/pull/5770) (the `diagnose` lane's first merge) · **W1-T3665** [#5768](https://github.com/craigoley/remudero/pull/5768) · **W1-T3640** [#5777](https://github.com/craigoley/remudero/pull/5777) · **W1-T3697** [#5794](https://github.com/craigoley/remudero/pull/5794) · **W1-T3702** [#5820](https://github.com/craigoley/remudero/pull/5820) · union-only **RETRO** [#5769](https://github.com/craigoley/remudero/pull/5769); it minted **P80**. **R57:** **W1-T3622** [#5730](https://github.com/craigoley/remudero/pull/5730) · **W1-T3623** [#5733](https://github.com/craigoley/remudero/pull/5733) · **W1-T3626** [#5732](https://github.com/craigoley/remudero/pull/5732) · **W1-T3629** [#5734](https://github.com/craigoley/remudero/pull/5734) · **W1-T3639** [#5736](https://github.com/craigoley/remudero/pull/5736) · union-only **RETRO** [#5727](https://github.com/craigoley/remudero/pull/5727); it minted **P79** and falsified its own R55-5 row.
**R56:** **W1-T3604** [#5647](https://github.com/craigoley/remudero/pull/5647) · **W1-T3605** [#5646](https://github.com/craigoley/remudero/pull/5646) · **W1-T3611** [#5680](https://github.com/craigoley/remudero/pull/5680) · union-only **W1-T3607** [#5672](https://github.com/craigoley/remudero/pull/5672) and **RETRO** [#5648](https://github.com/craigoley/remudero/pull/5648); it minted **P78**. **R55:** **W1-T3560** [#5567](https://github.com/craigoley/remudero/pull/5567) · **W1-T3583** [#5566](https://github.com/craigoley/remudero/pull/5566) · **W1-T3561** [#5583](https://github.com/craigoley/remudero/pull/5583) · **W1-T3569** [#5605](https://github.com/craigoley/remudero/pull/5605), all on runs that ended `blocked_ci` (**P47**); the live ranking was deleted on R53-4's arm, and it minted **P77**.
**R53:** **W1-T3559** [#5519](https://github.com/craigoley/remudero/pull/5519) · **W1-T3564** [#5542](https://github.com/craigoley/remudero/pull/5542) · **W1-T3573** [#5549](https://github.com/craigoley/remudero/pull/5549) · **W1-T3579** [#5562](https://github.com/craigoley/remudero/pull/5562), with `blocked_budget`×7 its largest failure class (**P44**); it minted **P76**. **R52:** its one new credit was the retro lane's own plan-sync [#5499](https://github.com/craigoley/remudero/pull/5499), the PR all 13 constant-key rejections named (**P69**); it minted **P75**.

### RETRO-1789326941957 … RETRO-1789367285330 (2026-09-13 → 09-14, R46–R51) — the ledger credit row becomes the primary credit path and proves non-incremental, and the retro and triage lanes prove uncreditable — ★ FOUR ENTRIES FOLDED INTO ONE BY R124 (every PR link kept; git holds the prices, censuses, overlap counts and per-cycle dispositions)

These cycles minted **P69** (constant lane key), **P70** (re-emitting credit list), **P71**, **P72** (per-row coverage), **P73** (totals without invariants) and **P74** (re-dispatch). The ledger credit rows remain the authority for every pair in the span #4316 → #5431. Named ships: **RETRO-1789358574280** [#5483](https://github.com/craigoley/remudero/pull/5483) · **W1-T3397** [#5357](https://github.com/craigoley/remudero/pull/5357) · **W1-T3167** [#5437](https://github.com/craigoley/remudero/pull/5437) · **W1-T3483** [#5445](https://github.com/craigoley/remudero/pull/5445) · **W1-T3523** [#5456](https://github.com/craigoley/remudero/pull/5456) · **W1-T3505** [#5448](https://github.com/craigoley/remudero/pull/5448) · **RETRO-1789349310781** [#5471](https://github.com/craigoley/remudero/pull/5471) · **W1-T3434** [#5433](https://github.com/craigoley/remudero/pull/5433) · **W1-T3449** [#5441](https://github.com/craigoley/remudero/pull/5441) · **W1-T3472** [#5443](https://github.com/craigoley/remudero/pull/5443) · **W1-T3492** [#5446](https://github.com/craigoley/remudero/pull/5446) · **W1-T3512** [#5451](https://github.com/craigoley/remudero/pull/5451) · **W1-T3506** [#5454](https://github.com/craigoley/remudero/pull/5454) · **W1-T3442** [#5436](https://github.com/craigoley/remudero/pull/5436) · **RETRO-1789341105445** [#5455](https://github.com/craigoley/remudero/pull/5455) · **W1-T2902** [#4522](https://github.com/craigoley/remudero/pull/4522) · **W1-T2888** [#4673](https://github.com/craigoley/remudero/pull/4673) · **W1-T2887** [#4591](https://github.com/craigoley/remudero/pull/4591) · **W1-T2695** [#4388](https://github.com/craigoley/remudero/pull/4388) · **W1-T3390** [#5347](https://github.com/craigoley/remudero/pull/5347) · **W1-T2697** [#4395](https://github.com/craigoley/remudero/pull/4395) · **W1-T3396** [#5431](https://github.com/craigoley/remudero/pull/5431) · **W1-T2732** [#4419](https://github.com/craigoley/remudero/pull/4419) · **W1-T3213** [#5154](https://github.com/craigoley/remudero/pull/5154) · **RETRO-1789326941957** [#5439](https://github.com/craigoley/remudero/pull/5439) · `TRIAGE-fb-*` gate-side merges: [#5382](https://github.com/craigoley/remudero/pull/5382) · [#5401](https://github.com/craigoley/remudero/pull/5401) · [#5416](https://github.com/craigoley/remudero/pull/5416) · [#5417](https://github.com/craigoley/remudero/pull/5417) · [#5426](https://github.com/craigoley/remudero/pull/5426) · [#5492](https://github.com/craigoley/remudero/pull/5492) · [#4159](https://github.com/craigoley/remudero/pull/4159).

### RETRO-1788401594504 … RETRO-1788251442324 (2026-09-01 → 09-03) — the run-shaped branch that was not a run, the ledger's only zero, the `merged` writer's return, the resolver crediting the whole run lane, the `blocked_ci` band that had already merged, and the merge-credit follow-through — ★ SIX ENTRIES FOLDED INTO ONE BY R125 (every PR number kept; git holds the prices, REST censuses, per-ship descriptions and band readings)

These cycles minted **P64** (ten round-thousand head-ref epochs, W1-T2533–T2546: #3414, #3416, #3417, #3418, #3420, #3421, #3422, #3423, #3435, #3438; later held at #3521, #3519), **P65** (eight hand-named `src/`/`test/` merges: #3498, #3516, #3511 (trailered W1-T2564), #3513, #3501, #3503, #3496, #3485), **P66** (#3535's `codex/*` branch, which shipped W1-T2568's shard and was refused as `stale/foreign`) and **P67** (W1-T2608/#3611 red-lit `main` for 62 minutes until #3622), and wrote **DR-25** and **DR-26**.

- **RETRO-1788401594504 (09-03):** **W1-T2624** [#3718](https://github.com/craigoley/remudero/pull/3718) · **W1-T2634** [#3746](https://github.com/craigoley/remudero/pull/3746).
- **RETRO-1788374498685 (09-02):** ships [#3659](https://github.com/craigoley/remudero/pull/3659) · [#3661](https://github.com/craigoley/remudero/pull/3661) · [#3662](https://github.com/craigoley/remudero/pull/3662) · [#3680](https://github.com/craigoley/remudero/pull/3680) · [#3673](https://github.com/craigoley/remudero/pull/3673) · [#3681](https://github.com/craigoley/remudero/pull/3681) · [#3697](https://github.com/craigoley/remudero/pull/3697) · [#3692](https://github.com/craigoley/remudero/pull/3692) · [#3651](https://github.com/craigoley/remudero/pull/3651) · [#3666](https://github.com/craigoley/remudero/pull/3666) · [#3672](https://github.com/craigoley/remudero/pull/3672) (#3672 is **P63**'s exercised case). Credited by nothing: malformed epochs #3657, #3688, #3685, #3675, #3671, #3676; straddlers #3629, #3692; fix-rung branches #3663, #3684.
- **RETRO-1788350665543 (09-02):** ledger-credited W1-T2576/#3596 · T2587/#3593 · T2588/#3598 · T2596/#3600 · T2597/#3601 · T2598/#3603 · T2603/#3605 · T2606/#3607 · T2607/#3612 · T2608/#3611 · T2611/#3614 · T2612/#3627; union-only T2577/#3597 · T2604/#3608; retro #3591; open across the marker #3619, #3629.
- **RETRO-1788324628827 (09-02):** ledger-credited W1-T2572/#3562 · T2574/#3585 · T2575/#3589 · T2578/#3574 · T2580/#3573 · T2586/#3584; union-only T2567/#3553 · T2573/#3561 · T2579/#3569; retro #3536; approve #3566; quantised ref #3550.
- **RETRO-1788294290880 (09-01):** gate-side W1-T2554/#3482 · T2557/#3492 · T2558/#3490 · T2559/#3500 · T2560/#3494 · T2563/#3497; retro #3480.
- **RETRO-1788251442324 (09-01):** ledger-credited W1-T2527/#3446 · T2523/#3452 · T2524/#3451 · T2529/#3457 · T2548/#3471 · T2549/#3472 · T2555/#3476 · T2551/#3479; union-only W1-T2508/#3428 · T2510/#3437 · T2512/#3455 · T2513/#3448 · T2518/#3429 · T2519/#3419 · T2521/#3440 · T2522/#3459 · T2525/#3449 · T2528/#3465 · T2530/#3458 · T2550/#3475 · T2556/#3478.

### RETRO-1788193081371 … RETRO-1788011469299 (2026-08-29 → 08-31, R39 … R36) — the gate whose remedy was out of scope, the task dispatched five times, the retro that minted a trailer by quoting one, and the retirement that was wrong on the merits — ★ FOUR ENTRIES FOLDED INTO ONE BY R126 (every PR number kept; git holds the prices, REST censuses, per-ship descriptions and scored rows)

These cycles minted **P61** (the trailer scan is a substring match, found on R37's predecessor retro #3262), **P62** (nine of R38's 27 runs repeated three tasks: W1-T2467 ×5, W1-T2475 ×5, W1-T2471 ×2) and **P63** (five `blocked_ci` tasks whose named fix lived in `scripts/source-size-baseline.json`, outside their scope: W1-T2485/#3366, T2490/#3358, T2497/#3372, T2503/#3365, T2504/#3364), and wrote **DR-21** and **DR-22**. R37 recorded #3261, a merged zero-file changeset (**P56**'s limit case); R36 found #3237/W1-T2387, the disjoint member that un-retired TASK G, lost to #3242's double body trailer.

- **RETRO-1788193081371 (R39, 08-31):** ledger-credited W1-T2501/#3361 · T2514/#3404; union gate-side W1-T2498/#3357 · T2490/#3358 · T2479/#3359 · T2504/#3364 · T2503/#3365 · T2487/#3373.
- **RETRO-1788144172947 (R38, 08-30):** T2474/#3314 · T2481/#3326 · T2478/#3323 · T2475/#3329 · T2482/#3330 · T2484/#3343 · T2494/#3342 · T2495/#3347 · T2477/#3318 · T2467/#3327; retro #3309; hand-named #3328 carrying W1-T2509's body trailer (**P58**).
- **RETRO-1788096158805 (R37, 08-30):** W1-T2462/#3285 · T2464/#3296 · T2457/#3272 · T2458/#3275 · T2463/#3289 · T2460/#3286 · T2470/#3300 · T2466/#3302 · T2465/#3299 · T2461/#3288 · T2442/#3263 (gate-side) · T2453/#3257.
- **RETRO-1788011469299 (R36, 08-29):** ledger-credited T2450/#3252 · T1269/#3241 · T2446/#3248 · T2451/#3255 · T2453/#3257 · T2447/#3247 · T2448/#3245 · T2444/#3236 · T2441/#3234 · T2449/#3249; union-rescued T2436/#3228 · T2440/#3227 · T2452/#3256; uncredited `run-W1-*` #3217/T2434 · #3218/T2439 · #3219/T2428 · #3237/T2387; hand-named code merges #3253 · #3246 · #3230 · #3229 · #3226; ratification lane #3254 · #3251.

### RETRO-1787922605773 … RETRO-1787749880590 (2026-08-26 → 08-28, six retros) — the population stated twice, the residue that is all seam, the credit that was fabricated, and the class retired one cycle before it refilled — ★ FOUR ENTRIES FOLDED INTO ONE BY R127 (every PR number kept; git holds the prices, REST censuses, cost brackets, straddler depths and per-ship descriptions)

These windows shipped the CI fast lane, the head-resolved review criteria, the fix rung's message-set comparison and stand-down, the prompt fingerprint, the replay verb, the credit resolver and serve idempotency. They are kept for five findings. **P56**'s only founding instance: W1-T2318 was recorded SHIPPED via #3059, a one-shard plan diff recording that the real work merged in the untrailered #2972, after three dispatches. **P57**'s mint: the rejection label was wrong on all thirteen of its rows, and arm (b) refused the correctly trailered code PRs #3098, #3111, #3118 and #3005 for a non-`run-*` head. **P51**'s first un-park reading: T2298/#2942, a run branch named in no section of its own gather. The gather stated its own population twice (27 runs beside 33 run ids), which re-scoped TASK K. **TASK G** was retired by deletion on a fourth zero (R34) and its class refilled one window later, the source of rule 19 and DR-20.

- **RETRO-1787922605773 / …883095112 (08-28):** W1-T2403/#3203 · T2402/#3202 · T2435/#3223 · T2438/#3221 · T2433/#3200 · T2432/#3198 · T2431/#3196 · T2371/#3195 · T2424/#3192 · T2430/#3205 · T2428/#3193 · T2437/#3222 · T2416/#3204 · T2383/#3199 · T2429/#3194 · T2339/#3167 · T2409/#3155 · T2407/#3154 · T2398/#3132 · T2419/#3182 · T2414/#3166 · T2332/#3133 · T2334/#3152 · T1279/#3142; hand-named #3158 · #3141 · #3150.
- **RETRO-1787858337550 / …828128305 (08-27):** ledger-credited W1-T2328/#3123 · T2393/#3122 · T2345/#3048 · T2346/#3046 · T2299/#3022 · T2315/#3049 · T2314/#3035 · T2303/#3034 · T2306/#3045 · T2312/#3033; union-rescued T2305/#3040 · T2344/#3030 · T2333/#3015 · T2335/#3038 · T2319/#3014; falsely credited T2318/#3059 (real work #2972); printed-but-uncredited #2971 (plan-only).
- **RETRO-1787778937848 (08-26):** ledger-credited #2987 · #2990 · #2996 · #2964; union-rescued #3001 · #2979 · #2967 · #2986 · #2977; printed-but-uncredited W1-T2304/#2952, paired with a `DAEMON-*` run rather than its merged branch; deepest straddler W1-T2268/#2895; 0 of 8 guard fires carried T2238/#2794's `(numTurns, maxTurns)` pair.
- **RETRO-1787749880590 (08-26):** ledger-credited T2286/#2913 · T2302/#2940 · T2283/#2930 · T2301/#2929 · T2287/#2912 · T2274/#2910 · T2284/#2941; union-rescued T2291/#2921 · T2294/#2924 · T2282/#2911 · T2281/#2909 · T2275/#2923; printed-but-uncredited T2292/#2926 · T2295/#2931 · T2288/#2946; straddlers T2272/#2905 · T2244/#2828; absent run T2298/#2942.

### RETRO-1787714349337 … RETRO-1786867677764 (2026-08-16 → 08-26, ten retros) — the rate-limit floor, the pacer spine, the containment storm, the credit surface and the probe's own budget — ★ FIVE ENTRIES FOLDED INTO ONE BY R128 (every PR span and named ship kept; git holds the prices, peaks, turn coverage, credit ratios and storm counts)

Ten windows, all `implement`/`src`: RETRO-1786867677764, -1786966159317, -1787106875391, -1787193680272, -1787290856852, -1787419805720, -1787502627029, -1787578143187, -1787654213224 and -1787714349337. **Credited, rescued and hand-recovered PRs, preserved as spans (R52, R13's doctrine):** #1856–#2037 (08-16 → 08-17, 61) · #2049–#2263 (08-19 → 08-20, 53) · #2265–#2515 (08-21 → 08-22, 56) · #2376–#2710 (08-23 → 08-24, 53) · #2714–#2898 (08-25 → 08-26, 53).
**Ships named because later cycles still depend on or indict them:** T513/#1888 (branch names the task, body has no trailer; P33's shape) · T525/#1927 (metered `gh` seam) · T529/#1933 (`gh` pace floor, shipped dark) · T531/#1929 (Cloudflare Access identity seam) · T934/#2024 (required licence gate) · T7B/#2178 (`runDiagnoseThenRetry` into implement dispatch) · T1004/#2152 (plan-only merge-credit predicate) · T74/#2186 (next-unused proposal ids and the uniqueness gate) · T165/#2232 (golden-task replay suite, mechanism and seam only) · T1012/#2240 (`Remudero-Task` trailer committed so squash keeps it) · T71/#2182 (P17's `rmd receipt`, a straddler no cycle credited) · T1202/#2515 (PR creation onto REST) · T1209/#2511 (`judgeRepairStall`, no production reader) · T1038/#2321 (memory governor, unwired by design) · T1085/#2357 (trailer in the commit message only; TASK G(iv)'s origin) · T1281/#2685 (the containment guard names its unproven state) · T2204/#2691 (`mainHealthFromRollup`) · T1214/#2520 (`credit-surface-gate`, no CI step) · T1263/#2657 (state-citation gate never wired into CI) · T1249/#2612 (bounded promotion judge) · T2231/#2801 (`dispatchStarted` fed only by test fakes) · T2235/#2786 (third review state, no badge) · T2212/#2730 (bounded-retry risk judge, unwired in live dispatch) · T2216/#2765 (`NETWORK_KEYS`/`FILESYSTEM_KEYS` one level over-strict) · T2238/#2794 (the probe's `(numTurns, maxTurns)` pair, TASK N's subject).
**Structural findings that survive the fold:** the 08-16 hand recovery showed R20's 1-in-13 `blocked_*` ratio was an artifact; thirteen of eighteen uncredited 08-19 → 08-20 merges printed their URL in their own gather's harvest (the ancestor of R27-1/R28-1); the 08-21 41-minute `outside-cwd-denial` band on one host minted DR-8, and zero foreign trailers there struck the word `foreign` (R24-2); five absent runs (#2526, #2529, #2532, #2602, #2604) put P51's quarantine list at 52. Each guard storm is one event (rule 8), and every fold-line reading from these windows is UNCOMPUTABLE without TASK H.

### RETRO-1786799102812 (2026-08-15) — write tiers, sweep integrity & the freshness family: W1-T404–T500 (25 tasks / 25 PRs) — ★ FOLDED TO THREE LINES BY R34

★ 46 runs, all `implement`/`src`. **$288.330** ($6.268/run, **$11.53 per shipped task**), peak
**W1-T456 $19.453**. **12 of 25 LEDGER-CREDITED (48%)**; **13 gate-side** (ten `blocked`/`blocked_ci`,
three `incomplete`). **TURNS: 1 of 25 shipped runs lit (4%), 173 total — column UNUSABLE, blacked
out** (R21's FIRST FINDING). 19 rejected trailers = 14 self-redispatch / 5 foreign-proper, hand-split.
**6 guard-fired containment blocks on one host**, all re-dispatched. Mutation-gate **N=0, NO POSITIVE
CONTROL**. **★ FOLDED TO FAMILY LINES BY R21, THEN TO THREE LINES BY R34** — ids, PRs and load-bearing
costs preserved; per-task prose and the per-bullet framing are gone (git holds them).

- **LEDGER-CREDITED — 12 tasks, $89.985**: W1-T450/#1695 · T454/#1740 · T457/#1771 · T458/#1772 ·
  **T473/#1781 *$17.682*, dearest credited** · T476/#1782 · T474/#1791 · T482/#1808 · T487/#1815 ·
  **T495/#1835 — the read-sensitivity axis, DARK on arrival** · T497/#1842 · T498/#1843.
- **GATE-SIDE MERGES THE W1-T51 UNION RESCUED — 13 tasks, $101.058**: W1-T404/#1709 (the write-tier
  split) · T449/#1690 · T453/#1753 · **T456/#1766 *$19.453*, the window's peak run** · T461/#1773 ·
  T463/#1775 · T468/#1780 · T470/#1783 · T477/#1800 · T486/#1812 · T488/#1821 · T496/#1844 ·
  **T500/#1849 *$13.234/173t* — the ONLY run here with a lit turn column**.
- **MERGED ON `main`, CREDITED TO NO RUN — 2 PRs, NOT in the 25: W1-T481/#1797, W1-T490/#1825**,
  trailered and merged, visible only as rejected rows because every candidate run's head branch belongs
  to a run outside the window. R18-1's metric, and **the origin of TASK G — which R34 RETIRED after
  four consecutive empty readings** (see the TASK G tombstone). **UNCREDITED REMAINDER — 21 runs,
  $97.287** (`blocked_containment`×6 guard-fired, `incomplete`×4, `blocked_ci`×4, `no_pr`×4,
  `blocked`×2, `already_satisfied`×1), routed through the standing credit-artifact fold-line.

### RETRO-1786578394991 / RETRO-1786537819709 (2026-08-12) — the GAP-FILL window and the board/verdict-integrity & learning-loop cycle (12 + 27 PRs) — ★ TWO ENTRIES FOLDED TO ONE BY R29

★ **GAP-FILL (W1-T388–T410, 12 tasks / 12 PRs, 34 runs, $175.550, $14.63/shipped, turns 12/12 lit avg
99.706, peak W1-T406 $23.043/256t; 7 ledger-credited, and the 5 gate-side merges the W1-T51 union
rescued are exactly the 5 `blocked_*` runs).** Re-derived from an all-time marker BETWEEN two
already-logged cycles — **its dollars are not a trend point.** CREDITED: **W1-T393/#1521 (the
mutation-ratchet rung D-10, shipped with its `mutation.ratchet_verdict` call site UNWIRED — lifetime
N=0 begins here)** · T399/#1542 · T402/#1543 · T400/#1551 · T401/#1552 · T407/#1584 · T408/#1588.
UNION-RESCUED: T394/#1492 · T397/#1495 · T398/#1505 · **T406/#1559 (peak run)** · **T410/#1591, the
PLAN-STATE TRUTH RUNG itself, which fired BLOCKING on R18's own entry.** Uncredited remainder 22 runs /
$78.6, routed through the standing credit-artifact fold-line.

★ **BOARD/VERDICT-INTEGRITY & LEARNING LOOP (27 tasks / 27 PRs, $224.146, 0/64 `budget_usd` trips, peak
W1-T387 $15.477, 37 rejected trailers, turn column 46% dark — P40(i) RE-OPENED; first haiku row ever,
W1-T426/#1621 $0.295/62t).** **5 of 26 ledger-credited (19%)**, inside the metric's own range and
therefore UNATTRIBUTED (P43(ii)), not a collapse: T418/#1605, T416/#1607, T420/#1610, T422/#1612,
T424/#1614. Union-rescued 21: T364/#1417, T368/#1414, T371/#1425, T372/#1423, T373/#1424, T374/#1434,
T375/#1429, T376/#1430, T379/#1436, T380/#1437, T381/#1438, T382/#1453, T383/#1454, T387/#1442,
T409/#1597, T411/#1595, T413/#1602, T414/#1604, T415/#1606, T423/#1613, T426/#1621. ★ **PLUS ONE THE
UNION COULD NOT SEE, ADDED BY HAND: W1-T419/#1609** — merged on `main` with **no `Remudero-Task`
trailer at all** while #1617 on a foreign branch carried it: 27 tasks, not 26, and P47's completest
instance to date. The load-bearing ships: **T379/#1436 `rmd ledger-grep`, a union that FAILS LOUD when
no archive was read (P48(i) as a verb)** · **T409/#1597, the OFFLINE shipped/not-shipped contradiction
refusal that BLOCKED R18** · **T423/#1613, the golden-verdict fixture corpus** · **T419/#1609, the
citation loop — *the ship with no trailer*** · **T420/#1610, `learningDuplicateViolation` DARK by its
own admission** · **T415/#1606, `deriveStatus` DEFERS on a truncated board fetch** · **T383/#1454, the
drift-gated CAPABILITY SNAPSHOT generated into this very file** · **T413/#1602, P39's sanctioned no-op
exit** · T364/#1417, the cost-ceiling write control.

### RETRO-1785992364048 / RETRO-1785919636675 (2026-08-05 → 08-06) — the console tabs + governor wiring, then the daemon lanes + escalation quality (25 + 25 PRs) — ★ TWO ENTRIES FOLDED TO ONE BY R29

★ **CONSOLE TABS & GOVERNOR WIRING (25 tasks / 25 PRs, $391.379, 14 ledger-credited (56%) / 11
gate-side, peak W1-T336 $23.094/218t, 22 rejected trailers of which 12 FOREIGN across T314×6, T309×3,
T320×2, T324×1; four `diagnose` runs, none merged).** Governor wiring: T316/#1257, T317/#1259,
T321/#1277, T325/#1297, T329/#1306, T330/#1307, T331/#1310, T332/#1312, T333/#1321. Four-tab console:
T334/#1322, T335/#1323, **T336/#1324**, T315/#1325. Dispatch/plan integrity: T311/#1236, T318/#1263,
T319/#1270, T327/#1304. The gate's own false positives: T312/#1247, T313/#1249, T322/#1292, T328/#1305.
Preflight/flake/plan record: **★ T338/#1327 at $3.482/53t — the seventeen-rediscovery preflight
`maxBuffer` defect, the fix R15-1 pre-registered and R16 scored `HIT`** · T337/#1326 · T326/#1302 (the
cycle's only `docs`-class run) · T310/#1231.

★ **DAEMON LANES & ESCALATION QUALITY (25 tasks / 25 PRs, $223.251, 12 ledger-credited (48%) / 13
gate-side, turns lit 24 of 25 (2991), peak W1-T349 $27.118/151t, 10 rejected trailers of which 4 FOREIGN
all W1-T343 vs #1361).** Daemon lanes — **P19's parallel dispatch LIVE**: T339/#1329, T340/#1331,
T341/#1332, T342/#1340, **T343/#1363 (the task that cost 5 dispatches and 4 foreign rejections)**,
T344/#1365. Escalation quality: T345/#1368, T346/#1369, T347/#1371, T348/#1372, **T349/#1379
$27.118/151t**, T350/#1378, T354/#1385. The gate's own integrity: T351/#1380, T352/#1381, T353/#1389,
T359/#1399, **T362/#1404 — `base_unknown`, P48(i) in the affirmative**. Wiring dark organs + the plan
record: T356/#1393, T357/#1397, **T358/#1398 — `planHealthSweep` into the gather**, T361/#1403,
T363/#1410, T366/#1411, T367/#1412.

### RETRO-1785778396449 / RETRO-1785599040918 (2026-08-01 → 08-03) — accounts, dispatch integrity & the status board, then the gate/claim-integrity, credential & fix-rung cycle (16 of 25 then 10 of 25 ledger-credited; 47 tasks / 50 PRs) — ★ TWO ENTRIES FOLDED TO ONE BY R34

★ **R13 (…599040918): 16 of 25 CREDITED (64%)**, 9 gate-side (W1-T169/#987, T194/#990, T221/#978,
T265/#1022, T268/#1032, T272/#1044, T273/#1047, T279/#1062, T280/#1065); turns OMITTED not zeroed (3 of
25 nonzero, 294 of 321); costs **$153.196** of **$167.119**; 0/34 `budget_usd` trips, peak W1-T169
**$17.676**. ★ **R14 (…778396449): 10 of 25 CREDITED (40%)**, 15 gate-side (W1-T281/#1078, T286/#1106,
T288/#1192, T289/#1154, T290/#1156, T291/#1164, T293/#1169, T296/#1177, T297/#1179, T298/#1193,
T299/#1198, T301/#1202, T302/#1204, T304/#1209, T307/#1216); turns 19 of 25 nonzero (1466 of 1736);
costs **$161.095** of **$182.967**, the $21.872 remainder being 23 uncredited runs overwhelmingly
sibling re-dispatches (W1-T295 ×8, T288 ×6, T292 ×5); 0/48 trips, peak W1-T294 **$12.965**.
★ **ZERO no-op-close PRs — R13's pre-committed test on W1-T271/#1040 + T272/#1044 PASSED**, and
**R14's pre-committed effect test on that same pair PASSED**; neither P29(i) nor P39(i) closed with it.

- **R13's families** — THE ACCOUNT ARC 4 (W1-T265/#1022 · T266/#1024 · T267/#1026 · T268/#1032) →
  **$26.341** · **DISPATCH INTEGRITY 2, BOTH OPEN-PROPOSAL HALVES BUILT** (the lifetime dispatch cap no
  ledger step can reset, T271/#1040 = **P29(ii)** · the sanctioned `ALREADY_SATISFIED` exit, T272/#1044
  = **P39's dispatch-side half**) → **$12.136** · THE STATUS BOARD 4 (T279/#1062 · T280/#1065 ·
  T282/#1070 · T275/#1050) → **$36.278** · THE REVIEW GATE 4 (T274/#1048 · T273/#1047 · T277/#1052 ·
  T226/#983) → **$21.036** · OPERATOR & PLAN HYGIENE 7 (T169/#987 · T221/#978 · T276/#1049 ·
  T278/#1051 · T264/#1000 · T194/#990 · T284/#1073) → **$46.373** · **★ THE NO-OP REMAINDER — 1 task,
  4 PRs, $11.032, ZERO PRODUCT CODE** (T254 closed against work PR **#720**: #1007 → #1012 → #1015 →
  #1016), kept because it is the baseline R14's zero-reading is measured against; the honest count of
  tasks that changed product code is **21**.
- **R14's families** — REVIEW / CLAIM INTEGRITY 5 (W1-T304/#1209 · T305/#1213 · T307/#1216 ·
  T302/#1204 · T297/#1179) → **$43.236** · DISPATCH INTEGRITY 4 (T299/#1198 · T298/#1193 · T300/#1201 ·
  T296/#1177) → **$25.651** · THE CREDENTIAL FAMILY 3 (T292/#1174 · T293/#1169 · T289/#1154) →
  **$16.041** · CI PARITY 2 (T294/#1175 · T295/#1215, the task that cost **8 dispatches**) →
  **$15.728** · THE CLASS-C CONSOLE-PANEL BATCH 6 (T281/#1078 · T283/#1080 · T285/#1085 · T286/#1106 ·
  T287/#1150 · T288/#1192) → **$31.880** · STATUS BOARD + DIAGNOSIS 4 (T301/#1202 · T306/#1214 ·
  T290/#1156 · T291/#1164) → **$23.560**, plus **T303/#1208 $4.999/76t**, the second `diagnose`-typed
  run ever recorded.

### RETRO-1785456064479 (2026-07-30) — the ratified backlog drains: P19 + P34 + P37 (25 tasks shipped)

★ **4 of 25 LEDGER-CREDITED (16%)** — W1-T225/#935, T249/#907, T250/#898, T261/#885; 21 gate-side.
Turns OMITTED, not zeroed (3 of 25 nonzero, 339 of 419). Costs sum to **$244.319** of **$277.487**.
**★ FOLDED TO FAMILY LINES BY R13, AND TO SIX LINES BY R50 — every id and PR number preserved,
descriptive clauses deleted.** **P19 CLOSED** — parallel dispatch, all three rungs (W1-T170/#888 ·
T171/#890 · T172/#896, $19.010; rung 2 stays BANKED until a rung-1 escape appears in the ledger) ·
**P34 CLOSED** — presence-aware autonomy (W1-T248/#903 · T249/#907 · **T250/#898, the per-model-class
weekly-burn accounting the Calibration model table runs on** · T251/#899, $30.386) · **P37 CLOSED** —
the Tier-1 policy file (W1-T252/#901 · T253/#921, $25.801) · ESCALATION INTEGRITY (W1-T195/#969 ·
T196/#972 · T186/#931 · T198/#933, $39.256) · DECISIONS + WRITE-PATH HYGIENE (W1-T191/#966, $23.119) ·
REMAINDER, 11 (W1-T168/#884 · T174/#917 · T175/#923 · T176/#926 · T180/#928 · T202/#892 · T225/#935 ·
T236/#936 · T237/#938 · T238/#940 · T261/#885, $106.747) — **W1-T202/#892 at $35.384 is still the
second-costliest run ever recorded, behind R11's W1-T193 by $0.259.**

### RETRO-1785341166059 (2026-07-29) — the gate-integrity ladder + onboarding + the flywheel (94 tasks shipped) — ★ FOLDED TO TEN LINES BY R53, ITS PR NUMBERS PRESERVED AS SPANS

★ **20 of 94 LEDGER-CREDITED (21%)**; the 74 unmarked are gate-side merges the W1-T51 union rescued.
Turns OMITTED, not zeroed (58 of 147 runs at exactly 0). Costs sum to **$867.986** of **$979.601**.
**★ R13 folded this entry to ten family lines; R53 folds those lines to their SPANS** — the same
treatment R52 applied to the five longest entries in this log's tail, and for the same reason: after
eight weeks the per-family id lists are a census no later cycle has cited, while the spans and the four
ships that ARE still cited remain. **THE FAMILIES (tasks → $):** gate/review integrity 13 → $67.218 ·
proof-dialect + plan-lint 6 → $68.406 · brownfield onboarding 4 → $43.563 (**P24 CLOSED**) · learning
flywheel + miners 8 → $111.191 (**P12/P13/P14/P18/P20/P23 CLOSED**) · sweep/reconciler 12 → $80.425 ·
daemon durability + worker spawn 11 → $141.752 · ledger/inbox/write atomicity 12 → $95.159 · console +
digest 10 → $176.278 (the cycle's costliest arc) · CI/commit/mount hygiene 11 → $58.619 · docs +
operator surface 7 → $25.375. **PR SPAN: #479–#870.** **Named individually because later cycles still
cite them:** **T167/#606** (model/effort routed by task risk and class — the row the Calibration table
exists to measure) · **T160/#853** (the retro's own cadence trigger) · **T254/#720** (the work PR R13's
four no-op closes keep rediscovering) · and the three PRs whose entire content is a no-op close of a
stale re-dispatch — **W1-T7/#772, W1-T12a/#725, W1-T99/#731** — **P39's ground truth.**


### RETRO-1784512714705 / …556575522 / …626054083 (2026-07-19 → 07-21) — the knowledge holes, the W3 panel/console/intake lane and the console-instrument + ratification-inbox + governor cycle (28 + 21 + 23 merges) — ★ THREE ENTRIES FOLDED TO ONE BY R25, THEIR PER-DAY ID LISTS FOLDED TO SPANS BY R53

★ These three consecutive July cycles were already family-folded by R12/R14/R16 and header-folded by
R25; **R53 folds the three surviving per-day id lists to SPANS**, on R52's precedent and for its reason —
the lists were a census no later cycle has cited, while the findings and the individually-cited ships
are kept. **THE FINDINGS THAT SURVIVE:** (1) **28/28 of 07-19's merges were GATE-SIDE and the run-verdict
column was wrong every time** — still P30's ground truth, and W1-T51/#97's union half is the sole reason
those entries exist at all; (2) 07-20 posted **the first non-zero credit column since R7 (13 of 21)**;
(3) 07-21 recorded the **inversion that mined P35 (now folded into P38): only 8 of 23 were
ledger-credited and W1-T150/#358, the fix for exactly that, merged FIRST.** Two live organs are named
here and nowhere else: **W3-T8/#305's `panel-skill-run` POST route is still unregistered** (a P38
instance now ten cycles old), and **T111/#373's approval telemetry has read `0/0/0%` or a byte-identical
constant every cycle since** (P40(ii)) — **and this cycle it reads 0/0/0% again, on a window whose row
count MOVED**, which is where that thread is answered.
- **2026-07-19 — 28 merges, ALL gate-side, $151.952. PR SPAN #194–#282.** The knowledge-hole family
  W1-T29–T40 ($65.597 · 954t; **W1-T29 took ×10 redispatches before credit** — P29's exemplar), the
  fleet/quality remainder, the descriptionless trio, the W2/W3 remainder — and **W1-T1/#255**, the task at
  the centre of the redispatch storm (~130 dispatches, ONE owned merge).
- **2026-07-20 — 21 merges, 13 credited, $171.534. PR SPAN #291–#346.** The W3 panel + plan verbs (peak
  **W3-T5/#300**, $16.141/154t), the `rmd serve` console family, the intake lane, the W3-T2 dashboard,
  security/hygiene and triage/plumbing — **W1-T52/#308 the FIRST `diagnose`-typed run ever to reach
  calibration**, and **W3-T8/#305** the unregistered route named above.
- **2026-07-21 — 23 merges, 8 credited, $247.388. PR SPAN #358–#457.** Floor + verdict integrity,
  including **T128/#414 — THE DEAD PROOF FLOOR, 101 of 126 runnable-dialect proofs that could never
  execute**; the console/live-state family; **the P25 ratification inbox end to end** (W1-T110/#368,
  **T111/#373**, T192/#457) → ★ **P25 CLOSED**; credit + the plan-PR emitter (**W1-T150/#358**); and the
  layered-knowledge + governor pair.

### RETRO-1784383376396 (2026-07-18) — flight control + the PR-pipeline reconciler (14 merges)

**★ FOLDED TO FAMILY LINES BY R13** (ids/PRs/costs/turns preserved, per-task prose DELETED).

- **THE P22 FIX/CLARIFY FAMILY — 5 tasks** (W1-T76/#158 $9.701/148t, the blocked_review FIX RUNG that
  absorbed **P21** verbatim · T78/#168 $21.066/215t, the CLARIFICATION-QUESTION rung · T94/#166
  $5.470/53t · T95/#167 $4.503/70t · T93/#165 $2.599/30t)
- **FLIGHT CONTROL, ALL FOUR LAYERS — 4 tasks** (W1-T20/#132 $3.619/42t tripwires → T21/#141
  $6.829/77t the flight judge → T22/#142 $3.065/50t risk bands → W2-T1/#145 $3.317/31t the specialist
  panel) · **the Calibration section's burn-rate signals key off Layer 1**
- **THE REMAINDER — 5 tasks** (W1-T100/#173 $19.270/175t, blocked_ci → the ci-log fix path · T80/#159
  $4.319/72t, an OPEN PR means IN-FLIGHT · **T75/#138 $5.532/87t, operator corrections made SUPREME in
  `deriveStatus` + `rmd correct` — the writer P33's quarantine list extends** · T20d/#140 $3.879/61t,
  the retro plan-health sweep · T26/#176 $4.464/92t, the architecture-fitness tier)

### RETRO-1784213948025 / RETRO-1784206755808 (2026-07-16) — the deterministic floor, the gather union, the reviewer mount

**★ FOLDED TO FAMILY LINES BY R13** — these were the last sections still carrying full per-task prose,
i.e. the plan's OLDEST entries were its most verbose. Ids/PRs/costs/turns preserved, prose DELETED.

- W1-T65/#122 $7.123/94t — ★ **the deterministic FLOOR executes whitelisted proofs against the PR
  head**, so the gate is correct whether or not the LLM reviewer completes (ratifies **P15**; closes
  the FALSE-PASS/FALSE-BLOCK blind-floor hole) · W1-T63/#104 $6.938/101t (P10) · W1-T60/#105
  $6.013/98t · W1-T51/#97 $4.343/64t — ★ **the gather unions ledger∪GitHub** (**P11**), the mechanism
  every SHIPPED-log "gate-side merge" line above depends on · W1-T17/#99 $3.797/62t — the isolation
  preflight probe (FIELD FINDING 11b; the probe P41 wanted hoisted — P41 RETIRED by R14)

### RETRO-1784155126258 (2026-07-15) — the security tier + the dep lane + the first integrity fix

- W1-T62/#93 $4.107/75t — anchored PR_URL parse + run-ownership guard, **the ancestor of every
  ownership-assert rejection P29/P33 argue about** · W1-T54b/**#91** $2.951/18t · ★ **ATTRIBUTION
  CORRECTED — the ledger and that gather both name #80 (Dependabot's PR); that is FALSE, #91 is this
  run's output.** The residue is P33(iii)'s first quarantine entry · W1-T54/#87 (gate-side; the run
  ended blocked_review at $8.86/93t) · W1-T24b/#85 · W1-T23/#76 · W1-T24/#75 — all gate-side merges

### RETRO-1784133446353 (2026-07-15) — the 17 merges that CLOSED WS-1

- **THE WS-1 EXIT PROOF — 3 tasks drained by `rmd daemon` with no human in the loop**
  (SBX-T1/sandbox#6 $1.13/9t · SBX-T2/sandbox#7 $1.19/9t · SBX-T3/sandbox#8 $1.13/8t)
- **THE DAEMON + CLI CORE — 11 tasks** (W1-T12a/#61 $3.73/47t · T12b/#62 $3.58/58t · T12c/#63
  $3.21/53t · T11/#56 $3.78/62t · T9a/#53 $1.92/31t · T9b/#54 $2.83/45t · T9c/#55 $3.98/58t ·
  T14/#65 $2.18/41t · T15/#66 $1.81/22t — **§13's plan-sync flow, the one this very PR rides** ·
  T7/#48 $5.33/63t · T6/#47 $4.89/69t)
- **GATE-SIDE — 2 tasks** (W1-T5/#42, mounts.yaml v0 + Tier Invariant validation, unblocked by the
  rule-16 Architect fix #44 · T8/#49, escalations as GitHub issues + notifier + digest)
- **W1-T4** — HeadroomTracker v0 — /usage parser → craigoley/remudero#39 · $1.92 · 28 turns

### Earlier

- **THE REVIEWER + ESCALATION ORIGINS — 8 tasks, FOLDED BY R13** (W1-T1C/#11 $2.26/30t the reviewer
  worker + rubric · W1-T1D/#12 $1.28/21t its ENFORCEMENT wired into `run-task` — **rule 14's founding
  case, "the call site is a deliverable", which P38 is still arguing** · W1-T3 arc 5/5: #26 $2.99/37t,
  #27 $2.90/31t, #28 $2.64/42t, #29 $1.77/21t, #30 $3.73/31t, arc total $14.03/162t · W1-T3F/#35
  $2.31/21t, the rule-16 correction that made the reviewer verify REPO STATE · **W1-T19/#34 $4.05/49t
  — the Promptsmith LEARNINGS injection, i.e. the READ side of the compounding thesis whose WRITE side
  P38's TASK A is still trying to build**)
- **THE FIRST GREEN LOOP — 3 tasks** (WS-0 spike/#1 $0.86, 7/7 verdicts GREEN, ground truth in FIELD
  FINDING 10 · SB-HELLO/sandbox#2 $0.41 · CI-GREEN-PROBE/#5 $0.44)

## Calibration (observed — current cycle first; prior-cycle evidence follows)

**RETRO-1797656264383 (2026-12-19): R128 observed task-type calibration for W1-T5.** Dollars are notional API-equivalent, not billed spend, and P65's mount freeze forbids re-basing. The populations are still unreconciled (**P73**): 7 type merges, 7 class merges, 26 closure merges (16 docs, 10 src), 26 SHIPPED-union ships and 7 Merged-since-marker rows. Implement reads 14% merged at 1.238 turns and $1.332 per run after R127's 47% / 1.118 / $0.736. Twenty-five ships print 1–2 turns at up to $3.536, so the turn column is never a re-basing input (**P72**, DR-18(i)). Triage rows print a recorded zero price while G-17 prices five triage rows at $0.51, which does not prove free work.

| task_type | runs | merged | avg $ | avg turns | total $ |
|---|---|---|---|---|---|
| diagnose | 2 | 0 | $0.794 | 2 | $1.587 |
| implement | 21 | 3 | $1.332 | 1.238 | $27.971 |
| recon | 10 | 4 | $0.307 | 1.4 | $3.074 |
| triage | 7 | 0 | $0.000 | 0 | $0.000 |

**Task-class observation (W1-T167):** `docs` (13) and `src` (18) hold 31 of the 33 priced runs, and the two runs without a class are both $0 (**P72**). Type and class dollars both total $32.632. `docs` now holds one implement run ($0.547, 1 merge) beside recon plus diagnose, a docs-authoring population of one, so the routing discount is still unmeasured (DR-21).

| task_class | runs | merged | merge rate | avg $ | avg turns | total $ | output tokens | merge source | turns/merge | output tokens/merge |
|---|---|---|---|---|---|---|---|---|---|---|
| docs | 13 | 5 | 39% | $0.401 | 1.615 | $5.208 | 125290 | shipped (n=11) | 1.909 | 11390 |
| src | 18 | 2 | 11% | $1.524 | 1.278 | $27.424 | 472628 | shipped (n=8) | 2.875 | 59078.5 |
| triage | 7 | 0 | 0% | $0.000 | 0 | $0.000 | 0 | shipped (n=0) | n/a (0 merges) | n/a (0 merges) |

**Prior cycles (FOLDED — trend only; ledger-merged first, real ships in parentheses):** **R58–R127 FOLDED TO A BAND BY R94–R128** (per-cycle endpoints and run/merge lists are deleted; git holds them). Implement read 1–40 runs and 0–18 merged per cycle (R111's 18 was a ledger-credit batch, **P70**), at **$0.000–$4.580 per run** and 0.462–67.55 turns, ending at R127's 17 / 8 / $0.736 / 1.118 turns ($12.507 total); the wide band is not a central value (P54) · **R1–R57 FOLDED TO ONE BAND BY R111** (per-segment run/merge totals, turn series and coverage-stamp series deleted; git holds them): **$0.145–$10.650 per run**; turn columns read 0–116.2t but were dark, sub-40% covered or arithmetically wrong across R20–R57, so do not use them. R8 is churn-poisoned by the W1-T1 spin loop and never to be re-based on; R1–R7 is pre-fleet. R44–R57's coverage-stamp series described the SENSOR, not the column: its "full" readings were window coverage, never a repaired writer (DR-18(i)).
**Calibration use:** NET STATE's DR rules own corpus, denominator, clock, coverage, ownership and deduplication contracts. P72/P73 require input coverage and reconciled aggregates before a mount change; a quiet window never proves a writer repaired. P29(iii)'s credit-rejection annotation remains held. Correct sibling-run ownership refusals are not task failures.

## Retro proposals (PROPOSALS ONLY; NOT yet in plan/tasks.yaml)

**★ MIGRATED TO RECORDS BY R123 (W1-T3102 ruling; DECISIONS.md 2026-09-22).** Each live proposal is now one record, `plan/proposals.d/P<N>-<slug>.yaml`, holding its id, title, status, an executable falsifier and its source; `rmd lint-plan` loads every record. R123 moved the 57 `P<N>` bullets this section carried (about 2,600 lines, with the TASK letters and per-cycle mining blocks around them) into those records, keeping every id, and deleted the prose here; git holds it (`git show bf1ba6c83a:MASTER-PLAN.md`). Each falsifier names the artifact whose arrival would discharge its record (DR-26). The identifier is a proposed name, so a remedy that ships under another name must update the record. A record's new evidence goes into its YAML file, never back into this section. The one-line index below keeps the duplicate-id gate (`test/plan-proposals.test.ts`) reading a live list.

**MINT DISCIPLINE (standing).** Before writing an id, take the next unused number across both stores: the highest `P<N>` among the `plan/proposals.d/` records and this index (the #125/#118 P21 collision). A finding earns an id only when no existing record's MECHANISM covers it; otherwise it is ROUTED, and the routing is stated in the cycle's mining block. A harvest item no record owns is NOTED AND NOT ROUTED, because an invented routing is a mint in disguise. A closed id stays closed whether its evidence returns or not. **R128 minted no proposal; the highest id is P93 (records and index), so P94 is next.** TASK letters are proposed tasks under their parent records, and none is filed: A and B (P38), C, F and G (P47), D, H (with E folded in) and K (P40), I (P30's descendant: name the blocking check at block time), J (the R20 plan-health batch), L (retired into P59/P64), M (P50) and N (P52/P50). The next unused letter is O. No ratification this cycle, and no un-park.

**THE STANDING CREDIT-ARTIFACT FOLD-LINE.** From R8 on, the dominant non-merged verdict classes (`blocked`, `blocked_ci`, `no_pr`, `incomplete`, `pr_attribution_failed`, and now `handed_off`) have been mostly write-side credit artifacts: the work merged gate-side and the run's own verdict did not record it. They are never re-mined as classes; they route to P29/P30/P33/P39/P47/P57, and the reading defect to P38. The union column is non-incremental (**P70**, DR-30), and a rare, clustered defect may not be cited as the cause of an ambient band.

**★ R128 RETRO PROPOSALS — FAILURE MINING (PROPOSALS ONLY; nothing filed). No proposal minted; the highest prior id is P93 across the records and this index.** Every failure below routes to an existing record's mechanism, so none earns an id. The verdict rows were read out of band from the ledger (DR-4), because the gather prints only their counts.

- Claim on an unreachable origin (**P52/P42**): `blocked_git_fetch`×1, wt-sbx-28-1797631597574 at `dispatch.claim` (2026-12-18T22:15Z), where `git push` to `remudero-sandbox` timed out at 300 s on an SSL timeout. Refusing is correct, because two hosts once each spent on an unpublished claim, but nothing was observed, so it is a retry. The gather prints it as an unmapped class and its infrastructure section as "None". Evidence added to P52's record.
- Containment probe that never ran (**P52/P48**): W1-T17414-1797642888168 ended `failed` at `preflight.containment` (`git init -q`, cause `run-error`, $0), and its sibling run merged #22815. It is the third member after R127's two, while the guard table reads zero over fifteen markers. Evidence added to P52's record.
- Proof refused before PR open (**P78**, DEBT (8)): W1-T14439 and W1-T16675 are `executed_stale`, passing on head and base because each claims non-regression. W1-T17161's `unit test:` title resolves to no candidate file, and its second run ended `no_pr`. Each spent a full implement run before the refusal. Evidence added to P78's record.
- Correct refusals: W1-T16596's proof fails on its own head. W1-T15830's grep target lacks the 31-row count because the rows could not be recovered, and its harvest asks for an authorized export.
- Wiring review findings (**P93**, DEBT (23); **P63**): W1-T14479's proof injects `taskLookup`/`stateDir`, and its fix round asks for scope on `.github/workflows/proof-discrimination-gate.yml`. W1-T14519 exceeded its canonical scope, and its fleet-allowance forwarding through `src/run-task.ts` is out of scope. Evidence added to P93's record.
- Pre-push verbs (**P88**, DEBT (18)): W1-T14465 (`rmd preflight --fast`), W1-T16959 (`preflight-author`, tsx IPC EPERM) and W1-T14183 (loopback) ask for checks to be rerun outside the sandbox. Evidence added to P88's record.
- Claim and verdict mapping (**P42/P76**, DEBT (1)): `blocked_git_fetch`×1, `failed`×4, `handed_off`×5 and `incomplete`×9 stay unmapped, and `inter-agent` falls to 0. `no_pr`×2 end with the worker's own account; W1-T15250's harvest says its index entry and regeneration check already pass (**P46**).
- Credit idempotency (**P70**, DEBT (3)): 0 of 26 union pairs repeat R127, and a cycle with no repeat does not test the key.
- Retro lane (**P69/P86**, DEBT (4)/(16)): R127's plan-sync #22211 is in neither list, the tenth in a row.
- Receding corpus and lane versus fleet (**P54/P65**, DR-25): 415 task-subjected merges land between the marker and the corpus start unread, and 31 of the 57 after it are in neither ship list.
- Ownership (**P74/P62**, DEBT (5)): W1-T17414's failed run is refused for #22815, which is credited to its sibling.
- Coverage and reconciliation (**P72/P73**): two $0 runs lack a class; closure's 26 merges disagree with the class table's 7; G-17 prices 46 implement rows against calibration's 21; triage prints $0 against G-17's $0.51; weekly burn leaves 10 runs unresolved.
- Window readings (**P54**): D-10 falls from 26 runs to 5 and ratification from 32 approvals to 20, each over a read budget that drops older rows.
- Goals (**P90/P48**, DEBT (20)): three goals print `null` after-values, not PENDING.
- Coherence (**P83/P85**): 190 disagreements over 5,350 shards, identical a sixth cycle; no writer named.
- Procedural (proposals only): implement `clean_single_strike` 2 (W1-T14465, W1-T17378) and recon `clean_single_strike` 3 (W1-T17386, W1-T17388, W1-T17389), all new ships, but "single strike" is read off a turn column that prints 1 for nearly every run (**P72**). No skill draft cleared the floor.
- Noted, not routed: W1-T14588's harvest says the reach ratchet's "already on main" check matches import sites by line, so a pure line shift is flagged as new; W1-T17410 asks for per-test timings across timed-out and passing shards.

**R128 COMPRESSION:** fold the R127 SHIPPED entry into the R70–R127 index, dropping its prices, turns and credit notes to git (every PR link and out-of-band id kept). Fold the five 2026-08-16 → 08-26 SHIPPED entries (ten retros, about 90 lines of prices, peaks, turn coverage, credit ratios and storm counts) into one ids-and-spans entry, keeping every PR span, all twenty-five named ships and the DR-8, R24-2 and P51 founding facts. Replace the R127 CURRENT, calibration, failure-mining and compression blocks, and fold R127 into the calibration band. No guard is retired.

**(j) THE STANDING DEBT LINE — EACH ENTRY WITH ITS AGE IN CYCLES (R51-5's arm, still firing).** This rung has proposed the same corrective tasks every cycle and filed none; each entry's mechanism lives in the record it names, and opportunity intake reads this line.
**(1)** `plan/mast-mapping.yaml` (untouched since #1270) needs `incomplete`, `blocked_transient` and `failed` rows, its merge-state join must exclude ledger-credit rescues, and `blocked_inflight` must map to no failure category (P42/P76) — **AGE: 92 cycles; R128 leaves `blocked_git_fetch`×1, `failed`×4, `handed_off`×5 and `incomplete`×9 unmapped, and `blocked_git_fetch` is an infrastructure refusal the infrastructure section does not count**.
**(2)** struck by R69 (W1-T49 retired, #6254).
**(3)** the credit row needs an idempotency key (P70) — **AGE: 70 cycles; R128 reads 0 of 26 repeats, which tests nothing, and the key is still absent**.
**(4)** the retro lane needs a per-run key (P69) — **AGE: 72 cycles; R127's plan-sync #22211 is in neither ship list, the tenth in a row**.
**(5)** the ownership assert must resolve across all runs of a task id (P74) — **AGE: 67 cycles; R128 refuses W1-T17414's failed run for #22815, which its sibling run is credited for**.
**(6)** `blocked_budget` rows must carry the limit that fired and the reading it fired at (P44) — **AGE: 65 cycles**.
**(7)** the id reservation must record a real branch, admit a self-hand-off and survive a mid-session credential expiry, and a PR-body defect must reach a rung holding `gh pr edit` (P77) — **AGE: 64 cycles; R128 adds W1-T17429's and W1-T17420's requests for a write-enabled session**.
**(8)** the acceptance dialect needs a non-regression proof form, a `grep:` proof aimed inside the task's own `files:` list, and a check that a `unit test:` bare title resolves to a real test (P78) — **AGE: 63 cycles; R128 adds W1-T14439 and W1-T16675 (`executed_stale` non-regression proofs) and W1-T17161 (an unresolvable title), each refused only after a full implement run**.
**(9)** the expiring-fixture/shared-counter census must warn and file rather than block unrelated PRs (P79) — **AGE: 62 cycles**.
**(10)** the `gh` cadence floor must stamp its clock on the ALLOWED call only and count its refusals (P80) — **AGE: 61 cycles**.
**(11)** a record whose falsifier can close a criterion the same record asserts must be refused at filing time, or the reviewer's input must carry the falsifier (P81) — **AGE: 60 cycles**.
**(12)** struck by R89 (P82 retired on #7862).
**(13)** the selector-shadow gardener must file under the id convention and dedupe per edge, not per head (P83) — **AGE: 45 cycles; 190 disagreements over 5,350 shards, identical a sixth cycle**.
**(14)** struck by R93 (P84 retired on its own kill trigger).
**(15)** `lint-plan` must refuse a new `plan/tasks.d` shard whose filename fails `shardSlugFromPath`, whoever files it (P85) — **AGE: 35 cycles; the four `NEW-1*` filenames and one three-record shard persist**.
**(16)** the squash subject must come from the task record, and a required check must refuse a `wip` type or scope in a PR title (P86) — **AGE: 34 cycles; R128 adds #22211 to the plan-syncs merged under the orientation-regeneration subject**.
**(17)** the plan-state truth rung's extractor must end a clause at a sentence boundary (P87) — **AGE: 33 cycles; R128 is UNEXAMINED on 4 lines a fifteenth time**.
**(18)** the pre-push prompt must prescribe only verbs the worker environment can run, or the harness must run them and inject the result (P88) — **AGE: 30 cycles; R128 adds W1-T14465, W1-T16959 and W1-T14183**.
**(19)** the fix round's evidence must carry a failing check's `FAILED` lines wherever the check prints them, or the round must not spend a strike (P89) — **AGE: 29 cycles; no new member in R128**.
**(20)** a goal's after-window must start at its last task's settlement, and the rung must print PENDING until it fills (P90) — **AGE: 27 cycles; R128's three goals print `null` after-values, not PENDING**.
**(21)** machine plan lanes must not merge two edits to one shard unless one was linted on a base holding the other (P91) — **AGE: 26 cycles; no new member in R128**.
**(22)** a task's own deliverable path must be in its declared files at filing time, and a push that drops an undeclared file must say so (P92) — **AGE: 5 cycles; no new member in R128 (W1-T14519's scope refusal routes to P63)**.
**(23)** a proof must reach the production producer its claim names, or a check must refuse it before review (P93) — **AGE: 3 cycles; R128 adds W1-T14479, whose proof supplies the `taskLookup`/`stateDir` production never has**.
**Twenty entries are open, with a combined dwell of 943 cycles** (**P71**). **Routed with no DEBT line:** the ratification reading (20/0 over 148,038 rows; 3,003,069 older rows dropped by the read budget) goes to **P48**, and LEARNINGS at 86 (6 added since the marker) remains a historical intake/wiring debt (T420/#1610), not evidence of learning that reached a worker.

**INDEX — one line per record (status in backticks).**

- **P93** `open` — A proof that injects its producer's output passes on a path the production producer never feeds → `plan/proposals.d/P93-proof-injects-its-producer.yaml`
- **P92** `open` — A task whose deliverable path is absent from its own declared files loses that file at push, and fix rounds re-find the loss → `plan/proposals.d/P92-deliverable-outside-declared-files.yaml`
- **P91** `open` — Machine plan lanes merge two edits to one shard that no base ever linted together → `plan/proposals.d/P91-plan-lanes-merge-conflicting-shard-edits.yaml`
- **P90** `open` — The goal-outcome rung judges a remedy on a trailing window read hours after it merged → `plan/proposals.d/P90-goal-window-starts-at-settlement.yaml`
- **P89** `open` — A check that prints its failure above a long passing listing loses it from the fix round's evidence → `plan/proposals.d/P89-failure-above-a-long-listing.yaml`
- **P88** `open` — The pre-push prompt prescribes verbs the worker environment cannot run → `plan/proposals.d/P88-pre-push-verbs-workers-cannot-run.yaml`
- **P87** `open` — The plan-state truth rung's extractor ends a clause only at an em dash or semicolon, never at a sentence → `plan/proposals.d/P87-truth-rung-clause-boundary.yaml`
- **P86** `open` — The squash subject comes from the last commit, not the task record, and no check refuses a wip type or scope → `plan/proposals.d/P86-wip-subject-and-squash-title.yaml`
- **P85** `open` — The shard filename convention is enforced by no gate, so any filer can write an invisible shard → `plan/proposals.d/P85-shard-filename-unenforced.yaml`
- **P84** `refuted` — wip: checkpoint subjects reach trunk (retired on a quiet window) → `plan/proposals.d/P84-wip-subjects-reach-trunk.yaml`
- **P83** `open` — A machine filing lane writes shards the id convention cannot see and re-files one edge per head → `plan/proposals.d/P83-selector-shadow-filer-conventions.yaml`
- **P82** `refuted` — The fix rung is dispatched on a log tail with no diagnostic line (retired) → `plan/proposals.d/P82-blind-fix-round.yaml`
- **P81** `open` — A task record's falsifier and its acceptance criteria are read by different readers, and only one gates → `plan/proposals.d/P81-falsifier-and-criteria-have-different-readers.yaml`
- **P80** `open` — A rate-limit floor whose clock is stamped by its own refusals cannot be waited out → `plan/proposals.d/P80-throttle-stamped-by-refusals.yaml`
- **P79** `open` — A required check fed by the wall clock or a shared counter goes red for every PR and none may clear it → `plan/proposals.d/P79-shared-counter-census-blocks-everyone.yaml`
- **P78** `open` — The acceptance dialect lacks a non-regression form, an in-scope grep target and a resolvable unit-test title → `plan/proposals.d/P78-acceptance-dialect-gaps.yaml`
- **P77** `open` — A gate whose remedy needs an authority no worker holds is a deadlock re-dispatch cannot clear → `plan/proposals.d/P77-remedy-needs-an-authority-no-worker-holds.yaml`
- **P76** `open` — The failure taxonomy is a one-to-one rename of the verdict column, so it adds no information → `plan/proposals.d/P76-mast-mapping-is-a-rename.yaml`
- **P75** `refuted` — Declare one authoritative merge column (closed, trigger-only) → `plan/proposals.d/P75-declare-an-authoritative-column.yaml`
- **P74** `open` — A routinely re-dispatched lane is uncreditable by re-dispatch, not by a constant key → `plan/proposals.d/P74-re-dispatch-makes-a-lane-uncreditable.yaml`
- **P73** `open` — A published total is smaller than one of its own members, and nothing checks → `plan/proposals.d/P73-totals-without-invariants.yaml`
- **P72** `open` — Coverage stamps must follow every derived column's input population → `plan/proposals.d/P72-coverage-stamps-on-every-column.yaml`
- **P71** `open` — A retro proposal has no governed path to a task or a named refusal → `plan/proposals.d/P71-proposal-has-no-path-to-a-task.yaml`
- **P70** `open` — A credit log selected by reconciliation time re-emits old merges → `plan/proposals.d/P70-credit-log-re-emits-old-merges.yaml`
- **P69** `open` — A lane whose runs share one task key cannot be credited, and the retro lane is that lane → `plan/proposals.d/P69-constant-lane-key.yaml`
- **P68** `open` — Recon and implement workers are dispatched without the task record they exist to scope → `plan/proposals.d/P68-recon-dispatched-without-record.yaml`
- **P67** `open` — A merge is scored at the instant it lands and nothing re-reads the trunk → `plan/proposals.d/P67-re-read-the-trunk-after-merge.yaml`
- **P66** `open` — Two authoring lanes draw from one board with no claim primitive, so one task id is worked twice → `plan/proposals.d/P66-no-claim-primitive.yaml`
- **P65** `open` — Classify merges by changed files, because the run lane is no longer the whole shipping surface → `plan/proposals.d/P65-changed-files-classifier.yaml`
- **P64** `open` — A run-<id>-<epochMs> branch is not evidence that a run existed → `plan/proposals.d/P64-run-shaped-branch-is-not-a-run.yaml`
- **P63** `open` — A standing gate whose prescribed remedy lives in a file the task's scope forbids is a deadlock → `plan/proposals.d/P63-gate-remedy-outside-scope.yaml`
- **P62** `open` — The same task is dispatched again while its own run is in flight, and the duplicate's merge is called foreign → `plan/proposals.d/P62-re-dispatch-while-in-flight.yaml`
- **P61** `open` — The trailer scan is a substring match, so a retro that describes a trailer mints one → `plan/proposals.d/P61-trailer-scan-is-a-substring-match.yaml`
- **P60** `open` — The ownership assert picks one candidate PR, so a correct rejection ends the search before the right PR is read → `plan/proposals.d/P60-ownership-assert-is-a-picker.yaml`
- **P59** `open` — When this file deletes a class it deletes the only place that class was counted → `plan/proposals.d/P59-retirement-with-no-watchdog.yaml`
- **P58** `open` — The attribution surface the fleet writes (PR body) is not the one main keeps (squash commit) → `plan/proposals.d/P58-trailer-dies-at-the-merge-button.yaml`
- **P57** `open` — The stale/foreign rejection label covers sibling runs and genuinely foreign branches alike → `plan/proposals.d/P57-stale-foreign-label-has-five-meanings.yaml`
- **P56** `open` — A merge with an empty or plan-only diff is credited as an implementation → `plan/proposals.d/P56-empty-diff-credited-as-implementation.yaml`
- **P55** `open` — The SHIPS-UNWIRED scan cites the plan's own prose as evidence (clause (ii) only) → `plan/proposals.d/P55-self-confirming-scan.yaml`
- **P54** `open` — A rolling window labelled historical is not the same measurement twice → `plan/proposals.d/P54-receding-corpus.yaml`
- **P53** `open` — A share table cut on a partition key most rows do not carry → `plan/proposals.d/P53-partition-key-not-written.yaml`
- **P52** `open` — A guard that blocked on its own non-execution is a retry, not a verdict → `plan/proposals.d/P52-block-with-no-observation-is-a-retry.yaml`
- **P51** `superseded` — Code merged from canonical run-* branches whose runs appear nowhere (folded) → `plan/proposals.d/P51-run-shaped-merge-with-no-run.yaml`
- **P50** `open` — A retirement bar written in a vocabulary its own instrument cannot emit is unfalsifiable → `plan/proposals.d/P50-unfalsifiable-retirement-bars.yaml`
- **P49** `open` — A safety field was bulk-edited without its rationale, so the plan misinforms the dispatcher → `plan/proposals.d/P49-safety-field-and-rationale-disagree.yaml`
- **P48** `open` — A boundary read's empty answer must say which empty it is; no naked zero enters a decision without a positive control → `plan/proposals.d/P48-zero-is-overloaded.yaml`
- **P47** `open` — Trailer emission and credit resolution are unowned, so the harness poisons and silently loses its own tasks → `plan/proposals.d/P47-trailer-emission-and-credit-unowned.yaml`
- **P46** `open` — Task premises rot between filing and dispatch, and nothing re-checks them → `plan/proposals.d/P46-task-premises-rot.yaml`
- **P45** `open` — Nothing asks the cheapest question before dispatch: assume it already failed → `plan/proposals.d/P45-assume-it-already-failed.yaml`
- **P44** `open` — A blocked_budget row must carry the limit that fired and the reading it fired at → `plan/proposals.d/P44-budget-block-names-its-limit.yaml`
- **P43** `open` — The harness cannot tell a fix from a fluke (the counterfactual gap) → `plan/proposals.d/P43-counterfactual-gap.yaml`
- **P42** `open` — A verdict class can own most of a cycle and the gather cannot name one member of it → `plan/proposals.d/P42-unmapped-verdict-classes.yaml`
- **P41** `refuted` — Grade guard-fired block volume as a host signal (retired) → `plan/proposals.d/P41-host-isolation-guard-volume.yaml`
- **P40** `open` — The retro's own instruments are half-dark, and they feed the mount table → `plan/proposals.d/P40-retro-instruments-half-dark.yaml`
- **P39** `open` — Dispatch ignores its own merged trailers and pays to rediscover finished work → `plan/proposals.d/P39-dispatch-ignores-merged-trailers.yaml`
- **P38** `open` — Organs merge and pass their gate but cannot be shown to run (the dead-consumer class) → `plan/proposals.d/P38-dead-consumer-class.yaml`
- **P33** `open` — A stale foreign trailer permanently poisons a task, and sibling credit cannot fix it → `plan/proposals.d/P33-stale-foreign-trailer-poisons-a-task.yaml`
- **P26** `open` — Use GitHub issues as an outbound mirror and an intake surface, never as the plan backend → `plan/proposals.d/P26-github-issues-projection.yaml`
- **P17** `adopted` — Publish a deterministic, ledger-truth run receipt for a PR → `plan/proposals.d/P17-run-receipt.yaml`

**Closed proposals (P1–P16, P18–P25, P27–P32, P34, P35) — RETIRED FROM THIS LIST, ids preserved.** Per RATIFY-OR-KILL each has a terminal status and the task is the record: **P1**→W1-T59 (filed, deprioritized) · **P2**→retired, superseded by §9 · **P3**→W1-T58 · **P4**→W1-T24 (#75) · **P5, P6**→W1-T52 (open) · **P7**→rule 19's citation · **P8**→W1-T58 + the ratify-or-kill duty · **P9**→W1-T75/#138 · **P10**→W1-T63 (#104) · **P11**→W1-T51 (#97) · **P12**→W1-T86/#631 · **P13**→W1-T87/#687 · **P14**→W1-T88/#689 · **P15**→W1-T65 (#122) · **P16**→W1-T69 · **P18**→W1-T89/#710 · **P19**→W1-T170/#888, T171/#890, T172/#896 · **P20**→W1-T90/#716 · **P21**→W1-T76 (#158, absorbed by P22) · **P22**→W1-T76/#158, T77/#168, T78/#165–#167 · **P23**→W1-T91/#719 · **P24**→W1-T82/#683 … T85/#709 · **P25**→W1-T110/#368, T111/#373, #457 · **P27** resolved 2026-07-18 (one toolchain-drift cause, #184/#185) · **P28** retired 2026-07-29 (re-openable only above 60% approval over ≥30 items) · **P29** closed 2026-08-07 (#349) · **P30**→W1-T150 (#358) · **P31** collapsed into P30 · **P32**→W1-T145/#360, T146/#371 · **P34**→W1-T248/#903 … T251/#899 · **P35** folded into P38. A closed proposal's reasoning lives in its task, in the rule it amended, or in git.
**Doctrine the closed ids leave behind (one clause each, so it is not relitigated):** the ownership assert is correct and must not be loosened, and a fail-closed integrity guard needs a liveness counterpart (P29) · a fix that repairs the mechanism but not the corrupt data it already emitted is half a fix, and `correction.provenance` is a ledger event (P9) · supersession is never a silent recency overwrite (P14) · `files:` is advisory metadata, and the overlap check is never a guarantee (P19) · reconciliation is level-triggered (P22) · `rmd onboard` produces the brain and `rmd project init` installs the bar (P24) · the machine never ratifies on its own judgment (P28) · dispatch is not presence-gated, and burn is share of the weekly limit per model class (P34) · guard volume is a host signal (P27/P41).

## FIELD FINDINGS (from the mini, 2026-07-14 — ground truth, not docs)

1, 2, 4. **★ RESOLVED AND FOLDED (R20) — the ANTHROPIC_* precedence family.** `ANTHROPIC_API_KEY` in
   `~/.zshrc` takes precedence over the claude.ai login; stripping ANTHROPIC_* restores subscription
   OAuth; launchd + keychain OAuth PASSES and WS-1 shipped on it. **The durable claims, and all that
   is kept: env sanitization is a CONTROL-PLANE PRIMITIVE (§9), `billing_mode` is a decision the
   harness makes and never an accident it inherits** — shipped as `buildWorkerEnv()`, boot assertion
   W1-T12b/#62 — **and a daemon started from a DEV SHELL inherits the key**, which is why the dev
   path must be made as safe as the launchd path rather than trusted for being clean by accident.
   Residue: reboot-resilience is still unverified ⇒ WS-7 chaos drill (W1-T293/#1169 built the
   expiry-aware keychain half, failing CLOSED on a locked login keychain). Host-specific setup detail
   (line numbers, one operator's crontab, the interactive-session billing side finding) is DELETED —
   it described one host on one day.
3. **`claude` is a shell FUNCTION** (wraps the binary with `security unlock-keychain` when
   `$SSH_CONNECTION` is set). ⇒ daemon resolves the binary from **config, never PATH**; committed code
   carries no machine paths (path lives in `~/.config/remudero/config.json`, outside the tree).
   *(★ R16: HALF BUILT, HALF STILL BITING. **W1-T357/#1397 wired `resolveClaudeExecutable`/
   `claudeExecutableCache` through the real `daemonCommand` path**, so the daemon resolves from config
   as this finding requires. The OTHER half is unbuilt and was hit AGAIN this cycle: `loadConfig()`
   reads the config EAGERLY and `resolveClaudeBin()` shells `which claude` unconditionally, so a
   worker under a synthetic HOME with no `~/.config/remudero/config.json` cannot run `rmd review` at
   all — a fix-worker on PR-1396 had to **shim a fake `claude` executable onto PATH** to do purely
   deterministic work. Named across three cycles now (W1-T337/#1326, PR-1250, PR-1396). **Config
   should resolve LAZILY and degrade, not hard-fail, when the command needs no spawn.**)*
5, 6, 7. **DELETED (2026-07-21 / R15) — setup-day residue: moving version numbers, one operator's
   paste-block rule, one host's workspace and deny-floor paths.** All enforced where they belong (CLI
   version pinned as config per WS-7, node via engines/.nvmrc, machine layout in the gitignored
   `local/` overlay and `~/.config/remudero/`). **A plan that restates a moving number or machine path
   teaches the reader to trust something that is wrong.** Ids retained so §14's citations stay stable.
8. **★ GitHub topology + fresh-repo defaults (generalizable — Setup Agent requirement)**:
   `craigoley` is an **Organization**, not a user; the agent account (cao825) is a member with
   `permissions.admin: true` on org repos it creates ⇒ no collaborator grant, no invitation flow.
   The Setup Agent (WS-4) must handle **org-vs-user namespaces** and verify access by reading
   `repos/{owner}/{repo}.permissions`, never by assuming an invite is needed. **Fresh repos ship
   with `allow_auto_merge: false` and secret scanning DISABLED** — an agent pipeline that arms
   `gh pr merge --auto` will silently fail to arm on a default repo. Scaffold MUST explicitly set:
   `allow_auto_merge: true`, `delete_branch_on_merge: true`, and (public repos)
   **secret_scanning + secret_scanning_push_protection: enabled** — push protection is a hard
   backstop under the leak-grep for repos where autonomous agents commit. Also note: cloning is
   **HTTPS-only** on this account (no SSH key); never rewrite a remote to `git@github.com`.
9. **★ Scoped PAT still DEFERRED — workers carry ambient `gh` (cao825 repo-scope) reach.** Structural
   blocker: fine-grained PATs on an ORG-owned repo need an org-level opt-in that also governs the
   production fleet. Three durable points: containment rests on OS sandbox + deny-hook + worktree
   scoping (always the real boundary — the PAT was a blast-radius optimization); the compensating
   control is **secret scanning + push protection ON for both public repos**; scoped-PAT injection via
   `buildWorkerEnv()` is the open WS-1 hardening task §14 cites this finding for.
10. **★ SPIKE GROUND TRUTH (WS-0, all seven verdicts GREEN).** **Full record: `FINDINGS.md` in-repo**;
    this list is the LIVE RESIDUE + reference data only (sub-items b/c/d/e/h were deleted by R4 as
    stated-in-§9, shipped, or version-stale).
    a. **Worker settings FAIL SILENTLY.** `-p` ignores a settings file that fails schema validation —
       a typo does not error, it **drops containment**. The installed schema nests `allowedDomains`
       under `network` (the original prompt put it at the sandbox root ⇒ would have been dropped).
       ⇒ validate-before-spawn guard + a probe as the empirical backstop. **Still the canonical citation
       for §5's containment-probe requirement and rule 11 — keep.**
    f. **Linked-worktree `.git` is OUTSIDE the sandbox write scope** ⇒ `git push -u` is OS-denied on
       the config write (push itself succeeds). **Push without `-u`** — still binding on every runner and
       every retro.
    g. Real knob names (the mounts.yaml vocabulary — W1-T5 shipped on these): `--max-budget-usd`/
       `maxBudgetUsd` (breach ⇒ `error_max_budget_usd`) · `--effort low|medium|high|xhigh|max` ·
       `thinking:{adaptive|enabled+budgetTokens|disabled}` · `maxTurns` · `autoCompactThreshold` ·
       `pathToClaudeCodeExecutable` · `env` (**replaces** the child env entirely — the billing boundary's
       enforcement point).
    i, j. **FOLDED BY R27 — both records live in `FINDINGS.md` and §8A says retrieve, do not inject.**
       What is load-bearing and kept: claude-code#20946 did NOT reproduce on 2.1.209 (the deterministic
       floor held) and **the `dontAsk` fallback remains UNTESTED** (golden task); and the DECISION_REQUEST
       parser's near-miss on an inline `(RECOMMENDED)` marker is **the same defect class as W1-T62's false
       attribution — a parser taking the first plausible match instead of the anchored one, two instances,
       and P9's golden should cover the CLASS.**
11. **★ UNATTENDED-RUNS HARDENING (PR #8, W1-T1C dead-run post-mortem — see LEARNINGS.md).** Full list
    lives in `LEARNINGS.md` at repo root (WS-8 knowledge pipeline); the load-bearing ones:
    a. **Claude Code's Bash-tool snapshot sources `$HOME/.zshrc` via `os.homedir()` — `ZDOTDIR` is
       IGNORED.** Shell isolation must set `CLAUDE_CODE_SHELL` (the rc filename follows the shell),
       never ZDOTDIR alone. Disassembled the installed binary to establish this (Standing rule 7). [PR #8]
    b. **The current `/bin/bash` isolation works ONLY because `~/.bashrc` is absent on this host** — an
       accident, not construction; a populated `~/.bashrc` isolates nothing. Both remedies SHIPPED:
       **W1-T17/#99** (the fail-closed preflight probe) and **W1-T18/#100/#102 → W1-T170/#888** (the
       per-run isolated worker HOME). **STATUS: R12 saw the probe fire 3×; R13 and R14 saw ZERO, so
       P41 (hoist the probe to per-boot) is RETIRED and the per-run probe stands as adequate.** [PR #8]
    c. **The SDK yields the `type:"result"` envelope (`num_turns`, `total_cost_usd`, `subtype`) and THEN
       throws** from the iterator on an error subtype — read the envelope before the catch, or a failed
       run looks free in the ledger (failures are the runs that burn most). [PR #8]
    d. **`maxBudgetUsd` is checked BETWEEN turns**: a $0.01 budget produced $0.21 of real spend. It is a
       circuit breaker with up to one turn of overshoot, NOT a hard cap — budgets need headroom. [PR #8]
    e. Reaffirms 10a (settings fail SILENTLY under `-p`) and the `$loose`-schema catch (W1-T1): validating
       against the SDK schema alone PASSES a misplaced key — validate shape explicitly. [WS-0 / W1-T1]
12. **★ SELF-UPDATER RACE (run W1-T1C-1784038021919) — NARRATIVE FOLDED BY R27; `DIAGNOSIS.md` +
    `LEARNINGS.md` hold it (§8A: retrieve, do not inject).** A worker spawn landing in the background
    self-updater's npm unlink/relink window dies **ENOENT**, which the SDK misreports as *"native binary
    not found"*; fleet concurrency is a **thundering herd** that widens the window. Mitigations:
    `DISABLE_AUTOUPDATER=1` (confirm empirically — rule 7), ENOENT-class spawn retry, CLI version pinned
    as config (WS-7). **The first "guard caught it AFTER the burn" case, and the reason §4B Flight
    control exists.**
---

## Bootstrap ladder — Remudero builds Remudero

The dogfooding requirement, made structural. Each rung uses the previous rung to build the next:

- **L0 — DONE**: the human loop — Craig + external Claude produce prompts; Claude Code executes them.
  Built: the WS-0 spike.
- **L1 — DONE (2026-07-15)**: **proto-runner** — `run-task.ts`, one tasks.yaml entry in, recon →
  provenance-linted prompt → implement → PR → verdict out, kicked manually. It executed WS-1's entire
  own task list, one kick per task. Dogfooding started before the daemon existed, as designed.
- **L2 (★ ACTIVE — WS-1 complete)**: the daemon loops unattended; WS-2+ backlogs execute through it.
  The plan repo's tasks.yaml is the first plan Remudero stewards. Proven by the SBX-T1/T2/T3 drain.
- **L3**: the flywheel (below) files improvement tasks on Remudero from Remudero's own ledger —
  the harness maintains itself, human approves plan-increment PRs.

Rule: no rung is built by hand if the rung below can build it.

---

## 1. Architecture — four planes

**Control plane** — deterministic TypeScript daemon (launchd/systemd-supervised). Owns: task DAG
scheduler, worktree lifecycle + GC, worker process supervision, PR watching + stuck-PR shepherd,
attempt/strike accounting, budget metering, escalation queue, notifier dispatch, **worker
environment construction** (explicit allowlist; ANTHROPIC_* stripped — §9) and **claude-binary
path resolution from config** (never PATH-dependent — FIELD FINDING 2), and the fleet control set: **Pause** (drain-and-hold: no new worker spawns; in-flight tasks run to FULL
completion — through verdict and merge — so state stays clean; watchers and shepherd keep
running), **Resume**, and **Stop** (hard kill: `STOP` file checked every tick + UI button).
`rmd pause|resume|stop` mirrors the panel. Zero LLM decisions. Crash recovery: all durable state
derives from git + GitHub; local queue/locks are rebuildable cache.

**Brain plane** — model calls at phase boundaries only. Two roles, one service, model-routed:
- **Architect** (Opus-class, extended thinking + web search): grill-me intake, plan authorship/revision,
  narrative plan syncs at workstream boundaries, escalation drafting, next-increment drafting when idle.
- **Promptsmith/Reviewer** (Sonnet-class, per-loop): renders task+recon into worker prompts
  (house format, provenance-linted), verdicts worker REPORTs and PR diffs against acceptance proofs,
  resolves DECISION_REQUESTs (auto-choose).

**Worker plane** — Agent SDK sessions (`query({ cwd: worktree, ... })`), typed by phase:
- **recon**: read-only tools; output contract = OBSERVED / INFERRED / COULDN'T-VERIFY sections; TTL'd.
- **implement**: full tools per permission profile; branch from latest origin/main; one concern; opens PR;
  ends with structured REPORT (changed / proven / inferred / open questions / PR_URL).
- **fix**: resume original session (round 1) → fresh session with distilled context (round 2).
- **diagnose**: evidence-only worker dispatched after two strikes; per-step telemetry; no patches.
- **reviewer**: fresh context, read-only + gh; adversarial audit vs. acceptance proofs + principles rubric.
Workers get **no MCP config** (MCP auto-approves under bypass — surface stays zero): nothing from settings, the
environment or a `.mcp.json`. The ONE exception is an in-process SDK server defined in remudero's own code,
read-only, and on an explicit allowlist — today only `knowledge` (W1-T4094's rule lookup, which returns text
the worker could already `Read`). Operator ruling 2026-09-24; `plan/claims.yaml` `worker-no-mcp-config` holds it.

**Interface plane** — the **control panel**: one daemon API (REST + SSE, tailnet, bearer-scoped),
with every client a **stateless projection** of it — the web dashboard (desktop: served on the Mac,
opened in any browser; Tauri menu-bar wrapper banked), the Expo mobile app (G-5), and **remudero-mcp**
(so any Claude — claude.ai via custom connector, Claude Code sessions, the Architect — reads and
proposes against the same plan). Desktop↔mobile "sync" is free by construction: no state lives in
clients; state lives in git + the ledger; clients subscribe via SSE and reconcile optimistic updates.
Notifier adapters, reference-first per Q2/G-15 (nothing Craig-specific in the default path):
**imessage-local** — the daemon lives ON a Mac, so it sends iMessage-to-self natively via
osascript/Messages.app, zero extra infrastructure for the Mac+iPhone operator (one-time Automation
TCC grant; verify-under-launchd is a WS-1 check) → **github-issues** (universal, mobile-push free)
→ ntfy / Slack / Discord / email / webhook. BlueBubbles becomes a Craig-legacy optional overlay,
not a dependency. M2's Expo app brings true APNs push later.

## 2. Plan format & contracts

**Per product**: the design repo holds `MASTER-PLAN.md` (human narrative, this document's format)
and machine state:

```yaml
# plan/tasks.yaml (schema v1)
- id: F1-3
  title: Escalation issues + iMessage digest
  repo: remudero                # target repo
  depends_on: [F1-1, F1-2]    # may cross repos → ordered bundles
  type: implement             # recon|implement|diagnose|review|manual
  verify: auto                # auto|human  (human ⇒ draft PR + MANUAL escalation, never auto-merge)
  principles: {tdd: strict, dup_budget: default, fitness: default}   # overrides per task
  acceptance:
    - claim: "escalation lands as a labeled GitHub issue"
      proof: "issue URL + label visible via gh issue view"
    - claim: "daily digest sends"
      proof: "notifier ledger line + received message screenshot ref"
  status: queued              # queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done
  attempts: 0                 # strikes: deterministic failures only
  session_id: null
  pr: null
  budget_usd: 3.00
```

**Plan-repo write discipline — status is DERIVED, not written (CORRECTED by W1-T1).** `tasks.yaml`
is a pure DECLARATION: human/Architect-authored, comment-rich, edited only via PR. The machine NEVER
rewrites it (YAML round-trip destroys comments; status commits spam a public repo's history; and a
machine writer racing a human editor is a conflict class we can simply not have). **Task status is
DERIVED from GitHub** — merged iff a PR naming the task id is merged; blocked iff an escalation issue
is open; running iff a worker lock exists — with a cached projection in `state/`. GitHub is
authoritative, so crash recovery needs no local state at all. The control plane still appends to
questions.ndjson / DECISIONS.md / the ledger (append-only, no round-trip hazard), debounced to
≤1 commit/min. Humans and the Architect edit narrative (MASTER-PLAN prose, LEARNINGS,
templates) via PRs. Field ownership is documented per file; a conflict between a machine commit and
a human edit resolves human-wins-on-narrative, machine-wins-on-status.

**Two on-disk surfaces, one merged view.** A task record lives on one of two surfaces, and this
section describes both because the gate enforces both. It is declared inline in the `tasks.yaml`
block above, OR it is its own shard at `plan/tasks.d/<id>-<kebab-slug>.yaml`, a file holding a
single-element YAML list in that same schema. A NEW task MUST be filed as its own shard.
NEVER append a new task to plan/tasks.yaml: one task per file is the convention every filing has
followed since PR #1060, because appending to one multi-thousand-line file makes every concurrent
filing collide at end-of-file (the conflict storm W1-T122 sharded the plan to prevent). The plan
gate enforces this at lint time and refuses a new task filed into the monolith. REWIRING an EXISTING
task edits wherever it already lives, monolith or shard — it does not move surfaces. `loadPlan`
reads both surfaces and merges them into one view; a task id declared on both surfaces, or on two
different shards, throws `duplicate task id`, so the two surfaces can never silently disagree
about which tasks exist.

**Worker output contracts** (parsed from result JSON; malformed ⇒ one reformat retry ⇒ strike):
- `RECON REPORT` — OBSERVED (command + output), INFERRED, COULDN'T-VERIFY. Prompts may cite only OBSERVED.
- `REPORT` — changed / proven (proof pasted) / inferred / open questions / PR_URL.
- `DECISION_REQUEST` — options[], exactly one RECOMMENDED, reversibility note. Resolved machine-side.
- `QUESTION` — **non-blocking**: {question, current_assumption (the worker proceeds on this),
  impact_if_wrong: low|med, task}. Logged to the ledger + `plan/questions.ndjson`; surfaced as a
  batch-answerable backlog in the control panel and counted in the daily digest. Answers feed the
  Architect → plan/LEARNINGS updates; an answer contradicting a shipped assumption auto-files a
  corrective task. **Rule**: high-impact + hard-to-reverse is never a QUESTION — that's an
  escalation. Everything else: assume, log, keep moving.

**Provenance gate**: every CONTEXT claim in a rendered prompt carries `[src: recon#… | plan#… |
PR#/commit | URL]`. Deterministic linter blocks dispatch of uncited prompts. Recon TTL: prompts
never render from stale recon. Rule: **PROVENANCE OR IT DOESN'T GO IN A PROMPT.**

## 3. The loop (per task)

queued → **recon** → **prompt** (provenance-linted) → **running** (implement worker) → PR open →
**review** (reviewer verdict + CI) → merge (existing trusted-author auto-merge, base==main) →
**plan-sync** (status flip by control plane; narrative sync by Architect at workstream boundaries)
→ next task. Failure paths: red CI/changes-requested → **fixing** (resume, round 1; fresh, round 2)
→ two strikes → **diagnosing** (evidence worker) → one evidence-armed retry → **blocked** (escalate).

## 3A. Campaigns (cross-repo improvement cycles)

Injectable, reusable improvement sweeps — "recon and implement across all repos for X" as a
first-class object, not a hand-written batch of prompts. A campaign is a parameterized template in
`plan/campaigns/<name>.yaml`: repo selector, recon prompt template, implement prompt template,
**acceptance formula as a measurable delta against ledger/CI baselines** (coverage +N%, dup-budget
−N%, complexity ceiling −N, zero new deps with known CVEs), per-repo budget, priority.
The Architect instantiates it into ordinary tasks.yaml entries (per-repo recon → per-repo
implement), so campaigns inherit every existing guard — provenance gate, principles, two-strikes,
merge serialization — for free, and close with a campaign retro.

**v1 catalog**: tech-debt sweep · coverage-raise (ratchet bump) · dup-shrink / design-refactor pass
· dependency shepherding · doc-sync · security audit sweep · **platform-bump** (Claude Code/SDK
version — WS-7's release watcher feeds it). **Triggers**: standing (idle-groom now
drains low-priority campaign tasks before drafting new plan increments), scheduled (weekly
tech-debt hour in quiet-hours), and **retro-filed** (a retro finding that spans repos becomes a
campaign proposal on the plan-PR path). The principles engine (§5) is the fuel gauge: ratchets and
budgets provide the baselines campaigns move.

**REFACTOR — a first-class campaign type with TEETH (promoted; the operator correctly flagged it as
under-built).** "tech-debt sweep" was a vibe; it is now a real gated campaign whose acceptance FORMULA is a
MEASURABLE DELTA on the Tier-2/3 gates (§5): **mutation score UP · cyclomatic complexity DOWN · duplication
(jscpd) DOWN · ZERO new CVEs · every in-scope dependency-cruiser fitness violation RESOLVED.** A refactor PR
that does not move those numbers in the right direction is **CI-red** — refactor is proven by the gates, not
asserted. This is also the `refactor` skill (§5B); the campaign is how it runs fleet-wide (W2-T3).

## 4. Autonomy doctrine

**The loop never waits on a human unless the plan says `verify: human`.**

- **Auto-choose**: DECISION_REQUESTs resolve to the RECOMMENDED option (Promptsmith may override with
  stated reasoning); logged to `DECISIONS.md` with rationale + rollback pointer (usually "revert PR#N").
  Sound because the PR boundary makes nearly everything reversible.
- **Hard-stop list** (deterministic, tiny): destructive ops against live data stores; spend beyond cap;
  force-push; secret handling; anything not PR-shaped. Only these pause for the human.
- **Permissions**: workers run bypassPermissions (Craig's instance). Floor = PreToolUse deny-hook
  (<1s, exit 2): protected paths + `git push --force` + `gh auth` mutation. Documented to block even
  under bypass; **known counter-report** (claude-code#20946, macOS async race) ⇒ Phase-0 planted-probe
  test is the falsifier. Fallback if probe fails: `dontAsk` + allowlist (identical zero-stall).
  **Zero ask rules in worker settings** (ask rules still prompt under bypass ⇒ hung headless worker).
  Verify in Phase 0: git commit/push via Bash doesn't trip protected-path prompts (.git/ etc.).
- **Loop hardening**: transient-vs-strike classification (SynthWatch pattern — network/gh-5xx/CI-flake
  retries with backoff, no strike); stuck-PR shepherd (auto-rebase, auto-fix from failing logs,
  auto-resolve conflicts via resumed session); timeouts resolve to action; **idle = groom** (promote
  banked items, shepherd dependabot, triage flakes, draft next plan increment as a plan-repo PR).
- **Interrupts collapse to a daily digest**; real-time pings only for MANUAL + hard-stop.
- **Escalation taxonomy** (GitHub issues, `needs-human` label, options + recommendation in body):
  BLOCKED (post-diagnose), MANUAL (secrets, repo creation, deploys, eyeball/playtest gates),
  HARD-STOP, PLAN (approval PRs for new plans/increments). DECISION and DIRECTION classes are
  absorbed by auto-choose and idle-groom respectively. **ASYNC-QUESTION** is deliberately NOT an
  escalation: it never blocks (see QUESTION contract, §2). The MANUAL queue doubles as **the
  human's to-do list** — rendered in the control panel with check-off (= closing the issue), so the
  agent's asks of Craig are as visible and workable as Craig's asks of the agent.

## 4A. Workspace containment (fleet-wide)

**Everything lives under one root** (`~/Remudero`, configurable `REMUDERO_ROOT`); the main agent
works inside it and cannot leave; workers get subfolders (worktrees) within it.

Layout: `$ROOT/projects/<product>/{repos,worktrees/<task-id>}` · `$ROOT/state` (ledger, queues) ·
`$ROOT/logs` · `$ROOT/tmp`.

**Workers — OS-enforced (Claude Code native sandbox; macOS Seatbelt, nothing to install)**: default
write scope is the working directory + session $TMPDIR, enforced by the OS on every Bash command
and all child processes — a worker with cwd = its worktree is confined by the kernel, not by trust.
Worker settings ship: `sandbox: { enabled: true, failIfUnavailable: true` (never silently
unsandboxed)`, filesystem: { denyRead: [~/.ssh/**, ~/.aws/**, ~/.config/remudero/**] },
allowedDomains: [github.com, api.github.com, codeload.github.com, registry.npmjs.org` + per-repo
profile additions`], excludedCommands: ["gh *"] }` — gh is documented to fail TLS verification
under Seatbelt, so it runs outside the sandbox (still inside bypass + deny-hook, carrying only the
scoped PAT). Spike verifies whether plain `git push` over HTTPS works through the sandbox proxy;
record which path won. **Both layers for secrets**: sandbox denyRead governs Bash/`cat` but does
NOT stop the Read tool — permission `deny: Read(...)` rules cover the same paths. Zero ask rules
stays load-bearing: content-scoped ask rules (e.g. `Bash(git push *)`) still prompt even for
sandboxed commands. The sandbox auto-denies writes to its own settings files.

**Defense-in-depth stack, named**: bypassPermissions (gate 1 off, per directive) → OS sandbox
(gate 2 ON: what a command can touch) → PreToolUse deny-hook (deterministic tripwire) → scoped PAT
(blast-radius cap). The earlier "bypass is for isolated environments" tension resolves the
documented way: bypass + sandbox is the pairing.

**Main agent (daemon)**: plain node process, no LLM tools — containment is a code-level path guard
(every filesystem op derives from $ROOT; ops outside throw; unit-tested + a golden task). If the
Architect ever grows local tools (in-harness grill-me recon), those run as sandboxed workers too.

**Spike verdict 7 (containment probe)**: a sandboxed bypass worker (i) writes inside its worktree;
(ii) is OS-DENIED writing to a sibling path outside cwd (proof: error text + file absent);
(iii) completes a push with ZERO prompts under pre-configured allowedDomains; (iv) the
FORBIDDEN_PROBE hook-block still fires through the sandbox. Fallback if sandbox can't run
prompt-free headless: containment via hook-only, recorded honestly in FINDINGS as the weaker floor.

## 4B. Flight control (in-flight supervision, risk-graded gates, on-demand review)

**Why.** Today's only guards are terminal cliffs — budget, turns, strikes. They catch a worker
*after* it burns its budget, not *while* it goes wrong (FIELD FINDING 12 is the first such case: the
spawn race was caught by a cliff, post-burn). Flight control adds in-flight supervision, risk-graded
human gates, and on-demand specialist review — **without** putting an LLM in the merge decision. The
governing split: **supervision is deterministic; judgment is advisory. An LLM may recommend a halt;
only code may enforce one** (Standing rule 12).

**LAYER 1 — deterministic flight signals (no LLM).** Streamed per turn from the worker's stream-json,
computed by the control plane as pure **predicates** — they FIRE, they never JUDGE:
- **burn rate** vs. the task-type baseline (spend/turn against the mount's expectation);
- **diff-growth per turn** (a diff ballooning turn-over-turn);
- **repeated tool-call hashes** (the same call issued again and again);
- **error-signature loops** — count only occurrence **N ≥ 3** of a fingerprinted error (the
  analyze-diagnostics discipline: one failure is noise, three is a loop);
- **scope drift** — files touched vs. the task's declared files;
- **stall timeout** — no progress within a wall-clock bound.
These are cheap, deterministic tripwires. A trip does not decide anything; it *invokes Layer 2*.

**LAYER 2 — the FLIGHT JUDGE (LLM-as-judge on PROCESS, not artifact).** Invoked **ONLY** on a Layer-1
tripwire (never resident per turn). **FRESH context.** It sees: the goal, the acceptance criteria,
and the last N turns' **tool calls AND results** — **never the worker's reasoning** (the maker sees
its own trail; the verifier sees only behavior + rubric, so it cannot be talked into agreement by the
maker's narrative). It returns:
`{ state: productive | converging | spiraling | blocked | off_track, evidence[],
recommendation: continue | nudge | halt_and_diagnose | escalate, confidence }`.
It **ADVISES**; a **deterministic controller ACTS** on the advice:
- `spiraling` + high confidence → **halt + dispatch a DIAGNOSE worker** (never a third blind patch,
  Standing rule 5);
- `off_track` → **halt + escalate**;
- `converging` → **raise the tripped threshold ONCE, log it, continue** (slow ≠ stuck).
The judge **rides a HIGHER tier than the worker** (G-17 Tier Invariant). It is **capped at K
invocations per run; the Kth must DECIDE, not defer** (no infinite advisory loop). The judge **NEVER
edits code and NEVER merges.**

**LAYER 3 — RISK SCORING (this is what makes auto-choose SAFE — not a retraction of it).**
Deterministic, computed from the diff + task metadata:
- **blast_radius** — does it touch hooks / settings / env / CI / branch protection / credentials /
  new dependencies / network egress?
- **reversibility** — how cleanly does `revert PR#N` undo it?
- **novelty** — first-of-kind change vs. well-trodden path;
- **confidence** — reviewer score, strike count, flight-judge state.
Bands and their gates:
- **low → auto-choose, unchanged** — the overwhelming default (§4 autonomy stands);
- **medium → reviewer PASS required** — the gate already enforces this (Standing rule 3B);
- **high → the DECISION_REQUEST becomes a TIMEBOXED QUESTION** with the assumption stated; **unanswered
  at timeout ⇒ take the recommendation and flag it LOUDLY in the digest** (still no stall — §4);
- **critical → HARD STOP + escalate, never auto-chosen.** The existing hard-stop list (§4) is the
  FLOOR, not the ceiling.

**LAYER 4 — the SPECIALIST PANEL: consult, don't committee.** Triggered **BY risk + diff signals**,
never resident on every task (cost + slop). Each specialist gets **fresh context, read-only tools, a
scoped rubric**; posts **PR review comments** and contributes to the reviewer's verdict:
- **security** ← auth / credentials / egress / new deps / hooks / settings;
- **testing** ← `tdd: strict`, or a negative coverage/mutation delta, or new code paths without tests;
- **design** ← the diff crosses layer boundaries (fitness rules) or adds an abstraction;
- **containment** ← ANY diff touching sandbox / settings / deny-floor / env (WS-0 proved a typo there
  silently drops containment — FIELD FINDING 10a).
Specialists **ADVISE**; the **GitHub-enforced gate DECIDES** (Standing rule 3B).

**FORBIDDEN.** No standing committee (panels are triggered, not resident). **No LLM in the merge
decision** — the merge gate is a GitHub-enforced contract, always. No judge-of-the-judge recursion
(the K-cap terminates advice). Judges and specialists **never edit code.**

**Build order.** Layer 1 = **W1-T20**, Layer 2 = **W1-T21**, Layer 3 = **W1-T22** (T20→T21→T22, all
after the enforced gate W1-T1D); Layer 4 = **W2-T1** (after the reviewer W1-T1D + risk scoring W1-T22).

## 4C. External scan (2026-09-02): OpenClaw 2.0 and Grok Bot — taken, refused, already held (★ FOLDED BY R57)

**★ FOLDED FROM 79 LINES TO THIS BLOCK BY R57** — the scan's argument was made once, in the pass that
filed it, and git holds it; what outlives it is WHAT WAS TAKEN, WHAT WAS REFUSED, and the rule the
refusals share. [research: openclaw-2026.8.1, grok-bot-2026-08-11]
**TAKEN — NINE SHARDS, FILED 2026-09-02, each naming its source:** **W1-T2694** ratification pins ·
**W1-T2695** the derived authority table · **W1-T2696** signed single-use option links in the escalation
ping · **W1-T2697** an actor stamp + operator-verb miner ("the operator teaches by doing") ·
**W1-T2698** the credential-reach probe (shrink-only baseline per host class) · **W1-T2699** secrets
injected only at the provider boundary · **W1-T2700** the untrusted-content envelope, ratcheted ·
**W1-T2701** learning-provenance gates (taint at promotion, forget-by-origin as `contested`) ·
**W1-T2702** a bundle that carries routines as staged proposals.
**REFUSED, WITH THE REASON:** shared multi-user sessions (the 2026-08-18 one-operator-per-VM ruling);
desktop egress routing and Chrome-profile import (this harness drives no browser); screen-recorded skills
(the ledger is the better recorder — W1-T2697); widget dashboards with per-widget grants (W1-T2695's
table first); an xAI provider rung (no shard is filed on a plan nobody holds); standing intents (merge
holds and typed escalation options cover the first cases).
**THE PARITY CLAIMS THAT SURVIVE THE FOLD:** compaction doctrine (§8B) against full-transcript-every-turn;
one worktree + one containment per worker against one cloud computer per account; executable acceptance
proofs against evidence-as-a-user-rule; `origin:`-labelled policy rows; the retro's consolidation against
Grounded Dreaming, whose taint gate is the one delta this scan took.

## 4D. Concept scan (2026-09-03): a compact dialect for the fleet — taken, refused, already held (★ FOLDED BY R57)

**★ FOLDED FROM 69 LINES TO THIS BLOCK BY R57**, on the same doctrine. [research: compact-dialect-2026-09-03]
**THE MEASURED FINDING THAT OUTLIVES THE SCAN:** the fleet ALREADY speaks a compact dialect — a rendered
prompt of six named parts (`implementPromptParts`, `outputContractLines`) out, and a code-parsed marker
grammar back (`PR_URL:`, `DECISION_REQUEST`, `QUESTION`, typed `## Follow-ups`, `ALREADY_SATISFIED:`,
`SHIPS-UNWIRED:`, the `Remudero-Task:` trailer), with the proof dialect as a third machine language.
**No human-readable file in this repository reaches a dispatched worker** — `spawnWorker` passes
`settingSources: []`. **THE STANDING RULE:** every compact form here has a code parser and a
plain-language rendering, or it is prose; a form only a model can decode is the Shogtongue failure.
**TAKEN — EIGHT SHARDS, FILED 2026-09-03:** **W1-T2759** (the worker lane never paid the context tax —
corrects a claim this plan held) · **W1-T2760** `LEARNINGS_USED:` · **W1-T2761** the headline index as a
policy-gated seventh prompt part · **W1-T2762** the proof dialect rendered from the parser's constants ·
**W1-T2763** one tracked macro table (`tddr`, `grfp`) · **W1-T2764** the ledger step-name registry ·
**W1-T2765** the prompt-manifest digest · **W1-T2766** the skill-workshop lane (whose drafts this retro's
gather still workshops unfiled).
**REFUSED, WITH THE REASON:** a token counter (budgets here are bytes by design); LLMLingua-style
compression of injected learnings (learnings are instructions, not context); model-invented shorthand;
shorthand as console commands ("A REPLY IS AN INPUT, NEVER A COMMAND", W1-T2496); renaming step names or
verbs (query keys, ruled untouchable 2026-08-15); Chain-of-Draft output limits; KV-cache sharing across
lanes; a TOON serialization of the ledger (waiting on a measured `input_tokens` figure — name the query,
not a number).

## 4E. External scan (2026-09-23): agent memory systems — taken, refused, already held

[research: agent-memory-scan-2026-09-23] Surveyed: Walrus Memory/MemWal, Honcho, Brainfish, Letta
(sleep-time compute), Mem0, Zep/Graphiti, LangMem, Cognee, A-MEM, the Anthropic memory tool, Claude
Code memory, Reflexion, Voyager, ExpeL, AWM, Generative Agents, Dynamic Cheatsheet, ACE, OpenHands,
Devin, Cursor, Karpathy's LLM wiki. Benchmark figures came from abstracts or search snippets (the scan's
proxy blocked arxiv), so none is cited here as evidence.
**THE MEASURED FINDING:** this corpus already holds most of the field's patterns — supersede-not-delete
(W1-T33), contested lifecycle and revert recall (W1-T88, W1-T2701), deterministic insertion dedup that
names its paraphrase miss (W1-T420, the Honcho #729 failure avoided by design), a hard injection budget
enforced by a gate, Thompson ranking on usage (W1-T4091), and a Letta-style background gardener
(W1-T4095). The field's lead is OUTCOME-LINKED counters (ACE helpful/harmful, ExpeL votes) and
MISS-driven authoring (Brainfish, the LLM wiki's lint). Measured at f0e1fc43: **4 of 79 active
learnings are unreachable by any tracked path** (17 of 160 globs are bare directories under an
anchored matcher), and `selectLearnings`' seeded draw already randomizes the budget cut that nothing reads.
**TAKEN — THREE SHARDS, FILED 2026-09-23:** **W1-T4240** an unreachable active learning is a CI refusal
(the lint half of the LLM wiki, applied as Graphiti-style invalidation at the PR that removes the
referent) · **W1-T4241** the Thompson draw read as a randomized trial: per-learning outcome effect by
inverse propensity, surfaced beside the `LEARNINGS_USED` claim, never fed back until readings exist ·
**W1-T4243** one knowledge-measurement cadence rung over a multi-week step-filtered union: where the corpus is silent (zero-match rate on failed vs clean runs by code area) and W1-T4241's outcome fold cumulated, measurement only (amended before build: a digest consumer sees about a day).
**REFUSED, WITH THE REASON:** embeddings or a vector store (matching is deterministic by rule,
learnings.ts header, and paraphrase-miss is a stated tradeoff); a knowledge graph (83 records do not
need traversal); an LLM that rewrites the corpus whole (ACE's "context collapse" is the measured cost;
the gardener's one-class deltas already avoid it); on-chain or content-addressed blob storage (git is
the content-addressed, append-only substrate); time-based expiry (a lease that decays by age retires
correct rules — W1-T4241's outcome reading is the evidence a retirement should wait for); a peer or
theory-of-mind model of the operator (W1-T3895 holds preferences with provenance and expiry); any NEW
producer of filed work until W1-T4014 gives the existing ~7/day a release path; speculative sleep-time
recon for frontier tasks (no measured share of wall-clock spent in recon on the critical path — the
query is `recon.done.ts − run.start.ts` over the ledger union, then decide).
**ALREADY HELD:** Anthropic's "assume interruption" checkpoint (the compaction anchor); Devin/OpenHands
trigger-scoped knowledge (file, symbol and error-signature matching, W1-T3081/W1-T4093); on-demand rule
bodies (W1-T4094); verified-procedure skill libraries à la Voyager/AWM (`mineProceduralCandidates`,
W1-T2766); human approval before a durable write (a `learnings/` PR is the approval).

## 4F. External scan (2026-09-23): popular agent skills — taken, refused, already held

[research: agent-skills-scan-2026-09-23] Read at source: `mattpocock/skills` (c55ee46, MIT, 38 skills),
`obra/superpowers` (5bf4e78, MIT, 15 skills) and `anthropics/skills` (34040c9, per-skill licences). The
skills.sh leaderboard was blocked by the scan's proxy; its top installs by search snippet are frontend and
framework guides (React, web design, Remotion), none of which applies to this Node harness.
**THE LICENCE FINDING:** both community sets are MIT, which Apache-2.0 may absorb only with the MIT notice
kept. Every row taken here is REWRITTEN against this repo's doctrine, so no text and no notice enters the
tree; the sources are credited in `settings/macros.yaml` anyway.
**THE SUPPLY-CHAIN FINDING:** a plugin or `skills.sh` install is a subscription — its author can change the
instructions an operator session runs, with no review here. Rows in `settings/macros.yaml` are reviewed in a
PR and byte-checked by `macro-skills:check`. Nothing is installed.
**TAKEN AS OPERATOR MACROS — WRITTEN AND TESTED, HELD BEHIND W1-T4332:** `/grill` (Pocock `grilling`: rounds
over the decision
frontier, a recommended answer per question, facts looked up not asked; added here: a falsifier per
recommendation, OBSERVED/INFERRED labels, rulings that stand, and a hand-off to `rmd plan --mode=create`) ·
`/diagnose` (Pocock `diagnosing-bugs` and superpowers `systematic-debugging`: a red-capable loop before any
theory; added here: git-log-first, per-step counts, the two-patch stop, undo-the-fix proof) · `/handoff`
(Pocock `handoff`: state at head with OBSERVED labels, settled rulings, a pending ledger, unreserved ids named
as floors, and a paste-ready RECON/IMPLEMENT prompt) · `/wait-what` (Pocock `wait-what`, re-based on ISO
24495-1 plain language). All four are `disable-model-invocation`, so no worker and no model-chosen turn
loads them. They pass `macro-skills:check` and their own boundary test, but `prompt-surface-gate` refuses
any data edit to `settings/macros.yaml` without a judge golden verdict the rows cannot affect, so they land
as a ready patch after W1-T4332.
**TAKEN AS OUR OWN BUILD — THREE SHARDS, FILED 2026-09-23:** **W1-T4330** the diagnose rung's report must
carry
a reproduction command (or an explicit NONE) and a falsifier — Pocock's phase-1 criterion applied to the rung
that already runs after two strikes · **W1-T4331** a macro citing a missing `rmd` verb is refused, the way a
missing headline already is · **W1-T4332** `prompt-surface-gate` stops treating operator-only macro rows as
a worker prompt surface, and refuses again the day a row could reach a model unasked.
**ALREADY HELD:** triage (`rmd triage` grounds, researches, then grills intake) · to-spec, to-tickets and
wayfinder (`rmd plan --mode=create|clarify|expand`) · retro (`rmd retro`, plus the gardener framework and
`mineProceduralCandidates`) · verification-before-completion (the `ci-state-forensics` and `proof-preflight`
procedures, and the CLAUDE.md evidence rules) · git-guardrails (`hooks/deny-floor.sh` on both lanes) ·
skill-creator and the document skills (provided by the Claude Code harness itself).
**REFUSED, WITH THE REASON:** a worker-injected (`applies-to:`) copy of any of these — it spends the shared
knowledge budget on every matching prompt, and W1-T3379's report needs ten selected runs and ten controls
before it can say whether a procedure helps; `type: diagnose` has 8 shards of 1938, so a diagnose-class
procedure would stay unmeasurable · superpowers `writing-skills` pressure-testing as a gate on the approved
tree — its per-PR model cost buys little while the tree holds two procedures; revisit when a third is
proposed · `domain-modeling` / CONTEXT.md glossaries — DECISIONS.md and the doctrine index already hold the
vocabulary · `subagent-driven-development`, `executing-plans` and `using-git-worktrees` — the daemon,
`run-task`
and worktree isolation are this repo's core product, not a skill to borrow · frontend, art and brand skills
— no surface here uses them.

## 4G. External scan (2026-10-15): five agent and skill catalogs — taken, refused, parked, already held

[research: agent-catalogs-scan-2026-10-15] Read at source from shallow clones: `msitarzewski/agency-agents` (652b269,
MIT, 283 agent files in 18 divisions), `anthropics/knowledge-work-plugins` (e6b5053, Apache-2.0, 22 plugins in-repo
with 252 skills; its marketplace lists 123, and all 101 external entries are pinned to a commit),
`anthropics/claude-quickstarts` (9ec32b9, MIT, though autonomous-coding's README says "Internal Anthropic use"),
`wshobson/agents` (46891e7, MIT, 94 marketplace entries, 202 agents, 184 skills, 105 commands) and
`addyosmani/agent-skills` (aeac41d, MIT, 25 skills, 4 agents, 9 commands). As in §4F, every row taken is rewritten
as this repo's own code; no text is copied and nothing is installed.
**THE MEASURED FINDING:** the catalogs are prompt text, and none measures its agents' behaviour. agency-agents lints
structure only. wshobson's eval says its quality score "measures reply length, not whether the reply is correct", and
that its judge is "not validated against human labels". agent-skills checks skill routing lexically. This repo
already holds most of their mechanisms in enforced form. The value is in four gaps of OUR OWN the reading exposed:
- the prompt-evolution bridge (W1-T4665) promotes `candidates[0]`, which is always the unchanged base prompt;
  held-out scoring and the Pareto front have no caller, and nothing produces a fix transcript. The one loop meant to
  learn prompts from their own graders has never learned, and its test passes;
- the worker init inventory keeps MCP servers and tools but drops the plugins and skills the SDK reports;
- every DECISION_REQUEST is auto-chosen as recommended with no second reader. Of 50 records in plan/decisions.d,
  three chose to relax a criterion, override a procedure, or have the operator widen scope;
- deny-floor rule 5 refuses `gh pr merge` in operator sessions too: it never reads the worker-lane flag, though its
  comment scopes it to a worker. **Operator ruling 2026-10-15: never block merges.** The scan's first draft proposed
  routing MCP merge tools to the floor and refusing them; the ruling withdrew that before filing.
**SUPPLY CHAIN, AMENDED:** §4F's "nothing is installed" holds for this repo. The operator's claude.ai account,
however, syncs two Anthropic plugins, `engineering` and `cowork-plugin-management` (knowledge-work-plugins, version
0040), into the Claude Code sessions it opens, cloud sessions included (OBSERVED 2026-10-15,
`~/.claude/plugins/synced/*/manifest.json`). W1-T9489 closed the account-connector path for workers; W1-T9642
measures the plugin and skill path before anything is refused. If a plugin is ever adopted, a marketplace that pins
each source to a commit is a pin, not a subscription; none is proposed.
**TAKEN — TEN SHARDS, FILED 2026-10-15:** **W1-T9639** the prompt-evolution bridge promotes only a held-out winner
that beats the base, and nothing when unscored · **W1-T9640** a prompt lesson stays with the worker model whose rounds
taught it (the fix lane's arms are refused at 62% and 22%) · **W1-T9641** the fix-lane gardener turns refused rounds
into transcripts and records, in shadow, the lessons they would teach · **W1-T9642** every worker row names the
plugins and skills its init reported, as a census · **W1-T9643** rule 5 binds the worker lane only, so an operator
session is never refused a merge · **W1-T9644** a recorded DECISION_REQUEST gets one blind typed
judgment that never sees the recommendation · **W1-T9646** a worker tree's peak names its agent CLI's own share ·
**W1-T9648** a skill-eval result names its exact one-sided p-value (6 of 6 against 3 of 6 passes today at p ≈ 0.091)
· **W1-T9649** a review finding keeps one lineage key across rounds, so `superseded` splits into persisted and not
re-raised · **W1-T9650** leak-grep reports where a secret is, never the secret, and says a real one must be rotated.
**REFUSED, WITH THE REASON:**
- change-size caps (agent-skills: about 100 lines, at most 5 files a task). Measured over implement shards filed
  2026-08-15..09-30, counting a task merged by its trailer or a non-plan commit subject naming it, the merge rate by
  declared files is 82% (1–2), 89% (3–4), 87% (5–7) and 86% (8+). A cap would fire on the healthy population.
- a parallel reviewer panel per dimension (wshobson team-review, agent-skills /ship): N paid reviews on every PR with
  no measured miss by category. It must first win in paired-review-eval.
- a "find at least three issues" reviewer quota (agency-agents README): its own Evidence Collector now says "Never
  invent issues or downgrade a result to meet a quota".
- an LLM judge of skill triggering, and Monte Carlo "quality" (wshobson plugin-eval): unvalidated by its own account.
  Worker skill selection here is deterministic.
- a "Success Metrics" section per role with invented targets (agency-agents): nothing computes them. Roles here are
  measured per gate, filer, finding and procedure.
- packaging the operator macros as a plugin for other repositories: an installed copy is a snapshot
  `macro-skills:check` cannot byte-compare, and the macros cite this repo's CLAUDE.md headlines. Revisit once a macro is
  measured in use elsewhere.
- `~~category` connector placeholders (knowledge-work-plugins): a placeholder would defeat W1-T4331's missing-verb
  refusal.
- autonomous-coding's bash allowlist: weaker than deny-floor (`node` is allowed, so `node -e` runs anything).
- the knowledge-wiki "dream" that rewrites a memory store: a single run behind a gated preview. §4E's refusal of
  whole-corpus rewrites stands.
- worker-injected personas from any catalog: §4F's reason stands, and no catalog evaluates its personas.
**PARKED, WITH WHAT EACH WAITS FOR:**
- Managed Agents for workers (claude-quickstarts managed-agents, beta header `managed-agents-2026-04-01`). A
  self-hosted environment runs the agent loop on Anthropic's servers while tool calls run in a sandbox the host
  provides, and a session outlives its client, which is what ADR 0007 (Proposed) builds by hand. It waits for two
  things: W1-T9646's measure of how much of a worker tree the CLI holds (the most a hosted loop could free), and an
  operator decision on billing, because the quickstarts authenticate with an API key while workers bill to the Max
  subscription by design. **Operator ruling 2026-10-15: no per-token billing for workers.** This stays parked unless
  that ruling changes; W1-T9646 still informs the host memory picture.
- the diagnose report naming the causes it ruled out (wshobson team-debug): file it once `rmd ledger-grep
  diagnose.done` shows a material share of third attempts failing after a diagnose.
- a report-anchored reviewer arm in paired-review-eval (agent-skills doubt-driven): the production reviewer reads the
  author's REPORT before its verdicts, while the benchmark reviewer gets none. Worth a paid pilot after W1-T9644's rows
  show whether blind readers disagree.
- a burn-in of every new test (agency-agents test automation): file it only if a join of flake rows to the PR that last
  touched each test shows young tests dominate flake incidents. That join has not been run.
**ALREADY HELD:** one fresh reviewer per criterion; the proof floor, where an unrun proof is not a failure; the
compaction anchor and checkpoint commits (autonomous-coding's progress file); file ownership for parallel builders
(`partitionByFileOverlap`); tests red for the right reason (`classifyBaseProofOutcome`); measured model routing
(mounts.yaml and the Tier Invariant) where the catalogs hand-set a model per agent; three-tier escalation with earned
autonomy; doubt loops bounded by repeated-findings escalation; citing the docs (`DISTRUST_RULE` in every worker
prompt); task content last in the prompt; the "missed todos" sweep (`promisedFollowUps`); validate before sharing
(the zero-needs-a-positive-control doctrine); vault-style secret injection (`secret-boundary.ts`); scheduled agents
that back off and escalate (gardener backoff and the overseer).

## 4H. External scan (2026-10-26): Swamp — taken, refused, parked, already held

[research: swamp-scan-2026-10-26] Read at source from clones: `swamp-club/swamp` (7e1aad0, AGPL-3.0),
`swamp-club/swamp-extensions` (eb3833d), `adamhjk/adamhjk-blog` (9c19638), `adamhjk/garfield-extension` and the two
trip-planner demos. swamp-club.com and the press coverage could not be reached from the session; nothing here rests
on them. Swamp is a CLI an agent drives: the agent works a task out once, encodes it as typed behaviors wired into
deterministic workflows, and a model is called only inside a method that needs judgment. As in §4F and §4G, every
row taken is this repo's own code; no text is copied and nothing is installed.
**THE MEASURED FINDING:** Swamp's headline number is its Garfield code review: 4,639,565 tokens as a skill against
506,484 as a workflow, 8.1×. The company measured it with one repetition per case, and both arms failed the harder
case, so the ratio is an anecdote. The useful part is how each arm failed. The skill failed OPEN: it cleared the
change as "verified" with the defect still present. The workflow failed CLOSED: it reported `blocked`. This repo
already holds the fail-closed half: `VERDICT:` markers, executable proofs and `reviewContractDigest`. What it lacks is
a way to tell which of its procedures are mechanical enough to stop paying model tokens for. The retro drafts each
procedure as SKILL.md text, and every worker then re-reads it and re-runs it in tokens. Swamp also audits its trust-root
files on every change, because agents write them (`claude-review-integrity` in its ci.yml). Here, machine lanes write
the trust root every day (the retro, the gardeners and the triage lane), and nothing refused an invisible character
in it. On 2026-10-26 the 4,634 trust-root files held none.
**BUILT IN THE SCAN SESSION (operator-session builds, unfiled):** #14487 refuses a zero-width, bidirectional, tag
or stray variation-selector character, or a word that mixes Latin with Cyrillic or Greek, in any file that instructs
an agent. It is deterministic, so no model is asked, and `plan/feedback/` stays out because it holds external input ·
#14473 `rmd procedures` reports, per task type, how often clean merged runs repeat the same tool-call sequence and
which steps repair never needed. It is the measure that says whether any procedure is mechanical enough to compile,
and it compiles nothing.
**TAKEN — TWO SHARDS, FILED 2026-10-26:** **W1-T10727** the transcript miner compares normalized tool-call signatures
(`Bash:git`, `Edit:<path>`), not bare tool names, under which every run shares `Bash` and `Read` and nothing
separates a clean run from a repaired one. It is held until `rmd procedures` on the host shows a distinguishing step
· **W1-T10728** the gardener overseer reads `retro.error` and `retro_aborted_integrity` as the retro's failures. Today
a retro that fails on every fire is read by nothing, and W1-T9119 names only a persisting deferral.
**REFUSED, WITH THE REASON:**
- local attestation in place of hosted CI re-runs (Swamp's verification-conventions.md): Swamp's own document says
  "nothing yet stops a document being posted that it did not write", and the workers here are autonomous. The useful
  part, a digest of what shaped a verdict, is held as `reviewContractDigest`.
- pinned set-equality ratchets (`assertPinnedSet`, "a count-only ratchet lets one violation be traded for another"):
  scripts/cycle-baseline.json is at 0 and `no-circular` has been an error since W1-T2895, so no ring can be traded.
  The other counted ratchets count anonymous call sites per file, which have no identity to pin.
- adopting Swamp as the workflow engine: it is AGPL, it requires a Swamp Club account for every subcommand since #2777,
  and the daemon's ledger, plan and gates already do this job here.
**PARKED, WITH WHAT EACH WAITS FOR:**
- the model half of Swamp's integrity review (instructions injected into readable text, must→should weakening,
  narrowed guards). It waits for #14487 to run a month on main, and for one measured case where a machine lane
  weakened a headline or guard that review missed.
- trigger, routing and sufficiency evals for the CLAUDE.md index (Swamp's three skill-eval phases: `claude -p`, no
  tools, a schema enum answer). Workers run with `settingSources: []` and never load CLAUDE.md; their instruction
  channel is learnings injection, which `rmd wipe-test` already measures end to end. It waits for evidence that an
  operator session broke a headline it had read.
- a deterministic per-task dossier (software-factory's no-LLM `summary`): `rmd trace <id>` already renders the
  provenance chain. File one only if a retro or operator session is measured rebuilding a task's history from raw
  NDJSON.
- the factory's cycle-scoped evidence (a finding is cleared only by a review recorded this cycle, and CI evidence is
  bound to the run id). It waits for two falsifier tests against the fix lane; file a shard only if one fails.
**ALREADY HELD:** review reuse keyed on the PR's own-diff digest (W1-T3704; Garfield memoizes the same snapshot); the
`VERDICT:` marker rule; the per-part prompt manifest; the prompt-surface golden gate; risk-tiered review; input
pinning, since `reviewContractDigest` hashes the acceptance a verdict was given against; a reason on every skip row;
resume from a durable checkpoint (`implement.resumed`); scheduled flake detection (selector-shadow and the
flake-incident gardener); session learnings (the retro and learnings/*.yaml); an audit trail of every agent tool call
(`worker.activity` rows).

## 4I. External rescan (2026-11-18): Matt Pocock's skills since §4F, and the Home Repo pattern — taken, refused, parked, already held

[research: pocock-rescan-2026-11-18] Read at source: `mattpocock/skills` at 5863806 (2026-11-12, package 1.3.2, MIT,
20 engineering, 7 productivity, 4 misc and 8 in-progress skills), its CHANGELOG from 1.3.0 to 1.3.2, aihero.dev "The
Home Repo Pattern" (updated 2026-11-12) and the Codex "Build skills" page (learn.chatgpt.com, undated). §4F read the
same repo at c55ee46; this section records only what changed since. As in §4F, every row taken is rewritten here.

**TAKEN INTO THE OPERATOR MACROS (W1-T13724):** `grilling` now words each question so "yes" accepts the recommended answer
(1.3.2, mattpocock/skills#1193) — added to `/grill`. `diagnosing-bugs` Phase 5 now diffs a forced mutation against a pristine copy
before trusting the red (1.3.2, mattpocock/skills#1209) — added to `/diagnose` as a `git diff` of the undo, beside the undo-the-fix
proof it already had.
**TAKEN AS RECON:** **W1-T13725** `retro`'s "implementation vs review" split: the review agent has the least context
pressure, so standards belong in what review reads and CLAUDE.md holds navigation pointers. CLAUDE.md is about 14.7 KB
and 63 headlines, every one read on every interactive turn, and AGENTS.md (about 10.5 KB) reaches every Codex worker.
The RECON sorts each headline by the stage that needs it (an existing check, review time, implement time) before any
move. **W1-T13726** Codex scans `.agents/skills` from the working directory up to the repository root, and never lists
`.claude/skills`, so an operator's Codex session gets none of the eleven macros; W1-T4332's falsifier left Codex
discovery unverified, and this confirms its premise for `.claude/skills`. A mirror under `.agents/skills` would also be
scanned by every dispatched Codex worker in its worktree, so the RECON must prove worker isolation before any mirror
lands. **W1-T13727** the Home Repo pattern: one private repository of shared skills, steering files and docs, with one
pointer line per working repository and no submodules. The product question is whether onboarding a fleet should
create one for the customer.
**REFUSED, WITH THE REASON:** making this public core the home repo, or folding the private overlay, console and site
repositories into it as sub-components — the pattern itself says a home repo is private and separate, holds pointers
rather than code, and suits exactly a public/private mix; folding would make operator data public and mix an
operator's workspace into the product. `/wizard` as a macro — no secret-handling step runs from an agent session here,
and keys stay with the operator; revisit when onboarding has a human-only secret step. A `GLOSSARY.md` — the same
reason as §4F's `domain-modeling` refusal.
**PARKED:** `/pr`'s "Merge Danger" section (one-way or two-way door, blast radius) for fleet PR bodies, until the
review lane shows an operator reading PR bodies to decide a merge. `chief-of-staff`'s dated, commit-cited wiki — the
doctrine bodies and `learnings/` already cite the earning PR; revisit for operator memory outside this repository.
`software-factory`'s shared terms ("three brakes": automated checks, automated review, human review) as site copy.
**ALREADY HELD:** `implement-spec` (the daemon's frontier, `runnableCandidates`, and worktree isolation) · `to-spec`,
`to-tickets`, `wayfinder` (`rmd plan`) · `retro` (`/session-retro`) · `writing-for-agents` (`/agent-doc`) ·
`improve-codebase-architecture` (`/architecture-scan`) · `handoff`, `wait-what`, `research`, `code-review`
(`/handoff`, `/wait-what`, `/research`, remudero-review).

## 5. Principles engine

Remudero's CI today is typecheck + tests. That is the FLOOR, not the bar. The operator's fleet
(SynthWatch, neon-drift, rogue-descent, wild-trails, OleyArcade, ClawApp) paid — sometimes in outages —
for a gate stack Remudero must both MEET on itself and INHERIT-by-default onto every project it builds
(§5A). A harness that ships untested, unscanned code at scale is a liability generator; the anti-slop
thesis of §Mission is only real if the gates are real. Structure: **three ENFORCEMENT layers (how)** over
**a three-TIER gate stack (what)**.

### Enforcement layers (strongest first — instructions shape behavior; gates guarantee it)

1. **Deterministic gates** (hooks + CI) — the load-bearing layer. Trust/pass-fail is a DETERMINISTIC
   predicate, never an LLM decision (Standing rule 2). TDD Guard-style PreToolUse enforcement (blocks
   implementation edits without a failing test) where the stack supports it; `tdd: strict` REPORTs paste
   **red→green proof**. Everything in the tier stack below is enforced here or by the reviewer.
2. **Reviewer rubric** (judgment — advises; the GitHub-enforced gate decides, Standing rule 3B). Rubric
   items, each a checked question: **one concern per PR**; **all callers audited** (partial-fix drift —
   a change that fixes one call site and orphans the rest); **test theater** (assertions that assert
   nothing / snapshots-of-nothing / tests that kill no mutants); **refactor-phase honesty** (a "refactor"
   that changes behavior); coupling/cohesion; **docs awareness** (§12A — a diff changing user-visible
   behavior — CLI surface, config, gate, verdicts — must update `docs/` or state why not in the REPORT,
   W1-T30); **no worker-authored `satisfied_by`** (a diff that ADDS a
   `satisfied_by` line to `plan/tasks.yaml` FAILS unless the PR is plan-only and human-authored —
   `satisfied_by` is Architect-only; a worker adding it to its own blocking criterion is editing the
   criteria to match the diff, Standing rule 15). TDD Guard's own author documented that mechanical
   test-first alone still yielded tight coupling + duplication — which is why layer 2 exists.
3. **Prompt layer**: Promptsmith injects the repo's principles profile into every prompt; weakest,
   never load-bearing.

### The gate stack — three tiers

**TIER 1 — SECURITY (must-have, day one).**
- **CodeQL** via an EXPLICIT workflow — GitHub's *default setup* must be **DISABLED**, or the two
  conflict and both go unreliable (fleet lesson). [LEARNINGS]
- **Dependency scanning (Dependabot)** — **MAJOR bumps are EXCLUDED from auto-merge at the dep-review LANE
  (W1-T54), NOT via Dependabot ignore-rules.** ★ FLEET FINDING (rule-7 verify, this sweep): the installed
  fleet dependabot configs are **IGNORE-FREE** — synthwatch `.github/dependabot.yml` carries only
  minor+patch GROUPING (`update-types: [minor, patch]`, to collapse PRs), NO `ignore:` block; neon-drift's
  documents "NO ignore list" deliberately. And the fleet's auto-merge does **no semver check**: synthwatch
  `claude-review.yml` `automerge` fires for any trusted author incl `dependabot[bot]` (majors would
  auto-merge today); neon-drift SKIPS dependabot entirely. So the earlier "Dependabot ignore-rules for
  semver-major" was ASPIRATIONAL, not installed. Remudero's real mechanism: ignore-free Dependabot +
  minor/patch grouping, with the semver level parsed at the dep-review lane — minor/patch auto-merge,
  majors escalate to a human (the 28-minute-outage lesson enforced in CODE, not config).
- **OSV / vulnerability scan** on the dependency tree (catches advisories Dependabot hasn't cut a bump
  for yet).
- **Secret scanning + PUSH PROTECTION** — already live on `remudero` (FIELD FINDING 8); required on
  every provisioned repo.
- **SECURITY.md** with a private-disclosure path (advisories, not public issues).
- **Least-privilege `GITHUB_TOKEN`** — every workflow declares minimal `permissions:` (default read-all
  is a standing over-grant).
- **Pinned action SHAs, never tags** — `uses: org/action@<40-char-sha>`; a moved tag is a supply-chain
  vector.
- **No plaintext secrets in any tree** — a leak-grep runs **in CI on every PR**, not just once in the
  spike; push protection is the backstop, the grep is the tripwire.
- **★ AGENT-SPECIFIC (we ship an agent harness, so the diff itself is attack surface):**
  - **Prompt-injection surface review** — REQUIRED on any diff touching worker **prompts, hooks,
    settings, or egress** (a poisoned prompt/hook is a code-exec path).
  - **Containment probe as a REQUIRED check** — on any diff touching **sandbox / deny-floor / env** (WS-0
    FF10a proved a single typo there SILENTLY drops containment; static validation is not enough — the
    probe is the empirical guarantee, W1-T2 / W1-T28).

**TIER 2 — QUALITY & TESTING.**
- **Coverage ratchet** — never down; ratchets up. A coverage-lowering PR is CI-red. Baseline captured at
  onboarding so the ratchet has a floor.
- **Mutation-testing baseline** — Stryker for TS (SynthWatch pattern). **Green tests that kill no mutants
  are theater;** the mutation score is the falsifier that coverage % cannot provide. Baseline recorded,
  ratcheted like coverage.
- **Duplication budget** — jscpd threshold; breach ⇒ CI-red + auto-filed refactor task (idle-groom).
- **Complexity budgets** — eslint `complexity` + `max-lines`/`max-lines-per-function`, advisory-then-
  required per profile.
- **TypeScript strict — VERIFIED ACTIVE, not assumed.** A planted probe (the neon-drift `_probe(x)`
  lesson) must FAIL the gate: *"0 violations" from a fresh strict gate is suspicious until falsified.*

**TIER 3 — ARCHITECTURE / MAINTAINABILITY.**
- **Fitness functions via dependency-cruiser** — the games' purity gates generalized into declarable
  layering rules: "src/game imports no Three.js" → for remudero, **"src/lib imports nothing from
  spike/CLI"** (`src/lib` must not import `src/spike.ts` or `src/run-task.ts`). A violating import is
  CI-red.
- **ADR discipline** for IRREVERSIBLE calls (a short Architecture Decision Record accompanies a
  one-way-door change; reversible PR-shaped changes stay in `DECISIONS.md`/auto-choose).
- **One-concern-per-PR** — socially enforced today; made a reviewer-rubric item (layer 2) so it is
  checked, not hoped.

### CI mechanics (fleet-hardened — these are RULES, learned in production)

- **The required-check context is the JOB NAME, not the workflow file name.** Protection keys on the job.
- **A conditionally-SKIPPED required check DEADLOCKS merge forever** (a `paths:`-filtered or `if:`-gated
  job that doesn't run is "expected, pending" = never green). ⇒ **use ONE always-runs CI-GATE AGGREGATOR
  job** that `needs:` every sub-job and succeeds only if all did; make THAT the single required context
  (W1-T24). Sub-jobs may skip freely; the aggregator always reports.
- **`GITHUB_TOKEN` suppresses downstream workflow triggers** — a workflow's push/PR events won't fire
  another workflow when authored by the default token; use an app/PAT where a chained trigger is needed.
- **Arm `--auto` under protection; never immediate-merge** — an immediate merge RACES the checks
  (Standing rule 3B: GitHub decides on green, the runner only arms + observes).
- **Trust is a deterministic predicate, never an LLM decision** (Standing rule 2) — the reviewer/judge
  ADVISE; only the aggregator + protection ENFORCE.

### Per-repo profile — `.remudero/principles.yaml`

Declares the tier config for a repo: `tdd`, `coverage_ratchet`, `mutation_baseline`, `dup_threshold`,
`complexity`, `fitness_rules[]`, `security_profile`. OSS users tune; Promptsmith reads; CI enforces;
reviewer audits; plan tasks may override per task. Profiles by project type (`ts-node` / `ts-web` /
`python` / `dotnet`) ship sane defaults — the operator tunes but NEVER starts from zero (§5A).

**REMUDERO RUNS THE STRICTEST PROFILE ON ITSELF** — `tdd: strict`, ratchet on, mutation baseline,
fitness rules, the full security tier. The harness eats first: every gate is proven GREEN (and proven to
FAIL a planted violation) on Remudero's own codebase before it is inflicted on anyone else's.

## 5A. The fleet bar is inherited, not optional

Meeting the bar on `remudero` is necessary but not the point. The point is that **every project Remudero
orchestrates INHERITS the bar automatically** — provisioned at onboarding, not asked to adopt it. A
harness that builds code at fleet scale without installing the gates is a liability generator; opt-in
quality is quality that silently doesn't happen.

**`rmd project init <repo>`** (W1-T27) is the onboarding primitive. Given a target repo it scaffolds, in
one PR against that repo:
- the **workflows** (CodeQL explicit, OSV, leak-grep, coverage/mutation/jscpd/complexity, the CI-gate
  **aggregator** job) — SHA-pinned, least-privilege;
- the **configs** (`dependabot.yml` with majors excluded, dependency-cruiser rules, eslint/tsconfig
  strict, `.remudero/principles.yaml` for the chosen profile);
- **`SECURITY.md`** + private disclosure;
- **branch protection** wired to require the single aggregator context (+ secret-scanning/push-protection
  on);
- **ratchet BASELINES captured at onboarding** (coverage %, mutation score, dup %, complexity) so every
  ratchet has a real floor from day one — a repo never onboards "at zero."

**Profiles** (`ts-node`, `ts-web`, `python`, `dotnet`) carry the sane defaults; the operator tunes
`.remudero/principles.yaml`, never authors the stack from scratch. **A campaign (§3A) raises the bar
fleet-wide** when a gate improves: the improved gate becomes a per-repo task, instantiated across the
selector, each with its own baseline capture and green-PR proof.

The invariant: **Remudero runs the strictest profile on itself, and no project it touches runs less than
its profile's floor.** The harness never ships a gate it hasn't already eaten.

## 5B. The Architect-worker primitive & the skill registry

**OBSERVATION (the unification):** Setup, Plan, Refine, Expand, Feedback/triage, Refactor, Design Review,
Retro, and the Reviewer are ALL THE SAME PRIMITIVE — a **higher-tier (G-17) worker** that **GROUNDS** (grep
the plan / learnings / ledger / DECISIONS for what is already decided) → **RESEARCHES** (server-side
WebSearch) → **GRILLS** (AskUserQuestion / a `needs-human` issue, §4/§7B) or **PRODUCES** (a PR gated by
`ci + remudero-review`). They differ ONLY in a declarative PROFILE. So they are not nine features to build
nine times; they are ONE primitive plus a registry of configs.

**The skill registry** — `.remudero/skills/<name>.yaml`:
`{ tools[], permission_profile, output_contract, grounding_sources[], gate, tier }`. **Adding a skill is a
CONFIG ENTRY, not new code** (W1-T44). Each skill maps 1:1 to a future UI action (§7 shell, W3-T8) — the
panel button IS the registry entry.

**The registry (v1):**
- **setup** → the Setup Agent (WS-4 / G-16), unchanged — folded in as a skill.
- **plan** → ★ **ONE skill, THREE MODES**: `create | clarify | expand`. **Refine = clarify; Expand =
  expand.** The operator's "Refine is maybe a duplicate of Plan" is CORRECT — do NOT build three skills
  that triplicate ground→research→grill→propose and drift apart. `rmd plan --mode=create|clarify|expand`
  (W1-T45).
- **feedback / triage** → §7B, folded in.
- **retro** → the existing retro Architect (`rmd retro`), folded in.
- **review** → the DETERMINISTIC-gated reviewer (the judge is code — Standing rule 2/§7A; the LLM layer is
  advisory only), folded in.
- **refactor** → PROMOTED to a first-class skill + campaign with teeth (§3A, W2-T3).
- **design-review** → NEW, with its own hardened browser profile (§7C, W3-T7).

**TOOL BOUNDARY stays PER-PROFILE, never global:** the web tools (WebSearch/WebFetch) and browser egress
are granted PER SKILL (§7B, §7C) — an implement worker's profile grants none of them. A skill can PROPOSE
anything and MERGE nothing; every output is contained by the same PR + review gate as any worker.

### CLI worker runtime and target repositories without tsx

The CLI installation owns its worker runtime dependencies. Resolve the Codex capacity probe's
TypeScript loader from the running Remudero package, preserving the target repository's working
directory. Target repositories need no Remudero `tsx` dependency. This extends W1-T4590's existing
harness-runtime/target-cwd separation and preserves W1-T3951's target plan, Git identity and mount
policy ownership. It does not substitute the configured daemon install for the running CLI package.

W1-T12516 owns that bounded bootstrap correction and real default-thread regression, with an
outside-Core target lacking `tsx` and a fresh Core positive control. W1-T12517 exercises the same
boundary through `rmd plan` and its existing filing gates. Local protocol stubs provide deterministic
evidence without paid inference or credential changes. Subscription-only routing and all existing
ownership, filing, test, review, hosted CI and protected merge gates remain required.

CONSOLE-T172 already owns its Console timeout implementation. W1-T12515 separately corrects its
authoritative plan proofs, which currently name existing nonce/general-timeout/receipt tests rather
than the proposed delayed-response behavior. Require that plan amendment and W1-T12516/W1-T12517
to land normally before any fresh T172 attempt. This initiative authorizes no retry, no Console
dependency addition, no credential or limit change, and no edit to the retained failed T172 branch.

## 5C. Task pre-flight: the plan gate

**Task quality is a GATED, LEARNED property — caught BEFORE dispatch by a deterministic linter, refined by
the Architect, and continuously re-graded by the retro. The runner is the LAST line of defense, not the
first.** Four malformed tasks reached workers and burned budget before a human noticed the pattern (W1-T6,
W1-T9, and W1-T12 — which violated Rules 18 and 19 three times over). Every one was catchable *before*
dispatch. Reactive diagnosis after an 81-turn / $10 burn is the anti-pattern this project exists to kill;
task quality moves UPSTREAM of the runner and the plan LEARNS from overruns automatically.

**LAYER A — the DETERMINISTIC task linter (no LLM), run at TWO points, FAIL-CLOSED:** (i) a CI check on any
PR that edits `plan/tasks.yaml`; (ii) a PRE-DISPATCH guard in `rmd run-task` / `rmd drain` — a task that
fails the linter is NEVER dispatched (`verdict=blocked_illformed`), so a broken task can never reach a
worker again. It checks, all from rules we already wrote:
- **SIZING (Standing rule 19):** count acceptance criteria; count distinct subsystems implied by `files:` / the
  criteria. ≥2 concerns or ≥2 subsystems while `risk < high` ⇒ FLAG (raise to high or decompose).
- **HEADLESS-FITNESS (Rule 18):** grep each criterion against a forbidden live-context LEXICON —
  `overnight` · `reboot` · `launchctl` · "loads at boot" · `killed` · "operator confirms" · "user selects"
  · manual-eyeball — on a `type:implement` (auto-verify) task ⇒ FLAG (move to `verify:human` or redesign the
  criterion for headless verification). The lexicon is DATA, so it grows.
- **PROOF-SHAPE:** every criterion has an OBSERVABLE proof (not "works" / "correct" / a vibe) ⇒ else FLAG.
- **PROVENANCE (Rules 16/17):** `origin:` + `risk:` present ⇒ else FLAG.
- **BUDGET SANITY (soft):** flag a task whose `risk→mount` turn-budget is below the observed mean for its
  class (ledger calibration) — a WARNING, not a block.

**LAYER B — Architect review (LLM), only for what the linter CAN'T judge.** Invoked on NEW tasks a plan PR
adds, it grounds (grep `learnings/`) and asks the judgment questions the linter can't — "is this
genuinely ONE concern?", "is any criterion secretly a task-inside-a-task?", "does a learning already warn
about this?". ADVISORY: it annotates the task with a risk/rationale; it does NOT block (the linter blocks).
Reuses the §5B Architect-worker primitive. **Most catches are DETERMINISTIC** — criteria count, subsystem
count, forbidden verbs, proof-shape need no LLM; reserve Layer B for genuine ambiguity. Cheap checks first.

**The retro's PLAN-HEALTH duties (the "learn as we go" half).** `rmd retro`, every run, must:
- **RE-GRADE** every OPEN task against every standing rule — the forward-only gap that let W1-T12 slip
  (Standing rule 20). Emit a plan-health report; auto-file a corrective task per violation.
- **MINE** `max_turns` / `blocked_*` verdicts for PATTERNS: if a CLASS of task overruns (cross-cutting
  implement tasks — W1-T6, W1-T9, W1-T12 all did), propose a CLASS-level fix (adjust the mount, or a new
  auto-risk rule like "touches ≥3 files ⇒ `risk:high`"), NOT another per-task patch.
- **RUN the Layer-A linter across the WHOLE open queue** and surface every current violation.

Layer A = W1-T20c (linter + fail-closed guard); the retro plan-health sweep = W1-T20d.

## 5D. Fleet operations — the ongoing-response loop

**Provisioning the gate stack (§5/§5A) is ONE-TIME; OPERATING it is CONTINUOUS.** Setting up CodeQL/OSV/
Semgrep/Scorecard/Dependabot on a repo is done once; the alerts and dependency PRs they generate arrive
forever and, until now, nothing responded to them. The harness owns **three intake lanes**, all
PR/issue-shaped, all gated by the same [ci-gate, remudero-review] gate as any task:

1. **Dependency PRs** (W1-T54) — a Dependabot PR is UNMERGEABLE today (nothing posts remudero-review on a
   non-task PR: fail-closed but frozen). A deterministic dep-review lane posts remudero-review + arms
   auto-merge for minor/patch, and ESCALATES majors (needs-human, no auto-merge). This is where MAJOR
   exclusion lives — in code, not Dependabot ignore-rules (§5 FLEET FINDING).
2. **Scanner alerts** (W1-T55 surface → W1-T56 triage) — code-scanning / Dependabot / secret-scanning
   alerts for the managed repo set land in the daily digest (counts + ages); new critical/high escalate.
3. **Repo ISSUES on MANAGED repos** (W1-T57) — open issues become feedback artifacts on a schedule,
   deduped, triaged; the digest carries an issues-reviewed count so "reviewed regularly" is a LEDGERED
   fact, not an intention.

**Alerts and issues are MACHINE-ORIGIN FEEDBACK** — they flow through the **§7B feedback inbox**
(`origin: alert#<id>` / `origin: issue#<n>`) and are triaged by `rmd triage` (W1-T41) into corrective
tasks, NOT a parallel loop. One inbox, one triage discipline, whatever the source.

**★ G-6 (operator standing decision):** remudero's OWN public issues stay **OFF** until WS-4. Flipping that
is the operator's call, not the harness's; W1-T57 covers issues on repos the harness MANAGES, not
remudero's own public tracker.

## 5E. Decision quality — the two-system model

**The harness makes thousands of judgments an hour under uncertainty, and its observed failure modes are,
almost one for one, the documented failure modes of fast judgment. This plan has been rediscovering them
one incident at a time, without names.** Naming them is not decoration: an unnamed bias is re-derived
every cycle at the cost of a PR, while a named one is greppable, is checkable in review, and can be
argued about before it burns a dispatch. This section is VOCABULARY plus a map of what already gates
each failure — it introduces no new machinery of its own (that is P43/P44/P45).

**The two systems, in this harness.** Every verdict here is produced by one of two layers.
**FAST** is the cheap deterministic layer — the keyword floor, the linter, a `grep`, an authored
`status:` field. It is always available, costs nothing, and is wrong in one specific direction: it
answers an EASIER question than the one asked and returns the answer as if it were the hard one.
**SLOW** is execution — running the proof, executing the grep against the head, unioning the ledger with
its rotations, reading the `Remudero-Task:` trailers off merged PRs. It is correct and expensive.

**The doctrine: the harness must always know which layer produced a verdict, and must never record a FAST
answer in a shape that reads like a SLOW one.** Read that way, the plan's existing verdict vocabulary
already IS a two-layer labelling discipline — `CAPPED`, `executed_pass` / `executed_fail`,
`executed_stale` (W1-T273), `not_executable`, `exec_error`, `automerge.arm_skipped` — and every one of
them exists because a FAST answer once passed for a SLOW one. The `automerge.armed` incident is the
counter-example that proves the rule: **176 rows, 135 blind, 17 provably false**, because a step NAME
asserted an outcome the writing function never checked.

| failure mode | where it bit, measured | what gates it today |
|---|---|---|
| **Substitution** — answering an easier question | the keyword floor answers *"does the body contain the words?"* for *"did the work happen?"* | **GATED**: `executed_pass`/`executed_fail` override the floor (W1-T51/#100); `executed_stale` closes the residue (W1-T273) |
| **What-you-see-is-all-there-is** | a `review.posted` count read **212** over the live ledger and **912** over the union with 658 archives — a ~4× undercount | **CONVENTION ONLY** (CLAUDE.md); the union is not enforced in code |
| **Law of small numbers** | the `diagnose` mount row at **n=1** (*"still do not re-base"*); the class table's single `src` row | **PROSE DISCIPLINE**, not a gate → P44's refuse-to-derive clause |
| **Denominator neglect** | R14: the SAME **1736** turns reported over **37** runs (weekly) and **48** (cycle) | **P40(ii)**, UNBUILT |
| **Anchoring** | **254 of 315** tasks at exactly `budget_usd: 100.00`; 13 distinct values, all round | **P44** |
| **Regression to the mean / illusion of cause** | ledger credit 16% → 64% → **40%**, no cause named for EITHER move; R13 demoted P29 on 20→3 and R14 read 23 | **P43** — nothing today |
| **Escalation of commitment** | four consecutive PRs rewrote the arm path in three hours without fixing it (#968→#973→#975→#981) | **PARTLY**: W1-T271/#1040's lifetime dispatch cap |
| **Planning fallacy / inside view** | per-task budgets guessed rather than drawn from ~574 recorded runs; W1-T3 died against a GUESSED $4 cap | **P44** |
| **Hindsight & narrative fallacy** | a retro writes one coherent causal story per cycle; CLAUDE.md was ordered by RECENCY until #1120 | **P43(i)** pre-registration |
| **Narrow framing** | the drain dispatches one task per tick; proofs were fixed one-at-a-time across five PRs | **PARTLY**: §5C's retro MINE duty (*"a CLASS-level fix, NOT another per-task patch"*) |

**Two standing consequences, both already half-present in this plan and worth stating once.** First,
**a number that keys a decision carries its denominator and its window, or it is not printed** — P40(ii)
generalized: `9.441` and a three-times-identical `21%` are the same defect wearing different clothes.
Second, **a causal claim names what would have happened otherwise.** "Metric moved and X shipped" is a
narrative; "metric moved beyond its own prior variance, and the runs X could not have touched did not
move" is a finding. R13 is the plan's own best evidence for the distinction: it reported the reversal
honestly and could not defend it, which is precisely the position P43 exists to end.

## 6. Open-source packaging

- **License**: Apache-2.0 (patent grant, enterprise-friendly). D-2.
- **Distribution**: npm — `npx remudero init` scaffolds `.remudero/` (config, principles.yaml, deny-floor
  hook, worker settings with zero ask rules) via a **first-run wizard**: tier auto-detect→confirm
  (§9 ladder), thinking posture, metering regime, quiet hours, permission profile, notifier, + optional fleet CI templates (claude-review + trusted-
  author auto-merge with base==main gate, ci-gate aggregator). Daemon: `remudero up` (launchd/systemd
  units generated). macOS + Linux; Windows via WSL note.
- **Config abstraction**: adapters for notify (ntfy/slack/discord/email/webhook/imessage), VCS
  (GitHub first; interface leaves room), model routing. No hardcoded accounts, ports, or paths.
- **Permission profiles**: `standard` (dontAsk + curated allowlist + deny-floor) — **OSS default**;
  `yolo` (bypassPermissions + deny-floor) — opt-in, documented with the honest tradeoffs. Craig's
  instance runs yolo. Shipping yolo as default would be indefensible for strangers' machines. D-4.
- **Auth stance**: works on Claude Code subscription OAuth today (programmatic usage draws from
  subscription limits; the separate Agent SDK credit pool was paused 2026-06-15 — re-verify at each
  release); API-key path documented for heavy/steady-state users. MeterGuard reads total_cost_usd
  per run regardless of billing mode.
- **Build-in-the-open hygiene (G-1)**: public from day 1 ⇒ LICENSE + README stub + .gitignore land
  in PR #1; instance specifics (accounts, hosts, protected-path lists, notifier config) live only in
  the gitignored `local/` overlay; committed docs and FINDINGS redact hostnames/IPs; secrets never
  enter the tree (PAT lives outside the repo); a leak-grep is part of spike acceptance.
- **Security disclosure**: honest README section — unattended agents + Bash = prompt-injection surface
  via deps/web; scoped fine-grained PAT per product (never account-wide login in workers); deny-floor
  is a tripwire, not a sandbox; pointer to OS sandboxing for the paranoid.
- **Positioning under platform risk**: if Anthropic ships native plan-stewardship, this project's
  provenance/verdicting/principles layer is deliberately user-land glue over Claude Code primitives —
  it rides platform improvements rather than competing with them; building in the open makes pivots
  legible rather than fatal.
- **Open-core stance (D-8)**: everything required to run the full loop locally — daemon, CLI,
  containment, principles engine, single-project control panel, MCP, retros/knowledge system, the
  public commons — is **Apache-2.0 forever**. Pro candidates (post-traction, not before WS-6):
  hosted relay/sync for mobile push without self-managed tailnet, multi-project portfolio views,
  team/multi-operator seats, hosted question inbox, **hosted org-brain sync** (private
  cross-project knowledge, §Self-improvement). **SUPERSEDED AS THE COMMERCIAL SHAPE** by
  DECISIONS.md's 2026-08-18 bring-your-own-subscription ruling — per-customer VMs carrying the
  customer's own credential, not hosted multi-operator convenience. The list above is retained as the
  record of what it replaced, per standing rule 21. Commitment for community trust: **nothing open ever
  moves behind the paywall**; Pro lives in a separate repo so DCO contributions to core never need
  relicensing.
- **Public support posture (G-6 RESOLVED)**: README carries a pre-alpha banner ("APIs and files
  change without notice; issues/PRs may not receive responses"); **Issues and Discussions OFF until
  WS-4**, then open with templates + DCO sign-off; CODEOWNERS from PR #1.
- **Dogfooding**: from WS-1 on, Remudero builds Remudero — this repo runs its own harness.
- **Out of scope v1**: non-GitHub forges, Windows-native, multi-tenant server, non-Claude agents.

## 6A. Open-source governance & the commercial boundary

Not legal advice; a qualified attorney reviews this before any money changes hands. Sourced from
open-core practice (OCV, TermsFeed, FINOS) 2026-07-14.

**Contribution model: DCO, not CLA — and the door is closed deliberately.** Open core does NOT
require a CLA: contributions to the core stay under Apache-2.0 and are never relicensed; only the
proprietary components need consolidated ownership. DCO is the low-friction, community-aligned norm
(GitLab moved CLA→DCO in 2017 under community pressure). **One-way door, accepted knowingly**: a DCO
likely cannot support a later relicense (its grant is tied to the license in effect at contribution
time), so the BSL/SSPL escape hatch Elastic/Redis/MongoDB used is CLOSED to us. That is the point —
each of those relicensings cost enormous trust, and D-8 already forbids paywalling anything open.
**We publish the never-relicense commitment as a CONTRACT (README + GOVERNANCE.md), not an internal
note.** Reversing this requires a CLA from day one; retrofitting is effectively impossible.

**No crippled core (named anti-pattern).** Best practice explicitly warns against withholding
essential features from the open version to manufacture paid dependency. **The open core must deliver
complete, uncompromised utility for its scope**: the full loop — daemon, CLI, containment, principles
engine, retros/knowledge, campaigns, single-project control panel, MCP, public commons — is free
forever. Pro may only ever be *hosted convenience* (relay/sync, portfolio views, team seats, org-brain
sync), never a capability amputated from core.

**Extension seam (ENGINEERING REQUIREMENT, WS-4 — currently missing).** Open-core designs need
abstraction layers so proprietary modules load/unload without destabilizing or forking the core.
Remudero's adapter boundaries — notifier, VCS, storage, auth/identity, model routing — become
**first-class plugin interfaces with a stable contract BEFORE any Pro code exists.** Pro must attach,
never fork. If Pro ever needs a core change, that change lands in core, open.

**Trademark is the control lever, not the license.** Apache-2.0 gives the code away; the NAME stays
ours and is the only real protection (cf. the WordPress/WP Engine dispute). Ship `TRADEMARK.md`
(what "Remudero" may/may not be used for); file the wordmark when there's traction. Domains already held.

**Governance: BDFL.** GOVERNANCE.md states it plainly — the roadmap is the maintainer's, PRs welcome,
CODEOWNERS enforces review. Prevents fork drama and sets honest expectations.

**Required doc set (WS-4)**: LICENSE (Apache-2.0) ✓ · NOTICE · CONTRIBUTING.md (DCO sign-off, one
concern per PR, proofs-as-acceptance) · CODE_OF_CONDUCT.md · **SECURITY.md — non-negotiable here**:
threat model (unattended agents + Bash + bypass; prompt-injection via deps/web/repo content), the
containment stack, and a private disclosure process · GOVERNANCE.md · TRADEMARK.md · CHANGELOG.md
(keep-a-changelog + semver) · issue/PR templates · third-party license inventory.

**Published promises (README, testable, not marketing):** no telemetry, ever — knowledge reaches the
commons ONLY via human-gated PRs · nothing open ever moves behind the paywall · operators run on
their own subscription per Anthropic's terms (one operator, one account, one machine; the harness is
a tool for your seat, not a seat-multiplier).

## 7A. The API contract is the product boundary

**This is the crux, and it is logically PRIOR to every client below.** Three clients (dashboard,
desktop, mobile) plus MCP all talk to one daemon; a daemon with no COMPILE-TIME contract lets them drift,
and three-clients-drifting-from-a-daemon is runtime breakage no gate catches. So the contract comes first.

- The daemon exposes **ONE tailnet service surface** — REST + SSE, single port, **bearer-scoped**
  (read vs. write). No client gets a private backdoor.
- **`packages/api-client` is GENERATED from that surface** and is the ONLY way any client talks to the
  daemon. **Generator choice: OpenAPI → typed client** (over hand-written TS types) — justification: the
  daemon is the single source of truth, OpenAPI is language-agnostic (a future non-TS client or an
  external integrator generates the same client), and the spec doubles as public API docs on the site
  (WS-12); TS-types-only would re-encode the surface by hand, the exact drift this section exists to kill.
- **Rules (each a CI-enforced or ADR-gated invariant):**
  - **No client may hand-roll a `fetch`** to the daemon — a grep gate fails the build (W3-T1).
  - **A breaking contract change must fail CI in EVERY consumer in the SAME PR** — this is the whole
    reason the clients live in one repo (D-5). Drift cannot ship.
  - **The contract is semver'd; a breaking change requires an ADR** (§5 Tier 3 discipline).
  - **MCP tools are a PROJECTION of the same contract, never a parallel API** — `plan.read`,
    `escalations.answer`, etc. call the api-client, not a second surface.
- **Rationale:** the plan already calls clients "stateless projections" (§7). This is what makes that
  true IN CODE rather than in prose — the projection is generated, versioned, and gated, so a client
  cannot silently diverge from the daemon it renders.

## 7. The control panel — ONE web app, three shells

**Every client here is a PROJECTION of the API contract (§7A) — no client talks to the daemon any other
way.** The panel is the operator's cockpit: see the plan; work the **human to-do list** (MANUAL queue
with check-off); answer the **question backlog** in batches (QUESTION contract, §2 — answers flow to the
Architect, corrective tasks auto-file when a shipped assumption was wrong); submit **feedback** the
Architect triages into plan edits/tasks; watch **fleet status** (per-worker state, current task, live
stream tails); **Pause/Resume** (drain-and-hold) and **STOP**; quiet-hours toggle; cost meter. Question
store: `plan/questions.ndjson` (durable, diffable), surfaced in clients + the daily digest count.

**ONE web app, three shells.** The panel is data-dense web (DAG, diffs, live stream tails, cost charts).
It is built ONCE as a web app; the **same web build is the SAME artifact in every shell**, wrapped three
ways:

- **SHELL 0 — browser (WS-5a → W3-T2).** The web app served by the daemon over Tailscale. Works on Mac
  AND phone **today**, zero new tooling. This is mobile posture **M0**.
- **SHELL 1 — Tauri macOS (W3-T3).** Wraps the same web build in a native shell: menu-bar presence,
  launch-at-login, native notifications, global hotkey, deep links. A **small delta** over shell 0 (the
  banked macOS one-liner, made real). Tauri binaries are **3–5 MB vs Electron ~150 MB** [research].
- **SHELL 2 — Tauri iOS (W3-T4, TIMEBOXED spike).** The same codebase again, rendered in **WKWebView**;
  App Store distribution; biometric unlock; deep links.

**Why not React Native / Expo for the panel:** the panel is web-native (DAG, diffs, live tails, charts)
and RNW fights all of it. **Expo is the DOCUMENTED FALLBACK for iOS** — Tauri's maintainers explicitly
say mobile is NOT a first-class citizen [research], so if the W3-T4 spike proves too rough, the operator's
deep Expo expertise makes the pivot cheap. **Trigger condition (a real fallback, not a footnote):** the
spike cannot get the web build running prompt-free on a device, OR App Store review rejects the WKWebView
shell ⇒ pivot the **iOS shell only** to Expo; shells 0 and 1 are unaffected.

**Push is an ADAPTER concern, not an APP concern.** Escalations already push via **GitHub-mobile (free,
today)**, ntfy, or iMessage (§8/WS-1). The app is for **ACTING** — answer, approve, STOP, watch — not for
alerting. This **decouples the app from the UNVERIFIED Tauri-APNs-remote-push question** [research]
entirely: no shell needs remote push to ship. **M1** (free at WS-1, before any shell exists): escalations
are GitHub issues ⇒ the GitHub mobile app already pushes them and accepts replies ⇒ remote
loop-continuation ships with the daemon MVP.

**Editing capability tiers** (orthogonal to the shells; whatever tier ships, all three shells inherit it):
- **read-only live board (WS-5a → W3-T2):** MASTER-PLAN render, task DAG with live states, worker stream
  tails (stream-json), DECISIONS feed, escalations inbox, question backlog, cost meter. Transport: daemon
  file-watch + SSE. Git stays the sole writer.
- **human-in-the-loop actions (W3-T5):** answer questions, approve MANUAL items, Pause/Resume/STOP,
  quiet-hours toggle — writes go through the api-client's write scope, ledgered with the panel's bearer.
- **in-UI plan editing (WS-5b):** single-writer, debounced plan-sync commits by the daemon; agents
  propose edits as plan-repo PRs rendered inline for one-click apply.
- **multi-writer (WS-6):** CRDT (Yjs) over the plan doc, checkpointed to git by the daemon (git remains
  truth). D-3 decides if it is worth it after living with in-UI editing.

**remudero-mcp (WS-6):** tools `plan.read`, `plan.propose_patch`, `task.add/update`, `runs.status`,
`escalations.list/answer` — a **projection of the same contract (§7A)**, never a parallel API. Exposed
over tailnet HTTPS → claude.ai custom connector; bearer token, read vs. write scopes.

### Canonical console analytics: historical trends and current signals

Proposed plan amendment; origin: feedback#fb-1789845689573-0abbac.

The captured 2026-09-19 report describes seven equal Trend cards even though only five metric
families have retained historical evidence. This is reported consumer evidence, not a fresh live
verification by this intake. The data boundary is already specified by W1-T3807, W1-T3808 and
W1-T3809, the successors to W1-T3802, W1-T3804 and W1-T3805. The remaining change is the analytics
information architecture in `craigoley/remudero-console`, which owns app.remudero.com under the
2026-09-15 and 2026-09-16 DECISIONS rulings. This amendment does not reopen console ownership or
file daemon UI work.

The canonical analytics page shall retain all seven scalar decision cards, each with its source
and as-of timestamp. Trends shall contain only metric families backed by retained historical
sources; the five ledger-backed families keep explicit coverage and interval gaps. A temporary
source failure must retain its actual state rather than remove the affected historical family.
`queue.pending` and `provider.allowance.remaining` belong in a compact Current signals surface,
with their independent live readings, source and as-of data. Their history is awaiting collection,
not a failed chart; no live scalar may be extrapolated into historical points.

Outcome and work-category breakdowns shall show available evidence normally. Absent breakdowns
shall use a concise source-backed empty state instead of a large grid of unavailable cards.
Stale, unauthorized, unavailable and not-collected remain distinct throughout these surfaces;
measured zero and measured empty remain distinct from missing evidence. Preserve existing URL
filters, reload/back-navigation behavior and drilldown targets.

Consumer implementation shall use the console repository's own plan and instruction files, and
validate the complete filtered and drilldown flow with Playwright at phone and desktop viewports,
including narrow-screen overflow and fixtures for the distinct source states. Coordinate against
W1-T3807/W1-T3808/W1-T3809 contracts without making their landing a prerequisite: render honest
absence against current responses and exercise richer retained evidence through fixtures. Do not
fabricate data, add queue/provider history collection, or change core producers to satisfy a
layout. This amendment records the consumer requirement; it does not claim a consumer task has
been filed or the redesign has shipped.

## 7B. Feedback intake: the Architect's front door

Today the harness has **no front door**: every piece of operator feedback goes chat with an external
Architect → research → synthesis → a hand-pasted prompt → a plan PR. This is the last fully-manual loop.

**FEEDBACK IS AN ARTIFACT, NOT A COMMAND.** `plan/feedback/` is a durable, diffable inbox — one entry per
item: `{id, ts, raw text, attachments[] (multimodal — screenshots, terminal dumps, links), origin:
cli|ui|issue, status: new|grilling|proposed|accepted|rejected|answered, proposal_pr, reply_to,
answered_by}`. Captured async by `rmd feedback` (W1-T40); never lost in a chat scrollback.

**`answered` IS THE SIXTH STATUS, AND IT IS THE ONLY EXIT FROM `grilling` THAT IS NOT A PROPOSAL**
(W1-T2278, PR #2894; ratified here from feedback#fb-1785974009303-125530). A grill parks an entry at
`grilling`; the operator's reply — `POST /v1/feedback` carrying `replyTo` — is captured as its own entry
carrying `reply_to: <question id>`, and the SAME handler advances the question to `answered` with
`answered_by: <reply id>`. The thread is therefore walkable from both ends, and NEEDS ME (which renders
only `grilling`/`proposed`) drops the question the moment it is answered, so the operator can tell an
answered question from an unanswered one. **`answered` is NOT `accepted`:** `accepted` means a proposal
PR merged — a decision about filed WORK — whereas `answered` means the operator supplied the information
asked of him, which is why reusing `accepted` here was refused and a new member added instead. The
transition is caused ONLY by an operator's own reply landing on that route — never a timer, never a
scheduler, never a lane acting on his behalf (W1-T2244 pins (ix)/(x)) — and `answered` is CLOSED for the
exchange: a second `replyTo` at the same entry is refused by the same not-parked-at-`grilling` check.

**THE INTAKE LOOP (`rmd triage`, W1-T41)** — an ARCHITECT worker, **HIGHER TIER than implement (G-17)**:
1. **GROUND** — grep the plan, learnings, ledger, and DECISIONS for what is ALREADY decided. Re-deciding a
   settled question is a failure mode, not a feature.
2. **RESEARCH** — server-side WebSearch for platform facts. This is what makes a proposal *grounded*
   rather than merely plausible.
3. **GRILL OR PROPOSE** —
   - **AMBIGUOUS ⇒ GRILL** (W1-T42). Interactive: `AskUserQuestion` at the terminal. Async: a `needs-human`
     GitHub issue with options + a recommendation — **reuse the existing escalation machinery (§4), do not
     invent a second one**. The grill is where the VALUE is; a triage that never asks anything is guessing.
   - **CLEAR ⇒ PROPOSE.** A plan-only PR naming which §sections change, which tasks are added/rewired, the
     rationale, and the **provenance back to the feedback id** (`origin: feedback#<id>`). Gated by
     `ci + remudero-review` like everything else.

**TOOL BOUNDARY (load-bearing):** the **Architect gets WebSearch/WebFetch; IMPLEMENT WORKERS NEVER DO** —
fetched content is a prompt-injection surface, and `claude-code-action` disables these by default for
exactly this reason [research]. WebSearch is server-side (Anthropic's), so the Architect researches
WITHOUT opening the sandbox's `allowedDomains`. The Architect's output is contained by the **same PR +
review gate** as any worker: it can **PROPOSE anything and MERGE nothing**.

**TRACEABILITY (`rmd trace`, W1-T43):** feedback → proposal PR → task(s) → run(s) → PR(s) → merge sha,
renderable both ways (forward from a feedback id, reverse from a task id), off the `origin:`/`plan_refs`
metadata (Standing rule 17). **HONEST LIMIT, stated:** v1 triage is WEAKER than a research-heavy chat with
an external Architect. The measurable calibration metric is **what fraction of proposal PRs are accepted
UNCHANGED** — track it; strategy, contested calls, and deep research stay a human/chat path until that
number earns trust.

### The landing bridge's ownership invariant — repository-scoped, union-complete, monotonic

**THE INBOX'S DURABILITY PROMISE EXTENDS TO THE BRIDGE THAT PUBLISHES IT.** §7B says an entry is
"never lost in a chat scrollback"; that is only true if the bridge which force-pushes those entries to
`origin/main` cannot lose one either. Three properties are now REQUIRED of every landing owner, and each
is filed rather than assumed:

1. **SCOPED IDENTITY (W1-T3559).** A landing owner's branch, PR head and owned directory are DERIVED
   from the resolved target repository plus the owner — never a module-level literal. Two owners must be
   unable to address one ref. Measured cause: a daemon run with `--repo remudero-site` landed site
   feedback as core PR #5438 (feedback#fb-1789328786213-ba9741).
2. **UNION-COMPLETE WRITES (W1-T3560).** A landing writes the union of what the branch already holds and
   what this state root has pending, and replaces the tip only against the value it computed from — a
   disjoint batch may never force-replace another root's records, and **auto-merge is armed only while
   the PR head is the owner's complete pending union.** No record's survival may depend on another
   process running again; a daemon that has exited (feedback#fb-1789311638612-56d5bd) is the normal case.
3. **MONOTONIC RECORDS (W1-T3561).** A landing may only ADVANCE a record through the status lifecycle
   above. A stale copy that would return an entry to an earlier position is REFUSED and surfaced, never
   staged and never auto-merged — the measured regression is PR #5383 resetting a `grilling` entry to
   `new` and breaking the `replyTo` route (feedback#fb-1789304804534-e29e68).

**AND THE PAST IS REPAIRED THROUGH THE SAME DOOR (W1-T3562):** a dry-run-first reconciliation reports
which records any enrolled state root holds that `origin/main` lacks or has regressed, and re-lands them
through the ordinary gated PR. **No gate is relaxed for a repair** — the bridge still proposes and merges
nothing, `ci + remudero-review` still decide, and a standing auto-merge hold is still honoured.

### Incident coverage boundaries

**W1-T9519's stranded-task incident (W1-T15525).**
incident-253a2362e906bab7 coverage: W1-T8240; separate Serve failures: W1-T12023, W1-T12126, W1-T13826.
The incident (`plan/feedback/incident-253a2362e906bab7.yaml`, 2026-11-07, one event, `flow
stranded-task`) records W1-T9519 stranded for 570.61 minutes with **no worker failure, interrupted only
by the harness**. That is the class W1-T8240's stranded-task detector exists to raise, and this incident
is covered by that detector's class. It is not a new defect class. The Serve failures fixed by W1-T12023
(a persisted scalar feedback summary must not stop the now view from materializing), W1-T12126 (Serve
reads each other instance's managed repositories from their qualified host source) and W1-T13826 (Serve
reads an instance plan whose other-repository tasks name dependencies that plan does not hold) are
**separate failures**. None of them caused this incident, and none of them fixed it.

## 7C. Design Review (the visual/UX skill)

The one genuinely-MISSING capability: an **Architect-tier skill that validates and improves UI/UX**. It is
the ONLY skill permitted browser egress, and it runs under HARD CONSTRAINTS (from research, non-negotiable):

- **Dedicated sandbox profile.** Runs under its OWN sandbox whose `allowedDomains` EXPLICITLY allowlists the
  browser/target domains it needs; every NORMAL worker keeps the locked list (github.com / npm only).
  Browser egress is a per-skill grant, never global (§5B). Playwright needs a real browser with network
  egress, so this profile — and only this profile — widens the allowlist [research].
- **Accessibility-tree first; screenshots on demand.** Uses Playwright MCP **ACCESSIBILITY-TREE snapshots**
  (2–5 KB structured YAML) for structure/assertions — **10–100× cheaper** than screenshots (500 KB–2 MB
  images) [research]. SCREENSHOTS only for artifacts a HUMAN must eyeball, and gated (they blow up token
  usage — request "only when necessary"). MCP is the SANDBOXED-client path; the Playwright CLI's compact
  YAML snapshots would be cheaper still but REQUIRE shell access, so MCP is chosen.
- **`browser_run_code_unsafe` is HARD-DENIED.** It runs arbitrary JS in the Playwright server —
  **RCE-equivalent, "only for trusted MCP clients,"** and a bypass-mode worker is not that [research].
- **Capabilities:** run Playwright E2E / visual flows, capture screenshots as PR artifacts, audit against
  WCAG/a11y + responsive breakpoints, research reference designs (WebSearch), and act as an expert UI/UX
  reviewer proposing concrete diffs. **Output:** a design-review report + screenshots ON THE PR; it
  PROPOSES, the gate DECIDES.
- **Human-eye verdicts route to `verify: human`** — the games' draft → playtest → ready flow: anything that
  needs a human to LOOK is not auto-verifiable. (W3-T7.)

## 8. Security posture (consolidated)

Worker credential = fine-grained PAT scoped to the product's repos, via GH_TOKEN env only. No MCP in
workers beyond the allowlisted in-process `knowledge` server (§1 Worker plane). Deny-floor hook always installed (removable, on the owner's head): the repo ships a
**generic floor** (force-push to default branch, `gh auth` mutation, probe path) and appends the
operator's concrete protected-path list from gitignored `local/deny.local` at runtime — instance
specifics never live in the public tree. Hooks <1s. Craig overlay (`local/INSTANCE.md`, untracked):
agent accounts, mini paths, protected list, notifier wiring; other resident automation stays fully
out of Remudero's process tree, plain `claude` CLI auth only. **Per-project secrets (WS-2/3
forward design)**: products under management will need runtime secrets (test API keys, service
tokens) — these live per-project in `local/secrets/<project>.env`, globally denyRead'd, injected by
the control plane ONLY into that project's workers, never cross-project. **Terms note (README)**:
operators run the harness on their own subscription per Anthropic's terms — one operator, one
account, one machine; the harness is a tool for your seat, not a seat-multiplier.

## 8A. Knowledge architecture & context economy

W1-T19 shipped the READ side of the compounding loop, which makes the knowledge ARCHITECTURE
load-bearing. The governing principle [research, Anthropic "Effective context engineering"]: **find the
smallest set of high-signal tokens that maximize the likelihood of the desired outcome** — context is a
precious, finite resource, not a place to dump everything we know. Knowledge is a MEMORY HIERARCHY, not a
file:

- **TIER 0 — ALWAYS-ON, STABLE PREFIX.** The Promptsmith preamble + invariant rules (distrust-the-prompt,
  autonomy clause, the deny-floor facts). **Line-capped (~150)** and it must change RARELY — every edit
  busts the prompt cache for every worker rendered after it (see the ordering rule).
- **TIER 1 — MATCHED INJECTION (deterministic, just-in-time).** Learnings matched by `subsystem:`/`files:`
  tags (`src/lib/learnings.ts`), under the knowledge budget. VOLATILE (the corpus grows every retro) ⇒ it
  goes **LAST** in the prompt, never early.
- **TIER 2 — RETRIEVED, NOT INJECTED.** The plan is ~900 lines and growing; it is **NOT shipped to
  workers**. Inject a **PLAN INDEX** (section headings + one-line summaries + where to grep). Workers have
  grep/glob — this is Claude Code's OWN hybrid model (CLAUDE.md up front + glob/grep for retrieval), which
  "bypasses the issues of stale indexing" [research]. W1-T37 builds it.
- **TIER 3 — RUN-LOCAL, NEVER PERSISTED.** Recon output, transcripts — externalized to the ledger/scratch,
  never promoted into Tier 0/1.

**ORDERING RULE (cache-aware): STABLE FIRST, VOLATILE LAST.** Caches key on EXACT PREFIX BYTES — any edit
early in the context invalidates the cache for everything after it, and cache reads price at ~1/10th of
fresh input [research]. So the stable prefix (Tier 0) leads and the volatile matched-learnings (Tier 1)
trail. This is now **MEASURABLE, not a matter of opinion**: the result envelope already carries
`cache_read_input_tokens` + `cache_creation_input_tokens` (WS-0) — ledger them, and **near-zero cache
reads on the second worker of a run means the ordering is wrong** (W1-T35).

★ THE MEMORY MODEL, NAMED (2026 taxonomy alignment). The Sec 8A tiers ARE the field-standard four memory types [research: coala, agent-memory-survey-2026], which clarifies where each lives and where the gaps are: EPISODIC = the NDJSON ledger + transcript archive (what happened, when, with what verdict); SEMANTIC = LEARNINGS (what is generally true); PROCEDURAL = prompt templates + the Sec 5B skill registry + campaigns (how to do X); WORKING = the run-local Tier-3 context (never persisted). The load-bearing loop the field calls CONSOLIDATION (episodic->semantic — 'without it agents recall but do not LEARN') is Remudero's RETRO, which already enforces the field's key discipline: the WRITE PATH goes THROUGH consolidation, never direct semantic writes from the worker loop (learnings are Architect-gated, rule 15). The gaps this taxonomy exposes are now proposals: measure whether semantic memory helps (P12, the Wipe Test), distill procedural memory from SUCCESS not only failure (P13), detect contradiction on consolidation (P14).

## 8B. Compaction doctrine

Compaction is a **SAFETY NET, never a strategy** — one-concern sessions should END before it matters
(§8A, §9). But it WILL fire (observed mean 19.8 turns, tasks at 36+), and today we do not even MEASURE
it, so a silently-degraded worker is indistinguishable from a good one. Compaction's sharp failure mode
[research]: **a summary that drops a critical fact is worse than no summary, because later steps trust it
and cannot recover what was lost** — a compacted message is removed from the window and recoverable ONLY
if it was STORED. Therefore, tuned for RECALL first, then precision:

- **DETECT + LEDGER every compaction event.** A run that compacted is flagged **QUALITY-SUSPECT** and its
  acceptance proofs are re-verified by the reviewer against REPO STATE (W1-T3F made that possible) — not
  trusted from a possibly-lossy REPORT (W1-T36).
- **ANCHORED SUMMARIZATION.** The task goal, acceptance criteria, and hard constraints are re-injected
  **VERBATIM** after any compaction — never handed to a summarizer, never paraphrased.
- **WRITE-BEFORE-COMPACT.** Workers externalize durable findings to a worktree scratch file **AS THEY
  GO**, not only in the final REPORT — a fact discovered at turn 5 must survive a compaction at turn 30.

## 9. Resource doctrine — mounts, windows & context

**Mounts — model selection is the remudero's core act.** `.remudero/mounts.yaml` is a
DETERMINISTIC policy table (no per-call LLM judgment): keyed by (task_type × risk × operator
thinking level) → {model, effort/thinking budget, max_turns, context_budget}. Operator params
(`subscription`, `thinking_default`, `metering: shared_pool|programmatic_credit|api_key` —
regime-proof; the June-15 walkback proved metering volatility — quiet-hours, permission profile,
notifier) are
**per-instance config, gathered by the first-run setup** — `rmd init` wizard v0, dashboard
Settings pane later — never plan constants. **Tier auto-discovery ladder (detect → confirm, never
silent)**: (1) parse headless `/status`–`/usage` output if machine-readable; (2) local account
metadata the CLI exposes, if any (spike-probed, not assumed); (3) **passive inference by the
HeadroomTracker** — observed limit magnitudes and the presence of dual weekly caps distinguish
tiers over time; (4) wizard asks, pre-filled with the best guess. Whatever is detected, the wizard
shows it for confirmation. Craig instance: `max20x`, `thinking_default: medium` (G-12/G-13).
Defaults encode the official guidance: **Sonnet default for execution; Opus on the bookends**
(Architect planning, DIAGNOSE workers, high-risk reviews); **Haiku for mechanical/high-volume**
(classification, doc-sync, campaign chores). Model-aware strike ladder: routine retries do NOT
auto-upgrade; **diagnose steps UP** — intelligence is spent where evidence-gathering pays.
Per-repo priors live in principles.yaml (a gnarly C# repo can default Sonnet-high-thinking; a docs
repo, Haiku).

**The Tier Invariant (G-17, Craig directive)**: the main agent ALWAYS rides a higher-thinking
mount than the coding agents — it reasons through the plan and orchestrates, so
`architect.tier > max(worker.tier)` and `architect.effort ≥ thinking_default` (floor: high for
plan authorship). This is a **config-validation rule, deterministically enforced**: a mounts.yaml
that violates it is rejected at load, and flywheel-proposed downgrades may lower workers freely but
can NEVER lower the Architect to or below the worker ceiling. The invariant is RELATIVE, not
absolute — an economy install may run Haiku workers under a Sonnet Architect and still comply; the
model-tier ordering table is config-maintained since the lineup shifts. **Amended 2026-09-24
(operator ruling, DECISIONS.md):** a risk:high or `design`-class worker route may ride the frontier
as a PEER of the Architect and judge, never above; implement starts on Opus only for design work and
risk:high work declaring `band_meaning: blast-radius`, all else stays mid-tier; frontier runs only on a subscription.

**Routing is knowledge — golden-calibrated.** mounts.yaml changes ship as PRs behind the golden
suite like every other knowledge change. The flywheel proposes DOWNGRADES when a cheaper mount
passes a task-type's goldens above threshold, and UPGRADES when strike-rate correlates with mount —
the harness learns which horse each job actually needs, with pre-merge proof it still clears the
jumps.

**Two providers, one router (W1-T2572-77, 2026-09-01).** Codex/OpenAI arriving as a second worker
provider breaks three assumptions this section still encodes. (a) `tiers:` is a Claude-only ladder and
`enforceTierInvariant` compares `m.tiers[mount.model]` against it, so a second vendor's models are not
merely unranked but UNCOMPARABLE — the Tier Invariant, a safety rule, cannot be evaluated across
providers at all. (b) The crossing itself is `codexTierForRequestedModel`, a substring match on the
Claude model name (`haiku`->economy, `opus`->frontier, else balanced) living in CODE, which contradicts
mounts.yaml's own "routing is a DATA edit" rule and DISCARDS `effort` entirely, so `sonnet/high` and
`sonnet/medium` are the same Codex request. (c) `run.start` logs the requested ALIAS and nothing logs
what actually served, which is survivable while one provider resolves aliases predictably and is not
once `selectCodexModel` picks from an account-visible list. The remedy is a provider-neutral CAPABILITY
ladder expressed as data, with each vendor's models mapping into it — the Tier Invariant then compares
capability RANK and stays enforceable, and a new model is a config edit.

**The flywheel's missing leg is VARIATION, not telemetry.** `run.start` already carries the full routing
key and W1-T2560's census already reports outcome-split cost per SETTLED task. But a static table means
every run of a (type x risk x class) cell rode the SAME mount, so no corpus however large supports a
counterfactual. Provider selection supplies the variation for free: `selectWorkerProvider` chooses on
WINDOW STATE, not on the task, so assignment is plausibly exogenous to difficulty — a natural experiment
WITHIN a cell. Across cells it is not (high risk rides higher mounts by policy), so a per-model aggregate
that does not match on (type, risk, class) measures difficulty and reports it as model. Recommendations
are PROPOSALS through the existing `classifyProposal`/`rmd approve` path, never live mutations, and
refuse below a declared minimum sample. NOTE the standing dependency: §9's pre-merge proof is the golden
suite, and W1-T2689 wired BOTH the runner (`harnessRunnerOver`) and a production caller
(`rmd replay-goldens --confirm-spend --ledger <path>`) — but a replay RESULT is still not an input to
`recommendMounts` and nothing on that path dispatches one, so a routing proposal's evidence remains
observational and the ratifying human is the gate until that changes. The conclusion is unchanged; only
its reason moved, and #4270 retired that clause from `OBSERVATIONAL_EVIDENCE_NOTICE`, which had been
quoting THIS paragraph into every proposal a human ratifies.

**Fleet-scale learning is PARTIAL POOLING, and both naive forms are harmful** — a global average lets the
busiest repo govern every other, per-repo isolation throws the fleet's knowledge away at every
onboarding. A cell's estimate for a repo is the pooled estimate shrunk toward that repo's own evidence in
proportion to how much of it exists: at n=0 it inherits the fleet prior (cheap onboarding), and it
migrates to local behaviour as local runs accumulate. An operator prior declared in `principles.yaml`
DOMINATES a learned one rather than averaging with it.

**And the objective is WINDOW SHARE, not the notional dollar.** Optimising `cost_usd` optimises a number
this section already calls notional; the resource that runs out is the window, and with two subscriptions
there are two independent ones. #3486 is the measured case: lanes were cut 3 -> 2 on `daemon.headroom`
evidence (a five-hour window consumed in ~83 minutes) while no cost-shaped signal argued anything.
Dollars stay what §9 says they are — the runaway tripwire, and the right objective under
`billing_mode == api`, where they are real and windows are not the constraint.

**Cost semantics (CORRECTED by WS-0)**: on subscription, `total_cost_usd` is NOTIONAL — it is the
API-equivalent price, not billed spend. It is therefore used for exactly two things: the
runaway-anomaly tripwire, and metering when `billing_mode == api`. **Subscription window tracking
parses `/usage`** (confirmed machine-readable headless).

**A per-task dollar cap is a BUG DETECTOR, not a budget.** `budget_usd` (and the per-spawn
`maxBudgetUsd` it feeds) exists to catch a worker in a LOOP, not to ration honest work. Setting it near
a task's expected cost converts a tripwire into a WORK LIMIT and destroys honest work — **observed twice:
`maxTurns` (18 vs. ~36 needed, PR #8) and `budget_usd` (W1-T3 killed `blocked_budget` at $3.57/36 turns
against a GUESSED $4 cap while still working)**. Same bug, one field over. So: caps sit an ORDER OF
MAGNITUDE above any observed cost (default $100), a SOFT threshold (default $25, config-tunable) only
LEDGERS A WARNING and continues — anomalies VISIBLE without being FATAL — and `blocked_budget` now means
"this worker is almost certainly looping," which is what a tripwire should mean. Window pressure (the
real limit) is the HeadroomTracker's job (W1-T4), never a per-task dollar cap. Do not lower these caps to
"save money": on subscription the dollars are notional, so you would kill good work and save nothing.
`max_turns` is now re-based to the SAME tripwire semantics as `budget_usd` — a flat 400 in EVERY ROW of
`.remudero/mounts.yaml`, an order of magnitude above the calibration mean (~45–55 turns; honest merges at
58–69) after run `W1-T54b-1784149952116` walled at 81/80 mid-live-campaign — and this is P7-consistent:
nothing is raised to mask over-scoping, because task SIZING is enforced pre-dispatch by the W1-T20c linter
(the sizer is the linter), not by a low turn cap. **★ HONEST LIMIT (R4/P10, closed by W1-T63) — "flat 400"
governs MOUNT-GOVERNED phases only, and that is NOT every worker.** MOUNT-GOVERNED phases resolve
`{model, effort, max_turns, context_budget}` from `.remudero/mounts.yaml` via `resolveMount(task_type, risk)`
— never a hardcoded literal: `implement` (`run-task.ts` initial + DECISION_REQUEST-resume spawns) and, as of
W1-T63, `reviewer` (the fresh advisory reviewer `runReview()` spawns for the review gate on ANY task's PR)
and the `fix`/`diagnose` routes (`diagnose` also serves a plan task whose own type is `diagnose`; `fix` is
reserved for classify.ts's `runDiagnoseThenRetry`, W1-T7 — designed but not yet wired to a live spawn, so it
has nothing to key off TODAY, but the row exists so wiring it can never reintroduce an undeclared literal).
DELIBERATELY-BOUNDED phases are a literal outside mounts.yaml's reach BY DESIGN, and each is NAMED in its own
comment: recon's `maxTurns: 8` (`run-task.ts:958` — read-only + tightly scoped) and the containment probe's
`maxTurns: 6` (`containment.ts:122` — a once-per-run preflight, not task work). Before W1-T63 the fresh
reviewer spawn was a THIRD, UNDECLARED kind — a hardcoded 12-turn cap with no model/effort override at all —
and mounts.yaml had no `reviewer` row to key off even if it had asked; three of R4's ten runs walled
`error_max_turns` on it, so `remudero-review` silently fell to its mechanical floor on every substantive code
PR (P10-a). `review.posted` now also carries `reviewer_outcome` (the reviewer's terminal subtype, or
`not_attempted`/`spawn_error`), surfaced in the ledger and the console summary, so a floor-only PASS is
LEGIBLE and never byte-identical to a review the reviewer actually completed. The retro command's Architect
spawn (`run-task.ts:1564`, `maxTurns: 40`) is a SEPARATE bookend case — it rides the Architect mount
directly (`model: arch`), not a worker route — and is out of this paragraph's scope.

**Windows — the HeadroomTracker (rung 1 CONFIRMED).** Models both clocks: the 5-hour rolling window and the weekly
caps (including Max's dual weekly limits — all-models and Sonnet-only — with separate resets).
PRIMARY: parse `claude -p "/usage"` — session % + dual weekly windows + reset timestamps, all
machine-readable (WS-0 proven). Parse the weekly label as data (it names a MODEL; the lineup shifts).
Secondary: passive limit-hit parsing; `~/.claude.json` keys for tier inference (rung 2).
`/status` is unavailable headless — do not build on it. Scheduler behaviors it drives: **quiet-hours is now an OPTIONAL wizard toggle, default OFF**
(Craig, Q1/G-14: he expects to work mostly THROUGH the fleet, so interactive contention is managed
live via the control panel's Pause, not a schedule); **throttle → cheap-groom** (approaching a cap,
the fleet does NOT idle — it drains Haiku-class chores: doc-sync, triage, campaign recon);
**burst-at-reset** (queue depth + imminent window reset ⇒ heavy work scheduled to the reset);
weekly-aware pacing (Opus-hungry campaigns early in a weekly window get budgeted so Friday isn't
starved). Runaway tripwire, per-task attempt caps, and the OSS daily-cap default all stand.

**Env sanitization — the billing boundary (FIELD FINDING 1).** Worker environments are
**constructed, never inherited**: the control plane builds each child env from an explicit
allowlist (PATH, HOME, TMPDIR, GH_TOKEN, project vars) and **strips all ANTHROPIC_\* variables** so
Claude Code falls back to the operator's subscription OAuth. The API key is injected ONLY when the
overflow valve is deliberately engaged. `billing_mode` is therefore a decision the harness makes
and records, never an accident it inherits — and the daemon asserts at startup that its own env is
clean (a `launchctl setenv` key would otherwise leak in). **Conditional cap guard**: `no dollar
cap` (G-3) is VALID ONLY while `billing_mode == subscription`; any run in `api` mode is hard-capped
by the daily cap regardless of operator settings. Config validation rejects
`overflow: api_key` + `daily_cap: none`.

**Overflow valve** (operator opt-in): `overflow: none|api_key` — when subscription windows are
exhausted and priority ≥ threshold tasks are queued, those runs route via ANTHROPIC_API_KEY at
metered rates while cheap work waits for reset. Every ledger line carries `billing_mode`.

**Context doctrine — architecture first, compaction as safety net.** The harness's primary context
strategy is structural: fresh, scoped, one-concern sessions with all durable state external in
git + ledger — sessions should END before compaction matters; auto-compaction (with CLAUDE.md
re-read) is the net, not the plan. Promptsmith style rules, enforced in templates: reference bare
paths, never @-injection (which pulls the whole file + its CLAUDE.md tree); batch related
instructions into one turn; recon-before-implement stands in for plan-mode. **Context telemetry**:
per-turn token usage from stream-json lands in the ledger → a **context-budget ratchet** per task
template (breach files an improvement task; the 200K 2×-billing cliff is a hard ceiling). Exact
resource knobs on the installed version — effort levels, thinking toggles/budgets, max_turns,
auto-compact settings — are spike step-5 probe targets (v4.1), recorded as ground truth in
FINDINGS, never assumed from docs-of-the-week. NDJSON ledger meters everything regardless of
billing mode: spawn/end, model, effort, tokens, total_cost_usd, billing_mode, verdicts, decisions —
**including brain-plane calls** (Architect/Promptsmith invocations log purpose, model, tokens,
cost as first-class ledger citizens; the orchestrator's own spend is never invisible).
Craig instance (G-3): no daily dollar cap — pace to Max limits via the tracker.

## Self-improvement: flywheel, retros, knowledge & the commons

The mechanism behind L3, the answer to "verdicting is where this succeeds or dies," and — per
Craig's directive — the thing that makes every project on this harness self-improving, with a path
to a shared brain across all of them:

> **The human-feedback loop and the autonomy dial (oper#warp-podcast-2026-08-11, re-aimed at the
> console by oper#github-touchpoints-2026-08-12 — minimise human time in GitHub; the harness is
> the product).** Two practices adopted from Warp's published factory discipline, both rmd-native
> rather than imitative: the harness's five human-feedback capture surfaces (reframes, one-tap
> verdicts, rejection reasons, question answers, operator notes) gain a weekly SYNTHESIS that
> proposes one artifact diff per cycle THROUGH THE INBOX — ratified in-console, the plan PR
> opened and auto-merged by the harness as transport (W1-T436 — the intake pump beside
> W1-T418's efficacy meter); console-captured verdicts with steering notes become fix-rung
> evidence, wiring W1-T141's unused route and W1-T78's producer-less re-arm with no GitHub read
> (W1-T435); and autonomy becomes a MEASURED dial: the zero-touch merge rate and its cost, split
> by verdict class so the ratchet moves where proofs are strong first (W1-T437, beside
> W1-T424's correctness join). The operator turns every dial; the harness only reports it (P48).

- **Flywheel analyzer** (nightly, Haiku/Sonnet): reads the run ledger + task transcripts, mines for
  patterns — repeated transient causes, prompts that needed fix rounds, gates that never fire,
  reviewer misses (merged PRs later reverted/re-fixed) — and files evidence-cited improvement tasks
  into Remudero's own tasks.yaml. Same shape as the ClawApp SRE flywheel (analyze-diagnostics →
  suggestions inbox), pointed at the harness itself. Suppression rules from day one (stale-error
  maps, fingerprint reuse guards — the analyze-diagnostics lessons apply verbatim).
- **LEARNINGS.md per target repo**: diagnose workers and reviewers append durable lessons in place
  ("App Insights pinned 2.22.0 — 3.1.2 crashed startup"-class facts). The Promptsmith injects
  matching entries into prompts as first-class provenance sources (`[src: learnings#…]`). This is
  "the repo remembers its outages in place," made machine-readable.
- **Transcript archive + predecessor query**: every worker session transcript is archived per task;
  fix/diagnose workers may read their predecessors' transcripts before acting (Gas Town's "seance"
  pattern, done as plain files — no daemon mysticism required).
- **Golden-task eval suite**: a set of canned tasks on the sandbox repo with known-good outcomes
  (including planted violations: TDD skip, scope creep, test theater, provenance-free prompt).
  CI runs the proto-runner/daemon against them on every Remudero PR; measures loop completion,
  verdict accuracy (planted violations caught?), cost per task. Regressions in the harness's
  judgment become red CI, not vibes. This is mutation-testing discipline applied to the orchestrator.
- **Verdict calibration**: reviewer verdicts log confidence + rubric scores; a periodic job compares
  them against post-merge reality (revert rate, follow-up-fix rate within N days) and files tuning
  tasks when calibration drifts.

**Retro ceremony (scheduled, not just reactive)**: at every workstream close + a weekly patrol,
the Architect runs a structured retro over the ledger, transcripts, DECISIONS, questions/answers,
and verdict-calibration data. Outputs are always artifacts, never vibes: LEARNINGS.md updates,
**CLAUDE.md / agents-file / prompt-template diffs as PRs**, principles-profile tuning proposals,
new golden tasks minted from real failures, and campaign proposals (§3A) when a finding spans
repos. Retros must also DELETE — compression is a deliverable, not just accretion.

**RATIFY-OR-KILL (standing duty, from P8):** every retro RE-GRADES every open proposal to exactly one of
**ratified** (minted as a tasks.yaml task — cite the id) | **re-ranked** (still open, priority restated
against new data) | **retired** (superseded/deleted, with the reason). The status is written INTO the
proposals section, so the list can never become a graveyard. **An unranked proposal that survives TWO
retros is itself a plan-health flag** (a W1-T20d input) — an unratified proposal is not neutral backlog,
it decays, and the failure it predicted recurs (P3→P8: `blocked_review` fired again a full retro after
P3 proposed a guard for it).

**HARNESS-COMPRESSION (a required retro item):** *"Which guards are now unnecessary? Which prompts are
over-prescriptive?"* Harnesses encode assumptions about what Claude cannot do on its own, and **those
assumptions go stale as models improve** [research] — a guard that was load-bearing at one model version
can become dead weight (or an active constraint) at the next. So a retro that only ADDS guards is failing
the same bar as a retro that only ADDS docs: it must also question and retire the harness's own scaffolding,
not just the plan's prose. Retire behind the golden suite (a removed guard that regresses a planted-violation
catch goes red before it merges), same RSI-safety rule as any other self-modification.

**Knowledge system (the RSI-safety rule)**: knowledge and prompt changes ARE CODE. Every CLAUDE.md,
agents-file, prompt-template, and principles edit ships as a PR, git-versioned (rollback = revert),
and **gated behind the golden-task suite** — a prompt change that regresses a planted-violation
catch or loop completion goes red before it can poison the fleet. This is the piece most
self-improving setups skip: without versioning + pre-merge signal, a bad self-modification has no
recovery path and no alarm. Budgets enforce "short and alive": CLAUDE.md line cap (default ~150,
gated), LEARNINGS entries carry provenance + last-cited date and get compressed/pruned on retro
(the analyze-diagnostics pruning discipline, applied to knowledge). Injection stays
provenance-clean: `[src: learnings#… | claude-md#… | commons#…]`.

**The Commons (universal brain — WS-11)**: a layered knowledge hierarchy the Promptsmith reads
nearest-first: **project** (LEARNINGS.md, CLAUDE.md) → **org brain** (operator's private
cross-project store) → **commons** (public remudero-commons repo shipped with the harness).
A DISTILL pass classifies retro learnings: project-private stays put; **universal candidates**
(tech facts, platform gotchas, pattern fixes — "App Insights 3.1.2 crashes isolated workers"-class)
are proposed upward as **skill-shaped packages** via human-gated PRs — never telemetry, never
auto-upload; the operator reviews every outbound distillation. Contribution to the public commons
is the community mechanism; **hosted org-brain sync** joins the Pro candidate list (§6/D-8).

Prior-art note: this is "compounding engineering" made governable — the ecosystem pattern (codify
decisions into CLAUDE.md/AGENTS.md so each unit of work makes the next easier; skills as
cross-project procedural memory) plus the two pieces the ecosystem's own literature says are
usually missing: versioned rollback and pre-merge evaluation of self-modifications. External-ledger
task tracking for long-running agents remains the documented direction (Anthropic Nov-2025;
Beads 23k★). Remudero's bet is unchanged and now closed-loop: **small worker counts, hard verdicts,
plan-first — and a harness that provably gets better at its own job.**

---

## 10. Workstreams

**WS-0 — Spike — ✅ SHIPPED & MERGED** (PR #1; see SHIPPED log). Ground truth in FIELD FINDING 10;
`src/lib/` kept spike-free ⇒ WS-1 lifted it directly.

**WS-1 — Proto-runner → daemon — ✅ SHIPPED & COMPLETE 2026-07-15.** G-2 held: WS-1 built itself THROUGH
the proto-runner, daemonization last. Acceptance MET far past the "≥6 tasks merged via `rmd run-task`"
bar. Inventory, the two honest deltas and the WS-7 residue are stated ONCE in NET STATE. The scoped
remainder is EMPTY; only §5C's linter CODE (W1-T20c) is still queued. *(R14: the paragraph explaining
which lists R12/R13 deleted here is itself deleted — a deletion does not need a standing memorial.)*

**WS-2 — Flow & quality**: reviewer worker + rubric; provenance linter hardened; **merge serialization
per repo** (Bors-style: never two auto-merges racing one main); **task heartbeats + stall detection**
(no ledger output in N min ⇒ classify hung, kill, transient-retry); stuck-PR shepherd
(absorbs/retires pr-pipeline.sh); rate-limit-aware dispatch governor; scope guard (diff/files budget);
first fleet-repo target (wild-trails backlog). Acceptance: two tasks run concurrently, one induced
conflict auto-resolves, one induced hang is detected and recycled; proof = ledger timeline.
*(The N-worktrees/isolated-HOMES design paragraph SHIPPED as P19 — W1-T170/#888, T171/#890,
T172/#896 — and was deleted here by R13.)*

★ PARALLELISM GRANULARITY (grounded — 2026 field consensus + arxiv, Architect 2026-07-16; **kept
because P19 CLOSED on it and rung 2 is banked against it**): parallelize INDEPENDENT TASKS (the DAG),
NEVER one task's implementation across sub-agents. Worktrees solve FILE collisions, not
DEPENDENCY/SEMANTIC ones — those surface only AT INTEGRATION — so what makes parallelism safe is
HIERARCHICAL TASK DECOMPOSITION (our `depends_on` DAG): independent nodes run concurrent, dependent
ones SEQUENCE. Intra-task sub-agents are acceptable ONLY for read-heavy recon (additive outputs),
never for splitting an implementation.

**WS-3 — Principles engine**: principles.yaml loader; TDD Guard integration + red→green REPORT
proof; coverage ratchet + jscpd + dependency-cruiser CI templates; auto-filed refactor tasks;
reviewer rubric wired to profile. Acceptance: a `tdd: strict` task is BLOCKED when implementation
precedes a failing test (planted violation), passes when honest; proof = hook denial + green run.

**WS-4 — OSS packaging**: rename executed (D-1); Apache-2.0; `npx remudero init`; adapters; permission
profiles with `standard` default; README + security disclosure + quickstart (<5 min to first looped
PR on a toy repo); CI templates published. **Setup Agent (Q3/G-16)**: an agentic onboarding session
that interviews the operator, **counsels public-vs-private without deciding it** (G-1 was Craig's
answer, never the shipped default), then executes setup via sub-agents — org-aware repo creation
through gh (explicitly setting allow_auto_merge, delete_branch_on_merge, secret scanning + push
protection: **fresh-repo defaults break agent pipelines, FIELD FINDING 8**), plan-repo scaffold, CI
templates, hooks/settings, first golden run; PAT minting stays MANUAL with guided deep-links.
**The website is its OWN workstream, WS-12** (D-5) and must not couple to the daemon's CI; its
quickstart is still the WS-4 acceptance bar.

**WS-5 — UI**: v0 live board (SSE); v1 in-UI editing + agent proposals as PRs. Port audited (18793
taken on Craig's mini). Acceptance v0: watching a live run shows state flips within 2s of ledger
writes; proof = timestamp diff.

**WS-6 — Collaboration**: remudero-mcp server + scoped tokens; claude.ai custom-connector runbook;
CRDT co-editing spike (D-3 gate). Acceptance: an external Claude session reads the plan and files a
proposal PR through the connector; proof = PR authored via MCP path.

**WS-7 — Hardening**: chaos drills (kill worker mid-run, daemon restart mid-loop, network flap,
**reboot-resilience: does the LaunchAgent load and OAuth still authenticate after a cold boot with
no console login? — FIELD FINDING 4 residual**);
explicit supervision chain (launchd restarts daemon → daemon supervises workers via heartbeats →
freshness sentinel watches the daemon — who-watches-whom is documented, no unwatched layer);
worktree/disk GC watchdog; restart-recovery test is a required CI job; **nightly $ROOT/state
backup** (ledger + calibration data are irreplaceable history; git+GitHub already cover the rest)
with a **documented + drilled restore** (fresh machine → clone + rmd init + restore = fleet back);
**Claude Code CLI version is pinned config, not ambient** — a release watcher files platform-bump
tasks, and version bumps ship behind the golden suite like any other change (the platform itself is
a gated dependency; every knob we probed varies by version). Acceptance: daemon killed mid-task
recovers to correct state from git+GitHub alone; restore drill executed once from backup.

**WS-8 — Flywheel, retros & evals**: golden-task suite in CI from the proto-runner era onward.
**★ GOLDENS SPLIT BY EXECUTION SURFACE (rule-20 sweep):** CI-RUN goldens are FIXTURE-only (no LLM, no
subscription OAuth — GitHub Actions has none, and a self-hosted runner on a PUBLIC repo is a security
anti-pattern); anything needing a REAL worker/daemon run is a DAEMON-RUN LIVE golden, executed by the
self-hosting daemon on a SCHEDULE (its own Max-subscription host) which posts a commit STATUS via `gh`
back to the PR/commit. The CI job never spawns a worker; the daemon is the only thing that holds the
billing boundary. This split governs every golden below.
(The suite grows with each workstream, and with every real failure minted into a golden); nightly flywheel
analyzer + suppression rules; **retro ceremony** (workstream-close + weekly patrol) producing
LEARNINGS updates AND agents-file/prompt-template PRs; **knowledge budgets gate** (CLAUDE.md line
cap ~150 default, LEARNINGS provenance + last-cited pruning); **prompt/knowledge-changes-behind-
goldens** enforced in CI; LEARNINGS.md pipeline + Promptsmith injection; transcript archive +
predecessor query; verdict-calibration job **+ mount-routing calibration** (golden-backed
downgrade/upgrade proposals for mounts.yaml, filed as retro PRs); DISTILL classifier stub. Acceptance: planted TDD-skip
golden caught in CI; seeded ledger pattern → exactly one evidence-cited improvement task (no dupes
on rerun); ★ a deliberately-degraded prompt-template PR goes RED on the golden suite before merge;
one retro produces a net-negative diff somewhere (compression proven); proofs = CI runs + diffs.

**WS-9 — Mobile**: RESHAPED — mobile is now **shell 2 of the one-web-app control panel** (§7), delivered
as the Tauri iOS spike **W3-T4** over the generated api-client (§7A), NOT a separate client. Baseline
regardless of shell: responsive dashboard verified on phone over tailnet (M0, shell 0); **push is an
adapter concern, not an app concern** (GitHub-mobile today; no shell needs remote push to ship);
remote STOP + escalation-answer + quiet-hours toggle land as W3-T5. Expo is the documented iOS fallback
with a named trigger (§7). Acceptance: from a phone off the home network (tailnet up), answer one
escalation and STOP one running loop; proof = ledger entries originating from the client's bearer token.

**WS-10 — Campaigns**: campaign spec loader + Architect instantiation; v1 catalog (§3A); baseline
capture from ledger/CI; standing/scheduled/retro-filed triggers wired to idle-groom + quiet-hours.
Acceptance: a coverage-raise campaign across remudero + remudero-sandbox lands per-repo PRs whose
merged deltas meet the formula; proof = baseline-vs-after ledger lines + merged PRs.

**WS-11 — The Commons (universal brain)**: knowledge-hierarchy loader (project → org → commons,
nearest wins, provenance-tagged injection); DISTILL flow with human-gated outbound PRs to the
public remudero-commons repo; skills-shaped packaging. Acceptance: a universal learning distilled
from remudero's own retros lands in commons via a reviewed PR and is cited by a worker prompt in a
second project; proof = provenance chain across two ledgers.

**WS-12 — Website** (repo `remudero-site`, SEPARATE from core — D-5): **Astro Starlight on Vercel**
(fleet pattern). It **PUBLISHES the repo's CANONICAL docs, never a second copy** (§12A "one source, three
surfaces"): the **GENERATED CLI reference** (Tier A, from the command registry — W1-T48) · the
**GENERATED API reference** (from the §7A OpenAPI surface) · the **rendered Tier-B guides** (concept,
architecture, operator, troubleshooting, security/limitations) · **LEARNINGS.md as a public artifact**
(nobody else ships the receipts — the differentiator) · landing (the anti-slop thesis) · **<5-min
quickstart** · CONTRIBUTING / GOVERNANCE / TRADEMARK. **Nothing on the site is authored twice** — a
hand-edit to a generated page is rejected by the drift gate (W1-T49). Repo creation is MANUAL (credentials
never agent-handled); post-L2 the site's content maintenance becomes a **harness-run task** (the site is
dogfood too — W12-T1). Acceptance: the site builds and deploys, and its quickstart takes a clean machine to
a first auto-merged PR; proof = deploy URL + the quickstart transcript.

**Client workstream (W3 — the API contract + the three shells)**: `packages/api-client` is generated from
the daemon surface (§7A) and **BLOCKS every client** (W3-T1); the dashboard (shell 0, W3-T2), Tauri macOS
(shell 1, W3-T3), Tauri iOS spike (shell 2, W3-T4), and human-in-the-loop panel actions (W3-T5) all
consume ONLY the api-client. Nothing client-side starts before the contract lands.

Dependencies: WS-0 → WS-1 → {WS-2, WS-3} → WS-4 → WS-5 → WS-6; WS-7 threads from WS-1 onward;
WS-8 seeds at WS-0 (goldens), retro ceremony activates at WS-1, completes after WS-2; **W3 (clients)
gate on W3-T1 (the api-client contract) → W3-T2 → {W3-T3 → W3-T4, W3-T5}**; WS-9 M1 lands free with
WS-1, M0 with WS-5a/W3-T2, mobile shell = W3-T4; WS-10 after {WS-2, WS-8 baselines}; WS-11 after WS-4 +
a second project on the harness; **WS-12 (site) is independent — separate repo, separate cadence**.

## 11. Open decisions

- **D-1 Name — CLOSED 2026-07-14: Remudero (domains purchased)**. Alias `rmd`; binary `remudero` with
  `rmd` symlink. Only the REUSABLE method survives (saga deleted by R12, rationale deleted by R14 —
  a closed decision does not need its deletion justified twice): **container DNS screening across
  .dev/.io/.com/.sh, .com-NXDOMAIN demoted to a weak signal, finalists restricted to zero-footprint
  compounds** (0 GitHub repos, no registry packages, no web presence).
- **D-2 License — RESOLVED**: Apache-2.0 (patent grant; ships in PR #1). Veto window: before the
  spike PR merges.
- **D-3 Plan co-editing tech**: CRDT (Yjs) vs PR-proposals-only. Defer until v1 UI is lived-in (rec).
- **D-4 OSS default permission profile**: `standard` (rec). Craig's instance: `yolo`.
- **D-5 Repo shape — RESOLVED 2026-07-14: MONOREPO for everything that consumes the daemon API;
  separate repos for everything that does not.** **Repo shape follows CONTRACT COUPLING — nothing else
  decides it.** The monorepo `remudero` (npm workspaces) holds: the **daemon** · **CLI** · **MCP** ·
  **`packages/api-client`** (the generated contract, §7A) · **`apps/dashboard`** (web) ·
  **`apps/desktop`** (Tauri macOS shell) · **`apps/mobile`** (Tauri iOS shell). THE ARGUMENT, in one
  line: all consume the SAME daemon API contract, so a breaking change **fails CI across ALL consumers
  atomically, in one PR**; split repos make that drift silent until runtime. **SEPARATE, deliberately**
  (no contract coupling): **`remudero-site`** (WS-12) · **`remudero-commons`** (WS-11) ·
  **`remudero-pro`** (§6A — never mixed with core). See §7A and §7.
- **D-9 CLA vs DCO — RESOLVED: DCO**, one-way door closed knowingly (§6A). Reversal requires a CLA
  from day one; retrofitting is impossible. Revisit ONLY if the project's purpose changes materially.
- **D-8 Monetization**: open-core per §6 stance (rec); shape/pricing decided post-WS-6 traction,
  never earlier — premature paywalling kills the community the differentiation depends on.

- **D-10 Mutation gate — does it earn its scope? — OPEN; R123 reads 26 recorded runs and 0 escapes.** The rung prints 26 recorded runs, 7,904 killed / 1,014 survived, and no `mutation-ratchet` FAILURE conclusion on any PR. R120–R122 read 28 / 8,490 / 1,098 for three cycles, so a "lifetime" series that falls is a windowed read (P73). With no positive control, 0 escapes is not yet evidence that the gate catches one. R103's four FAILURE conclusions on #5347 and R104's artifact reading remain historical, with no corpus bridge to this series. Proposed repair through P73/P54: prove a seeded FAILURE is readable and publish deduplicated artifact/PR identities, time bounds and exclusions before scoring gate value. Justify the gate with reconciled caught-escape evidence or propose W1-T133's nightly full-scope alternative through review, retaining the fast diff-only PR check.

- **D-11 Instance topology — CELLS: one rmd instance per codebase; nothing mutable shared between
  cells — RATIFIED 2026-09-02 by the operator.** Promoted from the Banked queue's
  "Load/scale story: multiple products, one daemon vs. daemon-per-product" by the operator's
  architecture brief (oper#architecture-2026-08-11: same container or one per codebase, and
  remudero.com as the login-and-control surface). **THE RECOMMENDATION: daemon-per-product, where
  an instance (cell) = one codebase + its own config root** — own ledger, governor, budget, drain
  lock, inflight/KICK markers, worktree pool, clones, console port; on the mini, a cell is a
  sibling config root + launchd label set; on Linux/cloud, a cell is one container of the shipped
  worker image (`deploy/Dockerfile` + `verify-image.sh`, landed untasked via #1474/#1480 — this
  entry is their first plan anchor). **THE EVIDENCE IS THREE-WAY CONVERGENT**: (a) two measured
  outages from ONE shared mutable tree — 2026-07-29 and 2026-08-11, both the shared
  `node_modules` emptied through a worktree symlink (now refused in code, `SymlinkInstallRefusal`);
  (b) the code inventory — every task-id-keyed decision read on instance-global state is
  repo-blind (W1-T429), the clone keying is owner-less (W1-T403), the ceiling multiplies by N
  (W1-T408); (c) the 2025–2026 industry convergence: ephemeral single-tenant isolation units,
  with every documented incident class (cache poisoning, runner backdooring, socket escape) a
  shared-mutable-state failure. **THE 2026-07-21 TWO-DISPATCHER REJECTION IS ANSWERED, NOT
  OVERRIDDEN**: that rejection was two UN-governed dispatchers on ONE repo's plan; cells are one
  governed dispatcher per plan, sharing neither plan, ledger, nor locks — and the N=1 parallelism
  obstacles apply WITHIN a cell, unchanged. **remudero.com IS TIER 2 MADE CONCRETE, NOT A NEW
  INVENTION**: accounts exist at the relay only; the instance dials OUT (the GitHub-runner /
  Outposts / Coder shape — enrollment token, no inbound ports); the relay stays a transparent
  proxy over the §7A console contract, scope granted by the identity seam; portfolio-across-cells
  is the §6 Pro "multi-project portfolio views" candidate; core stays fully self-hosted per §6A.
  Knowledge does NOT fragment across cells: same-machine cells share the org-brain homes by
  explicit path (W1-T432); cross-machine/cross-user stays W1-T425's redacted hash-pinned
  transport (Tier 3). **THE ARC**: W1-T429 (repo-scoped keys) → W1-T430 (identity seam, the §6A
  before-any-Pro-code obligation) → W1-T431 (outbound relay client, loopback-tested) → W1-T432
  (shared knowledge homes) → W1-T433 (wild-trails cell pilot, gated on ratifying THIS entry and
  the operator's WS-2 deferral judgment). Per the P48 norm this WAS a recommendation until
  2026-09-02, when the operator ratified it in session; the arc is now dispatchable and W1-T433's
  pilot is no longer gated on this entry. **RATIFICATION RECORD:** ratified AS WRITTEN — cells,
  accounts at the relay only, the instance dialing OUT, the relay a transparent proxy over the
  §7A console contract — with NO amendment to the recommendation's text; everything above this
  record is preserved verbatim as the reasoning that was ratified, never rewritten after the
  fact. STILL OPEN, and NOT decided by this ratification: D-8's monetization shape, per-account
  resource accounting (which is not merely a pricing question — it is what stops one account's
  drain consuming another's ceiling), and which identity provider W1-T430's seam is pointed at.


## 12. Standing rules

1. PROVENANCE OR IT DOESN'T GO IN A PROMPT.
2. Trust, scheduling, strikes, budgets = deterministic predicates. Never LLM decisions.
3. One concern per PR. Branch from latest origin/main. Isolated worktrees.
3B. **The merge gate is a GitHub-enforced CONTRACT (required status checks), never a runner-side
   decision that can be raced.** The two required contexts are `ci-gate` AND `remudero-review`; `ci-gate`
   is the aggregate required context, including `ci` and `coverage-ratchet`, and `remudero-review` is
   the acceptance verdict by a fresh-context reviewer. Both must be green; GitHub does the merging. The
   runner ARMS auto-merge and
   observes — its exit verdict is advisory telemetry, incapable of diverging from reality. Corollary:
   auto-merge is safe to leave armed, because the contract, not the runner, decides.
4. Acceptance criteria are proofs, not vibes. Green checks ≠ evidence (the full-shop-flow lesson).
5. Never a third blind patch: two strikes → diagnose → one evidence-armed retry → escalate.
6. Zero ask rules in worker settings. Hooks <1s. Workers carry scoped PATs only. No MCP in workers except the
   allowlisted in-process `knowledge` server.
7. **DISTRUST THE PROMPT OVER THE INSTALLED VERSION.** Empirically the highest-value line in the
   template: WS-0 caught `allowedDomains` nesting; W1-T1 caught that the SDK's own schema is `$loose`
   and silently strips unknown keys — a guard built as specified would have PASSED the typo it exists
   to catch. Every Promptsmith-rendered prompt injects this rule. Read the installed schema; never
   trust a prompt's spelling, including this document's.
8. OpenClaw stays out. The mini's protected paths are inviolate (deny-floor).
8B. The loop never waits on a human unless the plan says so. Idle = groom.
9. OSS defaults must be defensible on a stranger's machine; yolo is a documented opt-in.
10. This document is truth. Every session syncs it before acting and after shipping.
11. **Isolation and containment are PROVEN by probe — once per boot and again on any change of the
   probe's inputs — never assumed from configuration.** A
   setting that "should" isolate (ZDOTDIR, a sandbox block, a stripped env) is a hypothesis until a
   preflight probe confirms it on THIS machine, for THIS image, harness and worker policy — config that
   happens to work by accident of
   the host (PR #8: isolation held only because `~/.bashrc` was absent) must fail closed the moment the
   accident ends. See FIELD FINDING 11, W1-T17. [operator ruling 2026-10-02, W1-T5346: a process
   reuses a passing proof only while every input the probes read — image build sha, harness revision,
   rendered worker settings, hook content, CLI version, provider — is unchanged (`probeVerdictKey`),
   and ledgers each reuse with the proving run; a failed probe is never cached and holds every later
   run until a probe passes.]
12. **Supervision is deterministic; judgment is advisory. An LLM may RECOMMEND a halt; only code may
   ENFORCE one.** The flight judge and specialist panels (§4B) return verdicts a deterministic
   controller acts on; no LLM sits in the merge decision, and none edits code. See §4B, W1-T20/21/22,
   W2-T1.
13. **A doc that DESCRIBES a mechanism is never proof the mechanism EXISTS.** Acceptance proofs must be
   OBSERVABLE SYSTEM STATE — `gh api` output, a status object, a grep of the call site, a passing test —
   never a file that talks about it. For a task whose deliverable is wiring,
   wiring is not proved by a passing test; evidence of the production call site is required.
   PR #12 shipped `docs/review-gate.md`, passed CI, reported
   `verdict=merged`, and did none of its job (protection unchanged, no status ever posted). [PR #12/#13]
14. **Splitting a task can ORPHAN its call site — when you split, name the integration point explicitly
   as one side's deliverable.** T1C built the reviewer and T1D was to enforce it, but NEITHER owned
   `run-task.ts` CALLING it; the reviewer was fully-tested dead code for two PRs. The wiring is a
   deliverable, not a seam. [PR #12/#13]
15. **When a worker is blocked by an acceptance gate, it may ADD the missing work or ESCALATE. It may
   NEVER edit the acceptance criteria to match its diff.** Workers have write access to `plan/tasks.yaml`,
   so this prohibition is stated in every rendered prompt, not assumed. The gate names the gap; the fix
   is to close the gap, not to move the goalposts. [session doctrine]
16. **The Architect may correct a mis-specified task via a plan PR; a worker may never. The test of
   honesty is that NO criterion is dropped or weakened — only REDISTRIBUTED.** A task whose criteria span
   multiple subsystems collides with one-concern-per-PR and is undeliverable; the Architect decomposes it
   by CONCERN (every criterion survives verbatim in some child task), and the `satisfied_by` field
   (Architect-only, plan-only PRs — rule 15) marks a criterion an earlier merge already satisfied. Splits
   observed: T1C, T1D, W1-T3. [PR #22, W1-T3] 
17. **PROVENANCE FOR THE PLAN, NOT JUST FOR PROMPTS.** Every task must cite WHY it exists (`origin:`
   feedback#/retro#/architect/human + `plan_refs:` the sections it implements). A task with no origin is
   an ORPHAN and cannot be trusted to reflect anyone's intent. `origin:`/`plan_refs:` are Architect-only,
   plan-only fields (same rule as `satisfied_by`, rule 15): a worker adding an origin to justify its own
   diff is editing the plan to match the work. `rmd trace` (W1-T43) makes the chain feedback → task → run
   → PR renderable both ways. [§7B]
18. **EVERY ACCEPTANCE CRITERION MUST BE SATISFIABLE BY A NON-INTERACTIVE WORKER.** A criterion that
   requires live operator input ("operator confirms", "user selects", "prompt the human") is STRUCTURALLY
   UNFIT for the headless runner — there is no TTY and no operator, so the worker cannot satisfy or test
   it and will burn its whole budget trying (W1-T9 spent its last ~15 turns on readline-repro scripts
   conjuring an operator that isn't there, then died error_max_turns). Interactive behavior is designed
   for no-TTY and tested via INJECTED INPUT / FLAGS / TTY-ABSENT DEFAULTS, never a live human in the loop:
   a prompt is an interactive-only affordance layered on top of a fully non-interactive path. This is a
   new error CLASS, distinct from over-scoping (rule 19) and looping. [DIAGNOSIS.md diag/w1t9-max-turns, W1-T9]
19. **SIZING IS A PLAN-LAYER CONCERN, NOT A BUDGET KNOB.** A task spanning ≥2 independent acceptance
   concerns, or shipping ≥2 new subsystems, must be `risk: high` or DECOMPOSED at plan time — never left
   `risk: medium` and rescued with a bigger turn budget. Two cross-cutting tasks (W1-T6, W1-T9) overran
   the medium/80 mount; the medium budget is correctly calibrated for genuine single-concern work
   (observed mean now 45.2 turns — RETRO-1784133446353, 22 runs; honest single-concern merges ran 58–69
   turns: #47, #48, #55, #56, #62 — still under the medium/80 ceiling; P7 ratified), so raising it would
   MASK over-scoping and reward it (and W1-T9 was the THIRD max_turns event — a third budget bump was
   refused). The retro fix lives in task SIZING (rule 16 decomposition), not in `.remudero/mounts.yaml`.
   [DIAGNOSIS.md diag/w1t9-max-turns, W1-T6, W1-T9; P7 RETRO-1784133446353]
20. **A NEW SIZING/FITNESS RULE MUST RETROACTIVELY RE-GRADE THE OPEN QUEUE — RULES ARE NOT FORWARD-ONLY.**
   When a rule like 18 or 19 is added, every ALREADY-AUTHORED open task must be re-checked against it, not
   only new authoring. W1-T12 pre-existed rules 18 and 19 and violated BOTH (three concerns at `risk:medium`;
   three live-context criteria — overnight drain, launchctl-load, live-kill) yet still reached a worker and
   burned 81 turns / $10.27 — the FOURTH max_turns event — because the rules were enforced forward-only.
   `rmd retro` re-grades every open task against every standing rule and files a corrective task for each
   violation (the executable duty is W1-T20d). A rule the queue is never swept against protects only the
   tasks written after it. [DIAGNOSIS.md diag/w1t12-max-turns, W1-T12]
21. **AMENDING AN ALREADY-MERGED TASK DOES NOT RE-QUEUE IT AND SPAWNS NOTHING — THE AMENDER OWNS FILING THE
   FOLLOW-UP.** A criterion added to a task that has already merged is unreachable by every rung: `deriveStatus`
   treats MERGED as terminal, the drain's first filter is `if (isMerged(t.id)) continue`, the retro's
   `planHealthSweep` skips merged/done as "already shipped", the linter is status-blind, and `rmd correct`
   re-points credit but cannot un-credit. So the criterion sits in the plan looking authoritative while nothing
   can ever dispatch, review or prove it. This is not a gap to be closed by making merge reversible — it is the
   correct behaviour of a derived-status system, and the duty sits with the author of the amendment: amend for
   the record if the task's spec was genuinely incomplete, and in the SAME PR file a follow-up task carrying the
   new criteria VERBATIM (rule 16 — nothing dropped or weakened, only redistributed). This was already the
   consistent convention (W1-T161, W1-T97, the W1-T65 pair, the W1-T76 follow-up) and it still failed, because
   convention is not a gate: PR #374 amended W1-T155 at 17:35:20Z, 1h45m after PR #365 credited it merged at
   15:50:08Z, adding the monotonic-under-darkness and liveness-bound criteria — and passed every check clean.
   Both orphaned. One of them WAS the fix for the regression-to-queued-on-read-failure bug, which therefore
   survived wearing a "merged ✓" badge while the console shipped a render-layer honesty banner over a data layer
   that still lied. Found by hand, by nothing else. The executable duty is W1-T180 (a §5C lint check that fails a
   bare post-merge amendment and passes one accompanied by its follow-up); the rehoming of what this already
   orphaned is W1-T179. [W1-T155/PR #374 vs PR #365, 2026-07-20]
22. **THE CONSOLE MUST DISTINGUISH CLAIMED STATE FROM EVIDENCED STATE — THE W1-T128 DOCTRINE, APPLIED TO
   PIXELS.** A CLAIM is what a remote or a judge ASSERTS: merged-per-GitHub, review-passed. EVIDENCE is what the
   fleet can SHOW: a ledger receipt of the merge, proofs that actually executed. They are not the same fact, and
   the console must never render them as one. Every surface owes the reader which it is showing, and a surface
   that cannot obtain evidence SAYS SO rather than silently downgrading to the claim — or worse, to nothing.
   Three fixtures from 2026-07-20 make the cost concrete. (i) The board rendered `merged 0/160` with every task
   queued, because a failed GitHub read returned an empty set and cannot-read was presented as nothing-exists
   (W1-T181). (ii) RECENT rendered "no recent outcomes yet" across a week containing ~100 merges, because the
   section was GitHub-sourced while the LOCAL ledger held every one of them (W1-T184). (iii) `remudero-review`
   posted "PASS — 5 criteria substantiated, no test theater" at `proof_exec: 0/5`, directly beneath its own
   FLOOR DEGRADED banner, over a diff satisfying one criterion in five with zero tests on a `tdd: strict` task —
   a CLAIM of substantiation rendered as though it were EVIDENCE of it.
   The rule follows from where authority actually sits: the ledger is LOCAL, append-only and complete — the
   fleet's own receipt of what it did. GitHub is a REMOTE, rate-limited, occasionally-unreachable claim about the
   same events. A console that inverts that dependency lets a remote outage empty a local truth.
   Executable duties: W1-T183 (density/IA — anomaly visible at the list layer), W1-T184 (ledger-first rendering
   — GitHub decorates, never gates), W1-T179 (last-good status under darkness), W1-T182 (NEEDS ME joins live
   escalation state, not ledger history). [console design pass, 2026-07-20]

23. **WRITE-SIDE ATOMICITY — every multi-process-visible write is atomic or locked.** The write-path sibling
   of cannot-observe ⇒ wait. This codebase has a rich, hard-won READ-side doctrine: a value that cannot be
   observed is marked indeterminate and deferred, never silently downgraded to absent or permitted
   (W1-T130/T179/T181/T197). It has no matching write-side doctrine, and the 2026-07-21 recon named the
   consequence precisely: *read-path integrity is doctrine, write-path atomicity is unowned*. The gap matters
   because the same invariant a read-side fix protects is REINTRODUCIBLE THROUGH A WRITE RACE UNDERNEATH IT —
   W1-T179's monotonic-under-darkness guarantee is defeated not by a flaw in its own logic but by a truncating
   `writeFileSync` on the file it reads.
   The rule: any file a second process can observe is written whole or not at all — temp-file-plus-rename, an
   append the kernel serializes, or an explicit lock. And a file that cannot be parsed is a DIFFERENT
   observation from a file that is absent. Collapsing those two is the write-side form of
   cannot-observe ⇒ permitted, and it is how a torn read becomes a zeroed circuit breaker or a pruned live
   worktree.
   Three fixtures from the 2026-07-21 recon, each verified at source. (i) `appendLedger` has no atomicity
   guarantee and its reader parses a torn line to `{}` — silently invisible to every consumer, on the file that
   backs the dispatch circuit breaker (R-8/R-16, W1-T206). (ii) `status.json` is written by four callers with a
   truncating write, so a reader arriving mid-write loses exactly the cached projection W1-T179 exists to
   preserve (R-17, W1-T207). (iii) `run.lock` collapses an unparseable read and an absent lock to the same
   `null` (R-18, W1-T208).
   One honest caveat, because the doctrine should not be justified by a fiction: `appendFileSync` opens
   `O_APPEND`, so concurrent appenders do NOT overwrite each other and the recon's suggested PIPE_BUF guarantee
   does not apply to a regular file. The exposure is a partial write and a silent torn-line read, not a lost
   append. Doctrine earns its keep by being true.
   Executable duties: W1-T206 (ledger), W1-T207 (status.json), W1-T208 (run.lock), W1-T209 (breaker-safe
   archival). [recon intake, 2026-07-21]

24. **SECRETS-AT-REST — a credential never lives in a log, a URL, or an argv.** The threat model this plan
   grew up with is a malicious worker escaping its sandbox, and it is well served: scoped PATs, containment
   probes, deny-floor hooks. What it did not cover is the mundane leak — the operator's own credential sitting
   in a world-readable file because a startup banner printed it. The 2026-07-21 recon put it exactly: the plan
   tracks scoped PATs and containment sandboxing but not *a token in a log, a token in a URL, no rotation path*.
   The rule has three parts. A secret is never printed to stdout or stderr by a long-running service, because
   that output is routinely redirected to a file that outlives the process. A secret never travels in a URL,
   because URLs are copied, screenshotted, bookmarked, proxied and restored by session-restore — a link is the
   worst possible place to put a capability. And ROTATION IS A DOCUMENTED PATH, not an implementation detail
   someone can reconstruct: an undocumented rotation path is operationally an absent one, which is why R-31
   was a real finding even though `rm` had always worked.
   The corollary that makes it actionable: exposure is judged by where a secret HAS BEEN, not by who was
   watching. A token that reached a log file, a terminal transcript, a screenshot or a chat window is
   compromised and must be ROTATED, not merely un-shared.
   Fixtures: R-5 — both bearer tokens printed to a 0644 `serve.log` with the WRITE token embedded in the
   console URL, so merely running the command leaked a fleet-control capability to disk (fixed #473, rotated
   the same day). R-31 — token generation is create-once/read-thereafter, making rotation a `rm` nobody had
   written down (documented #473). [recon intake, 2026-07-21]
25. **INSTRUMENT CHANGES SHOULD RIDE ALONE — a diff that changes what a gate MEASURES and what the
   gate concludes about the product is REPORTED, not refused.** WITHDRAWN AS A REFUSAL, 2026-09-10, at
   the operator's direction: the rule is now ADVISORY. `detectInstrumentEntanglement` still runs, still
   names its instrument and product paths, and now rides on every `review.posted` row as the
   unconditional `instrument_entangled` field — but it folds into NEITHER `state` NOR `floorState`,
   the same shape W1-T322's SHIPS-UNWIRED floor already had. WHY: four carve-outs had accumulated
   against it (W1-T2521 census gates, W1-T3133 tightening/introduced, W1-T3171 mandatory registration,
   plus `ENTANGLEMENT_EXEMPT_INSTRUMENTS`), and `src/lib/review.ts` carries its own note that "the rule
   had begun shaping code to avoid itself". It was stranding correct work more often than it was
   catching a weakened gate. The guidance below stands as GUIDANCE; what follows describes a rule that
   no longer refuses. RECORDED, NOT NEWLY DECIDED: this rule has been ENFORCED IN
   CODE since W1-T297 while §12 carried no text for it. W1-T297's own shard promised the prose ("ships with
   the MASTER-PLAN §12 amendment that states the RULE (Standing rule 25) this task makes executable"); the
   enforcement landed and the amendment did not, so for roughly two hundred PRs every citation pointed at a
   rule that did not exist here. THE PROSE THEREFORE FOLLOWED THE CODE, not the other way round, and a
   reader should weigh it accordingly: where this entry and `src/lib/review.ts` disagree, the code is what
   refuses PRs. MEASURED AT `c709493`, re-derived rather than carried forward: the exact phrase "Standing
   rule 25" appears at **12 sites across 6 files, 8 of them inside `src/`** (`src/lib/review.ts` ×6,
   `src/run-task.ts` ×2, plus two `test/` suites and two shards); case-insensitively, "rule 25" appears
   **38 times across 28 files**, because ~22 task shards now run an explicit "RULE 25 CHECKED BEFORE FILING"
   step. It is cited far more often than it was written. This entry grants the gate no new reach. THE MEASUREMENT-INSTRUMENT SURFACE is one exported constant,
   `INSTRUMENT_SURFACE` (`src/lib/review.ts`) — `.github/workflows/`, every `scripts/*-ratchet.mjs`,
   `scripts/diff-coverage.mjs`, every `scripts/*-baseline.json`, `scripts/mutation-relevant-paths.json`,
   `stryker.conf.json` — and BOTH consumers derive from it (`USER_VISIBLE_SURFACE_RE`'s instrument arm and
   `detectInstrumentEntanglement`) so the two can never drift into a second hand-maintained copy. THE
   PREDICATE IS ENTANGLEMENT, NOT INSTRUMENT-TOUCHING: refusal requires at least one instrument path AND at
   least one product path (`src/`, non-test) in the same diff. An instrument-only diff — optionally carrying
   its own `test/` falsifier and a `docs/` update — is the SANCTIONED shape, and so is a src-only, plan-only
   or docs-only diff. `isProductPath` is `path.startsWith("src/") && !isTestPath(path)`, so `test/` is
   deliberately NOT the product half — the design's own carve-out, because otherwise an instrument-only PR
   could never carry the fixture that proves it; `test/diff-coverage.test.ts` is the established home for
   exactly that, and a gate implemented in a test entangles with nothing. THE REFUSAL IS HARD AND CANNOT BE
   FORGIVEN LATER: `instrumentEntangled` is one of the terms in BOTH of `judgeReview`'s rollups — `state`
   and `floorState` — so it forces `state: "failure"`, and because `applyVerdictStability` (W1-T178)
   suppresses only an UNCHANGED-HEAD SEMANTIC downgrade (`floorState === "success"`), an entanglement
   failure can never be suppressed by verdict stability. It is a structural, diff-derived fact, and it
   preempts the ordinary unmet-criteria text rather than queueing behind it. WHAT A REFUSED WORKER IS TOLD
   (`src/run-task.ts`), because the rule should read the way the refusal reads. The escalation SUMMARY,
   verbatim: `blocked_review: instrument change entangled with src/ in one PR (Standing rule 25) — <pr
   url>`. Its DETAIL names the instrument path(s) and the `src/` path(s) found beside them, calls them "two
   independently falsifiable claims (\"the instrument is right\" and \"the code is right\") shipped as one
   green, self-graded by the very instrument version it also changed", and states the part that makes this
   different from an ordinary block: "No worker may legitimately resolve this by writing more code." The two
   OPTIONS it offers are the only sanctioned exits — **split**, "land the instrument change in its own PR,
   then rebase this one onto it — the sanctioned shape", or **revert**, "revert the instrument hunk on this
   branch, keeping only the `src/` change, then re-review". A rule that only refuses re-teaches nothing, so
   the refusal ships its own remedy.
   WHY IT IS A RULE AND NOT A STYLE NOTE: a diff that lowers a coverage floor
   while also changing the code that floor measures is self-certifying — the same PR moves the ruler and the
   thing being measured, and no reviewer is prompted to notice. Split it: the instrument change rides alone
   and is judged on its own evidence. [W1-T297; amendment reconstructed 2026-08-11 (#1596) from the
   enforcement it was always meant to accompany, and completed 2026-08-12 with the three enforcement facts
   that first pass omitted — the verbatim `blocked_review` refusal, the never-suppressible property, and the
   re-measured citation counts]
26. **A `state/` OVERRIDE MAY ONLY MOVE A VALUE TOWARD *GREATER* EXPOSURE — THE COMMITTED ROW IS THE
   FLOOR.** OPERATOR RULING, recorded verbatim in substance from feedback `fb-1785950676514-c5cdcc`
   (2026-08-05, cli): *"A LANES OVERRIDE MUST NEVER LOWER … the committed row is the floor and an
   override may only RAISE it."* Recorded here, not built: no lanes override exists and none is filed
   (see below for why), so this is a CONDITION ON ONE IF IT IS EVER BUILT — and, per the ruling's own
   falsifier, on whatever generalisation of the override store lands first.
   THE ASYMMETRY THAT MAKES IT A RULE: a wiped `state/` silently reverts every override to its
   committed default, and that fails safe in ONE DIRECTION ONLY. If the committed row is the
   lower-exposure end, a wipe costs concurrency/spend the operator wanted anyway; if an override is
   the thing holding the value DOWN, the wipe silently restores the HIGHER exposure with no signal at
   all. So: to REDUCE exposure, edit the committed row (a reviewed plan-data PR) — a reduction must
   be durable, never state-resident. Stated by EXPOSURE, not by sign, because the safe direction is a
   property of the row; for `sweep.dispatchLanes` and `sweep.dailyCostCeilingUsd` exposure rises with
   the number, so for both of them "toward greater exposure" reads literally as "may only RAISE".
   THE RULING'S OWN NUMBER IS ALREADY STALE, AND THE STALENESS STRENGTHENS IT. At capture the
   committed `dispatchLanes` row was `value: 1` (min 1, max 4) and the author noted a wipe would
   therefore revert *down* — safe. Today (`plan/policy.yaml`) it is **`value: 3`**, min 1, max 4,
   beside a net-new `reviewLanes: 3`, and W1-T1049's own measurement says the host fits **about four
   concurrent workers of any kind** against a configured worst case of six. The plausible near-term
   operator move is therefore to run FEWER lanes — i.e. exactly the lowering override this rule
   forbids. That is not an accident of the rule; it is the rule working.
   WHAT TO DO INSTEAD, because the rule must leave the emergency reachable: `rmd pause` already halts
   new dispatch without a PR, a restart or a deploy — `runDaemon` checks it in the tick body and
   RE-CHECKS it immediately before admission (W1-T1065), in-flight work is never interrupted, and the
   marker survives the deploy's `pull --ff-only`. Then move the committed row and restart. The
   measurement the ruling carries: restart is **1.2s median** (148 kickstart-to-boot pairs, control
   794 boots) against a PR-to-merge median of **12.2m** / p90 **64.9m** — so an override saves the
   PR, not the restart, and its only unique saving is idle minutes during a flip-back, in a scenario
   with zero observed instances (`dispatch.concurrent_set` 0 rows, `drain.pause`/`daemon.paused` 0
   rows, control `run.start` 682). A LIVE RELOADER for lane width is separately refused: it would buy
   1.2 seconds against `src/lib/daemon.ts`'s explicit W1-T343 design — *"resolved ONCE, for this
   process's whole lifetime"* — and reintroduce the mid-run reconfiguration question that frozen
   design exists to avoid.
   FOR WHOEVER GENERALISES THE STORE — IT IS NOT PARAMETERISED, verified at this sha:
   `dailyCostCeilingOverridePath` returns the literal `state/DAILY_COST_CEILING_OVERRIDE`; both the
   writer and `resolveDailyCostCeiling` read `policy.bounds["sweep.dailyCostCeilingUsd"]` as a
   LITERAL key; and `validatePolicy` populates `bounds` for that ONE field only (its own comment says
   so). Generalising therefore means row key **plus** filename **plus** a `bounds` entry for the new
   row, **plus** row-specific semantics — for lanes: integers, not floats, and the floor-at-1-never-0
   that `laneDispatchBudget` and `runDaemon` both already apply (`Math.max(1, opts.laneCount ?? 1)`),
   so a bad override can never mean "dispatch nothing" silently. Roughly 4–6 files.
   OPEN, AND DELIBERATELY NOT DECIDED BY THIS RECORD: the SHIPPED ceiling store is the live instance
   of the same asymmetry. W1-T364/#1417 gave the console an arm-then-confirm write over
   `writeDailyCostCeilingOverride`, which validates BOUNDS ONLY — so a *lowering* ceiling override is
   writable today and its silent loss raises the ceiling by up to the committed $500. Refusing such a
   write in code would collide with the operator's other standing ruling (`fb-1785858048118-50fab8`:
   runtime config belongs in a store with a dashboard, not behind a PR), so this entry names the gap
   rather than closing it; the SIGNAL half is already queued as W1-T333 (render overridden-vs-default
   provenance, so a vanished override is visible). The next filing that touches the store owns the
   question. [operator feedback fb-1785950676514-c5cdcc; W1-T332/#1312, W1-T343/#1363, W1-T344,
   W1-T364/#1417, W1-T1049; recorded 2026-08-23]

27. **AUTOMATIC FILING IS PERMITTED — THE FLEET MAY FILE, BUILD, TEST AND MERGE ITS OWN WORK, and
   escalates to a human only when a judge decides one is genuinely needed.** [operator ruling,
   2026-08-29; W1-T2456]

   THIS RULE EXISTS BECAUSE ITS ABSENCE WAS READ AS A PROHIBITION. An unwritten doctrine — that only
   the Architect may author a task —
   was cited in this file as **"standing rule 15" at five places** and in
   `src/lib/retro.ts` as **"standing rule 16"**, and §12 carries no such rule under either number:
   15 is the acceptance-criteria goalpost rule and 16 is the mis-specified-task correction rule.

   MEASURED 2026-08-29: a scan of the whole of §12 for the doctrine's own vocabulary
   (`auto-fil|autofil|never file|architect authors`) returns **0**, with a firing control
   (`Architect` appears 5 times in the same span). A deleted prohibition leaves SILENCE, and that is what let
   the inferred doctrine take root — so the permission is stated here affirmatively rather than
   merely removed, and `test/rule-citations-match-their-rule.test.ts` now fails when a citation
   claims a doctrine its cited rule does not carry.

   WHAT DOES NOT CHANGE: **rule 15 itself stands.** `criterionFieldTampered` still refuses a worker
   editing the acceptance criteria its own judge reads, and under an LLM-as-judge design that is MORE
   load-bearing, not less. `rule15FilingViolation` is likewise untouched — it is a task-record SHAPE
   check and never had anything to do with who may file.

28. **A VERDICT CLASS IS NOT A FAILURE CLASS UNTIL YOU CHECK WHICH OF ITS MEMBERS MERGED.** A
   terminal run verdict records what the orchestrator observed at that instant; it is not material
   proof that the pull request ultimately failed. Any failure census or taxonomy must join each
   member to live merge state before classifying it, and an unreadable member remains unconfirmed
   rather than being counted as a failure. [RETRO-1788374498685; DR-28; P47; 2026-09-02]
29. **A RUN IDENTIFIER THAT IS CONSTANT ACROSS RUNS IS NOT AN IDENTIFIER.** Any lane whose runs share
   one task key (`RETRO`, and the `TRIAGE-fb-*` family one level down) cannot be credited per run:
   the first merged PR that ever carries that key becomes the trailer match for every run of the
   lane, past and future, and the credit resolver rejects each one as stale/foreign. A credit rate
   computed over such a lane measures the KEY, never the work, and must be published as a key defect
   rather than as a merge rate. [RETRO-1789326941957; DR-29; P69; 2026-09-13]
30. **AN APPEND-ONLY CREDIT LIST IS DIFFED BEFORE IT IS APPENDED.** A credit row stamped when the
   reconciler ran, rather than when the pull request merged, re-enters every window whose marker
   precedes that batch, so "since the marker" selects on when the harness last looked and not on
   when the work landed. Any rung appending credited `(task, PR)` pairs must first set-difference
   them against the pairs it appended last time and publish the overlap; a count computed over an
   un-deduplicated credit list states a batch schedule, never work. [RETRO-1789332224777; DR-30;
   P70; 2026-09-13]

- Lives at repo root. Header carries sync date + focus, his-house style.
- Humans and agents edit via commits/PRs; the Architect does narrative syncs at workstream
  boundaries; the control plane flips task statuses only.
- Sections are append-biased: shipped arcs move to a SHIPPED log (added at first ship); lessons land
  in Standing rules or the relevant section in place — the repo remembers its outages where they happened.
- External Claude (design partner) contributions arrive as chat-produced patches until WS-6, then
  through remudero-mcp.

## 12A. Documentation as a gated artifact, in tiers

Docs are scattered (W1-T30 skeleton, W1-T39 ORIENTATION, WS-12 website) with no coherence and no anti-rot
GUARANTEE. As the CLI grows (`feedback`, `triage`, `trace`, `drain`, `skill`, `plan --mode`, `retro`),
`rmd --help` and the docs DRIFT from reality unless drift is a CI FAILURE. Docs-as-code fails because "it
assumes humans notice when docs fall behind" [research]; the fix is an AWARENESS LAYER that ties a change
to the docs it falsified. Split by AUTOMATABILITY:

**TIER A — GENERATED; drift = CI-RED** (the automatable layer — structured-in → structured-out):
- **`rmd --help` and every subcommand's help are GENERATED from a single command registry** (one source of
  truth), never hand-maintained (W1-T47). A CI check asserts every command has help + examples; a command
  with **no registry entry FAILS CI**.
- **The CLI reference doc is GENERATED from that same registry** (W1-T48) — so `rmd --help`, the GitHub
  `/docs`, and the website CLI page CANNOT disagree; they share a source.
- **The API reference (§7A `packages/api-client`) is GENERATED from the OpenAPI surface.**
- **CHANGELOG is generated from Conventional Commits** (W1-T31).

### generated docs and their generators

This is the inventory of generated artifacts under `docs/`; each row names the generator and the
source of truth that must be changed before regeneration. These artifacts are never corrected by
hand downstream of their generators.

| Artifact | Generator | Source of truth |
| --- | --- | --- |
| `docs/ORIENTATION.md` | `src/lib/orientation.ts`, invoked by `rmd retro` | `MASTER-PLAN.md` §12, the retro gather, and the plan's next-runnable projection |
| `docs/cli-reference.md` | `scripts/generate-cli-reference.mjs` | `COMMANDS` in `src/run-task.ts` |
| `docs/proof-dialect.md` | `scripts/generate-proof-dialect.mjs` | live proof-parser, review, task-linter, and `check-proof` constants |
| `docs/docs-index.json` | `scripts/generate-docs-index.mjs` | every `docs/**/*.md` file except the index itself |

Other generated artifacts (for example `AGENTS.md`, `plan/plan-index.json`, and the API client) are
outside `docs/` and remain governed by their own generator/check pairs.

**TIER B — HUMAN/ARCHITECT-AUTHORED; gated by the reviewer** (the non-automatable layer — needs context
absent from the codebase):
- Concept guides, architecture (§ links), the operator guide, troubleshooting, the security/limitations
  page. Maintained by `rmd retro` + the docs rubric; the §5-layer-2 reviewer rubric already flags a
  behavior-changing diff with no doc update (W1-T30) — EXTEND it to require the RIGHT tier (a command
  change ⇒ Tier A regen; a concept change ⇒ a Tier-B edit or an explicit waiver).

**THE AWARENESS LAYER (the anti-rot mechanism):** a diff touching a COMMAND or the API surface must
**regenerate Tier A — CI enforces BYTE-EQUALITY** (regenerate in CI and diff; stale generated docs = RED,
naming the drifted command, W1-T48) — and must update or explicitly WAIVE Tier B. This is W1-T29
plan-claims applied to docs: **docs are not evidence unless CI proves they match the code.**

**ONE SOURCE, THREE SURFACES:** registry → (`rmd --help` | GitHub `/docs` | website CLI page). Never three
hand-copies (W1-T49). The website (WS-12) RENDERS the repo's canonical docs; nothing there is authored
twice. `docs/ORIENTATION.md` (W1-T39, retro-maintained) and the `docs/` skeleton (W1-T30) are the Tier-B
spine this coheres — one doc set, not scattered tasks.

## 13. Plan-sync: the in-repo PR flow (never scp again)

`MASTER-PLAN.md` and `plan/tasks.yaml` were once copied into the tree
out-of-band (scp), arriving DIRTY with no provenance. Fixed: plan edits land
**exactly like code** — branch, edit, open a PR, gate on the same `ci` +
`remudero-review` checks as any other change. No file ever arrives by
scp/rsync/manual copy again. Full flow, including the `Acceptance:` block a
plan-only PR needs to unblock `remudero-review`: [docs/plan-sync.md](docs/plan-sync.md)
(W1-T15).

### verdict-row-consumer-impact (W1-T15224)

Audit at `afc1c794ce` of every `src/lib` module that reads ledger `verdict` rows, against W1-T12154's
`worker_assigned` field and `endedBeforeWorkerAssignment` (src/lib/non-worker-verdict.ts). "Counts as a run"
means a verdict row (or a `run.start`/verdict pair) is one unit in a total, rate or denominator.

verdict-row-consumer-needs-change (count verdict rows as runs; the field changes the count, W1-T12154 does not cover them):
- `analytics-breakdowns.ts` — outcome breakdown iterates `starts`/`terminals`; a run with no worker lands in
  `failure` (or `missing-terminal-receipt`) and deflates the success share of the outcome denominator.
- `analytics-route.ts` checkpoint path (`checkpointBreakdowns`, the `terminals`/`starts` outcome counts) — the same
  count over resumed checkpoint state. Its time-series use already calls `endedBeforeWorkerAssignment`.
- `analytics-route.ts` `snapshotFromAccumulator` — `taskDurationsMs` and `noTerminalTaskCount` pair every
  `run.start` with a verdict, so a no-worker run enters the per-run wall-clock list.
- `digest.ts` (`summarizeLedger`, the `verdict` loop) — counts `merged` and `blocked*` verdict rows and sums
  `cost_usd`; a no-worker `blocked_*` refusal is listed as a blocked task. Needs a decision: list it apart or keep it.

verdict-row-consumer-unaffected (read verdict rows but the field changes no count):
- `analytics-timeseries.ts` — already counts such runs apart from `completedRuns` (W1-T12154 criterion 3).
- `analytics-live-metrics.ts`, `analytics-view.ts` — no verdict-row count (view only holds a verdict-flow
  snapshot; the metrics module reads no `verdict` step).

verdict-row-consumer-non-analytics (the four modules the task names):
- `gate-fire-rate.ts` — unaffected. Its `runs` are CI gate observations per commit (`gate.fire_rate` rows,
  GitHub check runs), not ledger verdict rows.
- `routing-daily-status.ts` — unaffected. It reads `daemon.summary`/`daemon.boot`/token-refresh steps and never a
  `verdict` row.
- `status-board.ts` — unaffected. Its `verdict` matches are comments; it reads `gate.fire_rate(s)` and daemon
  rows, and counts no verdict row as a run.
- `digest.ts` — NEEDS CHANGE, see above (blocked list and `cost_usd` sum).

Method: `grep -n 'verdict'` and `step ===` over each module. Not audited: modules outside `src/lib`.

### verdict-row-consumer-src-census (W1-T16744)

Census of `src/` (not only `src/lib/`) by `grep -rE 'step === "(verdict|run\.start)"|verdictsByRun|verdictByRun'`
(about 60 files) plus a per-module read of the eleven the task names. It extends the W1-T15224 audit above, whose
classifications stand unchanged (`analytics-breakdowns.ts`, `analytics-route.ts` needs-change;
`analytics-timeseries.ts` and the rest unaffected). "Counts as a run" keeps the W1-T15224 meaning. The no-worker
runs in question are those W1-T12154's `endedBeforeWorkerAssignment` (src/lib/non-worker-verdict.ts) identifies.
The follow-on tasks W1-T16741 to W1-T16743 cover the needs-change lines; none of them is filed in this checkout's
plan, so each line names the module and leaves the task assignment to the Architect.

verdict-row-consumer-src-census needs-change (a verdict row or `run.start`/verdict pair is one unit in a total, rate or denominator):
- `measurement-cadence.ts` — needs-change. The blocked_ci share (`totalVerdicts`, `blockedCiCount`, ~line 2196) counts
  every `verdict` row as one run in the denominator, so no-worker refusals deflate the share. Covered by W1-T16741 to W1-T16743 (whichever takes the cadence rates).
- `dispatch-value.ts` — needs-change. The per-class tally (~line 351) counts each `run.start` with a `task_class` as a
  run, with a merged share and the `cost_usd` of its verdict. A no-worker run adds a run and no worker value. Its
  stride count already excludes such runs through `streakRefusal`, so only the per-class tally is open.
- `cost-anomaly.ts` — needs-change, partly handled. The settled-duration fold already drops never-worked verdicts
  (`isNeverWorkedVerdict`, W1-T4709); the `verdict !== "incomplete"` settled-run median and the cost sample
  (`gatherRuns`, ~line 216) still count a no-worker run whose verdict carries a cost.
- `fix-round-economics.ts` — needs-change. `laneCosts` (~line 322) takes each queue-dispatch `run.start` as one build
  and divides merged builds by it (`buildMergeRate`); a no-worker run is a build in the denominator, and its verdict
  duration enters the `buildMs` median.
- `cash-trial.ts` — needs-change. The per-arm `runs` counter (~line 194) counts each run with a verdict once, keyed
  on `opened`; a no-worker run the harness refused is counted against its arm. A `worker.assignment` is required
  first, which excludes most, so the impact is narrow: only a refusal after assignment and before work.
- `knowledge-outcome.ts` — needs-change. `verdictByRun` (~line 229) makes the last verdict each run's outcome and
  counts exposures of runs with one; a no-worker run is an exposed run with a failed outcome, which biases `hurts`.
  Only runs that wrote a `learnings.injected` row are counted, which a no-worker run seldom does.
- `knowledge-gaps.ts` — needs-change. `verdictByRun` (~line 88) scores every run with a verdict and a readable
  injected row as clean or failed per area; a no-worker run lands as failed (`clean` needs `merged`).
- `skill-workshop.ts` — needs-change. The harm comparison (~line 1303, `verdictByRun`/`verdictByKey`) counts every
  terminal run as an arm member and sums costed runs; a no-worker verdict is an arm member with a failed outcome.

verdict-row-consumer-src-census unaffected:
- `benchmark-cohort.ts` — unaffected. Its `verdict` handling (~line 743) keys terminals by `selection_assignment_id`
  and discards rows without one (`terminalRowsWithoutAssignmentId`). A run that ended before worker assignment has
  no assignment id, so it is never a cohort unit; the cohort counts assignments, not runs.
- `routing-policy-estimate.ts` — unaffected. `terminalOutcome` (~line 217) classifies a verdict only to credit an
  already-joined `worker.assignment`; rows are attributed through the assignment, and a run with none never enters an
  estimate (its module doc says a row never borrows from the task's `run.start`).
- `mechanical-rulings.ts` — unaffected. It reads `run.start`/`verdict` (`TASK_ACTIVITY_STEPS`, ~line 196) only to
  decide whether a task is busy (opened with no closing verdict); no total, rate or denominator.

verdict-row-consumer-src-census needs-operator:
- `digest.ts` — needs-operator. W1-T15224 marked it needs-change on a decision not yet taken: list the no-worker
  `blocked_*` refusal apart from the blocked-task list and the `cost_usd` sum, or keep it as counted today. This census
  does not decide it; the operator rules.

Not individually read: the remaining files the grep names (status, daemon, sweep, review, retro and similar) use these
rows for state, joins or lifecycle decisions rather than as a rate denominator. They are unclassified here; a later
pass should confirm that with a per-module read.

#### verdict-row-consumer-src-census remaining-module audit (W1-T17070)

W1-T15224 classifications remain authoritative. The 15 candidates already classified in the two audits above are
excluded from this pass. At `46c9b473ed`, the W1-T16744 matcher found 58 tracked `src/` paths. Adding the literal
alternatives `"verdict"` and `'verdict'` found 91 paths in total, leaving 76 candidates below. The sweep includes
step lists, switch cases, producers and type references. This is a source census, with no live incidence or effect
size measured. Readers reached only through projections may fall outside the sweep.

The runtime distinction is a terminal dispatch versus an assigned worker attempt. `benchmarkRunLedgerLogger`
in `src/run-task.ts` stamps `worker_assigned: false` when the run ends without a written `worker.assignment` or
assignment receipt on the terminal. The boot monitor in `dispatch-claim.ts` also tracks assignment evidence when
settling orphaned runs. For example, `runTaskBody` can write `failed` through `endThrownRun` when adding its
worktree throws, and can write `no_pr` when checkpoint restoration fails before assignment. Verdict-name lists
alone cannot establish worker attribution. `endedBeforeWorkerAssignment` also distinguishes known absence of
assignment from unseen history when interpreting legacy rows.

**Needs change for worker attribution.** Keep the source terminal rows available to the lifecycle and spend readers.

| Module | Classification and rationale |
|---|---|
| `repo-dashboard-route.ts` | Needs change. The seven-day task-attributable failure list accepts `failed` by name, including a pre-assignment worktree error. Keep last-run activity and the later merge-credit supersession logic. |
| `verify-human-release.ts` | Needs change. A pre-assignment `no_pr` from checkpoint restore enters the baseline failure count or becomes the latest decisive failure after a machine release. Keep merge credit in the audit. |
| `retro.ts` | Needs change in per-worker calibration. `gatherRuns` creates a summary per start and its type/class aggregators include refusals in run totals, cost/turn averages and merge-rate denominators. Keep the dispatch history and recorded spend available. |
| `retro-closure.ts` | Needs change only where the fallback denominator treats dispatched runs from `gatherRuns` as worker attempts. The filings-based denominator and the intentional inclusion of refusal spend in cost per merge have separate bases. |
| `status.ts` | Partial refusal filter. Streak and attributable lifetime counts use `streakRefusal` with run context. A pre-assignment `failed` at `worktree.add` falls outside its named stages. Keep merge evidence and terminal activity. |
| `stall-verifier.ts` | Partial refusal filter. `dispatchBreakAttempts` takes each terminal after the latest reset and calls `streakRefusal` without run context. Its evidence can include pre-assignment failures such as `worktree.add`. |
| `reader-agreement.ts` | Partial refusal filter. The independent streak reader excludes via `infrastructureRefusal` only, then counts starts. Its exclusion set does not cover every explicit pre-assignment terminal. |
| `lifetime-identity-index.ts` | Partial refusal filter inherited from the caller. The index reconciles a start against the terminal's `excluded` input, which `lifetimeAccounting` in `src/run-task.ts` derives from `streakRefusal(row)`. |
| `breaker-release.ts` | Partial refusal filter. `strikesSinceReset` uses terminal evidence with `nonWorkerVerdictClass` to establish whether all strikes were non-worker. An unrecognized pre-assignment failure can leave a strike without a cause. |
| `stranded-task-detector.ts` | Partial refusal filter. A terminal outside `nonWorkerVerdictClass` sets `episode.worker`, suppressing stranded/resumable findings even when the run stopped before assignment. Keep the merge and handoff lifecycle evidence. |
| `queue-judge-gardener.ts` | Partial refusal filter in the judge evidence. It displays raw starts and names a subset of non-worker refusals via `streakRefusal`. Keep all terminal rows for its separate in-flight calculation. |

**Needs an explicit population decision.**

| Module | Classification and rationale |
|---|---|
| `daemon.ts` | Decide whether refill and priority-backfill estimates use dispatch elapsed time or assigned worker time. `dispatchRunHistory` samples every positive start-to-verdict interval. Restart history separately needs terminal rows to settle pending phases and handoffs. |
| `luna-build-canary.ts` | Decide whether first-attempt PR rates cover arm admission or actual implement attempts. Terminal rows complete the denominator, and the control marker in `run-task-verb.ts` is written before preflight can fail. The Luna arm's marker is emitted on the implement path. |
| `routing-experiments.ts` | Decide whether a later pre-assignment `failed`/`no_pr` settles an already-enrolled task in the Sol comparison. Admission needs a `codex_experiment.assignment`, but its latest verdict/start comparison is keyed by task. The receipt-by-assignment joins are separate. |

**Assignment- or trial-gated.**

| Module | Classification and rationale |
|---|---|
| `benchmark-aa-readiness.ts` | Unaffected. Readiness counts stage evidence on admitted task pairs and reports pre-spawn refusals separately. The verified stage requires a labelled pass/fail receipt. |
| `benchmark-aa.ts` | Unaffected. Verdicts supply terminal evidence for tagged, admitted worker assignments matched by assignment id. |
| `benchmark-run.ts` | Unaffected. `benchmarkRunTerminalReceipt` requires an observed assignment and its id before accepting a verdict as benchmark terminal evidence. |
| `benchmark-verified-outcome.ts` | Unaffected. The case-file verdict can establish an ending only after the run id and assignment id match. Completion still requires current PR, merge and head-gate evidence. |
| `evidence-coverage-gardener.ts` | Unaffected for cohort outcomes. Terminals join to observed assignments by id. Missing or unmatched terminal evidence belongs in the coverage diagnostics. |
| `field-trials-controlled-release.ts` | Unaffected. A verdict with a receipt id and served model annotates a previously selected assignment's served arm. Assignment rows establish membership. |
| `field-trials-flow.ts` | Unaffected. The task funnel keeps pre-assignment endings as evidence of unreached stages. Worker-call stages need a success observation, and model-adoption samples start from assignments and join call evidence by receipt id. |
| `goals.ts` | Unaffected. Terminal coverage compares receipt ids against observed assignments. PR lead time uses PR-open and merge evidence. |
| `onboarding-golive.ts` | Unaffected. Validated `shadow.verdict` rows define the shadow run population. Ordinary verdicts provide joined cost totals by run id. |
| `routing-experiment-result.ts` | Unaffected in the worker-receipt path. Build outcomes join to registered worker assignments before entering a cohort. The Sol task-level settlement path delegates to `routing-experiments.ts`. |
| `usage-telemetry.ts` | Unaffected. `addVerdict` can settle only an existing marked run enrolled by a worker assignment. |
| `work-integrity.ts` | Unaffected. Verdicts contribute completion evidence for assignment-scoped rates, whose denominator comes from observed assignments. |

**Retain lifecycle, merge, display and spend evidence.**

| Module | Classification and rationale |
|---|---|
| `auto-triage.ts` | Lifecycle. A verdict can close the feedback fire's episode for backoff. The failure count comes from `auto_triage.run_failed`. |
| `board-projection.ts` | Projection. Retains terminal rows for live spend, recent activity and merge-only readers. Filtering upstream would remove evidence from those readers. |
| `daily-progress-collector.ts` | Display. Labels a terminal ledger event as work status in the daily activity feed. |
| `deployer.ts` | Lifecycle. A verdict can settle a deploy-drain lock holder even when its run ended before assignment. |
| `dispatch-claim.ts` | Lifecycle and timing. Terminals settle old claims and supply claim-to-verdict latency to the silence bound. That duration measures how long the claim was held. |
| `dispatch-starvation.ts` | Merge and dispatch history. Merge verdicts satisfy dependencies, while starts record dispatch activity. |
| `escalation-catalogue.ts` | Dispatch evidence. Start rows mark dispatch/gap history and claim-silence evidence comes from the claim-to-verdict bound. |
| `fix-lane-gardener.ts` | Intervention evidence. The prior fleet outcome explains or disqualifies a qualifying human merge. The intervention unit is a GitHub PR. |
| `glance.ts` | Merge and spend. The verdict-based throughput counter is merge-only, alongside an accounting total for spend. |
| `ledger-carry.ts` | Retention. Merge verdicts provide PR terminal keys and merge evidence when pruning carried rows. |
| `ledger-day-rows.ts` | Projection. Retains verdicts and other spend inputs from rotations for downstream daily/weekly accounting. |
| `ledger.ts` | Retention. Keeps verdict and merge rows in the live retention set for readers after rotation. |
| `now-view.ts` | Merge and activity. Today's count uses merged verdicts and its existing PR join, while activity timestamps can reflect a refusal. |
| `product-build.ts` | Lifecycle. A verdict closes the launched build for the surface that reports its state. |
| `progress-watchdog-drain-memo.ts` | Projection. Memoizes the terminal and handoff inputs to the drain-wait calculation. |
| `recap.ts` | Display. Emits blocked-outcome events from matching verdicts so operator-visible blocks remain visible. |
| `recent-projection.ts` | Display. Maps verdict rows to recent task activity with the recorded outcome, cost and PR. |
| `refusal-amendment.ts` | Lifecycle. Uses the latest verdict to nominate a `no_pr` with a refusal excerpt or supersede a prior candidate. The categorized path also checks the latest start's run id. |
| `remedy-effect.ts` | Merge evidence. Uses merged verdicts as one source of shipped remedies. |
| `repo-ledger-index.ts` | Projection. Retains compact verdict rows and earlier starts for repo attribution. The worker-attribution decision belongs to the dashboard consumer, which would need the assignment evidence preserved here. |
| `report-commands.ts` | Merge evidence. `localMergedProjections` uses verdicts with `merged === true` to supply the stall check's local merged set. |
| `review.ts` | PR ownership evidence. The start/claim scan identifies live PR ownership. Its quoted verdict type fields describe review decisions. |
| `status-stream-publisher.ts` | Lifecycle and spend. A verdict finishes the task's current spend display even when the dispatch ends before a worker starts. |
| `sweep.ts` | Lifecycle and spend. Verdicts can resolve in-flight or handoff state and provide a recorded dollar total per run. Those accounting and settlement paths need the row. |
| `task-card.ts` | Display. Shows the outcome per run and prefers the terminal's recorded price over earlier costs. |
| `task-case-file.ts` | Evidence projection. Preserves the run's terminal outcome for downstream joins. Served model, billing and cost are attached only with an assignment receipt matching the run. |
| `trace.ts` | Display. Attaches the latest terminal verdict to the dispatch history beside PR facts. |
| `worker-home.ts` | Lifecycle. Uses a run's terminal verdict as evidence that the worker-home lease can be retired. |
| `workstreams-projection-reuse.ts` | Projection. Start timestamps and cross-task activity invalidate cached status projections as dispatch history changes. Worker attribution is handled by the status reader. |
| `src/run-task.ts` | Mixed. The logger produces assignment evidence, and activity/credit/report readers retain dispatch and PR facts. The lifetime-accounting caller supplies the narrower `streakRefusal` exclusion to `lifetime-identity-index.ts`. |

**Producers and other meanings of verdict.**

| Module | Classification and rationale |
|---|---|
| `src/cli/commands/fix.ts` | Type reference. `FixProgressResult["verdict"]` is a fix-progress decision. |
| `src/cli/commands/run-task-verb.ts` | Producer. Emits terminal verdicts for both pre-assignment exits and worker outcomes, and recognizes the step to flush a pending start and avoid duplicate terminals. |
| `benchmark-aa-prospective.ts` | Producer. Writes trial terminal receipts with the assigned unit's receipt id. |
| `block-reason.ts` | Result classification. Maps `RunResult.verdict` to failure and fixability classes. |
| `capability-inspection.ts` | Inspection decision. The verdict is a capability allow/refuse/unknown/unavailable result. |
| `ci-lesson-recurrence.ts` | Lesson outcome. The verdict is derived from gate history as held, recurred or unmeasurable. |
| `gardener-opportunity-evidence.ts` | Effect outcome. Validates a saved helped/hurt/unchanged/insufficient-evidence finding. |
| `gate-posture.ts` | Gate decision. The quoted field describes risk-judge output and its gate consequence. |
| `judge-calibration.ts` | Judge outcome. Samples review and risk-judge decisions against human labels. |
| `merged-ratchet-verdict.ts` | Ratchet decision. The verdict describes a baseline comparison or verification outcome. |
| `non-worker-verdict.ts` | Shared predicate and producer support. Interprets supplied terminal rows and generates assignment-marker fields for loggers. Its callers choose their counting populations. |
| `object-reaper.ts` | Maintenance decision. The quoted verdict field describes the repository maintenance disposition. |
| `redesign-gardener.ts` | Redesign decision. The verdict describes amend/split/retire/grill decisions and their receipts. |
| `refresh-value.ts` | Judge response. The quoted verdict is an overlap/independent judgment. |
| `run-child.ts` | Child result/status. Its verdict category comes from the child's exit code and cause plus the adopted run result. |
| `selector-shadow-gardener.ts` | Trial report. The quoted field is the selector shadow report's verdict. |
| `skill-eval-command.ts` | Skill evaluation. Displays the verdict of the held-out skill trial. |
| `skill-eval.ts` | Skill evaluation. Scores corpus proof outcomes and writes `skill_eval.attempt`/`skill_eval.result` rows. |
| `triage.ts` | Triage decision. The `verdict` variant is the parsed feedback recommendation. |
| `wipe-test.ts` | Paired test result. Compares `RunResult.verdict` values and measures paired wipe-test receipts. |

## 14. Immediate queue

**SETUP COMPLETE (2026-07-14)** — the full inventory (repos, org settings, workspace, auth, deny-floor)
is SUPERSEDED by NET STATE and deleted here rather than maintained twice. Still-live residue only:
scoped sandbox PAT deferred → WS-1 hardening (FIELD FINDING 9).

**NEXT: see NET STATE + SHIPPED log.** The kick order lives in NET STATE and NOWHERE ELSE.

**Craig's standing side-items (outside Remudero):** (1) the `~/.zshrc` API-key billing leak —
every interactive `claude` session on that host bills API rates instead of the Max subscription;
the fix is to scope the key to the LaunchAgent plists and crontab rather than exporting it from
`.zshrc`, and NOT to delete it (other local tools need it). *(FIELD FINDING 1/2/4 folded this detail
out of the findings list in R20; it is kept here because it is an ACTION, not ground truth.)*
(2) One-time employer IP/moonlighting policy glance; the public tree is already
scrubbed to that standard.

**Grill RESOLVED (complete record — R14 folded the one-line-per-id list; every directive below is
enforced in the section named, which is the real record):** **G-1** public from day 1 (§6/§8) ·
**G-2** proto-runner; L1 COMPLETE, L2 active · **G-3** pace to Max limits, no dollar cap (§9) ·
**G-4/G-7/G-8/G-9/G-10/G-11** naming + domains, ALL MOOT — recorded ONCE in **D-1** · **G-5** tailnet
dashboard first, Expo later (§7) · **G-6** Issues + Discussions OFF until WS-4, CODEOWNERS from PR #1
(§6) · **G-12** Craig instance Max 20x; **tier is per-instance setup config, never a plan constant**,
auto-discovered on attach (§9) · **G-13** thinking_default: medium · **G-14** quiet-hours
optional/off, **Pause (drain-and-hold) in the control set** · **G-15** nothing Craig-specific in the
default path ⇒ **imessage-local reference adapter** (WS-1) · **G-16** first project = remudero itself;
onboarding = **Setup Agent** (WS-4) · **G-17** **Tier Invariant** — the main agent always rides a
higher-thinking mount than the coding agents; relative, config-validated, flywheel-constrained (§9).

## Banked queue

- record-location W1-T16831 (W1-T17403): the follow-up of run `W1-T16831-1797468046094` requested the authoritative record at head `c4a296e829c46261b2eacd28c0267bdd910e0905`. The supplied ledger extract's rows 188 (`report.followups`) and 423 (`followup.harvested`) carry that request; its 452 rows end at 2026-12-18T22:49:55.931Z, with two unread archives reported, so it is bounded context rather than a complete host history.
  - t16831-search-keys: searched from checkout HEAD and cached `origin/main` `e596bcd884c2766d71e1b74cb9db8989347563ea` on 2026-12-20: `git log --all -S'W1-T16831' --oneline`, `git log --all --grep='W1-T16831' --oneline`, and `git log --all --grep='Remudero-Task: W1-T16831' --oneline`. These cover all locally available refs, not inaccessible remote objects. At both cached `origin/main` and originating head `c4a296e829c46261b2eacd28c0267bdd910e0905`, `git ls-tree -r --name-only <ref> -- plan/tasks.yaml plan/tasks.d/` enumerated 5,351 catalog files with no `*T16831*` path; `git grep -n '^- id: W1-T16831$' <ref> -- plan/tasks.yaml plan/tasks.d/` found no record, while the same query for `W1-T2631` matched a shard in each tree as a positive control. Live `git ls-remote origin refs/heads/main` advertised `e8b7b97c770ea9f3af84d35dc10183a8e1065402`, unavailable locally; no fetch was performed, so the cached-tree result does not describe live main.
  - Local history results: the all-ref pickaxe returned no occurrence-changing commit; the same catalog-history query for `W1-T2631` returned three commits as a positive control. Both message and trailer searches found `302c8a5abfd7b22179603f823f1ef0934a1437ab` and merge `40df4dabdff2d8d8d5332710b9759046be076107` (#22611). Reading their complete bodies found task trailers, not a task record or criteria; the authoritative criteria below come from the ops shard.
  - t16831-outcome: the record landed in `craigoley/remudero-ops`, at the [immutable catalog shard](https://github.com/craigoley/remudero-ops/blob/598318d5f5878cd8ab28fdc10e8a5bd8d5f98933/plan/tasks.d/W1-T16831-trace-review-finding-identity-and-anchor-category-dedup-across-modules.yaml), commit `598318d5f5878cd8ab28fdc10e8a5bd8d5f98933`, blob `e23a1337cfed32409fda774e44c6b27f95fc5836`. An authenticated read verified `- id: W1-T16831`; the GitHub API confirms [ops PR #4106](https://github.com/craigoley/remudero-ops/pull/4106) merged at that commit on 2026-12-13T13:22:59Z. The shard is also readable on ops `main`. Its acceptance claims and proofs, verbatim from the pinned commit:

    > The recon report maps capture identity, receipt lineage, and cross-task finding-class dedup to their source modules and functions.
    >
    > grep: Capture identity: in docs/recon/review-finding-anchor-category-dedup.md
    >
    > The report names a source-grounded implementation home and test target, and preserves the telemetry-only, gate-neutral boundary.
    >
    > grep: Candidate implementation home: in docs/recon/review-finding-anchor-category-dedup.md

- W1-T9156 reserves space for forthcoming tasks tied to followup W1-T3187-1790474289117,
  ratified via `rmd approve` on 2026-09-27: locate the current product console's escalation
  renderer and disposition state. The original daemon console was retired; this reservation
  carries the research forward without assuming the replacement console has the same defect.
- ratification-candidate: W1-T5071 — proof-debt:W1-T5071, 2026-10-14 proposal (W1-T9485); matching candidate recorded in plan/tasks.yaml.
- ratification-audit: W1-T9485 — follow-on guard for the W1-T5071 candidate.
  After operator approval, record the operator-provided candidate-to-task mapping here and beside
  the matching candidate in `plan/tasks.yaml`. Verify that each mapped W1-T ID has a real `- id:`
  task record in `plan/tasks.yaml` or `plan/tasks.d/*.yaml`, and that both candidate entries name
  the same IDs. Record the approval reference and checked task-record paths with the mapping.
  Until approval and these checks are complete, keep the candidate pending; missing, ambiguous,
  or placeholder IDs must not be treated as a completed mapping or dispatched as follow-on tasks.
- P25-RATIFICATION-SCAFFOLD (W1-T15086) — initial plan ratification entry, awaiting operator review.
  It records no approval. Background: P25, the ratification inbox (W1-T110, W1-T111).
  - P25-RATIFICATION-SOURCE: followup:W1-T9267-1795514054103:2026-11-24T10:03:06.744Z:1
- record-location W1-T16731: see [the recovered task record](docs/forensics/recovered-task-records.md#recovered-record-4--w1-t16731).
- record-location W1-T14651 (W1-T15149): no task record for W1-T14651 landed. No `plan/tasks.d/*T14651*` file exists at any ref, and `plan/tasks.yaml` has no such `- id:`.
  - task-record-location-is-explicit: the id is carried only by code and fix-up commits (e.g. PR #20737, `src/lib/queue-judge-gardener.ts`); no alternate-named record was found, and none is invented here.
- record-location W1-T13380 (W1-T14357): the question was raised by the follow-up of run W1-T13380-1795347667660. No task record for W1-T13380 landed: no `plan/tasks.d/*T13380*` file exists at any ref, `plan/tasks.yaml` has no such `- id:`, and `git log --all -S'T13380' -- plan` finds nothing.
  - t13380-search-keys: the searched id is "W1-T13380" and the run whose follow-up raised the question is "W1-T13380-1795347667660".
  - t13380-criteria-live-in-code: the id is carried only by commit 9c6614b1f6 (PR #20750, trailer `Remudero-Task: W1-T13380`), whose body holds the criteria (a reviewer start failure is retried once at the current head; a repeating start failure at the same head, body and reviewer code is held and escalated), plus `src/cli/commands/review.ts`, `src/lib/ledger.ts`, `src/lib/sweep.ts` and `test/review/a-review-that-fails-to-start-is-retried-and-does-not-stay-pending.test.ts`. No alternate-named record was found, and none is invented here.
  - t13380-body-criteria (W1-T16777): verbatim from the body of commit 9c6614b1f6 (`git show -s --format=%B 9c6614b1f6`):
    > - When a review ends review.semantic_incomplete because its reviewer could not
    >   start (a spawn error such as a source checkout that does not match the head),
    >   the next pass admits one review of the current head, and the pending status
    >   does not stand on a head no review is running for.
    > - invariant:a-repeating-start-failure-is-still-held: the same start failure at
    >   the same head, body and reviewer code twice is held and escalated once as
    >   W1-T13193 does for a setup refusal, never retried without bound.
  - t13380-pr-20750-state (W1-T16777): merged; head sha b5588b920049634d77dcda0ca33c4dd4f5200cf2 (`git ls-remote origin 'refs/pull/20750/*'`, 2026-12-13); merge commit 9c6614b1f67b8e0b377452056cff1cda23153bab is an ancestor of origin/main at 75fb40a2b3, committed 2026-11-24T21:37:33Z. The GitHub pulls API read was refused this run by the gh cadence floor (W1-T3275), so state `merged` rests on the merge commit's ancestry, not on an API response read in this run.
- record-location W1-T14272: PR #9286 maps to W1-T5726, not W1-T14272. The [stored PR body](https://github.com/craigoley/remudero/pull/9286) carries `Remudero-Task: W1-T5726` and head `run-W1-T5726-1791192375677`; GitHub reports it merged. Its discussion (dependency-review comment and advisory docs-awareness review), read on 2026-12-20, does not establish W1-T14272's intent or explain the root dotfiles added by merge commit `43bf048c36c715aab93a26c2df9fc850e2935fb7`.
  - Authoritative record recovered: the [pinned ops catalog shard](https://github.com/craigoley/remudero-ops/blob/2006be864d8bf580c597407a9166b6c5b4d22499/plan/tasks.d/W1-T14272-record-whether-root-dotfiles-are-harness-artifacts-and-what-the-empty-gi.yaml), read through the authenticated GitHub connection on 2026-12-20, contains `id: W1-T14272` (blob `08b785d7591af9f612d5d35905e4dc2cdb221983`). Its title and acceptance establish the task's intent: classify root dotfiles as harness-written or repo-owned with evidence, and document whether the empty `.gitmodules` is tracked, read by code, or should be removed in `docs/forensics/worker-home.md`. They do not assign W1-T5726's review-replay intent to W1-T14272.
  - Task-record sources checked: public `plan/tasks.yaml`, `plan/tasks.d/` and tracked `reports/` at checkout and cached `origin/main` `bc1cd11d1c2b6a74d7288e4f7b6a458d19d95091` have no W1-T14272 match; W1-T5726 matches eleven files as a positive control. Public plan history (`git log --all -S'W1-T14272' -- plan`) also has no match. The ops `main` recursive tree was complete (`truncated: false`) and supplied the shard above; public absence is not catalog absence.
  - Run-associated sources checked: [PR #22261](https://github.com/craigoley/remudero/pull/22261) is merged and names head `run-W1-T14272-1797289844966`, commit `98f2f2291e666c22a7454ccabafa28f4514c3206`, and trailer `Remudero-Task: W1-T14272`. Its stored acceptance agrees with the recovered record. Local reads of that commit, merge `81adaab6e0ef13ee5c483d7819032da82eef01fe`, and starting head `1981c2121fad7318589409fa8e82aa792dbb3222` distinguish the resulting [`root-dotfiles` report](docs/forensics/worker-home.md#root-dotfiles) from the earlier tree, which lacks that section and a public task record. Live remote listing found no surviving W1-T14272 run branch; `refs/rmd-id/W1-T14272` resolves to an ID reservation, not a task record. Host run logs and inaccessible refs were not searched.
  - Evidence boundary: W1-T14272 intent remains unresolved after checking task records and run sources only if no authoritative record is recovered; the pinned ops shard resolves that task-intent gap here. The original writer of the empty root dotfiles and the reason for retaining them remain unknown; neither PR #9286's discussion nor the recovered task record establishes those facts.
- record-location W1-T14259 (W1-T17153): found and read the task record in `craigoley/remudero-ops`, `refs/heads/main` pinned to commit `86347ccbe257280363f226255127928706f604e5`, through the authenticated GitHub connection on 2026-12-20.
  - t14259-record-path: `plan/tasks.d/W1-T14259-measure-one-full-day-of-attributable-npm-runs-cpu-time-and-lockfile-reus.yaml`, blob `96be210f6bb29e5ad7ea3a2c822e3dd277353a77`, contains `- id: W1-T14259`. The catalog tree listing was complete (`truncated: false`); the file was read at the pinned commit. This is the record location; no record or criteria are reconstructed here.
  - t14259-plan-search: at checkout HEAD and cached `origin/main` `64272815fa87cf56fd8674b78ac744115dc9b248` (behind-count 0), neither `plan/tasks.yaml` nor `plan/tasks.d/` contains the id or a `*T14259*` path. Across all local refs, `git log --all -S'W1-T14259' -- plan` returns no commits. A case-insensitive content scan of all 18,553 reachable plan blobs also returns zero; positive control `W1-T10000` matches 179 blobs. Extending the scan to every locally readable tip advertised by `git ls-remote origin` covers 18,587 plan blobs, still zero target matches and 179 control matches, with no target-named path.
  - t14259-originating-run: cached `origin/run-W1-T14259-1797308376353` resolves to `141259b8f417933626528070f73aa4012252f62d`; the named starting head `1f16c2c226a0abc28292f06c5f0678585267dff9` belongs to W1-T16908. Both plan trees and their ancestry were checked: no target path, YAML id, plan-content occurrence or plan pickaxe result. The starting head's ancestry has no W1-T14259 trailer; the cached run's ancestry has the two worker commits below.
  - t14259-trailer-search: `git log --all --grep='Remudero-Task: W1-T14259'` and the exact anchored trailer search find `8a9b52edf10fa5ae2c0192bb1895eee5cdf8b90d`, `141259b8f417933626528070f73aa4012252f62d` and `a409220016eee522997d3b9b7baea0d48d07d5ff` (#22283); including locally readable advertised remote tips finds the same three. The same trailer query finds W1-T10000 as a positive control. These commits carry the id and forensic report work, not a task-record file or a complete criteria block; the catalog file above supplies the actual record.
  - t14259-live-remote: the remote was readable and advertised main at the checkout SHA, but no `refs/heads/run-W1-T14259-*`. It advertised `refs/rmd-id/W1-T14259` at `585d1b9a96e3e7a30a4b0b5747fbd2bde466b567`; reading that commit shows an id reservation with an empty tree and no parents, not a task record.
  - t14259-unchecked: 22,100 distinct advertised remote tip objects were unavailable locally, including historical `refs/pull/*` objects and `refs/heads/heartbeat-azure`; their trees and ancestry remain unchecked, not absent. Unreachable objects and ops-catalog refs/history other than the pinned main tree were not searched. The located catalog record resolves this bounded search without asserting global absence or restoring a shard.
- record-location W1-T15571 (W1-T16714): W1-T15571 ops-catalog read at `craigoley/remudero-ops`, `refs/heads/main` pinned to commit `4f0c3537f62edf33c20388f42f1f472b22232c72`, succeeded through the authenticated GitHub connection on 2026-12-19.
  - w1-t15571-record-location-result: found and read `plan/tasks.d/W1-T15571-classify-wipe-test-attempt-branches-against-the-pair-rows-that-name-thei.yaml` at that repository and commit; its record ID is `W1-T15571` (blob `b947e96c436cbc4603e37c29fdf0a326b560ab7f`).
  - t15571-public-reads: at `craigoley/remudero` commit `5decdaf5976d2ecae195ac9fd28e636a7171534e`, tracked `plan/` has no W1-T15571 occurrence. Local-ref history searches for deleted `plan/tasks.d/*T15571*` shards and occurrence changes in `plan/tasks.yaml` also returned no matches. These bounded public searches do not establish absence from the ops catalog. W1-T16714's earlier credential failure was an access limit; the authenticated catalog read above resolves it without inventing a public record.
- record-location W1-T14257 (W1-T17094): the authoritative record is the [ops catalog shard](https://github.com/craigoley/remudero-ops/blob/main/plan/tasks.d/w1-t14257-selector-shadow-miss.yaml), read on `main` as blob `9275aed02db174890dab4698b3b8b42ea7d1acdc`. The same record ID was verified at the [original filing](https://github.com/craigoley/remudero-ops/pull/283), commit `393e61d53f455e5bbd4c52a356cf7c459e28ede6`.
  - Public plan: `plan/tasks.yaml` and `plan/tasks.d/` contain no W1-T14257 entry at checkout `46c9b473ed5c2d047d2f29689edf384302407324` or checked `origin/main` (`3d3e9df84e5f682d8531d9b52169783d430ee4ad`). No public entry was added (no record invented).
  - Public refs: `git log --all -S'W1-T14257' -- plan/tasks.yaml plan/tasks.d` and the all-ref shard filename search found no local history of the entry. Both searches also found no entry in the 1,866 additional commits reachable from advertised refs with locally readable commit objects. `git ls-remote origin` found `refs/rmd-id/W1-T14257`, whose [commit is an ID reservation](https://github.com/craigoley/remudero/commit/8bd23cdae1325c9d89f1a13673cee62fc1481958). The 22,149 advertised ref rows without locally readable trees are unchecked for plan contents.
  - Worker run `W1-T14257-1797158406441`: the supplied host-ledger extract `.rmd-evidence/W1-T17094.ledger.ndjson` has 313 exact `run_id` matches in 343 rows. Line 314 records `handed_off` with reason `orphaned-by-restart`. The live host ledger is unchecked because this workspace cannot read host state.
  - Feedback inbox: the exact run ID had no match in tracked `plan/feedback/`. The extract's line 320 records `inbox.drafted` for proposal `followup:W1-T14257-1797158406441:2026-12-13T10:46:52.673Z:0`. Line 338 links to the [ratification that filed W1-T17094](https://github.com/craigoley/remudero-ops/pull/4533). The live inbox (`state/inbox-proposals.json`, `state/inbox-proposals.d/`, and `state/inbox-drafts.json`) is unchecked because this workspace cannot read host state.
  - Original CI failure: the shard points to [Actions run 44987567703](https://github.com/craigoley/remudero/actions/runs/44987567703) on [PR #20070](https://github.com/craigoley/remudero/pull/20070) at `9eaae8af032e831e91cb0b15cb498e0bff7e1fc0`. GitHub reports a completed run with conclusion `failure`.
  - Regression tests from [the merged repair](https://github.com/craigoley/remudero/pull/22169) live in `test/the-affected-suite-selector-runs-in-shadow.test.ts`. They cover selection and shadow reporting for the recorded routing-policy estimate suite and preservation of prior selections. The ops shard remains the authoritative task record.
    - `W1-T14257: the selector covers the recorded suite for every recorded edge`
    - `W1-T14257: the shadow record reads the recorded suite as selected for every recorded edge`
    - `W1-T14257: the selector still selects every suite it selected before the repair`
- t14273-record-location (W1-T17165): the authoritative W1-T14273 task record is the [ops catalog shard on `main`](https://github.com/craigoley/remudero-ops/blob/main/plan/tasks.d/W1-T14273-decide-the-learning-lookup-content-identity-reuse-once-the-helper-lands.yaml), verified as blob `cab6af99d82d6112e7bf82d9d29049af9f382e3e`. The same task ID appears at the head of [ops filing PR #293](https://github.com/craigoley/remudero-ops/pull/293), which merged on 2026-11-22.
  - The tracked public `plan/` has no exact W1-T14273 match at checkout `2cda39b420`. The resulting learning-lookup decision is recorded separately in [`DECISIONS.md`](DECISIONS.md#2026-12-15--w1-t14273-learning-lookup-retains-its-payload-identity), merged in [public PR #22288](https://github.com/craigoley/remudero/pull/22288).
- record-location W1-T15753 (W1-T17173): located the authoritative record in the [pinned ops catalog shard](https://github.com/craigoley/remudero-ops/blob/4bd6296b158772cc30eeeda314f02939a9b61ab8/plan/tasks.d/w1-t15753-selector-shadow-miss.yaml). Reads at commit `4bd6296b158772cc30eeeda314f02939a9b61ab8` and ops `main` returned blob `be3e58f9d33242f55aff2cc77dac3d609dae7eb2` with the ID `W1-T15753`. The [original ops filing, PR #2442](https://github.com/craigoley/remudero-ops/pull/2442), added that shard and merged on 2026-12-02.
  - Public catalog: `plan/tasks.yaml` and `plan/tasks.d/` contain no `W1-T15753` match at `926ecfda40a8c8246bce5ca2d7047a9d8b34367a`, the checkout and advertised public `main` tip at verification. The same search found the `W1-T13752` record as a positive control.
  - Coverage evidence: the shard identifies `test/ci/gates/the-mutation-importer-map-sees-package-import-aliases.test.ts` as the missed suite in [Actions run 46850988584](https://github.com/craigoley/remudero/actions/runs/46850988584) for [public PR #21502](https://github.com/craigoley/remudero/pull/21502) at head `b2bba1a32ec5efbc1953e9623894171cc4308cfc`. GitHub reports that the run completed with conclusion `failure`.
  - Repair provenance: the branch for worker run `W1-T15753-1797315968755` merged via [public PR #22292](https://github.com/craigoley/remudero/pull/22292) on 2026-12-15 at 07:37:23 UTC. Merge commit `900f776afbc6d02b1c85556f6f829b4f01bf37da` carries the `Remudero-Task: W1-T15753` trailer.
- **W1-T16458-RECORD-LOCATION** — The authoritative record is `craigoley/remudero-ops:plan/tasks.d/w1-t16458-selector-shadow-miss.yaml`. The [pinned ops shard](https://github.com/craigoley/remudero-ops/blob/19285ebeebd4eeebf2cfd40ade60533f18f48d43/plan/tasks.d/w1-t16458-selector-shadow-miss.yaml) contains `id: W1-T16458` and resolves to blob `c62e44e323219c696945ffd04dc2bb82db5b7adf`.
  - The public catalog and tracked files under `reports/` had no W1-T16458 match at `4a87579ddbe4ec6159750f30c78aec924b5e1036` (checkout and cached `origin/main`). The same search found the W1-T13752 record in the public catalog.
  - **W1-T16458-CI-EVIDENCE** — GitHub Actions [CI run 48452002243](https://github.com/craigoley/remudero/actions/runs/48452002243) concluded `failure` on 2026-12-10 for [PR #21957](https://github.com/craigoley/remudero/pull/21957) at head `dc45d8a4594b813406635d5de69234fe78d3ef3f`. The [coverage shard job log (148830429934)](https://github.com/craigoley/remudero/actions/runs/48452002243/job/148830429934) identifies `test/worker/run-task/a-hand-filing-follows-the-plan-destination.test.ts` as a failed suite and records `floor=missed`, `narrow=missed`, `impact=missed`, and `retry=failed`. The coverage shard ran the suite and retried it without instrumentation. The shadow selector measured whether the suite would have been selected.
  - [Repair PR #22421](https://github.com/craigoley/remudero/pull/22421) merged on 2026-12-16 as `ccbf09a07f5d9118d85c283831aae5f8bac794a7`. The merge commit carries the W1-T16458 trailer and adds a selector edge for each of the three paths changed in the failing PR.
- record-location W1-T16516 (W1-T17175): run `W1-T16516-1797317937133` produced the [W1-T15817 recovered record](https://github.com/craigoley/remudero/blob/93d985e025db3a69f032197ea5a1caaf82a102c8/docs/ORIENTATION.md#w1-t15817-recovered-record) section. Its original task record, `W1-T15817`, was read from the [ops catalog shard at its filing commit](https://github.com/craigoley/remudero-ops/blob/1383695c0889558505c2c42ac231965612931510/plan/tasks.d/W1-T15817-a-runs-token-spend-is-attributed-to-named-waste-patterns.yaml).
- W1-T16561 custody record path (W1-T17178) is [`docs/forensics/w1-t15495-record-custody.md`](docs/forensics/w1-t15495-record-custody.md). The report was published in merge commit `3c2e9e61a1563dafd47fc81c61312ac93479d49e` by [public PR #22295](https://github.com/craigoley/remudero/pull/22295).
  - The canonical task record is at `plan/tasks.d/W1-T16561-custody-check-for-a-triage-incident-record-that-exists-only-in-its-workt.yaml` in `craigoley/remudero-ops`. The [pinned shard](https://github.com/craigoley/remudero-ops/blob/1ab97c92c9e1b47f40829192b01f3aadf2af4d8e/plan/tasks.d/W1-T16561-custody-check-for-a-triage-incident-record-that-exists-only-in-its-workt.yaml) contains `id: W1-T16561` and names the report as its deliverable.
- W1-T16068 selector repair confirmation (W1-T17189). Filed acceptance criteria and proofs, quoted from the [pinned ops catalog record](https://github.com/craigoley/remudero-ops/blob/ecf147026bc495ce0f88807f4146911b65a4a82f/plan/tasks.d/w1-t16068-selector-shadow-miss.yaml).

  > - the narrow selector includes the recorded missed suite when each recorded edge is exercised
  >   - `unit test: W1-T16068: the selector covers the recorded suite for every recorded edge`
  > - the shadow record that reported the miss reads the recorded missed suite as selected when each recorded edge is replayed through the selector
  >   - `unit test: W1-T16068: the shadow record reads the recorded suite as selected for every recorded edge`
  > - invariant:selector-keeps-its-selections — a suite the selector selected for a changed path before the repair is still selected for that path after it
  >   - `unit test: W1-T16068: the selector still selects every suite it selected before the repair` (guard)

  - The observed miss was in coverage shard 3/16, attempt 1 of run `47409635816` for PR #21716 at head `e7292f35eb3b85662ae448e0e98077be5bb272b2`. The shard ran `test/review/a-verified-mover-removal-is-admitted-and-every-other-move-shape-fails-closed.test.ts` on its coverage pass and retried the failed file once without instrumentation. The same test failed again. The shard's shadow record reported `floor=selected`, `narrow=missed`, `impact=missed`, and `retry=failed` for the suite. [Original shard log](https://github.com/craigoley/remudero/actions/runs/47409635816/job/145309524551)
  - The [PR diff](https://github.com/craigoley/remudero/pull/21716/files) changed the three filed candidate edges together: `src/lib/ledger.ts`, `src/lib/plan-task-move.ts`, and `test/plan/an-in-flight-catalog-move-that-stalls-is-reported.test.ts`. The shard observed one miss for that combined change. The regressions isolate each edge.
  - The `moverRemoval` block in [`src/lib/affected-suites.ts`](src/lib/affected-suites.ts) adds the suite through the existing path-reader selection when any of those paths changes and the suite is present. The first two [regressions](test/the-affected-suite-selector-runs-in-shadow.test.ts) exercise each path independently and check narrow selection and the shadow verdict with `retry=failed`. The preservation guard checks prior floor and narrow selections. A comparison of the selector before and at merge `d414bb55b0` and at checkout `08aea2b2a8` reproduced `missed → selected → selected` on each edge and on all three together, with prior selections retained in the guard fixture. [Merged repair #22310](https://github.com/craigoley/remudero/pull/22310) · [Hosted proof results](https://github.com/craigoley/remudero/pull/22310#issuecomment-7729657265)
  - **Closed.** The landed repair satisfies all three filed criteria and covers the recorded miss. No follow-up task was filed.
- **RECON FINDING W1-T16214.** The original record was recovered through the authenticated GitHub connection from `plan/tasks.d/w1-t16214-selector-shadow-miss.yaml` in `craigoley/remudero-ops` at commit `9e3ff814bdaaf722bdee144f7348fc78cef8eb98`, blob `1158923bbf195bf858b58351be332ecfe063e11b`. [Original task record](https://github.com/craigoley/remudero-ops/blob/9e3ff814bdaaf722bdee144f7348fc78cef8eb98/plan/tasks.d/w1-t16214-selector-shadow-miss.yaml)
  - The search used run `W1-T16214-1797333872912` and originating head b5d3f8f6123998486d88273ac353d9e60e03c62e. The head resolves locally. GitHub confirms that branch `run-W1-T16214-1797333872912` merged on 2026-12-15 under the `Remudero-Task: W1-T16214` trailer. [Public PR #22323](https://github.com/craigoley/remudero/pull/22323)
  - The record's design exercises the affected-suite selector separately for `src/lib/arm-auto-merge.ts` and `test/github/a-pr-is-not-armed-on-ci-that-missed-mains-change-to-its-own-files.test.ts`. Acceptance requires the narrow selector to include `test/shadow-instance-safety.test.ts` for each input, each replay through `shadowRecord` to report the suite as `selected`, and every prior suite selection for a changed path to be preserved.
  - The public `plan/tasks.yaml` and `plan/tasks.d/` searches found `W1-T13752` as a positive control and no `W1-T16214` match at either the originating head or public `main` at `8b53587c658f66d0afc0b439e0a00497760c1449`. The live remote advertised `main` and returned no matching run or dispatch ref for `W1-T16214`. Host run logs were outside the workspace's read scope. The exact ops shard was readable and supplied the record.
- record-location W1-T16614 (W1-T17203). The authoritative record lives in `craigoley/remudero-ops`
  at `plan/tasks.d/W1-T16614-a-capped-pass-hold-escalates-once-instead-of-re-reviewing-forever.yaml`.
  GitHub reads at `main` and commit `88d5ae622282ba6745167eceba81aa3778382966` returned the same
  blob `a74354678d7ca59c0cb2fad8432d2b6bb7a3cc2a`, whose YAML declares `id: W1-T16614` and
  contains both acceptance criteria. [Pinned task record](https://github.com/craigoley/remudero-ops/blob/88d5ae622282ba6745167eceba81aa3778382966/plan/tasks.d/W1-T16614-a-capped-pass-hold-escalates-once-instead-of-re-reviewing-forever.yaml)
  - In `craigoley/remudero`, the tracked `plan/` and `reports/` searches found no W1-T16614 match
    at `origin/main` (`16488a8327`) or the cached run head (`9793305195`). The same search found
    W1-T5726 in 11 files per snapshot. GitHub confirms the implementation merged on 2026-12-15
    under the `Remudero-Task: W1-T16614` trailer. [Public PR #22358](https://github.com/craigoley/remudero/pull/22358)
- **t15051-record-resolution (W1-T17223).** The authoritative W1-T15051 record was recovered through GitHub from `craigoley/remudero-ops`. The [original catalog shard](https://github.com/craigoley/remudero-ops/blob/02d188aac20c1aca1257e7d578bab689839ca86d%5E/plan/tasks.d/W1-T15051-record-the-exit-code-error-and-reason-of-the-six-feedback-landing-review.yaml) (blob `819876cf5d8d5b8b4fe9336779a98d9d4b0ed7fa`) and the [amended shard](https://github.com/craigoley/remudero-ops/blob/02d188aac20c1aca1257e7d578bab689839ca86d/plan/tasks.d/W1-T15051-record-the-exit-code-error-and-reason-of-the-six-feedback-landing-review.yaml) (blob `9d4d4ef443ddfde0b8674e5907790979ba8f712c`) both contain the task ID. The stored body of [public PR #22413](https://github.com/craigoley/remudero/pull/22413) preserves the original title and acceptance.
  - The public catalog search found W1-T13752 as a positive control and returned no W1-T15051 match in `plan/tasks.yaml` or `plan/tasks.d/` at either the originating head `89dd8e723fe53f4b10dc2293f4959417f1efe6a2` or `origin/main` at `16488a8327d90ed3fa51fee1ad6b8148ff96bcb1`. Host run logs and the live operator ledger were outside the workspace's read scope. The published extract leaves the identities of the original six rows unresolved.
  - **t15051-criteria-resolution.** The recovered scope was “Record the exit_code, error and reason of the six feedback.landing_review.failed rows and whether any came after 2026-10-27”. Both versions specify `docs/forensics/feedback-landing.md` as the deliverable.
    - Original acceptance — The forensics page names the exit_code, error or reason of each of the six feedback.landing_review.failed rows, and states whether any row is dated after 2026-10-27, so the scout symptom task W1-T10232 can say which review failures to fix.
    - Amended acceptance — The forensics page counts the feedback.landing_review.failed rows in the extracted window by exit_code, error and reason, names the window, and states how many rows are dated after 2026-10-27, so the scout symptom task W1-T10232 can say which review failures to fix. The amendment specifies a 75-day extraction.
    - Both versions use the proof `grep: Landing review failures: ledger census in docs/forensics/feedback-landing.md`.
  - PR #22413 merged on 2026-12-16 at 02:09:22 UTC. The [published census](https://github.com/craigoley/remudero/blob/3c0b0aa706fba2d7ff3e7daf9962f1bccd2f6c3b/docs/forensics/feedback-landing.md#L467) reports 163 rows in the half-open window from `2026-10-02T00:38:41.574Z` to `2026-12-16T00:38:41.574Z`, including 134 dated after 2026-10-27.
- **w1-t16832-authoritative-record (W1-T17423).** Verified on 2026-12-20 through the
  GitHub connector: the [authoritative W1-T16832 record](https://github.com/craigoley/remudero-ops/blob/main/plan/tasks.d/W1-T16832-recon-the-triage-record-pr-s-live-state-and-its-base-staleness-against-m.yaml)
  is in `craigoley/remudero-ops`, blob `da5942c6bef911e97d7747c1908501370d3acf9a`,
  and declares `id: W1-T16832`. Its title is “Recon the triage record PR's live state and
  its base staleness against main”. [Ops #4107](https://github.com/craigoley/remudero-ops/pull/4107)
  filed that exact shard: the API's changed-file list contains it, and the PR body names
  W1-T16832. The API confirms **MERGED**, 2026-12-13T13:29:51Z, into `main`, merge
  `5383eafaf4f2b6c2f7c410210440ec85f229bc0c`.
  - The implementation is a separate [core #22641](https://github.com/craigoley/remudero/pull/22641):
    API-confirmed **MERGED**, 2026-12-17T12:35:49Z, merge
    `b232bb9d894294de9419c4cfdd88f864adc08d27`, with exact body trailer
    `Remudero-Task: W1-T16832` and branch `run-W1-T16832-1797484290607`.
    Its [retained report](docs/recon/triage-record-pr-state-and-base.md) is present at
    checkout HEAD `c1215368eaace2d83ed9d6f32170ed3b8558d65d`; cached `origin/main`
    matched HEAD (behind-count: 0). Live remote-main freshness was not measured.
- **w1-t16832-triage-pr (W1-T17423).** The identified W1-T16628 record filing is
  [ops #3857](https://github.com/craigoley/remudero-ops/pull/3857), distinct from W1-T16832's
  filing and implementation above. Its title/body explicitly name W1-T16628, its API
  changed-file list includes `plan/tasks.d/W1-T16628-a-created-path-is-a-declared-path.yaml`,
  and [that shard at the merge](https://github.com/craigoley/remudero-ops/blob/2cc8e1f948c4672e28f4bf85aecbe7ae6cc6d82e/plan/tasks.d/W1-T16628-a-created-path-is-a-declared-path.yaml)
  declares `id: W1-T16628`. The API confirms **MERGED**, 2026-12-11T18:10:25Z,
  into `main`, merge `2cc8e1f948c4672e28f4bf85aecbe7ae6cc6d82e`; returned base SHA
  `2d9504a2a2c02b7d82ea7714a201d9241d54a78c` does not establish the triage worktree's base.
  - This verifies the record filing's identity and state, but not that the historical
    triage worktree intended to land #3857: the retained report explicitly lacks a run
    receipt linking them, and host run logs are outside this workspace's read scope.
    That particular association and worktree base remain unverified.
  - [Core #3901](https://github.com/craigoley/remudero/pull/3901) is instead the measurement
    console change: API-confirmed **MERGED**, 2026-09-04T13:21:51Z, merge
    `923a346b41895926e7bfdd3ce69060bd988579c6`, with body trailer `Remudero-Task: W1-T2660`
    and branch `run-W1-T2660-1788522282191`. Its state and attribution do not identify a
    triage record PR or prove that a historical worktree used that commit as its base.
- **t16305-record-location (W1-T17471).** The authoritative record is in the
  `craigoley/remudero-ops` catalog at
  `plan/tasks.d/W1-T16305-a-quiet-queued-test-only-draft-or-investigation-is-named-quiet-open-with.yaml`.
  The [pinned ops shard](https://github.com/craigoley/remudero-ops/blob/eb6c1607759552497cbe5d524f45eb79775f99ad/plan/tasks.d/W1-T16305-a-quiet-queued-test-only-draft-or-investigation-is-named-quiet-open-with.yaml)
  declares `id: W1-T16305` and resolves to blob `03e413afa45deef9a61fb3cccf1ac9091e7d9723`.
  Its acceptance criteria say `quietOpenState` classifies queued test-only drafts and
  investigations past the caller-supplied quiet age as `quiet-open` when none of the
  `merged`, `rescoped`, or `finding-recorded` exits applies. Quiet age alone never
  supplies retirement evidence.
  - [Ops filing PR #3444](https://github.com/craigoley/remudero-ops/pull/3444) merged on
    2026-12-07 at `b2e66213ab4bfb74988561a937f8ca25f62eb708`. The shard at that commit
    resolves to blob `62a68c42618518a9b365ead17d9522b4bc525246`. The two copies differ
    only in the status field, which changed from `queued` to `merged`.
  - [Public implementation PR #22675](https://github.com/craigoley/remudero/pull/22675)
    merged on 2026-12-17 at `78a9c3ceb7692cbde9615c61c6cbe2da5aa490be`. GitHub confirms
    the merge, the body trailer `Remudero-Task: W1-T16305`, and the head branch
    `run-W1-T16305-1797508278181`.
  - The public catalog search for `W1-T16305` in `plan/tasks.yaml` and `plan/tasks.d/`
    found no match at `6c789de8a4483707185d93ec24f55a1d2c3eb747` (checkout HEAD and
    cached `origin/main`). The same search found the `W1-T13752` shard. The advertised
    public `main` tip `f55a6684c98d5a9207be0156367f9811188e14a9` was one commit ahead
    with no catalog changes.
- **W1-T16411-source-resolution:** The authoritative task source is the
  `craigoley/remudero-ops` catalog, verified through the GitHub connector on 2026-12-20
  at full repository revision `c433538f8e5e2deea202bfd309ea17cc97a6c2c5`.
  The [pinned task shard](https://github.com/craigoley/remudero-ops/blob/c433538f8e5e2deea202bfd309ea17cc97a6c2c5/plan/tasks.d/W1-T16411-plan-repair-reads-an-ops-catalog-shard-at-origin-main-never-from-the-ops.yaml)
  declares `id: W1-T16411`, titled “Plan repair reads an ops-catalog shard at origin/main,
  never from the ops working tree”. This is a verified catalog snapshot; the original
  filing revision and catalog revision consumed by the original run remain unresolved.
  The public checkout at `34cd951ab0aa01a694864f2ab95c8ff1337ee45d` (also cached
  `origin/main`, behind-count 0) lacked this source-resolution entry; the same search
  found the neighboring W1-T16305 record-location entry. Live remote-main freshness
  was not measured. Recovered acceptance criteria and proofs, verbatim:

  ```yaml
  acceptance:
    - claim: "an ops-catalog plan repair reads its task shard at origin/main, never from the ops checkout's working tree"
      proof: "unit test: an ops-catalog plan repair reads its shard at origin/main, not the ops working tree"
    - claim: "an ops-catalog plan repair with no shard file falls back to plan/tasks.yaml at origin/main"
      proof: "unit test: an ops-catalog plan repair falls back to plan/tasks.yaml at origin/main when no shard file exists"
    - claim: "a git failure in the ops-catalog read logs lookup_unreadable and never throws out of the plan-repair rung"
      proof: "unit test: a plan repair whose ops-catalog read fails logs lookup_unreadable and does not throw"
    - claim: "invariant:public-repair-reads-unchanged — a public-catalog plan repair still flags its shard from the public working tree"
      proof: "unit test: a public-catalog plan repair still flags its shard from the public working tree"
    - claim: "invariant:plan-repair-branch-unchanged — an ops-catalog plan repair opens plan-repair/<task> from origin/main with the same title and body"
      proof: "unit test: an ops-catalog plan repair opens plan-repair/<task> from origin/main with the same title and body"
  ```

- **t14237-record-location (W1-T17515).** The authoritative W1-T14237 record is the
  [filed shard in `craigoley/remudero-ops`](https://github.com/craigoley/remudero-ops/blob/7ec99b0efdba1f202887198d6c3fec7caa9c328d/plan/tasks.d/W1-T14237-a-move-copy-verifies-when-the-tracking-ref-lags-the-pinned-main.yaml),
  added by [ops PR #267](https://github.com/craigoley/remudero-ops/pull/267). The shard
  declares `id: W1-T14237` and has blob `8529f6d0a9caeda95693c15a1ade25951b734326`
  both at filing and at ops `main` revision `25290647edccade2e561a6463feb6fc2e313db8e`,
  the last commit dated before the historical run timestamp. The exact ops revision
  read by the dispatcher remains unverified. A search of `plan/tasks.yaml` and
  `plan/tasks.d/` in the public repository found no W1-T14237 record at this checkout's
  `origin/main` (`e0173b7ca409f3bbaac325d2bca47d8efc1cb358`), the filing's public
  reproduction revision, or the implementation branch base and PR head. The same
  search found the W1-T13752 record at all four revisions.
- **t14237-checkout-revision (W1-T17515).** Use public commit
  [`76b67bda4faf07bb5b88c8c8a48605d1fecc6143`](https://github.com/craigoley/remudero/commit/76b67bda4faf07bb5b88c8c8a48605d1fecc6143)
  to reproduce the filing's starting point. The filed shard names `76b67bda4` as
  the public `origin/main` revision it inspected and the revision of the reported
  reproduction. The historical implementation branch was based on
  [`f80a34383bc35adb4921fb8d85d85929ff0bbfd1`](https://github.com/craigoley/remudero/commit/f80a34383bc35adb4921fb8d85d85929ff0bbfd1),
  the parent of both implementation heads recorded in the remote-tracking reflog.
  [Public PR #22701](https://github.com/craigoley/remudero/pull/22701) identifies
  `run-W1-T14237-1797525927336` and head `ad9f5904d575bb6f0240114dd3beffa5685a7c7f`.
  The surviving reflog records pushes and the original worktree is absent from the
  worktree list, so the SHA at initial worktree creation remains unverified.

- **t16698-search-keys (W1-T17538).** On 2026-12-20, a search for the
  `id: W1-T16698` declaration and shard filenames containing `W1-T16698`
  found no record in the public repository's `plan/tasks.yaml` or `plan/tasks.d/`
  at these revisions:

  | Public ref or revision | Commit |
  | --- | --- |
  | Checkout `HEAD` and cached `origin/main`, also advertised by `refs/heads/main` | `2596db40ff3bc0c7bbed1dbf5055bcbefbc59b86` |
  | Historical recon head | `d1287fce96` |
  | Implementation commit | `64d54d72a0` |
  | PR #22716 base | `c1488b3638` |
  | PR #22716 head and retained `origin/run-W1-T16698-1797540289522` | `581a09ce43` |
  | PR #22716 squash commit | `0cc8cd80d3` |

  `git ls-tree` listed 5,351 catalog paths at each revision and the same
  `git grep` query found the W1-T13752 declaration at each as a positive control.
  The authoritative W1-T16698 record is a
  [`plan/tasks.d/` shard in `craigoley/remudero-ops`](https://github.com/craigoley/remudero-ops/blob/742fb45290740ca107eaebda9201cf54194deaf3/plan/tasks.d/W1-T16698-a-fix-round-that-rebinds-a-census-matched-expression-is-refused-before-push.yaml),
  filed by [ops PR #3916](https://github.com/craigoley/remudero-ops/pull/3916)
  at `ef7de6647a0cb24e87686a68050fa9d6cba5a598`.
- **t16698-scope-evidence (W1-T17538).** The original filing covers
  `src/lib/fix-round-rename-dodge.ts` and the regression test linked below.
  The [scope amendment](https://github.com/craigoley/remudero-ops/commit/f30aaaa6b35fb419de5ba15f19bc8061115b98d2)
  adds `scripts/census-precheck.mjs`. The filed criteria require (1) refusing a
  binding rewrite before commit and push when an unchanged census reader that
  targets the source file has a regex that names the expression and matches only
  the original line, with a reason identifying the reader's file and line and
  the rewritten line, and (2) preserving existing behavior when no reader
  qualifies, including existing identifier-rename behavior.
  [Public PR #22716](https://github.com/craigoley/remudero/pull/22716) merged with
  the `Remudero-Task: W1-T16698` trailer. The filed grep patterns
  `W1-T16698 criterion 1` and `W1-T16698 criterion 2` both match the
  [regression test](test/fix-lane/a-fix-round-that-rebinds-a-census-matched-expression-is-refused-before-push.test.ts)
  at `0cc8cd80d3` and at the checkout HEAD listed above. The first covers the
  `named.checkoutDir` reproduction and refusal before commit and push. The
  second covers rewrites without a qualifying reader.
- **t16698-unavailable-sources (W1-T17538).** The exact ops catalog revision
  read by the December 17 dispatcher and the contents of that run's host-side
  artifacts are unknown. The pinned ops shard verifies the filing, while the
  public search is limited to the revisions listed above.

- **W1-T17219 contract and evidence recovery (W1-T17465, 2026-12-20).**
  Initial verification used checkout HEAD and cached `origin/main`
  `170858bb55c2ec9cc52b700fe3af8d9cd117ec0c` (ahead/behind 0/0); this does
  not establish live remote-main freshness. The authoritative
  [ops shard](https://github.com/craigoley/remudero-ops/blob/13052149bc7a156024bc6bf9676d91528d15397a/plan/tasks.d/W1-T17219-attribute-each-observed-sweep-fix-dispatch-failed-row-to-the-deployed-re.yaml)
  was retrieved through the authenticated GitHub connection at pinned ops commit
  `13052149bc7a156024bc6bf9676d91528d15397a`, blob
  `7db6f1c909d26bedc2f125ce29a4872f86f280ec`. The recursive tree was not
  truncated and included the shard. Recovered title and acceptance, verbatim:

  ```yaml
  title: "Attribute each observed sweep.fix.dispatch_failed row to the deployed revision live when it was written"
  acceptance:
    - claim: "Each observed row is attributed a full sha, an ambiguous short revision, or unknown with its reason, or the page states the ledger is unreachable"
      proof: "grep: Attributed deployed revision in docs/forensics/sweep-fix-dispatch-failed.md"
    - claim: "The page states how many deploy.ok rows were read and the ledger path read"
      proof: "grep: deploy.ok rows read in docs/forensics/sweep-fix-dispatch-failed.md"
    - claim: "A short revision is expanded only when git rev-parse resolves it to exactly one commit; otherwise the row is recorded as ambiguous short revision"
      proof: "grep: ambiguous short revision in docs/forensics/sweep-fix-dispatch-failed.md"
  ```

  - **Existing implementation evidence.** GitHub's PR API confirms
    [PR #22670](https://github.com/craigoley/remudero/pull/22670) merged at
    `2026-12-17T11:58:50Z`, with body trailer `Remudero-Task: W1-T17219` and
    merge commit `475b97554e8eee6cb624a3ae75c3863e624e1726`. Reading that
    commit locally confirms the attribution table was added. The three recovered
    grep proofs execute successfully against the
    [forensics page](docs/forensics/sweep-fix-dispatch-failed.md) at the checkout
    HEAD above: the column is at line 136, the deploy count at line 181, and
    ambiguous-short-revision bucket at line 211. The page reports 799 failure
    rows, 130 healthy-deploy rows and 13 rollback rows. These are the published
    investigation's findings, not raw ledger rows recovered or remeasured here.
  - **Permitted ledger evidence remains unavailable.** The supplied
    `.rmd-evidence/W1-T17465.ledger.ndjson` is zero bytes and zero rows, checked
    directly and against its parsed summary. Its selection covers only
    `taskContract` and `failureEvidence` in
    `[2026-11-20T23:16:02.002Z, 2026-12-20T23:16:02.002Z)`.
    The summary reports sources read by form: live 1, plain 0, gzip 297;
    unread archives 0; newest selected timestamp null. These are daemon-reported
    coverage controls, not an independent host-ledger audit. With no selected
    row there is no positive readability control or timestamp establishing
    coverage through the window end. This selection does not retrieve the
    failure/deployment steps used by the published investigation, and does not
    cover its full November 15–December 15 observation window. Host state is
    outside this worker's read permission. The empty extract establishes only
    that no selected rows were supplied; it establishes neither absence of
    historical failures nor recovery of their ledger evidence. Raw supplied
    artifacts remain uncommitted.
  - **W1-T17465 acceptance limit.** The catalog contract is recovered, but
    criterion (a)'s requested ledger rows are not. Its proof title
    `ledger-rows-verified-for-W1-T17219-contract-and-permitted-evidence` has no
    literal hit under `test/` at either HEAD or cached `origin/main`; the same
    tracked-tree search finds `## Mission` in this file as a positive control.
    W1-T17219's existing grep proofs do not satisfy W1-T17465's ledger-retrieval
    requirement. No passing ledger-verification test is claimed.
  - **Self-check revalidation (2026-12-20).** At revision
    `3a24948a8df6f8325e93a51d82ec5609af8bf81a`, the supplied extract remains
    zero bytes with zero rows. Cached `origin/main` now names
    `b604ed5d69b1ba1471a89c247f29c7afe351df92`; the checkout is one commit
    ahead and one behind that ref. The required literal proof title is absent
    from both test trees, with `## Mission` found in each tracked tree as the
    search control. The three W1-T17219 grep proofs still match lines 136,
    181 and 211 of the forensics page; reading merge commit
    `475b97554e8eee6cb624a3ae75c3863e624e1726` confirms those same matches.
    This revalidation does not independently re-query GitHub's merge API or
    the ops catalog. Neither the published table nor a test asserting that
    the extract is empty would prove retrieval of the requested ledger rows.
    Criterion (a) therefore remains refused pending an authorized extraction
    containing W1-T17219's contract and permitted failure evidence, with
    coverage receipts and a positive row control. Any deployment attribution
    remeasurement also needs the permitted failure and deployment steps over
    the investigation's full observation window. The current selection of
    `taskContract` and `failureEvidence` supplies none of those rows.

- Grill-me protocol as in-harness interactive intake (`rmd chat`) — post-WS-4.
- Agent Teams as an optional worker sub-mode for parallel exploration inside one task.
- **Beads import/export adapter** — tasks.yaml stays the schema-tight native substrate; Beads (23k★,
  git-backed agent issue ledger) is the interop target if demand appears.
- ~~Formula/molecule-style reusable task templates~~ **PROMOTED to core as §3A Campaigns** (Craig
  directive, 2026-07-14).
- Wasteland-style federation of the commons across operators (portable, reviewed knowledge
  exchange between installs) — post-WS-11 if the commons gets traction.
- Remote/cloud workers beyond the mini (hyperscaler or Claude Code cloud sandboxes).
- ~~Load/scale story: multiple products, one daemon vs. daemon-per-product~~ **PROMOTED to §11
  D-11 (cells: one instance per codebase)** — oper#architecture-2026-08-11.
- ClawApp inbox integration as a notifier adapter (Craig instance).
- Plugin/skill marketplace listing once stable.
- Cross-agent support (Codex exec) — opt-in connector implemented at the worker-spawn choke point;
  Claude remains the default, and dual-provider dispatch requires readable reserve headroom from
  the selected subscription.
- Tournament dispatch (two approaches, reviewer picks) for high-risk tasks — expensive, park until
  verdict calibration proves the reviewer.
- P19 rung 2 — Tree-sitter symbol-touch locks; unbanks only when a rung-1 file-overlap ESCAPE is
  observed in the ledger (W1-T172's `dispatch.concurrent_set` line is the trigger).
- board-review:escalation:#3039 (a board-review finding whose referent is an ephemeral PR; the instance was refused, the class it evidences was filed) — RATIFIED 2026-08-27 -> W1-T2451.
- board-review:escalation:#3043 (the escalation on #3043, grounded: 'fix strikes exhausted (3/2)' is a real overspend — the sweep gates cumulatively but dispatches a fresh full cap — and the candidate that reported it named neither the ask nor the issue it already held) — RATIFIED 2026-08-27 -> W1-T2452/W1-T2453.
- board-review:escalation:#3227 (the rung's per-PR findings outlive their referents: anchor-free proposals are never drift-checked, never re-drafted and never pruned, and the recursion bound that would keep the rung off its own children is unwired) — RATIFIED 2026-08-28 -> W1-T2464/W1-T2465.
- board-review:escalation:#3205 ("board-review: #3205 carries 1 unhandled escalation(s)") — RATIFIED 2026-08-28 -> W1-T2466/W1-T2467 — ratified at the CLASS the instance exposed, not the instance: the finding names no ask though the projection already carries its url/title/opened-at and run-task.ts:16819 discards all four, and `evidenceAnchors: []` (board-review.ts:383, the only one of four registry producers to mint it) leaves every board-state proposal with a vacuous drift clause, a permanently un-stale draft, and no expiry — measured 2026-08-28 at 16 board-review proposals drafted, 0 ratified, 0 readers in src/. Handling #3205 itself stays an operator action and is deliberately NOT filed (W1-T20d, class-not-instance); whether the escalation arm should mint proposals at all is recorded as an open route decision and left to the operator.
- board-review:escalation:#3194 (per-item board-review findings are minted with an empty anchor set, so the inbox drift predicate is structurally inert and 12 proposals have accumulated — one provably against a merged PR) — RATIFIED 2026-08-28 -> W1-T2470.
- P62 (the overlap advisory cannot report that it did not look — a rate-limited open-PR read renders as "no overlap", while the same command names that identical outage and refuses `--reserve` on it) — RATIFIED 2026-08-30 -> NEW-1.
- followup:DAEMON-1788016810368:2026-08-29T15:26:29.026Z:1 (a fix worker re-litigated a file its own branch already carried — the DECLARED SCOPE block threatens a whole-PR-unreviewable consequence neither guard imposes and never names the inherited paths the pre-strike gate already exempts, while the only documented `files:` correction procedure covers merged shards alone and states a Rule-21 fact W1-T2254 falsified) — RATIFIED 2026-08-30 -> NEW-1/NEW-2.
- followup:DAEMON-1788016810368:2026-08-29T15:50:53.273Z:0 (concurrent fix rounds for one task share the PR's own head-ref branch BY DESIGN — creditability pins it — and the rung's unconditional `checkout -B` force-resets that shared local ref, so a sibling round's commit is discarded and the resulting push lands zero refs and reports success; per-attempt uniqueness belongs to the worktree, which already has it, and the remedy is exclusion plus a push post-condition) — RATIFIED 2026-08-30 -> NEW-1/NEW-2.
- W1-T2457-1788020906446 (W1-T2457's remedy pricing froze a CLAUDE.md cap that has since moved 67536 -> 44000, inverting its own remedy ranking; W1-T2282 is stale the same way, and nothing stops the next frozen figure) — RATIFIED 2026-09-01 -> NEW-1/NEW-2.
- followup:W1-T2457-1788020906446:2026-08-29T16:31:22.354Z:1 (recon follow-up "W1-T2457 is ready to implement — hand off to the implement worker"; the dispatch it asked for was performed by the ordinary drain and its referent MERGED as #3272 before any ratification, so the entry itself is CONSUMED and not buildable — ratified instead as the routing arm that should have declined it, W1-T2482's still-queued twin proving the sink-side retirement in W1-T2563 does not cover it) — RATIFIED 2026-09-01 -> NEW-1.
- P65 (CLAUDE.md's decoding row documents `P-N` for retro proposals while all 736 live citations and all four live parsers use `P48`, so the documented form is invisible to both the next-unused mint scan and the uniqueness gate — a latent re-opening of the #125/#118 collision class; from the W1-T2457 follow-up harvest, run W1-T2457-1788020906446) — RATIFIED 2026-09-01 -> NEW-1.
- followup:W1-T2457-1788020906446:2026-08-29T16:47:03.560Z:1 (three unquoted `DR-N` citations survive the namespace rename in plan/tasks.d/, and the guard enforcing that rename reads only MASTER-PLAN.md and CLAUDE.md) — RATIFIED 2026-09-01 -> NEW-1/NEW-2.
- followup:W1-T2458-1788035402626:2026-08-29T20:33:15.794Z:0 (the proposal's literal ask — implement W1-T2458 — is ALREADY SHIPPED as #3275 and no task is filed for it; what is ratified is the class the proposal itself evidences: `routeFollowupsToRegistry` admits a recon run's restatement of its OWN declaring task, 23 of 317 live registry proposals, 21 verified, 2 unverified, and W1-T2563's merged-signal retirement cannot reach the ones whose task is still queued) — RATIFIED 2026-09-01 -> NEW-1.
- followup:W1-T2458-1788035402626:2026-08-29T20:33:15.794Z:1 (repos/remudero main ref — research half ALREADY DECIDED by MASTER-PLAN §3418's standing note: genuinely stale, ~100 commits/cycle, NOT pinned/unused; no re-research task filed, only the unowned consequence that the canonical checkout is every worktree's node_modules source) — RATIFIED 2026-09-01 -> NEW-1.
- followup:W1-T2458-1788035402626:2026-08-29T20:43:52.284Z:0 (plan) — RATIFIED 2026-09-01 -> NEW-1.
- followup:PR-3278:base-caused-stand-down-has-no-release (a base fix merging at its source releases nothing: the sweep detects a base-caused red on evidence it already holds, stands down with no state and no strike, and nothing asks whether the cause has since landed on main — while the built redrive remedy stays reachable only through three hand-authored fix-class rows) — RATIFIED 2026-09-01 -> NEW-1.
- followup:W1-T2460-1788054755234:2026-08-30T01:56:15.532Z:1 (research: why a fresh worktree's base `e9454618` sat 1553 commits behind `main`, and whether stale provisioning is systemic — ratified as a SENSOR plus a coverage census rather than a second archaeology dig, because the record does not say and a third instance would be equally blind) — RATIFIED 2026-09-01 -> NEW-1/NEW-2.
- followup:W1-T2462-1788054829616 (result-shape parity between `resolvePlanCriteriaForReview` and `resolvePlanCriteriaAtHead` — confirmed retrospectively, the swap having merged as #3285: parity holds for the four fields its doc enumerates and fails for `openTaskIds` and the read-identity assertion inside `source`) — RATIFIED 2026-09-01 -> NEW-1.
- followup:W1-T2462-1788054829616 (trailer tie-break divergence — `TASK_TRAILER_RE.exec` first-wins vs `reviewTaskIdFromBody` last-wins) — RATIFIED 2026-09-01 -> NEW-1.
- followup:W1-T2460-1788054755234 (worktree provisioning staleness — why a run's base sat 1553 commits behind `origin/main` while W1-T405's guard was live) — RATIFIED 2026-09-01 -> NEW-1/NEW-2.
- followup:W1-T2461-1788065869447:2026-08-30T05:00:54.119Z:0 (the branch/HEAD mismatch is BENIGN — a worktree is cut at origin/main and records that base, so before its first commit HEAD is main's tip and belongs to whatever merged last, here W1-T2463; the durable finding is that `readWorktreeBase` has zero production callers, so the record that answers the question is written, deleted and never read, and one of the three removal paths widows it) — RATIFIED 2026-09-01 -> NEW-1/NEW-2.
- followup:W1-T2463-1788065942887 (research: is `w1t1060-instrument-declare` abandoned residue worth pruning, or a stuck-task flag?) — RATIFIED 2026-09-01 -> NEW-1. ANSWERED IN THE FILING: superseded residue, NOT a stuck task — W1-T1060's three declared artifacts are all on main, so the work landed by another route (network unavailable at drafting, so `prState` and the 841-behind figure are UNVERIFIED and stated as such). Pruning as an ACT stays W1-T2445's (no deletion path exists anywhere in `src/`); adjudicating the rest of the residue stays W1-T2247's; the OPEN half of the same naming gap stays W1-T2429's. NEW-1 is the class fix only: give the reaper's residue a task-linkage rung, splitting `no_pr_ever` by the named task's state while changing no disposition. NO P-NUMBER MINTED — the next unused P is not derivable from this read-only context, and W1-T74 exists because a retro once guessed one and collided.
- followup:W1-T2463-1788065942887:2026-08-30T05:01:42.981Z:1 (research — does the stale local main ref, 1556 behind at measurement, confuse tooling or scripts that assume main is current, e.g. diff-against-main checks in CI gates) — RATIFIED 2026-09-01 -> NEW-1.
- followup:W1-T2463-1788065942887:2026-08-30T05:01:42.981Z:2 (the errand is answered and is NOT ratified — W1-T2463's spec is plan/tasks.d/W1-T2463-*.yaml in the worker's own tree, never `.claude/` and never #3287 — but the mechanism whose silent failure makes that class of errand possible IS: `taskRecordContextLine` renders the empty string on an unresolvable record, and that bullet is the only transport carrying a task's design, rationale and acceptance criteria to a worker, while the output contract still demands every criterion be substantiated) — RATIFIED 2026-09-01 -> NEW-1.
- followup:W1-T2474 (recon is never told which task it is reconning — renderReconPrompt takes no task id, title or record path, so "confirmed repo state, not task content" is the prompt's specified output) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2474-1788101371246:2026-08-30T14:52:51.287Z:1 (the untracked home dotfiles are expected worker-home scaffolding — 15 `worker-home-<runId>.<uuid>` siblings of the checkout, none inside a work tree — but the placement is a property of a settable config field rather than of the code, and the two editor directories the report names are ignored nowhere) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2474-1788101371246:2026-08-30T15:18:58.002Z:0 (the retirement backfill W1-T2474 scoped out; re-grounded at this sha — the mechanism shipped, PR #3305 already marked 20 of 33, and the 13-record residue is wedged behind W1-T2481's vacuous declared-scope arm rather than unauthored, so the step splits into a WARN-only census the machine may run and a per-record operator ruling it may not) — RATIFIED 2026-08-31 -> NEW-1/NEW-2.
- followup:W1-T2474-1788101371246:2026-08-30T15:18:58.002Z:1 (`DispatchFilterReason` consumers are non-exhaustive — a `"retired"` task reads as `unmet-deps`) — RATIFIED 2026-08-31 -> NEW-1/NEW-2.
- followup:W1-T2477-1788105355034:2026-08-30T15:58:59.564Z:0 (sync `plan/tasks.d/W1-T2473-*.yaml` `status:` queued -> shipped) — RATIFIED-AS-REFRAMED 2026-08-31: the literal edit is REFUSED at source — `shipped` is not a `TASK_STATUSES` member so `loadPlan` would `PlanError` the whole merged plan, the field is decorative by the header's binding rule, and neither stated harm is reachable because dispatch eligibility and dependency satisfaction are GitHub-derived (W1-T367's recorded refutation, now recurring a fourth time); what survives is the producer-side refusal and the schema's own message -> NEW-1/NEW-2.
- followup:W1-T2477-1788105355034:2026-08-30T15:58:59.564Z:1 (research — monolith-vs-shard drift on W1-T2473/W1-T2477 per the §2 plan-format contract; drift CLEAN, contract does not cover the sharded surface) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2477-1788105355034:2026-08-30T16:08:17.502Z:0 (wire `buildMeasurementCadenceDaemonHooks` to bind real predicates into `MeasurementCadenceReportOpts.proofDebt` and make the outcome recoverable from `measurement_cadence.ran`) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2477-1788105355034:2026-08-30T16:08:17.502Z:2 (research: `plan/tasks.yaml` monolith vs `plan/tasks.d/` shards, drift on W1-T2473/W1-T2477 — resolved NEGATIVE for both named ids; the standing "harvest (a)" question, asked a FOURTEENTH cycle, gets a measured answer instead of a fifteenth ask) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2478-1788108376050 (asked to implement W1-T2478; verified already implemented at head — ci-parity.ts:856-990, package.json:61-64, test/fast-gate-admits-the-census-class.test.ts — so ratified at the one stated-but-unshipped surface instead: the ratified measurement placed six census suites in the population and five under the bound, four shipped, and neither the fifth nor the over-bound sixth is named in any artifact, leaving a refusal claimed in prose and evidenced nowhere) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2478-1788108376050:2026-08-30T16:49:17.177Z:1 (follow-up harvest [research] from W1-T2478 — the census population is a count with no names: four suites wired against a rationale counting six and measuring five under the bound, the fifth named nowhere, and eighteen `ls-files` walkers observable in test/) — RATIFIED 2026-08-31 -> NEW-1.
- followup:DAEMON-1788107419932:2026-08-30T16:56:33.630Z:1 (follow-up harvest [task]: sync a tasks.d shard's `status:` field to `shipped` — REFUSED AS WRITTEN: `shipped` is not in TASK_STATUSES and loadPlan already fail-closes on it; the stated re-dispatch mechanism is false (dispatch reads GitHub-derived merge state, and 248 of 359 shards carry a stale `status:` today); and the class is owned by P46(i)/P56/W1-T367/W1-T410. RE-SCOPED to the unowned producer-side residue — the follow-up router mints proposals with no grounding against the decided record, of which this proposal is the fourth recorded instance) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2478 (the `preflight` help re-types a table the code owns — 7 of FAST_GATE_STEPS's 13 scripts, the mechanism rule W1-T2478 replaced with a measured bound, and an accepted `--coverage` flag absent from the signature; docs/cli-reference.md is generated from that same stale registry entry, so cli-reference:check asserts doc==registry and never registry==code) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2478-1788108376050:2026-08-30T17:29:14.147Z:1 (the census denominator was never written down — W1-T2478's rationale counted six census suites and five under the two-second bound while head admits four; the fifth candidate `test/enforcement-data-carveout.test.ts` straddles the bound at ~2.1s and the sixth is unrecoverable from the surviving figures. Ship the QUERY and a recorded disposition per member, per P48's re-founding method — counts are not the durable artifact, predicates are) — RATIFIED 2026-08-31 -> NEW-1.
- followup:W1-T2481-1788113218856:2026-08-30T18:09:47.335Z:1 (W1-T2481's rationale cites its "13 failing" measurement to PR #3305 — a mutable pointer with no sha, no merge state and no date — so the number can be neither re-derived nor falsified; the figure is load-bearing on no shipped criterion, and the departure is from an anchoring convention the plan already keeps in 54 sha-anchored citations across 51 files) — RATIFIED 2026-08-31 -> NEW-1/NEW-2.
- followup:DAEMON-1788192519316:2026-08-31T16:38:07.971Z:0 (source-size baseline entries for account-usage.ts / worker.ts, harvested from W1-T2516) — RATIFIED 2026-09-01 -> NEW-1. LITERAL ASK WITHDRAWN AS STALE, measured on main: account-usage.ts is already recorded at exactly 740, and worker.ts measures 3684 lines against a 4000 bucket, so writing the requested 3547 would red the gate by 137 lines; ratified instead as the scope contradiction the follow-up's own second clause names — the gate prints a remedy naming scripts/source-size-baseline.json while the declared-files guard refuses that exact path.
- followup:DAEMON-1788192519316:2026-08-31T16:40:10.873Z:0 (record `src/lib/account-usage.ts: 740` and `src/lib/worker.ts: 3547` in scripts/source-size-baseline.json — the last blocker for `ci` on PR #3409) — RATIFIED 2026-09-01 -> NEW-1. The literal ask is ALREADY SATISFIED and is deliberately NOT filed: account-usage.ts measures 740 against a recorded 740, worker.ts measures 3684 against a recorded 4000, and the requested exact `3547` is stale against W1-T2539's 500-line bucketing (`ceilingFor(3547)` = 4000, which the tree already carries). NEW-1 carries the durable half the follow-up's own sentence exposes — a fix worker is forbidden by `renderFixPrompt`'s DECLARED SCOPE block from applying the edit `source-size-ratchet` printed, and stood down by `fixRungScopeStandDownReason` if it applies it anyway.
- followup:DAEMON-1788192519316:2026-08-31T16:40:10.873Z:1 (a stray staged revert of a merged fix sat uncommitted in a worker's worktree at round start; the fix rung snapshots its worktree every round but has no birth baseline to compare round 1 against, so a foreign write is captured, ignored, and then carried into the rung's own commit) — RATIFIED 2026-09-01 -> NEW-1.
- P63 (gates + golden; R39's mint, rank 2) — RATIFIED 2026-09-01 -> NEW-1/NEW-2. The REACHABILITY half, which #3377 and W1-T2538/#3407 explicitly did not close: NEW-1 declares each gate's own prescribed remedy file in `FAST_GATE_STEPS` and makes it reachable to the rung repairing THAT gate's failure (remedy (a); remedy (c) rejected on Standing rule 15 — a lane widening its own `files:` is a worker editing its own criteria; remedy (b) is W1-T2532, complementary and unduplicated), and NEW-2 gives the stand-down a named, escalatable, COUNTABLE class so P63's own zero-member falsifier and three-cycle kill trigger stop being unmeasurable prose. Filed from a sixth-member follow-up (`src/lib/daemon.ts`, #3410) whose LITERAL ask is moot and was deliberately not filed: W1-T2539's bucketing shipped, `ceilingFor(4059)` is 4500 and the baseline already records 4500 — 441 lines of headroom, and the reported 4059 was a raw count the gate never asks anyone to write; bucketing thinned the class to 19-of-300 commits (6.3%) without closing the deadlock it leaves behind.
- followup:W1-T2519-1788196324559 (QUIET_HOURS has no consumer — wire it as a DISPATCH-DEFERRAL governor arm, never `checkPause`, which would halt drainage too) — RATIFIED 2026-09-01 -> NEW-1.
- verify-human:W1-T3186 (dissolve NEEDS ME into classified ASK/RECORD routing: shared classifier, INBOX for asks, CHANGE MANAGEMENT for records) — RATIFIED 2026-09-09 -> W1-T3394/W1-T3395/W1-T3396.
- W1-T3076 (a retirement-carrying dependency is excluded from `unmetDependencies` so it can never permanently block a dependent, and `planHealthSweep` stops re-linting and re-proposing corrective work against retired shards — operationalizing the operator's 2026-09-09 chosen-bound ruling "(a) first, then (c); NOT (b)" before any closure-rate governor is built) — RATIFIED 2026-09-09 -> W1-T3397/W1-T3399.
- verify-human:W1-T370 (plan) — RATIFIED 2026-09-10 -> W1-T3392/W1-T3393.
- W1-T3075 (the dispatch frontier's id-order starves new value: after explicit priority, use measured expected value by deterministic task class; dependency fan-out breaks equal or unmeasured values) — RATIFIED 2026-09-11 -> W1-T3412/W1-T3416. The operator selected the prepared `(b) then (c)` recommendation. The value term is gated on a complete union, W1-T3074's population floor, and two-cycle stability; a failed gate retains priority/scope/id order rather than inventing a rate. W1-T3416 removes the stale `NOT YET RULED` record so this is the sole operative statement.
- skill-draft:afa9c5aea4d3c168 (plan) — RATIFIED 2026-09-23 -> W1-T4286/W1-T4287.
- proof-debt:W1-T3570 (W1-T3570 grep-path-absent criteria repair) — RATIFIED 2026-09-23 -> W1-T4290.
- followup:DAEMON-1789370402276:2026-09-14T08:21:01.631Z:0 (the auto-authored Acceptance-block fallback greps a pre-existing symbol instead of this PR's own diff, guaranteed-stale under proof-discrimination's zero-allowance rule for untasked plan-only/retro PRs — RETRO-1789371541053's follow-up harvest) — RATIFIED 2026-09-23 -> W1-T4263.
- followup:DAEMON-1788783316728:2026-09-07T13:01:21.750Z:0 (sandbox-vs-CI suite reds: the container pole's declared-empty baseline outlived the jq rationale that justified it, and the predictive registry tells an unmeasured host that every red is its own) — RATIFIED 2026-09-07 -> W1-T4345/W1-T4346.
- followup:DAEMON-1789303069637:2026-09-13T13:21:14.481Z:0 (PR #5389's coverage-shard (1/4) and coverage-ratchet failed while shard (4/4) and mutation-ratchet passed on a single-file stryker.conf.json diff — "shouldn't touch coverage shards at all" does not hold: diff-class.mjs classifies it SOURCE so the full instrumented suite ran, and test/mutation-trigger-covers-its-own-command.test.ts parses stryker.conf.json's live commandRunner.command inside that same suite, a named content-sensitive coupling; ratified as a bounded read-only forensic pass that names the actual failing test, reproduces it locally twice, and lands on a discrete flake/regression/undetermined verdict) — RATIFIED 2026-09-13 -> W1-T4347.
- followup:DAEMON-1789343790915:2026-09-14T00:06:38.084Z:0 (the acceptance-author-gate fallback's proof — `grep: ^export function acceptanceAuthorTimeCheck in src/lib/review.ts` — is present at every merge base for any PR that doesn't touch that file, so it is executable but structurally non-discriminating; every plan-only retro-sync PR opened without a hand-written Acceptance block hits this same `proof-discrimination` failure, as #5455 did) — RATIFIED 2026-09-14 -> W1-T4353.
- ops:W1-T15656 W1-T14998 inherited fixture rerun #20913 — merged as 3a904f49f1 (2026-11-30, the base fix, merged); W1-T14998 final head 022841d5dc52ae2b04befe13afd1ad6601b20f76 (PR #21041, squashed as e77fb0ed4a); fresh run at main db48fe3bd6, `node --test`, one suite at a time: a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails 6/6 pass, a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views 6/6 pass, an-idle-light-pass-decides-from-the-tick-reads-open-pr-views 8/8 pass — both inherited crossings clear; the earlier census result is not evidence about this head.
- record-location W1-T14908 (W1-T15973): the original record is in `remudero-ops`. On 2026-12-20, the exact shard path and task ID were absent from the `remudero` plan at `origin/main` (`7cf8b38993`, two commits ahead of this checkout), the originating run head `41b4d7d21e`, and the implementation head `34f26519b4`. This entry originated in [remudero PR #22087](https://github.com/craigoley/remudero/pull/22087).
  - `t14908-ops-filing` — GitHub records the original filing as merged on 2026-11-26 in `f068ad506414017db2aafdcd8f1ad69b9fd63c9a`. The commit adds `plan/tasks.d/W1-T14908-a-double-quoted-body-proof-decodes-as-its-yaml-record-does.yaml`, whose first task ID is `W1-T14908`. The YAML added in #2763 identifies the first record-location follow-up as `W1-T15973`, and the YAML added in #4893 identifies this follow-up as `W1-T17311`. [Original filing #917](https://github.com/craigoley/remudero-ops/pull/917) · [Filed shard](https://github.com/craigoley/remudero-ops/blob/f068ad506414017db2aafdcd8f1ad69b9fd63c9a/plan/tasks.d/W1-T14908-a-double-quoted-body-proof-decodes-as-its-yaml-record-does.yaml) · [Follow-up filing #2763](https://github.com/craigoley/remudero-ops/pull/2763) · [Follow-up filing #4893](https://github.com/craigoley/remudero-ops/pull/4893)
  - `t14908-gh-pr-view` (`t14908-pr-evidence`) — The GitHub API query for the source PR #21614 returned `state: closed`, `merged: true` at `2026-12-03T09:34:06Z`, head `34f26519b41fb95bc41ba334155e60884060984b` on `run-W1-T14908-1796281861731`, and merge commit `bcc5a2d9451bd1e322787e0d3d77d71b36b12b30`. The PR body and merge commit carry `Remudero-Task: W1-T14908`. The merge commit changed `src/lib/review.ts` and `test/review/a-double-quoted-body-proof-decodes-as-its-yaml-record-does.test.ts`. [Implementation PR #21614](https://github.com/craigoley/remudero/pull/21614)
  - `t14908-ledger-check` — The host extract selected rows naming `W1-T14908-1796273346115` or `W1-T16778-1797398602036` from `2026-09-21T12:25:22.277Z` inclusive to `2026-12-20T12:25:22.277Z` exclusive. It returned 391 rows through `2026-12-18T06:45:53.504Z` from one live file and 471 gzip archives, with zero unread archives. The originating run's `report.followups` at `2026-12-03T04:56:37.015Z` reported the local record missing. Its `run.freshness_handoff` at `04:58:41.879Z` records head `41b4d7d21ec409a410318df984da601ff9dc79eb`. The `approve.id_materialized` rows at `2026-12-03T15:32:08.793Z` and `2026-12-18T06:41:36.538Z` link the two runs' follow-ups to `W1-T15973` and `W1-T17311`, respectively. The later run's `verdict` at `2026-12-16T05:30:22.255Z` was `blocked_external_data`. The extract covers those selected runs and their follow-up rows. The original filing is established by the ops-catalog commit above.
  - `t14908-ledger-search` — The host extract for `2026-11-05T19:20:44.063Z` inclusive through `2026-12-20T19:20:44.063Z` exclusive covered one live file and 390 gzip archives with zero unread archives. All 859 rows contained `W1-T14908`, with the newest match at `2026-12-20T17:45:48.123Z`. In extract order, line 88 (`report.followups`) reports the missing local record, line 725 (`pr.opened`) records #21614, line 822 (`verdict.merged`) records its merge outcome, and line 834 (`approve.shards_written`) names the W1-T15973 follow-up shard. Line 846 mentions the reservation SHA in a prior worker report. The search found zero rows containing the original shard filename or filing merge SHA in this extract.
  - `t14908-rmd-id-fetch` (`t14908-custom-ref-check`) — On 2026-12-20, a fresh `git ls-remote` and GitHub Git ref API read both resolved `refs/rmd-id/W1-T14908` to `a7831dd84479977e2059af6a6b4d7208c6d21c9c`. The checkout held neither the local ref nor the target object. GitHub's Git commit API returned the target as a parentless reservation commit with Git's empty tree, `4b825dc642cb6eb9a060e54bf8d69288fbee4904`. GitHub holds the reservation object, and the filed YAML is in the ops shard linked above. [GitHub ref](https://api.github.com/repos/craigoley/remudero/git/ref/rmd-id/W1-T14908) · [GitHub commit object](https://api.github.com/repos/craigoley/remudero/git/commits/a7831dd84479977e2059af6a6b4d7208c6d21c9c)
