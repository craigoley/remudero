# Parked remedies, evidence age, and cause ownership

An open remedy owns its cause even when its human ask is declined; an ordinary operator retirement closes that cause rather than merely closing one attempted repair.

Source inspection and checkout census: 2026-12-14. The dispatched checkout was identified as
`0127505ef439e3d7fb330744b2e1b38309f6d4a5`; no checkout fetch or publication was performed.
The task contract supplied with this run names this report and its three section proofs.
The task record itself is absent from both the monolith and all checkout shards. The supplied
source citations were re-read: `parkedEscalation`, `retirementReopensAt`, and the two ladders still
exist. `ciFrictionCauseState` is now defined in `src/lib/ci-friction-remedy.ts`, imported by the gardener.
Before editing, the report path was absent locally and the GitHub contents API returned 404
for it at `main`; reading `CLAUDE.md` at `main` through the same API succeeded as a control.
None of the three report-heading proofs was already satisfied at that path.

## Parked machine-filed tasks by gardener and age

**The checkout contains zero queued, unretired, verify-human machine tasks. This is not a live fleet count.**
The host-selected ops catalog, operator-release state, judge state, and ledger union were unavailable
under this worker's access profile. Their absence from this measurement does not mean they are empty.

The census read all 5,350 YAML shards plus `plan/tasks.yaml`, using the installed plan parser:
5,352 shard records plus 269 monolith records, 5,621 unique tasks in the merged plan, no parse
failures. Positive control: 749 machine-authored records. Of these, 263 are ci-friction records,
including 176 with `verify: human` and 184 with retirement markers (overlapping populations).
This control proves that machine and human-verification fields were actually present and parsed.

The counted predicate is `author_class === "machine" && status === "queued" && verify === "human" &&
retirement === undefined`. It counts parked queue records, not retired records retaining
`verify: human`, all human-authored work, or a claim about GitHub merge state. A stricter
`parkedEscalation` count also requires a current matching escalation pin, no qualified operator
release, and a shard path; it must be zero within this empty superset.

Age means whole days since `risk_ruling.judged_at`, as in `escalationAgeDays`, at
`2026-12-14T00:00:00Z`; invalid or absent dates belong in unknown, never zero days. Gardener/family
means the origin prefix before the first colon, as in `machineFamily`. The other row pools the
remaining machine origins, including one-off operator-approved filings; it is not a new gardener.

| Gardener/family | Machine records (control) | Parked <14 d | Parked 14–29 d | Parked 30–59 d | Parked ≥60 d | Parked age unknown |
|---|---:|---:|---:|---:|---:|---:|
| ci-friction | 263 | 0 | 0 | 0 | 0 | 0 |
| selector-shadow-miss | 101 | 0 | 0 | 0 | 0 | 0 |
| ci-learning | 75 | 0 | 0 | 0 | 0 | 0 |
| comment-compression | 70 | 0 | 0 | 0 | 0 | 0 |
| scout | 64 | 0 | 0 | 0 | 0 | 0 |
| selector-shadow | 38 | 0 | 0 | 0 | 0 | 0 |
| flow-blocker | 33 | 0 | 0 | 0 | 0 | 0 |
| flake-incident | 20 | 0 | 0 | 0 | 0 | 0 |
| fix-lane | 15 | 0 | 0 | 0 | 0 | 0 |
| flow-regression | 11 | 0 | 0 | 0 | 0 | 0 |
| Other machine origins | 59 | 0 | 0 | 0 | 0 | 0 |
| Total | 749 | 0 | 0 | 0 | 0 | 0 |

The newest machine ruling in this corpus is `2026-11-23T04:15:50.608Z`. It does not cover the
December observation window. The production cadence composes public and ops records through
`readVerifyHumanCadencePlan` (`src/lib/task-lookup.ts:302`); the destination comes from the
host's `plan-destination.json` via `planDestinationRepository`, not from this checkout.
The ci-friction gardener likewise composes destination records through
`withCiFrictionDestinationPlan`. Therefore the public zero cannot establish that
the live queue was emptied or that parked remedies stopped outliving their evidence.

Reproduce the checkout census without querying host state:

```sh
node --import tsx --input-type=module <<'JS'
import { loadPlan } from './src/lib/plan.ts';
const plan = loadPlan('plan/tasks.yaml');
const now = Date.parse('2026-12-14T00:00:00Z');
const groups = new Map();
for (const t of plan.tasks) {
  if (t.author_class !== 'machine') continue;
  const family = (t.origin?.trim() || 'unknown').split(':')[0];
  const g = groups.get(family) ?? { records: 0, ages: [0, 0, 0, 0, 0] };
  g.records++;
  if (t.status === 'queued' && t.verify === 'human' && t.retirement === undefined) {
    const at = Date.parse(t.risk_ruling?.judged_at ?? '');
    const age = Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 86400000)) : null;
    g.ages[age === null ? 4 : age < 14 ? 0 : age < 30 ? 1 : age < 60 ? 2 : 3]++;
  }
  groups.set(family, g);
}
console.log({ tasks: plan.tasks.length, uniqueIds: plan.byId.size });
console.log(Object.fromEntries(groups));
JS
```

QUESTION: how many live ops-catalog remedies remain parked, and for how long?
CURRENT_ASSUMPTION: the checkout is a partial historical corpus; live counts and ages are unknown.
IMPACT_IF_WRONG: med

### Why evidence age does not itself end a hold

