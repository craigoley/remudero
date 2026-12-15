# NOT A RULING

This research note puts the DECISIONS.md exception question to the operator with evidence and options.
It records no ruling or choice, changes no lint rule, and appends no DECISIONS.md entry.

## Evidence from the current checkout

1. **Rule A — ruling verification.** In
   [src/lib/task-linter.ts:2771](../../src/lib/task-linter.ts#L2771),
   `rulingVerifyViolation` returns a blocking `ruling-verify` violation when a task's
   `files:` includes the exact path `DECISIONS.md` and its verification is anything other
   than `human`. Mixed-file tasks are included; a title mentioning rulings is not the trigger.

2. **Rule B — approval must not ask twice.** In
   [src/lib/inbox.ts:2934](../../src/lib/inbox.ts#L2934),
   `draft-human-ask-repeated` blocks a `verify: human` task on every proposal approval,
   unless `declaresWorkflowPath` finds a declared workflow path. The helper at
   [src/lib/inbox.ts:2890](../../src/lib/inbox.ts#L2890) trims each `files:` entry,
   removes a leading `./`, and checks for the prefix `.github/workflows/`.
   This is enforced at filing: `assertRatificationDraftFileable` calls the draft linter at
   [src/lib/inbox.ts:5170](../../src/lib/inbox.ts#L5170), and `fileRatificationDraft`
   calls that assertion before writing shards at
   [src/lib/inbox.ts:5189](../../src/lib/inbox.ts#L5189).

3. **Consequence.** No approval can file a DECISIONS.md task that the fleet can build.
   With respect to these two rules, the only DECISIONS.md task shape that can file also
   declares a `.github/workflows/` path and uses `verify: human`; all other filing checks
   still apply. The fleet holds unreleased human verification at
   [src/lib/drain.ts:878](../../src/lib/drain.ts#L878).
   Even a release cannot waive the workflow restriction: the workflow-path guard at
   [src/lib/drain.ts:894](../../src/lib/drain.ts#L894) routes the task to an operator build
   because the fleet App lacks workflow push permission. Only an operator can build this shape.

4. **The existing operator exception.** The operator's 2026-09-29 answer under
   “OPERATOR `verify: human` RECORDS TOO” in
   [DECISIONS.md:3390](../../DECISIONS.md#L3390) is:
   **“YES … EXCEPT ruling-shaped records”.**
   It applies the judge and pinned ruling to operator-authored human-verification records
   except those declaring DECISIONS.md. Ruling-shaped records remain on the W1-T3188 sweep,
   whose release arm refuses them. In
   [src/lib/verify-human-release.ts:76](../../src/lib/verify-human-release.ts#L76),
   `releaseAutomatedShard` tests `rulingVerifyViolation` with `verify: "auto"` and escalates
   the record rather than releasing it. Allowing automatic DECISIONS.md work would change
   the boundary of that answer; the operator must decide it.

5. **Decision authority.** The 2026-09-02 W1-T1260 entry at
   [DECISIONS.md:2117](../../DECISIONS.md#L2117) cites the decision-authority ruling:
   an agent may recommend a ruling and may never record one. That entry explicitly
   transcribes an operator-authored ruling at the operator's instruction. Letting an agent
   build a `verify: auto` DECISIONS.md task would permit it to record a ruling unless the
   work only transcribes an operator ruling already on the record.

## OPERATOR DECISION REQUIRED

The one question: **is DECISIONS.md a second exception to ruling-verify, so that a
DECISIONS.md task may file at `verify: auto`?**

The options below are for the operator to weigh. No choice is recorded here.

| Option | Possible operator direction | Cost |
| --- | --- | --- |
| A | Keep `ruling-verify` as it is. Rulings stay operator-written, through a `verify: human` task or by hand, as W1-T1260 was. | A proposal needing a DECISIONS.md entry stays unfileable through approval unless it has the workflow-path shape above, which still requires an operator build. |
| B | Make DECISIONS.md a second exception at `verify: auto` for any agent-written entry. | This conflicts with the decision-authority ruling; the operator must amend that ruling first. |
| C | Make a narrow second exception at `verify: auto` only for transcription of an operator ruling carrying an operator receipt that the linter can verify. | A receipt check must be built, and the operator must define what counts as a receipt. |

**RECOMMENDATION (advisory, not a ruling):** C keeps the decision-authority ruling intact
with the smallest change. It is offered for the operator to weigh. This document records
no choice among A, B, and C and grants no implementation authority.