`parkedEscalation` (`src/lib/machine-filing-judge.ts:233`) is a record/pin predicate, not an
evidence-freshness test. Re-asks compare cost, merged dependencies, and deterministic backstop;
`movedEvidence` does not reread every assertion in the filing rationale. Repeated unchanged
answers lengthen the cadence through `reaskIntervalMs`, without a maximum. An unchanged non-null
backstop skips the re-ask before either evidence movement or cadence is considered
(`machine-filing-judge.ts:1119`). This bypass does not itself bypass unanswered withdrawal.

There is already a 30-day unanswered-withdrawal rule, so "all parked tasks last forever" is
incorrect. `unansweredEscalations` (`machine-filing-judge.ts:1191`) applies only to current
machine escalations without a matching judge-PR decline, in eligible families, with readable
operator-ruling evidence. A ruling at or after escalation prevents withdrawal; missing or
throwing ruling readers withdraw nothing. The predicate for renewed judgment, the predicate
for withdrawing silence, and the predicate for owning a cause are different.

## What a declined or retired remedy does to its cause

### Queued task whose Inbox ask was declined

`ciFrictionCauseState` (`src/lib/ci-friction-remedy.ts:224`) returns
`{ state: "in_progress", key, task }` while the remedy remains queued and unretired, with no
credited merge timestamp. Its `isOpen` predicate at line 218 has no Inbox-decline input.
The production plan reader (`readCiFrictionPlanTasks`,
`src/lib/ci-friction-gardener.ts:1145`) derives `retired` from a task's retirement field and
`reopensAt` from its shard text. An Inbox disposition alone changes neither of those fields.
Consequently new cost does not draft a sibling remedy while that task remains open.

An Inbox decline can subsequently retire the task, so that answer is conditional on its still
being queued. The production chain is:

1. The human uses `POST /v1/inbox/decline` or `rmd decline`, whose shared decision surface is
   `applyProposalVerdict` in `src/lib/inbox.ts`. It emits `panel.proposal_declined`; restore
   emits `panel.proposal_restored`.
2. `declinedWithReceipts` in `src/lib/inbox-verdict-receipts.ts` merges live and retained
   decline/restore receipts. The newest verdict survives ledger rotation.
3. `productionMechanicalPort` (`src/run-task.ts:40693`) checks both
   `machine-judge:<task-id>` and `verify-human:<task-id>` proposal identities.
4. For an eligible candidate, `mechanicalRuling` (`src/lib/mechanical-rulings.ts:150`)
   returns rule 1, retire, when declined and not operator-released. `renderRetiredShard`
   (`machine-filing-judge.ts:536`) writes `status: blocked` and `retirement: retired`.

That is a later state transition, not a synchronous effect inside `ciFrictionCauseState`.
Mechanical eligibility, activity checks, and successful landing still matter. Restoring an
Inbox ask reverses the decline receipt; it does not by itself remove a retirement already
landed in the task record.

Closing a **judge PR** is a separate producer: the judge records its current pin in
`state.declined` (`machine-filing-judge.ts:1507–1512`). That matching pin excludes mechanical
reconsideration, re-asking, and unanswered withdrawal. Do not equate that state map with an
Inbox decline receipt merely because both are called declined.

### Operator-retired rung-1 task when the cause recurs

For a source-code remedy at rung 1, with no open sibling or credited build,
`ciFrictionCauseState` returns `{ state: "retired", key, task }`. It does so before measuring
new rounds. An operator's ordinary retirement is a decision on the cause, with no expiry.
The production producer is an operator's task-record retirement edit, read by
`readCiFrictionPlanTasks`; the input is not exclusive to an injected test seam.

`reopenedCiFrictionCause` (`src/lib/ci-friction-gardener.ts:2042`) preserves that result unless
the selected task has a qualifying `reopensAt` AND a later round of the same cause exists.
`retirementReopensAt` (`src/lib/mechanical-rulings.ts:234`) accepts a single-record shard with
a dated rule-2 "cause stopped" retirement or a dated withdrawal. A generic operator retirement
or rule-1 decline retirement returns `undefined`, even if its note has a date. Recurrence alone
therefore leaves the ordinary operator-retired rung-1 cause **retired**, indefinitely while
that record remains authoritative. A legacy docs-only remedy is the explicit rung-0 exception.

The flow ladder has the corresponding distinction in `ladderOf`
(`src/lib/flow-remedy-gardener.ts:529`): an open sibling holds `in_progress`; only a qualifying
retirement followed by later charges reopens. This is cause ownership, not evidence freshness.

The existing `W1-T12838 criterion 3` test in
`test/dispatch/a-queued-machine-task-is-retired-when-its-symptom-has-stopped.test.ts` exercises
the actual retirement renderer and plan-reader projection, verifies a dated operator retirement
has no reopening date, and checks both ladders' recurrence behavior. Together with
`test/a-ci-friction-remedy-is-measured-and-reopened.test.ts`, the two suites passed 31 tests,
zero failures. These are regression examples, not measurements of the live population.

## Recommendation

**None: retain the existing lifecycle rules on the evidence available in this run.**
The installed implementation already withdraws unanswered escalations and reopens qualifying
cause-stopped retirements after new cost. The remaining durable holds distinguish an explicit
decision from silence. Automatically expiring either an Inbox decline or an ordinary operator
retirement would change that policy, and this checkout census cannot establish the affected
live population or the cost of overriding those decisions.

The missing evidence is a same-time public-plus-ops census with qualified releases, matching-pin
judge declines, Inbox verdict receipts, retirement reasons/dates, and later cause occurrences.
It must show corpus coverage and unknown ages separately. Without that evidence, neither a
new expiry bound nor an automatic refile policy is justified. This report changes no runtime rule.
